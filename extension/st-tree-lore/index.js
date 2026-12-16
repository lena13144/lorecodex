const stRootUrl = new URL(
    import.meta.url.includes('/scripts/extensions/')
        ? import.meta.url.slice(0, import.meta.url.indexOf('/scripts/extensions/') + 1)
        : '../../../../',
    import.meta.url,
);

const [
    scriptMod,
    { extension_settings, getContext },
    { SlashCommand },
    { SlashCommandParser },
    engineMod,
    worldInfoMod,
] = await Promise.all([
    import(new URL('script.js', stRootUrl).href),
    import(new URL('scripts/extensions.js', stRootUrl).href),
    import(new URL('scripts/slash-commands/SlashCommand.js', stRootUrl).href),
    import(new URL('scripts/slash-commands/SlashCommandParser.js', stRootUrl).href),
    import(new URL('browser_engine.js', import.meta.url).href),
    import(new URL('scripts/world-info.js', stRootUrl).href).catch(() => null),
]);

const {
    extension_prompt_types,
    extension_prompt_roles,
    saveSettingsDebounced,
    setExtensionPrompt,
    eventSource,
    event_types,
    getRequestHeaders: stGetRequestHeaders,
} = scriptMod;

const {
    idbListCorpora,
    idbGetCorpus,
    idbSaveCorpus,
    idbGetMeta,
    idbSetMeta,
    idbRecordRun,
    buildLoreCorpusInBrowser,
    createBrowserTreeAgent,
    upgradeBrowserCorpusWithLLM,
    estimateBrowserLlmUpgradePlan,
    acquireCorpusBuildLock,
    formatDurationZh,
    setBrowserStorageMode,
    normalizeBrowserStorageMode,
    normalizeCustomHeaders,
    resolveMaskedCustomHeaders,
    parseLoreSenseWorldbook,
    runSemanticWorldbookSearch,
    clearLoreSenseSwipeCache,
    packWorldbookEntries,
    formatLoreSensePayload,
    mergeCachedSkillMeta,
    generateWorldbookSkillMeta,
} = engineMod;

const MODULE_NAME = 'st_tree_lore';
const PROMPT_TAG = 'lorecodex_context';
const LORESENSE_PROMPT_TAG = 'loresense_worldbook';

const defaultSettings = {
    enabled: true,
    localMode: true,
    storageMode: 'idb',
    retrievalMode: 'agent',
    ragServer: 'http://127.0.0.1:5240',
    corpus: '',
    maxOrder: null,
    recentTurns: 5,
    maxScenes: 0,
    maxTurns: 8,
    pov: '',
    depth: 1,
    chatBase: '',
    chatKey: '',
    chatModel: '',
    rerankBase: '',
    rerankKey: '',
    rerankModel: '',
    decisionKeys: '',
    decisionBase: '',
    decisionModel: 'gemini-decision-1',
    fastEngine: 'auto',
    customRetrievalPrompt: '',
    retrievalLimits: {},
    maxTokens: '',
    temperature: '',
    reasoningEffort: '',
    llmStream: true,
    customHeaders: {},
    reuseOnReroll: true,
    customXmlTag: '',
    customHeader: '',
    customPriorityRule: '',
    stripTags: '',
    charBindings: {},
    uiTheme: 'lamp',
    loreSenseEnabled: false,
    loreSenseMode: 'auto',
    loreSenseMaxChars: 16000,
    loreSenseMaxEntries: 0,
};

let corporaCache = [];
const corporaMap = new Map();
let localPacksCache = [];
const localPacksMap = new Map();
const localAgentsCache = new Map();
let serverDefaultCorpus = '';
let lastHealthInfo = null;
let lastLocalStorageError = '';
let lastInjectionSnapshot = null;
// 重生成时只忽略最后一条用户消息之后的回复，前文编辑必须使缓存失效。
let lastRetrievalCache = null;

function retrievalCacheKey(cfg, ctx, msgs, recentChat) {
    let idx = -1;
    for (let i = (msgs || []).length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && m.is_user && !m.is_system && m.mes) { idx = i; break; }
    }
    if (idx < 0) return '';
    return JSON.stringify([
        ctx?.chatId ?? '',
        ctx?.name1 ?? '',
        ctx?.name2 ?? '',
        idx,
        String(msgs[idx].mes),
        idx === msgs.length - 1 ? recentChat : collectRecentChat(msgs.slice(0, idx + 1), cfg.recentTurns, cfg.stripTags),
        (cfg.corpus || serverDefaultCorpus || '').trim(),
        Boolean(cfg.localMode),
        cfg.retrievalMode === 'low-cost' ? 'low-cost' : 'agent',
        cfg.chatBase || '',
        cfg.chatModel || '',
        cfg.rerankModel || '',
        cfg.rerankBase || '',
        cfg.fastEngine || 'auto',
        cfg.decisionModel || '',
        cfg.customRetrievalPrompt || '',
        normalizeMaxOrder(cfg.maxOrder),
        normalizeMaxScenes(cfg.maxScenes),
        normalizeMaxTurns(cfg.maxTurns),
        Math.max(1, Number(cfg.recentTurns) || 5),
        cfg.pov || '',
        cfg.customXmlTag || '',
        cfg.customHeader || '',
        cfg.customPriorityRule || '',
        cfg.stripTags || '',
    ]);
}

// ---- 聊天输入框上方的检索进度条：检索期间显示，结束即消失 ----
const TOOL_LABELS = {
    list_series: '查看分卷',
    list_story_arcs: '查看目录',
    get_arc_scenes: '展开篇章',
    read_scene: '精读原文',
    grep_scenes: '全文搜索',
    fallback_search: '补充检索',
};
const retrievalProgress = { el: null, timer: null, t0: 0, detail: '' };

function progressHost() {
    if (typeof document === 'undefined' || !document.getElementById) return { host: null, fixed: false };
    const form = document.getElementById('form_sheld');
    if (form) {
        if (typeof getComputedStyle !== 'function') return { host: form, fixed: false };
        const st = getComputedStyle(form);
        if (st.display !== 'none' && st.overflow === 'visible' && st.overflowY === 'visible') {
            return { host: form, fixed: false };
        }
    }
    return { host: document.body || form, fixed: true };
}

function renderRetrievalProgress() {
    const p = retrievalProgress;
    if (!p.el) return;
    const sec = Math.floor((Date.now() - p.t0) / 1000);
    p.el.querySelector('.lorecodex-progress-text').textContent = `LoreCodex 翻书中${p.detail ? ' · ' + p.detail : ''}`;
    p.el.querySelector('.lorecodex-progress-time').textContent = `${sec}s`;
}

function startRetrievalProgress(cfg) {
    const { host, fixed } = progressHost();
    if (!host) return;
    stopRetrievalProgress();
    const el = document.createElement('div');
    el.className = fixed ? 'lorecodex-progress lorecodex-progress-fixed' : 'lorecodex-progress';
    el.setAttribute('data-lc-theme', cfg?.uiTheme === 'paper' ? 'paper' : 'lamp');
    el.setAttribute('role', 'status');
    el.innerHTML = '<span class="lorecodex-progress-dot"></span><span class="lorecodex-progress-text"></span><span class="lorecodex-progress-time"></span>';
    if (!fixed) host.classList?.add('lorecodex-progress-host');
    host.appendChild(el);
    Object.assign(retrievalProgress, { el, t0: Date.now(), detail: '' });
    renderRetrievalProgress();
    retrievalProgress.timer = setInterval(renderRetrievalProgress, 1000);
}

function updateRetrievalProgress(d) {
    if (!retrievalProgress.el || !d) return;
    const parts = [];
    if (d.turn) parts.push(`第 ${d.turn} 轮`);
    const tools = Array.isArray(d.toolNames) ? d.toolNames : [];
    if (tools.length) parts.push([...new Set(tools.map((n) => TOOL_LABELS[n] || n))].join('、'));
    else if (d.kind === 'content') parts.push('整理结果');
    else if (d.kind === 'reasoning') parts.push('思考');
    const next = parts.join(' · ');
    if (next !== retrievalProgress.detail) {
        retrievalProgress.detail = next;
        renderRetrievalProgress();
    }
}

function stopRetrievalProgress() {
    const p = retrievalProgress;
    if (p.timer) clearInterval(p.timer);
    if (p.el && p.el.parentNode) {
        p.el.parentNode.classList?.remove('lorecodex-progress-host');
        p.el.parentNode.removeChild(p.el);
    }
    p.el = null;
    p.timer = null;
}

function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[c]));
}

function normalizeMaxScenes(val) {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 0), 12) : 0;
}

function normalizeMaxTurns(val) {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.max(Math.round(n), 2), 12) : 8;
}

function normalizeMaxOrder(val) {
    if (val === null || val === undefined || String(val).trim() === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.floor(n);
}

function normalizeTemperature(val) {
    if (val === null || val === undefined || String(val).trim() === '') return '';
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 && n <= 2 ? n : '';
}

function optionalTempOrNull(val) {
    const v = normalizeTemperature(val);
    return v === '' ? null : v;
}

function normalizeReasoningEffort(val) {
    return String(val || '').trim().toLowerCase();
}

function optionalReasoningOrNull(val) {
    const v = normalizeReasoningEffort(val);
    return v || null;
}

function normalizeStorageMode(val) {
    if (typeof normalizeBrowserStorageMode === 'function') return normalizeBrowserStorageMode(val);
    return String(val || '').trim().toLowerCase() === 'st-files' ? 'st-files' : 'idb';
}

function applyStorageMode(cfg) {
    const mode = normalizeStorageMode(cfg?.storageMode);
    if (typeof setBrowserStorageMode === 'function') {
        setBrowserStorageMode(mode, {
            getHeaders: typeof stGetRequestHeaders === 'function' ? stGetRequestHeaders : null,
        });
    }
    return mode;
}

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {
            ...defaultSettings,
            charBindings: {},
        };
    } else {
        for (const [k, v] of Object.entries(defaultSettings)) {
            if (extension_settings[MODULE_NAME][k] === undefined) {
                extension_settings[MODULE_NAME][k] = k === 'charBindings' ? {} : v;
            }
        }
        if (!extension_settings[MODULE_NAME].charBindings || typeof extension_settings[MODULE_NAME].charBindings !== 'object') {
            extension_settings[MODULE_NAME].charBindings = {};
        }
    }
    extension_settings[MODULE_NAME].storageMode = normalizeStorageMode(extension_settings[MODULE_NAME].storageMode);
    applyStorageMode(extension_settings[MODULE_NAME]);
    return extension_settings[MODULE_NAME];
}

