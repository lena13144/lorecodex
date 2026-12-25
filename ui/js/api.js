const URL_PARAMS = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
const IS_LOCAL_QUERY = Boolean(URL_PARAMS && URL_PARAMS.get('local') === '1');
let forceLocalMode = IS_LOCAL_QUERY;
let localStorageMode = URL_PARAMS && String(URL_PARAMS.get('storage') || '').trim().toLowerCase() === 'st-files' ? 'st-files' : 'idb';
let browserEnginePromise = null;
const localJobsMap = new Map();
const localJobControllers = new Map();
const localAgentsCache = new Map();
let localRowsCache = null;

function clearLocalCaches() {
  localAgentsCache.clear();
  localRowsCache = null;
}

function getStorageTag() {
  return localStorageMode === 'st-files' ? 'st-files' : 'browser-idb';
}

function getStorageDisplayName() {
  return localStorageMode === 'st-files' ? '酒馆后端文件' : 'IndexedDB';
}

function getDemoSeededKey() {
  return localStorageMode === 'st-files' ? 'demo_seeded:st-files' : 'demo_seeded';
}

export async function setLocalStorageMode(mode) {
  const next = String(mode || '').trim().toLowerCase() === 'st-files' ? 'st-files' : 'idb';
  localStorageMode = next;
  clearLocalCaches();
  const be = await getBrowserEngine();
  if (typeof be.setBrowserStorageMode === 'function') {
    be.setBrowserStorageMode(next);
  }
  return next;
}

export function getLocalStorageMode() {
  return localStorageMode;
}

async function getBrowserEngine() {
  if (!browserEnginePromise) {
    browserEnginePromise = import(new URL('../../browser_engine.js', import.meta.url).href)
      .catch(() => import(new URL('../../extension/st-tree-lore/browser_engine.js', import.meta.url).href))
      .then((be) => {
        if (typeof be.setBrowserStorageMode === 'function') {
          be.setBrowserStorageMode(localStorageMode);
        }
        return be;
      });
  }
  return browserEnginePromise;
}

async function ensureLocalDemoSeeded(be) {
  if (localRowsCache) return localRowsCache;
  const rows = await be.idbListCorpora({ metadataOnly: true });
  const seedKey = getDemoSeededKey();
  if (rows.length > 0) {
    if (typeof be.idbSetMeta === 'function') {
      await be.idbSetMeta(seedKey, true).catch(() => {});
    }
    localRowsCache = rows;
    return rows;
  }
  const alreadySeeded = typeof be.idbGetMeta === 'function'
    ? await be.idbGetMeta(seedKey, false)
    : false;
  if (alreadySeeded) {
    localRowsCache = rows;
    return rows;
  }
  try {
    const demoUrl = new URL('../demo-chronicles.lorepack.json', import.meta.url).href;
    const r = await fetch(demoUrl);
    if (r.ok) {
      const rawPack = await r.json();
      const pack = be.buildLoreCorpusInBrowser({
        rawJson: rawPack,
        corpusId: rawPack.id || rawPack.corpus_id || 'demo-chronicles',
        name: rawPack.corpus_name || rawPack.indexData?.corpus_name || '苍穹残响·灰烬星港编年史',
      });
      await be.idbSaveCorpus(pack);
      if (typeof be.idbSetMeta === 'function') {
        await be.idbSetMeta(seedKey, true);
      }
      localRowsCache = await be.idbListCorpora({ metadataOnly: true });
      return localRowsCache;
    }
  } catch (_) {}
  return rows;
}

async function getLocalAgentAndPack(corpusId, { indexOnly = false } = {}) {
  const be = await getBrowserEngine();
  const rows = await ensureLocalDemoSeeded(be);
  const cid = String(corpusId || '').trim();
  const meta = cid ? rows.find((p) => p.id === cid) : rows[0];
  if (!meta) {
    if (cid) throw new Error('corpus not found');
    throw new Error('内置免服务端书库为空，请先点击顶栏「导入建树」导入小说 (.txt / .md)、世界书 (.json) 或 .lorepack.json');
  }
  const cacheKey = `${meta.id}:${meta.updatedAt || ''}`;
  const cached = localAgentsCache.get(cacheKey);
  if (cached) {
    return { be, pack: cached.pack, agent: cached.agent, rows };
  }
  // Older packs need the text to compute total_chars. Never cache a partial agent as a full reader.
  if (indexOnly && meta.indexData?.stats?.total_chars) {
    return { be, pack: meta, agent: be.createBrowserTreeAgent(meta), rows };
  }
  const fullPack = typeof be.idbGetCorpus === 'function' ? await be.idbGetCorpus(meta.id) : null;
  const pack = fullPack || meta;
  const agent = be.createBrowserTreeAgent(pack);
  localAgentsCache.set(cacheKey, { pack, agent });
  return { be, pack, agent, rows };
}

function parseOptionalTemp(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : null;
}

function parseOptionalReasoningEffort(val) {
  const s = String(val || '').trim().toLowerCase();
  return s || null;
}

async function getLocalApiConfig(be) {
  const cfg = (await be.idbGetMeta('local_api_config', null)) || {};
  return {
    stProxyMode: await be.getStProxyMode(cfg),
    defaultCorpus: cfg.defaultCorpus || 'demo-chronicles',
    chatBase: cfg.chatBase || 'https://api.openai.com/v1',
    chatKey: cfg.chatKey || '',
    chatModel: cfg.chatModel || 'deepseek-chat',
    rerankBase: cfg.rerankBase || '',
    rerankKey: cfg.rerankKey || '',
    rerankModel: cfg.rerankModel || '',
    decisionKeys: cfg.decisionKeys || '',
    decisionBase: cfg.decisionBase || '',
    decisionModel: cfg.decisionModel || 'gemini-decision-1',
    fastEngine: cfg.fastEngine || 'auto',
    customRetrievalPrompt: cfg.customRetrievalPrompt || '',
    retrievalLimits: cfg.retrievalLimits && typeof cfg.retrievalLimits === 'object' ? cfg.retrievalLimits : {},
    retrievalMode: cfg.retrievalMode === 'low-cost' ? 'low-cost' : 'agent',
    maxTokens: Number(cfg.maxTokens) > 0 ? Math.floor(Number(cfg.maxTokens)) : null,
    temperature: parseOptionalTemp(cfg.temperature),
    reasoningEffort: parseOptionalReasoningEffort(cfg.reasoningEffort),
    llmStream: cfg.llmStream !== false,
    customHeaders: be.normalizeCustomHeaders ? be.normalizeCustomHeaders(cfg.customHeaders) : (cfg.customHeaders && typeof cfg.customHeaders === 'object' ? cfg.customHeaders : {}),
  };
}

