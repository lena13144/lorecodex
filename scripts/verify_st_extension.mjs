// Offline harness for extension/st-tree-lore/index.js.
// Builds a throwaway fake SillyTavern tree (stub script.js / extensions.js / slash-commands) plus a stub
// browser_engine.js whose tree agent records every search payload, then drives the real index.js through
// its generate_interceptor the same way SillyTavern's runGenerationInterceptors does.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_SRC = path.join(ROOT, 'extension', 'st-tree-lore');

const STUB_SCRIPT = `
export const extension_prompt_types = { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
export const extension_prompt_roles = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
export const event_types = new Proxy({}, { get: (_t, k) => String(k) });
export const eventSource = { on: (ev, fn) => { (globalThis.__lc.listeners[ev] ||= []).push(fn); } };
export function saveSettingsDebounced() {}
export function getRequestHeaders() {
  return { 'X-CSRF-Token': 'stub-csrf' };
}
export function setExtensionPrompt(tag, text, pos, depth, scan, role) {
  globalThis.__lc.prompts.push({ tag, text, pos, depth, scan, role });
}
`;
const STUB_EXTENSIONS = `
export const extension_settings = globalThis.__lc.extension_settings;
export function getContext() { return globalThis.__lc.context; }
`;
const STUB_WORLD_INFO = `
export const selected_world_info = ['demo_wb'];
export async function loadWorldInfo(name) {
  globalThis.__lc.worldbookLoads = (globalThis.__lc.worldbookLoads || 0) + 1;
  return globalThis.__lc.worldbooks?.[name] || null;
}
`;
const STUB_SLASH = 'export class SlashCommand { static fromProps(p) { return p; } }';
const STUB_PARSER = 'export class SlashCommandParser { static addCommandObject(c) { (globalThis.__lc.commands ||= {})[c.name] = c; } }';
const STUB_ENGINE = `
const noop = () => {};
export const idbListCorpora = async () => globalThis.__lc.packs;
export const idbListRuns = async () => globalThis.__lc.runs || [];
export const idbGetCorpus = async (id) => globalThis.__lc.packs.find((p) => p.id === id) || null;
export const idbSaveCorpus = async () => {};
export const idbDeleteCorpus = async () => {};
export const idbGetMeta = async (k, fb = null) => globalThis.__lc.meta?.[k] ?? fb;
export const idbSetMeta = async (k, value, { expectedRevision } = {}) => {
  if (k.startsWith('canon_queue:')) await globalThis.__lc.queueGate;
  else if (!k.startsWith('session:') && !k.startsWith('canon_roles:')) return;
  const meta = globalThis.__lc.meta ||= {};
  if (expectedRevision !== undefined && (meta[k]?.revision ?? 0) !== expectedRevision) return false;
  meta[k] = value;
  return true;
};
export const idbRecordRun = async () => ({ id: 'run_test' });
export const decodeTextBufferAuto = noop;
export const extractEpubTextInBrowser = noop;
export const buildNovelCorpusInBrowser = noop;
export const buildLoreCorpusInBrowser = noop;
export const isArcLlmDone = () => true;
export const upgradeBrowserCorpusWithLLM = noop;
export const estimateBrowserLlmUpgradePlan = noop;
export const inspectCorpusStructure = () => ({});
export const acquireCorpusBuildLock = () => ({ ok: true, release: noop });
export const formatDurationZh = (ms) => ms + 'ms';
export const normalizeBrowserStorageMode = (m) => (String(m || '').trim().toLowerCase() === 'st-files' ? 'st-files' : 'idb');
export const setBrowserStorageMode = (m, opts = {}) => { globalThis.__lc.storageMode = normalizeBrowserStorageMode(m); globalThis.__lc.storageOpts = opts; return globalThis.__lc.storageMode; };
export const normalizeCustomHeaders = (h) => (h && typeof h === 'object' && !Array.isArray(h) ? h : {});
export { parseWorldbookJson as parseLoreSenseWorldbook } from './engine/loresense/worldbook_adapter.js';
export { runSemanticWorldbookSearch, clearSwipeCache as clearLoreSenseSwipeCache } from './engine/loresense/retrieval_engine.js';
export { packWorldbookEntries, formatPromptPayload as formatLoreSensePayload } from './engine/loresense/injector.js';
export { mergeCachedSkillMeta, generateWorldbookSkillMeta } from './engine/loresense/skill_builder.js';
export { KNOWLEDGE_LAYERS, LAYER_LABELS, createEntityResolver, detectMissingCanonEntities, wikiToLoreSenseEntries, summarizeFastRecallForAgent, assembleUnifiedPrompt } from './engine/knowledge_layer.js';
export function createBrowserTreeAgent(pack) {
  globalThis.__lc.agentBuilds = (globalThis.__lc.agentBuilds || 0) + 1;
  return {
    id: pack.id, config: pack.config,
    getSceneText(id, { maxOrder }) {
      if (maxOrder > 0 && maxOrder < 2) return { blocked: true };
      return { node_id: id, order: 2, text: '手选原文' + id };
    },
    async search(payload, _cfg, opts = {}) {
      globalThis.__lc.payloads.push(payload);
      if (globalThis.__lc.onSearch) globalThis.__lc.onSearch(opts);
      if (globalThis.__lc.searchGate) await globalThis.__lc.searchGate;
      return globalThis.__lc.searchResult(payload);
    },
  };
}
`;