const AUTO_STRIP_TAG_RE =
    /<([^\s<>/"'=]*(?:think|thought|cot|reason|analy|scratchpad|monolog|inner_|plan|reflect|ooc|status|hud|panel|style|script|updatevar|tableedit|details|recall|supplement|bbi_image|source_reference|思考|思维|推理|推演|分析|构思|草稿|自检|内心|心里话|独白|幕后|状态栏|面板|变量)[^\s<>/"'=]*)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;

function getStReasoningDelimiters() {
    try {
        const r = getContext()?.powerUserSettings?.reasoning;
        const prefix = typeof r?.prefix === 'string' ? r.prefix.trim() : '';
        const suffix = typeof r?.suffix === 'string' ? r.suffix.trim() : '';
        if (prefix && suffix) return { prefix, suffix };
    } catch (_) {}
    return null;
}

function parseStripTags(raw) {
    if (!raw) return [];
    const seen = new Set();
    const out = [];
    for (const part of String(raw).split(/[,，;；\s]+/)) {
        const name = part.trim().replace(/^<\/?/, '').replace(/\/?>$/, '').trim();
        if (!name) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(name);
    }
    return out;
}

function cleanMessage(mes, stripTags = '', reasoningDelims = getStReasoningDelimiters()) {
    if (!mes) return '';
    let s = String(mes);
    const taggedUser = s.match(/<本轮用户输入\b[^>]*>([\s\S]*?)<\/本轮用户输入>/i);
    if (taggedUser) s = taggedUser[1];
    if (reasoningDelims?.prefix && reasoningDelims?.suffix) {
        const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        s = s.replace(new RegExp(`${esc(reasoningDelims.prefix)}[\\s\\S]*?${esc(reasoningDelims.suffix)}`, 'gi'), '');
    }
    s = s.replace(AUTO_STRIP_TAG_RE, '');
    const extraTags = parseStripTags(stripTags);
    if (extraTags.length) {
        const alts = extraTags.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        s = s.replace(new RegExp(`<(${alts})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`, 'gi'), '');
    }
    s = s
        .replace(/```html[\s\S]*?```/gi, '')
        .replace(/<[^>]+>/g, '');
    const wrapped = s.match(/以下是用户的本轮输入[：:]\s*([\s\S]*?)(?:\n\s*以下输入的代码为|$)/);
    if (wrapped) s = wrapped[1];
    return s
        .replace(/\[时间约束词\][\s\S]*$/i, '')
        .replace(/# 记忆召回[\s\S]*$/i, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * 从用户消息里的数据库「# 记忆召回」块提取本局记忆。
 * 只保留自带括号摘要的条目，例如 AM0022(芙拉米尔交代委托规则)；纯编号（AM0057）的正文在世界书里，
 * 检索模型看不懂，直接丢弃。<supplement> 等其余部分不读。
 * @returns {string[]}
 */
function extractSessionRecall(mes) {
    const s = String(mes || '');
    const start = s.indexOf('# 记忆召回');
    if (start < 0) return [];
    const rest = s.slice(start);
    const end = rest.search(/<\/recall>|\n-{3,}|合计[：:]|<supplement>/);
    const block = end >= 0 ? rest.slice(0, end) : rest.slice(0, 4000);
    const out = [];
    let total = 0;
    const re = /\b(AM\d{2,})\s*[（(]([^()（）]{2,200})[)）]/g;
    let m;
    while ((m = re.exec(block))) {
        const line = `${m[1]} ${m[2].trim().slice(0, 100)}`;
        if (total + line.length > 1200) break;
        out.push(line);
        total += line.length;
    }
    return out;
}

function collectRecentChat(chat, maxTurns, stripTags = '') {
    const turns = Math.max(1, Number(maxTurns) || 5);
    return (chat || [])
        .filter(m => m && !m.is_system && m.mes && !String(m.mes).startsWith('[Pi 工作流]'))
        .slice(-(turns * 2))
        .map(m => {
            const t = cleanMessage(m.mes, stripTags);
            return {
                role: m.is_user ? 'user' : 'assistant',
                name: m.name || '',
                text: t.length <= 3500 ? t : (t.slice(0, 1200) + '\n…\n' + t.slice(-2300)),
            };
        })
        .filter(m => m.text);
}

function buildApiConfig(cfg) {
    const out = {};
    if (cfg.chatBase) out.chatBase = cfg.chatBase.trim();
    if (cfg.chatKey) out.chatKey = cfg.chatKey.trim();
    if (cfg.chatModel) out.chatModel = cfg.chatModel.trim();
    if (cfg.rerankBase) out.rerankBase = cfg.rerankBase.trim();
    if (cfg.rerankKey) out.rerankKey = cfg.rerankKey.trim();
    if (cfg.rerankModel) out.rerankModel = cfg.rerankModel.trim();
    if (cfg.decisionKeys) out.decisionKeys = cfg.decisionKeys.trim();
    if (cfg.decisionBase) out.decisionBase = cfg.decisionBase.trim();
    if (cfg.decisionModel) out.decisionModel = cfg.decisionModel.trim();
    if (cfg.fastEngine) out.fastEngine = cfg.fastEngine.trim();
    if (cfg.customRetrievalPrompt) out.customRetrievalPrompt = cfg.customRetrievalPrompt.trim();
    if (cfg.retrievalLimits && typeof cfg.retrievalLimits === 'object' && Object.keys(cfg.retrievalLimits).length) {
        out.retrievalLimits = cfg.retrievalLimits;
    }
    out.retrievalMode = cfg.retrievalMode === 'low-cost' ? 'low-cost' : 'agent';
    const mt = Number(cfg.maxTokens);
    if (Number.isFinite(mt) && mt > 0) out.maxTokens = Math.floor(mt);
    const t = normalizeTemperature(cfg.temperature);
    if (t !== '') out.temperature = t;
    const re = normalizeReasoningEffort(cfg.reasoningEffort);
    if (re) out.reasoningEffort = re;
    out.llmStream = cfg.llmStream !== false;
    const ch = normalizeCustomHeaders(cfg.customHeaders);
    if (Object.keys(ch).length) out.customHeaders = ch;
    return out;
}

let resolvedServerBase = '';

function getConfiguredServerBase(cfg) {
    return (cfg.ragServer || 'http://127.0.0.1:5240').trim().replace(/\/+$/, '');
}

function getServerBase(cfg) {
    return resolvedServerBase || getConfiguredServerBase(cfg);
}

function getLanFallbackBase(rawBase) {
    try {
        const u = new URL(rawBase);
        const h = u.hostname.toLowerCase();
        const pageHost = String(window?.location?.hostname || '').trim();
        const pageLower = pageHost.toLowerCase();
        if (
            pageHost &&
            (h === '127.0.0.1' || h === 'localhost') &&
            pageLower !== '127.0.0.1' &&
            pageLower !== 'localhost'
        ) {
            u.hostname = pageHost;
            return u.origin;
        }
    } catch (_) {}
    return '';
}

let onWorkbenchClosedHook = null;

function buildWorkbenchUrls(cfg, { runId = '', corpusId = '', action = '' } = {}) {
    const cid = String(corpusId || cfg.corpus || serverDefaultCorpus || '').trim();
    const useLocalUi = Boolean(cfg.localMode) || !lastHealthInfo?.ok || (cid && localPacksMap.has(cid) && !corporaCache.some(c => c.id === cid));
    const qEmbed = new URLSearchParams();
    qEmbed.set('embed', '1');
    if (useLocalUi) qEmbed.set('local', '1');
    if (useLocalUi && normalizeStorageMode(cfg.storageMode) === 'st-files') qEmbed.set('storage', 'st-files');
    if (cid) qEmbed.set('corpus', cid);
    if (action) qEmbed.set('action', action);
    if (cfg.uiTheme === 'paper' || cfg.uiTheme === 'lamp') qEmbed.set('theme', cfg.uiTheme);
    const qStandalone = new URLSearchParams();
    if (useLocalUi) qStandalone.set('local', '1');
    if (useLocalUi && normalizeStorageMode(cfg.storageMode) === 'st-files') qStandalone.set('storage', 'st-files');
    if (cid) qStandalone.set('corpus', cid);
    if (action) qStandalone.set('action', action);
    if (cfg.uiTheme === 'paper' || cfg.uiTheme === 'lamp') qStandalone.set('theme', cfg.uiTheme);
    const hash = runId ? `#run=${encodeURIComponent(runId)}` : '';
    const qsStandalone = qStandalone.toString();

    if (useLocalUi) {
        const localUiUrl = new URL('./ui/index.html', import.meta.url);
        const baseHref = localUiUrl.href.split('?')[0].split('#')[0];
        return {
            embedUrl: `${baseHref}?${qEmbed.toString()}${hash}`,
            standaloneUrl: `${baseHref}${qsStandalone ? '?' + qsStandalone : ''}${hash}`,
            isLocalUi: true,
        };
    }

    const base = getServerBase(cfg);
    return {
        embedUrl: `${base}/?${qEmbed.toString()}${hash}`,
        standaloneUrl: `${base}/${qsStandalone ? '?' + qsStandalone : ''}${hash}`,
        isLocalUi: false,
    };
}

function buildLocalApiConfigPayload(cfg) {
    return {
        defaultCorpus: cfg.corpus || '',
        chatBase: cfg.chatBase || '',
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
        temperature: optionalTempOrNull(cfg.temperature),
        reasoningEffort: optionalReasoningOrNull(cfg.reasoningEffort),
        llmStream: cfg.llmStream !== false,
        customHeaders: normalizeCustomHeaders(cfg.customHeaders),
    };
}

function applyMaskedKey(cfg, field, rawVal, overwrite) {
    if (rawVal === undefined) return;
    const val = String(rawVal || '').trim();
    if (overwrite) {
        if (!val) cfg[field] = '';
        else if (!/^\*+$/.test(val)) cfg[field] = val;
    } else if (!cfg[field] && val && !/^\*+$/.test(val)) {
        cfg[field] = val;
    }
}

function applySharedApiConfig(cfg, src, {
    overwrite = true,
    includeChat = true,
    overwriteChatKey = true,
    includeTuning = true,
    includeRetrieval = true,
} = {}) {
    if (!src || typeof src !== 'object') return;
    if (includeChat) {
        const prevBase = String(cfg.chatBase || '').trim().replace(/\/+$/, '').toLowerCase();
        const nextBase = String(src.chatBase || '').trim().replace(/\/+$/, '').toLowerCase();
        if ((overwrite || !cfg.chatBase) && src.chatBase) cfg.chatBase = src.chatBase;
        if (overwrite && !overwriteChatKey && /^\*+$/.test(String(src.chatKey || '').trim())) {
            // Server holds its own chatKey; clear stale ST-side chatKey so /tree-search doesn't override a rotated server key.
            cfg.chatKey = '';
        } else if (overwrite && nextBase && prevBase && nextBase !== prevBase && (!src.chatKey || /^\*+$/.test(String(src.chatKey).trim()))) {
            cfg.chatKey = '';
        } else if ((overwrite && overwriteChatKey ? true : !cfg.chatKey) && src.chatKey && !/^\*+$/.test(src.chatKey)) {
            cfg.chatKey = src.chatKey;
        }
        if ((overwrite || !cfg.chatModel) && src.chatModel) cfg.chatModel = src.chatModel;
    }
    if (includeTuning) {
        if (overwrite) {
            cfg.maxTokens = Number(src.maxTokens) > 0 ? Number(src.maxTokens) : '';
            cfg.temperature = normalizeTemperature(src.temperature);
            cfg.reasoningEffort = normalizeReasoningEffort(src.reasoningEffort);
            cfg.llmStream = src.llmStream !== false;
        } else {
            if ((cfg.maxTokens === '' || cfg.maxTokens === undefined || cfg.maxTokens === null) && Number(src.maxTokens) > 0) {
                cfg.maxTokens = Number(src.maxTokens);
            }
            if (normalizeTemperature(cfg.temperature) === '' && normalizeTemperature(src.temperature) !== '') {
                cfg.temperature = normalizeTemperature(src.temperature);
            }
            if (!normalizeReasoningEffort(cfg.reasoningEffort) && normalizeReasoningEffort(src.reasoningEffort)) {
                cfg.reasoningEffort = normalizeReasoningEffort(src.reasoningEffort);
            }
        }
    }
    if (includeRetrieval) {
        if (overwrite) {
            if (src.retrievalMode !== undefined) cfg.retrievalMode = src.retrievalMode === 'low-cost' ? 'low-cost' : 'agent';
            if (src.rerankBase !== undefined) cfg.rerankBase = String(src.rerankBase || '').trim();
            applyMaskedKey(cfg, 'rerankKey', src.rerankKey, true);
            if (src.rerankModel !== undefined) cfg.rerankModel = String(src.rerankModel || '').trim();
            applyMaskedKey(cfg, 'decisionKeys', src.decisionKeys, true);
            if (src.decisionBase !== undefined) cfg.decisionBase = String(src.decisionBase || '').trim();
            if (src.decisionModel !== undefined) cfg.decisionModel = String(src.decisionModel || '').trim() || 'gemini-decision-1';
            if (src.fastEngine !== undefined) cfg.fastEngine = String(src.fastEngine || 'auto').trim();
            if (src.customRetrievalPrompt !== undefined) cfg.customRetrievalPrompt = String(src.customRetrievalPrompt || '').trim();
            if (src.retrievalLimits !== undefined) cfg.retrievalLimits = src.retrievalLimits && typeof src.retrievalLimits === 'object' ? src.retrievalLimits : {};
        } else {
            if (!cfg.retrievalMode && (src.retrievalMode === 'low-cost' || src.retrievalMode === 'agent')) {
                cfg.retrievalMode = src.retrievalMode;
            }
            if (!cfg.rerankBase && src.rerankBase) cfg.rerankBase = String(src.rerankBase).trim();
            applyMaskedKey(cfg, 'rerankKey', src.rerankKey, false);
            if (!cfg.rerankModel && src.rerankModel) cfg.rerankModel = String(src.rerankModel).trim();
            applyMaskedKey(cfg, 'decisionKeys', src.decisionKeys, false);
            if (!cfg.decisionBase && src.decisionBase) cfg.decisionBase = String(src.decisionBase).trim();
            if ((!cfg.decisionModel || cfg.decisionModel === 'gemini-decision-1') && src.decisionModel) {
                cfg.decisionModel = String(src.decisionModel).trim();
            }
            if ((!cfg.fastEngine || cfg.fastEngine === 'auto') && src.fastEngine) {
                cfg.fastEngine = String(src.fastEngine).trim();
            }
            if (!cfg.customRetrievalPrompt && src.customRetrievalPrompt) {
                cfg.customRetrievalPrompt = String(src.customRetrievalPrompt).trim();
            }
            if ((!cfg.retrievalLimits || !Object.keys(cfg.retrievalLimits).length) && src.retrievalLimits && typeof src.retrievalLimits === 'object') {
                cfg.retrievalLimits = src.retrievalLimits;
            }
        }
    }
    if (overwrite && src.customHeaders !== undefined) {
        cfg.customHeaders = resolveMaskedCustomHeaders(src.customHeaders, cfg.customHeaders, true);
    } else if (!overwrite && (!cfg.customHeaders || !Object.keys(cfg.customHeaders).length) && src.customHeaders && typeof src.customHeaders === 'object') {
        cfg.customHeaders = resolveMaskedCustomHeaders(src.customHeaders, cfg.customHeaders, true);
    }
}

function openWorkbenchModal(cfg, { runId = '', corpusId = '', action = '' } = {}) {
    if (cfg.chatBase || cfg.chatKey || cfg.chatModel) {
        idbSetMeta('local_api_config', buildLocalApiConfigPayload(cfg)).catch(() => {});
    }
    const { embedUrl, standaloneUrl } = buildWorkbenchUrls(cfg, { runId, corpusId, action });
    const cid = String(corpusId || cfg.corpus || serverDefaultCorpus || '').trim();
    const cName = corporaMap.get(cid)?.name || cid || 'LoreCodex';

    let backdrop = $('#lorecodex_wb_modal');
    if (!backdrop.length) {
        const modalHtml = `
        <div id="lorecodex_wb_modal" class="lorecodex-wb-backdrop" role="dialog" aria-modal="true" aria-label="LoreCodex 工作台">
            <div class="lorecodex-wb-modal">
                <div class="lorecodex-wb-head">
                    <div class="lorecodex-wb-title">
                        <span>LoreCodex 典籍工作台</span>
                        <span id="lorecodex_wb_corpus_pill" class="lorecodex-pill accent"></span>
                    </div>
                    <div class="lorecodex-wb-actions">
                        <a id="lorecodex_wb_extlink" class="menu_button" target="_blank" rel="noopener" style="text-decoration:none;width:auto;padding:4px 10px;">新窗口</a>
                        <button type="button" id="lorecodex_wb_close" class="menu_button" style="width:auto;padding:4px 10px;">关闭</button>
                    </div>
                </div>
                <iframe id="lorecodex_wb_iframe" class="lorecodex-wb-frame" src="about:blank"></iframe>
            </div>
        </div>`;
        $('body').append(modalHtml);
        backdrop = $('#lorecodex_wb_modal');

        const closeModal = () => {
            if (!backdrop.hasClass('open')) return;
            backdrop.removeClass('open');
            $('#lorecodex_wb_iframe').attr('src', 'about:blank');
            if (typeof onWorkbenchClosedHook === 'function') {
                Promise.resolve(onWorkbenchClosedHook()).catch(() => {});
            }
        };

        $('#lorecodex_wb_close').on('click', closeModal);
        backdrop.on('click', (e) => {
            if (e.target === backdrop[0]) closeModal();
        });
        $(document).on('keydown.lorecodexWb', (e) => {
            if (e.key === 'Escape' && backdrop.hasClass('open')) closeModal();
        });
    }

    $('#lorecodex_wb_corpus_pill').text(cName);
    $('#lorecodex_wb_extlink').attr('href', standaloneUrl);
    $('#lorecodex_wb_iframe').attr('src', embedUrl);
    backdrop.attr('data-lc-theme', cfg.uiTheme === 'paper' ? 'paper' : 'lamp');
    backdrop.addClass('open');
}

async function probeServerHealthAndCorpora(base) {
    const [hr, cr] = await Promise.all([
        fetch(`${base}/health`).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch(`${base}/corpora`).then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    return { hr, cr };
}

async function refreshLocalPacks() {
    localPacksCache = [];
    localPacksMap.clear();
    localAgentsCache.clear();
    lastLocalStorageError = '';
    const storageMode = normalizeStorageMode(extension_settings[MODULE_NAME]?.storageMode);
    const demoSeededKey = storageMode === 'st-files' ? 'demo_seeded:st-files' : 'demo_seeded';
    try {
        let rows = await idbListCorpora();
        if (!rows.length) {
            const alreadySeeded = typeof idbGetMeta === 'function' ? await idbGetMeta(demoSeededKey, false).catch(() => false) : false;
            if (!alreadySeeded) {
                try {
                    const demoUrl = new URL('./ui/demo-chronicles.lorepack.json', import.meta.url).href;
                    const r = await fetch(demoUrl);
                    if (r.ok) {
                        const rawPack = await r.json();
                        const demoPack = buildLoreCorpusInBrowser({
                            rawJson: rawPack,
                            corpusId: rawPack.id || rawPack.corpus_id || 'demo-chronicles',
                            name: rawPack.corpus_name || rawPack.indexData?.corpus_name || '苍穹残响·灰烬星港编年史',
                        });
                        await idbSaveCorpus(demoPack);
                        if (typeof idbSetMeta === 'function') await idbSetMeta(demoSeededKey, true).catch(() => {});
                        rows = await idbListCorpora();
                    }
                } catch (_) {}
            }
        }
        localPacksCache = rows;
        localPacksMap.clear();
        localAgentsCache.clear();
        for (const p of rows) {
            localPacksMap.set(p.id, p);
        }
    } catch (e) {
        lastLocalStorageError = e?.message || String(e);
        console.warn(`[LoreCodex] Local storage (${storageMode}) unavailable:`, e);
    }
}

function isUsingLocalEngine(cfg) {
    if (cfg.localMode) return true;
    if (!lastHealthInfo?.ok && localPacksMap.size > 0) return true;
    if (cfg.corpus && localPacksMap.has(cfg.corpus) && !corporaCache.some(c => c.id === cfg.corpus)) return true;
    return false;
}

async function getLocalAgent(corpusId) {
    const id = String(corpusId || '').trim() || (localPacksCache[0]?.id || '');
    if (!id || !localPacksMap.has(id)) return null;
    if (!localAgentsCache.has(id)) {
        const fullPack = await idbGetCorpus(id);
        if (!fullPack) return null;
        localAgentsCache.set(id, createBrowserTreeAgent(fullPack));
    }
    return localAgentsCache.get(id);
}

async function fetchCorporaAndHealth(cfg) {
    applyStorageMode(cfg);
    await refreshLocalPacks();
    let srvOk = false;
    if (!cfg.localMode) {
        const primary = getConfiguredServerBase(cfg);
        try {
            let { hr, cr } = await probeServerHealthAndCorpora(primary);
            if (cr && hr?.ok) {
                resolvedServerBase = primary;
                srvOk = true;
            } else {
                const lanAlt = getLanFallbackBase(primary);
                if (lanAlt) {
                    const altRes = await probeServerHealthAndCorpora(lanAlt);
                    if (altRes.cr && altRes.hr?.ok) {
                        hr = altRes.hr;
                        cr = altRes.cr;
                        resolvedServerBase = lanAlt;
                        srvOk = true;
                    }
                }
            }
            lastHealthInfo = hr;
            if (cr) {
                corporaCache = Array.isArray(cr.corpora) ? cr.corpora : [];
                serverDefaultCorpus = String(cr.defaultCorpus || '');
            } else {
                corporaCache = [];
            }
        } catch (_) {
            lastHealthInfo = null;
            corporaCache = [];
        }
    } else {
        lastHealthInfo = null;
        corporaCache = [];
    }

    corporaMap.clear();
    if (!cfg.localMode) {
        for (const c of corporaCache) corporaMap.set(c.id, c);
    }
    for (const p of localPacksCache) {
        if (!corporaMap.has(p.id)) {
            const arcs = p.indexData?.arcs || [];
            const rawSt = p.indexData?.stats || {};
            let totalScenes = 0;
            let sumScenes = 0;
            let sumArcs = 0;
            for (const a of arcs) {
                const aScenes = a.scenes || [];
                totalScenes += aScenes.length;
                let allDone = aScenes.length > 0;
                for (const s of aScenes) {
                    const sDone = s._llm_done === true || (s._llm_done !== false && Boolean(String(s.summary || '').trim()));
                    if (sDone) sumScenes += 1;
                    else allDone = false;
                }
                if (a._llm_done === true || (a._llm_done !== false && allDone && aScenes.length > 0)) {
                    sumArcs += 1;
                }
            }
            const resolvedLlmScenes = typeof rawSt.llm_scenes === 'number'
                ? rawSt.llm_scenes
                : (rawSt.llm_arcs === 0 ? 0 : sumScenes);
            const resolvedLlmArcs = typeof rawSt.llm_arcs === 'number'
                ? rawSt.llm_arcs
                : (rawSt.llm_scenes === 0 ? 0 : sumArcs);
            const st = {
                ...rawSt,
                arcs: Number(rawSt.arcs) || arcs.length,
                scenes: Number(rawSt.scenes) || totalScenes || Object.keys(p.textsData || {}).length,
                llm_arcs: Number(resolvedLlmArcs) || 0,
                llm_scenes: Number(resolvedLlmScenes) || 0,
                total_chars: Number(rawSt.total_chars) || 0,
            };
            corporaMap.set(p.id, {
                id: p.id,
                name: `${p.config?.name || p.id}`,
                stats: st,
                prompt_framing: p.config?.prompt_framing,
                isLocal: true,
            });
        }
    }

    const allIds = [...corporaMap.keys()];
    if (allIds.length > 0 && (!cfg.corpus || !corporaMap.has(cfg.corpus))) {
        cfg.corpus = corporaMap.has(serverDefaultCorpus) ? serverDefaultCorpus : allIds[0];
        saveSettingsDebounced();
    }
    return srvOk;
}

function getEffectiveFraming(corpusMeta, cfg) {
    const pf = corpusMeta?.prompt_framing || {};
    const cName = corpusMeta?.name || cfg.corpus || '当前典籍';
    const rawTag = (cfg.customXmlTag || pf.xml_tag || 'lore_source_reference').trim();
    const xmlTag = rawTag.replace(/[^a-zA-Z0-9_-]/g, '') || 'lore_source_reference';
    const header = (cfg.customHeader || pf.header || `以下为《${cName}》中检索并核实的过往剧情原文与设定片段。请将其作为角色回忆或既有经历自然融入扮演，不要机械复读旁白。`).trim();
    const priorityRule = (cfg.customPriorityRule || pf.priority_rule || '【事实优先级】若原作片段细节与当前世界书/角色卡设定或本局对话已确认的新发展存在冲突，一律以本局当前时间线为准。').trim();
    return { xmlTag, header, priorityRule };
}

function renderLastPreview(cfg) {
    const box = $('#lorecodex_last_preview');
    if (!box.length) return;
    if (!lastInjectionSnapshot) {
        box.html('<div class="lorecodex-last-empty">尚未触发检索 · 发送对话后将在此显示命中状态</div>');
        return;
    }
    const snap = lastInjectionSnapshot;
    const lm = snap.librarian_memory || {};
    const lmMatched = Array.isArray(lm.matched) ? lm.matched : [];
    const lmSaved = lm.saved || null;
    const statusPill = snap.skip
        ? `<span class="lorecodex-pill skip">跳过注入</span>${snap.reused ? '<span class="lorecodex-pill" title="用户消息未变，沿用上次检索结果">复用</span>' : ''}`
        : `<span class="lorecodex-pill ok">命中 ${snap.scenes.length} 幕${snap.outlines?.length ? ` · ${snap.outlines.length}大纲` : ''}</span>${snap.reused ? '<span class="lorecodex-pill" title="用户消息未变，沿用上次检索结果">复用</span>' : ''}`;
    const memPill = lmMatched.length
        ? `<span class="lorecodex-pill accent" title="司书笺语直达索引命中">笺语×${lmMatched.length}</span>`
        : (lmSaved?.action === 'created' ? `<span class="lorecodex-pill accent" title="司书笺语记入新条目">新录笺语</span>` : '');
    const orderPill = snap.max_order ? `<span class="lorecodex-pill accent">序≤${escHtml(snap.max_order)}</span>` : '';
    const memDetails = [];
    if (lmMatched.length) memDetails.push(`笺语命中：${lmMatched.slice(0, 3).map((m) => `《${escHtml(m.topic)}》`).join('、')}`);
    if (lmSaved?.topic) {
        const actLabel = lmSaved.action === 'created' ? '新录' : lmSaved.action === 'merged' ? '合并' : '复用';
        memDetails.push(`手账${actLabel}：《${escHtml(lmSaved.topic)}》`);
    }
    const memBlock = memDetails.length
        ? `<div class="lorecodex-muted" style="font-size:0.86em;line-height:1.45;">${memDetails.join(' · ')}</div>`
        : '';
    const scenesHtml = (snap.scenes || []).map(s => `
        <div class="lorecodex-scene-item">
            <span><code>${escHtml(s.node_id)}</code> ${escHtml(s.arc_title)} · ${escHtml(s.title)}</span>
            <span class="lorecodex-muted">${Number(s.chars) || 0}字</span>
        </div>
    `).join('');

    box.html(`
        <details class="lorecodex-last-details">
            <summary class="lorecodex-last-summary">
                <span class="lorecodex-row" style="gap:5px;flex-wrap:nowrap;min-width:0;">
                    <span class="lorecodex-muted" style="flex-shrink:0;">上次检索</span>
                    ${statusPill}
                    ${memPill}
                    ${orderPill}
                </span>
                <span class="lorecodex-muted" style="flex-shrink:0;">${Number(snap.took_ms) || 0}ms · ${Number(snap.turns) || 0}轮</span>
            </summary>
            <div class="lorecodex-last-body">
                ${memBlock}
                ${snap.skip
                    ? `<div class="lorecodex-muted">原因：${escHtml(snap.reason || '无命中')}</div>`
                    : `${snap.guide ? `<div class="lorecodex-muted" style="line-height:1.45;white-space:pre-line;">${escHtml(snap.guide)}</div>` : ''}${scenesHtml ? `<div class="lorecodex-preview-scenes">${scenesHtml}</div>` : ''}`
                }
                <button type="button" id="lorecodex_preview_open_wb" class="lorecodex-ghost-btn sm" style="width:100%;">在大面板查看完整轨迹</button>
            </div>
        </details>
    `);
    $('#lorecodex_preview_open_wb').on('click', () =>
        openWorkbenchModal(cfg, { runId: snap.run_id || '', corpusId: snap.corpus_id || cfg.corpus })
    );
}

async function executeTreeSearchRequest(cfg, payload, { onProgress = null, signal = null } = {}) {
    const cid = payload.corpus || cfg.corpus || serverDefaultCorpus || '';
    if (isUsingLocalEngine(cfg) || (cid && localPacksMap.has(cid) && !corporaCache.some(c => c.id === cid))) {
        const localAgent = await getLocalAgent(cid);
        if (signal?.aborted) return;
        if (!localAgent) {
            throw new Error(`内置免服务端引擎中尚未导入书库 "${cid || '空'}"，请在下方「免服务端内置书库管理」导入小说或世界书`);
        }
        const out = await localAgent.search(payload, buildApiConfig(cfg), { onProgress, signal });
        if (signal?.aborted) return;
        const run = await idbRecordRun(payload, out).catch(() => null);
        return run ? { ...out, run_id: run.id } : out;
    }
    const server = getServerBase(cfg);
    const resp = await fetch(`${server}/tree-search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: signal || undefined,
    });
    if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        throw new Error(errBody.error || `HTTP ${resp.status}`);
    }
    return await resp.json();
}

function escapeClosingXmlTag(text, xmlTag) {
    const safeTag = String(xmlTag || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!safeTag) return String(text || '');
    return String(text || '').replace(new RegExp(`</\\s*${safeTag}\\s*>`, 'gi'), `&lt;/${xmlTag}&gt;`);
}

async function runTreeRetrieval(cfg, ctx, recentChat, { query, onDemand, sessionRecall, clear, cacheKey = '', signal, chatIdAtStart = '' }) {
    const depth = normalizeDepth(cfg.depth);
    const corpusId = (cfg.corpus || serverDefaultCorpus || '').trim();
    const corpusMeta = corporaMap.get(corpusId) || null;
    const maxOrder = normalizeMaxOrder(cfg.maxOrder);

    let data;
    try {
        data = await executeTreeSearchRequest(cfg, {
            corpus: corpusId || undefined,
            query,
            onDemand,
            sessionRecall: sessionRecall?.length ? sessionRecall : undefined,
            recentChat,
            sceneAnchor: {
                charName: ctx?.name2 || '',
                userName: ctx?.name1 || '旅人',
                pov: cfg.pov || '',
            },
            maxScenes: normalizeMaxScenes(cfg.maxScenes),
            maxTurns: normalizeMaxTurns(cfg.maxTurns),
            maxOrder: maxOrder === null ? undefined : maxOrder,
            pov: cfg.pov || '',
            apiConfig: buildApiConfig(cfg),
        }, { onProgress: (d) => { if (!signal.aborted) updateRetrievalProgress(d); }, signal });
    } catch (err) {
        if (signal.aborted) return;
        const errMsg = err?.message || String(err);
        console.warn('[LoreCodex] tree-search failed:', errMsg);
        clear();
        lastInjectionSnapshot = {
            corpus_id: corpusId,
            corpus_name: corpusMeta?.name || corpusId,
            skip: true,
            reason: `检索请求异常: ${errMsg}`,
            took_ms: 0,
            turns: 0,
            max_order: maxOrder || null,
            run_id: '',
            scenes: [],
            outlines: [],
        };
        renderLastPreview(cfg);
        if (typeof toastr !== 'undefined') toastr.warning(`LoreCodex 检索失败: ${escHtml(errMsg)}`);
        return;
    }
    // Guard against CHAT_CHANGED race: drop stale results if user switched chats while retrieval was in flight.
    const currentChatId = getContext()?.chatId ?? '';
    if (signal.aborted || (chatIdAtStart && currentChatId !== chatIdAtStart)) return;
    const scenes = Array.isArray(data.scenes) ? data.scenes : [];
    const chunks = Array.isArray(data.chunks) ? data.chunks : [];
    const outlines = Array.isArray(data.outlines) ? data.outlines : [];

    if (data.skip || (!scenes.length && !chunks.length && !outlines.length && !data.guide)) {
        lastInjectionSnapshot = {
            corpus_id: data.corpus_id || corpusId,
            corpus_name: data.corpus_name || corpusMeta?.name || corpusId,
            skip: true,
            reason: data.reason || 'no hit',
            took_ms: data.took_ms,
            turns: data.turns,
            max_order: data.max_order,
            run_id: data.run_id || '',
            scenes: [],
            outlines: [],
        };
        renderLastPreview(cfg);
        lastRetrievalCache = cacheKey ? { key: cacheKey, promptText: '', skip: true, snapshot: lastInjectionSnapshot } : null;
        console.debug(`[LoreCodex] skipped (${data.took_ms}ms): ${data.reason || 'no hit'}`);
        clear();
        return;
    }

    const profLines = (data.profiles || []).slice(0, 3);
    const profBlock = profLines.length
        ? `\n\n【角色档案参考】\n` + profLines.map(p => `《${p.tag}》\n${String(p.text || '').slice(0, 700)}`).join('\n\n')
        : '';
    const relLines = (data.relations || []).slice(0, 8);
    const relBlock = relLines.length ? `\n\n【实体关系图谱】\n${relLines.join('\n')}` : '';

    const guideBlock = data.guide
        ? `\n\n【记忆导读${data.timeline_note ? ' | ' + data.timeline_note : ''}】\n${data.guide}`
        : '';

    const outlineBlock = outlines.length
        ? `\n\n【跨篇章宏观脉络大纲】\n` + outlines.map(o =>
            `《${o.title} [${o.arc_id}]》（${o.category} · ${o.scene_count}幕）\n概要：${o.description || ''}\n${o.outline_text}`
        ).join('\n\n')
        : '';

    const sceneBlock = scenes.length
        ? '\n\n' + scenes.map((s, i) => {
            const povNote = (cfg.pov && s.present === false) ? ` | 注：${cfg.pov}当时不在场，仅作背景或转述记忆` : '';
            const cat = s.category ? ` (${s.category})` : '';
            const st = s.title ? ` | ${s.title}` : '';
            const ord = s.order !== null && s.order !== undefined ? ` | 序${s.order}` : '';
            return `【原著场景 ${i + 1} | ${s.arc_title || ''}${cat}${st}${ord} [node:${s.node_id}]${povNote}】\n${s.text}`;
        }).join('\n\n')
        : '';

    const chunkBlock = chunks.length
        ? '\n\n' + chunks.map((c, i) =>
            `【设定/补全词条 ${i + 1} | ${c.era || ''}${c.tag || c.group}${c.chapter ? ' | 所属：' + c.chapter : ''}】\n${c.text}`
        ).join('\n\n')
        : '';

    const activeMeta = corporaMap.get(data.corpus_id || corpusId) || corpusMeta;
    const framing = getEffectiveFraming(activeMeta, cfg);
    const spoilerNote = data.max_order ? `\n【防剧透进度锁定】当前仅解锁至进度序 <= ${data.max_order} 的已知章节，请严守角色当下认知边界。` : '';

    const rawBody = `${framing.header}\n${framing.priorityRule}${spoilerNote}${guideBlock}${outlineBlock}${profBlock}${sceneBlock}${chunkBlock}${relBlock}`;
    const safeBody = escapeClosingXmlTag(rawBody, framing.xmlTag);
    const promptText = `<${framing.xmlTag}>\n${safeBody}\n</${framing.xmlTag}>`;

    lastInjectionSnapshot = {
        corpus_id: data.corpus_id || corpusId,
        corpus_name: data.corpus_name || activeMeta?.name || corpusId,
        skip: false,
        took_ms: data.took_ms,
        turns: data.turns,
        max_order: data.max_order,
        guide: data.guide || '',
        scenes,
        outlines,
        librarian_memory: data.librarian_memory || null,
        run_id: data.run_id || '',
        prompt_chars: promptText.length,
    };
    renderLastPreview(cfg);
    lastRetrievalCache = cacheKey ? { key: cacheKey, promptText, snapshot: lastInjectionSnapshot } : null;

    console.log(`[LoreCodex] Injected [${data.corpus_id}] ${scenes.length} scenes, ${outlines.length} outlines (${data.took_ms}ms, turns=${data.turns})`, data.trace);
    setExtensionPrompt(PROMPT_TAG, promptText, extension_prompt_types.IN_CHAT, depth, false, extension_prompt_roles.SYSTEM);
}

/** 用户原话里明确要求引用原文时，按精确查原文处理。 */
const USER_QUOTE_RE = /原话|台词|原文|说过什么|那句|那句话|怎么说的|引文|还记得.*说|ta当时说|具体说了/;

function normalizeDepth(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1;
}

function clearInjection(cfg) {
    setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, normalizeDepth(cfg?.depth), false, extension_prompt_roles.SYSTEM);
}

/**
 * 只用字面内容构造检索输入：最后一条用户消息（清理后）。
 * @returns {{ query: string, onDemand: string, sessionRecall: string[] }}
 */
function buildRetrievalInput(chat, stripTags = '') {
    const lastUserMsg = (chat || []).filter(m => m && m.is_user && !m.is_system && m.mes).slice(-1)[0];
    const rawQ = lastUserMsg ? cleanMessage(lastUserMsg.mes, stripTags) : '';
    const query = rawQ.length <= 3500 ? rawQ : (rawQ.slice(0, 1200) + '\n…\n' + rawQ.slice(-2300));
    const onDemand = query && USER_QUOTE_RE.test(query) ? query : '';
    const sessionRecall = lastUserMsg ? extractSessionRecall(lastUserMsg.mes) : [];
    return { query, onDemand, sessionRecall };
}

let activeRetrievalAbort = null;
async function runLoreRetrieval(chat, signal) {
    const cfg = getSettings();
    if (!cfg.enabled) { clearInjection(cfg); return; }
    const clear = () => clearInjection(cfg);
    try {
        const ctx = getContext();
        const chatIdAtStart = ctx?.chatId ?? '';
        // 读原始聊天记录：interceptor 传入的 chat 已套用仅作用于提示词的正则并拼入附件，内容和用户原话不一定一致。
        const msgs = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat : (Array.isArray(chat) ? chat : []);
        const { query, onDemand, sessionRecall } = buildRetrievalInput(msgs, cfg.stripTags);
        if (!query) { clear(); return; }
        const recentChat = collectRecentChat(msgs, cfg.recentTurns, cfg.stripTags);
        const cacheKey = retrievalCacheKey(cfg, ctx, msgs, recentChat);
        if (cfg.reuseOnReroll !== false && cacheKey && lastRetrievalCache?.key === cacheKey) {
            lastInjectionSnapshot = { ...lastRetrievalCache.snapshot, reused: true };
            renderLastPreview(cfg);
            if (lastRetrievalCache.skip || !lastRetrievalCache.promptText) {
                clear();
            } else {
                setExtensionPrompt(PROMPT_TAG, lastRetrievalCache.promptText, extension_prompt_types.IN_CHAT, normalizeDepth(cfg.depth), false, extension_prompt_roles.SYSTEM);
            }
            console.log('[LoreCodex] Reused the previous retrieval (same user message)');
            return;
        }
        lastRetrievalCache = null;
        startRetrievalProgress(cfg);
        await runTreeRetrieval(cfg, ctx, recentChat, { query, onDemand, sessionRecall, clear, cacheKey, signal, chatIdAtStart });
    } catch (err) {
        if (signal.aborted) return;
        console.warn('[LoreCodex] retrieval failed:', err);
        lastRetrievalCache = null;
        clear();
        const cid = (cfg.corpus || serverDefaultCorpus || '').trim();
        lastInjectionSnapshot = {
            corpus_id: cid,
            corpus_name: corporaMap.get(cid)?.name || cid,
            skip: true,
            reason: `连接服务端失败: ${err?.message || err}`,
            took_ms: 0,
            turns: 0,
            max_order: normalizeMaxOrder(cfg.maxOrder) || null,
            run_id: '',
            scenes: [],
            outlines: [],
        };
        renderLastPreview(cfg);
    } finally {
        if (!signal.aborted) stopRetrievalProgress();
    }
}

const LORESENSE_DEFAULT_DEPTH = 3;
const LORESENSE_DEFAULT_MAX_CHARS = 16000;
const LORESENSE_DEFAULT_MAX_ENTRIES = 0;
const LORESENSE_DEFAULT_VIBE_FLOOR = 0.25;

function normalizeNonNegInt(val, fallback) {
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.floor(n);
}
const LORESENSE_SOURCE_LABELS = {
    keyword: '关键词',
    semantic: '语义',
    sticky: '粘性',
    two_hop: '关联',
    bm25: 'BM25',
    constant: '常驻',
};
let loreSenseHadInjection = false;
let lastLoreSenseSnapshot = null;

function formatLoreSenseScores(scores, fallbackScore) {
    if (scores && typeof scores === 'object') {
        const parts = [];
        if (scores.vibe !== null && scores.vibe !== undefined) {
            parts.push(`综合 ${Number(scores.trigger ?? fallbackScore ?? 0).toFixed(2)}`);
            parts.push(`相关 ${Number(scores.rel ?? 0).toFixed(2)}`);
            parts.push(`氛围 ${Number(scores.vibe).toFixed(2)}`);
            if (scores.need !== null && scores.need !== undefined) {
                parts.push(`需求 ${Number(scores.need).toFixed(2)}`);
            }
            return parts.join(' · ');
        }
        const s = scores.trigger ?? fallbackScore;
        if (Number.isFinite(Number(s))) return `得分 ${Number(s).toFixed(2)}`;
    }
    return Number.isFinite(Number(fallbackScore)) ? `得分 ${Number(fallbackScore).toFixed(2)}` : '';
}

function summarizeLoreSenseItem(item, { multiBook = false } = {}) {
    const entry = item?.entry || {};
    const bookName = String(entry.bookName || item?.bookName || '').trim();
    return {
        id: String(item?.id ?? entry.id ?? ''),
        title: String(item?.title || entry.title || entry.comment || item?.id || '未命名条目').trim(),
        bookName: multiBook ? bookName : '',
        chars: Number(entry.chars ?? (typeof entry.content === 'string' ? entry.content.length : 0)) || 0,
        score: Number(item?.score ?? 0),
        scores: item?.scores || null,
        sources: Array.isArray(item?.sources) ? [...item.sources] : [],
        matchedKeys: Array.isArray(item?.matchedKeys) ? [...item.matchedKeys] : [],
        provenance: String(item?.provenance || ''),
        reason: String(item?.reason || ''),
    };
}

function renderLoreSenseItemRow(item, { dropped = false } = {}) {
    const srcTags = (item.sources || [])
        .map((s) => `<span class="lorecodex-ls-tag">${escHtml(LORESENSE_SOURCE_LABELS[s] || s)}</span>`)
        .join('');
    const scoreText = formatLoreSenseScores(item.scores, item.score);
    const reasonText = item.reason || (item.matchedKeys?.length ? `关键词命中(${item.matchedKeys.slice(0, 3).join('/')})` : '');
    const bookBadge = item.bookName ? `<span class="lorecodex-ls-book">[${escHtml(item.bookName)}]</span>` : '';
    const detailParts = [reasonText, scoreText].filter(Boolean).join(' · ');
    return `
        <div class="lorecodex-ls-item${dropped ? ' dropped' : ''}">
            <div class="lorecodex-ls-head">
                <span class="lorecodex-ls-title">${bookBadge}${escHtml(item.title)}</span>
                <span class="lorecodex-muted" style="flex-shrink:0;">${item.chars}字</span>
            </div>
            ${(srcTags || detailParts) ? `
                <div class="lorecodex-ls-meta">
                    ${srcTags}
                    ${detailParts ? `<span class="lorecodex-ls-reason">${escHtml(detailParts)}</span>` : ''}
                </div>
            ` : ''}
        </div>
    `;
}

function renderLoreSensePreview() {
    const box = $('#lorecodex_loresense_status');
    if (!box || !box.length) return;
    if (!lastLoreSenseSnapshot) {
        box.html('<div class="lorecodex-prog-sub">优先纯 Decision 全量决策 · 自动跳过外部纪要 · @D3 注入</div>');
        return;
    }
    const snap = lastLoreSenseSnapshot;
    if (snap.messageOnly) {
        box.html(`<div class="lorecodex-prog-sub${snap.error ? ' err' : ''}">${escHtml(snap.messageOnly)}</div>`);
        return;
    }
    const selected = Array.isArray(snap.selected) ? snap.selected : [];
    const overflowed = Array.isArray(snap.overflowed) ? snap.overflowed : [];
    const dropped = Array.isArray(snap.dropped) ? snap.dropped : [];
    const injectedCount = Number(snap.injectedCount ?? selected.length);
    const statusPill = snap.skipped || selected.length === 0
        ? `<span class="lorecodex-pill skip">未触发</span>`
        : `<span class="lorecodex-pill ok">命中 ${selected.length} 条</span>${snap.reused ? '<span class="lorecodex-pill" title="同一对话轮次复用缓存">缓存</span>' : ''}`;
    const metaRight = `${Number(snap.tookMs) || 0}ms · ${escHtml(snap.modeUsed || 'auto')}`;

    const summaryBits = [];
    if (Number.isFinite(snap.activeGreenEntries)) summaryBits.push(`扫描 ${snap.activeGreenEntries} 条绿灯`);
    if (snap.skillMetaCount > 0) summaryBits.push(`Skill ${snap.skillMetaCount}/${snap.activeGreenEntries}`);
    if (injectedCount > 0) summaryBits.push(`注入 ${injectedCount} 条 / ${Number(snap.totalChars) || 0} 字`);
    if (snap.excludedCount > 0) summaryBits.push(`词法排除 ${snap.excludedCount} 条`);

    const fallbackHtml = snap.fallbackNote
        ? `<div class="lorecodex-ls-warn">${escHtml(snap.fallbackNote)}</div>`
        : '';
    const selectedHtml = selected.length
        ? `<div class="lorecodex-preview-scenes">${selected.map((it) => renderLoreSenseItemRow(it)).join('')}</div>`
        : `<div class="lorecodex-muted">${escHtml(snap.reason || '本轮无新触发条目')}</div>`;
    const overflowHtml = overflowed.length
        ? `<div class="lorecodex-ls-subhead">上限跳过 (${overflowed.length})</div><div class="lorecodex-preview-scenes">${overflowed.map((it) => renderLoreSenseItemRow({ ...it, reason: it.reason || '超出选取上限' }, { dropped: true })).join('')}</div>`
        : '';
    const droppedHtml = dropped.length
        ? `
            <details class="lorecodex-ls-dropped">
                <summary class="lorecodex-muted">查看未入选/拦截条目 (${dropped.length})</summary>
                <div class="lorecodex-preview-scenes" style="margin-top:5px;">
                    ${dropped.map((it) => renderLoreSenseItemRow(it, { dropped: true })).join('')}
                </div>
            </details>
        `
        : '';

    box.html(`
        <details class="lorecodex-last-details">
            <summary class="lorecodex-last-summary">
                <span class="lorecodex-row" style="gap:5px;flex-wrap:nowrap;min-width:0;">
                    <span class="lorecodex-muted" style="flex-shrink:0;">世界书</span>
                    ${statusPill}
                </span>
                <span class="lorecodex-muted" style="flex-shrink:0;">${metaRight}</span>
            </summary>
            <div class="lorecodex-last-body">
                ${summaryBits.length ? `<div class="lorecodex-muted">${escHtml(summaryBits.join(' · '))}</div>` : ''}
                ${fallbackHtml}
                ${selectedHtml}
                ${overflowHtml}
                ${droppedHtml}
            </div>
        </details>
    `);
}

function clearLoreSenseInjection() {
    if (!loreSenseHadInjection) return;
    loreSenseHadInjection = false;
    setExtensionPrompt(LORESENSE_PROMPT_TAG, '', extension_prompt_types.IN_CHAT, LORESENSE_DEFAULT_DEPTH, false, extension_prompt_roles.SYSTEM);
}

async function loadActiveStWorldbookBooks(ctx) {
    if (!worldInfoMod || typeof worldInfoMod.loadWorldInfo !== 'function' || typeof parseLoreSenseWorldbook !== 'function') {
        return [];
    }
    const names = new Set();
    if (Array.isArray(worldInfoMod.selected_world_info)) {
        worldInfoMod.selected_world_info.forEach((n) => n && names.add(String(n)));
    }
    const charWorld = ctx?.characters?.[ctx?.characterId]?.data?.extensions?.world;
    if (charWorld) names.add(String(charWorld));
    const books = [];
    for (const name of names) {
        try {
            const raw = await worldInfoMod.loadWorldInfo(name);
            if (!raw) continue;
            const parsed = parseLoreSenseWorldbook(raw, { bookId: `st:${name}`, bookName: name });
            const skillCacheKey = `loresense_skill_cache:${name}`;
            const cachedSkillMap = await idbGetMeta(skillCacheKey, {}).catch(() => ({}));
            const mergedEntries = typeof mergeCachedSkillMeta === 'function'
                ? mergeCachedSkillMeta(parsed.entries || [], cachedSkillMap)
                : (parsed.entries || []);
            books.push({
                name,
                skillCacheKey,
                cachedSkillMap: cachedSkillMap && typeof cachedSkillMap === 'object' ? cachedSkillMap : {},
                entries: mergedEntries.map((e) => ({ ...e, _bookSource: 'st' })),
            });
        } catch (err) {
            console.warn(`[LoreCodex/LoreSense] Failed loading ST World Info "${name}":`, err);
        }
    }
    return books;
}

async function loadActiveStWorldbookEntries(ctx) {
    const books = await loadActiveStWorldbookBooks(ctx);
    const entries = [];
    for (const book of books) {
        for (const e of book.entries) entries.push(e);
    }
    return entries;
}

function resolveRawMessagesForTurn(ctx, chat, type) {
    const rawCtx = Array.isArray(ctx?.chat) && ctx.chat.length
        ? ctx.chat.filter((m) => m && !m.is_system)
        : [];
    const rawChat = Array.isArray(chat) ? chat.filter((m) => m && !m.is_system) : [];
    const raw = rawCtx.length ? rawCtx : rawChat;
    if (!raw.length) return [];

    // Swipe/regenerate: ST's interceptor `chat` excludes the AI reply being replaced,
    // while `ctx.chat` still holds it at the tail. Trim only that trailing AI reply.
    const isSwipeTrim = (type === 'swipe' || type === 'regenerate')
        || (rawCtx.length > 1 && rawChat.length === rawCtx.length - 1);
    if (isSwipeTrim && raw.length > 1) {
        const tail = raw[raw.length - 1];
        if (tail && !tail.is_user && !tail.is_system) {
            return raw.slice(0, -1);
        }
    }
    return raw;
}

async function runLoreSenseWorldbook(chat, type, signal) {
    const cfg = getSettings();
    if (!cfg.loreSenseEnabled) {
        clearLoreSenseInjection();
        return;
    }
    if (typeof runSemanticWorldbookSearch !== 'function') return;

    const ctx = getContext();
    const chatId = String(ctx?.chatId || 'default');
    try {
        const entries = await loadActiveStWorldbookEntries(ctx);
        if (signal.aborted) return;
        if (!entries.length) {
            clearLoreSenseInjection();
            lastLoreSenseSnapshot = { messageOnly: '未检测到激活的 ST 世界书' };
            renderLoreSensePreview();
            return;
        }

        const stateKey = `loresense_state:${chatId}`;
        const runtimeState = await idbGetMeta(stateKey, {});
        if (signal.aborted) return;
        const msgs = resolveRawMessagesForTurn(ctx, chat, type);

        const result = await runSemanticWorldbookSearch({
            signal,
            entries,
            chatMessages: msgs,
            runtimeState,
            config: {
                mode: cfg.loreSenseMode || 'auto',
                vibeFloor: LORESENSE_DEFAULT_VIBE_FLOOR,
                bypassCache: cfg.reuseOnReroll === false,
                decisionBase: cfg.decisionBase || '',
                decisionKeys: cfg.decisionKeys || '',
                decisionModel: cfg.decisionModel || '',
                llmBase: cfg.chatBase || '',
                llmKey: cfg.chatKey || '',
                llmModel: cfg.chatModel || '',
                maxTokens: cfg.maxTokens,
                temperature: cfg.temperature,
                reasoningEffort: cfg.reasoningEffort,
                customHeaders: normalizeCustomHeaders(cfg.customHeaders),
                retrievalLimits: cfg.retrievalLimits && typeof cfg.retrievalLimits === 'object' ? cfg.retrievalLimits : {},
                stripTags: cfg.stripTags || '',
                reasoningDelims: getStReasoningDelimiters(),
            },
            context: {
                chatId,
                charName: ctx?.name2 || '',
                userName: ctx?.name1 || '',
                sceneNote: ctx?.chatMetadata?.note_prompt || '',
            },
        });

        // Guard against CHAT_CHANGED race: drop stale results if user switched chats while retrieval was in flight.
        if (signal.aborted || String(getContext()?.chatId || 'default') !== chatId) return;

        if (result.nextRuntimeState) {
            await idbSetMeta(stateKey, result.nextRuntimeState).catch(() => {});
            if (signal.aborted) return;
        }

        const bookNames = new Set(entries.map((e) => e.bookName).filter(Boolean));
        const multiBook = bookNames.size > 1;

        if (result.skipped) {
            clearLoreSenseInjection();
            lastLoreSenseSnapshot = {
                skipped: true,
                reason: result.reason || '本轮无新触发条目',
                modeUsed: result.modeUsed,
                tookMs: result.tookMs,
                reused: Boolean(result.reused),
                activeGreenEntries: result.trace?.activeGreenEntries ?? entries.length,
                skillMetaCount: result.trace?.skillMetaCount ?? 0,
                excludedCount: result.trace?.excludedCount ?? 0,
                fallbackNote: result.trace?.fallbackNote || '',
                injectedCount: 0,
                totalChars: 0,
                selected: [],
                overflowed: [],
                dropped: (result.dropped || []).map((it) => summarizeLoreSenseItem(it, { multiBook })),
            };
            renderLoreSensePreview();
            return;
        }

        const maxTotalChars = normalizeNonNegInt(cfg.loreSenseMaxChars, LORESENSE_DEFAULT_MAX_CHARS);
        const maxEntries = normalizeNonNegInt(cfg.loreSenseMaxEntries, LORESENSE_DEFAULT_MAX_ENTRIES);
        const packed = packWorldbookEntries({
            pinned: result.pinned,
            selected: result.selected,
            maxTotalChars,
            maxEntries,
            includeConstantInInjection: 'local',
        });
        const formatted = formatLoreSensePayload(packed.injectedEntries, {
            xmlTag: LORESENSE_PROMPT_TAG,
            defaultDepth: LORESENSE_DEFAULT_DEPTH,
        });
        if (formatted.text) {
            loreSenseHadInjection = true;
            setExtensionPrompt(LORESENSE_PROMPT_TAG, formatted.text, extension_prompt_types.IN_CHAT, formatted.depth, false, extension_prompt_roles.SYSTEM);
        } else {
            clearLoreSenseInjection();
        }
        lastLoreSenseSnapshot = {
            skipped: false,
            reason: result.reason || '',
            modeUsed: result.modeUsed,
            tookMs: result.tookMs,
            reused: Boolean(result.reused),
            activeGreenEntries: result.trace?.activeGreenEntries ?? entries.length,
            skillMetaCount: result.trace?.skillMetaCount ?? 0,
            excludedCount: result.trace?.excludedCount ?? 0,
            fallbackNote: result.trace?.fallbackNote || '',
            injectedCount: packed.injectedEntries.length,
            totalChars: packed.totalChars,
            selected: (result.selected || []).map((it) => summarizeLoreSenseItem(it, { multiBook })),
            overflowed: (packed.overflowedEntries || []).map((it) => summarizeLoreSenseItem(it, { multiBook })),
            dropped: (result.dropped || []).map((it) => summarizeLoreSenseItem(it, { multiBook })),
        };
        renderLoreSensePreview();
        console.log(
            `[LoreCodex/LoreSense] Selected ${lastLoreSenseSnapshot.selected.length}/${lastLoreSenseSnapshot.activeGreenEntries} entries (${result.tookMs}ms, mode=${result.modeUsed}${result.reused ? ', cached' : ''})`,
            lastLoreSenseSnapshot,
        );
    } catch (err) {
        if (signal.aborted) return;
        console.warn('[LoreCodex/LoreSense]', err);
        clearLoreSenseInjection();
        lastLoreSenseSnapshot = { messageOnly: `检索异常已清空: ${err?.message || '未知错误'}`, error: true };
        renderLoreSensePreview();
    }
}

// ST generate_interceptor（见 manifest.json）：在用户消息写入之后、提示词组装之前执行，dry run 不会调用。
globalThis.loreCodexGenerateInterceptor = async function (chat, _contextSize, _abort, type) {
    if (type === 'quiet') return;
    // Both pipelines own the same generation. Late completions must not clear a newer prompt.
    activeRetrievalAbort?.abort();
    const ctrl = new AbortController();
    activeRetrievalAbort = ctrl;
    ctrl.signal.addEventListener('abort', stopRetrievalProgress, { once: true });
    try {
        await Promise.allSettled([
            runLoreRetrieval(chat, ctrl.signal).catch((e) => console.warn('[LoreCodex]', e)),
            runLoreSenseWorldbook(chat, type, ctrl.signal),
        ]);
    } finally {
        if (activeRetrievalAbort === ctrl) activeRetrievalAbort = null;
    }
};
// 仅供离线测试（scripts/verify_st_extension.mjs）在不挂载设置面板时加载书库。
globalThis.__loreCodexTestHooks = {
    refreshCorpora: () => fetchCorporaAndHealth(getSettings()),
    getLastLoreSenseSnapshot: () => lastLoreSenseSnapshot,
};

function getActiveCharKey() {
    const ctx = getContext();
    return String(ctx?.name2 || '').trim();
}

jQuery(async () => {
    const cfg = getSettings();
    const initialOk = await fetchCorporaAndHealth(cfg);

    let localUpgAbortCtrl = null;
    let llmBuildRunning = false;

    const getStSettingsPayload = () => {
        const charKey = getActiveCharKey();
        return {
            enabled: Boolean(cfg.enabled),
            localMode: Boolean(cfg.localMode),
            storageMode: normalizeStorageMode(cfg.storageMode),
            retrievalMode: cfg.retrievalMode === 'low-cost' ? 'low-cost' : 'agent',
            rerankBase: cfg.rerankBase || '',
            rerankKey: cfg.rerankKey ? '***' : '',
            rerankModel: cfg.rerankModel || '',
            decisionKeys: cfg.decisionKeys ? '***' : '',
            decisionBase: cfg.decisionBase || '',
            decisionModel: cfg.decisionModel || 'gemini-decision-1',
            fastEngine: cfg.fastEngine || 'auto',
            customRetrievalPrompt: cfg.customRetrievalPrompt || '',
            retrievalLimits: cfg.retrievalLimits && typeof cfg.retrievalLimits === 'object' ? cfg.retrievalLimits : {},
            ragServer: cfg.ragServer || 'http://127.0.0.1:5240',
            corpus: cfg.corpus || '',
            maxOrder: normalizeMaxOrder(cfg.maxOrder),
            maxScenes: normalizeMaxScenes(cfg.maxScenes),
            maxTurns: normalizeMaxTurns(cfg.maxTurns),
            recentTurns: Math.max(1, Number(cfg.recentTurns) || 5),
            depth: normalizeDepth(cfg.depth),
            pov: cfg.pov || '',
            reuseOnReroll: cfg.reuseOnReroll !== false,
            customXmlTag: cfg.customXmlTag || '',
            customHeader: cfg.customHeader || '',
            customPriorityRule: cfg.customPriorityRule || '',
            stripTags: cfg.stripTags || '',
            charKey,
            charBinding: charKey ? (cfg.charBindings?.[charKey] || null) : null,
        };
    };

    const syncUiFromCfg = () => {
        $('#lorecodex_enabled').prop('checked', Boolean(cfg.enabled));
        $('#lorecodex_loresense_enabled').prop('checked', Boolean(cfg.loreSenseEnabled));
        const validLsModes = new Set(['auto', 'decision', 'local']);
        $('#lorecodex_loresense_mode').val(validLsModes.has(cfg.loreSenseMode) ? cfg.loreSenseMode : 'auto');
        $('#lorecodex_loresense_max_chars').val(normalizeNonNegInt(cfg.loreSenseMaxChars, LORESENSE_DEFAULT_MAX_CHARS));
        $('#lorecodex_loresense_max_entries').val(normalizeNonNegInt(cfg.loreSenseMaxEntries, LORESENSE_DEFAULT_MAX_ENTRIES));
        $('#lorecodex_corpus').val(cfg.corpus || '');
        const needsApi = !String(cfg.chatBase || '').trim() || !String(cfg.chatModel || '').trim();
        $('#lorecodex_api_banner').toggle(needsApi);
        const badges = [];
        if (cfg.retrievalMode === 'low-cost') badges.push('低成本单轮');
        if (Number(cfg.maxOrder) > 0) badges.push(`防剧透≤${cfg.maxOrder}`);
        if (String(cfg.pov || '').trim()) badges.push(`视角:${String(cfg.pov).trim()}`);
        const badgeWrap = $('#lorecodex_active_badges');
        if (badges.length) {
            badgeWrap.html(
                badges
                    .map((b) => `<button type="button" class="lorecodex-pill accent lorecodex-pill-btn" title="点击调整防剧透进度或视角">${escHtml(b)}</button>`)
                    .join('')
            ).show();
            badgeWrap.find('.lorecodex-pill-btn').on('click', () => {
                openWorkbenchModal(cfg, { corpusId: cfg.corpus, action: 'st-settings' });
            });
        } else {
            badgeWrap.empty().hide();
        }
    };

    const renderConnStatus = (ok) => {
        const dot = $('#lorecodex_conn_dot');
        const txt = $('#lorecodex_conn_text');
        if (!dot.length) return;
        dot.removeClass('ok err wait');
        const count = corporaMap.size;
        if (!cfg.localMode && ok && lastHealthInfo?.ok) {
            dot.addClass('ok');
            txt.text(`外部服务就绪 · ${count} 本书`);
        } else if (cfg.localMode || localPacksCache.length > 0) {
            if (cfg.localMode && lastLocalStorageError) {
                dot.addClass('err');
                const storageLabel = normalizeStorageMode(cfg.storageMode) === 'st-files' ? '酒馆后端存储异常' : '本地存储异常';
                txt.text(`${storageLabel}：${lastLocalStorageError.slice(0, 36)}`);
            } else {
                dot.addClass('ok');
                const storageLabel = normalizeStorageMode(cfg.storageMode) === 'st-files' ? '酒馆后端就绪' : '就绪';
                txt.text(`${storageLabel} · ${count} 本书`);
            }
        } else {
            dot.addClass('err');
            txt.text('外部服务未连接');
        }
    };

    const renderStaticLlmWidget = () => {
        if (llmBuildRunning) return;
        const box = $('#lorecodex_llm_box');
        if (!box.length) return;
        const meta = corporaMap.get(cfg.corpus);
        const titleEl = $('#lorecodex_llm_title');
        const btn = $('#lorecodex_llm_btn');
        const fill = $('#lorecodex_llm_fill');
        const sub = $('#lorecodex_llm_sub');

        if (!meta) {
            titleEl.text('LLM 目录 · 未选择书库');
            fill.removeClass('running done paused err').css('width', '0%');
            btn.text('导入书库').prop('disabled', false).data('mode', 'import');
            sub.text('').hide();
            return;
        }
        const st = meta.stats || {};
        const totalScenes = Number(st.scenes || 0);
        const doneScenes = Math.min(totalScenes, Number(st.llm_scenes || 0));
        const pct = totalScenes > 0 ? Math.min(100, (doneScenes / totalScenes) * 100) : 0;

        fill.removeClass('running done paused err');
        if (totalScenes === 0) {
            titleEl.text('LLM 目录 · 空书库');
            fill.css('width', '0%');
            btn.text('去管理').prop('disabled', false).data('mode', 'open');
            sub.text('').hide();
        } else if (doneScenes >= totalScenes) {
            titleEl.text(`LLM 目录 · ✓ 已就绪 (${doneScenes}/${totalScenes} 幕)`);
            fill.addClass('done').css('width', '100%');
            btn.text('已就绪').prop('disabled', false).data('mode', 'upgrade');
            sub.text('').hide();
        } else {
            titleEl.text(`LLM 目录 · ${doneScenes}/${totalScenes} 幕 (${pct.toFixed(0)}%)`);
            fill.css('width', `${pct.toFixed(1)}%`);
            btn.text(doneScenes > 0 ? '继续构建' : '建立目录').prop('disabled', false).data('mode', 'build');
            sub.text('').hide();
        }
    };

    const renderRunningLlmWidget = (prog, stateMode = 'running', customSub = '') => {
        const titleEl = $('#lorecodex_llm_title');
        const btn = $('#lorecodex_llm_btn');
        const fill = $('#lorecodex_llm_fill');
        const sub = $('#lorecodex_llm_sub');

        const pct = stateMode === 'done'
            ? 100
            : Math.min(100, Math.max(0, Number(prog?.percent) || 0));
        fill.removeClass('running done paused err').addClass(stateMode);
        fill.css('width', `${pct.toFixed(1)}%`);

        const now = Date.now();
        const startedAtMs = prog?.startedAtMs || now;
        const elapsedMs = stateMode === 'running'
            ? Math.max(0, now - startedAtMs)
            : Math.max(0, Number(prog?.elapsedMs ?? (now - startedAtMs)));

        let etaStr = '';
        if (stateMode === 'done') etaStr = '已完成';
        else if (stateMode === 'paused') etaStr = '已暂停';
        else if (stateMode === 'err') etaStr = '已中断';
        else if (prog?.etaMs !== null && prog?.etaMs !== undefined) {
            const sinceUpdate = prog?.updatedAtMs ? Math.max(0, now - prog.updatedAtMs) : 0;
            etaStr = `剩 ${formatDurationZh(Math.max(0, Number(prog.etaMs) - sinceUpdate))}`;
        } else if (prog?.estMaxMs > 0) {
            etaStr = `约 ${formatDurationZh(prog.estMinMs)}~${formatDurationZh(prog.estMaxMs)}`;
        } else {
            etaStr = '测速中...';
        }

        const totalArcs = Number(prog?.totalArcs) || 0;
        const doneArcs = Number(prog?.doneArcs) || 0;
        const arcSpan = totalArcs > 0 ? ` (${doneArcs}/${totalArcs}章)` : '';

        if (stateMode === 'running') {
            titleEl.text(
                prog?.phase === 'series_meta'
                    ? `提炼全卷总览 · ${pct.toFixed(1)}%`
                    : `构建 LLM 目录 · ${pct.toFixed(1)}%${arcSpan}`
            );
            btn.text('暂停').prop('disabled', false).data('mode', 'stop');
        } else if (stateMode === 'done') {
            titleEl.text(`LLM 目录 · ✓ 构建完成 (100%)`);
            btn.text('已就绪').prop('disabled', false).data('mode', 'upgrade');
        } else if (stateMode === 'paused') {
            titleEl.text(`LLM 目录 · 已暂停 ${pct.toFixed(1)}%${arcSpan}`);
            btn.text('继续构建').prop('disabled', false).data('mode', 'build');
        } else {
            titleEl.text(`LLM 目录 · 已中断 ${pct.toFixed(1)}%${arcSpan}`);
            btn.text('重试构建').prop('disabled', false).data('mode', 'build');
        }

        const curText = customSub
            || (prog?.phase === 'series_meta'
                ? `提炼「${prog.series || '默认分卷'}」总览 · ${etaStr}`
                : `${prog?.arcTitle ? prog.arcTitle + ' · ' : ''}已用 ${formatDurationZh(elapsedMs)} · ${etaStr}`);
        sub.text(curText).show();
    };

    const updateBindingButton = () => {
        const charKey = getActiveCharKey();
        const btn = $('#lorecodex_bind_toggle');
        if (!btn.length) return;
        const b = charKey ? cfg.charBindings?.[charKey] : null;
        if (!charKey) {
            btn.removeClass('active').prop('disabled', true).text('绑角色').attr('title', '进入角色对话后可一键绑定专属书库');
        } else if (b && b.corpus === cfg.corpus) {
            btn.addClass('active').prop('disabled', false).text('已绑角色').attr('title', `角色「${charKey}」已绑定此书库，点击解绑`);
        } else if (b) {
            btn.removeClass('active').prop('disabled', false).text('改绑角色').attr('title', `角色「${charKey}」当前绑定为 ${b.corpus}，点击改为当前书库`);
        } else {
            btn.removeClass('active').prop('disabled', false).text('绑角色').attr('title', `将当前书库绑定给角色「${charKey}」`);
        }
    };

    const renderCorpusDropdown = () => {
        const sel = $('#lorecodex_corpus').empty();
        const entries = [...corporaMap.values()];
        if (!entries.length) {
            sel.append(`<option value="${escHtml(cfg.corpus || '')}">${escHtml(cfg.corpus || '（暂无书库，点下方打开大面板导入）')}</option>`);
        } else {
            for (const c of entries) {
                sel.append(`<option value="${escHtml(c.id)}">${escHtml(c.name)} (${Number(c.stats?.arcs) || 0}卷)</option>`);
            }
            if (cfg.corpus && corporaMap.has(cfg.corpus)) sel.val(cfg.corpus);
        }
        renderStaticLlmWidget();
        updateBindingButton();
    };

    let unboundBaseline = null;
    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (activeRetrievalAbort) {
            try { activeRetrievalAbort.abort(); } catch (_) {}
        }
        clearInjection(cfg);
        clearLoreSenseInjection();
        clearLoreSenseSwipeCache?.();
        lastInjectionSnapshot = null;
        lastLoreSenseSnapshot = null;
        lastRetrievalCache = null;
        renderLastPreview(cfg);
        renderLoreSensePreview();
        const charKey = getActiveCharKey();
        const b = charKey ? cfg.charBindings?.[charKey] : null;
        if (b) {
            if (!unboundBaseline) {
                unboundBaseline = { corpus: cfg.corpus, maxOrder: normalizeMaxOrder(cfg.maxOrder), pov: cfg.pov || '' };
            }
            if (b.corpus !== undefined) cfg.corpus = b.corpus;
            if (b.maxOrder !== undefined) cfg.maxOrder = normalizeMaxOrder(b.maxOrder);
            if (b.pov !== undefined) cfg.pov = b.pov;
            saveSettingsDebounced();
            syncUiFromCfg();
            renderStaticLlmWidget();
        } else if (unboundBaseline) {
            // Restore pre-binding defaults so a bound character's corpus/gate does not leak into unbound characters.
            cfg.corpus = unboundBaseline.corpus;
            cfg.maxOrder = unboundBaseline.maxOrder;
            cfg.pov = unboundBaseline.pov;
            unboundBaseline = null;
            saveSettingsDebounced();
            syncUiFromCfg();
            renderStaticLlmWidget();
        }
        updateBindingButton();
    });

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorecodex',
        returns: 'LoreCodex 检索开关状态',
        callback: (_args, value) => {
            const v = String(value || '').trim().toLowerCase();
            if (v === 'on' || v === '1' || v === 'true') cfg.enabled = true;
            else if (v === 'off' || v === '0' || v === 'false') cfg.enabled = false;
            else cfg.enabled = !cfg.enabled;
            saveSettingsDebounced();
            $('#lorecodex_enabled').prop('checked', cfg.enabled);
            toastr.info(`LoreCodex 树检索：${cfg.enabled ? '已开启' : '已关闭'}`);
            return cfg.enabled ? 'on' : 'off';
        },
        helpString: 'LoreCodex 检索开关：/lorecodex on|off（不带参数切换）',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorecorpus',
        returns: '当前挂载语料 ID',
        callback: async (_args, value) => {
            const id = String(value || '').trim();
            if (!id) return cfg.corpus || serverDefaultCorpus || '';
            cfg.corpus = id;
            saveSettingsDebounced();
            $('#lorecodex_corpus').val(id);
            renderStaticLlmWidget();
            updateBindingButton();
            toastr.info(`LoreCodex 已切换书库：${escHtml(corporaMap.get(id)?.name || id)}`);
            return id;
        },
        helpString: '切换当前挂载书库：/lorecorpus <corpus_id>',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'loreorder',
        returns: '防剧透章节序上限',
        callback: (_args, value) => {
            const raw = String(value || '').trim().toLowerCase();
            if (!raw) {
                const cur = normalizeMaxOrder(cfg.maxOrder);
                const msg = cur > 0 ? `序 <= ${cur}` : (cur === 0 ? '已关闭（全库开放）' : '跟随书库默认');
                toastr.info(`LoreCodex 当前防剧透上限：${msg}`);
                return cur === null ? '' : String(cur);
            }
            cfg.maxOrder = raw === 'default' || raw === 'auto'
                ? null
                : (raw === 'off' || raw === 'none' || raw === '0' ? 0 : normalizeMaxOrder(raw));
            saveSettingsDebounced();
            syncUiFromCfg();
            const label = cfg.maxOrder > 0 ? '序 <= ' + cfg.maxOrder : (cfg.maxOrder === 0 ? '已关闭（全库开放）' : '跟随书库默认');
            toastr.info(`LoreCodex 防剧透上限：${label}`);
            return cfg.maxOrder === null ? '' : String(cfg.maxOrder);
        },
        helpString: '设置防剧透章节序上限：/loreorder 3（仅检索序<=3）；/loreorder off（关闭限制）',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorepov',
        returns: '检索视角角色名',
        callback: (_args, value) => {
            cfg.pov = String(value || '').trim();
            saveSettingsDebounced();
            syncUiFromCfg();
            toastr.info(`LoreCodex 检索视角：${escHtml(cfg.pov || '（无）')}`);
            return cfg.pov;
        },
        helpString: '设置检索视角角色：/lorepov 角色名（空值清除）',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'loreui',
        returns: '打开 LoreCodex 内嵌工作台',
        callback: () => {
            openWorkbenchModal(cfg);
            return 'opened';
        },
        helpString: '在 SillyTavern 内全屏打开 LoreCodex 典籍与轨迹工作台：/loreui',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'loresense',
        returns: 'LoreSense 世界书语义接管状态',
        callback: async (_args, value) => {
            const input = String(value || '').trim().toLowerCase();
            if (input === 'clear') {
                clearLoreSenseSwipeCache?.();
                const chatId = String(getContext()?.chatId || 'default');
                await idbSetMeta(`loresense_state:${chatId}`, { stickyMap: {}, cooldownMap: {}, mutedIds: [] }).catch(() => {});
                return 'LoreSense 缓存与本局粘性/冷却状态已清空。';
            }
            if (input === 'on' || input === 'off') {
                cfg.loreSenseEnabled = input === 'on';
                saveSettingsDebounced();
                syncUiFromCfg();
                if (!cfg.loreSenseEnabled) clearLoreSenseInjection();
                return `LoreSense 世界书语义接管已${cfg.loreSenseEnabled ? '启用' : '关闭'}。`;
            }
            const maxChars = normalizeNonNegInt(cfg.loreSenseMaxChars, LORESENSE_DEFAULT_MAX_CHARS);
            const maxEntries = normalizeNonNegInt(cfg.loreSenseMaxEntries, LORESENSE_DEFAULT_MAX_ENTRIES);
            const limLabel = `字数=${maxChars > 0 ? maxChars : '不限'} · 条数=${maxEntries > 0 ? maxEntries : '不限'}`;
            const lastSummary = lastLoreSenseSnapshot
                ? `最近=${lastLoreSenseSnapshot.injectedCount ?? 0}条/${lastLoreSenseSnapshot.totalChars ?? 0}字 (${lastLoreSenseSnapshot.modeUsed || '-'})`
                : '';
            return `LoreSense ${cfg.loreSenseEnabled ? '已启用' : '已关闭'} · 模式=${cfg.loreSenseMode || 'auto'} · ${limLabel} · 深度=@D${LORESENSE_DEFAULT_DEPTH}${lastSummary ? ' · ' + lastSummary : ''}`;
        },
        helpString: 'LoreSense 世界书语义接管：/loresense [on|off|clear]',
    }));

    const syncConfigFromServer = async ({ overwriteExisting = false } = {}) => {
        if (cfg.localMode) {
            const localCfg = await idbGetMeta('local_api_config', null);
            applySharedApiConfig(cfg, localCfg, { overwrite: overwriteExisting });
            return;
        }
        try {
            const r = await fetch(`${getServerBase(cfg)}/config`);
            if (!r.ok) return;
            const srvCfg = await r.json();
            applySharedApiConfig(cfg, srvCfg, {
                overwrite: overwriteExisting,
                overwriteChatKey: false,
                includeRetrieval: false,
            });
        } catch (_) {}
    };

    await syncConfigFromServer();

    const SUN_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>';
    const MOON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
    const curTheme = cfg.uiTheme === 'paper' ? 'paper' : 'lamp';

    const html = `
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>LoreCodex 典籍检索</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div id="lorecodex_drawer_root" class="inline-drawer-content lorecodex-drawer" data-lc-theme="${curTheme}">
            <div class="lorecodex-card">
                <div class="lorecodex-sec">
                    <div class="lorecodex-conn-bar">
                        <div class="lorecodex-conn-left">
                            <span id="lorecodex_conn_dot" class="lorecodex-dot wait"></span>
                            <span id="lorecodex_conn_text" class="lorecodex-conn-text">初始化中...</span>
                        </div>
                        <button type="button" id="lorecodex_theme_toggle" class="lorecodex-icon-btn" title="${curTheme === 'paper' ? '切换到墨灯深色模式' : '切换到素笺浅色模式'}">${curTheme === 'paper' ? MOON_SVG : SUN_SVG}</button>
                        <label class="lorecodex-switch" title="对话生成前自动检索并注入相关原著记忆">
                            <input id="lorecodex_enabled" type="checkbox" ${cfg.enabled ? 'checked' : ''} />
                            <span class="lorecodex-switch-track"></span>
                            <span class="lorecodex-switch-label">启用</span>
                        </label>
                    </div>

                    <div class="lorecodex-row" style="flex-wrap:nowrap;">
                        <select id="lorecodex_corpus" class="text_pole" style="flex:1;min-width:0;"></select>
                        <button type="button" id="lorecodex_bind_toggle" class="lorecodex-ghost-btn lorecodex-bind-btn">绑角色</button>
                    </div>

                    <div id="lorecodex_active_badges" class="lorecodex-row" style="gap:5px;display:none;"></div>
                </div>

                <div id="lorecodex_llm_box" class="lorecodex-sec">
                    <div class="lorecodex-prog-head">
                        <span id="lorecodex_llm_title" class="lorecodex-prog-title">LLM 目录</span>
                        <button type="button" id="lorecodex_llm_btn" class="lorecodex-ghost-btn sm">建立目录</button>
                    </div>
                    <div class="lorecodex-prog-track">
                        <div id="lorecodex_llm_fill" class="lorecodex-prog-fill"></div>
                    </div>
                    <div id="lorecodex_llm_sub" class="lorecodex-prog-sub" style="display:none;"></div>
                </div>

                <div id="lorecodex_api_banner" class="lorecodex-api-banner" style="display:none;">
                    <span>尚未配置旁路模型 API</span>
                    <button type="button" id="lorecodex_go_api" class="lorecodex-ghost-btn sm">去配置</button>
                </div>

                <div id="lorecodex_loresense_box" class="lorecodex-sec">
                    <div class="lorecodex-conn-bar">
                        <span class="lorecodex-prog-title">世界书语义接管 (LoreSense)</span>
                        <label class="lorecodex-switch" title="并行对 ST 激活的世界书做全量语义感知与防出戏门控（复用上方 API 配置）">
                            <input id="lorecodex_loresense_enabled" type="checkbox" ${cfg.loreSenseEnabled ? 'checked' : ''} />
                            <span class="lorecodex-switch-track"></span>
                            <span class="lorecodex-switch-label">启用</span>
                        </label>
                    </div>
                    <div class="lorecodex-row" style="flex-wrap:nowrap;">
                        <select id="lorecodex_loresense_mode" class="text_pole" style="flex:1;min-width:0;">
                            <option value="auto">自动（优先 Decision）</option>
                            <option value="decision">纯 Decision（推荐）</option>
                            <option value="local">纯本地（零 API）</option>
                        </select>
                        <button type="button" id="lorecodex_loresense_build_skill" class="lorecodex-ghost-btn sm" title="用旁路 LLM 为当前激活的世界书批量生成并缓存 Skill 摘要与触发时机（增量跳过已有条目，不改写原世界书文件）">建 Skill</button>
                    </div>
                    <div class="lorecodex-ls-limits">
                        <label class="lorecodex-ls-limit-field" title="单轮世界书注入总字数安全上限（绝不截断单条正文；0 = 不限）">
                            <span>字数上限</span>
                            <input id="lorecodex_loresense_max_chars" type="number" min="0" step="1000" class="text_pole" placeholder="0=不限" />
                        </label>
                        <label class="lorecodex-ls-limit-field" title="单轮最多选入的绿灯世界书条数（按相关性从高到低；0 = 不限）">
                            <span>条数上限</span>
                            <input id="lorecodex_loresense_max_entries" type="number" min="0" step="1" class="text_pole" placeholder="0=不限" />
                        </label>
                    </div>
                    <div id="lorecodex_loresense_status"></div>
                </div>

                <div id="lorecodex_last_preview" class="lorecodex-sec"></div>

                <div class="lorecodex-cta-wrap">
                    <button type="button" id="lorecodex_open_ui" class="lorecodex-btn-primary">打开 LoreCodex 大面板</button>
                </div>
            </div>
        </div>
    </div>`;

    $('#extensions_settings2').append(html);
    renderConnStatus(initialOk);
    renderCorpusDropdown();
    syncUiFromCfg();
    renderLastPreview(cfg);
    renderLoreSensePreview();

    const runLocalLlmUpgrade = async (targetCorpusId) => {
        const metaPack = localPacksMap.get(targetCorpusId);
        if (!metaPack) {
            openWorkbenchModal(cfg, { corpusId: targetCorpusId, action: 'upgrade' });
            return;
        }
        const apiCfg = buildApiConfig(cfg);
        if (!apiCfg.chatBase || !apiCfg.chatKey) {
            if (typeof toastr !== 'undefined') toastr.warning('请先配置旁路模型 API Base URL 与 API Key');
            openWorkbenchModal(cfg, { corpusId: targetCorpusId, action: 'settings' });
            return;
        }
        if (localUpgAbortCtrl) return;

        const buildLock = acquireCorpusBuildLock(metaPack.id, '酒馆扩展侧边栏');
        if (!buildLock.ok) {
            const holderOwner = buildLock.holder?.owner || '其他窗口';
            if (typeof toastr !== 'undefined') toastr.warning(`书库「${escHtml(metaPack.config.name)}」正在「${escHtml(holderOwner)}」执行 LLM 构建`);
            return;
        }

        let progTicker = null;
        try {
            const pack = await idbGetCorpus(targetCorpusId);
            if (!pack) {
                if (typeof toastr !== 'undefined') toastr.warning('无法读取书库正文数据');
                return;
            }

            const plan = estimateBrowserLlmUpgradePlan(pack, { series: '', workers: 8, limitArcs: 0 });
            if (!plan.totalArcs && !plan.totalSeriesMeta) {
                renderStaticLlmWidget();
                if (typeof toastr !== 'undefined') toastr.info('当前书库已完成全部 LLM 目录构建');
                return;
            }

            localUpgAbortCtrl = new AbortController();
            llmBuildRunning = true;
            const ctrl = localUpgAbortCtrl;

            let latestProg = {
                phase: plan.totalArcs > 0 ? 'arcs' : 'series_meta',
                doneArcs: 0,
                totalArcs: plan.totalArcs,
                doneScenes: 0,
                totalScenes: plan.totalScenes,
                doneCalls: 0,
                totalCalls: plan.totalCalls,
                doneSeries: 0,
                totalSeries: plan.totalSeriesMeta,
                percent: 0,
                etaMs: null,
                estMinMs: plan.estMinMs,
                estMaxMs: plan.estMaxMs,
                startedAtMs: Date.now(),
                updatedAtMs: Date.now(),
                arcTitle: plan.targetArcs[0]?.title || '',
                series: plan.targetArcs[0]?.series || '',
            };
            let progStateMode = 'running';
            renderRunningLlmWidget(latestProg, 'running');

            progTicker = setInterval(() => {
                if (progStateMode === 'running') renderRunningLlmWidget(latestProg, 'running');
            }, 1000);

            try {
                const res = await upgradeBrowserCorpusWithLLM(pack, apiCfg, {
                    series: '',
                    workers: 8,
                    limitArcs: 0,
                    signal: ctrl.signal,
                    onProgress(prog) {
                        latestProg = { ...prog, updatedAtMs: Date.now() };
                        progStateMode = prog.event === 'done' ? 'done' : 'running';
                        renderRunningLlmWidget(latestProg, progStateMode);
                    },
                    async onSave(updatedPack) {
                        await idbSaveCorpus(updatedPack);
                        localAgentsCache.delete(updatedPack.id);
                    },
                });
                await idbSaveCorpus(pack);
                localAgentsCache.delete(pack.id);
                const ok = await fetchCorporaAndHealth(cfg);
                progStateMode = 'done';
                llmBuildRunning = false;
                renderConnStatus(ok);
                renderCorpusDropdown();
                const durStr = formatDurationZh(res.elapsedMs);
                renderRunningLlmWidget({ ...latestProg, percent: 100, elapsedMs: res.elapsedMs }, 'done', `完成，总耗时 ${durStr}`);
                if (typeof toastr !== 'undefined') toastr.success(`LLM 目录构建完成（${durStr}）`);
            } catch (err) {
                await idbSaveCorpus(pack).catch(() => {});
                localAgentsCache.delete(pack.id);
                await fetchCorporaAndHealth(cfg);
                const isPaused = ctrl.signal.aborted;
                progStateMode = isPaused ? 'paused' : 'err';
                llmBuildRunning = false;
                const errMsg = err?.message || String(err);
                renderRunningLlmWidget(
                    latestProg,
                    progStateMode,
                    isPaused ? '已暂停并保存断点，随时可继续' : `中断: ${errMsg}`
                );
                if (typeof toastr !== 'undefined') {
                    toastr.info(isPaused ? '已暂停 LLM 构建并保存断点' : `LLM 构建中断: ${escHtml(errMsg)}`);
                }
            }
        } finally {
            if (progTicker) clearInterval(progTicker);
            localUpgAbortCtrl = null;
            llmBuildRunning = false;
            buildLock.release();
        }
    };

    $('#lorecodex_enabled').on('change', function () {
        cfg.enabled = $(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#lorecodex_loresense_enabled').on('change', function () {
        cfg.loreSenseEnabled = $(this).prop('checked');
        saveSettingsDebounced();
        clearLoreSenseSwipeCache?.();
        if (!cfg.loreSenseEnabled) clearLoreSenseInjection();
    });

    $('#lorecodex_loresense_mode').on('change', function () {
        cfg.loreSenseMode = String($(this).val() || 'auto');
        saveSettingsDebounced();
        clearLoreSenseSwipeCache?.();
    });

    $('#lorecodex_loresense_max_chars').on('change', function () {
        const next = normalizeNonNegInt($(this).val(), LORESENSE_DEFAULT_MAX_CHARS);
        cfg.loreSenseMaxChars = next;
        $(this).val(next);
        saveSettingsDebounced();
    });

    $('#lorecodex_loresense_max_entries').on('change', function () {
        const next = normalizeNonNegInt($(this).val(), LORESENSE_DEFAULT_MAX_ENTRIES);
        cfg.loreSenseMaxEntries = next;
        $(this).val(next);
        saveSettingsDebounced();
    });

    let loreSenseSkillAbort = null;
    $('#lorecodex_loresense_build_skill').on('click', async function () {
        const $btn = $(this);
        if (loreSenseSkillAbort) {
            loreSenseSkillAbort.abort();
            return;
        }
        if (typeof generateWorldbookSkillMeta !== 'function') return;
        const apiCfg = buildApiConfig(cfg);
        if (!apiCfg.chatBase || !apiCfg.chatModel) {
            if (typeof toastr !== 'undefined') toastr.warning('请先在设置中配置旁路 LLM 的 Base URL 与 Model');
            openWorkbenchModal(cfg, { corpusId: cfg.corpus, action: 'settings' });
            return;
        }
        const books = await loadActiveStWorldbookBooks(getContext());
        if (!books.length) {
            lastLoreSenseSnapshot = { messageOnly: '未检测到激活的 ST 世界书，无法构建 Skill 元数据' };
            renderLoreSensePreview();
            return;
        }

        const ctrl = new AbortController();
        loreSenseSkillAbort = ctrl;
        $btn.text('停止');

        let totalGreen = 0;
        let totalNative = 0;
        let totalCached = 0;
        let totalBuilt = 0;
        let totalFailed = 0;
        let wasAborted = false;

        try {
            for (const book of books) {
                if (ctrl.signal.aborted) {
                    wasAborted = true;
                    break;
                }
                const res = await generateWorldbookSkillMeta({
                    entries: book.entries,
                    existingCache: book.cachedSkillMap,
                    llmCfg: apiCfg,
                    signal: ctrl.signal,
                    onBatchSaved: async (nextCache) => {
                        await idbSetMeta(book.skillCacheKey, nextCache).catch(() => {});
                    },
                    onProgress: (p) => {
                        lastLoreSenseSnapshot = {
                            messageOnly: `正在构建「${book.name}」Skill 元数据 ${p.done}/${p.total}（成功 ${p.built}${p.failed ? ` · 失败 ${p.failed}` : ''}）`,
                        };
                        renderLoreSensePreview();
                    },
                });
                totalGreen += res.totalGreen;
                totalNative += res.nativeCount;
                totalCached += res.cachedCount;
                totalBuilt += res.built;
                totalFailed += res.failed;
                if (res.built > 0) {
                    await idbSetMeta(book.skillCacheKey, res.cache).catch(() => {});
                }
                if (res.aborted) {
                    wasAborted = true;
                    break;
                }
            }
            clearLoreSenseSwipeCache?.();
            const covered = totalNative + totalCached + totalBuilt;
            if (wasAborted) {
                lastLoreSenseSnapshot = { messageOnly: `已停止 Skill 构建：本次新增 ${totalBuilt} 条，已自动缓存（覆盖 ${covered}/${totalGreen}）` };
            } else if (totalBuilt === 0 && totalFailed === 0) {
                lastLoreSenseSnapshot = { messageOnly: `当前世界书均已有 Skill 元数据（覆盖 ${covered}/${totalGreen}，无需重复构建）` };
            } else {
                lastLoreSenseSnapshot = {
                    messageOnly: `Skill 构建完成：新增 ${totalBuilt} 条${totalFailed ? `，失败 ${totalFailed} 条` : ''}（总覆盖 ${covered}/${totalGreen}）`,
                    error: totalBuilt === 0 && totalFailed > 0,
                };
            }
            renderLoreSensePreview();
        } catch (err) {
            lastLoreSenseSnapshot = { messageOnly: `Skill 构建失败: ${err?.message || '未知错误'}`, error: true };
            renderLoreSensePreview();
        } finally {
            loreSenseSkillAbort = null;
            $btn.text('建 Skill');
        }
    });

    $('#lorecodex_theme_toggle').on('click', () => {
        cfg.uiTheme = cfg.uiTheme === 'paper' ? 'lamp' : 'paper';
        saveSettingsDebounced();
        $('#lorecodex_drawer_root').attr('data-lc-theme', cfg.uiTheme);
        $('#lorecodex_wb_modal').attr('data-lc-theme', cfg.uiTheme);
        $('#lorecodex_theme_toggle')
            .html(cfg.uiTheme === 'paper' ? MOON_SVG : SUN_SVG)
            .attr('title', cfg.uiTheme === 'paper' ? '切换到墨灯深色模式' : '切换到素笺浅色模式');
    });

    $('#lorecodex_corpus').on('change', function () {
        cfg.corpus = $(this).val();
        saveSettingsDebounced();
        renderStaticLlmWidget();
        updateBindingButton();
    });

    $('#lorecodex_bind_toggle').on('click', () => {
        const charKey = getActiveCharKey();
        if (!charKey) {
            if (typeof toastr !== 'undefined') toastr.warning('当前没有打开的角色卡对话');
            return;
        }
        const cur = cfg.charBindings?.[charKey];
        if (cur && cur.corpus === cfg.corpus) {
            delete cfg.charBindings[charKey];
            saveSettingsDebounced();
            updateBindingButton();
            if (typeof toastr !== 'undefined') toastr.info(`已解除「${escHtml(charKey)}」的专属书库绑定`);
        } else {
            cfg.charBindings[charKey] = {
                corpus: cfg.corpus || serverDefaultCorpus || '',
                maxOrder: normalizeMaxOrder(cfg.maxOrder),
                pov: cfg.pov || '',
            };
            saveSettingsDebounced();
            updateBindingButton();
            if (typeof toastr !== 'undefined') toastr.success(`已将当前书库绑定给「${escHtml(charKey)}」`);
        }
    });

    $('#lorecodex_llm_btn').on('click', () => {
        const mode = $('#lorecodex_llm_btn').data('mode');
        if (mode === 'stop') {
            if (localUpgAbortCtrl) localUpgAbortCtrl.abort();
            return;
        }
        if (mode === 'import') {
            openWorkbenchModal(cfg, { action: 'import' });
            return;
        }
        if (mode === 'upgrade' || mode === 'open') {
            openWorkbenchModal(cfg, { corpusId: cfg.corpus, action: 'upgrade' });
            return;
        }
        runLocalLlmUpgrade(cfg.corpus);
    });

    $('#lorecodex_go_api').on('click', () => {
        openWorkbenchModal(cfg, { action: 'settings' });
    });

    $('#lorecodex_open_ui').on('click', () => {
        openWorkbenchModal(cfg);
    });

    onWorkbenchClosedHook = async () => {
        const ok = await fetchCorporaAndHealth(cfg);
        if (ok && !cfg.localMode) {
            await syncConfigFromServer({ overwriteExisting: true });
        } else {
            const localCfg = await idbGetMeta('local_api_config', null);
            if (localCfg && typeof localCfg === 'object') {
                applySharedApiConfig(cfg, localCfg, { overwrite: true });
                if (localCfg.defaultCorpus && corporaMap.has(localCfg.defaultCorpus)) cfg.corpus = localCfg.defaultCorpus;
            }
        }
        saveSettingsDebounced();
        renderConnStatus(ok);
        renderCorpusDropdown();
        syncUiFromCfg();
    };

    window.addEventListener('message', async (ev) => {
        const iframe = document.getElementById('lorecodex_wb_iframe');
        if (!iframe || ev.source !== iframe.contentWindow) return;
        const msg = ev.data;
        if (!msg || typeof msg !== 'object') return;
        const targetOrigin = ev.origin && ev.origin !== 'null' ? ev.origin : window.location.origin;

        if (msg.type === 'lorecodex:st-get-settings') {
            ev.source.postMessage({ type: 'lorecodex:st-settings', settings: getStSettingsPayload() }, targetOrigin);
        } else if (msg.type === 'lorecodex:st-save-settings' && msg.patch && typeof msg.patch === 'object') {
            const p = msg.patch;
            const prevLocalMode = cfg.localMode;
            const prevStorageMode = normalizeStorageMode(cfg.storageMode);
            const prevServer = cfg.ragServer;
            if (p.enabled !== undefined) cfg.enabled = Boolean(p.enabled);
            if (p.localMode !== undefined) cfg.localMode = Boolean(p.localMode);
            if (p.storageMode !== undefined) cfg.storageMode = normalizeStorageMode(p.storageMode);
            applySharedApiConfig(cfg, p, {
                overwrite: true,
                includeChat: false,
                includeTuning: false,
            });
            if (p.ragServer !== undefined) cfg.ragServer = String(p.ragServer || '').trim() || 'http://127.0.0.1:5240';
            if (p.maxOrder !== undefined) cfg.maxOrder = normalizeMaxOrder(p.maxOrder);
            if (p.maxScenes !== undefined) cfg.maxScenes = normalizeMaxScenes(p.maxScenes);
            if (p.maxTurns !== undefined) cfg.maxTurns = normalizeMaxTurns(p.maxTurns);
            if (p.recentTurns !== undefined) cfg.recentTurns = Math.max(1, Number(p.recentTurns) || 5);
            if (p.depth !== undefined) cfg.depth = Math.max(0, Number(p.depth) || 0);
            if (p.pov !== undefined) cfg.pov = String(p.pov || '').trim();
            if (p.reuseOnReroll !== undefined) cfg.reuseOnReroll = Boolean(p.reuseOnReroll);
            if (p.customXmlTag !== undefined) cfg.customXmlTag = String(p.customXmlTag || '');
            if (p.customHeader !== undefined) cfg.customHeader = String(p.customHeader || '');
            if (p.customPriorityRule !== undefined) cfg.customPriorityRule = String(p.customPriorityRule || '');
            if (p.stripTags !== undefined) {
                cfg.stripTags = String(p.stripTags || '').trim();
                lastRetrievalCache = null;
            }
            saveSettingsDebounced();
            clearLoreSenseSwipeCache?.();
            if (prevLocalMode !== cfg.localMode || prevStorageMode !== cfg.storageMode || prevServer !== cfg.ragServer) {
                resolvedServerBase = '';
                applyStorageMode(cfg);
                localAgentsCache.clear();
                lastRetrievalCache = null;
                const ok = await fetchCorporaAndHealth(cfg);
                renderConnStatus(ok);
                renderCorpusDropdown();
            }
            syncUiFromCfg();
            ev.source.postMessage({ type: 'lorecodex:st-settings-saved', ok: true, settings: getStSettingsPayload() }, targetOrigin);
        } else if (msg.type === 'lorecodex:st-corpus-changed' && msg.corpusId) {
            const cid = String(msg.corpusId).trim();
            if (cid) {
                cfg.corpus = cid;
                saveSettingsDebounced();
                $('#lorecodex_wb_corpus_pill').text(corporaMap.get(cid)?.name || cid);
                renderCorpusDropdown();
                syncUiFromCfg();
            }
        }
    });
});