function decodeBase64ToBytes(b64) {
  const clean = String(b64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function reqJson(url, opts = {}) {
  const r = await fetch(url, opts);
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await r.json().catch(() => ({})) : {};
  if (!r.ok) {
    throw new Error(data.error || `HTTP ${r.status}`);
  }
  if (!ct.includes('application/json')) {
    throw new Error('Non-JSON response');
  }
  return data;
}

export async function fetchHealth() {
  if (!forceLocalMode) {
    try {
      const h = await reqJson('/health');
      if (h && h.ok) return h;
    } catch (_) {
      forceLocalMode = true;
    }
  }
  const be = await getBrowserEngine();
  const rows = await ensureLocalDemoSeeded(be);
  const cfg = await getLocalApiConfig(be);
  const active = rows.find((p) => p.id === cfg.defaultCorpus) || rows[0];
  return {
    ok: true,
    engine: 'lorecodex-browser',
    version: '3.2.2',
    mode: getStorageTag(),
    boot_ms: 1,
    defaultCorpus: active?.id || 'demo-chronicles',
    corpora: rows.map((p) => ({
      id: p.id,
      name: p.config?.name || p.id,
      arcs: p.indexData?.stats?.arcs || (p.indexData?.arcs || []).length,
      scenes: p.indexData?.stats?.scenes || Object.keys(p.textsData || {}).length,
      total_chars: p.indexData?.stats?.total_chars || 0,
      max_order: p.indexData?.stats?.max_order || 0,
    })),
    treeLoaded: Boolean(active),
    treeArcs: active?.indexData?.stats?.arcs || 0,
    treeScenes: active?.indexData?.stats?.scenes || 0,
    config: {
      ...cfg,
      chatKey: cfg.chatKey ? '***' : '',
      rerankKey: cfg.rerankKey ? '***' : '',
      decisionKeys: cfg.decisionKeys ? '***' : '',
      customHeaders: maskHeadersForUi(cfg.customHeaders),
    },
  };
}

export async function fetchCorpora() {
  if (!forceLocalMode) {
    return reqJson('/corpora');
  }
  const be = await getBrowserEngine();
  const rows = await ensureLocalDemoSeeded(be);
  const cfg = await getLocalApiConfig(be);
  const corpora = rows.map((p) => {
    const agent = be.createBrowserTreeAgent(p);
    return {
      id: p.id,
      name: p.config?.name || p.id,
      description: p.config?.description || '',
      language: p.config?.language || 'zh-CN',
      stats: agent.stats,
      categories: agent.categories,
      series: agent.seriesList.map((s) => s.series),
      tone_tags: agent.toneTags,
      spoiler_gate: p.config?.spoiler_gate || {},
      prompt_framing: p.config?.prompt_framing || {},
      ui: p.config?.ui || {},
    };
  });
  return {
    defaultCorpus: corpora.some((c) => c.id === cfg.defaultCorpus) ? cfg.defaultCorpus : corpora[0]?.id || '',
    corpora,
  };
}

export async function reloadCorpora() {
  if (!forceLocalMode) {
    return reqJson('/corpora/reload', { method: 'POST' });
  }
  clearLocalCaches();
  const res = await fetchCorpora();
  return { ok: true, ...res };
}

export async function fetchCorpusDetail(id) {
  if (!forceLocalMode) {
    return reqJson(`/corpora/${encodeURIComponent(id)}`);
  }
  const { pack, agent } = await getLocalAgentAndPack(id, { indexOnly: true });
  return {
    id: pack.id,
    name: pack.config?.name || pack.id,
    description: pack.config?.description || '',
    stats: agent.stats,
    categories: agent.categories,
    series: agent.seriesList.map((s) => s.series),
    tone_tags: agent.toneTags,
    config: pack.config,
  };
}

export async function saveCorpusConfig(id, patch) {
  if (!forceLocalMode) {
    return reqJson(`/corpora/${encodeURIComponent(id)}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }
  const be = await getBrowserEngine();
  // Always re-read latest pack before patching config so stale UI cache cannot overwrite remote indexData.
  const pack = await be.idbGetCorpus(id);
  if (!pack) throw new Error(`找不到书库: ${id}`);
  const baseCfg = pack.config || {};
  const patchObj = patch || {};
  const mergedConfig = { ...baseCfg, ...patchObj, id: pack.id };
  for (const key of ['spoiler_gate', 'hierarchy', 'grep', 'prompt_framing', 'user_identity_guard', 'ui']) {
    if (patchObj[key] && typeof patchObj[key] === 'object' && !Array.isArray(patchObj[key])) {
      mergedConfig[key] = {
        ...(baseCfg[key] && typeof baseCfg[key] === 'object' && !Array.isArray(baseCfg[key]) ? baseCfg[key] : {}),
        ...patchObj[key],
      };
    }
  }
  const normalized = be.normalizeCorpusConfig(mergedConfig, pack.id);
  const lockedAliases = Array.isArray(mergedConfig.locked_aliases)
    ? mergedConfig.locked_aliases.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const lockedGlossary = Array.isArray(mergedConfig.locked_glossary)
    ? mergedConfig.locked_glossary.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  normalized.locked_aliases = Array.from(new Set(lockedAliases));
  normalized.locked_glossary = Array.from(new Set(lockedGlossary));
  pack.config = normalized;
  if (pack.config.name) pack.indexData.corpus_name = pack.config.name;
  await be.idbSaveCorpus(pack);
  clearLocalCaches();
  return { ok: true, corpus: await fetchCorpusDetail(pack.id) };
}

export async function fetchLibrarianMemory(id, maxOrder = null) {
  if (!forceLocalMode) {
    const mo = maxOrder !== null && maxOrder !== undefined && maxOrder !== '' ? `?maxOrder=${encodeURIComponent(maxOrder)}` : '';
    return reqJson(`/corpora/${encodeURIComponent(id)}/memory${mo}`);
  }
  const { be, agent } = await getLocalAgentAndPack(id, { indexOnly: true });
  const rawNotes = typeof be.idbGetLibrarianMemory === 'function' ? await be.idbGetLibrarianMemory(id) : [];
  const effectiveMaxOrder = agent.resolveMaxOrder ? agent.resolveMaxOrder(maxOrder) : null;
  const notes = typeof be.filterLibrarianNotesInBrowser === 'function'
    ? be.filterLibrarianNotesInBrowser(rawNotes, effectiveMaxOrder)
    : rawNotes;
  return { ok: true, corpus_id: id, max_order: effectiveMaxOrder, count: notes.length, notes };
}

export async function updateLibrarianMemory(id, payload, maxOrder = null) {
  if (!forceLocalMode) {
    const mo = maxOrder !== null && maxOrder !== undefined && maxOrder !== '' ? `?maxOrder=${encodeURIComponent(maxOrder)}` : '';
    return reqJson(`/corpora/${encodeURIComponent(id)}/memory${mo}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  }
  const { be, agent } = await getLocalAgentAndPack(id, { indexOnly: true });
  if (typeof be.idbUpdateLibrarianMemory !== 'function') {
    throw new Error('当前浏览器引擎不支持管理员笔记');
  }
  const res = await be.idbUpdateLibrarianMemory(id, payload || {});
  const effectiveMaxOrder = agent.resolveMaxOrder ? agent.resolveMaxOrder(maxOrder) : null;
  const notes = typeof be.filterLibrarianNotesInBrowser === 'function'
    ? be.filterLibrarianNotesInBrowser(res.notes, effectiveMaxOrder)
    : res.notes;
  return { ...res, max_order: effectiveMaxOrder, count: notes.length, notes };
}

export async function fetchTreeIndex(corpusId, maxOrder = 0) {
  if (!forceLocalMode) {
    return reqJson(`/tree-index?corpus=${encodeURIComponent(corpusId)}&maxOrder=${maxOrder}`);
  }
  const { agent } = await getLocalAgentAndPack(corpusId, { indexOnly: true });
  return agent.getTreeIndex({ maxOrder });
}

export function loadCharacters(index, corpusId, maxOrder) {
  if (!index.charactersPromise) {
    index.charactersPromise = fetchCharacters(corpusId, maxOrder).then(({ people }) =>
      people.sort((a, b) => b.sceneCount - a.sceneCount || a.name.localeCompare(b.name, 'zh'))
    ).catch(error => {
      delete index.charactersPromise;
      throw error;
    });
  }
  return index.charactersPromise;
}

async function fetchCharacters(corpusId, maxOrder) {
  if (!forceLocalMode) {
    const params = new URLSearchParams({ corpus: corpusId, maxOrder, includeScenes: '1' });
    return reqJson('/tree-characters?' + params);
  }
  const { agent } = await getLocalAgentAndPack(corpusId);
  return agent.getCharacterIndex({ maxOrder, includeScenes: true });
}

export async function editCharacters(corpusId, payload) {
  if (!forceLocalMode) {
    return reqJson(`/corpora/${encodeURIComponent(corpusId)}/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  }
  const be = await getBrowserEngine();
  const pack = await be.idbGetCorpus(corpusId);
  if (!pack) throw new Error(`找不到书库: ${corpusId}`);
  const cfgCopy = be.normalizeCorpusConfig(pack.config || {}, pack.id);
  const result = be.applyCharacterEdit(pack.indexData, cfgCopy, payload || {}, pack.textsData || pack.texts || null);
  pack.config = cfgCopy;
  await be.idbSaveCorpus(pack);
  clearLocalCaches();
  return { ok: true, ...result };
}

export async function fetchSceneText(corpusId, nodeId, maxOrder = 0) {
  if (!forceLocalMode) {
    return reqJson(`/tree-scene?corpus=${encodeURIComponent(corpusId)}&id=${encodeURIComponent(nodeId)}&maxOrder=${maxOrder}`);
  }
  const { agent } = await getLocalAgentAndPack(corpusId);
  const sc = agent.getSceneText(nodeId, { maxOrder });
  if (!sc) throw new Error('scene not found');
  if (sc.blocked) throw new Error(`blocked by spoiler gate (order=${sc.order} > maxOrder=${sc.max_order})`);
  return sc;
}

export async function fetchGrep(corpusId, { q, match_mode = 'discover', limit = 40, category = '', tone = '', maxOrder = 0 }) {
  if (!forceLocalMode) {
    const params = new URLSearchParams({
      corpus: corpusId,
      q: q || '',
      limit: String(limit),
    });
    if (category && category !== '全部') params.set('category', category);
    if (tone && tone !== '全部') params.set('tone', tone);
    params.set('maxOrder', String(maxOrder));
    params.set('match_mode', match_mode);
    return reqJson(`/tree-grep?${params.toString()}`);
  }
  const { agent } = await getLocalAgentAndPack(corpusId);
  return agent.grepScenes(q || '', {
    match_mode,
    limit,
    category: category && category !== '全部' ? category : '',
    tone: tone && tone !== '全部' ? tone : '',
    maxOrder,
  });
}

export async function fetchRuns() {
  if (!forceLocalMode) {
    return reqJson('/tree-runs');
  }
  const be = await getBrowserEngine();
  const runs = await be.idbListRuns();
  return { runs };
}

export async function runTreeSearch(payload, { onProgress = null } = {}) {
  if (!forceLocalMode) {
    return reqJson('/tree-search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }
  const { be, agent } = await getLocalAgentAndPack(payload.corpus);
  const cfg = await getLocalApiConfig(be);
  const out = await agent.search(payload, cfg, { onProgress });
  const run = await be.idbRecordRun(payload, out);
  return { ...out, run_id: run.id };
}

function maskHeadersForUi(headers) {
  if (!headers || typeof headers !== 'object') return {};
  const out = {};
  for (const k of Object.keys(headers)) out[k] = '***';
  return out;
}

function normalizeLocalBaseUrl(u) {
  return String(u || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|models)$/i, '')
    .replace(/\/+$/, '');
}

export async function fetchConfig() {
  if (!forceLocalMode) {
    return reqJson('/config');
  }
  const be = await getBrowserEngine();
  const cfg = await getLocalApiConfig(be);
  return {
    ...cfg,
    chatKey: cfg.chatKey ? '***' : '',
    rerankKey: cfg.rerankKey ? '***' : '',
    decisionKeys: cfg.decisionKeys ? '***' : '',
    customHeaders: maskHeadersForUi(cfg.customHeaders),
  };
}

export async function saveConfig(patch) {
  if (!forceLocalMode) {
    return reqJson('/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }
  const be = await getBrowserEngine();
  const cur = await getLocalApiConfig(be);
  const nextChatBase = patch.chatBase !== undefined ? String(patch.chatBase).trim() : cur.chatBase;
  const sameChatBase = normalizeLocalBaseUrl(nextChatBase) === normalizeLocalBaseUrl(cur.chatBase);
  const nextRerankBase = patch.rerankBase !== undefined ? String(patch.rerankBase).trim() : cur.rerankBase || '';
  const sameRerankBase = normalizeLocalBaseUrl(nextRerankBase) === normalizeLocalBaseUrl(cur.rerankBase || '');
  const nextDecisionBase = patch.decisionBase !== undefined ? String(patch.decisionBase).trim() : cur.decisionBase || '';
  const sameDecisionBase = normalizeLocalBaseUrl(nextDecisionBase) === normalizeLocalBaseUrl(cur.decisionBase || '');
  const nextRetrievalLimits = (() => {
    const prev = cur.retrievalLimits && typeof cur.retrievalLimits === 'object' ? { ...cur.retrievalLimits } : {};
    if (!patch.retrievalLimits || typeof patch.retrievalLimits !== 'object' || Array.isArray(patch.retrievalLimits)) {
      return patch.retrievalLimits !== undefined ? {} : prev;
    }
    for (const [k, v] of Object.entries(patch.retrievalLimits)) {
      if (k === 'lowCostFullText') {
        if (v) prev.lowCostFullText = true;
        else delete prev.lowCostFullText;
        continue;
      }
      if (v === '' || v === null || v === undefined) {
        delete prev[k];
      } else {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) prev[k] = Math.floor(n);
      }
    }
    return prev;
  })();
  if (patch.stProxyMode !== undefined && !['auto', 'direct', 'proxy'].includes(patch.stProxyMode)) {
    throw new Error('无效的酒馆跨域代理模式');
  }
  const stProxyMode = patch.stProxyMode ?? cur.stProxyMode;
  const next = {
    ...(stProxyMode !== undefined ? { stProxyMode } : {}),
    defaultCorpus: patch.defaultCorpus || cur.defaultCorpus,
    chatBase: nextChatBase,
    chatKey:
      patch.chatKey !== undefined && String(patch.chatKey).trim() && !/^\*+$/.test(String(patch.chatKey).trim())
        ? String(patch.chatKey).trim()
        : sameChatBase
          ? cur.chatKey
          : '',
    chatModel: patch.chatModel !== undefined ? String(patch.chatModel).trim() : cur.chatModel,
    maxTokens:
      patch.maxTokens !== undefined
        ? Number(patch.maxTokens) > 0
          ? Math.floor(Number(patch.maxTokens))
          : null
        : cur.maxTokens,
    temperature: patch.temperature !== undefined ? parseOptionalTemp(patch.temperature) : cur.temperature,
    reasoningEffort:
      patch.reasoningEffort !== undefined ? parseOptionalReasoningEffort(patch.reasoningEffort) : cur.reasoningEffort,
    llmStream: patch.llmStream !== undefined ? patch.llmStream !== false : cur.llmStream,
    customHeaders:
      patch.customHeaders !== undefined
        ? (be.resolveMaskedCustomHeaders ? be.resolveMaskedCustomHeaders(patch.customHeaders, cur.customHeaders, sameChatBase) : {})
        : sameChatBase
          ? (cur.customHeaders || {})
          : {},
    retrievalMode:
      patch.retrievalMode !== undefined
        ? patch.retrievalMode === 'low-cost'
          ? 'low-cost'
          : 'agent'
        : cur.retrievalMode || 'agent',
    rerankBase: nextRerankBase,
    rerankKey:
      patch.rerankKey !== undefined && !/^\*+$/.test(String(patch.rerankKey).trim())
        ? String(patch.rerankKey).trim()
        : sameRerankBase
          ? cur.rerankKey || ''
          : '',
    rerankModel: patch.rerankModel !== undefined ? String(patch.rerankModel).trim() : cur.rerankModel || '',
    decisionKeys:
      patch.decisionKeys !== undefined && !/^\*+$/.test(String(patch.decisionKeys).trim())
        ? String(patch.decisionKeys).trim()
        : sameDecisionBase
          ? cur.decisionKeys || ''
          : '',
    decisionBase: nextDecisionBase,
    decisionModel: patch.decisionModel !== undefined ? String(patch.decisionModel).trim() : cur.decisionModel || 'gemini-decision-1',
    fastEngine: patch.fastEngine !== undefined ? String(patch.fastEngine).trim() : cur.fastEngine || 'auto',
    customRetrievalPrompt: patch.customRetrievalPrompt !== undefined ? String(patch.customRetrievalPrompt).trim() : cur.customRetrievalPrompt || '',
    retrievalLimits: nextRetrievalLimits,
  };
  if (!await be.idbSetMeta('local_api_config', next)) {
    throw new Error('未能写入 IndexedDB（存储空间不足或不可用），原配置未更改');
  }
  return {
    ok: true,
    config: {
      ...next,
      chatKey: next.chatKey ? '***' : '',
      rerankKey: next.rerankKey ? '***' : '',
      decisionKeys: next.decisionKeys ? '***' : '',
      customHeaders: maskHeadersForUi(next.customHeaders),
    },
  };
}

export async function fetchModels(baseUrl, apiKey, customHeaders = undefined, stProxyMode = undefined) {
  if (!forceLocalMode) {
    const body = { baseUrl, apiKey };
    if (customHeaders !== undefined) body.customHeaders = customHeaders;
    const j = await reqJson('/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (j?.ok === false) throw new Error(j.error || '拉取失败');
    return j;
  }
  const be = await getBrowserEngine();
  const cur = await getLocalApiConfig(be);
  const cleanBase = normalizeLocalBaseUrl(baseUrl || cur.chatBase || '');
  const curCleanBase = normalizeLocalBaseUrl(cur.chatBase || '');
  const sameBase = cleanBase === curCleanBase;
  const key = apiKey && !/^\*+$/.test(String(apiKey).trim())
    ? String(apiKey).trim()
    : sameBase
      ? cur.chatKey
      : '';
  if (!cleanBase || !key) {
    throw new Error('请先填写 API Base URL 与 API Key');
  }
  const effHeaders =
    customHeaders !== undefined
      ? (be.resolveMaskedCustomHeaders ? be.resolveMaskedCustomHeaders(customHeaders, cur.customHeaders, sameBase) : customHeaders)
      : sameBase
        ? cur.customHeaders
        : {};
  const mergedHeaders = be.mergeRequestHeaders
    ? be.mergeRequestHeaders({ Authorization: `Bearer ${key}` }, effHeaders)
    : { Authorization: `Bearer ${key}` };
  const r = await be.fetchWithStCorsProxyFallback(fetch, `${cleanBase}/models`, {
    headers: mergedHeaders,
  }, stProxyMode ?? cur.stProxyMode);
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw new Error(`HTTP ${r.status}${txt ? ': ' + txt.slice(0, 120) : ''}`);
  }
  const j = await r.json();
  if (j?.ok === false) throw new Error(j.error || '拉取失败');
  const rawList = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
  const models = [
    ...new Set(
      rawList
        .map((x) => (typeof x === 'string' ? x : x?.id || String(x?.name || '').replace(/^models\//, '')))
        .map((s) => String(s || '').trim())
        .filter(Boolean)
    ),
  ];
  return { ok: true, models };
}

export function cancelJob(jobId) {
  const ctrl = localJobControllers.get(jobId);
  if (!ctrl) return false;
  ctrl.abort();
  return true;
}

export function findRunningJobForCorpus(corpusId) {
  const cid = String(corpusId || '').trim();
  if (!cid) return null;
  for (const job of localJobsMap.values()) {
    if (job.corpusId === cid && job.status === 'running') {
      return job;
    }
  }
  return null;
}

const LOREINDEX_NAME_RE = /\.loreindex(?:\s*\(\d+\)|[-_]\d+)?\.json$/i;
const LOREPACK_NAME_RE = /\.lorepack(?:\s*\(\d+\)|[-_]\d+)?\.json$/i;
const LOREINDEX_FORMAT_RE = /"format"\s*:\s*"lorecodex-index-v\d+"/;

function looksLikeLoreIndexBytes(rawBytes) {
  if (!rawBytes || !rawBytes.length) return false;
  try {
    const td = new TextDecoder('utf-8', { fatal: false });
    const head = td.decode(rawBytes.subarray(0, Math.min(rawBytes.length, 8192)));
    if (LOREINDEX_FORMAT_RE.test(head)) return true;
    if (rawBytes.length > 8192) {
      const tail = td.decode(rawBytes.subarray(Math.max(8192, rawBytes.length - 4096)));
      if (LOREINDEX_FORMAT_RE.test(tail)) return true;
    }
  } catch (_) {}
  return false;
}

export async function previewLocalImportFile({ filename = 'upload.txt', buffer, kind = 'novel', corpusId = 'preview', name = '预览书库', category = '', workers = 8, cleanAds = true, stripBlocks = '', selectedUids = null, filterGameStats = false }) {
  try {
    const be = await getBrowserEngine();
    const rawBytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const fnameLower = String(filename || '').toLowerCase();
    const isLorepack = LOREPACK_NAME_RE.test(fnameLower) || LOREINDEX_NAME_RE.test(fnameLower) || looksLikeLoreIndexBytes(rawBytes);
    if (isLorepack) return { ok: false, skipped: true };
    const isEpub = fnameLower.endsWith('.epub');
    const isJson = kind === 'lore' || fnameLower.endsWith('.json') || fnameLower.endsWith('.jsonl');
    const rawText = isEpub
      ? await be.extractEpubTextInBrowser(rawBytes)
      : be.decodeTextBufferAuto(rawBytes);
    const pack = isJson
      ? be.buildLoreCorpusInBrowser({
          rawJson: rawText,
          corpusId: corpusId || 'preview',
          name: name || corpusId || '预览书库',
          category: category || '档案设定',
          selectedUids,
          filterGameStats,
        })
      : be.buildNovelCorpusInBrowser({
          rawText,
          corpusId: corpusId || 'preview',
          name: name || corpusId || '预览书库',
          category: category || '正文',
          cleanAds: cleanAds !== false,
          stripBlocks,
        });
    const report = be.inspectCorpusStructure(pack);
    let loreEntries = null;
    if (isJson) {
      try { loreEntries = be.listWorldbookEntriesInBrowser(rawText); } catch (_) { loreEntries = null; }
    }
    const safeWorkers = Math.min(Math.max(Number(workers) || 8, 1), 24);
    const estimate = isJson ? null : be.estimateBrowserLlmUpgradePlan(pack, { workers: safeWorkers });
    return { ok: true, report, estimate, loreEntries };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function buildProgressLabel(prog, fallbackLabel = '') {
  if (!prog) return fallbackLabel;
  if (prog.event === 'done' || prog.phase === 'done') return '全部构建完成';
  if (prog.phase === 'series_meta') {
    return `提炼全卷总览：${prog.series || '默认分卷'}`;
  }
  const serPrefix = prog.series ? `${prog.series} / ` : '';
  const scSuffix = prog.sceneTitle ? ` · ${prog.sceneTitle}` : '';
  return prog.arcTitle ? `${serPrefix}${prog.arcTitle}${scSuffix}` : fallbackLabel;
}

export async function importCorpus(payload) {
  if (!forceLocalMode) {
    return reqJson('/corpora/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }
  const be = await getBrowserEngine();
  const jobId = 'job_local_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const abortCtrl = new AbortController();
  localJobControllers.set(jobId, abortCtrl);
  const startedAtMs = Date.now();
  const job = {
    id: jobId,
    status: 'running',
    canCancel: true,
    kind: payload.kind || 'novel',
    corpusId: payload.corpusId,
    filename: payload.filename || 'upload.txt',
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: null,
    logs: [`[${getStorageTag()}] 正在解析与切分「${payload.name || payload.corpusId}」...`],
    progress: {
      phase: 'init',
      event: 'init',
      percent: 0,
      doneArcs: 0,
      totalArcs: 0,
      doneScenes: 0,
      totalScenes: 0,
      doneCalls: 0,
      totalCalls: 0,
      doneSeries: 0,
      totalSeries: 0,
      workers: 4,
      elapsedMs: 0,
      etaMs: null,
      avgCallMs: null,
      estMinMs: 0,
      estMaxMs: 0,
      startedAtMs,
      updatedAtMs: startedAtMs,
      currentLabel: '正在解析并切分文本...',
    },
    error: '',
  };
  localJobsMap.set(jobId, job);

  (async () => {
    let pack = null;
    let buildLock = null;
    try {
      const rawBytes = decodeBase64ToBytes(payload.contentBase64);
      const fnameLower = String(payload.filename || '').toLowerCase();
      const isLoreIndex = Boolean(payload.isLoreIndex) || LOREINDEX_NAME_RE.test(fnameLower) || Boolean(payload.sourceContentBase64) || looksLikeLoreIndexBytes(rawBytes);
      const isEpub = fnameLower.endsWith('.epub');
      const isJson = !isLoreIndex && (payload.kind === 'lore' || fnameLower.endsWith('.json') || fnameLower.endsWith('.jsonl'));
      if (isLoreIndex) {
        if (!payload.sourceContentBase64) {
          throw new Error('导入 .loreindex.json 仅索引包时必须同时选择对应的本地原著文件 (.txt / .md / .epub)');
        }
        const indexJsonText = be.decodeTextBufferAuto(rawBytes);
        const srcBytes = decodeBase64ToBytes(payload.sourceContentBase64);
        const srcNameLower = String(payload.sourceFilename || 'novel.txt').toLowerCase();
        const srcRawText = srcNameLower.endsWith('.epub')
          ? await be.extractEpubTextInBrowser(srcBytes)
          : be.decodeTextBufferAuto(srcBytes);
        pack = be.hydrateLoreIndexWithNovel({
          indexPack: indexJsonText,
          rawText: srcRawText,
          corpusId: payload.corpusId,
          name: payload.name || payload.corpusId,
          cleanAds: payload.cleanAds !== false,
          stripBlocks: payload.stripBlocks || '',
        });
        await be.idbSaveCorpus(pack);
        clearLocalCaches();
        const hr = pack.hydrationReport || {};
        const stTag = getStorageTag();
        job.hydrationReport = hr;
        job.logs.push(
          `[${stTag}] 索引锚点缝合完成：对齐 ${hr.matchedArcs || 0}/${hr.totalArcs || 0} 章，${hr.matchedScenes || 0}/${hr.totalScenes || 0} 幕 (${hr.matchRate || 0}%)，锚点精确命中 ${hr.anchorHits || 0} 幕`
        );
        if (hr.fallbackScenes) {
          job.logs.push(`[提示] 其中 ${hr.fallbackScenes} 幕未找到精确首句锚点，已按字数比例在章节边界平滑切分。`);
        }
        if (hr.missingArcsCount) {
          job.logs.push(`[提示] 本地原著中未匹配到 ${hr.missingArcsCount} 章：${(hr.missingArcsSample || []).join('、')}`);
        }
        job.status = 'done';
        job.progress = {
          ...job.progress,
          phase: 'done',
          event: 'done',
          percent: 100,
          updatedAtMs: Date.now(),
          currentLabel: '索引与本地原著缝合完成',
        };
        job.finishedAt = new Date().toISOString();
        return;
      }
      const rawText = isEpub
        ? await be.extractEpubTextInBrowser(rawBytes)
        : be.decodeTextBufferAuto(rawBytes);
      const mergeTarget = isJson && payload.mergeInto && typeof be.idbGetCorpus === 'function'
        ? await be.idbGetCorpus(payload.mergeInto)
        : null;
      if (isJson && payload.mergeInto && !mergeTarget) {
        throw new Error(`未找到要合并的目标书库: ${payload.mergeInto}`);
      }
      const appendPack = !isJson && payload.appendTo && typeof be.idbGetCorpus === 'function'
        ? await be.idbGetCorpus(payload.appendTo)
        : null;
      if (!isJson && payload.appendTo && !appendPack) {
        throw new Error(`未找到要追加的目标书库: ${payload.appendTo}`);
      }
      pack = isJson
        ? be.buildLoreCorpusInBrowser({
            rawJson: rawText,
            corpusId: payload.corpusId,
            name: payload.name || payload.corpusId,
            category: payload.category || '档案设定',
            existingPack: mergeTarget,
            selectedUids: Array.isArray(payload.selectedUids) ? payload.selectedUids : null,
            filterGameStats: Boolean(payload.filterGameStats),
          })
        : be.buildNovelCorpusInBrowser({
            rawText,
            corpusId: payload.corpusId,
            name: payload.name || payload.corpusId,
            category: payload.category || '正文',
            cleanAds: payload.cleanAds !== false,
            stripBlocks: payload.stripBlocks || '',
            existingPack: appendPack,
          });
      await be.idbSaveCorpus(pack);
      clearLocalCaches();
      const st = pack.indexData?.stats || {};
      const report = be.inspectCorpusStructure(pack);
      job.structureReport = report;
      const cs = report.cleanedSummary;
      const stTag = getStorageTag();
      if (cs && cs.items.length) {
        job.logs.push(`[${stTag}] 清洗：${cs.items.map((it) => `${it.label} ${it.count} ${it.unit}`).join('，')}`);
      }
      const volStr = report.hasNamedSeries ? `${report.seriesCount} 卷 / ` : '';
      job.logs.push(
        `[${stTag}] 切分完成：${volStr}${st.arcs || 0} 章 / ${st.scenes || 0} 幕 (${(st.total_chars || 0).toLocaleString()} 字，均章 ${report.avgArcChars.toLocaleString()} 字)`
      );
      for (const w of report.warnings) {
        job.logs.push(`[${w.level === 'error' ? '高危异常' : '提示'}] ${w.message}`);
      }

      const isLorepack = fnameLower.endsWith('.lorepack.json');
      if (payload.useLlm && !isLorepack) {
        if (!isJson && report.shouldBlockAutoLlm && !payload.allowLlmOnAnomaly) {
          job.logs.push('[护栏拦截] 检测到高危切分异常，已跳过自动 LLM 构建。请检查目录结构后，在「语料配置 -> LLM 目录补全」手动确认启动。');
        } else {
          buildLock = be.acquireCorpusBuildLock(pack.id, '书阁导入');
          if (!buildLock.ok) {
            job.logs.push(`[并发保护] 书库「${pack.id}」正在「${buildLock.holder?.owner || '其他窗口'}」执行构建，已保存切分结构并跳过自动 LLM 启动。`);
          } else {
            const apiCfg = await getLocalApiConfig(be);
            if (apiCfg.chatBase && apiCfg.chatKey) {
              const workers = Math.min(Math.max(Number(payload.workers) || 8, 1), 24);
              const plan = be.estimateBrowserLlmUpgradePlan(pack, { workers });
              job.progress = {
                ...job.progress,
                phase: 'arcs',
                totalArcs: plan.totalArcs,
                totalScenes: plan.totalScenes,
                totalCalls: plan.totalCalls,
                totalSeries: plan.totalSeriesMeta,
                workers: plan.effectiveWorkers,
                estMinMs: plan.estMinMs,
                estMaxMs: plan.estMaxMs,
                updatedAtMs: Date.now(),
                currentLabel: '准备启动 LLM 目录构建...',
              };
              job.logs.push(
                `[${stTag}] 开始建立智能目录：${plan.totalArcs} 章 / ${plan.totalScenes} 幕 / 预计 ${plan.totalCalls} 次请求（并发 ${plan.effectiveWorkers}，参考耗时 ${be.formatDurationZh(plan.estMinMs)} ~ ${be.formatDurationZh(plan.estMaxMs)}）`
              );
              const res = await be.upgradeBrowserCorpusWithLLM(pack, apiCfg, {
                workers,
                signal: abortCtrl.signal,
                onProgress(prog) {
                  job.progress = {
                    ...prog,
                    updatedAtMs: Date.now(),
                    currentLabel: buildProgressLabel(prog, job.progress.currentLabel),
                  };
                  if (prog.event === 'start') {
                    job.logs.push(`[${stTag}] 已派发首批 ${prog.workers} 路并发请求...`);
                  } else if (prog.arcCompleted) {
                    const etaStr = prog.etaMs !== null && prog.etaMs !== undefined ? ` | 剩余约 ${be.formatDurationZh(prog.etaMs)}` : '';
                    job.logs.push(`[${prog.doneArcs}/${prog.totalArcs}] 已完成《${prog.arcTitle}》(${prog.percent}%${etaStr})`);
                  } else if (prog.event === 'series_meta_start') {
                    job.logs.push(`[series_meta] 正在提炼「${prog.series}」全卷总览、人物别名与设定术语...`);
                  }
                },
                async onSave(updatedPack) {
                  await be.idbSaveCorpus(updatedPack);
                  clearLocalCaches();
                },
              });
              job.logs.push(
                `[${stTag}] LLM 目录构建完成（耗时 ${be.formatDurationZh(res.elapsedMs)}）：${res.upgradedArcs} 章 / ${res.upgradedScenes} 幕，${res.aliasesCount} 组别名，${res.glossaryCount} 条术语`
              );
            } else {
              job.logs.push('[提示] 尚未配置 API Key，已先保存结构树；请在右上角「模型」配置 API Key 后打开「语料配置 -> LLM 目录补全」');
            }
          }
        }
      }
      job.progress = {
        ...job.progress,
        phase: 'done',
        event: 'done',
        percent: 100,
        etaMs: 0,
        elapsedMs: Date.now() - startedAtMs,
        updatedAtMs: Date.now(),
        currentLabel: '构建完成',
      };
      job.status = 'done';
      job.finishedAt = new Date().toISOString();
    } catch (e) {
      let saveErr = null;
      if (pack) {
        try {
          await be.idbSaveCorpus(pack);
        } catch (se) {
          saveErr = se;
        }
        clearLocalCaches();
      }
      const aborted = abortCtrl.signal.aborted;
      job.error = saveErr
        ? `${e?.message || String(e)}（断点保存失败: ${saveErr?.message || String(saveErr)}）`
        : (e?.message || String(e));
      job.progress = {
        ...job.progress,
        phase: aborted ? 'aborted' : 'error',
        elapsedMs: Date.now() - (job.progress?.startedAtMs || startedAtMs),
        updatedAtMs: Date.now(),
        currentLabel: aborted
          ? (saveErr ? `已暂停，但断点保存失败: ${saveErr?.message || String(saveErr)}` : '已暂停，断点已保存')
          : `出错中断: ${job.error}`,
      };
      if (aborted) {
        job.status = saveErr ? 'error' : 'aborted';
        job.logs.push(
          saveErr
            ? `[error] 用户已暂停，但写入 ${getStorageDisplayName()} 失败（${saveErr?.message || String(saveErr)}）；请先导出 .lorepack 备份或稍后重试`
            : `[paused] 用户已暂停，当前已完成章节已写入 ${getStorageDisplayName()}，可在「语料配置 -> LLM 目录补全」断点续传`
        );
      } else {
        job.status = 'error';
        job.logs.push(`[error] ${job.error}`);
      }
      job.finishedAt = new Date().toISOString();
    } finally {
      buildLock?.release?.();
      localJobControllers.delete(jobId);
    }
  })();

  return { ok: true, job };
}

export async function upgradeCorpus(id, payload = {}) {
  if (!forceLocalMode) {
    return reqJson(`/corpora/${encodeURIComponent(id)}/upgrade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  }
  const { be, pack } = await getLocalAgentAndPack(id);
  const existingJob = findRunningJobForCorpus(pack.id);
  if (existingJob) {
    return { ok: true, job: existingJob, reused: true };
  }
  const apiCfg = await getLocalApiConfig(be);
  if (!apiCfg.chatBase || !apiCfg.chatKey) {
    throw new Error('请先点击右上角「模型」配置 API Base URL 与 API Key 后再执行 LLM 目录补全');
  }
  const buildLock = be.acquireCorpusBuildLock(pack.id, '书阁工作台');
  if (!buildLock.ok) {
    throw new Error(`书库「${pack.config?.name || pack.id}」正在「${buildLock.holder?.owner || '其他窗口'}」执行构建，请勿重复启动`);
  }
  const jobId = 'job_upg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const abortCtrl = new AbortController();
  localJobControllers.set(jobId, abortCtrl);
  const workers = Math.min(Math.max(Number(payload.workers) || 8, 1), 24);
  const limitArcs = Number(payload.limitArcs) || 0;
  const force = Boolean(payload.force);
  const skipMeta = Boolean(payload.skipMeta);
  const plan = be.estimateBrowserLlmUpgradePlan(pack, {
    series: payload.series || '',
    limitArcs,
    workers,
    force,
    skipMeta,
  });
  const startedAtMs = Date.now();
  const job = {
    id: jobId,
    status: 'running',
    canCancel: true,
    kind: 'upgrade',
    corpusId: pack.id,
    filename: payload.series ? `upgrade:${payload.series}` : 'upgrade:all',
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: null,
    logs: [
      plan.totalCalls > 0
        ? (plan.totalArcs > 0
            ? `[${getStorageTag()}] 开始原地补全「${pack.config?.name || pack.id}」LLM 目录：${plan.totalArcs} 章 / ${plan.totalScenes} 幕 / 预计 ${plan.totalCalls} 次请求（并发 ${plan.effectiveWorkers}，参考耗时 ${be.formatDurationZh(plan.estMinMs)} ~ ${be.formatDurationZh(plan.estMaxMs)}）`
            : `[${getStorageTag()}] 开始原地补全「${pack.config?.name || pack.id}」全卷总览与别名设定：${plan.totalSeriesMeta} 卷 / 预计 ${plan.totalCalls} 次请求（参考耗时 ${be.formatDurationZh(plan.estMinMs)} ~ ${be.formatDurationZh(plan.estMaxMs)}）`)
        : `[${getStorageTag()}] 开始原地补全「${pack.config?.name || pack.id}」LLM 目录...`,
    ],
    progress: {
      phase: plan.totalArcs > 0 ? 'arcs' : 'series_meta',
      event: 'init',
      percent: plan.totalCalls > 0 ? 0 : 100,
      doneArcs: 0,
      totalArcs: plan.totalArcs,
      doneScenes: 0,
      totalScenes: plan.totalScenes,
      doneCalls: 0,
      totalCalls: plan.totalCalls,
      doneSeries: 0,
      totalSeries: plan.totalSeriesMeta,
      workers: plan.effectiveWorkers,
      elapsedMs: 0,
      etaMs: null,
      avgCallMs: null,
      estMinMs: plan.estMinMs,
      estMaxMs: plan.estMaxMs,
      startedAtMs,
      updatedAtMs: startedAtMs,
      currentLabel: plan.targetArcs[0]?.title ? `准备构建：${plan.targetArcs[0].title}` : '准备构建...',
    },
    error: '',
  };
  localJobsMap.set(jobId, job);

  (async () => {
    try {
      const stTag = getStorageTag();
      const res = await be.upgradeBrowserCorpusWithLLM(pack, apiCfg, {
        series: payload.series || '',
        limitArcs,
        force,
        skipMeta,
        workers,
        signal: abortCtrl.signal,
        onProgress(prog) {
          job.progress = {
            ...prog,
            updatedAtMs: Date.now(),
            currentLabel: buildProgressLabel(prog, job.progress.currentLabel),
          };
          if (prog.event === 'start') {
            job.logs.push(`[${stTag}] 已派发首批 ${prog.workers} 路并发请求...`);
          } else if (prog.arcCompleted) {
            const etaStr = prog.etaMs !== null && prog.etaMs !== undefined ? ` | 剩余约 ${be.formatDurationZh(prog.etaMs)}` : '';
            job.logs.push(`[${prog.doneArcs}/${prog.totalArcs}] 已补全《${prog.arcTitle}》(${prog.percent}%${etaStr})`);
          } else if (prog.event === 'series_meta_start') {
            job.logs.push(`[series_meta] 正在提炼「${prog.series}」全卷总览、人物别名与设定术语...`);
          }
        },
        async onSave(updatedPack) {
          await be.idbSaveCorpus(updatedPack);
          clearLocalCaches();
        },
      });
      await be.idbSaveCorpus(pack);
      clearLocalCaches();
      if (res.message) {
        job.logs.push(res.message);
      } else {
        job.logs.push(
          `[${stTag}] 完成（总耗时 ${be.formatDurationZh(res.elapsedMs)}）：升级 ${res.upgradedArcs} 章 / ${res.upgradedScenes} 幕，合成 ${res.synthesizedSeries} 卷总览，累计 ${res.aliasesCount} 组别名、${res.glossaryCount} 条术语`
        );
      }
      job.progress = {
        ...job.progress,
        phase: 'done',
        event: 'done',
        percent: 100,
        etaMs: 0,
        elapsedMs: res.elapsedMs ?? (Date.now() - startedAtMs),
        updatedAtMs: Date.now(),
        currentLabel: res.message || '全部补全完成',
      };
      job.status = 'done';
      job.finishedAt = new Date().toISOString();
    } catch (e) {
      let saveErr = null;
      try {
        await be.idbSaveCorpus(pack);
      } catch (se) {
        saveErr = se;
      }
      clearLocalCaches();
      const aborted = abortCtrl.signal.aborted;
      job.error = saveErr
        ? `${e?.message || String(e)}（断点保存失败: ${saveErr?.message || String(saveErr)}）`
        : (e?.message || String(e));
      job.progress = {
        ...job.progress,
        phase: aborted ? 'aborted' : 'error',
        elapsedMs: Date.now() - (job.progress?.startedAtMs || startedAtMs),
        updatedAtMs: Date.now(),
        currentLabel: aborted
          ? (saveErr ? `已暂停，但断点保存失败: ${saveErr?.message || String(saveErr)}` : '已暂停，断点已保存')
          : `出错中断: ${job.error}`,
      };
      if (aborted) {
        job.status = saveErr ? 'error' : 'aborted';
        job.logs.push(
          saveErr
            ? `[error] 用户已暂停，但写入 ${getStorageDisplayName()} 失败（${saveErr?.message || String(saveErr)}）；请先导出 .lorepack 备份或稍后重试`
            : `[paused] 用户已暂停，已完成章节已写入 ${getStorageDisplayName()}，可随时点击开始继续断点续传`
        );
      } else {
        job.status = 'error';
        job.logs.push(`[error] ${job.error}`);
      }
      job.finishedAt = new Date().toISOString();
    } finally {
      buildLock.release();
      localJobControllers.delete(jobId);
    }
  })();

  return { ok: true, job };
}

export async function fetchJob(jobId) {
  if (!forceLocalMode && !String(jobId).startsWith('job_local_') && !String(jobId).startsWith('job_upg_')) {
    return reqJson(`/jobs/${encodeURIComponent(jobId)}`);
  }
  const job = localJobsMap.get(jobId);
  if (!job) throw new Error('job not found');
  return { ok: true, job };
}

export async function exportCorpusLorepack(id) {
  if (!forceLocalMode) {
    window.open(`/corpora/${encodeURIComponent(id)}/export`, '_blank');
    return;
  }
  const { pack } = await getLocalAgentAndPack(id);
  const blob = new Blob([JSON.stringify({ format: 'lorecodex-pack-v2', ...pack })], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${pack.id}.lorepack.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export async function exportCorpusLoreIndex(id) {
  if (!forceLocalMode) {
    window.open(`/corpora/${encodeURIComponent(id)}/export?mode=index`, '_blank');
    return;
  }
  const be = await getBrowserEngine();
  const { pack } = await getLocalAgentAndPack(id);
  const indexPack = be.buildLoreIndexPack(pack);
  const blob = new Blob([JSON.stringify(indexPack)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${indexPack.id}.loreindex.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export async function deleteCorpus(id) {
  const cid = String(id || '').trim();
  if (!cid) throw new Error('书库 ID 不能为空');
  if (!forceLocalMode) {
    return reqJson(`/corpora/${encodeURIComponent(cid)}`, { method: 'DELETE' });
  }
  const be = await getBrowserEngine();
  await be.idbDeleteCorpus(cid);
  if (typeof be.idbSetMeta === 'function') {
    await be.idbSetMeta(getDemoSeededKey(), true);
  }
  clearLocalCaches();
  const listRes = await fetchCorpora();
  return { ok: true, deleted: cid, ...listRes };
}

export async function purgeLegacyVectors() {
  if (!forceLocalMode) {
    return reqJson('/purge-vectors', { method: 'POST' });
  }
  const be = await getBrowserEngine();
  if (typeof be.idbPurgeAllTocVectors !== 'function') {
    return { ok: true, removedIdb: 0, removedStFiles: 0, totalRemoved: 0 };
  }
  const res = await be.idbPurgeAllTocVectors();
  const cur = await be.idbGetMeta('local_api_config', null);
  let clearedConfig = false;
  if (cur && typeof cur === 'object' && (cur.embedBase || cur.embedKey || cur.embedModel)) {
    const cleaned = { ...cur };
    delete cleaned.embedBase;
    delete cleaned.embedKey;
    delete cleaned.embedModel;
    await be.idbSetMeta('local_api_config', cleaned);
    clearedConfig = true;
  }
  clearLocalCaches();
  return { ...res, clearedConfig };
}

export const DEFAULT_WORKSHOP_URL = 'https://workshop.lena114.cc.cd';
const WORKSHOP_URL_KEY = 'lorecodex_workshop_url';

export function getWorkshopUrl() {
  try {
    const saved = String(localStorage.getItem(WORKSHOP_URL_KEY) || '').trim();
    if (saved && /^https?:\/\//i.test(saved)) return saved.replace(/\/+$/, '');
  } catch (_) {}
  return DEFAULT_WORKSHOP_URL;
}

export function setWorkshopUrl(url) {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  try {
    if (!clean) localStorage.removeItem(WORKSHOP_URL_KEY);
    else if (/^https?:\/\//i.test(clean)) localStorage.setItem(WORKSHOP_URL_KEY, clean);
  } catch (_) {}
  return getWorkshopUrl();
}

const WORKSHOP_TOKEN_KEY = 'lorecodex_workshop_token';

export function getWorkshopToken() {
  try { return String(localStorage.getItem(WORKSHOP_TOKEN_KEY) || '').trim(); } catch (_) { return ''; }
}

export function setWorkshopToken(tok) {
  const clean = String(tok || '').trim();
  try {
    if (!clean) localStorage.removeItem(WORKSHOP_TOKEN_KEY);
    else localStorage.setItem(WORKSHOP_TOKEN_KEY, clean);
  } catch (_) {}
  return getWorkshopToken();
}

function workshopAuthHeaders(token = '') {
  const t = String(token || getWorkshopToken()).trim();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

export async function fetchWorkshopRegistry(baseUrl = '', token = '') {
  const raw = String(baseUrl || getWorkshopUrl()).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error('工坊订阅源地址必须以 http:// 或 https:// 开头');
  }
  const regUrl = raw.endsWith('.json') ? raw : `${raw}/registry.json`;
  const res = await fetch(regUrl, { cache: 'no-store', headers: workshopAuthHeaders(token) });
  if (res.status === 401) {
    throw new Error('需要 Discord 服务器成员验证：请先登录工坊网页，点击右上角头像复制「插件访问令牌」填入上方输入框');
  }
  if (!res.ok) throw new Error(`拉取工坊目录失败 (HTTP ${res.status})`);
  const data = await res.json();
  if (!data || !Array.isArray(data.packs)) {
    throw new Error('工坊订阅源格式无效（缺少 packs 列表）');
  }
  return { ...data, baseUrl: raw.endsWith('.json') ? raw.replace(/\/[^/]+$/, '') : raw };
}

function bytesToBase64(uint8) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < uint8.length; i += chunk) {
    bin += String.fromCharCode(...uint8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export async function installWorkshopFullPack({ packMeta, corpusId, name, token = '' }) {
  if (!packMeta?.download_url) throw new Error('该工坊条目缺少下载地址');
  const res = await fetch(packMeta.download_url, { cache: 'no-store', headers: workshopAuthHeaders(token) });
  if (res.status === 401) throw new Error('访问令牌无效或已过期，请重新登录工坊网页复制个人令牌');
  if (!res.ok) throw new Error(`下载完整书包失败 (HTTP ${res.status})`);
  const packBytes = new Uint8Array(await res.arrayBuffer());
  const slug = String(corpusId || packMeta.slug || packMeta.id || 'workshop-book')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'workshop-book';

  return importCorpus({
    kind: 'novel',
    corpusId: slug,
    name: String(name || packMeta.title || slug).trim(),
    filename: `${slug}.lorepack.json`,
    contentBase64: bytesToBase64(packBytes),
    cleanAds: false,
    useLlm: false,
  });
}

export async function installWorkshopPackWithLocalSource({ packMeta, sourceFile, corpusId, name, token = '' }) {
  if (!packMeta?.download_url) throw new Error('该工坊条目缺少下载地址');
  if (!sourceFile) throw new Error('请选择对应的本地原著文件 (.txt / .md / .epub)');
  const idxRes = await fetch(packMeta.download_url, { cache: 'no-store', headers: workshopAuthHeaders(token) });
  if (idxRes.status === 401) throw new Error('访问令牌无效或已过期，请重新登录工坊网页复制个人令牌');
  if (!idxRes.ok) throw new Error(`下载索引包失败 (HTTP ${idxRes.status})`);
  const idxBytes = new Uint8Array(await idxRes.arrayBuffer());
  const srcBytes = new Uint8Array(await sourceFile.arrayBuffer());
  const slug = String(corpusId || packMeta.slug || packMeta.id || 'workshop-book')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'workshop-book';

  return importCorpus({
    kind: 'novel',
    corpusId: slug,
    name: String(name || packMeta.title || slug).trim(),
    filename: `${slug}.loreindex.json`,
    contentBase64: bytesToBase64(idxBytes),
    sourceFilename: sourceFile.name || 'novel.txt',
    sourceContentBase64: bytesToBase64(srcBytes),
    cleanAds: true,
    useLlm: false,
  });
}