function buildFakeSt() {
  const stRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-st-'));
  const extDir = path.join(stRoot, 'scripts', 'extensions', 'third-party', 'st-tree-lore');
  fs.mkdirSync(path.join(stRoot, 'scripts', 'slash-commands'), { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(stRoot, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(stRoot, 'script.js'), STUB_SCRIPT);
  fs.writeFileSync(path.join(stRoot, 'scripts', 'extensions.js'), STUB_EXTENSIONS);
  fs.writeFileSync(path.join(stRoot, 'scripts', 'world-info.js'), STUB_WORLD_INFO);
  fs.writeFileSync(path.join(stRoot, 'scripts', 'slash-commands', 'SlashCommand.js'), STUB_SLASH);
  fs.writeFileSync(path.join(stRoot, 'scripts', 'slash-commands', 'SlashCommandParser.js'), STUB_PARSER);
  fs.copyFileSync(path.join(EXT_SRC, 'index.js'), path.join(extDir, 'index.js'));
  fs.cpSync(path.join(EXT_SRC, 'engine', 'loresense'), path.join(extDir, 'engine', 'loresense'), { recursive: true });
  for (const file of ['canon_jobs.js', 'engine/canon_research.js', 'engine/retrieval.js', 'engine/llm_stream.js']) {
    fs.copyFileSync(path.join(EXT_SRC, file), path.join(extDir, file));
  }
  fs.copyFileSync(path.join(EXT_SRC, 'engine', 'role_wiki.js'), path.join(extDir, 'engine', 'role_wiki.js'));
  fs.copyFileSync(path.join(EXT_SRC, 'engine', 'knowledge_layer.js'), path.join(extDir, 'engine', 'knowledge_layer.js'));
  fs.copyFileSync(path.join(EXT_SRC, 'engine', 'result_processors.js'), path.join(extDir, 'engine', 'result_processors.js'));
  fs.writeFileSync(path.join(extDir, 'browser_engine.js'), STUB_ENGINE);
  return { stRoot, extIndex: path.join(extDir, 'index.js') };
}

function installGlobals() {
  const lc = {
    listeners: {},
    prompts: [],
    payloads: [],
    extension_settings: {},
    context: { chat: [], name1: 'lena', name2: '特市' },
    packs: [{ id: 'demo', config: { name: 'Demo', prompt_framing: {} }, indexData: { arcs: [] }, textsData: {} }],
    searchGate: null,
    onSearch: null,
    searchResult: () => ({
      corpus_id: 'demo',
      scenes: [{ node_id: '0001', arc_title: '第一章', title: '雷达室', text: '苏璃：信号又来了。' }],
      guide: '导读 [0001]',
      took_ms: 1,
      turns: 2,
    }),
  };
  globalThis.__lc = lc;
  // Minimal jQuery stand-in: the interceptor path must work without the settings panel mounted.
  const empty = {
    length: 0,
    html() { return this; },
    text() { return this; },
    on() { return this; },
    off() { return this; },
    val() { return ''; },
    prop() { return this; },
    toggle() { return this; },
    show() { return this; },
    hide() { return this; },
    find() { return this; },
    append() { return this; },
    empty() { return this; },
    addClass() { return this; },
    removeClass() { return this; },
    attr() { return this; },
    css() { return this; },
    data() { return this; },
    trigger() { return this; },
  };
  globalThis.$ = () => empty;
  globalThis.jQuery = (fn) => { if (typeof fn === 'function') lc.uiBoot = fn; };
  globalThis.toastr = { warning() {}, info() {}, success() {}, error() {} };
  return lc;
}

const userMsg = (mes) => ({ is_user: true, is_system: false, name: 'lena', mes });
const aiMsg = (mes) => ({ is_user: false, is_system: false, name: '特市', mes });

async function testLibraryDialog(openWikiEditor) {
  const source = fs.readFileSync(path.join(EXT_SRC, 'index.js'), 'utf8');
  assert.match(source, /initialTab === 'canon' && !corpus/);
  assert.match(source, /initialTab !== 'canon' && !key/);
  const panel = source.slice(source.indexOf('class="lorecodex-sec lorecodex-resources"'), source.indexOf('id="lorecodex_last_preview"'));
  const advanced = panel.indexOf('<summary>高级选项</summary>');
  assert.ok(panel.includes('从历史记录选原文') && panel.indexOf('id="lorecodex_history"') < advanced);
  assert.ok(panel.includes('data-resource="canon"') && panel.indexOf('data-resource="canon"') < advanced);
  for (const id of ['wiki_open', 'memory_open', 'missing_canon', 'loresense_enabled']) {
    assert.ok(panel.indexOf('id="lorecodex_' + id + '"') > advanced, id);
  }
  const elements = new Map();
  const tabs = ['canon', 'wiki', 'memory'].map(tab => ({ dataset: { tab }, setAttribute() {} }));
  const element = () => ({
    dataset: {}, value: '', children: [], classList: { toggle() {} },
    close() { this.onclose?.(); }, remove() {}, removeEventListener() {},
    addEventListener() {}, setAttribute() {}, focus() {}, setSelectionRange() {}, showModal() {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    hasChildNodes() { return !!this.children.length; },
    contains(child) { return this.children.includes(child); },
    hasAttribute() { return false; },
    querySelectorAll(selector) { return selector === '[data-tab]' ? tabs : []; },
    querySelector(selector) {
      if (selector.startsWith('[data-')) assert(this.innerHTML.includes(selector.slice(1, -1)), selector);
      if (!elements.has(selector)) elements.set(selector, element());
      return elements.get(selector);
    },
  });
  const get = name => elements.get('[data-' + name + ']');
  const archive = { profiles: [], enabled: false };
  const people = [2, 42].map(sceneCount => ({ name: '人物' + sceneCount, aliases: ['人物' + sceneCount], sceneCount }));
  let single, batch, started, progress;
  globalThis.document = { body: element(), getElementById: () => null, createElement: element };
  try {
    openWikiEditor({
      initialTab: 'canon', corpus: 'demo', card: null, session: null, wiki: null, archive,
      loadCharacters: async name => name ? { scenes: [] } : { people, maxOrder: 2 },
      saveArchive: async (_, profiles) => { archive.profiles = profiles; },
      research: {
        subscribe(fn) { progress = fn; fn(null, false); },
        start(name, options) { single = [name, options.mode]; },
      },
      batchQueue: {
        subscribe() {}, getState: () => ({ options: {}, items: [] }),
        enqueue(names) { batch = names; }, start(options) { started = options.mode; },
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(tabs.map(t => t.disabled), [false, true, true]);
    assert.equal(get('person').textContent, '人物42');
    assert.equal(get('count').textContent, '原著索引 42 幕');
    assert.equal(get('card-match').textContent, '无需建档即可查原文。');
    assert.deepEqual(tabs.map(t => t.hidden), [false, true, true]);
    assert.equal(get('badges').children[0].textContent, '原作扮演档案未创建');
    assert.equal(get('tasks').hidden, true);
    await get('generate').onclick();
    assert.deepEqual(single, ['人物42', 'create']);
    progress({ name: single[0], budget: { mode: 'create', turns: 32 }, turn: 2,
      facts: [], elapsed: 1200, usage: { prompt: 10, completion: 20 } }, true);
    assert.equal(get('job').hidden, false);
    assert.equal(get('bar').value, 2);
    assert.equal(get('pause').hidden || get('stop').hidden, false);
    assert.equal(get('tasks').hidden, true);
    progress(null, false);
    for (const row of get('directory').children) {
      const box = row.children[0];
      box.checked = true;
      box.onchange();
    }
    assert.match(get('batch-generate').textContent, /已选 2 人/);
    await get('batch-generate').onclick();
    assert.deepEqual(batch, ['人物42', '人物2']);
    assert.equal(started, 'create');
    get('manual').onclick();
    assert.match(get('card').value, /## 身份与定位/);
    get('card').value += '同伴';
    get('card').oninput();
    await get('canon-accept').onclick();
    assert.deepEqual(archive.profiles[0].facts, []);
    assert(!archive.profiles[0].unfiled);
    assert.equal(get('canon-preview').hidden, false);
    assert.equal(get('badges').children[0].textContent, '原作档案已建档');
    assert(get('adapt').hidden);

    elements.clear();
    const adaptations = { revision: 0, roles: [] };
    const before = JSON.stringify(archive);
    openWikiEditor({
      initialTab: 'canon', initialName: '人物42', corpus: 'demo', card: { name: '特市' }, wiki: null,
      archive, adaptations, saveAdaptations: async roles => { adaptations.roles = roles; },
      loadCharacters: async () => ({ people, maxOrder: 2 }),
    });
    await new Promise(resolve => setImmediate(resolve));
    assert(!get('adapt').hidden);
    get('adapt').onclick();
    elements.get('textarea').value = '## 身份\n邮差\n## 口吻\n简短';
    await get('save-role').onclick();
    assert.equal(adaptations.roles[0].name, '人物42');
    assert(adaptations.roles[0].enabled);
    assert.match(get('adapt').textContent, /已启用/);
    get('adapt').onclick();
    await get('disable-role').onclick();
    assert(!adaptations.roles[0].enabled);
    assert.equal(JSON.stringify(archive), before);

    elements.clear();
    openWikiEditor({
      initialTab: 'canon', corpus: 'demo', card: { name: '特市' }, wiki: null,
      archive: { profiles: [], enabled: false },
      loadCharacters: async name => name ? { scenes: [] } : { people, maxOrder: 2 },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(tabs.map(t => t.hidden), [false, true, true]);
    assert.equal(get('card-match').textContent, '无需建档即可查原文。');

    elements.clear();
    const pages = ['HK416 的称呼', '可露凯的后期经历', 'HK4160'].map((title, i) =>
      ({ title, id: 'card_' + i, body: '人物资料', order: i === 1 ? 3 : null }));
    openWikiEditor({
      initialTab: 'wiki', corpus: 'demo', card: { name: '特市' }, wiki: { enabled: false, pages },
      archive: { profiles: [], enabled: true }, save: async () => {},
      loadCharacters: async name => name ? { scenes: [] } : {
        people: [{ name: '可露凯', aliases: ['可露凯', 'hk416'], sceneCount: 7 }], maxOrder: 2,
      },
    });
    assert.deepEqual(tabs.map(t => t.hidden), [false, false, false]);
    tabs[0].onclick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(get('count').textContent, '原著索引 7 幕');
    assert.equal(get('card-match').textContent, '本卡 Wiki 1 页（读取已关） · HK416 的称呼。无需建档即可查原文。');
    tabs[1].onclick();
    get('enable').checked = true;
    await get('save').onclick();
    tabs[0].onclick();
    assert.equal(get('card-match').textContent, '本卡 Wiki 1 页 · HK416 的称呼。无需建档即可查原文。');
  } finally { delete globalThis.document; }
}

async function testRetrievalLadder() {
  const { runSemanticWorldbookSearch } = await import('../extension/st-tree-lore/engine/loresense/retrieval_engine.js');
  const { createTreeAgentCore } = await import('../extension/st-tree-lore/engine/tree_agent.js');
  const rr = { rerankBase: 'https://mock.local/v1', rerankKey: 'rr', rerankModel: 'rank' };
  const llm = { llmBase: 'https://mock.local/v1', llmKey: 'chat', llmModel: 'chat' };
  const dec = { decisionKeys: 'dec-test', decisionBase: 'https://mock.local/v1beta/decisions' };
  const query = '信号塔';
  const calls = [];
  let failRank = false, failChat = false, failDecision = true;
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    assert(!opts.body.includes('禁区'));
    if (url.endsWith('/rerank')) {
      calls.push('rerank');
      return failRank ? new Response('', { status: 503 }) : Response.json({
        results: body.documents.map((_, index) => ({ index, relevance_score: 0.95 })),
      });
    }
    if (url.endsWith('/chat/completions')) {
      calls.push('llm');
      if (failChat) return new Response('', { status: 500 });
      const content = JSON.stringify({ decisions: [{ index: 0, relevance: 1, need: 1 }] });
      return Response.json({ choices: [{ message: { content } }] });
    }
    calls.push('decision');
    if (!failDecision) return Response.json({ answers: { s_0: { score: 3 } } });
    return new Response('', { status: 429 });
  };
  const sense = config => runSemanticWorldbookSearch({
    entries: [{ uid: 1, key: ['远方'], content: '高塔上的灯光' }],
    chatMessages: [userMsg(query)], config: { ...config, bypassCache: true }, fetchImpl,
  });
  for (const [cfg, mode] of [[llm, 'llm'], [rr, 'rerank']]) {
    const result = await sense(cfg);
    assert.equal(result.modeUsed, mode);
    assert.equal(result.selected.length, 1);
  }
  const missing = await sense({ ...rr, mode: 'decision' });
  assert.match(missing.fallbackNote, /未配置.*Rerank/);
  calls.length = 0;
  const all = { ...dec, ...rr, ...llm };
  await sense({ ...all, mode: 'local' });
  assert.deepEqual(calls, []);
  for (const mode of ['rerank', 'llm', 'local']) {
    failRank = mode !== 'rerank';
    failChat = mode === 'local';
    const result = await sense({ ...all, decisionKeys: 'test-' + mode });
    assert.equal(result.modeUsed, mode);
    assert.match(result.trace.fallbackNote, /429.*Rerank/);
    assert.deepEqual(calls.splice(0), failRank ? ['decision', 'rerank', 'rerank', 'llm'] : ['decision', 'rerank']);
  }
  const scenes = [{ node_id: 'n1', title: query, order: 1 }, { node_id: 'n2', title: query + '禁区', order: 2 }];
  const agent = createTreeAgentCore({ id: 'test', config: { name: 'test' },
    indexData: { arcs: [{ arc_id: '1', title: query, order: 1, scenes }] },
    textsData: Object.fromEntries(scenes.map(s => [s.node_id, { arc_id: '1', text: s.title }])) });
  const payload = { query, maxOrder: 1, roleWiki: { pages: scenes.map(s => ({
    id: s.node_id, order: s.order, title: s.title, body: s.title,
  })) } };
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    failRank = false;
    const chat = { chatBase: llm.llmBase, chatKey: llm.llmKey, llmStream: false };
    for (const [cfg, engine] of [[{}, 'local-direct'], [rr, 'rerank-direct'], [{ ...dec, ...rr }, 'rerank-direct'],
      [chat, 'local-direct']]) {
      const steps = [];
      const out = await agent.search(payload, cfg, { onProgress: d => steps.push(d) });
      assert.equal(out.engine, engine, out.fallback_note);
      assert.deepEqual(out.scenes.map(s => s.node_id), ['n1']);
      assert.deepEqual(out.wiki_pages.map(p => p.id), ['n1']);
      assert.deepEqual(out.trace_steps.map(s => s.summary), steps.map(s => s.summary));
      assert.equal(steps.at(-1).stage, 'done');
      if (cfg.chatKey || cfg.decisionKeys) assert(out.fallback_note && out.trace.includes(out.fallback_note));
      if (!cfg.rerankKey && !cfg.chatKey) assert.equal(calls.length, 0);
    }
    failDecision = false;
    const success = await agent.search(payload, { ...dec, decisionKeys: 'fresh-decision' });
    assert.equal(success.engine, 'decision-direct');
    assert.deepEqual(success.scenes.map(s => s.node_id), ['n1']);
    failDecision = failRank = true;
    const degraded = await agent.search(payload, { ...dec, ...rr, decisionKeys: 'fail-decision' });
    assert.equal(degraded.engine, 'local-direct');
    assert.match(degraded.fallback_note, /429.*重排直出.*Rerank.*纯本地/);
    assert.deepEqual(degraded.scenes.map(s => s.node_id), ['n1']);
    await assert.rejects(agent.search({ ...payload, canonResearch: {} }, {}), /手动编写/);
    await assert.rejects(agent.search(payload, {}, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  } finally {
    globalThis.fetch = original;
  }
}

export async function testStExtension() {
  await testRetrievalLadder();
  console.log('\n[7.6/9] Testing SillyTavern extension trigger (generate_interceptor, literal-only retrieval input)...');

  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_SRC, 'manifest.json'), 'utf8'));
  const rootManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.strictEqual(manifest.generate_interceptor, 'loreCodexGenerateInterceptor', 'extension manifest must declare generate_interceptor');
  assert.strictEqual(rootManifest.generate_interceptor, manifest.generate_interceptor, 'root manifest must declare the same interceptor');

  const lc = installGlobals();
  const { stRoot, extIndex } = buildFakeSt();
  try {
    await import(pathToFileURL(extIndex).href);
    const interceptor = globalThis[manifest.generate_interceptor];
    assert.strictEqual(typeof interceptor, 'function', 'index.js must register the interceptor on globalThis');
    assert(!lc.listeners.WORLDINFO_ENTRIES_LOADED, 'retrieval must not listen to WORLDINFO_ENTRIES_LOADED');
    assert(!lc.listeners.GENERATION_STARTED, 'retrieval must not hook GENERATION_STARTED');

    const run = async (chat, type = 'normal') => {
      lc.prompts.length = 0;
      lc.payloads.length = 0;
      lc.context.chat = chat;
      await interceptor(chat, 8192, () => {}, type);
    };

    // Before any corpus is loaded the interceptor must fail soft and clear.
    await run([userMsg('你好')]);
    const settings = lc.extension_settings.st_tree_lore;
    assert(settings && settings.enabled === true, 'getSettings must seed defaults');
    for (const gone of ['customFollowUpHint', 'customBoilerplateRegex', 'customSummaryPriorityRegex']) {
      assert(!(gone in settings), `removed setting ${gone} must not be seeded`);
    }
    assert(lc.prompts.length >= 1 && lc.prompts.every((p) => p.text === ''), 'missing corpus must clear the injection');

    settings.localMode = true;
    settings.corpus = 'demo';
    assert.strictEqual(settings.storageMode, 'idb', 'storageMode must default to idb');
    assert.strictEqual(typeof globalThis.__loreCodexTestHooks?.refreshCorpora, 'function', 'index.js must expose refreshCorpora test hook');
    await globalThis.__loreCodexTestHooks.refreshCorpora();
    assert.strictEqual(lc.storageMode, 'idb', 'refreshCorpora applies idb storageMode');
    settings.storageMode = 'st-files';
    await globalThis.__loreCodexTestHooks.refreshCorpora();
    assert.strictEqual(lc.storageMode, 'st-files', 'refreshCorpora applies st-files storageMode');
    assert.strictEqual(typeof lc.storageOpts?.getHeaders, 'function', 'setBrowserStorageMode receives ST getRequestHeaders callback');
    assert.strictEqual(lc.storageOpts.getHeaders()['X-CSRF-Token'], 'stub-csrf', 'getHeaders callback returns ST CSRF header');
    settings.storageMode = 'idb';
    await globalThis.__loreCodexTestHooks.refreshCorpora();

    {
      const { refreshCorpora, getLastTiming } = globalThis.__loreCodexTestHooks;
      const [book] = lc.packs;
      const lookup = () => run([userMsg('same book')]);
      book.updatedAt = '2026-01-01T00:00:00Z';
      await refreshCorpora();
      await lookup();
      const builds = lc.agentBuilds;
      assert.equal(getLastTiming().agentHit, false);
      assert.ok(getLastTiming().search >= 0 && getLastTiming().history >= 0);
      await lookup();
      assert.equal(lc.payloads.length, 0);
      assert.equal(getLastTiming().search, undefined, 'reroll must not show old timings');
      lc.packs = [{ ...book }];
      await refreshCorpora();
      await run([userMsg('a different question')]);
      assert.equal(lc.agentBuilds, builds, 'read-only refresh should retain the index');
      assert.equal(getLastTiming().agentHit, true);
      assert.ok(getLastTiming().total >= 0 && getLastTiming().build == null);
      for (const patch of [{ updatedAt: '2026-01-02T00:00:00Z' }, { rev: 2 }]) {
        lc.packs = [{ ...lc.packs[0], ...patch }];
        await refreshCorpora();
        await run([userMsg('a different question')]);
        assert.equal(lc.payloads.length, 1, 'book updates invalidate reroll too');
        assert.equal(getLastTiming().agentHit, false);
      }
      settings.storageMode = 'st-files';
      await refreshCorpora();
      await lookup();
      assert.equal(getLastTiming().agentHit, false, 'never share agents across backends');
      const saved = lc.packs;
      lc.packs = [];
      await refreshCorpora();
      lc.packs = saved;
      await refreshCorpora();
      settings.corpus = 'demo';
      await lookup();
      assert.equal(getLastTiming().agentHit, false, 'deletion evicts the old edition');
      settings.storageMode = 'idb';
      await refreshCorpora();
    }

    // 1) Literal input only: AI-side markers and memory-recall blocks are ignored, no state hints.
    await run([
      aiMsg('上次的事我还记得。【查原文：M4 塔顶原话】'),
      userMsg('<details>思考</details>我们晚上吃什么？\n# 记忆召回\nAM0012 莱娅曾经说过……'),
    ]);
    assert.strictEqual(lc.payloads.length, 1, 'exactly one search per generation');
    let p = lc.payloads[0];
    assert.strictEqual(p.query, '我们晚上吃什么？', 'query is the cleaned literal user text');
    assert.strictEqual(p.onDemand, '', 'an AI-side 【查原文】 marker must not trigger on-demand retrieval');
    assert(!('activeStateHints' in p), 'payload must not carry world-info state hints');
    assert(Array.isArray(p.recentChat) && p.recentChat.length === 2, 'recent turns are still passed');
    assert.strictEqual(p.sceneAnchor.charName, '特市');
    const injected = lc.prompts.filter((x) => x.text).pop();
    assert(injected, 'a hit must be injected');
    assert(injected.text.includes('苏璃：信号又来了。'), 'scene text injected');
    assert(!/查原文|追查/.test(injected.text), 'injection must not carry the follow-up marker hint');
    assert.strictEqual(injected.depth, 1);
    assert.strictEqual(p.sessionRecall, undefined, 'bare AM ids (content lives in world info) must not be forwarded');
    assert.strictEqual(p.maxTurns, 8, 'retrieval turn limit defaults to 8');
    settings.maxTurns = 20;
    await run([userMsg('轮数上限测试')]);
    assert.strictEqual(lc.payloads[0].maxTurns, 12, 'maxTurns is clamped to 12');
    settings.maxTurns = 8;

    {
      const { updateCarry } = globalThis.__loreCodexTestHooks;
      lc.context.chatId = 'carry-test';
      const previewText = {};
      const preview = { querySelector: () => previewText };
      const input = { value: '1', nextElementSibling: { textContent: '摄影棚' },
        closest: () => ({ querySelector: () => preview }) };
      const list = { replaceChildren() {}, querySelectorAll: () => [input] };
      const picker = { open: true, dataset: {}, querySelector: () => list };
      const show = () => globalThis.__loreCodexTestHooks.showHistory(picker);
      await show();
      assert.match(list.textContent, /还没有可选的原文/);
      const record = { corpus_id: 'demo', ts: Date.now(), input: { query: '上次 <婚纱>' },
        output: { scenes: [{ node_id: '1', title: '摄影棚', text: '原文', order: 1 },
          { node_id: '2', title: '剧透', text: '后文', order: 3 }] } };
      lc.runs = [record, { ...record, input: {query: '另一条'} },
        { ...record, corpus_id: 'other', input: {query: '其他书库'} }];
      const oldLimit = settings.maxOrder;
      settings.maxOrder = 2;
      await show();
      assert.match(list.innerHTML, /上次 &lt;婚纱&gt;[\s\S]*摄影棚[\s\S]*另一条/);
      assert.doesNotMatch(list.innerHTML, /剧透|其他书库/);
      preview.open = true;
      preview.ontoggle();
      assert.equal(previewText.textContent, '原文');
      input.checked = true;
      input.onchange();
      assert.deepEqual(updateCarry({ corpusId: 'demo' }).ids, ['1']);
      input.checked = false;
      input.onchange();
      assert.deepEqual(updateCarry({ corpusId: 'demo' }).ids, []);
      settings.maxOrder = oldLimit;
      const pick = (nodeId, selected = true) => updateCarry({ corpusId: 'demo', nodeId, selected }).ids;
      assert.ok(updateCarry({ corpusId: 'other', nodeId: '0001', selected: true }).error);
      assert.deepEqual(pick('0001'), ['0001']);
      pick('0002');
      assert.deepEqual(pick('0002', false), ['0001']);
      const msg = [userMsg('再读一次')];
      await run(msg, 'quiet');
      await run(msg);
      const text = lc.prompts.at(-1).text;
      assert.ok(text.includes('手选原文0001') && !text.includes('手选原文0002'));
      assert.equal(text.split('[node:0001]').length, 2);
      assert.deepEqual(pick(), []);
      await run(msg, 'swipe');
      assert.ok(!lc.prompts.at(-1).text.includes('手选原文'));
      pick('0002');
      await run(msg);
      assert.ok(lc.prompts.at(-1).text.includes('手选原文0002') && lc.prompts.at(-1).text.includes('信号又来了'));
      const savedSearch = lc.searchResult;
      lc.searchResult = () => ({ skip: true, scenes: [], guide: '不应携带' });
      pick('0002');
      pick('0003');
      await run(msg);
      assert.match(lc.prompts.at(-1).text, /手选原文0002[\s\S]*手选原文0003/);
      assert.ok(!lc.prompts.at(-1).text.includes('不应携带'));
      pick('0003');
      const savedOrder = settings.maxOrder;
      settings.maxOrder = 1;
      await run(msg);
      assert.equal(lc.prompts.at(-1).text, '');
      settings.maxOrder = 0;
      lc.searchResult = () => { throw new Error('offline search failure'); };
      pick('0003');
      await run(msg);
      assert.ok(lc.prompts.at(-1).text.includes('手选原文0003'));
      lc.searchResult = () => ({ skip: true, scenes: [] });
      settings.maxOrder = savedOrder;
      pick('0002');
      lc.context.chatId = 'different';
      await run(msg);
      assert.equal(lc.prompts.at(-1).text, '');
      assert.deepEqual(pick(), []);
      delete lc.context.chatId;
      lc.searchResult = savedSearch;
    }

    // 1b) Database recall in the real wrapper format: keep only "id(summary)" items, drop bare ids and <supplement>.
    await run([
      userMsg(
        '以下是用户的本轮输入：\n<本轮用户输入>\n看向两份报告所代表的异常，随后开始思考\n</本轮用户输入>\n\n' +
          '以下输入的代码为接下来剧情相关记忆条目的对应的索引编码。\n<recall>\n# 记忆召回\n## 从总结大纲索引\n' +
          'AM0022(芙拉米尔最初交代异常物收容委托规则及追查蓝蝶线索的背景), AM0057, AM0092（Lena拍板主动出击并先赴老钟表行走手续）\n\n' +
          '---\n合计：3条（全部来自总结大纲）\n</recall>\n\n<supplement>\n# 补充信息（6-8条）\n- [背景设定] 特市物价锚点(1公斤原型食物2大洋国元)\n</supplement>'
      ),
    ]);
    p = lc.payloads[0];
    assert.strictEqual(p.query, '看向两份报告所代表的异常，随后开始思考', 'wrapper and recall block stripped from query');
    assert.deepStrictEqual(
      p.sessionRecall,
      ['AM0022 芙拉米尔最初交代异常物收容委托规则及追查蓝蝶线索的背景', 'AM0092 Lena拍板主动出击并先赴老钟表行走手续'],
      'session recall keeps id(summary) items only'
    );

    // 2) The user literally asks for the original line → onDemand = the query.
    await run([userMsg('M4 当时在塔顶说的原话是什么？')]);
    p = lc.payloads[0];
    assert.strictEqual(p.onDemand, p.query, "the user's explicit quote request drives onDemand");

    // 3) quiet generations are ignored entirely.
    await run([userMsg('M4 原话')], 'quiet');
    assert.strictEqual(lc.payloads.length, 0, 'quiet generations must not search');
    assert.strictEqual(lc.prompts.length, 0, 'quiet generations must not touch the injection');

    // 4) Disabled → clear stale injection, no search.
    settings.enabled = false;
    await run([userMsg('还记得吗')]);
    assert.strictEqual(lc.payloads.length, 0);
    assert(lc.prompts.length === 1 && lc.prompts[0].text === '', 'disabling must clear the previous injection');
    settings.enabled = true;

    // 5) No user text → clear.
    await run([aiMsg('只有角色在说话')]);
    assert.strictEqual(lc.payloads.length, 0);
    assert(lc.prompts.length === 1 && lc.prompts[0].text === '', 'no user input must clear the injection');

    // 6) A stopped request may settle after its replacement, even when the same turn is retried.
    for (const retry of [false, true]) {
      let release;
      lc.searchGate = new Promise((r) => { release = r; });
      let signal;
      lc.onSearch = (opts) => { signal = opts.signal; };
      const old = userMsg(retry ? '停止后原样重试' : '第一次的问题');
      const next = retry ? old : userMsg('第二次的问题');
      const first = run([old]);
      await new Promise((resolve) => setImmediate(resolve));
      assert(signal && !signal.aborted, 'first generation must have started');
      lc.onSearch = null;
      lc.searchGate = null;
      await run([next]);
      assert(signal.aborted, 'new generation must cancel old retrieval');
      assert.deepStrictEqual(lc.payloads.map((p) => p.query), [next.mes], 'latest generation must search');
      assert(lc.prompts.at(-1)?.text, 'replacement must inject');
      const afterReplacement = [...lc.prompts];
      release();
      await first;
      assert.deepStrictEqual(lc.prompts, afterReplacement, 'late completion must not touch the newer prompt');
      await run([next], 'swipe');
      assert.strictEqual(lc.payloads.length, 0, 'late completion must not overwrite the newer cache');
    }

    // 6b) The interceptor's chat is ST's coreChat (prompt-only regex applied, attachments appended); retrieval
    //     must read the raw chat from getContext() instead.
    lc.prompts.length = 0;
    lc.payloads.length = 0;
    lc.context.chat = [userMsg('雷达室那晚说了什么')];
    await interceptor([{ ...userMsg('<被正则改写的提示词版本>') }], 8192, () => {}, 'normal');
    assert.strictEqual(lc.payloads[0]?.query, '雷达室那晚说了什么', 'retrieval reads the raw chat, not the regexed coreChat');

    // 7) depth 0 is honoured (used to be coerced to 1).
    settings.depth = 0;
    await run([userMsg('雷达室那晚')]);
    assert.strictEqual(lc.prompts.filter((x) => x.text).pop()?.depth, 0, 'depth 0 must be preserved');
    settings.depth = 1;

    // 8) Progress chip above the chat input: shown during the search, updated from onProgress, removed afterwards.
    {
      const mkEl = (tag) => ({
        tag,
        className: '',
        textContent: '',
        attrs: {},
        hidden: true,
        insertAdjacentHTML(_, row) { this.rows = (this.rows || '') + row; },
        children: [],
        parentNode: null,
        setAttribute(k, v) { this.attrs[k] = v; },
        set innerHTML(html) {
          this.children = [...html.matchAll(/class="([^"]+)"/g)].map((m) => Object.assign(mkEl('span'), { className: m[1] }));
        },
        querySelector(sel) { return this.children.find((c) => '.' + c.className === sel) || null; },
      });
      const formSheld = {
        id: 'form_sheld',
        kids: [],
        cls: new Set(),
        classList: { add(c) { formSheld.cls.add(c); }, remove(c) { formSheld.cls.delete(c); } },
        appendChild(el) { el.parentNode = this; this.kids.push(el); },
        removeChild(el) { this.kids = this.kids.filter((k) => k !== el); el.parentNode = null; },
      };
      globalThis.document = { getElementById: (id) => (id === 'form_sheld' ? formSheld : null), createElement: mkEl };
      let seenDuring = null, preview = '';
      const jq = globalThis.$, search = lc.searchResult;
      const step = { stage: 'fallback', engine: 'local-direct', summary: '回退 <测试>', ms: 1 };
      lc.searchResult = () => ({ ...search(), engine: step.engine, fallback_note: '超时', trace_steps: [step] });
      globalThis.$ = sel => sel === '#lorecodex_last_preview'
        ? { length: 1, html(value) { preview = value; } } : jq(sel);
      lc.onSearch = (opts) => {
        const chip = formSheld.kids.find((k) => k.className === 'lorecodex-progress');
        assert(chip, 'progress chip must be mounted inside #form_sheld while searching');
        assert.strictEqual(typeof opts.onProgress, 'function', 'local search must receive onProgress');
        opts.onProgress({ turn: 2, kind: 'tool', toolNames: ['read_scene'] });
        seenDuring = chip.querySelector('.lorecodex-progress-text').textContent;
        const toggle = chip.querySelector('.lorecodex-trace-toggle');
        toggle.onclick();
        opts.onProgress(step);
        assert.equal(toggle.attrs['aria-expanded'], 'true');
        assert.match(chip.querySelector('.lorecodex-timeline').rows, /回退 &lt;测试&gt;/);
        assert.match(chip.querySelector('.lorecodex-progress-time').textContent, /1 步/);
      };
      try {
        await run([userMsg('雷达室那晚的信号')]);
        assert.match(preview, /纯本地[\s\S]*已回退[\s\S]*超时[\s\S]*lorecodex-timeline[\s\S]*回退 &lt;测试&gt;/);
      } finally {
        globalThis.$ = jq;
        lc.searchResult = search;
        lc.onSearch = null;
        delete globalThis.document;
      }
      assert.strictEqual(seenDuring, 'LoreCodex 翻书中 · 第 2 轮 · 精读原文', 'progress text reflects streamed tool calls');
      assert(!formSheld.kids.length && !formSheld.cls.size, 'progress chip and host class must be removed after the search');
    }

    // 9) Reroll / continue with the same user message reuses the last injection instead of searching again.
    {
      const u = userMsg('塔顶那一夜发生了什么');
      await run([u, aiMsg('第一次回复')]);
      assert.strictEqual(lc.payloads.length, 1, 'first generation searches');
      const firstText = lc.prompts.filter((x) => x.text).pop()?.text;
      await run([u]); // swipe: ST pops the old reply, same user message
      assert.strictEqual(lc.payloads.length, 0, 'reroll with the same user message must not search again');
      assert.strictEqual(lc.prompts.filter((x) => x.text).pop()?.text, firstText, 'reroll re-injects the same block');
      await run([u, aiMsg('第二次回复')], 'continue');
      assert.strictEqual(lc.payloads.length, 0, 'continue reuses too');
      await run([aiMsg('她在巴黎'), u]);
      await run([aiMsg('她在东京'), u], 'regenerate');
      assert.strictEqual(lc.payloads[0]?.recentChat[0].text, '她在东京', 'editing prior dialogue invalidates the cached retrieval');
      await run([aiMsg('她在东京'), u, aiMsg('待替换的回复')], 'swipe');
      assert.strictEqual(lc.payloads.length, 0, 'only the trailing reply changed');
      await run([{ ...u, mes: '塔顶那一夜发生了什么？说详细点' }]);
      assert.strictEqual(lc.payloads.length, 1, 'an edited user message searches again');
      settings.maxOrder = 3;
      await run([{ ...u, mes: '塔顶那一夜发生了什么？说详细点' }]);
      assert.strictEqual(lc.payloads.length, 1, 'changing retrieval settings searches again');
      settings.maxOrder = 0;
      settings.reuseOnReroll = false;
      await run([u]);
      await run([u]);
      assert.strictEqual(lc.payloads.length, 1, 'reuseOnReroll=false searches every time');
      const draft = aiMsg('初稿');
      lc.context.extensionPrompts = { auto_rewrite_job_draft: {}, auto_rewrite_job_feedback: {} };
      for (const type of ['swipe', 'normal']) {
        await run([u, draft], type);
        assert.equal(lc.payloads.length, 0, 'Auto Rewrite and tool continuations skip retrieval');
        assert.equal(lc.prompts.length, 0, 'keep the existing injection untouched');
      }
      delete lc.context.extensionPrompts.auto_rewrite_job_feedback;
      await run([u, draft], 'swipe');
      assert.equal(lc.payloads.length, 1, 'an unpaired prompt must not suppress ordinary swipes');
      delete lc.context.extensionPrompts;
      const feedback = { ...userMsg('重写'), extra: { auto_rewrite_temporary: { id: 'job', sourceIndex: 1 } } };
      await run([u, draft, feedback]);
      assert.equal(lc.payloads.length, 0, 'legacy temporary feedback skips retrieval');
      assert.equal(lc.prompts.length, 0);
      await run([u, draft, feedback, aiMsg('新稿'), userMsg('重写')]);
      assert.equal(lc.payloads.length, 1, 'real user input resumes retrieval');
      settings.reuseOnReroll = true;
      // A skipped (no-hit) retrieval should also be reused on reroll instead of searching again.
      const okResult = lc.searchResult;
      lc.searchResult = () => ({ skip: true, reason: '无相关条目', took_ms: 1, turns: 1, scenes: [], chunks: [], outlines: [] });
      const s = userMsg('今天天气真不错');
      await run([s]);
      assert.strictEqual(lc.payloads.length, 1, 'initial skip searches once');
      await run([s, aiMsg('是啊')], 'swipe');
      assert.strictEqual(lc.payloads.length, 0, 'reroll after a skipped retrieval must reuse the skip instead of searching again');
      assert(lc.prompts.some((p) => p.tag === 'lorecodex_context' && p.text === ''), 'reused skip keeps injection cleared');
      lc.searchResult = okResult;
      // A failed search leaves nothing to reuse.
      lc.searchResult = () => { throw new Error('boom'); };
      const v = userMsg('失败之后再重roll');
      await run([v]);
      lc.searchResult = okResult;
      await run([v]);
      assert.strictEqual(lc.payloads.length, 1, 'a failed retrieval must not be cached');
    }

    // 10) Unified LoreSense -> Tree Agent -> Single Assembler pipeline (and standalone LoreSense mode when Tree Agent is disabled).
    {
      lc.worldbooks = {
        demo_wb: {
          entries: {
            '0': { uid: 0, comment: '霜鸣刃', key: ['霜鸣刃'], content: '寒铁锻造的长剑，能斩断以太屏障。', constant: false, disable: false, order: 100 },
          },
        },
      };
      settings.loreSenseEnabled = true;
      settings.loreSenseMode = 'local';
      await run([userMsg('拔出霜鸣刃迎战！')]);
      const unifiedPrompt = lc.prompts.find((p) => p.tag === 'lorecodex_context' && p.text);
      assert(unifiedPrompt && unifiedPrompt.text.includes('霜鸣刃') && unifiedPrompt.text.includes('世界书设定'), 'Unified mode must assemble matched worldbook entry into <lorecodex_context>');
      assert(!lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text), 'Unified mode must not double-inject into <loresense_worldbook>');
      assert(lc.payloads[0]?.fastRecall?.worldbook?.some((w) => w.title === '霜鸣刃'), 'Tree Agent must receive LoreSense fastRecall worldbook summary');
      const lsSnap = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnap && lsSnap.selected.length === 1 && lsSnap.selected[0].title === '霜鸣刃', 'LoreSense snapshot must expose selected entries');
      assert(lsSnap.selected[0].sources.includes('keyword') && lsSnap.selected[0].reason.includes('霜鸣刃'), 'LoreSense snapshot must expose why each entry was selected');

      // Tree Agent can explicitly trim fast-recalled worldbook entries via selected_worldbook_ids.
      const prevSearchResult = lc.searchResult;
      lc.searchResult = (p) => ({ ...prevSearchResult(p), selected_worldbook_ids: [] });
      await run([userMsg('拔出霜鸣刃但是本轮不用世界书')]);
      const trimmedPrompt = lc.prompts.find((p) => p.tag === 'lorecodex_context' && p.text);
      assert(trimmedPrompt && !trimmedPrompt.text.includes('霜鸣刃'), 'Tree Agent selected_worldbook_ids=[] must trim worldbook entry from unified output');
      lc.searchResult = prevSearchResult;

      // Standalone LoreSense mode (Tree Agent disabled) still injects directly to <loresense_worldbook> at Depth 3.
      settings.enabled = false;
      await run([userMsg('仅开世界书拔出霜鸣刃！')]);
      const standaloneLs = lc.prompts.find((p) => p.tag === 'loresense_worldbook' && p.text);
      assert(standaloneLs && standaloneLs.text.includes('霜鸣刃') && standaloneLs.depth === 3, 'Standalone LoreSense must inject matched worldbook entry at depth 3');
      settings.enabled = true;

      // A superseded worldbook load must not clear the later injection when it resolves empty.
      {
        const currentBook = lc.worldbooks.demo_wb;
        let finishOldLoad;
        lc.worldbooks.demo_wb = new Promise((resolve) => { finishOldLoad = resolve; });
        const oldTurn = run([userMsg('旧请求')]);
        await new Promise((resolve) => setImmediate(resolve));
        lc.worldbooks.demo_wb = currentBook;
        await run([userMsg('新的霜鸣刃请求')]);
        const latest = lc.prompts.find((p) => p.tag === 'lorecodex_context' && p.text);
        assert(latest?.text.includes('霜鸣刃'), 'newer unified injection must include worldbook');
        finishOldLoad(null);
        await oldTurn;
        assert.deepStrictEqual(lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text), [latest]);
      }

      // 10a) LoreSense swipe cache must hit even when ctx.chat still holds the AI reply being swiped AND entry has sticky/cooldown.
      lc.worldbooks = {
        demo_wb: {
          entries: {
            '0': { uid: 0, comment: '霜鸣刃', key: ['霜鸣刃'], content: '寒铁锻造的长剑，能斩断以太屏障。', constant: false, disable: false, order: 100, sticky: 2, cooldown: 2 },
          },
        },
      };
      const lsUser = userMsg('再试一次拔出霜鸣刃！');
      await run([lsUser], 'normal');
      const lsSnapFirst = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnapFirst && !lsSnapFirst.reused && lsSnapFirst.selected.length === 1, 'first LoreSense turn must not be marked reused');
      // Simulate real ST swipe: ctx.chat still has the old AI reply at tail while interceptor `chat` has popped it.
      lc.prompts.length = 0;
      lc.payloads.length = 0;
      lc.context.chat = [lsUser, aiMsg('第一次生成的回复，准备向右滑重roll')];
      await interceptor([lsUser], 8192, () => {}, 'swipe');
      const lsSnapSwipe = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnapSwipe && lsSnapSwipe.reused === true && lsSnapSwipe.selected.length === 1, 'LoreSense swipe with trailing AI reply in ctx.chat and sticky/cooldown must reuse cache');
      // Also verify reuseOnReroll=false bypasses LoreSense swipe cache.
      settings.reuseOnReroll = false;
      lc.prompts.length = 0;
      lc.payloads.length = 0;
      lc.context.chat = [lsUser, aiMsg('第二次生成的回复')];
      await interceptor([lsUser], 8192, () => {}, 'swipe');
      const lsSnapNoReuse = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnapNoReuse && lsSnapNoReuse.reused === false, 'reuseOnReroll=false must bypass LoreSense swipe cache');
      settings.reuseOnReroll = true;

      // 10a-2) Hidden leading system messages (e.g. summarized/hidden floors in long chats) must NOT cause
      // resolveRawMessagesForTurn to slice the leading hidden floors and return "无有效对话内容".
      const hiddenPrefix = Array.from({ length: 20 }, (_, i) => ({ is_user: i % 2 === 0, is_system: true, name: '旧楼层', mes: `已隐藏历史 ${i}` }));
      const visibleTail = [aiMsg('前文可见回复'), userMsg('我再次握紧了霜鸣刃。')];
      lc.context.chat = [...hiddenPrefix, ...visibleTail];
      settings.reuseOnReroll = true;
      await interceptor(visibleTail, 4096, () => {}, 'normal');
      const lsSnapHidden = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnapHidden && !lsSnapHidden.skipped && lsSnapHidden.selected.length === 1 && lsSnapHidden.selected[0].title === '霜鸣刃', 'LoreSense must read visible tail when leading chat floors are hidden (is_system=true)');

      // 10b) ACU_SKILL_META comment parsing: clean title, skill card for scoring, lossless export, compact rerank query.
      const { parseWorldbookJson, buildScanCardText, exportWorldbookJson } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'loresense', 'worldbook_adapter.js')).href);
      const { runSemanticWorldbookSearch } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'loresense', 'retrieval_engine.js')).href);
      {
        const entries = [
          { id: 'a', title: 'First', keys: ['entrypoint'], content: 'Visit MUSEUM and blocked.' },
          { id: 'b', title: 'Museum', content: 'Follow the trail.' },
          { id: 'c', title: 'Archive', keys: ['Trail'], content: 'Return to First.' },
          { id: 'd', title: 'Blocked', excludeRecursion: true, content: 'Hidden.' },
        ];
        const expand = () => runSemanticWorldbookSearch({
          entries, chatMessages: [userMsg('entrypoint')], config: { mode: 'local', bypassCache: true },
        });
        const linked = await expand();
        assert.deepStrictEqual(linked.selected.map((c) => c.id), ['a', 'b', 'c'], 'follow two hops, exclude blocked targets');
        assert(linked.selected[2].provenance.includes('Trail'), 'keep original keyword casing in provenance');
        entries[1].preventRecursion = true;
        assert.deepStrictEqual((await expand()).selected.map((c) => c.id), ['a', 'b'], 'stop at preventRecursion');
        entries[0].content = 'Nothing nearby.';
        assert.deepStrictEqual((await expand()).selected.map((c) => c.id), ['a'], 'edits must change outgoing links immediately');
      }
      const rawSkillComment = '可露凯装备\n\n<!-- ACU_SKILL_META_START\n{"version":1,"description":"记录可露凯随身战术装具。","triggerWhen":"当剧情涉及可露凯拔枪或战斗时触发。"}\nACU_SKILL_META_END -->\n\n<!-- ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\n{"version":1}\nACU_AGENT_WORLDBOOK_TAKEOVER_META_END -->';
      const parsedSkillBook = parseWorldbookJson({
        entries: {
          '0': { uid: 0, comment: rawSkillComment, key: ['可露凯'], content: '超长正文'.repeat(400), constant: false, disable: false },
        },
      }, { bookId: 'skill_test', bookName: 'SkillTest' });
      const skillEntry = parsedSkillBook.entries[0];
      assert.strictEqual(skillEntry.title, '可露凯装备', 'ACU_SKILL_META comments must be stripped from entry title');
      assert.strictEqual(skillEntry.skillMeta?.triggerWhen, '当剧情涉及可露凯拔枪或战斗时触发。', 'ACU_SKILL_META triggerWhen must be parsed');
      const skillCard = buildScanCardText(skillEntry);
      assert(skillCard.includes('摘要:记录可露凯随身战术装具。') && skillCard.includes('触发时机:当剧情涉及可露凯拔枪或战斗时触发。') && !skillCard.includes('超长正文'), 'buildScanCardText must use concise skillMeta instead of raw long body');
      const reExported = exportWorldbookJson(parsedSkillBook);
      assert.strictEqual(reExported.entries['0'].comment, rawSkillComment, 'exportWorldbookJson must preserve original ACU_SKILL_META comment losslessly');

      let capturedDecisionBody = null;
      const decRes = await runSemanticWorldbookSearch({
        entries: parsedSkillBook.entries,
        chatMessages: [
          aiMsg('前文长描写'.repeat(400)),
          userMsg('可露凯立刻拔枪掩护！'),
        ],
        config: {
          mode: 'decision',
          decisionBase: 'https://api.subq.ai/v1/systemone',
          decisionKey: 'sk-test',
          decisionModel: 'subq-snap-1.3',
          bypassCache: true,
        },
        fetchImpl: async (_url, init) => {
          capturedDecisionBody = JSON.parse(init.body);
          // Conservative need=0.18 with relevant score=2 must still pass
          return { ok: true, json: async () => ({ answers: { r_0: { score: 2 }, v_0: { noul: 0.75 }, n_0: { noul: 0.18 } } }) };
        },
      });
      const decState = String(capturedDecisionBody?.state || capturedDecisionBody?.input || '');
      assert(decState.includes('可露凯立刻拔枪掩护'), 'Decision input must keep latest user turn');
      assert(decState.includes('触发时机:') && !decState.includes('超长正文'), 'Decision scan card must use skillMeta instead of raw long body');
      assert.strictEqual(decRes.selected.length, 1, 'Relevant entry with conservative need must not be choked');
      assert.strictEqual(decRes.trace.skillMetaCount, 1, 'trace must report skillMetaCount');

      // 10b-cors) ST browser CORS fallback via /proxy/<encodedUrl> with CSRF header and origin caching
      {
        const origWin = globalThis.window;
        const origLoc = globalThis.location;
        const origSt = globalThis.SillyTavern;
        globalThis.window = globalThis;
        globalThis.location = { protocol: 'http:', origin: 'http://127.0.0.1:8000' };
        globalThis.SillyTavern = { getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-st-1' }) }) };
        try {
          const seenUrls = [];
          const corsFetch = async (url, init) => {
            seenUrls.push(String(url));
            if (String(url).startsWith('https://cors-drex.example.com')) throw new TypeError('Failed to fetch');
            assert.strictEqual(init.headers?.['X-CSRF-Token'], 'csrf-st-1', 'ST proxy request must include X-CSRF-Token');
            assert.strictEqual(init.headers?.Authorization, 'Bearer sk-drex', 'ST proxy request must preserve Authorization');
            return { ok: true, status: 200, json: async () => ({ answers: { r_0: { score: 3 }, v_0: { noul: 0.9 }, n_0: { noul: 0.9 } } }) };
          };
          const corsCfg = {
            mode: 'decision',
            decisionBase: 'https://cors-drex.example.com/v1/decisions',
            decisionKeys: 'sk-drex',
            decisionModel: 'drex-max-v1.2',
            bypassCache: true,
          };
          const r1 = await runSemanticWorldbookSearch({ entries: parsedSkillBook.entries, chatMessages: [userMsg('可露凯拔枪')], config: corsCfg, fetchImpl: corsFetch });
          const r2 = await runSemanticWorldbookSearch({ entries: parsedSkillBook.entries, chatMessages: [userMsg('可露凯掩护')], config: corsCfg, fetchImpl: corsFetch });
          assert.strictEqual(r1.modeUsed, 'decision', 'first CORS failure must fall back to ST /proxy/');
          assert.strictEqual(r2.modeUsed, 'decision', 'second request to cached origin must go directly via ST /proxy/');
          assert.strictEqual(seenUrls.length, 3, 'cached origin should skip failed direct fetch on second call');
          assert(seenUrls[2].startsWith('/proxy/'), 'cached origin call must target /proxy/');
          const { postChatCompletion } = await import('../extension/st-tree-lore/engine/llm_stream.js');
          const originalFetch = globalThis.fetch;
          const url = 'https://chat-cors.example.com/v1/chat/completions';
          const calls = [];
          try {
            globalThis.fetch = async (target, init) => {
              calls.push(target);
              if (target === url) throw new TypeError('Failed to fetch');
              assert.equal(init.headers['X-CSRF-Token'], 'csrf-st-1');
              assert.equal(init.headers.Authorization, 'Bearer test');
              assert.equal(JSON.parse(init.body).model, 'test');
              return Response.json({ choices: [{ message: { content: 'ok' } }] });
            };
            const result = await postChatCompletion({ url, key: 'test', body: { model: 'test' } });
            assert.equal(result.choices[0].message.content, 'ok');
            assert.deepEqual(calls, [url, '/proxy/' + encodeURIComponent(url)]);
            const { fetchWithStCorsProxyFallback: request } = await import('../extension/st-tree-lore/engine/llm_stream.js');
            const direct = async target => { assert.equal(target, url); throw new TypeError('Failed to fetch'); };
            await assert.rejects(request(direct, url, {}, 'direct'), /Failed to fetch/);
            const fresh = 'https://models.example.com/v1/models';
            const proxy = async target => {
              assert.equal(target, '/proxy/' + encodeURIComponent(fresh));
              return new Response('unknown model', { status: 404 });
            };
            assert.equal((await request(proxy, fresh, {}, 'proxy')).status, 404);
            const disabled = async () => new Response('CORS proxy is disabled.', { status: 404 });
            await assert.rejects(request(disabled, fresh, {}, 'proxy'), /enableCorsProxy/);
            const local = 'http://127.0.0.1:8000/models';
            assert.equal(await request(async target => target, local, {}, 'proxy'), local);
          } finally {
            globalThis.fetch = originalFetch;
          }
        } finally {
          if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
          if (origLoc === undefined) delete globalThis.location; else globalThis.location = origLoc;
          if (origSt === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = origSt;
        }
      }

      // 10c) Incremental LLM Skill metadata builder & cache merger.
      const { generateWorldbookSkillMeta, mergeCachedSkillMeta } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'loresense', 'skill_builder.js')).href);
      const plainBook = parseWorldbookJson({
        entries: {
          '0': { uid: 0, comment: rawSkillComment, key: ['可露凯'], content: '已有原生 skillMeta', constant: false, disable: false },
          '1': { uid: 1, comment: '艾莫号', key: ['艾莫号'], content: '指挥官的移动基地车，停泊在污染区边缘。', constant: false, disable: false },
        },
      }, { bookId: 'plain_test', bookName: 'PlainTest' });
      let skillLlmCalls = 0;
      const buildRes = await generateWorldbookSkillMeta({
        entries: plainBook.entries,
        existingCache: {},
        llmCfg: { chatBase: 'https://mock.llm/v1', chatKey: 'sk-test', chatModel: 'mock-model' },
        fetchImpl: async () => {
          skillLlmCalls++;
          return {
            ok: true,
            json: async () => ({
              choices: [{
                message: {
                  content: JSON.stringify({
                    items: [{
                      uid: '1',
                      description: '指挥官的移动基地车艾莫号。',
                      triggerWhen: '当剧情涉及返回基地、整备或艾莫号停泊时触发。',
                    }],
                  }),
                },
              }],
            }),
          };
        },
      });
      assert.strictEqual(skillLlmCalls, 1, 'must call LLM only for entries without native ACU_SKILL_META');
      assert.strictEqual(buildRes.nativeCount, 1, 'native ACU_SKILL_META entry must be skipped');
      assert.strictEqual(buildRes.built, 1, 'missing entry must be built');
      const rebuildRes = await generateWorldbookSkillMeta({
        entries: plainBook.entries,
        existingCache: buildRes.cache,
        llmCfg: { chatBase: 'https://mock.llm/v1', chatKey: 'sk-test', chatModel: 'mock-model' },
        fetchImpl: async () => { throw new Error('should not call LLM when cache hits'); },
      });
      assert.strictEqual(rebuildRes.cachedCount, 1, 'second run must hit cache with 0 LLM calls');
      const mergedEntries = mergeCachedSkillMeta(plainBook.entries, buildRes.cache);
      assert.strictEqual(mergedEntries[1].skillMeta?.triggerWhen, '当剧情涉及返回基地、整备或艾莫号停泊时触发。', 'merged entry must expose cached triggerWhen');
      assert(buildScanCardText(mergedEntries[1]).includes('触发时机:当剧情涉及返回基地'), 'scan card must use cached skillMeta');

      // 10c-selection) Embedded LoreSense keeps per-worldbook UID selection like standalone LoreSense.
      const { applyWorldbookSelection, updateWorldbookSelection } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'loresense', 'worldbook_scope.js')).href);
      const scopedBook = {
        bookId: 'st:select_test',
        name: 'SelectTest',
        allEntries: [
          { uid: 'a', title: '保留条目', content: '可检索正文', constant: false, disable: false },
          { uid: 'b', title: '取消条目', content: '不应进入检索', constant: false, disable: false },
          { uid: 'c', title: '常驻条目', content: '交给酒馆原生处理', constant: true, disable: false },
        ],
      };
      const scoped = applyWorldbookSelection(scopedBook, { 'st:select_test': ['a'] });
      assert.deepEqual(scoped.entries.map((e) => e.uid), ['a'], 'embedded selection must restrict LoreSense entries by UID');
      const changedSelection = updateWorldbookSelection({ 'st:select_test': ['a'] }, 'st:select_test', 'b', true, scopedBook.allEntries);
      assert.deepEqual(changedSelection['st:select_test'].sort(), ['a', 'b'], 'selection changes must persist per-book UID lists');
      assert(!scoped.entries.some((e) => e.uid === 'c'), 'constant entries must remain outside LoreSense selection');

      // 10d) External DB/machine-ID entries (e.g. TavernDB-ACU summaries / AM0001 keys) must be skipped by LoreSense & Skill builder, and <本轮用户输入> unwrapped.
      const mixedBook = parseWorldbookJson({
        entries: {
          '0': { uid: 0, comment: 'TavernDB-ACU-CustomExport-纪要-1', key: ['AM0001'], content: '历史纪要正文', constant: false, disable: false },
          '1': { uid: 1, comment: '普通记忆条目', key: ['MEM_02'], content: '纯机器编号触发条目', constant: false, disable: false },
          '2': { uid: 2, comment: '霜鸣刃', key: ['霜鸣刃'], content: '寒铁长剑', constant: false, disable: false },
        },
      }, { bookId: 'mixed_test', bookName: 'MixedTest' });
      const extRes = await runSemanticWorldbookSearch({
        entries: mixedBook.entries,
        chatMessages: [
          userMsg('以下是用户的本轮输入：<本轮用户输入>拔出霜鸣刃</本轮用户输入>\n以下输入的代码为相关记忆：\n<recall># 记忆召回\nAM0001</recall>'),
        ],
        config: { mode: 'local', bypassCache: true },
      });
      assert.strictEqual(extRes.trace.activeGreenEntries, 1, 'external DB/machine-ID entries must not enter semantic scan pool');
      assert.strictEqual(extRes.trace.skippedExternalCount, 2, 'skippedExternalCount must track excluded external entries');
      assert.strictEqual(extRes.trace.query.latestUserText, '拔出霜鸣刃', '<本轮用户输入> must be extracted cleanly');
      assert.strictEqual(extRes.selected.length, 1 && extRes.selected[0].title === '霜鸣刃' ? 1 : 0, 'only real worldbook entry should be selected');
      const lcPrompt = lc.prompts.find((p) => p.tag === 'lorecodex_context' && p.text);
      assert(lcPrompt, 'LoreCodex unified retrieval must inject');
      settings.enabled = false;
      await run([userMsg('单独模式拔出霜鸣刃')]);
      assert(lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text.includes('霜鸣刃')));
      settings.loreSenseEnabled = false;
      await run([userMsg('关掉世界书语义接管')]);
      const clearedLs = lc.prompts.find((p) => p.tag === 'loresense_worldbook' && p.text === '');
      assert(clearedLs, 'disabling loreSenseEnabled must clear previous <loresense_worldbook> injection');

      // Error in LoreSense must clear previous injection rather than leaving stale entries behind.
      settings.loreSenseEnabled = true;
      await run([userMsg('再次拔出霜鸣刃！')]);
      assert(lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text.includes('霜鸣刃')));
      const savedWb = lc.worldbooks;
      lc.worldbooks = new Proxy({}, { get() { throw new Error('wb-read-fail'); } });
      await run([userMsg('触发世界书读取异常')]);
      lc.worldbooks = savedWb;
      assert(lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text === ''), 'error in LoreSense must clear stale injection');
      settings.enabled = true;

      // 11) Zero-config auto-cleaning (ST reasoning delimiters + keyword CoT/status tags) + custom stripTags override.
      lc.context.powerUserSettings = { reasoning: { prefix: '【思考】', suffix: '【/思考】' } };
      settings.stripTags = '';
      await run([
        aiMsg('【思考】酒馆原生定界符里提到霜鸣刃【/思考】<antThinking>Claude思考</antThinking><seed:think>Seed思考</seed:think><剧情推演>推演霜鸣刃</剧情推演><status_bar>HP:100</status_bar><正文>她轻轻点了点头。</正文>'),
        userMsg('<思考过程>用户侧思考</思考过程>我们出发吧'),
      ]);
      assert.strictEqual(lc.payloads.length, 1, 'auto-clean search runs');
      let sp = lc.payloads[0];
      assert.strictEqual(sp.query, '我们出发吧', 'auto-clean strips CoT tag from user query');
      assert.strictEqual(sp.recentChat[0].text, '她轻轻点了点头。', 'auto-clean strips ST reasoning delimiters and arbitrary CoT/status tags while preserving <正文>');
      assert(!lc.prompts.some((p) => p.text.includes('霜鸣刃')), 'auto-clean prevents LoreSense from matching keywords inside stripped CoT');

      // Custom stripTags still strips uncommon tags that do not contain CoT keywords.
      settings.stripTags = '<xyz>, 秘档';
      await run([
        aiMsg('<xyz>冷门隐藏块提到霜鸣刃</xyz><秘档>隐藏档案</秘档>窗外下起了雨。'),
        userMsg('<xyz>隐藏</xyz>明天见'),
      ]);
      assert.strictEqual(lc.payloads.length, 1, 'custom stripTags search runs');
      sp = lc.payloads[0];
      assert.strictEqual(sp.query, '明天见', 'custom tag stripped from user query');
      assert.strictEqual(sp.recentChat[0].text, '窗外下起了雨。', 'custom tags stripped from AI recentChat');
      assert(!lc.prompts.some((p) => p.text.includes('霜鸣刃')), 'custom stripTags prevents LoreSense from matching keywords inside custom stripped tags');
      delete lc.context.powerUserSettings;
      settings.stripTags = '';

      // 12) Configurable LoreSense maxEntries and maxTotalChars (including 0 = unlimited).
      const prevDemoWb = lc.worldbooks.demo_wb;
      lc.worldbooks.demo_wb = {
        entries: {
          0: { uid: 0, comment: '霜鸣刃', key: ['霜鸣刃'], content: '霜鸣刃是一柄极寒长刀，共二十五字测试正文内容啊啊啊。', constant: false, disable: false, order: 100 },
          1: { uid: 1, comment: '霜鸣剑鞘', key: ['霜鸣刃'], content: '霜鸣剑鞘能封印寒气，同样是一段用于上限验证的正文内容。', constant: false, disable: false, order: 101 },
        },
      };
      settings.loreSenseMaxEntries = 1;
      settings.loreSenseMaxChars = 0;
      await run([userMsg('同时提起霜鸣刃和剑鞘')]);
      const cappedByEntries = lc.prompts.find((p) => p.tag === 'lorecodex_context' && p.text);
      assert(cappedByEntries && cappedByEntries.text, 'maxEntries=1 must still inject top entry');
      assert.strictEqual((cappedByEntries.text.match(/^### /gm) || []).length, 1, 'loreSenseMaxEntries=1 must cap injected entries to 1');

      settings.loreSenseMaxEntries = 0;
      settings.loreSenseMaxChars = 0;
      await run([userMsg('不限上限查看霜鸣刃')]);
      const uncapped = lc.prompts.find((p) => p.tag === 'lorecodex_context' && p.text);
      assert(uncapped && (uncapped.text.match(/^### /gm) || []).length === 2, 'loreSenseMaxEntries=0 & loreSenseMaxChars=0 must allow both entries');

      settings.loreSenseMaxChars = 10;
      await run([userMsg('极小字数上限查看霜鸣刃')]);
      const tinyCap = lc.prompts.find((p) => p.tag === 'lorecodex_context' && p.text);
      assert(!tinyCap || !tinyCap.text.includes('霜鸣刃'), 'tiny loreSenseMaxChars must skip entries exceeding char ceiling without truncating');
      lc.worldbooks.demo_wb = prevDemoWb;
      settings.loreSenseMaxChars = 0;
      settings.loreSenseMaxEntries = 0;
      settings.loreSenseEnabled = false;

      // Default injector maxTotalChars=0 (unlimited) and default timeoutMs=0 (unlimited) must NOT impose 16k/8s caps.
      {
        const { packWorldbookEntries } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'loresense', 'injector.js')).href);
        const hugeEntry = { id: 'huge', uid: 'huge', title: '长设定', content: '设'.repeat(25000), order: 100 };
        const defaultPacked = packWorldbookEntries({ selected: [{ id: 'huge', title: '长设定', entry: hugeEntry, score: 0.9 }] });
        assert.strictEqual(defaultPacked.injectedEntries.length, 1, 'default packWorldbookEntries must not silently drop >16k entries');
        assert.strictEqual(defaultPacked.totalChars, 25000, 'default packWorldbookEntries must preserve full >16k entry');
        const explicitCapped = packWorldbookEntries({ selected: [{ id: 'huge', title: '长设定', entry: hugeEntry, score: 0.9 }], maxTotalChars: 20000 });
        assert.strictEqual(explicitCapped.overflowedEntries.length, 1, 'explicit positive maxTotalChars must still be honored');

        let observedSignalAborted = null;
        const origSetTimeout = globalThis.setTimeout;
        const scheduledDelays = [];
        globalThis.setTimeout = (fn, ms, ...rest) => {
          scheduledDelays.push(ms);
          return origSetTimeout(fn, ms, ...rest);
        };
        try {
          await runSemanticWorldbookSearch({
            entries: [{ id: 't0', uid: 't0', title: '无超时测试', keys: ['测试'], content: '内容' }],
            chatMessages: [userMsg('测试一下')],
            config: {
              mode: 'decision',
              decisionBase: 'https://example.invalid/v1/systemone',
              decisionKeys: 'dummy-key',
              decisionModel: 'subq-test',
              decisionV2: true,
              singleQuestion: 'graded',
              timeoutMs: 0,
              bypassCache: true,
            },
            fetchImpl: async (_url, opts) => {
              observedSignalAborted = opts?.signal?.aborted ?? null;
              return { ok: true, status: 200, json: async () => ({ answers: { v_0: { score: 3 } } }) };
            },
          });
        } finally {
          globalThis.setTimeout = origSetTimeout;
        }
        assert.strictEqual(observedSignalAborted, false, 'timeoutMs=0 decision fetch must stay un-aborted');
        assert(!scheduledDelays.includes(8000), 'timeoutMs=0 must not schedule an 8000ms fallback timer');
      }

      // 12b) Compact Skill scan card (description + entities only) & two-stage crossfire rescoring across batches.
      {
        const v2Entry = {
          id: 'v2_char',
          uid: 'v2_char',
          title: '夏安',
          keys: ['夏安'],
          content: '很长的人物正文',
          skillMeta: {
            version: 2,
            knowledgeType: 'character',
            description: '喜欢摄影并随身携带相机的温和少女。',
            triggerWhen: '当提及夏安时触发。',
            entities: ['夏安', 'M200'],
            implicitTriggers: ['喜欢拍照的姑娘'],
            excludeWhen: ['纯战斗指令'],
          },
        };
        const compactCard = buildScanCardText(v2Entry, { compactSkill: true });
        assert(compactCard.includes('摘要:喜欢摄影并随身携带相机的温和少女。'), 'compactSkill must keep description');
        assert(compactCard.includes('实体:夏安、M200'), 'compactSkill must keep entities');
        assert(!compactCard.includes('触发时机:') && !compactCard.includes('隐含线索:') && !compactCard.includes('反例:'), 'compactSkill must omit triggerWhen/implicitTriggers/excludeWhen');

        // Build 20 entries (>16 single batch -> 2 batches) to verify Stage-2 crossfire suppresses batch-isolated impostor.
        const multiEntries = Array.from({ length: 20 }, (_, i) => ({
          id: `e${i}`,
          uid: `e${i}`,
          title: i === 1 ? '真目标' : i === 18 ? '孤批伪正例' : `路人${i}`,
          keys: [`设定词${i}`],
          content: `设定正文 ${i}`,
          skillMeta: { version: 2, description: `概述 ${i}`, entities: [`实体${i}`], triggerWhen: '旧触发', excludeWhen: ['旧反例'] },
        }));
        const seenPayloads = [];
        const cfRes = await runSemanticWorldbookSearch({
          entries: multiEntries,
          chatMessages: [userMsg('找真目标')],
          config: {
            mode: 'decision',
            decisionBase: 'https://example.invalid/v1/systemone',
            decisionKeys: 'dummy-key',
            decisionModel: 'subq-test',
            decisionV2: true,
            singleQuestion: 'graded',
            decisionThreshold: 0.55,
            crossfire: true,
            compactSkill: true,
            bypassCache: true,
          },
          fetchImpl: async (_url, init) => {
            const body = JSON.parse(init.body);
            seenPayloads.push(body);
            const state = String(body.state || '');
            assert(!state.includes('触发时机:') && !state.includes('反例:'), 'univr2_graded compactSkill must not send triggerWhen/excludeWhen');
            const answers = {};
            const qs = Object.keys(body.questions || {});
            const isStage2 = qs.length === 2;
            for (const qk of qs) {
              const idx = Number(qk.slice(2));
              const line = state.split('\n').find((l) => l.startsWith(`[E${idx}]`)) || '';
              if (line.includes('id=e1)')) answers[qk] = { score: isStage2 ? 2.7 : 2.55 }; // 0.90 / 0.85
              else if (line.includes('id=e18)')) answers[qk] = { score: isStage2 ? 0.9 : 1.86 }; // Stage1 0.62 -> Stage2 0.30!
              else answers[qk] = { score: 0.3 }; // 0.10
            }
            return { ok: true, status: 200, json: async () => ({ answers }) };
          },
        });
        assert.strictEqual(seenPayloads.length, 3, '20 entries must run 2 Stage-1 batches + 1 Stage-2 crossfire batch');
        assert.strictEqual(cfRes.trace.crossfireRan, true, 'trace must record crossfireRan=true');
        assert.strictEqual(cfRes.trace.crossfirePoolSize, 2, 'trace must record crossfirePoolSize=2');
        assert.deepStrictEqual(cfRes.selected.map((c) => c.id), ['e1'], 'Stage-2 crossfire must suppress batch-isolated impostor e18 and keep true target e1');
        assert.strictEqual(cfRes.selected[0].stage1Score, 0.85, 'selected entry must preserve stage1Score');

        // Single-batch (<=16 entries) must skip Stage-2 automatically
        let singleBatchCalls = 0;
        const sbRes = await runSemanticWorldbookSearch({
          entries: multiEntries.slice(0, 4),
          chatMessages: [userMsg('找真目标')],
          config: {
            mode: 'decision',
            decisionBase: 'https://example.invalid/v1/systemone',
            decisionKeys: 'dummy-key',
            decisionModel: 'subq-test',
            decisionV2: true,
            singleQuestion: 'graded',
            decisionThreshold: 0.55,
            crossfire: true,
            bypassCache: true,
          },
          fetchImpl: async (_url, init) => {
            singleBatchCalls++;
            const body = JSON.parse(init.body);
            const answers = {};
            for (const qk of Object.keys(body.questions || {})) answers[qk] = { score: 2.4 };
            return { ok: true, status: 200, json: async () => ({ answers }) };
          },
        });
        assert.strictEqual(singleBatchCalls, 1, 'single-batch catalog must skip Stage-2 crossfire');
        assert.strictEqual(sbRes.trace.crossfireRan, false, 'single-batch trace must report crossfireRan=false');
      }

      // 13) Spoiler-gate tri-state handoff: null -> undefined (follow corpus default), 0 -> 0 (explicit off), positive -> number.
      settings.maxOrder = null;
      await run([userMsg('验证默认跟随书库防剧透')]);
      assert.strictEqual(lc.payloads.length, 1);
      assert.strictEqual(lc.payloads[0].maxOrder, undefined, 'maxOrder=null must send undefined so corpus spoiler_gate.default_max_order applies');
      settings.maxOrder = 0;
      await run([userMsg('验证显式关闭防剧透')]);
      assert.strictEqual(lc.payloads.length, 1);
      assert.strictEqual(lc.payloads[0].maxOrder, 0, 'maxOrder=0 must send 0 so /loreorder off overrides corpus default_max_order');
      settings.maxOrder = 5;
      await run([userMsg('验证显式防剧透上限')]);
      assert.strictEqual(lc.payloads.length, 1);
      assert.strictEqual(lc.payloads[0].maxOrder, 5, 'positive maxOrder must pass through intact');
      settings.maxOrder = null;

      // 14) Updating maxOrder/pov while a character is bound must keep charBindings in sync across CHAT_CHANGED,
      //     plus regressions for P1 #3 (postMessage origin), P1 #6 (disable/quiet clear), P1 #8 (charBinding corpus & unbind baseline).
      const prevWindow = globalThis.window;
      const prevDoc = globalThis.document;
      const prevDollar = globalThis.$;
      const winListeners = {};
      const posted = [];
      const fakeIframeWin = { postMessage(msg, targetOrigin) { posted.push({ msg, targetOrigin }); } };
      let iframeSrc = 'http://127.0.0.1:8000/ui/';
      globalThis.window = {
        location: { origin: 'http://127.0.0.1:8000' },
        addEventListener(ev, fn) { (winListeners[ev] ||= []).push(fn); },
      };
      globalThis.document = {
        getElementById: (id) => (id === 'lorecodex_wb_iframe' ? { contentWindow: fakeIframeWin, src: iframeSrc } : null),
      };
      const uiHandlers = {};
      const uiProps = {};
      globalThis.$ = (sel) => {
        if (String(sel).startsWith('#lorecodex_timeline_') || ['#lorecodex_enabled', '#lorecodex_bind_toggle', '#lorecodex_reuse', '#lorecodex_reuse_hold'].includes(sel)) {
          const base = prevDollar(sel);
          return {
            ...base,
            on(ev, fn) { (uiHandlers[`${sel}:${ev}`] ||= []).push(fn); return this; },
            val(v) { if (arguments.length) uiProps[sel] = v; return uiProps[sel]; },
            prop(k, v) {
              if (arguments.length >= 2) { uiProps[`${sel}:${k}`] = v; return this; }
              return uiProps[`${sel}:${k}`];
            },
          };
        }
        return prevDollar(sel);
      };
      const prevName2 = lc.context.name2;
      try {
        await lc.uiBoot();
        lc.context.name2 = 'BoundChar';
        settings.corpus = 'demo';
        settings.maxOrder = 0;
        settings.pov = '';
        settings.charBindings.BoundChar = { corpus: 'demo', maxOrder: 0, pov: '' };
        lc.commands.loreorder.callback({}, '6');
        lc.commands.lorepov.callback({}, '主角A');
        assert.strictEqual(settings.maxOrder, 6, '/loreorder must update cfg.maxOrder');
        assert.strictEqual(settings.charBindings.BoundChar.maxOrder, 6, '/loreorder must sync active charBinding.maxOrder');
        assert.strictEqual(settings.charBindings.BoundChar.pov, '主角A', '/lorepov must sync active charBinding.pov');
        const dispatchMsg = async (ev) => {
          for (const fn of winListeners.message || []) await fn(ev);
        };
        await dispatchMsg({ source: fakeIframeWin, origin: 'http://127.0.0.1:8000', data: { type: 'lorecodex:st-save-settings', patch: { maxOrder: 9, pov: '主角B' } } });
        assert.strictEqual(settings.maxOrder, 9, 'st-save-settings must update cfg.maxOrder');
        assert.strictEqual(settings.charBindings.BoundChar.maxOrder, 9, 'st-save-settings must sync active charBinding.maxOrder');
        assert.strictEqual(settings.charBindings.BoundChar.pov, '主角B', 'st-save-settings must sync active charBinding.pov');
        lc.context.name2 = 'UnboundChar';
        for (const fn of lc.listeners.CHAT_CHANGED || []) fn();
        lc.context.name2 = 'BoundChar';
        for (const fn of lc.listeners.CHAT_CHANGED || []) fn();
        assert.strictEqual(settings.maxOrder, 9, 'switching back to bound char must preserve updated maxOrder');
        assert.strictEqual(settings.pov, '主角B', 'switching back to bound char must preserve updated pov');

        const originalSearch = lc.searchResult;
        lc.searchResult = p => ({ ...originalSearch(p), min_order: p.timeline?.from, max_order: p.timeline?.to });
        lc.context.chatId = 'parallel';
        const same = [userMsg('平行线继续')];
        await run(same);
        $('#lorecodex_timeline_from').val('1');
        $('#lorecodex_timeline_to').val('3');
        uiHandlers['#lorecodex_timeline_apply:click'][0]();
        await run(same);
        assert.deepEqual(lc.payloads[0].timeline, { from: 1, to: 3 });
        assert.equal(lc.payloads[0].maxOrder, 9);
        lc.context.chatId = 'canon';
        await run(same);
        assert.equal(lc.payloads[0].timeline, undefined);
        lc.context.chatId = 'parallel';
        for (const fn of lc.listeners.CHAT_CHANGED || []) fn();
        assert.equal($('#lorecodex_timeline_to').val(), 3);
        uiHandlers['#lorecodex_timeline_clear:click'][0]();
        await run(same);
        assert.equal(lc.payloads[0].timeline, undefined);
        delete lc.context.chatId;
        lc.searchResult = originalSearch;

        // 15) P1 #3: postMessage must reject mismatched origin, null origin, and about:blank iframe, and reply with expectedOrigin.
        posted.length = 0;
        await dispatchMsg({ source: fakeIframeWin, origin: 'https://evil.example', data: { type: 'lorecodex:st-get-settings' } });
        await dispatchMsg({ source: fakeIframeWin, origin: 'https://evil.example', data: { type: 'lorecodex:st-save-settings', patch: { maxOrder: 99 } } });
        await dispatchMsg({ source: fakeIframeWin, origin: 'https://evil.example', data: { type: 'lorecodex:st-corpus-changed', corpusId: 'hijacked' } });
        await dispatchMsg({ source: fakeIframeWin, origin: 'null', data: { type: 'lorecodex:st-get-settings' } });
        assert.strictEqual(posted.length, 0, 'untrusted origins must not receive postMessage replies');
        assert.strictEqual(settings.maxOrder, 9, 'untrusted origin must not mutate maxOrder');
        assert.strictEqual(settings.corpus, 'demo', 'untrusted origin must not mutate corpus');
        iframeSrc = 'about:blank';
        await dispatchMsg({ source: fakeIframeWin, origin: 'http://127.0.0.1:8000', data: { type: 'lorecodex:st-get-settings' } });
        await dispatchMsg({ source: fakeIframeWin, origin: 'null', data: { type: 'lorecodex:st-get-settings' } });
        assert.strictEqual(posted.length, 0, 'about:blank iframe must not be trusted');
        iframeSrc = 'http://127.0.0.1:8000/ui/';
        await dispatchMsg({ source: fakeIframeWin, origin: 'http://127.0.0.1:8000', data: { type: 'lorecodex:st-get-settings' } });
        assert.strictEqual(posted.length, 1, 'trusted origin must receive st-settings reply');
        assert.strictEqual(posted[0].targetOrigin, 'http://127.0.0.1:8000', 'reply targetOrigin must be pinned to expectedOrigin');

        // 16) P1 #8: syncActiveCharBindingFields must not overwrite binding when cfg.corpus differs,
        //     and unbinding must clear unboundBaseline so CHAT_CHANGED does not roll back settings.
        settings.corpus = 'other-corpus';
        lc.commands.loreorder.callback({}, '3');
        lc.commands.lorepov.callback({}, '临时视角');
        assert.strictEqual(settings.charBindings.BoundChar.maxOrder, 9, 'different corpus must not overwrite bound maxOrder');
        assert.strictEqual(settings.charBindings.BoundChar.pov, '主角B', 'different corpus must not overwrite bound pov');
        settings.corpus = 'demo';
        settings.maxOrder = 4;
        settings.pov = '解绑保留视角';
        for (const fn of uiHandlers['#lorecodex_bind_toggle:click'] || []) fn();
        assert.strictEqual(settings.charBindings.BoundChar, undefined, 'clicking bind toggle on bound corpus must unbind');
        lc.context.name2 = 'UnboundChar';
        for (const fn of lc.listeners.CHAT_CHANGED || []) fn();
        assert.strictEqual(settings.corpus, 'demo', 'unbind must clear unboundBaseline so corpus is not rolled back');
        assert.strictEqual(settings.maxOrder, 4, 'unbind must clear unboundBaseline so maxOrder is not rolled back');
        assert.strictEqual(settings.pov, '解绑保留视角', 'unbind must clear unboundBaseline so pov is not rolled back');

        // 17) P1 #6: disabling cfg.enabled via /lorecodex off, UI switch, or st-save-settings must clear PROMPT_TAG immediately,
        //     and quiet generation while disabled must clear injection without injecting stale prompt.
        const hasClearedMainPrompt = () => lc.prompts.some((p) => p.tag === 'lorecodex_context' && p.text === '');
        settings.enabled = true;
        await run([userMsg('关闭前先注入一次')]);
        assert.ok(lc.prompts.some((p) => p.tag === 'lorecodex_context' && p.text), 'baseline injection must be present');
        lc.prompts.length = 0;
        lc.commands.lorecodex.callback({}, 'off');
        assert.strictEqual(settings.enabled, false, '/lorecodex off must disable');
        assert.ok(hasClearedMainPrompt(), '/lorecodex off must immediately clear PROMPT_TAG');

        settings.enabled = true;
        await run([userMsg('UI开关关闭前注入')]);
        lc.prompts.length = 0;
        uiProps['#lorecodex_enabled:checked'] = false;
        for (const fn of uiHandlers['#lorecodex_enabled:change'] || []) fn.call('#lorecodex_enabled');
        assert.strictEqual(settings.enabled, false, 'UI switch must disable');
        assert.ok(hasClearedMainPrompt(), 'UI switch off must immediately clear PROMPT_TAG');

        settings.enabled = true;
        await run([userMsg('st-save-settings关闭前注入')]);
        lc.prompts.length = 0;
        await dispatchMsg({ source: fakeIframeWin, origin: 'http://127.0.0.1:8000', data: { type: 'lorecodex:st-save-settings', patch: { enabled: false } } });
        assert.strictEqual(settings.enabled, false, 'st-save-settings must disable');
        assert.ok(hasClearedMainPrompt(), 'st-save-settings enabled=false must immediately clear PROMPT_TAG');

        await run([userMsg('禁用态 quiet 测试')], 'quiet');
        assert.strictEqual(lc.payloads.length, 0, 'disabled quiet must not search');
        assert.ok(hasClearedMainPrompt(), 'disabled quiet must clear PROMPT_TAG');
        settings.enabled = true;

        // 18) P1 #7: stale/aborted guard in runTreeRetrieval and LORESENSE_PROMPT_TAG fallback re-validation.
        const prevWb = lc.worldbooks;
        const prevSearchResult = lc.searchResult;
        lc.worldbooks = { demo_wb: { entries: { 0: { uid: 0, key: ['霜鸣刃'], comment: '霜鸣刃', content: '霜鸣刃是冰系武器。', disable: false } } } };
        settings.loreSenseEnabled = true;
        try {
          // 18a) Real search failure while maxOrder changes mid-flight must NOT inject stale LORESENSE_PROMPT_TAG fallback.
          let releaseGate;
          lc.searchGate = new Promise((r) => { releaseGate = r; });
          lc.searchResult = () => { throw new Error('boom mid-flight'); };
          const pFail = run([userMsg('拔出霜鸣刃测试竞态回退')]);
          await new Promise((r) => setTimeout(r, 15));
          settings.maxOrder = 2;
          releaseGate();
          await pFail;
          lc.searchGate = null;
          assert.ok(
            !lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text),
            'LORESENSE_PROMPT_TAG fallback must not inject when maxOrder changed mid-flight',
          );

          // 18b) Stale carry guard inside runTreeRetrieval must return true (not trigger LoreSense fallback).
          settings.maxOrder = null;
          lc.searchResult = prevSearchResult;
          globalThis.__loreCodexTestHooks.updateCarry({ corpusId: 'demo', nodeId: '0001', selected: true });
          lc.searchGate = new Promise((r) => { releaseGate = r; });
          const pStaleCarry = run([userMsg('拔出霜鸣刃测试手选过期守卫')]);
          await new Promise((r) => setTimeout(r, 15));
          settings.maxOrder = 1;
          releaseGate();
          await pStaleCarry;
          lc.searchGate = null;
          assert.ok(
            !lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text),
            'stale carry guard in runTreeRetrieval must return true and suppress LoreSense fallback',
          );
          globalThis.__loreCodexTestHooks.updateCarry({ corpusId: 'demo', nodeId: '0001', selected: false });
        } finally {
          lc.searchGate = null;
          lc.searchResult = prevSearchResult;
          lc.worldbooks = prevWb;
          settings.loreSenseEnabled = false;
          settings.maxOrder = null;
        }

        // 19) P2 #20: retrievalLimits changes must invalidate retrieval cache key.
        settings.retrievalLimits = { maxScenes: 4 };
        await run([userMsg('缓存键限额测试')]);
        assert.strictEqual(lc.payloads.length, 1);
        settings.retrievalLimits = { maxScenes: 8 };
        await run([userMsg('缓存键限额测试')]);
        assert.strictEqual(lc.payloads.length, 1, 'changing retrievalLimits must miss reroll cache');
        settings.retrievalLimits = {};

        // Manual reuse skips both retrieval stages even across turns with automatic reuse disabled.
        const reuse = value => lc.commands.lorereuse.callback({}, value);
        const clickReuse = uiHandlers['#lorecodex_reuse:click'][0];
        const first = [userMsg('拔出霜鸣刃')];
        const next = [...first, aiMsg('她举起剑。'), userMsg('接着说。')];
        const prompt = () => lc.prompts.findLast(p => p.tag === 'lorecodex_context')?.text;
        settings.reuseOnReroll = false;
        settings.loreSenseEnabled = true;
        lc.worldbooks = { demo_wb: { entries: { 0: { uid: 0, key: ['霜鸣刃'], comment: '霜鸣刃', content: '冰系武器。' } } } };
        await run(first);
        const original = prompt();
        assert.ok(original?.includes('冰系武器'));
        const loads = lc.worldbookLoads;
        assert.equal(uiProps['#lorecodex_reuse:disabled'], false);
        clickReuse();
        await run(first, 'quiet');
        await run(next);
        assert.equal(lc.payloads.length, 0);
        assert.equal(lc.worldbookLoads, loads);
        assert.equal(prompt(), original);
        await run(next, 'swipe');
        assert.equal(lc.payloads.length, 1, 'manual reuse is consumed after one reply');
        for (const type of ['regenerate', 'continue']) {
          assert.equal(reuse(), 'on');
          await run(next, type);
          assert.equal(lc.payloads.length, 0);
          assert.ok(prompt());
        }
        assert.equal(reuse(), 'on');
        assert.equal(reuse('off'), 'off');
        await run(next);
        assert.equal(lc.payloads.length, 1);

        // Hold the same sources across messages. Turning it off must also bypass both automatic caches.
        settings.reuseOnReroll = true;
        await run(first);
        const hold = checked => uiHandlers['#lorecodex_reuse_hold:change'][0].call({ checked });
        const heldLoads = lc.worldbookLoads;
        const heldPrompt = prompt();
        clickReuse();
        hold(true);
        assert.equal(uiProps['#lorecodex_reuse:disabled'], true);
        assert.equal(reuse(), 'hold', 'a one-shot command must not silently release the hold');
        await run(first, 'quiet');
        for (const [messages, type] of [[next, 'normal'], [next, 'continue'], [[...next, userMsg('再靠近一点。')], 'normal'], [first, 'swipe']]) {
          await run(messages, type);
          assert.equal(lc.payloads.length, 0);
          assert.equal(lc.worldbookLoads, heldLoads);
          assert.equal(prompt(), heldPrompt);
          assert.equal(uiProps['#lorecodex_reuse_hold:checked'], true);
        }
        hold(false);
        await run(first, 'quiet');
        await run(first, 'swipe');
        assert.equal(lc.payloads.length, 1, 'release forces a fresh retrieval even for an identical reroll');
        assert.equal(globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot().reused, false);
        await run(first, 'swipe');
        assert.equal(lc.payloads.length, 0, 'automatic reuse resumes after the fresh retrieval');
        assert.equal(globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot().reused, true);
        assert.equal(reuse('hold'), 'hold');
        assert.equal(reuse('off'), 'off');
        await run(first, 'swipe');
        assert.equal(lc.payloads.length, 1);
        assert.equal(reuse('hold'), 'hold');
        settings.maxOrder = 1;
        await run(next);
        assert.equal(lc.payloads.length, 1, 'a changed spoiler limit must override held reuse');
        assert.equal(uiProps['#lorecodex_reuse_hold:checked'], false);
        assert.equal(reuse('hold'), 'hold');
        for (const fn of lc.listeners.CHAT_CHANGED) fn();
        assert.equal(reuse(), 'off', 'no reuse across chats');
        assert.equal(uiProps['#lorecodex_reuse_hold:checked'], false);
        assert.equal(uiProps['#lorecodex_reuse_hold:disabled'], true);
        assert.equal(uiProps['#lorecodex_reuse:disabled'], true);
        lc.worldbooks = prevWb;
        settings.reuseOnReroll = true;
        settings.loreSenseEnabled = false;
        lc.searchResult = () => ({ ...prevSearchResult(), fallback_note: '超时，已回退' });
        await run(first);
        await run(first, 'swipe');
        assert.equal(lc.payloads.length, 1, 'degraded retrieval must still retry automatically');
        assert.equal(reuse(), 'on');
        await run(first, 'swipe');
        assert.equal(lc.payloads.length, 0, 'explicitly reuse a usable fallback');
        lc.searchResult = prevSearchResult;
        assert.equal(reuse(), 'on');
        clickReuse();
        await run(next);
        assert.equal(lc.payloads.length, 1, 'clicking cancel restores retrieval');

        delete settings.charBindings.BoundChar;
        lc.context.name2 = prevName2;
        for (const fn of lc.listeners.CHAT_CHANGED || []) fn();
        settings.maxOrder = null;
        settings.pov = '';
      } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDoc;
        globalThis.$ = prevDollar;
        lc.context.name2 = prevName2;
      }
    }

    const { wikiStorageKey, cardWikiSources, createWikiReader } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'role_wiki.js')).href);
    const card = { avatar: 'lan.png', data: { personality: '寡言', character_book: { entries: [
      { key: ['AM0022'], content: '本局记录' }, { comment: 'TavernDB-ACU-纪要', content: '本局摘要' },
      { content: '短句' }, { enabled: false, content: '停用' }, { content: '{{setvar::foo::1}}' },
    ] } } };
    assert.deepStrictEqual(cardWikiSources(card).map(r => r.body), ['寡言', '短句']);
    lc.context.characters = [card];
    lc.context.characterId = 0;
    const key = wikiStorageKey(lc.context, 'demo');
    const page = { id: 'voice', title: '口吻', body: '关心时先行动。', order: null };
    const { adaptationSources, generateAdaptation } = await import(pathToFileURL(path.join(EXT_SRC, 'card_adaptation.js')).href);
    const { activeCardRoles, cardRoleKey } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'role_wiki.js')).href);
    const rows = adaptationSources(card, { enabled: false, pages: [
      { ...page, order: 2 }, { ...page, id: 'hidden', body: '后期', order: 3 },
    ] }, null, 2);
    assert.deepEqual(rows.map(p => p.body), [page.body, '寡言', '短句']);
    const original = { name: '小岚', card: '## 原作\n领航员\n## 口吻\n寡言' };
    const body = '## 扮演速记\n沉默\n## 本卡身份\n邮差';
    const api = { chatBase: 'https://example.invalid/v1', chatKey: 'mock', chatModel: 'mock', llmStream: false };
    const oldFetch = globalThis.fetch;
    let request, generated;
    try {
      globalThis.fetch = async (_, init) => {
        request = JSON.parse(init.body);
        return new Response(JSON.stringify({ choices: [{ message: { content: body } }] }), { headers: { 'Content-Type': 'application/json' } });
      };
      await assert.rejects(generateAdaptation(api, original, 2, []), /至少/);
      await assert.rejects(generateAdaptation(api, original, 1, rows), /超出/);
      assert(!request);
      generated = await generateAdaptation(api, original, 2, rows.slice(0, 1));
      assert.deepEqual(JSON.parse(request.messages[1].content), { name: original.name, original: original.card, sources: [rows[0]] });
      assert.deepEqual(generated, { body, order: 2 });
    } finally { globalThis.fetch = oldFetch; }
    const roleStore = { revision: 1, roles: [{ ...generated, enabled: true, name: '小岚', title: '小岚 · 本卡适配', id: 'adapt_lan' }] };
    assert.equal(activeCardRoles(roleStore, 1).length, 0);
    assert.equal(activeCardRoles(roleStore, 2).length, 1);
    assert.notEqual(cardRoleKey(key), cardRoleKey(wikiStorageKey(lc.context, 'other')));
    const { wikiPackAdditions, openWikiEditor } = await import(pathToFileURL(path.join(EXT_SRC, 'wiki_editor.js')).href);
    await testLibraryDialog(openWikiEditor);
    const pack = { format: 'lorecodex-role-wiki', version: 1, pages: [page] };
    assert.equal(wikiPackAdditions(pack, [])[0].body, page.body);
    assert.deepStrictEqual(wikiPackAdditions(pack, [page]), []);
    assert.throws(() => wikiPackAdditions(pack, [{ ...page, body: '已编辑' }]), /不同版本/);
    assert.throws(() => wikiPackAdditions({ ...pack, pages: [page, page] }, []), /重复 ID/);
    assert.throws(() => wikiPackAdditions({ ...pack, pages: [{ ...page, body: '{{xbgetvar::变量}}' }] }, []), /动态宏/);
    assert.throws(() => wikiPackAdditions({ ...pack, pages: [{ ...page, lockedSections: ['无此节'] }] }, []), /锁定/);
    const large = Array.from({ length: 25 }, (_, i) => ({ ...page, id: 'role_' + i, body: '字'.repeat(10000) }));
    assert.equal(wikiPackAdditions({ ...pack, pages: large }, []).length, 25);
    assert.throws(() => wikiPackAdditions({ ...pack, pages: large }, large.map(p => ({ ...p, id: p.id + '_a', body: '字'.repeat(12000) }))), /1.5 MiB/);
    const cast = ['闪电', '可露凯（HK416）', '索米', '莱娜', '洛塔'].map((title, i) => ({
      ...page, title, id: 'cast_' + i, body: '## 扮演速记\n' + '字'.repeat(3100) + '人物' + i + '\n## 秘密\n不应外发',
    }));
    const batch = createWikiReader({ pages: cast });
    const castIds = cast.map(p => p.id);
    assert.deepEqual(batch.open(castIds, ['扮演速记']).meta.page_ids, castIds);
    assert.equal(batch.select(castIds).length, 5);
    lc.meta = { [key]: { enabled: true, revision: 0, pages: cast } };
    // No hidden forWriter bypass: skip=true must NOT force-inject Wiki pages behind the Agent's back,
    // while LoreSense fastRecall still surfaces all 5 matched Wiki pages to the Tree Agent.
    lc.searchResult = () => ({ skip: true, scenes: [] });
    await run([userMsg('闪电、HK416、索米、莱娜、洛塔欢迎维普蕾')]);
    assert.equal(lc.payloads[0]?.fastRecall?.wiki?.length, 5, 'LoreSense unified fast recall must surface all 5 matched Wiki pages to Tree Agent');
    assert(!lc.prompts.at(-1).text, 'skip=true must not bypass Tree Agent via hard-coded forWriter');
    // When Tree Agent reads & selects those Wiki sections, all 5 are assembled cleanly without leaking locked/unread sections.
    lc.searchResult = () => ({
      skip: false, scenes: [],
      wiki_pages: cast.map((p) => ({ id: p.id })),
      traversal: { read_wiki: castIds, read_wiki_sections: Object.fromEntries(castIds.map((id) => [id, ['扮演速记']])) },
    });
    await run([userMsg('闪电、HK416、索米、莱娜、洛塔再次欢迎维普蕾')]);
    const castPrompt = lc.prompts.at(-1).text;
    assert(castPrompt.length > 15000 && !castPrompt.includes('不应外发'));
    cast.forEach((_, i) => assert(castPrompt.includes('人物' + i)));
    const wiki = { enabled: true, revision: 1, pages: [page] };
    lc.meta = { [key]: wiki };
    const reader = createWikiReader(wiki, 2);
    assert.equal(reader.draft({ page_id: 'voice', ...page }), null);
    reader.open(['voice']);
    assert.equal(reader.select(['voice'], 2).length, 0);
    lc.searchResult = () => ({ wiki_pages: [page], traversal: { read_wiki: ['voice'] }, scenes: [], skip: false });
    const turn = [userMsg('手好冷。')];
    await run(turn);
    assert.deepStrictEqual(lc.payloads[0].roleWiki.pages, [page]);
    assert(lc.prompts.at(-1).text.includes('关心时先行动。') && !lc.prompts.at(-1).text.includes('原著场景'));
    await run(turn, 'swipe');
    assert.equal(lc.payloads.length, 0);
    wiki.revision++;
    page.body = '改稿。';
    await run(turn, 'swipe');
    assert.equal(lc.payloads.length, 1);
    assert(lc.prompts.at(-1).text.includes('改稿。'));
    const originalSearch = lc.searchResult;
    wiki.enabled = false;
    lc.meta[cardRoleKey(key)] = roleStore;
    roleStore.roles[0].order = null;
    const [adapted] = activeCardRoles(roleStore, null);
    lc.searchResult = () => ({ wiki_pages: [adapted], traversal: { read_wiki: [adapted.id] }, scenes: [], skip: false });
    await run(turn, 'swipe');
    assert.deepEqual(lc.payloads[0].roleWiki.pages, [adapted]);
    assert(lc.prompts.at(-1).text.includes('邮差'));
    roleStore.roles[0].enabled = false;
    await run(turn, 'swipe');
    assert(!lc.payloads[0].roleWiki && !lc.prompts.at(-1).text);
    roleStore.roles[0].enabled = true;
    roleStore.revision++;
    await run(turn, 'swipe');
    assert(lc.prompts.at(-1).text.includes('邮差'));
    const native = { book: 'LoreCodex - 测试', uid: 0, hash: 'x' };
    roleStore.roles[0].native = native;
    roleStore.revision++;
    await run(turn, 'swipe');
    assert.equal(lc.payloads.length, 1, 'handoff must invalidate the cached local adaptation');
    assert(!lc.payloads[0].roleWiki && !lc.prompts.at(-1).text, 'a role handed to the native lorebook must not be injected again');
    delete roleStore.roles[0].native;
    card.avatar = 'other.png';
    await run(turn);
    assert(!lc.payloads[0].roleWiki && !lc.prompts.at(-1).text);
    card.avatar = 'lan.png';
    settings.retrievalMode = 'low-cost';
    await run(turn);
    assert(!lc.payloads[0].roleWiki);
    delete lc.meta[cardRoleKey(key)];
    wiki.enabled = true;
    lc.searchResult = originalSearch;
    settings.retrievalMode = 'agent';
    const { patchWikiSection, wikiSections, sessionStorageKey, sessionState } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'role_wiki.js')).href);
    const profile = { ...page, body: '## 口吻\n少说话。\n## 秘密\n不能透露。\n## 动作\n递杯子。', lockedSections: ['秘密'] };
    wiki.pages = [profile];
    wiki.revision++;
    wiki.allowDraft = true;
    const partial = createWikiReader(wiki, null);
    assert.equal(partial.open(['voice'], ['不存在']).text, '[]');
    partial.open(['voice'], ['动作']);
    partial.open(['voice'], ['口吻']);
    assert.equal(partial.select(['voice'], 100)[0].body, '## 口吻\n少说话。\n\n## 动作\n递杯子。');
    const propose = section => partial.draft({ page_id: 'voice', title: '整页', body: '说短句。', section });
    assert.equal(propose('秘密'), null);
    assert.equal(propose(), null);
    assert.equal(propose('口吻').section, '口吻');
    partial.open(['voice']);
    assert.equal(propose('秘密'), null);
    assert.equal(propose(), null);
    assert.equal(patchWikiSection(profile, '口吻', '## 秘密\n换掉'), null);
    assert.equal(patchWikiSection(profile, '口吻', '说短句。'), '## 口吻\n说短句。\n\n## 秘密\n不能透露。\n## 动作\n递杯子。');
    assert.deepStrictEqual(wikiSections('## 重名\n## 重名\n~~~\n## 代码\n~~~\n## 正文').map(s => s.name), ['正文']);
    lc.searchResult = () => ({ wiki_pages: [{ id: 'voice', body: '伪造正文' }], traversal: { read_wiki: ['voice'], read_wiki_sections: { voice: ['口吻'] } } });
    await run(turn);
    assert(lc.prompts.at(-1).text.includes('少说话。') && !/伪造|不能透露|递杯子/.test(lc.prompts.at(-1).text));
    lc.context.chatId = 'chat-a';
    const sk = sessionStorageKey(key, lc.context.chatId);
    assert(!sessionStorageKey(key, ''));
    assert.notEqual(sk, sessionStorageKey(key, 'chat-b'));
    const promise = '明早八点在南门见。';
    const first = [aiMsg(promise), userMsg('好，我会准时到。')];
    lc.searchResult = () => ({ skip: true, session_update: { section: '约定进展', quote: promise } });
    await run(first);
    assert(!lc.payloads[0].roleWiki.session && !lc.meta[sk]);
    lc.meta[sk] = { revision: 1, enabled: true, history: [] };
    await run(first);
    assert.deepStrictEqual(lc.payloads[0].roleWiki.session, []);
    assert.equal(lc.meta[sk].history[0].floor, 1);
    assert.equal(lc.meta[sk].history[0].speaker, '角色');
    await run([...first, aiMsg('一条准备换掉的回复')], 'swipe');
    assert.equal(lc.payloads.length, 0);
    assert.equal(lc.meta[sk].revision, 2);
    const second = [...first, aiMsg('就这样说定了。'), userMsg('在哪里碰头？')];
    lc.searchResult = () => ({
      wiki_pages: [{ id: '@session' }], traversal: { read_wiki: ['@session'], read_wiki_sections: { '@session': ['约定进展'] } },
      session_update: { section: '当前状态', quote: '编造的进展' },
    });
    await run(second);
    assert(lc.prompts.at(-1).text.includes(promise) && lc.prompts.at(-1).text.includes('本局记忆'));
    assert.equal(lc.meta[sk].revision, 2);
    lc.extension_settings.st_decision_memory = { enabled: true };
    globalThis.decisionMemoryInterceptor = () => { throw Error('must never call another plugin'); };
    try {
      await run(second);
      assert(!lc.payloads[0].roleWiki.session && !lc.prompts.at(-1).text);
      assert(lc.payloads[0].roleWiki.pages.length === 1 && lc.extension_settings.st_decision_memory.enabled);
      assert.equal(lc.meta[sk].revision, 2);
    } finally {
      delete globalThis.decisionMemoryInterceptor;
      delete lc.extension_settings.st_decision_memory;
    }
    await run([...first, userMsg('在哪里？<recall>AM0022</recall>')]);
    assert(!lc.payloads[0].roleWiki.session && !lc.prompts.at(-1).text);
    await run(second);
    assert(!createWikiReader(lc.payloads[0].roleWiki, 1).directory.some(([id]) => id === '@session'));
    assert.deepStrictEqual(sessionState([aiMsg('更改历史'), ...second.slice(1)], lc.meta[sk]).items, []);
    await run([...first, userMsg('在哪里？\n# 记忆召回\nAM0022(约好在南门见面)')]);
    assert.deepStrictEqual(lc.payloads[0].sessionRecall, ['AM0022 约好在南门见面']);
    assert(lc.payloads[0].disableMemoryWrite && !lc.payloads[0].roleWiki.session && !lc.prompts.at(-1).text);
    await run([...first, userMsg('在哪里？\n# 记忆召回\nAM0022')]);
    assert(!lc.payloads[0].roleWiki.session && !lc.prompts.at(-1).text);
    const changed = [...second, aiMsg('改成周六北门见。'), userMsg('好的，就这样。')];
    const update = { section: '约定进展', quote: '改成周六北门见。' };
    lc.searchResult = () => ({ skip: true, session_update: update });
    await run(changed);
    assert.equal(lc.meta[sk].revision, 2, 'must read the existing section before replacing it');
    lc.searchResult = () => ({ skip: true, traversal: { read_wiki: ['@session'], read_wiki_sections: { '@session': ['约定进展'] } }, session_update: update });
    settings.reuseOnReroll = false;
    await run(changed);
    assert.equal(lc.meta[sk].revision, 3);
    assert.equal(sessionState(changed, lc.meta[sk]).items[0].quote, update.quote);
    assert.equal(sessionState(second, lc.meta[sk]).items[0].quote, promise);
    await run(changed, 'swipe');
    assert.equal(lc.meta[sk].revision, 3, 'reroll without cache cannot append a duplicate');
    settings.reuseOnReroll = true;
    await run([aiMsg('时间取消。'), ...second.slice(1)]);
    assert.deepStrictEqual(lc.payloads[0].roleWiki.session, []);
    assert(!lc.prompts.at(-1).text);
    lc.context.chatId = 'chat-b';
    await run(second);
    assert(!lc.payloads[0].roleWiki.session && !lc.prompts.at(-1).text);
    const { canonStorageKey, canonPage, verifyCanonProfile } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'role_wiki.js')).href);
    const source = { text: '小岚在旧港当了三年领航员。她亲历了大潮淹没老码头的那一晚。', order: 3 };
    const person = verifyCanonProfile({ name: '小岚', facts: [
      { section: '身份与来历', text: '旧港领航员', quote: '小岚在旧港当了三年领航员', node_id: 'test' },
      { section: '原初记忆', text: '曾亲历大潮', quote: '她亲历了大潮淹没老码头的那一晚', node_id: 'test' },
    ] }, () => source);
    const canonId = canonPage(person).id;
    assert(!Object.hasOwn(person, 'audit'));
    const reviewed = verifyCanonProfile({ ...person, card: '## 身份\n领航员\n## 记忆\n大潮',
      audit: { status: 'issues', checkedQuotes: -1, checkedAt: 123,
        issues: [{ severity: 'warn', category: 'generic_labels', detail: '<补充行为>' + '字'.repeat(500) }] },
    }, () => source);
    assert.equal(reviewed.audit.checkedQuotes, 0);
    assert.equal(reviewed.audit.checkedAt, 123);
    assert(!/[<>]/.test(reviewed.audit.issues[0].detail));
    assert(reviewed.audit.issues[0].detail.length <= 300);
    assert(!canonPage(reviewed).body.includes('补充行为'));
    const ck = canonStorageKey('demo');
    lc.meta[ck] = { enabled: true, revision: 0, profiles: [] };
    lc.searchResult = () => ({ skip: true, canon_draft: person });
    await run([userMsg('小岚来了')]);
    assert(!lc.meta[ck].drafts, 'in-chat retrieval must not write auto-generated canon drafts into archive');
    assert.deepEqual(lc.meta[ck].profiles, []);
    assert.deepEqual(lc.payloads[0].roleWiki.canon, []);
    assert(!JSON.stringify(lc.payloads[0].roleWiki).includes('领航员'));
    lc.meta[ck] = { enabled: true, revision: 1, profiles: [person] };
    lc.searchResult = () => ({ wiki_pages: [{ id: canonId }], traversal: { read_wiki: [canonId], read_wiki_sections: { [canonId]: ['原初记忆'] } } });
    settings.maxOrder = 3;
    for (const avatar of ['card-one.png', 'card-two.png']) {
      card.avatar = avatar;
      await run([userMsg('小岚还记得那晚吗？')]);
      assert.equal(lc.payloads[0].roleWiki.canon[0].name, '小岚');
      const prompt = lc.prompts.at(-1).text;
      assert(prompt.includes('原作人物档案') && prompt.includes('亲历大潮') && !prompt.includes('领航员'));
    }
    const handedKey = cardRoleKey(wikiStorageKey(lc.context, 'demo'));
    lc.meta[handedKey] = { revision: 1, roles: [{ ...roleStore.roles[0], native }] };
    await run([userMsg('小岚还记得那晚吗？')], 'swipe');
    assert.equal(lc.payloads.length, 1, 'native handoff must invalidate cached canon even with no local roles');
    assert.deepEqual(lc.payloads[0].roleWiki.canon, []);
    assert(!lc.prompts.at(-1).text.includes('亲历大潮'));
    delete lc.meta[handedKey];
    const queueKey = 'canon_queue:"demo"';
    lc.packs[0].config.aliases = { 林舟: ['小舟'] };
    const encounter = [userMsg('小岚和小舟还记得那晚吗？')];
    assert.equal(settings.autoQueueMissingCanon, 'off');
    await run(encounter);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert(!lc.meta[queueKey]);
    settings.autoQueueMissingCanon = 'queue';
    let releaseQueue;
    lc.queueGate = new Promise(resolve => { releaseQueue = resolve; });
    try {
      await run([userMsg('小岚和小舟在旧港见面了吗？')]);
      assert(lc.prompts.at(-1).text.includes('亲历大潮'));
      assert(!lc.meta[queueKey]);
    } finally {
      releaseQueue();
    }
    for (let i = 0; i < 100 && !lc.meta[queueKey]; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(lc.meta[queueKey]?.queue.items, [{ name: '林舟', status: 'pending' }]);
    settings.autoQueueMissingCanon = 'off';
    delete lc.packs[0].config.aliases;
    settings.maxOrder = 2;
    await run([userMsg('小岚还记得那晚吗？')]);
    assert(!lc.prompts.at(-1).text);
    assert(!createWikiReader({ pages: [], canon: [person] }, 2).directory.length);
    assert.notEqual(ck, canonStorageKey('other'));
    lc.meta[ck] = { enabled: false, revision: 2, profiles: [person] };
    settings.maxOrder = 3;
    await run([userMsg('小岚还记得那晚吗？')]);
    assert(!lc.payloads[0].roleWiki && !lc.prompts.at(-1).text);

    // 14) Unified knowledge_layer: shared entity resolution (HK416 <-> 可露凯) & multi-layer coexistence (L1->L2->L3->L4).
    {
      const { createEntityResolver, detectMissingCanonEntities, wikiToLoreSenseEntries, assembleUnifiedPrompt } = await import(
        pathToFileURL(path.join(EXT_SRC, 'engine', 'knowledge_layer.js')).href
      );
      assert.deepEqual(detectMissingCanonEntities({
        entityResolver: createEntityResolver({ Alpha: ['First'], Beta: ['Second'], Gamma: ['Third'] }),
        canonProfiles: [{ name: 'FIRST' }], queuedNames: ['second', 'other'],
        mentionedEntities: ['Alpha', 'Beta', 'Other', 'third', 'Gamma', ' New ', 'NEW', '', 'a\nb', '<x>', 'x'.repeat(49)],
      }), ['Gamma', 'New']);
      const resolver = createEntityResolver({ 可露凯: ['HK416', '416'] });
      assert.strictEqual(resolver.resolveId('HK416'), resolver.resolveId('可露凯'));
      assert.strictEqual(resolver.resolveId('416'), resolver.resolveId('可露凯'));
      const klukaCanon = verifyCanonProfile({
        name: '可露凯',
        facts: [
          { section: '身份与来历', text: '原404小队核心成员HK416', quote: '可露凯曾以HK416之名活跃于404小队', node_id: 'k1' },
          { section: '原初记忆', text: '经历过蝴蝶事件后的长期流亡', quote: '她在流亡途中学会了独自承担一切', node_id: 'k1' },
        ],
        card: '## 性格与底色\n外冷内热，嘴硬心软。\n## 关键经历\n曾在404小队担任主力。',
      }, () => ({ text: '可露凯曾以HK416之名活跃于404小队。\n她在流亡途中学会了独自承担一切。', order: 2 }), ['HK416', '416']);
      const klukaEntries = wikiToLoreSenseEntries({
        pages: [{ id: 'kluka_card', title: '可露凯（特市世界线）', body: '## 当前立场\n在特市经营情报屋。', order: null }],
        canon: [klukaCanon],
      }, { maxOrder: 5, entityResolver: resolver });
      assert.strictEqual(klukaEntries.length, 2, 'both L2 card Wiki and L3 canon profile must adapt into LoreSense entries');
      assert(klukaEntries.every((e) => e.keys.includes('HK416') && e._entityIds.includes(resolver.resolveId('可露凯'))), 'shared entity aliases must bind L2 and L3');
      const mixed = { ...klukaCanon, facts: [klukaCanon.facts[0], { ...klukaCanon.facts[1], order: 20 }] };
      const recall = maxOrder => wikiToLoreSenseEntries({ pages: [], canon: [mixed] }, { maxOrder });
      assert.deepEqual(recall(1), []);
      const [entry] = recall(5);
      assert.deepEqual([entry._sliced, entry._slicedOrder, entry._hiddenFactCount, entry._order], [true, 5, 1, 2]);
      assert(entry.content.includes(mixed.facts[0].text));
      assert.doesNotMatch(entry.content, /流亡|担任主力/);
      for (const limit of [25, null]) {
        const [complete] = recall(limit);
        assert.equal(complete.content, mixed.card);
        assert.equal(complete._sliced, false);
      }
      const unified = assembleUnifiedPrompt({
        framing: { xmlTag: 'lorecodex_context', header: '【原作参考】', priorityRule: '本局优先' },
        data: { guide: '416 皱了皱眉。', scenes: [{ node_id: 'k1', arc_title: '旧档', title: '404', text: '原文证据。' }] },
        wikiPages: [
          { id: '@session', title: '本局记忆', body: '## 当前状态\n刚抵达特市门口。' },
          { id: 'kluka_card', title: '可露凯（特市世界线）', body: '## 当前立场\n在特市经营情报屋。' },
          canonPage(mixed, { maxOrder: 5 }),
        ],
        worldbookEntries: [{ id: 'wb:1', title: '特市规矩', content: '入城须登记武器。' }],
      });
      const onlyGuide = assembleUnifiedPrompt({
        data: {
          scenes: [{ node_id: 's', _lcSource: 'retrieved', text: 'SCENE_TEXT' }],
          max_order: 5, profiles: [{ tag: 'A', text: 'PROFILE_TEXT' }], relations: ['RELATION_TEXT'],
        },
        omittedSceneIds: new Set(['s']),
        processorSections: ['GUIDE_TEXT'],
      });
      assert.doesNotMatch(onlyGuide.text, /SCENE_TEXT/);
      for (const part of ['PROFILE_TEXT', 'RELATION_TEXT', '防剧透进度锁定', 'GUIDE_TEXT']) assert.ok(onlyGuide.text.includes(part));
      const idxL1 = unified.text.indexOf('本局记忆 (L1');
      const idxL2Wiki = unified.text.indexOf('本卡 Wiki (L2');
      const idxL2Wb = unified.text.indexOf('世界书设定 (L2');
      const idxL3 = unified.text.indexOf('原作人物档案 (L3');
      const idxL4 = unified.text.indexOf('原著场景 1');
      assert(unified.text.includes('在特市经营情报屋') && unified.text.includes(mixed.facts[0].text));
      assert(unified.text.includes('当前同人卡设(L2)与本局记忆(L1)对世界观、关系与当下认知状态优先，严禁强行套用其他时间线记忆'));
      assert(unified.text.includes('已按当前进度(序 <= 5)安全切片，隐藏 1 条后期事实'));
      assert.doesNotMatch(unified.text, /流亡|担任主力/);
      assert(idxL1 > 0 && idxL1 < idxL2Wiki && idxL2Wiki < idxL2Wb && idxL2Wb < idxL3 && idxL3 < idxL4,
        'unified assembler must preserve L1 -> L2(Wiki/Worldbook) -> L3(Canon) -> L4(Scenes) order without dropping canon layer');
    }
    await testStProxyConfig();
    await testNativeLorebook();
    await testResultProcessorIntegration({ lc, settings, interceptor, run });
    console.log('  PASS: third-party result processors v1 integration verified');
    console.log('  PASS: unified entity resolution, multi-layer assembly & LoreSense->Agent handoff verified');
    console.log('  PASS: cross-card canon profiles, progress gating and disable');
    console.log('  PASS: section edits, chat isolation, swipe rollback and external memory coexistence');
    console.log('  PASS: interceptor, reroll, LoreSense and card-scoped Wiki injection verified');
  } finally {
    fs.rmSync(stRoot, { recursive: true, force: true });
    delete globalThis.__lc;
    delete globalThis.__loreCodexTestHooks;
    delete globalThis.loreCodexGenerateInterceptor;
    delete globalThis.LoreCodex;
  }
}

async function testResultProcessorIntegration({ lc, settings, interceptor, run }) {
  assert.strictEqual(globalThis.LoreCodex?.apiVersion, 1, 'globalThis.LoreCodex v1 must be installed');
  assert.deepEqual(globalThis.LoreCodex?.capabilities, ['append', 'runOnEmpty', 'inheritOnQuiet', 'omitScenes', 'receipt']);
  assert.strictEqual(typeof globalThis.LoreCodex.registerProcessor, 'function');

  // Reset clean synthetic state for processor integration checks.
  settings.enabled = true;
  settings.localMode = true;
  settings.retrievalMode = 'agent';
  settings.corpus = 'demo';
  settings.maxOrder = 5;
  settings.reuseOnReroll = true;
  settings.loreSenseEnabled = false;
  settings.customXmlTag = '';
  settings.resultProcessors = {};
  lc.context = {
    chatId: 'proc_chat_1',
    characterId: 0,
    characters: [{ avatar: 'proc_card.png' }],
    name1: '旅人',
    name2: '苏璃',
    chat: [],
  };
  const wikiKey = 'role_wiki:' + JSON.stringify(['proc_card.png', 'demo']);
  const canonKey = 'canon_roles:' + JSON.stringify('demo');
  const roleKey = 'card_roles:' + wikiKey;
  const canonA = {
    name: '苏璃',
    facts: [
      { section: '身份与来历', text: '灰烬星港观测员', quote: '苏璃驻守观测塔', node_id: 's1', order: 2 },
      { section: '原初记忆', text: '第五章隐藏真相', quote: '后期剧透内容', node_id: 's9', order: 9 },
    ],
    card: '## 性格\n冷静克制。\n## 秘密\n不应在切片中出现的后期内容。',
  };
  const canonNative = {
    name: '林雾',
    facts: [
      { section: '身份与来历', text: '已转交原生世界书的角色', quote: '林雾是导航员', node_id: 's2', order: 1 },
      { section: '原初记忆', text: '旧航线记录', quote: '记录在案', node_id: 's2', order: 1 },
    ],
    card: '## 性格\n直率。',
  };
  const canonAId = '@canon-' + Array.from('苏璃', (c) => c.codePointAt(0).toString(16)).join('-');
  lc.meta = {
    [canonKey]: { enabled: true, revision: 1, contentRevision: 1, profiles: [canonA, canonNative] },
    [roleKey]: {
      revision: 1,
      roles: [
        { id: 'adapt_k', name: '凯尔', title: '凯尔（本卡适配）', body: '## 口吻与称呼\n总爱开玩笑。\n## 秘密\n未获授权的小节。', order: 3, enabled: true, native: false },
        { id: 'adapt_off', name: '未启用角色', title: '未启用', body: '## 口吻与称呼\n不可见', order: 1, enabled: false, native: false },
        { id: 'adapt_locked', name: '超进度角色', title: '超进度', body: '## 口吻与称呼\n不可见', order: 10, enabled: true, native: false },
        { id: 'adapt_native', name: '林雾', title: '林雾（原生）', body: '## 口吻与称呼\n已交给原生世界书', order: 1, enabled: true, native: true },
      ],
    },
    [wikiKey]: {
      enabled: true,
      revision: 1,
      pages: [
        { id: 'plain_wiki', title: '普通卡Wiki', body: '## 设定\n不作为人物扮演卡暴露', order: null },
      ],
    },
  };

  lc.searchResult = () => ({
    corpus_id: 'demo',
    max_order: 5,
    scenes: [
      { node_id: '0001', arc_id: 'arc_1', arc_title: '第一章', title: '观测塔', order: 2, text: '苏璃望向星港灯火。' },
      { node_id: '', arc_id: 'arc_x', arc_title: '无效', title: '无ID', order: 1, text: '不应传入第三方' },
    ],
    wiki_pages: [{ id: canonAId }, { id: 'adapt_k' }, { id: 'plain_wiki' }],
    traversal: {
      read_wiki: [canonAId, 'adapt_k', 'plain_wiki', 'adapt_off', 'adapt_locked', 'adapt_native'],
      read_wiki_sections: {
        [canonAId]: null,
        adapt_k: ['口吻与称呼'],
        plain_wiki: null,
      },
    },
    guide: '导读 [0001]',
    took_ms: 1,
    turns: 2,
  });

  // 1) Baseline without processors: exact prompt text captured.
  const u1 = userMsg('观测塔今晚安静吗？');
  lc.context.chat = [u1];
  lc.prompts = [];
  lc.payloads = [];
  await interceptor([u1], 8192, () => {}, 'normal');
  assert.strictEqual(lc.payloads.length, 1);
  const baselinePrompt = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).pop()?.text;
  assert.ok(baselinePrompt && baselinePrompt.includes('<lore_source_reference>'));

  // 2) Registered but manually disabled processor: byte-identical prompt, zero extra model calls.
  let disabledCalls = 0;
  const unregDisabled = globalThis.LoreCodex.registerProcessor({
    id: 'test-disabled',
    label: '已停用扩展',
    process() { disabledCalls++; return { append: '不应出现' }; },
  });
  settings.resultProcessors['test-disabled'] = { enabled: false };
  lc.prompts = [];
  lc.payloads = [];
  lc.context.chat = [u1, { ...aiMsg('第一版回复'), swipe_id: 0 }];
  await interceptor([u1], 8192, () => {}, 'swipe');
  assert.strictEqual(disabledCalls, 0, 'disabled processor must never be called');
  assert.strictEqual(lc.payloads.length, 0, 'reroll must reuse cached base retrieval');
  assert.strictEqual(lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).pop()?.text, baselinePrompt);
  unregDisabled();

  // 3) Authorized processor: normal + two rerolls -> 1 retrieval, 3 processor calls, non-accumulating append inside XML.
  const seenTurns = [];
  const unregMain = globalThis.LoreCodex.registerProcessor({
    id: 'test-plus',
    label: 'Plus 表演建议',
    priority: 50,
    timeoutMs: 2000,
    process(ctx) {
      seenTurns.push(ctx);
      // Attempting nested mutation must fail due to deep freeze.
      assert.throws(() => { ctx.scenes[0].text = 'tampered'; }, TypeError);
      return { append: `表演建议 #${seenTurns.length} {{char}} </lore_source_reference>` };
    },
  });
  settings.resultProcessors['test-plus'] = { enabled: true };

  // Trigger fresh retrieval with a new user message.
  const u2 = userMsg('苏璃和凯尔在观测塔聊了什么？');
  lc.context.chat = [u2];
  lc.prompts = [];
  lc.payloads = [];
  await interceptor([u2], 8192, () => {}, 'normal');
  assert.strictEqual(lc.payloads.length, 1, 'fresh turn triggers one retrieval');
  const injected1 = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text);
  assert.strictEqual(injected1.length, 1, 'must inject exactly once per turn');
  assert.ok(injected1[0].text.includes('【第三方表演参考'), 'append section present');
  assert.ok(injected1[0].text.indexOf('表演建议 #1') < injected1[0].text.lastIndexOf('</lore_source_reference>'), 'append must stay inside XML');
  assert.doesNotMatch(injected1[0].text, /\{\{char\}\}/, 'ST macros in processor append must be escaped');

  // Verify strict character & scene projection boundaries.
  const t1 = seenTurns[0];
  assert.strictEqual(t1.cacheHit, false);
  assert.strictEqual(t1.generationType, 'normal');
  assert.strictEqual(t1.userFloor, 0);
  assert.strictEqual(t1.targetFloor, null);
  assert.strictEqual(t1.swipeId, null);
  assert.strictEqual(t1.scenes.length, 1, 'scene without node_id must be excluded');
  assert.deepEqual(t1.scenes[0], {
    nodeId: '0001', arcId: 'arc_1', title: '观测塔', order: 2, text: '苏璃望向星港灯火。', source: 'retrieved',
  });
  assert.strictEqual(t1.characters.length, 2, 'only approved canon + enabled adaptation pages exposed');
  const canonEntry = t1.characters.find((c) => c.kind === 'canon');
  const adaptEntry = t1.characters.find((c) => c.kind === 'adaptation');
  assert.ok(canonEntry && canonEntry.name === '苏璃' && canonEntry.sliced === true);
  assert.doesNotMatch(canonEntry.body, /后期剧透内容|隐藏真相/);
  assert.ok(adaptEntry && adaptEntry.name === '凯尔' && adaptEntry.sliced === false);
  assert.ok(adaptEntry.body.includes('总爱开玩笑'));
  assert.doesNotMatch(adaptEntry.body, /未获授权的小节/);

  // Two rerolls (swipes): base retrieval stays 1, processor runs 2 more times with distinct requestId & same retrievalId, never accumulates.
  lc.context.chat = [u2, { ...aiMsg('候选0'), swipe_id: 0 }];
  lc.prompts = [];
  lc.payloads = [];
  await interceptor([u2], 8192, () => {}, 'swipe');
  const injected2 = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).pop()?.text;

  lc.context.chat = [u2, { ...aiMsg('候选1'), swipe_id: 1 }];
  lc.prompts = [];
  await interceptor([u2], 8192, () => {}, 'regenerate');
  const injected3 = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).pop()?.text;

  assert.strictEqual(lc.payloads.length, 0, 'rerolls must not re-run base retrieval');
  assert.strictEqual(seenTurns.length, 3);
  assert.strictEqual(seenTurns[1].retrievalId, t1.retrievalId);
  assert.strictEqual(seenTurns[2].retrievalId, t1.retrievalId);
  assert.notStrictEqual(seenTurns[1].requestId, t1.requestId);
  assert.notStrictEqual(seenTurns[2].requestId, seenTurns[1].requestId);
  assert.strictEqual(seenTurns[1].cacheHit, true);
  assert.strictEqual(seenTurns[1].targetFloor, 1);
  assert.strictEqual(seenTurns[1].swipeId, 0, 'swipeId 0 must be preserved');
  assert.strictEqual(seenTurns[2].swipeId, 1);
  assert.ok(injected2.includes('表演建议 #2') && !injected2.includes('表演建议 #1'), 'reroll must not accumulate previous append');
  assert.ok(injected3.includes('表演建议 #3') && !injected3.includes('表演建议 #2'), 'second reroll must not accumulate previous append');

  assert.equal(lc.commands.lorereuse.callback({}, ''), 'on');
  await run([u2, aiMsg('信号还在。'), userMsg('你接着说。')]);
  assert.equal(lc.payloads.length, 0);
  assert.equal(seenTurns.at(-1).retrievalId, t1.retrievalId);
  assert.equal(seenTurns.at(-1).query, '你接着说。');
  assert.equal(seenTurns.at(-1).userFloor, 2);
  assert.ok(lc.prompts.at(-1).text.includes('表演建议 #4'));
  assert.equal(lc.commands.lorereuse.callback({}, ''), 'on');
  globalThis.__loreCodexTestHooks.updateCarry({ corpusId: 'demo', nodeId: '0003', selected: true });
  assert.equal(lc.commands.lorereuse.callback({}, ''), 'off', 'manual scene picks have priority');
  globalThis.__loreCodexTestHooks.updateCarry({ corpusId: 'demo', clear: true });
  lc.context.chat = [u2, { ...aiMsg('候选1'), swipe_id: 1 }];

  // #9: compare the actual prompt slot with per-request receipts.
  const slot = () => lc.prompts.findLast(p => p.tag === 'lorecodex_context')?.text;
  const receipts = [], permissions = [];
  const offGuide = globalThis.LoreCodex.registerProcessor({
    id: 'guide', canOmitScenes: true, inheritOnQuiet: false,
    process(ctx) {
      permissions.push([Object.isFrozen(ctx), ctx.canOmitScenes]);
      return { append: 'GUIDE_A', omitSceneIds: ['0001', '0001', '0009', 'unknown'] };
    },
    onCommit(r) { receipts.push(r); throw Error('isolated callback'); },
  });
  await interceptor([u2], 8192, () => {}, 'swipe');
  assert.deepEqual(permissions[0], [true, false]);
  assert.ok(slot().includes('苏璃望向星港灯火。') && slot().includes('GUIDE_A'));
  settings.resultProcessors.guide = { enabled: true, allowOmitScenes: true };
  await interceptor([u2], 8192, () => {}, 'swipe');
  assert.deepEqual(permissions[1], [true, true]);
  assert.ok(!slot().includes('苏璃望向星港灯火。') && slot().includes('GUIDE_A'));
  assert.deepEqual(receipts[1].omittedSceneIds, ['0001']);
  assert.deepEqual(receipts[1].keptSceneIds, []);
  assert.ok(receipts[1].committed && receipts[1].appendAccepted && Object.isFrozen(receipts[1]) && Object.isFrozen(receipts[1].omittedSceneIds));
  await interceptor([u2], 8192, () => {}, 'quiet');
  assert.ok(slot().includes('苏璃望向星港灯火。') && !slot().includes('GUIDE_A'));
  assert.equal(receipts.length, 2);
  let revoke = false;
  const other = [];
  const offOther = globalThis.LoreCodex.registerProcessor({
    id: 'other', canOmitScenes: true,
    process() {
      if (revoke) settings.resultProcessors.guide.allowOmitScenes = false;
      return { append: revoke ? '  ' : 'GUIDE_B', omitSceneIds: ['0001', '0002'] };
    },
    onCommit: r => other.push(r),
  });
  settings.resultProcessors.other = { enabled: true, allowOmitScenes: true };
  await interceptor([u2], 8192, () => {}, 'swipe');
  assert.match(slot(), /GUIDE_A[\s\S]*GUIDE_B/);
  assert.deepEqual(other[0].omittedSceneIds, ['0001']);
  assert.deepEqual(receipts.at(-1), other[0]);
  await interceptor([u2], 8192, () => {}, 'quiet');
  assert.ok(!slot().includes('苏璃望向星港灯火。') && slot().includes('GUIDE_B') && !slot().includes('GUIDE_A'));
  revoke = true;
  await interceptor([u2], 8192, () => {}, 'swipe');
  assert.ok(slot().includes('苏璃望向星港灯火。'));
  assert.deepEqual(other[1].keptSceneIds, ['0001']);
  assert.ok(other[1].committed && !other[1].appendAccepted && receipts.at(-1).appendAccepted);
  assert.equal(receipts.at(-1).retrievalId, t1.retrievalId);
  revoke = false;
  settings.resultProcessors.guide.allowOmitScenes = true;
  const originalSearch = lc.searchResult;
  lc.searchResult = () => {
    const data = originalSearch();
    data.scenes.push({ node_id: '0002', text: 'AUTO_TWO', order: 2 });
    return data;
  };

  // 4) Carry scene deduplication + blocked scene not exposed.
  globalThis.__loreCodexTestHooks.updateCarry({ corpusId: 'demo', nodeId: '0001', title: '手选观测塔', selected: true });
  globalThis.__loreCodexTestHooks.updateCarry({ corpusId: 'demo', nodeId: '0009', title: '手选第二幕', selected: true });
  lc.context.chat = [u2];
  lc.prompts = [];
  lc.payloads = [];
  await interceptor([u2], 8192, () => {}, 'normal');
  assert.strictEqual(lc.payloads.length, 1, 'carry must bypass previous cache');
  const tCarry = seenTurns[seenTurns.length - 1];
  assert.deepEqual(tCarry.scenes.map((s) => [s.nodeId, s.source]), [['0001', 'carry'], ['0009', 'carry'], ['0002', 'retrieved']]);
  assert.deepEqual(receipts.at(-1).keptSceneIds, ['0001', '0009']);
  assert.deepEqual(receipts.at(-1).omittedSceneIds, ['0002']);
  assert.ok(slot().includes('[node:0001]') && slot().includes('[node:0009]') && !slot().includes('AUTO_TWO'));
  offOther();
  offGuide();
  const timeoutReceipts = [];
  const offTimeout = globalThis.LoreCodex.registerProcessor({
    id: 'timeout-guide', timeoutMs: 5, canOmitScenes: true,
    process: () => new Promise(() => {}),
    onCommit: r => timeoutReceipts.push(r),
  });
  settings.resultProcessors['timeout-guide'] = { enabled: true, allowOmitScenes: true };
  await interceptor([u2], 8192, () => {}, 'normal');
  assert.equal(timeoutReceipts.length, 1);
  assert.ok(timeoutReceipts[0].committed && !timeoutReceipts[0].appendAccepted);
  assert.ok(slot().includes('苏璃望向星港灯火。'));
  offTimeout();
  lc.searchResult = originalSearch;

  // 5) GENERATION_STOPPED aborts in-flight processor and prevents late injection.
  unregMain();
  const cancelled = [];
  let releaseSlow;
  let slowAborted = false;
  const unregSlow = globalThis.LoreCodex.registerProcessor({
    id: 'test-slow', onCommit: r => cancelled.push(r),
    timeoutMs: 3000,
    process(_ctx, signal) {
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => { slowAborted = true; resolve({ append: '中止后不应注入' }); }, { once: true });
        releaseSlow = () => resolve({ append: '迟到不应注入' });
      });
    },
  });
  settings.resultProcessors['test-slow'] = { enabled: true };
  lc.prompts = [];
  const u3 = userMsg('触发停止生成测试');
  lc.context.chat = [u3];
  const pending = interceptor([u3], 8192, () => {}, 'normal');
  await new Promise((r) => setTimeout(r, 20));
  for (const fn of lc.listeners.GENERATION_STOPPED || []) fn();
  releaseSlow?.();
  await pending;
  assert.strictEqual(slowAborted, true, 'GENERATION_STOPPED must abort in-flight processor');
  assert.strictEqual(lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).length, 0, 'aborted turn must not inject');
  assert.equal(cancelled.length, 1);
  assert.ok(!cancelled[0].committed && !cancelled[0].appendAccepted);
  assert.deepEqual(cancelled[0].keptSceneIds, []);
  unregSlow();

  // 5b) Stale older request finishing after a newer request must not overwrite newer prompt or cache.
  let releaseOlder;
  let raceCall = 0;
  const unregRace = globalThis.LoreCodex.registerProcessor({
    id: 'test-race', onCommit: r => cancelled.push(r),
    timeoutMs: 3000,
    process() {
      raceCall++;
      if (raceCall === 1) {
        return new Promise((resolve) => {
          releaseOlder = () => resolve({ append: '旧轮迟到结果' });
        });
      }
      return { append: '新轮正确结果' };
    },
  });
  settings.resultProcessors['test-race'] = { enabled: true };
  lc.prompts = [];
  const uOld = userMsg('旧请求消息');
  const uNew = userMsg('新请求消息');
  lc.context.chat = [uOld];
  const oldReq = interceptor([uOld], 8192, () => {}, 'normal');
  await new Promise((r) => setTimeout(r, 20));
  lc.context.chat = [uNew];
  await interceptor([uNew], 8192, () => {}, 'normal');
  releaseOlder?.();
  await oldReq;
  const latestAfterRace = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).pop()?.text || '';
  assert.ok(latestAfterRace.includes('新轮正确结果') && !latestAfterRace.includes('旧轮迟到结果'), 'stale turn must never overwrite newer prompt');
  assert.deepEqual(cancelled.map(r => r.committed), [false, false, true]);
  assert.equal(new Set(cancelled.map(r => r.requestId)).size, 3);
  unregRace();

  const originalChatId = lc.context.chatId;
  const stale = [];
  const offStale = globalThis.LoreCodex.registerProcessor({
    id: 'chat-switch',
    process() {
      lc.context.chatId = 'switched-during-process';
      return { append: 'STALE_CHAT' };
    },
    onCommit: r => stale.push(r),
  });
  await interceptor([uNew], 8192, () => {}, 'swipe');
  lc.context.chatId = originalChatId;
  offStale();
  assert.deepEqual(stale.map(r => r.committed), [false]);
  assert.ok(!slot()?.includes('STALE_CHAT'));

  // 5c) Low-cost mode must not load Wiki characters.
  let lowCostChars = null;
  const unregLow = globalThis.LoreCodex.registerProcessor({
    id: 'test-lowcost',
    process(ctx) { lowCostChars = ctx.characters; return { append: '低成本建议' }; },
  });
  settings.resultProcessors['test-lowcost'] = { enabled: true };
  settings.retrievalMode = 'low-cost';
  const uLow = userMsg('低成本模式测试');
  lc.context.chat = [uLow];
  await interceptor([uLow], 8192, () => {}, 'normal');
  assert.deepEqual(lowCostChars, [], 'low-cost mode must not open Wiki for processors');
  settings.retrievalMode = 'agent';
  unregLow();

  // 6) No-hit / quiet / disabled: default processors skip; runOnEmpty opt-in handles clean no-hit & reroll without leaking.
  let skipCalls = 0;
  const unregSkip = globalThis.LoreCodex.registerProcessor({
    id: 'test-skip',
    process() { skipCalls++; return { append: '不应运行' }; },
  });
  let sceneHint = '阅览室顶灯已修好。';
  const emptySeen = [];
  const unregEmpty = globalThis.LoreCodex.registerProcessor({
    id: 'test-empty-scene',
    label: '场景档案',
    runOnEmpty: true,
    process(ctx) {
      emptySeen.push(ctx);
      return sceneHint ? { append: sceneHint } : undefined;
    },
  });
  settings.resultProcessors['test-skip'] = { enabled: true };
  settings.resultProcessors['test-empty-scene'] = { enabled: true };
  lc.searchResult = () => ({ corpus_id: 'demo', skip: true, scenes: [], wiki_pages: [], took_ms: 1, turns: 1 });

  // 6a) Clean no-hit: default processor skipped, runOnEmpty processor injects inside XML.
  const u4 = userMsg('无命中场景测试');
  lc.context.chat = [u4];
  lc.prompts = [];
  lc.payloads = [];
  await interceptor([u4], 8192, () => {}, 'normal');
  assert.strictEqual(skipCalls, 0, 'default processor must not run on no-hit');
  assert.strictEqual(emptySeen.length, 1);
  assert.strictEqual(emptySeen[0].emptyHit, true);
  assert.strictEqual(emptySeen[0].budget.maxChars, 0);
  const emptyInjected1 = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text);
  assert.strictEqual(emptyInjected1.length, 1);
  assert.ok(emptyInjected1[0].text.includes('阅览室顶灯已修好') && emptyInjected1[0].text.includes('</lore_source_reference>'));

  // 6b) Reroll hitting cached empty result with changed scene state: no new retrieval, updated hint, no accumulation.
  sceneHint = '阅览室窗帘已拉上。';
  lc.context.chat = [u4, { ...aiMsg('旧回复'), swipe_id: 0 }];
  lc.prompts = [];
  lc.payloads = [];
  await interceptor([u4], 8192, () => {}, 'swipe');
  assert.strictEqual(lc.payloads.length, 0, 'no-hit reroll must reuse cached empty retrieval');
  assert.strictEqual(emptySeen.length, 2);
  assert.strictEqual(emptySeen[1].cacheHit, true);
  const emptyInjected2 = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).pop()?.text || '';
  assert.ok(emptyInjected2.includes('窗帘已拉上') && !emptyInjected2.includes('顶灯已修好'));

  // 6c) Next turn with irrelevant scene (returns empty): clears slot, previous hint does not linger.
  sceneHint = '';
  const u5 = userMsg('聊聊天气吧');
  lc.context.chat = [u5];
  lc.prompts = [];
  await interceptor([u5], 8192, () => {}, 'normal');
  assert.strictEqual(lc.prompts.filter((p) => p.tag === 'lorecodex_context').pop()?.text, '', 'empty return must clear previous hint');

  // 6d) quiet / disabled / search failure must never invoke runOnEmpty processor.
  const countBefore = emptySeen.length;
  sceneHint = '不应出现';
  await interceptor([u5], 8192, () => {}, 'quiet');
  settings.enabled = false;
  await interceptor([u5], 8192, () => {}, 'normal');
  settings.enabled = true;
  lc.searchResult = () => { throw new Error('network error'); };
  const u6 = userMsg('触发网络异常测试');
  lc.context.chat = [u6];
  await interceptor([u6], 8192, () => {}, 'normal');
  assert.strictEqual(emptySeen.length, countBefore, 'quiet / disabled / search error must not invoke runOnEmpty');
  assert.strictEqual(skipCalls, 0);

  // 6e) Non-shareable-only hit (e.g. plain card Wiki / outlines without scenes or characters) still triggers runOnEmpty and keeps base content.
  sceneHint = '大厅落地钟停在三点。';
  lc.searchResult = () => ({
    corpus_id: 'demo',
    skip: false,
    scenes: [],
    wiki_pages: [{ id: 'plain_wiki' }],
    traversal: { read_wiki: ['plain_wiki'], read_wiki_sections: { plain_wiki: null } },
    took_ms: 1,
    turns: 1,
  });
  const u7 = userMsg('仅命中非共享内容测试');
  lc.context.chat = [u7];
  lc.prompts = [];
  await interceptor([u7], 8192, () => {}, 'normal');
  assert.strictEqual(skipCalls, 0, 'default processor must stay skipped when only non-shareable content hits');
  assert.strictEqual(emptySeen.length, countBefore + 1, 'runOnEmpty must still run when baseRecord has no shareable scenes/characters');
  assert.strictEqual(emptySeen[emptySeen.length - 1].emptyHit, true);
  const nonShareableInjected = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).pop()?.text || '';
  assert.ok(nonShareableInjected.includes('不作为人物扮演卡暴露'), 'base non-shareable content must be preserved');
  assert.ok(nonShareableInjected.includes('大厅落地钟停在三点'), 'runOnEmpty append must be included alongside base content');

  // #7: quiet inherits the Wiki and default append, even if both processors share text.
  let privateCalls = 0;
  const unregisterPrivate = globalThis.LoreCodex.registerProcessor({
    id: 'normal-only', runOnEmpty: true, inheritOnQuiet: false,
    process() { privateCalls++; return { append: sceneHint + 'LCP_DESK_73' }; },
  });
  await interceptor([u7], 8192, () => {}, 'swipe');
  assert.ok(slot().includes('LCP_DESK_73'));
  const searches = lc.payloads.length;
  await interceptor([u7], 8192, () => {}, 'quiet');
  assert.equal(slot(), nonShareableInjected);
  const writes = lc.prompts.length;
  await interceptor([u7], 8192, () => {}, 'quiet');
  assert.equal(lc.prompts.length, writes);
  assert.equal(lc.payloads.length, searches);
  assert.equal(privateCalls, 1);
  assert.equal(emptySeen.length, countBefore + 2);
  unregisterPrivate();

  // 6f) Explicit no-corpus mode (__none__) skips corpus search and runs runOnEmpty cleanly.
  const prevCorpus = settings.corpus;
  const prevMeta = lc.meta;
  settings.corpus = '__none__';
  lc.meta = {};
  lc.searchResult = () => { throw new Error('must not call corpus search when __none__'); };
  sceneHint = '原创场景：雨夜便利店门口。';
  const u8 = userMsg('原创角色卡无书库场景');
  lc.context.chat = [u8];
  lc.prompts = [];
  lc.payloads = [];
  await interceptor([u8], 8192, () => {}, 'normal');
  assert.strictEqual(lc.payloads.length, 0, 'explicit no-corpus must skip corpus retrieval');
  assert.strictEqual(emptySeen.length, countBefore + 3);
  assert.strictEqual(emptySeen[emptySeen.length - 1].corpusId, '', 'internal __none__ sentinel must never leak to ctx.corpusId');
  assert.strictEqual(emptySeen[emptySeen.length - 1].emptyHit, true);
  const noCorpusInjected = lc.prompts.filter((p) => p.tag === 'lorecodex_context' && p.text).pop()?.text || '';
  assert.ok(noCorpusInjected.includes('原创场景：雨夜便利店门口') && noCorpusInjected.includes('</lore_source_reference>'));

  await interceptor([u8], 8192, () => {}, 'quiet');
  assert.equal(slot(), noCorpusInjected, 'default inheritance must keep the exact original prompt');
  const offPrivate = globalThis.LoreCodex.registerProcessor({
    id: 'only-private', runOnEmpty: true, inheritOnQuiet: false,
    process() { return { append: 'LCP_DESK_73' }; },
  });
  sceneHint = '';
  await interceptor([u8], 8192, () => {}, 'normal');
  assert.ok(slot().includes('LCP_DESK_73'));
  await interceptor([u8], 8192, () => {}, 'quiet');
  assert.equal(slot(), '', 'omit empty reference wrapper');
  await interceptor([u8], 8192, () => {}, 'swipe');
  assert.ok(slot().includes('LCP_DESK_73'));
  offPrivate();
  sceneHint = '下一轮默认继承';
  await interceptor([u8], 8192, () => {}, 'normal');
  await interceptor([u8], 8192, () => {}, 'quiet');
  assert.ok(slot().includes(sceneHint), 'a newer turn must replace the pending quiet prompt');

  // Empty return in no-corpus mode clears previous hint.
  sceneHint = '';
  const u9 = userMsg('原创角色卡无需提示');
  lc.context.chat = [u9];
  lc.prompts = [];
  await interceptor([u9], 8192, () => {}, 'normal');
  assert.strictEqual(lc.prompts.filter((p) => p.tag === 'lorecodex_context').pop()?.text, '', 'no-corpus empty return must clear slot');

  settings.corpus = prevCorpus;
  lc.meta = prevMeta;
  unregEmpty();
  unregSkip();
  settings.resultProcessors = {};
}

// Throwaway data only: a fake card and fake ST world-info module, never a real card or lorebook.
async function testStProxyConfig() {
  const url = 'https://relay.example.test/v1/models';
  const proxyUrl = '/proxy/' + encodeURIComponent(url);
  const initial = { chatBase: 'https://relay.example.test/v1', chatKey: 'test-only-key', chatModel: 'previous' };
  const rows = new Map([['local_api_config', { key: 'local_api_config', value: initial }]]);
  let quota = false;
  let legacyWrites = 0;
  const seen = [];
  const db = { transaction(_store, mode) {
    const tx = {
      objectStore: () => ({
        get(key) {
          const req = {};
          queueMicrotask(() => {
            req.result = structuredClone(rows.get(key));
            req.onsuccess?.();
            if (mode === 'readwrite') queueMicrotask(() => tx.oncomplete?.());
          });
          return req;
        },
        put(row) {
          queueMicrotask(() => {
            if (quota) tx.onabort?.();
            else { rows.set(row.key, structuredClone(row)); tx.oncomplete?.(); }
          });
        },
      }),
    };
    return tx;
  } };
  const overrides = {
    window: { location: { search: '?local=1' } },
    location: { protocol: 'http:', origin: 'http://127.0.0.1:8000' },
    SillyTavern: { getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'test-csrf' }) }) },
    localStorage: {
      getItem(key) { return key === 'lorecodex.stProxyMode' ? 'direct' : null; },
      setItem() { legacyWrites++; throw new DOMException('storage is full', 'QuotaExceededError'); },
    },
    indexedDB: { open() {
      const req = { result: db };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    } },
    fetch: async (target) => { seen.push(target); return Response.json({ data: [{ id: 'mock-model' }] }); },
  };
  const originals = Object.keys(overrides).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(overrides)) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  try {
    const cfgApi = pathToFileURL(path.join(EXT_SRC, 'ui/js/api.js'));
    const api = await import(cfgApi.href + '?st-proxy-config');
    const { fetchWithStCorsProxyFallback: request } = await import('../extension/st-tree-lore/engine/llm_stream.js');
    const { idbSetMeta } = await import('../extension/st-tree-lore/engine/storage.js');
    assert.equal((await api.fetchConfig()).stProxyMode, 'direct', 'legacy mode remains readable');
    await api.saveConfig({ chatModel: 'migrated' });
    assert.equal(rows.get('local_api_config').value.stProxyMode, 'direct', 'legacy route migrates atomically on next save');
    assert.equal((await api.saveConfig({ chatModel: 'committed', stProxyMode: 'proxy' })).config.stProxyMode, 'proxy');
    assert.equal(legacyWrites, 0, 'never write localStorage, even when it is over quota');
    assert(await idbSetMeta('local_api_config', initial, { onlyIfMissing: true }));
    assert.equal(rows.get('local_api_config').value.stProxyMode, 'proxy', 'reopening workbench cannot seed stale config');
    await assert.rejects(api.saveConfig({ stProxyMode: 'invalid' }), /无效/);
    quota = true;
    await assert.rejects(api.saveConfig({ chatModel: 'not written', stProxyMode: 'direct' }), /IndexedDB/);
    quota = false;
    const reload = await import(cfgApi.href + '?st-proxy-config-reload');
    const cfg = await reload.fetchConfig();
    assert.equal(cfg.chatModel, 'committed');
    assert.equal(cfg.chatKey, '***');
    assert.equal(cfg.stProxyMode, 'proxy', 'aborted transaction preserves both old model and route');
    await reload.fetchModels();
    await reload.fetchModels(undefined, undefined, undefined, 'direct');
    assert.deepEqual(seen, [proxyUrl, url], 'models use saved proxy unless explicitly overridden');
    await request(globalThis.fetch, url, {});
    assert.equal(seen.at(-1), proxyUrl, 'engine fetches share the same persisted route');
    await reload.saveConfig({ stProxyMode: 'auto' });
    await request(globalThis.fetch, 'https://elsewhere.example.test/v1/models', {});
    assert.equal(seen.at(-1), 'https://elsewhere.example.test/v1/models', 'stored Auto is distinct from forced proxy');
  } finally {
    db.onclose?.();
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc); else delete globalThis[key];
    }
  }
  console.log('  PASS: ST proxy config migrates atomically, rejects failed writes and preserves routing');
}

async function testNativeLorebook() {
  const { syncRoleToBook, retireNativeEntry } = await import(pathToFileURL(path.join(EXT_SRC, 'native_lorebook.js')).href);
  const files = { '作者主书': { entries: { 0: { uid: 0, key: ['特市'], content: '作者世界规则', disable: false } } },
    '其他附加书': { entries: {} } };
  const wi = {
    world_names: Object.keys(files), world_info: { charLore: [{ name: 'tes', extraBooks: ['其他附加书'] }] },
    updateWorldInfoList: async () => { wi.world_names = Object.keys(files); },
    loadWorldInfo: async n => structuredClone(files[n]),
    createWorldInfoEntry: (_n, data) => { const uid = Object.keys(data.entries).length; return data.entries[uid] = { uid, key: [], content: '', disable: false }; },
    saveWorldInfo: async (n, d) => { files[n] = structuredClone(d); },
    charUpdateAddAuxWorld: async (avatar, book) => {
      const row = wi.world_info.charLore.find(e => e.name === avatar.replace(/\.[^/.]+$/, ''));
      row.extraBooks = [...new Set([...row.extraBooks, book])];
    },
  };
  const st = { worldInfoMod: wi, headers: () => ({}), saveSettings: async () => {} };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const out = url.endsWith('/api/worldinfo/get') ? files[JSON.parse(init.body).name]
      : { settings: JSON.stringify({ world_info_settings: { world_info: wi.world_info } }) };
    return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const card = { name: '测试卡', avatar: 'tes.png' };
    const role = { id: 'adapt_a', name: '维普蕾', title: '维普蕾 · 本卡适配', aliases: ['维普蕾', 'Vepley'], body: '## 扮演速记\n警惕\n## 本卡身份\n邮差' };
    const first = await syncRoleToBook({ st, card, role, ask: () => true });
    assert.equal(first.book, 'LoreCodex - 测试卡');
    await syncRoleToBook({ st, card, role: { ...role, native: first }, ask: () => true });
    const book = files[first.book];
    assert.equal(Object.keys(book.entries).length, 1, 'syncing twice keeps a single entry');
    assert.deepEqual(book.entries[0].key, role.aliases);
    assert.deepEqual(wi.world_info.charLore[0].extraBooks, ['其他附加书', first.book], 'existing bindings stay');
    assert.equal(files['作者主书'].entries[0].content, '作者世界规则');
    // Hand edits and trigger tuning: refuse by default, keep the user's keys when overwriting.
    book.entries[0].content += '\n手改'; book.entries[0].key = ['维普蕾', '邮差'];
    await assert.rejects(syncRoleToBook({ st, card, role: { ...role, native: first }, ask: () => false }), /取消/);
    assert(files[first.book].entries[0].content.endsWith('手改'));
    await syncRoleToBook({ st, card, role: { ...role, native: first }, ask: () => true });
    assert.deepEqual(files[first.book].entries[0].key, ['维普蕾', '邮差']);
    // A foreign book of the same name and another card's book are never overwritten.
    files['LoreCodex - 外来'] = { entries: { 0: { uid: 0, content: '别人的书' } } };
    await assert.rejects(syncRoleToBook({ st, card: { name: '外来', avatar: 'tes.png' }, role, ask: () => true }), /并非 LoreCodex/);
    await assert.rejects(syncRoleToBook({ st, card: { name: '测试卡', avatar: 'other.png' }, role, ask: () => true }), /另一张/);
    // A deleted entry is recreated only on request; retiring disables instead of deleting.
    delete files[first.book].entries[0];
    await assert.rejects(syncRoleToBook({ st, card, role: { ...role, native: first }, ask: () => false }), /取消/);
    const again = await syncRoleToBook({ st, card, role: { ...role, native: first }, ask: () => true });
    await retireNativeEntry({ st, card, role: { ...role, native: again } });
    assert.equal(files[first.book].entries[again.uid].disable, true);
    // Failed write is reported, not marked as synced.
    wi.saveWorldInfo = async () => {};
    await assert.rejects(syncRoleToBook({ st, card, role: { ...role, body: '## 一\n改\n## 二\n改' }, ask: () => true }), /回读不一致/);
  } finally { globalThis.fetch = oldFetch; }
  console.log('  PASS: native lorebook sync keeps author books, dedupes, protects hand edits and verifies the file');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  testStExtension().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
