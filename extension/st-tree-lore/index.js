import { wikiStorageKey, canonStorageKey, verifyCanonProfile, createWikiReader, sessionStorageKey, sessionState, sessionUpdate, sessionPageId, cardRoleKey, activeCardRoles, canonPage } from './engine/role_wiki.js';
import { createResultProcessorRegistry, deepFreeze, installGlobalApi, normalizeProcessorSettings, projectTurnSnapshot, runResultProcessors } from './engine/result_processors.js';
import { applyWorldbookSelection, isLoreSenseSelectableEntry, updateWorldbookSelection } from './engine/loresense/worldbook_scope.js';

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
    idbListRuns,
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
    createEntityResolver,
    detectMissingCanonEntities,
    wikiToLoreSenseEntries,
    summarizeFastRecallForAgent,
    assembleUnifiedPrompt,
} = engineMod;

const MODULE_NAME = 'st_tree_lore';
const PROMPT_TAG = 'lorecodex_context';
const LORESENSE_PROMPT_TAG = 'loresense_worldbook';
const NO_CORPUS_ID = '__none__';

const defaultSettings = {
    enabled: true,
    localMode: true,
    storageMode: 'idb',
    retrievalMode: 'agent',
    ragServer: 'http://127.0.0.1:5240',
    corpus: '',
    maxOrder: null,
    recentTurns: 2,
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
    autoQueueMissingCanon: 'off',
    loreSenseMode: 'auto',
    loreSenseMaxChars: 0,
    loreSenseMaxEntries: 0,
    loreSenseTimeoutMs: 0,
    loreSenseThreshold: 0.55,
    loreSenseCrossfire: true,
    loreSenseWorldbookSelection: {},
    resultProcessors: {},
};

let corporaCache = [];
const corporaMap = new Map();
let localPacksCache = [];
const localPacksMap = new Map();
const localAgentsCache = new Map();
let localPackStorage;
let packRefresh = 0;
let serverDefaultCorpus = '';
let lastHealthInfo = null;
let lastLocalStorageError = '';
let lastInjectionSnapshot = null;
// 重生成时只忽略最后一条用户消息之后的回复，前文编辑必须使缓存失效。
let lastRetrievalCache = null;
let dataVersion = 0;
let requestSeq = 0;
let retrievalSeq = 0;
let renderProcessorsPanel = null;

function nextRequestId() {
    return `lc_req_${Date.now()}_${++requestSeq}`;
}

function nextRetrievalId() {
    return `lc_ret_${Date.now()}_${++retrievalSeq}`;
}

const resultProcessorRegistry = createResultProcessorRegistry({
    getConfig: () => getSettings().resultProcessors,
    setConfig: (next) => {
        const cfg = getSettings();
        cfg.resultProcessors = normalizeProcessorSettings(next);
        saveSettingsDebounced();
    },
    onChange: () => {
        try { renderProcessorsPanel?.(); } catch (_) {}
    },
});
installGlobalApi(globalThis, resultProcessorRegistry, {
    targetWindow: typeof window !== 'undefined' ? window : null,
});
if (event_types?.GENERATION_STOPPED) {
    eventSource?.on?.(event_types.GENERATION_STOPPED, () => {
        if (activeRetrievalAbort) {
            try { activeRetrievalAbort.abort(); } catch (_) {}
        }
    });
}

const batchEditors = new WeakMap();

function isExplicitNoCorpus(cfg) {
    return String(cfg?.corpus || '').trim() === NO_CORPUS_ID;
}

function resolveConfiguredCorpusId(cfg) {
    if (isExplicitNoCorpus(cfg)) return '';
    return String(cfg?.corpus || '').trim();
}

function resolveActiveCorpusId(cfg) {
    if (isExplicitNoCorpus(cfg)) return '';
    return String(cfg?.corpus || (isUsingLocalEngine(cfg) ? localPacksCache[0]?.id : serverDefaultCorpus) || '').trim();
}

function isNoCorpusConfigured(cfg) {
    if (isExplicitNoCorpus(cfg)) return true;
    if (resolveConfiguredCorpusId(cfg)) return false;
    if (isUsingLocalEngine(cfg)) {
        return localPacksCache.length === 0 && !lastLocalStorageError;
    }
    return Boolean(lastHealthInfo?.ok) && !serverDefaultCorpus && corporaCache.length === 0;
}

function wikiCorpus(cfg) {
    return resolveActiveCorpusId(cfg);
}

function currentWikiKey(ctx, cfg) {
    return wikiStorageKey(ctx, wikiCorpus(cfg));
}

function retrievalCacheKey(cfg, msgs, recentChat, scope, revisions) {
    let idx = -1;
    for (let i = (msgs || []).length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && m.is_user && !m.is_system && m.mes) { idx = i; break; }
    }
    if (idx < 0) return '';
    return JSON.stringify([
        scope, revisions,
        idx,
        String(msgs[idx].mes),
        idx === msgs.length - 1 ? recentChat : collectRecentChat(msgs.slice(0, idx + 1), cfg.recentTurns, cfg.stripTags),
    ]);
}

// 手动复用可以跨楼层，但不能跨聊天、角色、书库或防剧透范围。
function retrievalScope(cfg, ctx) {
    return JSON.stringify([
        ctx?.chatId, ctx?.groupId, ctx?.characterId, ctx?.name1, ctx?.name2, currentWikiKey(ctx, cfg),
        isUsingLocalEngine(cfg) ? cfg.storageMode : getServerBase(cfg), historyLimit(cfg), chatTimeline(cfg),
        cfg.loreSenseEnabled ? [worldInfoMod?.selected_world_info, ctx?.characters?.[ctx.characterId]?.data?.extensions?.world,
            cfg.loreSenseMode, cfg.loreSenseMaxChars, cfg.loreSenseMaxEntries, cfg.loreSenseThreshold, cfg.loreSenseCrossfire,
            cfg.loreSenseWorldbookSelection && typeof cfg.loreSenseWorldbookSelection === 'object'
                ? Object.keys(cfg.loreSenseWorldbookSelection).sort().map((k) => [k, cfg.loreSenseWorldbookSelection[k]])
                : null] : null,
        isExplicitNoCorpus(cfg) ? NO_CORPUS_ID : resolveActiveCorpusId(cfg),
        Boolean(cfg.localMode),
        cfg.retrievalMode === 'low-cost' ? 'low-cost' : 'agent',
        cfg.chatBase || '',
        cfg.chatModel || '', Boolean(cfg.chatKey), Boolean(cfg.rerankKey), Boolean(cfg.decisionKeys), cfg.decisionBase,
        cfg.rerankModel || '',
        cfg.rerankBase || '',
        cfg.fastEngine || 'auto',
        cfg.decisionModel || '',
        cfg.customRetrievalPrompt || '',
        normalizeMaxOrder(cfg.maxOrder),
        normalizeMaxScenes(cfg.maxScenes),
        normalizeMaxTurns(cfg.maxTurns),
        Math.max(1, Number(cfg.recentTurns) || 2),
        cfg.pov || '',
        cfg.customXmlTag || '',
        cfg.customHeader || '',
        cfg.customPriorityRule || '',
        cfg.stripTags || '',
        cfg.retrievalLimits && typeof cfg.retrievalLimits === 'object'
            ? Object.keys(cfg.retrievalLimits).sort().map(k => [k, cfg.retrievalLimits[k]])
            : null,
    ]);
}

// ---- 聊天输入框上方的检索进度条：检索期间显示，结束即消失 ----
const TOOL_LABELS = {
    list_series: '查看分卷',
    list_story_arcs: '查看目录',
    get_arc_scenes: '展开篇章',
    read_scene: '精读原文',
    read_wiki: '阅读角色 Wiki',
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

const engineLabels = { agent: '多轮推理', 'low-cost': '低成本单轮', 'decision-direct': '决策直出', 'rerank-direct': '重排直出', 'local-direct': '纯本地' };

function traceRow(step) {
    const time = (Number(step.ms || 0) / 1000).toFixed(1);
    return `<li${step.stage === 'fallback' ? ' class="lorecodex-ls-warn"' : ''}><time>${time}s</time> ${escHtml(step.summary)}</li>`;
}

function renderRetrievalProgress() {
    const p = retrievalProgress;
    if (!p.el) return;
    const sec = Math.floor((Date.now() - p.t0) / 1000);
    p.el.querySelector('.lorecodex-progress-text').textContent = `LoreCodex 翻书中${p.detail ? ' · ' + p.detail : ''}`;
    p.el.querySelector('.lorecodex-progress-time').textContent = `${p.count} 步 · ${sec}s`;
}

function startRetrievalProgress(cfg) {
    const { host, fixed } = progressHost();
    if (!host) return;
    stopRetrievalProgress();
    const el = document.createElement('div');
    el.className = fixed ? 'lorecodex-progress lorecodex-progress-fixed' : 'lorecodex-progress';
    el.setAttribute('data-lc-theme', cfg?.uiTheme === 'paper' ? 'paper' : 'lamp');
    el.innerHTML = '<span class="lorecodex-progress-dot"></span><span class="lorecodex-progress-text" role="status"></span><span class="lorecodex-progress-time"></span><button type="button" class="lorecodex-trace-toggle" aria-expanded="false">轨迹 ▾</button><ol class="lorecodex-timeline" hidden></ol>';
    const toggle = el.querySelector('.lorecodex-trace-toggle');
    const list = el.querySelector('.lorecodex-timeline');
    toggle.onclick = () => {
        list.hidden = !list.hidden;
        toggle.setAttribute('aria-expanded', String(!list.hidden));
        toggle.textContent = list.hidden ? '轨迹 ▾' : '轨迹 ▴';
        list.scrollTop = list.scrollHeight;
    };
    if (fixed) {
        const top = document.getElementById('form_sheld')?.getBoundingClientRect?.().top;
        if (top > 0) el.style.bottom = Math.max(16, window.innerHeight - top + 6) + 'px';
    } else host.classList?.add('lorecodex-progress-host');
    host.appendChild(el);
    Object.assign(retrievalProgress, { el, t0: Date.now(), detail: '', count: 0 });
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
    const p = retrievalProgress;
    const next = d.summary ? [engineLabels[d.engine], d.summary].filter(Boolean).join(' · ') : parts.join(' · ');
    if (d.summary) {
        const list = p.el.querySelector('.lorecodex-timeline');
        list.insertAdjacentHTML('beforeend', traceRow(d));
        list.scrollTop = list.scrollHeight;
        p.count++;
    }
    if (d.summary || next !== p.detail) {
        p.detail = next;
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
            resultProcessors: {},
        };
    } else {
        for (const [k, v] of Object.entries(defaultSettings)) {
            if (extension_settings[MODULE_NAME][k] === undefined) {
                extension_settings[MODULE_NAME][k] = (k === 'charBindings' || k === 'resultProcessors') ? {} : v;
            }
        }
        if (!extension_settings[MODULE_NAME].charBindings || typeof extension_settings[MODULE_NAME].charBindings !== 'object') {
            extension_settings[MODULE_NAME].charBindings = {};
        }
        extension_settings[MODULE_NAME].resultProcessors = normalizeProcessorSettings(extension_settings[MODULE_NAME].resultProcessors);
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
    const turns = Math.max(1, Number(maxTurns) || 2);
    return (chat || [])
        .filter(m => m && !m.is_system && m.mes && !String(m.mes).startsWith('[Pi 工作流]'))
        .slice(-(turns * 2))
        .map(m => {
            const t = cleanMessage(m.mes, stripTags);
            return {
                role: m.is_user ? 'user' : 'assistant',
                name: m.name || '',
                text: t,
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
    const cid = String(corpusId || resolveActiveCorpusId(cfg) || '').trim();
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

async function openWorkbenchModal(cfg, { runId = '', corpusId = '', action = '' } = {}) {
    const { embedUrl, standaloneUrl, isLocalUi } = buildWorkbenchUrls(cfg, { runId, corpusId, action });
    if (isLocalUi && (cfg.chatBase || cfg.chatKey || cfg.chatModel)) {
        // Only seed legacy ST settings; the workbench may already have a newer saved configuration.
        const ok = await idbSetMeta('local_api_config', buildLocalApiConfigPayload(cfg), { onlyIfMissing: true });
        if (!ok && typeof toastr !== 'undefined') toastr.warning('未能将旧模型设置写入工作台的 IndexedDB');
    }
    const cid = String(corpusId || resolveActiveCorpusId(cfg) || '').trim();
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

function sameEdition(a, b) {
    return Boolean(a?.updatedAt && a.updatedAt === b?.updatedAt && a.rev === b.rev);
}

async function refreshLocalPacks() {
    const refresh = ++packRefresh;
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
        if (refresh !== packRefresh) return;
        // Both storage backends publish a new updatedAt on save. Never reuse unversioned rows across refreshes.
        const next = new Map(rows.map(p => [p.id, p]));
        const unchanged = id => storageMode === localPackStorage && sameEdition(localPacksMap.get(id), next.get(id));
        for (const id of localAgentsCache.keys()) {
            if (!unchanged(id)) localAgentsCache.delete(id);
        }
        const cachedId = lastRetrievalCache?.snapshot?.corpus_id;
        if (cachedId && (localPacksMap.has(cachedId) || next.has(cachedId)) && !unchanged(cachedId)) {
            lastRetrievalCache = null;
            dataVersion++;
        }
        localPackStorage = storageMode;
        localPacksCache = rows;
        localPacksMap.clear();
        for (const p of rows) localPacksMap.set(p.id, p);
    } catch (e) {
        if (refresh !== packRefresh) return;
        localPacksCache = [];
        localPacksMap.clear();
        localAgentsCache.clear();
        lastRetrievalCache = null;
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

async function getLocalAgent(corpusId, timing, { allowFallback = true } = {}) {
    const id = String(corpusId || '').trim() || (allowFallback ? (localPacksCache[0]?.id || '') : '');
    if (!id || !localPacksMap.has(id)) return null;
    if (timing) timing.agentHit = localAgentsCache.has(id);
    if (!localAgentsCache.has(id)) {
        const row = localPacksMap.get(id);
        const storage = localPackStorage;
        const start = performance.now();
        const fullPack = await idbGetCorpus(id);
        const loaded = performance.now();
        if (!fullPack || storage !== localPackStorage ||
            (row !== localPacksMap.get(id) && !sameEdition(row, localPacksMap.get(id)))) return null;
        if (!localAgentsCache.has(id)) localAgentsCache.set(id, createBrowserTreeAgent(fullPack));
        if (timing) {
            timing.load = Math.round(loaded - start);
            timing.build = Math.round(performance.now() - loaded);
        }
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
                spoiler_gate: p.config?.spoiler_gate,
                isLocal: true,
            });
        }
    }

    const allIds = [...corporaMap.keys()];
    if (allIds.length > 0 && !isExplicitNoCorpus(cfg) && (!cfg.corpus || !corporaMap.has(cfg.corpus))) {
        cfg.corpus = corporaMap.has(serverDefaultCorpus) ? serverDefaultCorpus : allIds[0];
        saveSettingsDebounced();
    }
    return srvOk;
}

function getEffectiveFraming(corpusMeta, cfg) {
    const pf = corpusMeta?.prompt_framing || {};
    const cName = corpusMeta?.name || resolveConfiguredCorpusId(cfg) || '当前典籍';
    const rawTag = (cfg.customXmlTag || pf.xml_tag || 'lore_source_reference').trim();
    const xmlTag = rawTag.replace(/[^a-zA-Z0-9_-]/g, '') || 'lore_source_reference';
    const header = (cfg.customHeader || pf.header || `以下为《${cName}》中检索并核实的过往剧情原文与设定片段。请将其作为角色回忆或既有经历自然融入扮演，不要机械复读旁白。`).trim();
    const priorityRule = (cfg.customPriorityRule || pf.priority_rule || '【事实优先级】若原作片段细节与当前世界书/角色卡设定或本局对话已确认的新发展存在冲突，一律以本局当前时间线为准。').trim();
    return { xmlTag, header, priorityRule };
}

// Keep only references in this tab. Re-read the current edition under the live spoiler gate.
let carryScope = '';
const carriedNodes = new Map();

function carryKey(cfg) {
    return JSON.stringify([getContext()?.chatId, getActiveCharKey(), wikiCorpus(cfg),
        isUsingLocalEngine(cfg) ? cfg.storageMode : getServerBase(cfg)]);
}

function chatTimeline(cfg) {
    return cfg.timelineByChat?.[carryKey(cfg)];
}

function renderTimeline(cfg) {
    const range = chatTimeline(cfg);
    const available = Boolean(getContext()?.chatId && wikiCorpus(cfg));
    const end = historyLimit(cfg);
    $('#lorecodex_timeline_from').val(range?.from ?? '');
    $('#lorecodex_timeline_to').val(range?.to ?? '');
    $('#lorecodex_timeline_apply').prop('disabled', !available);
    $('#lorecodex_timeline_clear').prop('disabled', !range);
    $('#lorecodex_timeline_status').text(!available ? '请先打开聊天并选择书库' : !range ? '未限定'
        : end < range.from ? '起点超过防剧透上限' : `序 ${range.from}–${end}${end < range.to ? '（受防剧透限制）' : ''}`);
}

function renderCarry(cfg) {
    renderTimeline(cfg);
    if (carryScope !== carryKey(cfg)) carriedNodes.clear();
    renderReuse(cfg);
    const box = $('#lorecodex_carry');
    box.toggle(!!carriedNodes.size);
    box.find('span').text((cfg.enabled ? '下次回复会参考 ' : '请先启用 LoreCodex，已选 ') + carriedNodes.size + ' 段原文');
    box.find('ul').html([...carriedNodes.values()].map(title => '<li>' + escHtml(title) + '</li>').join(''));
    const picker = globalThis.document?.getElementById('lorecodex_history');
    if (!picker?.open) return;
    if (picker.dataset.scope !== carryKey(cfg) || picker.dataset.limit !== String(historyLimit(cfg))) {
        picker.open = false;
        return;
    }
    for (const input of picker.querySelectorAll('input')) input.checked = carriedNodes.has(input.value);
}

function historyLimit(cfg) {
    const gate = corporaMap.get(wikiCorpus(cfg))?.spoiler_gate;
    const requested = normalizeMaxOrder(cfg.maxOrder) ?? (gate?.enabled ? gate.default_max_order : 0);
    return Math.min(requested > 0 ? requested : Infinity, gate?.hard_cap > 0 ? gate.hard_cap : Infinity,
        chatTimeline(cfg)?.to ?? Infinity);
}

function historyOptions(runs, corpus, limit, from) {
    return runs.filter(r => r.corpus_id === corpus && !r.output?.skip && Array.isArray(r.output?.scenes))
        .map(r => ({
            time: new Date(r.ts || r.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
            query: String(r.input?.query || r.input?.onDemand || '根据对话找到的原文').slice(0, 80),
            scenes: r.output.scenes.filter(s => s?.node_id && s.text &&
                (!from || s.order >= from) &&
                (!Number.isFinite(limit) || s.order == null || (s.order > 0 && s.order <= limit))),
        })).filter(r => r.scenes.length);
}

async function showHistory(picker, cfg) {
    const list = picker.querySelector('section');
    list.replaceChildren();
    if (!picker.open) return;
    const corpus = wikiCorpus(cfg);
    const scope = picker.dataset.scope = carryKey(cfg);
    const limit = historyLimit(cfg);
    picker.dataset.limit = String(limit);
    if (!getContext()?.chatId) { list.textContent = '先打开一段聊天，再来选原文。'; return; }
    if (!corpus) { list.textContent = '请先在上方选择书库。'; return; }
    list.textContent = '正在读取历史记录…';
    try {
        let runs;
        if (isUsingLocalEngine(cfg)) runs = await idbListRuns(corpus);
        else {
            const response = await fetch(getServerBase(cfg) + '/tree-runs?corpus=' + encodeURIComponent(corpus));
            if (!response.ok) throw new Error(response.statusText);
            runs = (await response.json()).runs;
        }
        if (!picker.open || scope !== carryKey(cfg) || limit !== historyLimit(cfg)) return;
        const options = historyOptions(runs, corpus, limit, chatTimeline(cfg)?.from);
        if (!options.length) {
            list.textContent = '当前书库和进度下还没有可选的原文。聊天中找到并保存原文后，就能在这里选。开启本局记忆便签的对话不会保存检索记录。';
            return;
        }
        list.innerHTML = options.map((r, i) => `<details ${i ? '' : 'open'}>
            <summary><small>${escHtml(r.time)} · ${r.scenes.length} 段</small><br>${escHtml(r.query)}</summary>
            ${r.scenes.map(s => `<div><label><input type="checkbox" value="${escHtml(s.node_id)}">
                <span>${escHtml(s.title || s.arc_title || String(s.text).slice(0, 35))}</span></label>
                <details><summary>查看原文 · ${s.text.length} 字</summary><p></p></details></div>`).join('')}
        </details>`).join('');
        const scenes = options.flatMap(r => r.scenes);
        list.querySelectorAll('input').forEach((input, i) => {
            const preview = input.closest('div').querySelector('details');
            preview.ontoggle = () => { preview.querySelector('p').textContent = preview.open ? scenes[i].text : ''; };
            input.onchange = () => {
                if (scope !== carryKey(cfg)) { picker.open = false; return; }
                updateCarry(cfg, { corpusId: corpus, nodeId: input.value, title: input.nextElementSibling.textContent, selected: input.checked });
            };
        });
        renderCarry(cfg);
    } catch (err) {
        console.warn('[LoreCodex] history', err);
        list.textContent = '暂时读不到历史记录，请收起后再试。';
    }
}

function consumeCarry(cfg, ids) {
    if (!ids.length) return;
    for (const id of ids) carriedNodes.delete(id);
    renderCarry(cfg);
    const frame = globalThis.document?.getElementById('lorecodex_wb_iframe');
    if (frame?.contentWindow && frame.src !== 'about:blank') {
        frame.contentWindow.postMessage({ type: 'lorecodex:carry-consumed' }, new URL(frame.src).origin);
    }
}

function updateCarry(cfg, { corpusId, nodeId, title, selected, clear }) {
    if (!corpusId || corpusId !== wikiCorpus(cfg) || !getContext()?.chatId) return { error: '请在当前聊天打开对应书库' };
    if (carryScope !== carryKey(cfg)) carriedNodes.clear();
    carryScope = carryKey(cfg);
    if (clear) carriedNodes.clear();
    else if (typeof nodeId === 'string' && nodeId.trim() && nodeId.length <= 256 && typeof selected === 'boolean') {
        if (selected) carriedNodes.set(nodeId, String(title || nodeId).slice(0, 100));
        else carriedNodes.delete(nodeId);
    }
    renderCarry(cfg);
    return { ids: [...carriedNodes.keys()] };
}

async function readOriginalScene(corpus, id, maxOrder, local, server, signal) {
    if (local) return (await getLocalAgent(corpus))?.getSceneText(id, { maxOrder });
    const params = new URLSearchParams({ corpus, id });
    if (maxOrder !== null) params.set('maxOrder', maxOrder);
    const response = await fetch(server + '/tree-scene?' + params, { signal });
    return response.ok ? response.json() : null;
}

function startTurnTimer() {
    const start = performance.now();
    let last = start;
    const phases = {};
    return {
        phases,
        mark(name) {
            const now = performance.now();
            phases[name] = Math.round(now - last);
            phases.total = Math.round(now - start);
            last = now;
        },
    };
}

function timingPreview(snap) {
    const t = snap.phases;
    if (!t) return '';
    const labels = { prepare: '读取对话与设定', world: '世界书与人物匹配', load: '加载书库', build: '创建检索引擎',
        search: '检索与模型请求', remote: '服务端检索往返', failed: '检索失败前等待', history: '保存记录', finish: '整理与注入' };
    const lines = Object.entries(labels).filter(([key]) => t[key] != null).map(([key, label]) => label + ' ' + t[key] + ' ms');
    if (t.agentHit) lines.push('沿用已加载的书库');
    const detail = snap.reused ? null : snap.timing;
    const inside = [];
    if (detail?.bm25_build_ms != null) inside.push('建立词法索引 ' + Number(detail.bm25_build_ms) + ' ms');
    if (detail?.grep_count) inside.push('全文查找 ' + Number(detail.grep_count) + ' 次 ' + Math.round(detail.grep_ms) + ' ms');
    if (Array.isArray(detail?.chat) && detail.chat.length) {
        inside.push('检索模型 ' + detail.chat.length + ' 次 ' + detail.chat.reduce((sum, req) => sum + (Number(req.ms) || 0), 0) + ' ms');
    }
    return `<details class="lorecodex-muted"><summary>耗时明细 · LoreCodex 共 ${t.total} ms</summary>
        <div>${lines.join(' · ')}</div>${inside.length ? '<div>检索中包含 ' + inside.join(' · ') + '</div>' : ''}
        <div>送入正文的参考资料 ${snap.prompt_chars || 0} 字符</div></details>`;
}

function reuseUnavailable(cfg) {
    if (!cfg.enabled) return '请先启用 LoreCodex';
    if (carriedNodes.size && carryScope === carryKey(cfg)) return '已手选原文，本轮照常检索';
    if (!lastRetrievalCache?.base.baseHasContent || lastRetrievalCache.scope !== retrievalScope(cfg, getContext())) {
        return '暂无可复用的检索结果';
    }
    return '';
}

function renderReuse(cfg) {
    const reason = reuseUnavailable(cfg);
    if (reason && lastRetrievalCache) lastRetrievalCache.reuseMode = '';
    const once = lastRetrievalCache?.reuseMode === 'once';
    const held = lastRetrievalCache?.reuseMode === 'hold';
    $('#lorecodex_reuse_hold').prop('disabled', Boolean(reason)).prop('checked', held);
    $('#lorecodex_reuse').prop('disabled', Boolean(reason) || held).attr('aria-pressed', String(once))
        .text(once ? '取消复用' : '下次复用');
    $('#lorecodex_reuse_status').text(reason || (held ? '持续沿用上次资料，关闭后下次回复重新检索'
        : once ? '下次回复将沿用上次资料，跳过检索'
        : lastRetrievalCache?.forceFresh ? '下次回复将重新检索' : '可沿用上次资料，跳过检索'));
}

function setReuseMode(cfg, mode) {
    const reason = mode && (activeRetrievalAbort ? '请等本轮检索完成' : reuseUnavailable(cfg));
    if (reason) toastr.warning(reason);
    else {
        const released = !mode && lastRetrievalCache?.reuseMode === 'hold';
        if (lastRetrievalCache) {
            if (released) lastRetrievalCache.forceFresh = true;
            lastRetrievalCache.reuseMode = mode;
        }
        toastr.info(mode === 'hold' ? '已开启持续复用，关闭后重新检索'
            : mode === 'once' ? '下次回复将复用上次检索，仅一次'
            : released ? '已关闭持续复用，下次回复重新检索' : '已取消手动复用');
    }
    renderReuse(cfg);
    return lastRetrievalCache?.reuseMode === 'once' ? 'on' : lastRetrievalCache?.reuseMode || 'off';
}

function renderLastPreview(cfg) {
    renderReuse(cfg);
    $('#lorecodex_wiki_open').text(lastInjectionSnapshot?.wikiDraft ? '审阅改稿' : '打开 Wiki');
    $('#lorecodex_canon_open').text(lastInjectionSnapshot?.canonDraft ? '审阅档案' : '打开图鉴');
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
        ? '<span class="lorecodex-pill skip">跳过注入</span>'
        : `<span class="lorecodex-pill ok">命中 ${snap.scenes.length} 幕${snap.outlines?.length ? ` · ${snap.outlines.length}大纲` : ''}</span>`;
    const memPill = lmMatched.length
        ? `<span class="lorecodex-pill accent" title="司书笺语直达索引命中">笺语×${lmMatched.length}</span>`
        : (lmSaved?.action === 'created' ? `<span class="lorecodex-pill accent" title="司书笺语记入新条目">新录笺语</span>` : '');
    const orderPill = snap.max_order ? `<span class="lorecodex-pill accent">序≤${escHtml(snap.max_order)}</span>` : '';
    const memDetails = [];
    for (const person of snap.characterLookups || []) {
        const action = person.page_ids?.length ? '已定位档案' : person.node_id ? '缺档，已查原幕 ' + person.node_id : '未找到匹配原文';
        memDetails.push(escHtml(person.name + ' · ' + action));
    }
    if (snap.wikiRead?.length) memDetails.push('Wiki 已读 ' + snap.wikiRead.length + ' 页，采用 ' + (snap.wikiTitles?.map(t => escHtml(t)).join('、') || '0 页'));
    if (snap.memoryStatus) memDetails.push(escHtml(snap.memoryStatus));
    if (snap.draftNotice) memDetails.push(escHtml(snap.draftNotice));
    if (snap.canonDraft) memDetails.push('原作人物档案待审核 · ' + escHtml(snap.canonDraft.name));
    if (snap.wikiDraft) memDetails.push('Agent 有一份待审建议，请在下一轮前查看');
    if (lmMatched.length) memDetails.push(`笺语命中：${lmMatched.slice(0, 3).map((m) => `《${escHtml(m.topic)}》`).join('、')}`);
    if (lmSaved?.topic) {
        const actLabel = lmSaved.action === 'created' ? '新录' : lmSaved.action === 'merged' ? '合并' : '复用';
        memDetails.push(`手账${actLabel}：《${escHtml(lmSaved.topic)}》`);
    }
    if (snap.omittedCount) memDetails.push('正文已省略 ' + snap.omittedCount + ' 幕');
    const procReports = Array.isArray(snap.processorReports) ? snap.processorReports : [];
    if (procReports.length) {
        const statusLabels = { ok: '成功', skipped: '跳过', timeout: '超时', error: '错误', aborted: '取消' };
        const parts = procReports.map((r) => {
            const st = statusLabels[r.status] || r.status;
            const extra = r.chars ? ` · +${r.chars}字${r.truncated ? '(截断)' : ''}` : '';
            return `${escHtml(r.id)}:${st}(${Number(r.ms) || 0}ms${extra})`;
        });
        memDetails.push('第三方处理器 · ' + parts.join('、'));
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
                <span class="lorecodex-row" style="gap:5px;flex-wrap:wrap;min-width:0;">
                    <span class="lorecodex-muted" style="flex-shrink:0;">上次检索</span>
                    ${engineLabels[snap.engine] ? `<span class="lorecodex-pill accent">${escHtml(engineLabels[snap.engine])}</span>` : ''}
                    ${statusPill}
                    ${snap.reused ? `<span class="lorecodex-pill">${snap.manualReuse === 'hold' ? '持续复用' : snap.manualReuse ? '手动复用' : '复用'}</span>` : ''}
                    ${memPill}
                    ${orderPill}
                    ${snap.fallback_note ? `<span class="lorecodex-ls-warn">已回退 · ${escHtml(snap.fallback_note)}</span>` : ''}
                </span>
                <span class="lorecodex-muted" style="flex-shrink:0;">${snap.phases?.total ?? (Number(snap.took_ms) || 0)}ms · ${snap.reused ? 0 : Number(snap.turns) || 0}轮</span>
            </summary>
            <div class="lorecodex-last-body">
                ${timingPreview(snap)}
                ${snap.trace_steps?.length ? `<ol class="lorecodex-timeline">${snap.trace_steps.map(traceRow).join('')}</ol>` : ''}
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

async function executeTreeSearchRequest(cfg, payload, { onProgress = null, signal = null, timer } = {}) {
    const cid = String(payload.corpus || resolveActiveCorpusId(cfg) || '').trim();
    if (isUsingLocalEngine(cfg) || (cid && localPacksMap.has(cid) && !corporaCache.some(c => c.id === cid))) {
        let localAgent = await getLocalAgent(cid, timer?.phases, { allowFallback: !isExplicitNoCorpus(cfg) });
        timer?.mark('book');
        if (signal?.aborted) return;
        if (!localAgent && !cid && payload.roleWiki) {
            localAgent = createBrowserTreeAgent({ id: 'role-wiki', config: { name: '角色 Wiki' }, indexData: { arcs: [] }, textsData: {} });
        }
        if (!localAgent) {
            throw new Error(`内置免服务端引擎中尚未导入书库 "${cid || '空'}"，请在下方「免服务端内置书库管理」导入小说或世界书`);
        }
        const out = await localAgent.search(payload, buildApiConfig(cfg), { onProgress, signal });
        timer?.mark('search');
        if (signal?.aborted) return;
        const run = payload.canonResearch || payload.roleWiki?.session ? null : await idbRecordRun(payload, out).catch(() => null);
        if (run) timer?.mark('history');
        return run ? { ...out, run_id: run.id } : out;
    }
    const server = getServerBase(cfg);
    const resp = await fetch(`${server}/tree-search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: onProgress ? 'application/x-ndjson' : 'application/json' },
        body: JSON.stringify(payload),
        signal: signal || undefined,
    });
    if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        throw new Error(errBody.error || `HTTP ${resp.status}`);
    }
    if (resp.headers?.get('content-type')?.includes('application/x-ndjson')) {
        const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
        let pending = '';
        const processLine = (rawLine) => {
            const trimmed = rawLine.trim();
            if (!trimmed) return null;
            const event = JSON.parse(trimmed);
            if (event.error) throw new Error(event.error);
            if (event.result) return event.result;
            if (event.step) onProgress?.(event.step);
            return null;
        };
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    if (pending.trim()) {
                        const finalRes = processLine(pending);
                        if (finalRes) return finalRes;
                    }
                    throw new Error('检索连接提前结束');
                }
                const lines = (pending + value).split('\n');
                pending = lines.pop();
                for (const line of lines) {
                    const res = processLine(line);
                    if (res) return res;
                }
            }
        } finally {
            reader.releaseLock();
        }
    }
    return await resp.json();
}

function escapeClosingXmlTag(text, xmlTag) {
    const safeTag = String(xmlTag || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!safeTag) return String(text || '');
    return String(text || '').replace(new RegExp(`</\\s*${safeTag}\\s*>`, 'gi'), `&lt;/${xmlTag}&gt;`);
}

async function commitTurnResult({
    base,
    cfg,
    turnCtx,
    cacheHit = false,
    cacheKey = '',
    dataFallbackNote = false,
    carry = [],
    clear,
}) {
    const {
        ctrl = null,
        signal = null,
        requestId = nextRequestId(),
        generationType = 'unknown',
        userFloor = null,
        targetFloor = null,
        swipeId = null,
        chatIdAtStart = '',
        wikiKey = '',
        corpusAtStart = '',
        maxOrderAtStart = null,
        dataVersionAtStart = dataVersion,
    } = turnCtx || {};

    const isStillValid = () => {
        if (signal?.aborted) return false;
        if (ctrl && activeRetrievalAbort !== ctrl) return false;
        const liveCfg = getSettings();
        if (!liveCfg.enabled) return false;
        const liveCtx = getContext();
        if ((liveCtx?.chatId ?? '') !== chatIdAtStart) return false;
        if (currentWikiKey(liveCtx, liveCfg) !== wikiKey) return false;
        if (wikiCorpus(liveCfg) !== corpusAtStart) return false;
        if (normalizeMaxOrder(liveCfg.maxOrder) !== maxOrderAtStart) return false;
        if (dataVersion !== dataVersionAtStart) return false;
        if (turnCtx.manualReuse && (turnCtx.scope !== retrievalScope(liveCfg, liveCtx) || lastRetrievalCache?.base !== base)) return false;
        return true;
    };

    if (!isStillValid()) return true;

    const started = new Map();
    let procResult = { blocks: [], reports: [], totalChars: 0, aborted: false };
    const hasShareable = (base.baseScenes?.length || 0) > 0 || (base.baseCharacters?.length || 0) > 0;
    const allowEmptyRun = !hasShareable && base.allowRunOnEmpty === true;
    if ((hasShareable && resultProcessorRegistry.hasAuthorized())
        || (allowEmptyRun && resultProcessorRegistry.hasAuthorized({ emptyHit: true }))) {
        try {
            const turn = projectTurnSnapshot({
                requestId,
                retrievalId: base.retrievalId,
                chatId: chatIdAtStart || null,
                corpusId: base.corpusId,
                generationType,
                userFloor,
                targetFloor,
                swipeId,
                cacheHit,
                query: turnCtx.query ?? base.query,
                maxOrder: base.maxOrder,
                scenes: base.baseScenes,
                characters: base.baseCharacters,
            });
            procResult = await runResultProcessors({
                registry: resultProcessorRegistry,
                started,
                turn,
                signal,
            });
        } catch (_) {
            procResult = { blocks: [], reports: [], totalChars: 0, aborted: Boolean(signal?.aborted) };
        }
    }

    let committed = false;
    let accepted = [];
    let omitted = new Set();
    try {
        if (procResult.aborted || !isStillValid()) return true;

        let finalPromptText = base.basePromptText;
        let quietText = null;
        if (procResult.blocks.length) {
            try {
                // A later processor may have waited while the user revoked an earlier one.
                accepted = procResult.blocks.filter(block => resultProcessorRegistry.isAuthorized(started.get(block.id)));
                const assemble = (processorSections) => {
                    const ids = new Set(processorSections.flatMap(block =>
                        resultProcessorRegistry.canOmit(started.get(block.id)) ? block.omitSceneIds || [] : []));
                    const { text } = assembleUnifiedPrompt({
                        framing: base.framing,
                        data: base.dataForAssemble,
                        omittedSceneIds: ids,
                        cfg,
                        wikiPages: base.wikiPages,
                        worldbookEntries: base.worldbookEntries,
                        processorSections,
                        escapeClosingXmlTag,
                    });
                    return { text, ids };
                };
                if (accepted.length) {
                    const main = assemble(accepted);
                    finalPromptText = main.text;
                    omitted = main.ids;
                    const inherited = accepted.filter(block => block.inheritOnQuiet);
                    if (inherited.length !== accepted.length) {
                        quietText = inherited.length ? assemble(inherited).text : base.basePromptText;
                    }
                }
            } catch {
                accepted = [];
                omitted.clear();
                finalPromptText = base.basePromptText;
                quietText = null;
            }
        }

        lastInjectionSnapshot = {
            ...base.snapshot,
            skip: !finalPromptText,
            reused: cacheHit,
            manualReuse: turnCtx.manualReuse,
            timing: cacheHit ? null : base.snapshot.timing,
            prompt_chars: finalPromptText.length,
            omittedCount: omitted.size,
            processorReports: procResult.reports,
        };

        if (!cacheHit && cacheKey && (!dataFallbackNote || base.baseHasContent)) {
            lastRetrievalCache = {
                // 回退后仍有可用资料时允许手动沿用，自动重试仍会重新检索。
                key: dataFallbackNote ? '' : cacheKey,
                scope: turnCtx.scope,
                sourceRevision: turnCtx.sourceRevision,
                snapshot: base.snapshot,
                base,
            };
        }

        const depth = normalizeDepth(cfg.depth);
        clearLoreSenseInjection();
        if (finalPromptText) {
            pendingQuietPrompt = quietText === null ? null : { text: quietText, depth, chatId: chatIdAtStart };
            setExtensionPrompt(PROMPT_TAG, finalPromptText, extension_prompt_types.IN_CHAT, depth, false, extension_prompt_roles.SYSTEM);
            committed = true;
        } else {
            clear();
        }
        if (carry.length) consumeCarry(cfg, carry);
        return true;
    } finally {
        if (started.size) {
            const ids = committed ? [...new Set(base.baseScenes.map(s => s.nodeId))] : [];
            const keptSceneIds = ids.filter(id => !omitted.has(id));
            const omittedSceneIds = ids.filter(id => omitted.has(id));
            for (const { id, onCommit } of started.values()) {
                if (!onCommit) continue;
                const receipt = deepFreeze({
                    requestId, retrievalId: base.retrievalId, committed,
                    appendAccepted: committed && accepted.some(block => block.id === id),
                    keptSceneIds, omittedSceneIds,
                });
                try { Promise.resolve(onCommit(receipt)).catch(() => {}); } catch {}
            }
        }
    }
}

async function runTreeRetrieval(cfg, ctx, recentChat, { query, onDemand, sessionRecall, externalRecall, clear, cacheKey = '', signal, chatIdAtStart = '', wikiKey, wiki, memory, characterMetaMap = null, fastRecallBundle = null, carry, timer, turnCtx = null }) {
    const corpusId = resolveActiveCorpusId(cfg);
    const corpusMeta = corpusId ? (corporaMap.get(corpusId) || null) : null;
    const maxOrder = normalizeMaxOrder(cfg.maxOrder);
    const timeline = chatTimeline(cfg);
    const fastRecall = fastRecallBundle?.fastRecall || null;
    const rawFastWorldbookEntries = Array.isArray(fastRecallBundle?.worldbookEntries) ? fastRecallBundle.worldbookEntries : [];
    const noCorpusPassThrough = isNoCorpusConfigured(cfg) && !wiki;

    let data;
    let searchFailed = false;
    if (noCorpusPassThrough) {
        data = {
            corpus_id: '',
            corpus_name: '',
            skip: true,
            reason: '未配置书库',
            took_ms: 0,
            turns: 0,
            max_order: maxOrder || null,
            run_id: '',
            scenes: [],
            outlines: [],
        };
    } else {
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
                timeline,
                pov: cfg.pov || '',
                apiConfig: buildApiConfig(cfg),
                ...(fastRecall ? { fastRecall } : {}),
                ...(wiki ? { roleWiki: { pages: wiki.pages, allowDraft: wiki.allowDraft, session: wiki.session, canon: wiki.canon } } : {}),
                ...(sessionRecall?.length ? { disableMemoryWrite: true } : {}),
            }, { onProgress: (d) => { if (!signal.aborted) updateRetrievalProgress({ ...d, ms: (d.ms || 0) + (fastRecallBundle?.senseMs || 0) }); }, signal, timer });
            if (signal.aborted) return true;
            if (timeline && (data.min_order !== timeline.from || !(data.max_order <= timeline.to && data.max_order >= timeline.from))) {
                throw new Error('检索服务未确认手动时间线，请同步更新 LoreCodex 服务端');
            }
            if (timer.phases.book == null) timer.mark('remote');
        } catch (err) {
            if (signal.aborted) return true;
            searchFailed = true;
            timer.mark('failed');
            const errMsg = err?.message || String(err);
            console.warn('[LoreCodex] tree-search failed:', errMsg);
            if (typeof toastr !== 'undefined') toastr.warning(`LoreCodex 检索失败: ${escHtml(errMsg)}`);
            data = {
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
            if (!carry.length) {
                clear();
                lastInjectionSnapshot = data;
                return false;
            }
        }
    }
    // Guard against CHAT_CHANGED race: drop stale results if user switched chats while retrieval was in flight.
    const currentChatId = getContext()?.chatId ?? '';
    if (signal.aborted || currentChatId !== chatIdAtStart || currentWikiKey(getContext(), cfg) !== wikiKey) return true;
    const scenes = Array.isArray(data.scenes) ? data.scenes : [];
    const chunks = Array.isArray(data.chunks) ? data.chunks : [];
    const outlines = Array.isArray(data.outlines) ? data.outlines : [];

    const limit = maxOrder > 0 && data.max_order > 0 ? Math.min(maxOrder, data.max_order) : maxOrder || data.max_order;
    const reader = createWikiReader(wiki, limit);
    const grants = data.traversal?.read_wiki_sections;
    for (const id of data.traversal?.read_wiki || []) {
        if (grants && !Object.hasOwn(grants, id)) continue;
        reader.open([id], grants?.[id]);
    }
    const characterLookups = Array.isArray(data.traversal?.character_lookups) ? data.traversal.character_lookups : [];
    const wikiPages = reader.select(data.skip ? [] : (data.wiki_pages || []).map(p => p.id));
    const finalWorldbookEntries = Array.isArray(data.selected_worldbook_ids)
        ? rawFastWorldbookEntries.filter((it) => {
            const id = String(it?.id ?? it?.entry?.id ?? it?.entry?.uid ?? '');
            return data.selected_worldbook_ids.includes(id);
        })
        : rawFastWorldbookEntries;
    const offset = fastRecallBundle?.senseMs || 0;
    const traceSteps = [...(fastRecallBundle?.senseSteps || []),
        ...(data.trace_steps || []).map(step => ({ ...step, ms: step.ms + offset }))];
    if (finalWorldbookEntries.length) {
        const names = finalWorldbookEntries.map(it => it.title || it.entry?.comment || it.id);
        const step = { stage: 'tool', engine: data.engine, ms: (data.took_ms || 0) + offset, summary: '命中世界书 · ' + names.join('、') };
        traceSteps.push(step);
        updateRetrievalProgress(step);
    }
    const wikiInfo = {
        timing: data.timing,
        engine: data.engine, fallback_note: data.fallback_note, trace_steps: traceSteps,
        characterLookups,
        wikiKey, wikiRevision: wiki?.revision, wikiRead: [...reader.read], wikiTitles: wikiPages.map(p => p.title),
        canonDraft: null, canonRevision: wiki?.canonRevision,
        wikiDraft: reader.draft({ ...data.wiki_draft, page_id: data.wiki_draft?.id }),
        memoryStatus: externalRecall ? '外部召回 · 本轮内置记忆暂停' : '',
    };
    if (memory) {
        const { key, stored, state } = memory;
        const currentChat = getContext()?.chat || [];
        const live = sessionState(currentChat, stored);
        if (live.through !== state.through || live.hash !== state.hash) { clear(); return true; }
        const update = sessionUpdate(data.session_update, state, currentChat, s => cleanMessage(s, cfg.stripTags), limit);
        const existing = state.priorItems.some(e => e.section === update?.section);
        const granted = reader.grants.get(sessionPageId);
        if (update && (!existing || granted === null || granted?.includes(update.section))) {
            const saved = await idbSetMeta(key, {
                enabled: true, revision: stored.revision + 1, history: [...state.history, update].slice(-100),
            }, { expectedRevision: stored.revision });
            if (signal.aborted || getContext()?.chatId !== chatIdAtStart || currentWikiKey(getContext(), cfg) !== wikiKey) return true;
            wikiInfo.memoryStatus = saved ? '本局已更新「' + update.section + '」· 第 ' + update.floor + ' 条消息' : '本局记忆保存失败或已在别处更新';
        }
    }
    const extra = [];
    if (!noCorpusPassThrough && carry.length && carryScope === carryKey(cfg)) {
        const local = isUsingLocalEngine(cfg);
        const server = getServerBase(cfg);
        // Zero explicitly disables the default cutoff. The engine still enforces its hard cap.
        const gate = timeline ? Math.min(historyLimit(cfg), limit || Infinity) : limit ?? maxOrder;
        const reads = await Promise.allSettled(carry.map(id => readOriginalScene(corpusId, id, gate, local, server, signal)));
        if (signal.aborted || currentChatId !== getContext()?.chatId) return true;
        if (carryScope !== carryKey(cfg) || normalizeMaxOrder(cfg.maxOrder) !== maxOrder ||
            wikiCorpus(cfg) !== corpusId || !cfg.enabled) { clear(); return true; }
        const terms = cfg.pov ? createEntityResolver(getActiveCorpusAliases(cfg)).expand(cfg.pov) : [];
        for (const [i, result] of reads.entries()) {
            const sc = result.value;
            if (!carriedNodes.has(carry[i]) || !sc?.text || sc.blocked || sc.node_id !== carry[i] ||
                (timeline && !(sc.order >= timeline.from)) ||
                (gate > 0 && sc.order != null && !(sc.order > 0 && sc.order <= gate))) continue;
            const text = [sc.text, ...(sc.characters || [])].join('\n').toLowerCase();
            extra.push({ ...sc, present: terms.some(t => text.includes(t.toLowerCase())) });
        }
        if (carry.some(id => carriedNodes.has(id) && !extra.some(s => s.node_id === id))) {
            if (typeof toastr !== 'undefined') toastr.warning('部分原幕无法读取或超出当前进度，已跳过。');
        }
        if (extra.length) {
            traceSteps.push({ stage: 'tool', ms: data.took_ms || 0, summary: '手选携带 · ' + extra.map(s => s.node_id).join('、') });
        }
    }
    if (!extra.length && !wikiPages.length && !finalWorldbookEntries.length && (data.skip || (!scenes.length && !chunks.length && !outlines.length && !data.guide))) {
        const emptySnap = {
            ...wikiInfo,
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
        const activeMeta = corporaMap.get(data.corpus_id || corpusId) || corpusMeta;
        const effectiveMaxOrder = limit !== undefined ? limit : maxOrder;
        const emptyBase = {
            retrievalId: nextRetrievalId(),
            corpusId: data.corpus_id || corpusId,
            query,
            maxOrder: effectiveMaxOrder,
            framing: getEffectiveFraming(activeMeta, cfg),
            dataForAssemble: { max_order: data.max_order, scenes: [] },
            wikiPages: [],
            worldbookEntries: [],
            basePromptText: '',
            baseHasContent: false,
            baseWorldbookCount: 0,
            baseScenes: [],
            baseCharacters: [],
            allowRunOnEmpty: !searchFailed && !data.fallback_note,
            snapshot: emptySnap,
        };
        console.debug(`[LoreCodex] skipped (${data.took_ms}ms): ${data.reason || 'no hit'}`);
        return await commitTurnResult({
            base: emptyBase,
            cfg,
            turnCtx,
            cacheHit: false,
            cacheKey,
            dataFallbackNote: Boolean(data.fallback_note) || searchFailed,
            carry,
            clear,
        });
    }

    const activeMeta = corporaMap.get(data.corpus_id || corpusId) || corpusMeta;
    const framing = getEffectiveFraming(activeMeta, cfg);
    const taggedCarry = extra.map((s) => ({ ...s, _lcSource: 'carry' }));
    const taggedRetrieved = (data.skip ? [] : scenes.filter(s => !extra.some(e => e.node_id === s.node_id)))
        .map((s) => ({ ...s, _lcSource: 'retrieved' }));
    const mergedScenes = [...taggedCarry, ...taggedRetrieved];
    const dataForAssemble = { ...(data.skip ? { max_order: data.max_order } : data), scenes: mergedScenes };
    const assembled = assembleUnifiedPrompt({
        framing,
        data: dataForAssemble,
        cfg,
        wikiPages,
        worldbookEntries: finalWorldbookEntries,
        escapeClosingXmlTag,
    });
    const promptText = assembled.text;

    const baseSnapshot = {
        ...wikiInfo,
        corpus_id: data.corpus_id || corpusId,
        corpus_name: data.corpus_name || activeMeta?.name || corpusId,
        skip: !assembled.hasContent,
        took_ms: data.took_ms,
        turns: data.turns,
        max_order: data.max_order,
        guide: data.skip ? '' : (data.guide || ''),
        scenes: mergedScenes,
        outlines: data.skip ? [] : outlines,
        worldbook_count: assembled.worldbookCount,
        librarian_memory: data.librarian_memory || null,
        run_id: data.run_id || '',
        prompt_chars: promptText.length,
    };

    const effectiveMaxOrder = limit !== undefined ? limit : maxOrder;
    const projectedBase = projectTurnSnapshot({
        requestId: '',
        retrievalId: '',
        chatId: chatIdAtStart || null,
        corpusId: data.corpus_id || corpusId,
        query,
        maxOrder: effectiveMaxOrder,
        scenes: mergedScenes,
        wikiPages,
        characterMetaMap: characterMetaMap instanceof Map ? characterMetaMap : new Map(),
    });
    const baseRecord = {
        retrievalId: nextRetrievalId(),
        corpusId: data.corpus_id || corpusId,
        query,
        maxOrder: effectiveMaxOrder,
        framing,
        dataForAssemble,
        wikiPages,
        worldbookEntries: finalWorldbookEntries,
        basePromptText: promptText,
        baseHasContent: assembled.hasContent,
        baseWorldbookCount: assembled.worldbookCount,
        baseScenes: projectedBase.scenes,
        baseCharacters: projectedBase.characters,
        allowRunOnEmpty: !searchFailed && !data.fallback_note,
        snapshot: baseSnapshot,
    };

    console.log(`[LoreCodex] Unified inject [${data.corpus_id}] ${mergedScenes.length} scenes, ${wikiPages.length} wiki, ${assembled.worldbookCount} worldbook (${data.took_ms}ms, turns=${data.turns})`, data.trace);
    return await commitTurnResult({
        base: baseRecord,
        cfg,
        turnCtx,
        cacheHit: false,
        cacheKey,
        dataFallbackNote: Boolean(data.fallback_note),
        carry,
        clear,
    });
}

/** 用户原话里明确要求引用原文时，按精确查原文处理。 */
const USER_QUOTE_RE = /原话|台词|原文|说过什么|那句|那句话|怎么说的|引文|还记得.*说|ta当时说|具体说了/;

function normalizeDepth(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1;
}

// An empty quiet prompt means every section opted out. null means leave the slot alone.
let pendingQuietPrompt = null;

function clearInjection(cfg) {
    pendingQuietPrompt = null;
    setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, normalizeDepth(cfg?.depth), false, extension_prompt_roles.SYSTEM);
}

function decisionMemoryActive() {
    return typeof globalThis.decisionMemoryInterceptor === 'function' && extension_settings.st_decision_memory?.enabled === true;
}

/**
 * 只用字面内容构造检索输入：最后一条用户消息（清理后）。
 * @returns {{ query: string, onDemand: string, sessionRecall: string[], externalRecall: boolean }}
 */
function buildRetrievalInput(chat, stripTags = '') {
    const lastUserMsg = (chat || []).filter(m => m && m.is_user && !m.is_system && m.mes).slice(-1)[0];
    const rawQ = lastUserMsg ? cleanMessage(lastUserMsg.mes, stripTags) : '';
    const query = rawQ.length <= 3500 ? rawQ : (rawQ.slice(0, 1200) + '\n…\n' + rawQ.slice(-2300));
    const onDemand = query && USER_QUOTE_RE.test(query) ? query : '';
    const sessionRecall = lastUserMsg ? extractSessionRecall(lastUserMsg.mes) : [];
    return { query, onDemand, sessionRecall, externalRecall: decisionMemoryActive() || /# 记忆召回|<recall\b/i.test(lastUserMsg?.mes || '') };
}

async function loadTurnWikiState(cfg, ctx, msgs, chatIdAtStart, externalRecall) {
    const wikiKey = currentWikiKey(ctx, cfg);
    const canUseWiki = wikiKey && cfg.retrievalMode !== 'low-cost';
    const sessionKey = canUseWiki && !externalRecall && ctx.chat === msgs && sessionStorageKey(wikiKey, chatIdAtStart);
    const canonKey = canUseWiki && canonStorageKey(wikiCorpus(cfg));
    const [stored, session, archive, adapted] = await Promise.all([
        canUseWiki ? idbGetMeta(wikiKey, null) : null, sessionKey ? idbGetMeta(sessionKey, null) : null,
        canonKey ? idbGetMeta(canonKey, null) : null,
        canUseWiki ? idbGetMeta(cardRoleKey(wikiKey), null) : null,
    ]);
    const memory = session?.enabled ? { key: sessionKey, stored: session, state: sessionState(msgs, session) } : null;
    const cardWiki = stored?.enabled && (stored.pages?.length || stored.allowDraft) ? stored : null;
    const maxOrder = chatTimeline(cfg) ? historyLimit(cfg) : normalizeMaxOrder(cfg.maxOrder);
    const roles = activeCardRoles(adapted, maxOrder);
    // People handed to the native lorebook must not be injected a second time from the shared original.
    const handed = new Set((adapted?.roles || []).filter(p => p.native).map(p => p.name));
    const canonProfiles = archive?.enabled ? archive.profiles.filter(p => !handed.has(p.name)) : [];
    const characterMetaMap = new Map();
    for (const r of roles) {
        characterMetaMap.set(r.id, { name: r.entityId || r.title, kind: 'adaptation' });
    }
    for (const profile of canonProfiles) {
        const page = canonPage(profile, { maxOrder });
        if (page) characterMetaMap.set(page.id, { name: profile.name, kind: 'canon' });
    }
    const wiki = memory || archive?.enabled || roles.length ? {
        ...cardWiki, pages: [...(cardWiki?.pages || []), ...roles], session: memory?.state.priorItems,
        adaptationRevision: roles.length || handed.size ? adapted.revision : undefined,
        canon: archive?.enabled ? canonProfiles : undefined, canonRevision: archive?.revision,
    } : cardWiki;
    return { wikiKey, wiki, memory, archive, characterMetaMap };
}

function getActiveCorpusAliases(cfg) {
    const corpusId = resolveActiveCorpusId(cfg);
    if (!corpusId) return {};
    const meta = corporaMap.get(corpusId);
    if (meta?.aliases && typeof meta.aliases === 'object') return meta.aliases;
    const cachedAgent = localAgentsCache.get(corpusId);
    if (cachedAgent?.aliases && typeof cachedAgent.aliases === 'object') return cachedAgent.aliases;
    return {};
}

function resolveTurnFloorMeta(ctx, msgs, generationType) {
    const hasRealChat = Array.isArray(ctx?.chat) && ctx.chat.length > 0 && msgs === ctx.chat;
    if (!hasRealChat) {
        return { userFloor: null, targetFloor: null, swipeId: null };
    }
    let userFloor = null;
    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && m.is_user && !m.is_system && m.mes) {
            userFloor = i;
            break;
        }
    }
    let targetFloor = null;
    let swipeId = null;
    if (generationType === 'swipe' || generationType === 'regenerate' || generationType === 'continue') {
        const lastIdx = msgs.length - 1;
        const lastMsg = lastIdx >= 0 ? msgs[lastIdx] : null;
        if (lastMsg && !lastMsg.is_user && !lastMsg.is_system) {
            targetFloor = lastIdx;
            if (Number.isSafeInteger(lastMsg.swipe_id) && lastMsg.swipe_id >= 0) {
                swipeId = lastMsg.swipe_id;
            }
        }
    }
    return { userFloor, targetFloor, swipeId };
}

let activeRetrievalAbort = null;
async function runLoreRetrieval(chat, signal, { fastRecallBundle = null, preloaded = null } = {}) {
    const timer = preloaded?.timer || startTurnTimer();
    const previous = lastInjectionSnapshot;
    const cfg = getSettings();
    if (!cfg.enabled) { clearInjection(cfg); return false; }
    const clear = () => clearInjection(cfg);
    try {
        const ctx = getContext();
        const chatIdAtStart = ctx?.chatId ?? '';
        // 读原始聊天记录：interceptor 传入的 chat 已套用仅作用于提示词的正则并拼入附件，内容和用户原话不一定一致。
        const msgs = preloaded?.msgs || (Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat : (Array.isArray(chat) ? chat : []));
        const { query, onDemand, sessionRecall, externalRecall } = preloaded?.input || buildRetrievalInput(msgs, cfg.stripTags);
        if (!query) { clear(); return false; }
        const recentChat = collectRecentChat(msgs, cfg.recentTurns, cfg.stripTags);
        const { wikiKey, wiki, memory, characterMetaMap } = preloaded?.wikiState || await loadTurnWikiState(cfg, ctx, msgs, chatIdAtStart, externalRecall);
        if (signal.aborted || currentWikiKey(getContext(), cfg) !== wikiKey || (getContext()?.chatId ?? '') !== chatIdAtStart) return true;
        const fastWbSig = Array.isArray(fastRecallBundle?.worldbookEntries)
            ? fastRecallBundle.worldbookEntries.map((e) => e.id).join(',')
            : '';
        const carry = preloaded?.carry || [];
        const turnCtx = preloaded?.turnCtx || {
            ctrl: null,
            signal,
            requestId: nextRequestId(),
            generationType: 'unknown',
            ...resolveTurnFloorMeta(ctx, msgs, 'unknown'),
            chatIdAtStart,
            wikiKey,
            corpusAtStart: wikiCorpus(cfg),
            maxOrderAtStart: normalizeMaxOrder(cfg.maxOrder),
            dataVersionAtStart: dataVersion,
        };
        const cacheKey = carry.length || turnCtx.manualReuse ? '' : retrievalCacheKey(cfg, msgs, recentChat, turnCtx.scope, [turnCtx.sourceRevision, memory?.state.hash, wiki?.session, externalRecall, fastWbSig]);
        const autoReuse = cfg.reuseOnReroll !== false && cacheKey && lastRetrievalCache?.key === cacheKey && !lastRetrievalCache.forceFresh;
        if (turnCtx.manualReuse || autoReuse) {
            console.log('[LoreCodex] Reused the previous retrieval', turnCtx.manualReuse ? 'manually' : 'automatically');
            return await commitTurnResult({
                base: lastRetrievalCache.base,
                cfg,
                turnCtx,
                cacheHit: true,
                cacheKey,
                dataFallbackNote: false,
                carry: [],
                clear,
            });
        }
        lastRetrievalCache = null;
        if (!retrievalProgress.el) startRetrievalProgress(cfg);
        const turns = memory ? collectRecentChat(msgs.slice(0, memory.state.through + 1), cfg.recentTurns, cfg.stripTags) : recentChat;
        return await runTreeRetrieval(cfg, ctx, turns, { query, onDemand, sessionRecall, externalRecall, clear, cacheKey, signal, chatIdAtStart, wikiKey, wiki, memory, characterMetaMap, fastRecallBundle, carry, timer, turnCtx });
    } catch (err) {
        if (signal.aborted) return false;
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
        return false;
    } finally {
        if (!signal.aborted && lastInjectionSnapshot && previous !== lastInjectionSnapshot) {
            timer.mark('finish');
            lastInjectionSnapshot.phases = timer.phases;
            renderLastPreview(cfg);
        }
        if (!signal.aborted) stopRetrievalProgress();
    }
}

const LORESENSE_DEFAULT_DEPTH = 3;
const LORESENSE_DEFAULT_MAX_CHARS = 0;
const LORESENSE_DEFAULT_MAX_ENTRIES = 0;
const LORESENSE_DEFAULT_TIMEOUT_MS = 0;
const LORESENSE_DEFAULT_THRESHOLD = 0.55;
const LORESENSE_DEFAULT_VIBE_FLOOR = 0.25;

function normalizeNonNegInt(val, fallback) {
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.floor(n);
}

function normalizeLoreSenseThreshold(val, fallback = LORESENSE_DEFAULT_THRESHOLD) {
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0 || n > 1) return fallback;
    return Number(n.toFixed(2));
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
        box.html('<div class="lorecodex-prog-sub">开启后，根据对话自动挑选世界书内容。</div>');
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
    const metaRight = `${Number(snap.tookMs) || 0}ms · ${({ decision: '决策语义', rerank: '重排精选', llm: '旁路模型', local: '纯本地' })[snap.modeUsed] || '自动'}`;

    const summaryBits = [];
    if (Number.isFinite(snap.activeGreenEntries)) summaryBits.push(`查看 ${snap.activeGreenEntries} 条`);
    if (snap.skillMetaCount > 0) summaryBits.push(`摘要 ${snap.skillMetaCount}/${snap.activeGreenEntries}`);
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
                <span class="lorecodex-muted" style="flex-shrink:0;">${metaRight}${snap.fallbackNote ? ' · 已回退' : ''}</span>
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

let loreSenseShelfOpen = false;
let loreSenseShelfRenderSeq = 0;

async function renderLoreSenseShelf() {
    const box = $('#lorecodex_loresense_shelf');
    if (!box || !box.length) return;
    const seq = ++loreSenseShelfRenderSeq;
    if (!loreSenseShelfOpen) {
        box.empty().attr('hidden', true).hide();
        return;
    }
    const prevScroll = box[0]?.scrollTop || 0;
    const prevOpen = new Map();
    box.find('details.lorecodex-ls-book[data-ls-book-id]').each(function () {
        prevOpen.set(this.dataset.lsBookId, this.open);
    });
    if (!box.children().length) {
        box.removeAttr('hidden').html('<div class="lorecodex-muted">正在读取当前启用的世界书…</div>').show();
    } else {
        box.removeAttr('hidden').show();
    }
    const books = await loadActiveStWorldbookBooks(getContext());
    if (seq !== loreSenseShelfRenderSeq || !loreSenseShelfOpen) return;
    if (!books.length) {
        box.html('<div class="lorecodex-muted">当前没有启用的世界书。</div>');
        return;
    }
    const unavailableReason = (entry) => {
        if (entry.disabled || entry.disable) return '已禁用';
        if (entry.constant) return '常驻条目由酒馆处理';
        if (!isLoreSenseSelectableEntry(entry)) return '外部索引条目';
        return '';
    };
    box.html(books.map((book) => {
        const all = Array.isArray(book.allEntries) ? book.allEntries : [];
        const selectable = all.filter(isLoreSenseSelectableEntry);
        const selected = book.selectedUids || new Set();
        const bookLabel = `${book.name || book.bookId} · 已选 ${selected.size}/${selectable.length}`;
        const isOpen = prevOpen.has(book.bookId) ? prevOpen.get(book.bookId) : true;
        const rows = all.map((entry) => {
            const uid = String(entry.uid ?? entry.id ?? '');
            const reason = unavailableReason(entry);
            const checked = !reason && selected.has(uid);
            return `<label class="lorecodex-ls-book-entry${reason ? ' is-blocked' : ''}">
                <input type="checkbox" data-ls-book-id="${escHtml(book.bookId)}" data-ls-entry-uid="${escHtml(uid)}" ${checked ? 'checked' : ''} ${reason ? 'disabled' : ''} />
                <span><strong>${escHtml(entry.title || entry.comment || uid)}</strong><small>${escHtml(reason || (entry.keys || []).slice(0, 4).join('、') || '无关键词')}</small></span>
            </label>`;
        }).join('');
        return `<details class="lorecodex-ls-book" data-ls-book-id="${escHtml(book.bookId)}"${isOpen ? ' open' : ''}><summary>${escHtml(bookLabel)} <button type="button" class="lorecodex-ghost-btn sm" data-ls-book-id="${escHtml(book.bookId)}" data-ls-book-action="select">全选</button> <button type="button" class="lorecodex-ghost-btn sm" data-ls-book-id="${escHtml(book.bookId)}" data-ls-book-action="clear">清空</button></summary><div class="lorecodex-ls-book-entries">${rows || '<div class="lorecodex-muted">没有可供 LoreSense 选择的条目。</div>'}</div></details>`;
    }).join(''));
    if (box[0]) box[0].scrollTop = prevScroll;
    box.find('button[data-ls-book-action]').on('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        const book = books.find((b) => b.bookId === this.dataset.lsBookId);
        if (!book) return;
        const cfg = getSettings();
        const selectable = (book.allEntries || []).filter(isLoreSenseSelectableEntry);
        cfg.loreSenseWorldbookSelection = {
            ...(cfg.loreSenseWorldbookSelection && typeof cfg.loreSenseWorldbookSelection === 'object' ? cfg.loreSenseWorldbookSelection : {}),
            [book.bookId]: this.dataset.lsBookAction === 'select'
                ? selectable.map((entry) => String(entry.uid ?? entry.id ?? ''))
                : [],
        };
        saveSettingsDebounced();
        lastRetrievalCache = null;
        clearLoreSenseSwipeCache?.();
        renderLoreSenseShelf();
        renderLoreSensePreview();
    });
    box.find('input[data-ls-book-id]').on('change', function () {
        const book = books.find((b) => b.bookId === this.dataset.lsBookId);
        if (!book) return;
        const cfg = getSettings();
        cfg.loreSenseWorldbookSelection = updateWorldbookSelection(
            cfg.loreSenseWorldbookSelection,
            book.bookId,
            this.dataset.lsEntryUid,
            this.checked,
            book.allEntries,
        );
        saveSettingsDebounced();
        lastRetrievalCache = null;
        clearLoreSenseSwipeCache?.();
        renderLoreSenseShelf();
        renderLoreSensePreview();
    });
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
    const selection = getSettings()?.loreSenseWorldbookSelection;
    for (const name of names) {
        try {
            const raw = await worldInfoMod.loadWorldInfo(name);
            if (!raw) continue;
            const parsed = parseLoreSenseWorldbook(raw, { bookId: `st:${name}`, bookName: name });
            const skillCacheKey = `loresense_skill_cache:${name}`;
            const cachedSkillMap = await idbGetMeta(skillCacheKey, {}).catch(() => ({}));
            const mergedEntries = typeof mergeCachedSkillMeta === 'function'
                ? mergeCachedSkillMeta(parsed.entries || [], cachedSkillMap, { skillV2: true })
                : (parsed.entries || []);
            const book = {
                name,
                bookId: `st:${name}`,
                skillCacheKey,
                cachedSkillMap: cachedSkillMap && typeof cachedSkillMap === 'object' ? cachedSkillMap : {},
                allEntries: mergedEntries.map((e) => ({ ...e, _bookSource: 'st' })),
            };
            books.push(applyWorldbookSelection(book, selection));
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

async function runLoreSenseWorldbook(chat, type, signal, { wiki = null, maxOrder = null, aliases = {}, deferInjection = false, forceFresh = false } = {}) {
    const cfg = getSettings();
    const wikiOnlyLocal = !cfg.loreSenseEnabled && deferInjection && Boolean(wiki);
    if (!cfg.loreSenseEnabled && !wikiOnlyLocal) {
        clearLoreSenseInjection();
        return null;
    }
    if (typeof runSemanticWorldbookSearch !== 'function') return null;

    const ctx = getContext();
    const chatId = String(ctx?.chatId || 'default');
    const entityResolver = typeof createEntityResolver === 'function' ? createEntityResolver(aliases) : null;
    const wikiEntries = (wiki && typeof wikiToLoreSenseEntries === 'function')
        ? wikiToLoreSenseEntries(wiki, { maxOrder, entityResolver })
        : [];

    try {
        const stEntries = cfg.loreSenseEnabled ? await loadActiveStWorldbookEntries(ctx) : [];
        if (signal.aborted) return null;
        const entries = [...stEntries, ...wikiEntries];
        if (!entries.length) {
            if (!wikiOnlyLocal) {
                clearLoreSenseInjection();
                lastLoreSenseSnapshot = { messageOnly: '未检测到激活的 ST 世界书' };
                renderLoreSensePreview();
            }
            return null;
        }

        const stateKey = `loresense_state:${chatId}`;
        const runtimeState = wikiOnlyLocal ? {} : await idbGetMeta(stateKey, {});
        if (signal.aborted) return null;
        const msgs = resolveRawMessagesForTurn(ctx, chat, type);

        const senseSteps = [];
        if (deferInjection) startRetrievalProgress(cfg);
        const result = await runSemanticWorldbookSearch({
            signal,
            onProgress: deferInjection ? step => {
                if (signal.aborted) return;
                senseSteps.push(step);
                updateRetrievalProgress(step);
            } : null,
            entries,
            chatMessages: msgs,
            runtimeState,
            config: {
                mode: wikiOnlyLocal ? 'local' : (cfg.loreSenseMode || 'auto'),
                decisionV2: true,
                singleQuestion: 'graded',
                decisionThreshold: normalizeLoreSenseThreshold(cfg.loreSenseThreshold, LORESENSE_DEFAULT_THRESHOLD),
                crossfire: cfg.loreSenseCrossfire !== false,
                compactSkill: true,
                aliases,
                vibeFloor: LORESENSE_DEFAULT_VIBE_FLOOR,
                timeoutMs: normalizeNonNegInt(cfg.loreSenseTimeoutMs, LORESENSE_DEFAULT_TIMEOUT_MS),
                bypassCache: !forceFresh && cfg.reuseOnReroll === false,
                refreshCache: forceFresh,
                decisionBase: cfg.decisionBase || '',
                decisionKeys: cfg.decisionKeys || '',
                decisionModel: cfg.decisionModel || '',
                rerankBase: cfg.rerankBase || '',
                rerankKey: cfg.rerankKey || '',
                rerankModel: cfg.rerankModel || '',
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
                aliases,
            },
        });

        // Guard against CHAT_CHANGED race: drop stale results if user switched chats while retrieval was in flight.
        if (signal.aborted || String(getContext()?.chatId || 'default') !== chatId) return null;

        if (!wikiOnlyLocal && result.nextRuntimeState) {
            await idbSetMeta(stateKey, result.nextRuntimeState).catch(() => {});
            if (signal.aborted) return null;
        }

        const fastRecall = typeof summarizeFastRecallForAgent === 'function'
            ? summarizeFastRecallForAgent(result)
            : null;

        const senseTrace = { senseSteps, senseMs: result.tookMs };
        if (wikiOnlyLocal) {
            return { ...senseTrace, worldbookEntries: [], fastRecall, formattedFallback: null, skipped: result.skipped };
        }

        const isStWorldbookItem = (item) => {
            const src = item?.entry?._bookSource || item?._bookSource || 'st';
            return src !== 'wiki' && src !== 'canon';
        };
        const stSelected = (result.selected || []).filter(isStWorldbookItem);
        const stPinned = (result.pinned || []).filter(isStWorldbookItem);
        const stDropped = (result.dropped || []).filter(isStWorldbookItem);
        const bookNames = new Set(stEntries.map((e) => e.bookName).filter(Boolean));
        const multiBook = bookNames.size > 1;

        if (result.skipped || (!stSelected.length && !stPinned.length)) {
            clearLoreSenseInjection();
            lastLoreSenseSnapshot = {
                skipped: true,
                reason: result.reason || '本轮无新触发条目',
                modeUsed: result.modeUsed,
                tookMs: result.tookMs,
                reused: Boolean(result.reused),
                activeGreenEntries: stEntries.filter((e) => !e.disabled && !e.disable && !e.constant).length,
                skillMetaCount: result.trace?.skillMetaCount ?? 0,
                excludedCount: result.trace?.excludedCount ?? 0,
                fallbackNote: result.trace?.fallbackNote || '',
                injectedCount: 0,
                totalChars: 0,
                selected: [],
                overflowed: [],
                dropped: stDropped.map((it) => summarizeLoreSenseItem(it, { multiBook })),
            };
            renderLoreSensePreview();
            return { ...senseTrace, worldbookEntries: [], fastRecall, formattedFallback: null, skipped: true };
        }

        const maxTotalChars = normalizeNonNegInt(cfg.loreSenseMaxChars, LORESENSE_DEFAULT_MAX_CHARS);
        const maxEntries = normalizeNonNegInt(cfg.loreSenseMaxEntries, LORESENSE_DEFAULT_MAX_ENTRIES);
        const packed = packWorldbookEntries({
            pinned: stPinned,
            selected: stSelected,
            maxTotalChars,
            maxEntries,
            includeConstantInInjection: 'local',
        });
        const formatted = formatLoreSensePayload(packed.injectedEntries, {
            xmlTag: LORESENSE_PROMPT_TAG,
            defaultDepth: LORESENSE_DEFAULT_DEPTH,
        });
        if (!deferInjection) {
            if (formatted.text) {
                loreSenseHadInjection = true;
                setExtensionPrompt(LORESENSE_PROMPT_TAG, formatted.text, extension_prompt_types.IN_CHAT, formatted.depth, false, extension_prompt_roles.SYSTEM);
            } else {
                clearLoreSenseInjection();
            }
        }
        lastLoreSenseSnapshot = {
            skipped: false,
            reason: result.reason || '',
            modeUsed: result.modeUsed,
            tookMs: result.tookMs,
            reused: Boolean(result.reused),
            activeGreenEntries: stEntries.filter((e) => !e.disabled && !e.disable && !e.constant).length,
            skillMetaCount: result.trace?.skillMetaCount ?? 0,
            excludedCount: result.trace?.excludedCount ?? 0,
            fallbackNote: result.trace?.fallbackNote || '',
            injectedCount: packed.injectedEntries.length,
            totalChars: packed.totalChars,
            selected: stSelected.map((it) => summarizeLoreSenseItem(it, { multiBook })),
            overflowed: (packed.overflowedEntries || []).map((it) => summarizeLoreSenseItem(it, { multiBook })),
            dropped: stDropped.map((it) => summarizeLoreSenseItem(it, { multiBook })),
        };
        renderLoreSensePreview();
        console.log(
            `[LoreCodex/LoreSense] Selected ${lastLoreSenseSnapshot.selected.length}/${lastLoreSenseSnapshot.activeGreenEntries} worldbook entries (${result.tookMs}ms, mode=${result.modeUsed}${result.reused ? ', cached' : ''}${deferInjection ? ', deferred->agent' : ''})`,
            lastLoreSenseSnapshot,
        );
        return {
            ...senseTrace, worldbookEntries: packed.injectedEntries,
            fastRecall,
            formattedFallback: formatted,
            skipped: false,
        };
    } catch (err) {
        if (signal.aborted) return null;
        console.warn('[LoreCodex/LoreSense]', err);
        if (!wikiOnlyLocal) {
            clearLoreSenseInjection();
            lastLoreSenseSnapshot = { messageOnly: `检索异常已清空: ${err?.message || '未知错误'}`, error: true };
            renderLoreSensePreview();
        }
        return null;
    }
}

// ST generate_interceptor（见 manifest.json）：在用户消息写入之后、提示词组装之前执行，dry run 不会调用。
const corpusResearch = new Map();
const checkedCanonNames = new Map();

async function openCorpusResearch(corpus, cfg, stored) {
    const canonKey = canonStorageKey(corpus);
    if (!canonKey) return {};
    const archive = stored || await idbGetMeta(canonKey, { revision: 0, enabled: false, profiles: [] });
    const maxOrder = normalizeMaxOrder(cfg.maxOrder);
    const local = isUsingLocalEngine(cfg);
    const server = getServerBase(cfg);
    const cached = corpusResearch.get(corpus);
    if (cached && cached.archive.revision === archive.revision && cached.maxOrder === maxOrder &&
        cached.local === local && cached.server === server) return cached.ready;

    // Share idle queues and concurrent opens too, so editor and chat serialize their writes.
    const ready = createCorpusResearch(corpus, canonKey, archive, maxOrder, local, server);
    corpusResearch.set(corpus, { archive, maxOrder, local, server, ready });
    try {
        return await ready;
    } catch (error) {
        if (corpusResearch.get(corpus)?.ready === ready) corpusResearch.delete(corpus);
        throw error;
    }
}

async function createCorpusResearch(corpus, canonKey, archive, maxOrder, local, server) {
    const { openResearchJob, openBatchResearchQueue, draftWriter } = await import('./canon_jobs.js');
    let research = await openResearchJob({
        key: 'research:' + canonKey, maxOrder, load: idbGetMeta, save: idbSetMeta,
        onStopped: draftWriter(archive, canonKey, idbSetMeta),
        draftFor: name => archive.drafts?.find(p => p.name === name),
        request: async (state, signal) => {
            const current = getSettings();
            if (wikiCorpus(current) !== corpus || isUsingLocalEngine(current) !== local ||
                (!local && getServerBase(current) !== server) || normalizeMaxOrder(current.maxOrder) !== state.maxOrder) {
                throw new Error('书库、引擎或剧情进度已切换，研究已暂停。');
            }
            const result = await executeTreeSearchRequest(current, {
                corpus, query: state.name, canonResearch: state, disableMemoryWrite: true,
                maxOrder: state.maxOrder ?? undefined, apiConfig: buildApiConfig(current),
            }, { signal });
            return result?.canon_progress;
        },
    });
    const batchQueue = await openBatchResearchQueue({
        key: 'canon_queue:' + JSON.stringify(corpus), job: research, load: idbGetMeta, save: idbSetMeta,
        getPrior: name => archive.profiles.find(p => p.name === name),
    });
    // Reopened dialogs share the active queue's draft identities and job between requests.
    if (batchQueue) {
        if (batchEditors.has(batchQueue)) ({ archive, research } = batchEditors.get(batchQueue));
        else batchEditors.set(batchQueue, { archive, research });
    }
    return { archive, research, batchQueue };
}

async function queueMissingCanon(cfg, corpus, archive, query, fastRecall) {
    const aliases = localAgentsCache.get(corpus)?.config?.aliases || getActiveCorpusAliases(cfg);
    const entityResolver = createEntityResolver(aliases);
    const mentioned = [...(fastRecall?.mentionedEntities || []), ...entityResolver.findMentionedEntityIds(query)];
    if (!checkedCanonNames.has(corpus)) checkedCanonNames.set(corpus, new Set());
    const checked = checkedCanonNames.get(corpus);
    const fresh = mentioned.filter(name => !checked.has(entityResolver.resolveId(name)));
    if (!fresh.length) return;

    const { batchQueue } = await openCorpusResearch(corpus, cfg, archive);
    const queued = archive.queue?.items || archive.queue || [];
    const missing = detectMissingCanonEntities({
        mentionedEntities: fresh, entityResolver, canonProfiles: archive.profiles,
        queuedNames: [...queued, ...batchQueue.getState().items].map(item => item.name ?? item),
    });
    if (missing.length) await batchQueue.enqueue(missing);
    for (const name of fresh) checked.add(entityResolver.resolveId(name));
    if (missing.length && cfg.autoQueueMissingCanon === 'auto') {
        let running;
        const unsubscribe = batchQueue.subscribe((_, active) => { running = active; });
        unsubscribe();
        if (!running) await batchQueue.start(batchQueue.getState()?.options || { mode: 'create' });
    }
}

function isAutoRewrite(ctx, type) {
    if (type !== 'swipe' && type !== 'normal') return false;
    const prompts = ctx?.extensionPrompts ?? {};
    for (const key of Object.keys(prompts)) {
        const match = /^auto_rewrite_(.+)_draft$/.exec(key);
        if (match && Object.hasOwn(prompts, `auto_rewrite_${match[1]}_feedback`)) return true;
    }
    // Older hosts append temporary feedback, possibly followed by tool messages.
    const messages = ctx?.chat;
    if (type !== 'normal' || !Array.isArray(messages)) return false;
    const i = messages.findLastIndex(m => m?.is_user);
    const temp = messages[i]?.extra?.auto_rewrite_temporary;
    return i > 0 && Boolean(temp?.id) && temp.sourceIndex === i - 1;
}

globalThis.loreCodexGenerateInterceptor = async function (chat, _contextSize, _abort, type) {
    if (type === 'quiet') {
        const cfg = getSettings();
        if (!cfg.enabled) {
            clearInjection(cfg);
            return;
        }
        const pending = pendingQuietPrompt;
        if (pending) {
            pendingQuietPrompt = null;
            const sameChat = (getContext()?.chatId ?? '') === pending.chatId;
            setExtensionPrompt(PROMPT_TAG, sameChat ? pending.text : '', extension_prompt_types.IN_CHAT, pending.depth, false, extension_prompt_roles.SYSTEM);
        }
        return;
    }
    // Keep the existing injection and leave one-shot reuse for the next real turn.
    if (isAutoRewrite(getContext(), type)) return;
    const timer = startTurnTimer();
    // Unified pipeline owns the same generation. Late completions must not clear a newer prompt.
    activeRetrievalAbort?.abort();
    const ctrl = new AbortController();
    activeRetrievalAbort = ctrl;
    ctrl.signal.addEventListener('abort', stopRetrievalProgress, { once: true });
    try {
        const cfg = getSettings();
        if (!cfg.enabled) {
            clearInjection(cfg);
            await runLoreSenseWorldbook(chat, type, ctrl.signal, {
                aliases: getActiveCorpusAliases(cfg),
                deferInjection: false,
            });
            return;
        }
        const ctx = getContext();
        const chatIdAtStart = ctx?.chatId ?? '';
        const generationType = typeof type === 'string' && type.trim() ? type.trim() : 'unknown';
        const msgs = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat : (Array.isArray(chat) ? chat : []);
        const floorMeta = resolveTurnFloorMeta(ctx, msgs, generationType);
        const requestId = nextRequestId();
        const dataVersionAtStart = dataVersion;
        const scope = retrievalScope(cfg, ctx);
        const input = buildRetrievalInput(msgs, cfg.stripTags);
        const carry = carryScope === carryKey(cfg) ? [...carriedNodes.keys()] : [];
        const wikiState = input.query
            ? await loadTurnWikiState(cfg, ctx, msgs, chatIdAtStart, input.externalRecall)
            : { wikiKey: '', wiki: null, memory: null, archive: null, characterMetaMap: new Map() };
        if (ctrl.signal.aborted) return;

        const { wiki, archive } = wikiState;
        const sourceRevision = JSON.stringify([wiki?.revision, wiki?.adaptationRevision, archive?.contentRevision ?? wiki?.canonRevision]);
        let manualReuse = '';
        if (input.query && lastRetrievalCache?.reuseMode) {
            if (!carry.length && !reuseUnavailable(cfg) && lastRetrievalCache.sourceRevision === sourceRevision) {
                manualReuse = lastRetrievalCache.reuseMode;
            }
            if (manualReuse !== 'hold') lastRetrievalCache.reuseMode = '';
            renderReuse(cfg);
            if (!manualReuse) toastr.info('资料或设置已变化，本轮恢复正常检索');
        }

        // Stage 1: Unified LoreSense fast recall across ST worldbooks, card Wiki, and canon profiles.
        timer.mark('prepare');
        const fastRecallBundle = manualReuse ? null : await runLoreSenseWorldbook(chat, type, ctrl.signal, {
            forceFresh: lastRetrievalCache?.forceFresh,
            wiki: wikiState.wiki,
            maxOrder: chatTimeline(cfg) ? historyLimit(cfg) : normalizeMaxOrder(cfg.maxOrder),
            aliases: getActiveCorpusAliases(cfg),
            deferInjection: true,
        });
        if (ctrl.signal.aborted) return;

        // Stage 2: Tree Agent unified decision + single prompt assembly.
        if (!manualReuse) timer.mark('world');
        const turnCtx = {
            ctrl,
            signal: ctrl.signal,
            requestId,
            generationType,
            ...floorMeta,
            chatIdAtStart,
            scope, sourceRevision, manualReuse, query: input.query,
            wikiKey: wikiState.wikiKey,
            corpusAtStart: wikiCorpus(cfg),
            maxOrderAtStart: normalizeMaxOrder(cfg.maxOrder),
            dataVersionAtStart,
        };
        const agentOk = await runLoreRetrieval(chat, ctrl.signal, {
            fastRecallBundle,
            preloaded: { msgs, input, wikiState, carry, timer, turnCtx },
        }).catch((e) => {
            console.warn('[LoreCodex]', e);
            return false;
        });

        // Graceful fallback: if Tree Agent failed/skipped due to empty query or network error while LoreSense succeeded, inject worldbook fallback.
        if (!agentOk && !ctrl.signal.aborted && fastRecallBundle?.formattedFallback?.text) {
            const liveCfg = getSettings();
            const liveChatId = getContext()?.chatId ?? '';
            if (liveCfg.enabled
                && liveChatId === chatIdAtStart
                && wikiCorpus(liveCfg) === turnCtx.corpusAtStart
                && normalizeMaxOrder(liveCfg.maxOrder) === turnCtx.maxOrderAtStart) {
                loreSenseHadInjection = true;
                setExtensionPrompt(
                    LORESENSE_PROMPT_TAG,
                    fastRecallBundle.formattedFallback.text,
                    extension_prompt_types.IN_CHAT,
                    fastRecallBundle.formattedFallback.depth,
                    false,
                    extension_prompt_roles.SYSTEM,
                );
            }
        }

        if (!manualReuse && !ctrl.signal.aborted && wikiState.archive?.enabled &&
            (cfg.autoQueueMissingCanon === 'queue' || cfg.autoQueueMissingCanon === 'auto')) {
            const corpus = wikiCorpus(cfg);
            if (corpus) setTimeout(() => {
                if (wikiCorpus(cfg) !== corpus || cfg.autoQueueMissingCanon === 'off') return;
                void queueMissingCanon(cfg, corpus, wikiState.archive, input.query, fastRecallBundle?.fastRecall).catch(() => {});
            }, 0);
        }
    } finally {
        if (activeRetrievalAbort === ctrl) {
            stopRetrievalProgress();
            activeRetrievalAbort = null;
        }
    }
};
// 仅供离线测试（scripts/verify_st_extension.mjs）在不挂载设置面板时加载书库。
globalThis.__loreCodexTestHooks = {
    getLastTiming: () => lastInjectionSnapshot?.phases,
    showHistory: picker => showHistory(picker, getSettings()),
    updateCarry: msg => updateCarry(getSettings(), msg),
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
            recentTurns: Math.max(1, Number(cfg.recentTurns) || 2),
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
        renderCarry(cfg);
        $('#lorecodex_enabled').prop('checked', Boolean(cfg.enabled));
        $('#lorecodex_loresense_enabled').prop('checked', Boolean(cfg.loreSenseEnabled));
        const validLsModes = new Set(['auto', 'decision', 'local']);
        $('#lorecodex_missing_canon').val(['queue', 'auto'].includes(cfg.autoQueueMissingCanon) ? cfg.autoQueueMissingCanon : 'off');
        $('#lorecodex_loresense_mode').val(validLsModes.has(cfg.loreSenseMode) ? cfg.loreSenseMode : 'auto');
        $('#lorecodex_loresense_max_chars').val(normalizeNonNegInt(cfg.loreSenseMaxChars, LORESENSE_DEFAULT_MAX_CHARS));
        $('#lorecodex_loresense_max_entries').val(normalizeNonNegInt(cfg.loreSenseMaxEntries, LORESENSE_DEFAULT_MAX_ENTRIES));
        $('#lorecodex_loresense_threshold').val(normalizeLoreSenseThreshold(cfg.loreSenseThreshold, LORESENSE_DEFAULT_THRESHOLD));
        $('#lorecodex_loresense_crossfire').prop('checked', cfg.loreSenseCrossfire !== false);
        $('#lorecodex_corpus').val(cfg.corpus || '');
        const needsApi = !String(cfg.chatBase || '').trim() || (isUsingLocalEngine(cfg) && !String(cfg.chatKey || '').trim());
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
        renderTimeline(cfg);
        const sel = $('#lorecodex_corpus').empty();
        const entries = [...corporaMap.values()];
        if (!entries.length) {
            const label = isExplicitNoCorpus(cfg) ? '（不使用书库 · 仅世界书/处理器）' : (cfg.corpus || '（暂无书库，点下方打开大面板导入）');
            sel.append(`<option value="${escHtml(cfg.corpus || '')}">${escHtml(label)}</option>`);
        } else {
            for (const c of entries) {
                sel.append(`<option value="${escHtml(c.id)}">${escHtml(c.name)} (${Number(c.stats?.arcs) || 0}卷)</option>`);
            }
            sel.append(`<option value="${NO_CORPUS_ID}">（不使用书库 · 仅世界书/处理器）</option>`);
            if (isExplicitNoCorpus(cfg)) sel.val(NO_CORPUS_ID);
            else if (cfg.corpus && corporaMap.has(cfg.corpus)) sel.val(cfg.corpus);
        }
        renderStaticLlmWidget();
        updateBindingButton();
    };

    const syncActiveCharBindingFields = ({ maxOrder = false, pov = false } = {}) => {
        const charKey = getActiveCharKey();
        const b = charKey ? cfg.charBindings?.[charKey] : null;
        if (!b || b.corpus !== cfg.corpus) return;
        if (maxOrder) b.maxOrder = normalizeMaxOrder(cfg.maxOrder);
        if (pov) b.pov = cfg.pov || '';
    };

    let unboundBaseline = null;
    const applyActiveCharBinding = ({ persist = true } = {}) => {
        const charKey = getActiveCharKey();
        const b = charKey ? cfg.charBindings?.[charKey] : null;
        if (b) {
            if (!unboundBaseline) {
                unboundBaseline = { corpus: cfg.corpus, maxOrder: normalizeMaxOrder(cfg.maxOrder), pov: cfg.pov || '' };
            }
            if (b.corpus !== undefined && (b.corpus === NO_CORPUS_ID || !corporaMap.size || corporaMap.has(b.corpus))) {
                cfg.corpus = b.corpus;
            }
            if (b.maxOrder !== undefined) cfg.maxOrder = normalizeMaxOrder(b.maxOrder);
            if (b.pov !== undefined) cfg.pov = b.pov;
            if (persist) saveSettingsDebounced();
            return true;
        }
        if (unboundBaseline) {
            // Restore pre-binding defaults so a bound character's corpus/gate does not leak into unbound characters.
            cfg.corpus = unboundBaseline.corpus;
            cfg.maxOrder = unboundBaseline.maxOrder;
            cfg.pov = unboundBaseline.pov;
            unboundBaseline = null;
            if (persist) saveSettingsDebounced();
            return true;
        }
        return false;
    };

    eventSource.on(event_types.CHAT_CHANGED, () => {
        dataVersion++;
        carriedNodes.clear();
        renderCarry(cfg);
        document.getElementById('lorecodex_wiki_dialog')?.close();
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
        if (applyActiveCharBinding()) {
            syncUiFromCfg();
            renderStaticLlmWidget();
        }
        updateBindingButton();
    });

    if (event_types.WORLDINFO_UPDATED) eventSource.on(event_types.WORLDINFO_UPDATED, () => {
        if (!cfg.loreSenseEnabled) return;
        lastRetrievalCache = null;
        renderReuse(cfg);
    });

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorecodex',
        returns: 'LoreCodex 检索开关状态',
        callback: (_args, value) => {
            const v = String(value || '').trim().toLowerCase();
            if (v === 'on' || v === '1' || v === 'true') cfg.enabled = true;
            else if (v === 'off' || v === '0' || v === 'false') cfg.enabled = false;
            else cfg.enabled = !cfg.enabled;
            if (!cfg.enabled) clearInjection(cfg);
            saveSettingsDebounced();
            $('#lorecodex_enabled').prop('checked', cfg.enabled);
            renderReuse(cfg);
            toastr.info(`LoreCodex 树检索：${cfg.enabled ? '已开启' : '已关闭'}`);
            return cfg.enabled ? 'on' : 'off';
        },
        helpString: 'LoreCodex 检索开关：/lorecodex on|off（不带参数切换）',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorereuse',
        returns: '检索复用状态（on / hold / off）',
        callback: (_args, value) => {
            const action = String(value || '').trim().toLowerCase();
            if (action === 'off') return setReuseMode(cfg, '');
            if (lastRetrievalCache?.reuseMode === 'hold') return 'hold';
            return setReuseMode(cfg, action === 'hold' ? 'hold' : 'once');
        },
        helpString: '/lorereuse 复用一次，/lorereuse hold 持续复用，/lorereuse off 取消。',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorecorpus',
        returns: '当前挂载语料 ID',
        callback: async (_args, value) => {
            const id = String(value || '').trim();
            if (!id) return cfg.corpus || serverDefaultCorpus || '';
            cfg.corpus = id;
            renderCarry(cfg);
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
            syncActiveCharBindingFields({ maxOrder: true });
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
            syncActiveCharBindingFields({ pov: true });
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
            applySharedApiConfig(cfg, localCfg, { overwrite: true });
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
                    <details class="lorecodex-resources lorecodex-adv">
                        <summary><strong>手动时间线</strong> · <span id="lorecodex_timeline_status" role="status"></span></summary>
                        <div class="lorecodex-muted">仅对这段聊天和当前书库生效。按目录序数查找原文，包含两端，仍遵守防剧透上限。</div>
                        <div class="lorecodex-row">
                            <input class="text_pole" id="lorecodex_timeline_from" aria-label="起始序数" type="number" min="1" placeholder="起始序" style="flex:1;min-width:0;">
                            <span>至</span>
                            <input class="text_pole" id="lorecodex_timeline_to" aria-label="结束序数" type="number" min="1" placeholder="结束序" style="flex:1;min-width:0;">
                            <button type="button" id="lorecodex_timeline_apply" class="lorecodex-ghost-btn sm">应用</button>
                            <button type="button" id="lorecodex_timeline_clear" class="lorecodex-ghost-btn sm">解除</button>
                        </div>
                    </details>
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
                    <span>未配置旁路模型，将按配置使用决策、重排或纯本地检索</span>
                    <button type="button" id="lorecodex_go_api" class="lorecodex-ghost-btn sm">去配置</button>
                </div>

                <div class="lorecodex-sec lorecodex-resources">
                    <div class="lorecodex-conn-bar">
                        <label class="lorecodex-switch">
                            <input id="lorecodex_reuse_hold" type="checkbox" aria-describedby="lorecodex_reuse_status" disabled />
                            <span class="lorecodex-switch-track"></span>
                            <span class="lorecodex-switch-label">持续复用</span>
                        </label>
                        <button type="button" id="lorecodex_reuse" class="lorecodex-ghost-btn" aria-describedby="lorecodex_reuse_status" disabled>下次复用</button>
                    </div>
                    <span id="lorecodex_reuse_status" role="status" class="lorecodex-muted"></span>
                    <div id="lorecodex_carry" style="display:none">
                        <div class="lorecodex-conn-bar"><span role="status"></span>
                            <button type="button" class="lorecodex-ghost-btn sm">清空选择</button></div>
                        <ul></ul>
                    </div>
                    <details id="lorecodex_history">
                        <summary><strong>从历史记录选原文</strong></summary>
                        <div class="lorecodex-muted">点开之前的消息，勾选想让角色想起的片段。勾好后直接聊天，只用一次。</div>
                        <section aria-label="当前书库的历史记录"></section>
                    </details>
                    <div class="lorecodex-conn-bar">
                        <div><strong>原作人物图鉴</strong><div class="lorecodex-muted">同一书库的角色卡共享</div></div>
                        <button type="button" id="lorecodex_canon_open" data-resource="canon" class="lorecodex-ghost-btn">打开图鉴</button>
                    </div>
                    <details class="lorecodex-adv">
                        <summary>配置教程 · 如何检索原文？</summary>
                        <div class="lorecodex-muted"><strong>不建议开启「本卡 Wiki」和「世界书智能感知」。</strong> 前者可能重复注入人设，后者可能漏掉作者设定的触发内容。保留酒馆原生世界书即可。</div>
                        <div class="lorecodex-muted">同人改编可在「原作人物图鉴」打开已保存的人物，点「本卡适配」，按需勾选世界观和人物范例。审核保存后仅在当前卡与书库的单人深度多轮检索中使用。上述两项保持关闭即可。</div>
                        <div class="lorecodex-muted">首次使用只需启用 LoreCodex，选好已建目录的原作书库，保留「深度多轮翻树」。无需导入角色卡或改动原世界书。</div>
                        <div class="lorecodex-muted"><strong>以前开过本卡 Wiki？</strong> 在「高级选项 → 本卡 Wiki」打开 Wiki，展开「读取与改稿权限」，取消勾选「允许多轮 Agent 读取本卡 Wiki」，点击「保存本卡 Wiki」。已有页面会保留。</div>
                        <div class="lorecodex-muted"><strong>也不需要其他资料？</strong> 按需关闭以下功能。</div>
                        <ul class="lorecodex-muted">
                            <li>打开图鉴，关闭「允许 Agent 读取图鉴」。同一书库的所有角色卡都会受影响。将下方「高级选项 → 聊天建档」设为「关闭」。</li>
                            <li>如启用过本卡适配，在图鉴中逐个打开标有「本卡适配已启用」的人物，点击「本卡适配 → 停用并保留」。</li>
                            <li>在「高级选项」中查看便签，点击「停用并保留摘录」。若显示「开启本局记忆」，保持原样。</li>
                            <li>在「高级选项」中关闭「世界书智能感知」，保留顶部的「启用」。酒馆自身仍可加载世界书。</li>
                        </ul>
                        <div class="lorecodex-muted"><strong>验证</strong> 发一条新消息，询问已读剧情中的具体台词，展开「命中」查看场景。关闭 Wiki 后仍可能附带记忆导读或大纲，目前没有只发送逐字原文的开关。</div>
                    </details>
                    <details class="lorecodex-adv">
                        <summary>高级选项</summary>
                        <div class="lorecodex-muted"><strong>本卡 Wiki 和世界书智能感知目前效果不稳定，建议保持关闭。</strong> 这两项默认关闭，收起此栏不会停用已开启的功能。原著检索和人物图鉴都不需要开启这两项。</div>
                        <div class="lorecodex-conn-bar">
                            <div><strong>本卡 Wiki</strong><div class="lorecodex-muted">仅本卡和当前书库可用</div></div>
                            <button type="button" id="lorecodex_wiki_open" data-resource="wiki" class="lorecodex-ghost-btn">打开 Wiki</button>
                        </div>
                        <div class="lorecodex-conn-bar">
                            <div><strong>本局记忆便签</strong><div class="lorecodex-muted">仅当前聊天可用</div></div>
                            <button type="button" id="lorecodex_memory_open" data-resource="memory" class="lorecodex-ghost-btn">查看便签</button>
                        </div>
                        <label class="lorecodex-conn-bar">聊天建档
                            <select id="lorecodex_missing_canon" class="text_pole" style="flex:1;min-width:0;">
                                <option value="off">关闭（默认）</option>
                                <option value="queue">先记下名字</option>
                                <option value="auto">自动在后台建档</option>
                            </select>
                        </label>
                        <div class="lorecodex-muted">聊天中遇到没有档案的人物时，按这里的选择处理。</div>
                        <div id="lorecodex_loresense_box" class="lorecodex-sec">
                            <div class="lorecodex-conn-bar">
                                <span class="lorecodex-prog-title">世界书智能感知</span>
                                <label class="lorecodex-switch" title="根据对话挑选相关的世界书内容">
                                    <input id="lorecodex_loresense_enabled" type="checkbox" ${cfg.loreSenseEnabled ? 'checked' : ''} />
                                    <span class="lorecodex-switch-track"></span>
                                    <span class="lorecodex-switch-label">启用</span>
                                </label>
                            </div>
                            <div id="lorecodex_loresense_status"></div>
                            <div class="lorecodex-row" style="justify-content:flex-end;margin-top:5px;">
                                <button type="button" id="lorecodex_loresense_shelf_toggle" class="lorecodex-ghost-btn sm">选择世界书条目</button>
                            </div>
                            <div id="lorecodex_loresense_shelf" class="lorecodex-ls-shelf" hidden></div>
                            <details class="lorecodex-adv">
                                <summary>感知模式与上限</summary>
                                <div class="lorecodex-row">
                                    <select id="lorecodex_loresense_mode" aria-label="感知模式" class="text_pole" style="flex:1;min-width:0;">
                                        <option value="auto">自动（决策 → 重排 → 旁路 → 本地）</option>
                                        <option value="decision">智能语义精选</option>
                                        <option value="local">纯本地（不调 API）</option>
                                    </select>
                                    <button type="button" id="lorecodex_loresense_build_skill" class="lorecodex-ghost-btn sm" title="调用 API 为已启用的世界书补充摘要，不修改原文件">建立世界书摘要</button>
                                </div>
                                <div class="lorecodex-ls-limits">
                                    <label class="lorecodex-ls-limit-field" title="每轮最多使用多少字，不截断单条正文（0 = 不限）">
                                        <span>字数上限</span>
                                        <input id="lorecodex_loresense_max_chars" type="number" min="0" step="1000" class="text_pole" placeholder="0=不限" />
                                    </label>
                                    <label class="lorecodex-ls-limit-field" title="每轮最多使用多少条（0 = 不限）">
                                        <span>条数上限</span>
                                        <input id="lorecodex_loresense_max_entries" type="number" min="0" step="1" class="text_pole" placeholder="0=不限" />
                                    </label>
                                    <label class="lorecodex-ls-limit-field" title="决策模型语义触发阈值（0~1，搭配同场交火推荐 0.55~0.60）">
                                        <span>触发阈值</span>
                                        <input id="lorecodex_loresense_threshold" type="number" min="0" max="1" step="0.05" class="text_pole" placeholder="0.55" />
                                    </label>
                                </div>
                                <label class="lorecodex-row" style="gap:6px;align-items:center;margin-top:4px;cursor:pointer;" title="条目超过单批（16条）时，将初筛高分候选汇合进同一批再打一次分，显著减少误触">
                                    <input id="lorecodex_loresense_crossfire" type="checkbox" ${cfg.loreSenseCrossfire !== false ? 'checked' : ''} />
                                    <span>二阶段同场交火精筛</span>
                                </label>
                                <div class="lorecodex-muted">每轮上限填 0 表示不限。</div>
                            </details>
                        </div>
                    </details>
                    <details id="lorecodex_processors_box" class="lorecodex-adv" style="display:none;">
                        <summary id="lorecodex_processors_summary">第三方处理器</summary>
                        <div class="lorecodex-muted">已注册的伴随扩展默认启用，可将本轮允许注入的原幕片段与人物资料传入该扩展及其辅助模型，可随时在此手动关闭（注意：同页扩展共享浏览器运行环境，此开关仅控制 LoreCodex 是否主动传参，并非安全沙箱）。</div>
                        <div id="lorecodex_processors_list"></div>
                    </details>
                </div>

                <div id="lorecodex_last_preview" class="lorecodex-sec"></div>

                <div class="lorecodex-cta-wrap">
                    <button type="button" id="lorecodex_open_ui" class="lorecodex-btn-primary">打开 LoreCodex 大面板</button>
                </div>
            </div>
        </div>
    </div>`;

    $('#extensions_settings2').append(html);
    $('.lorecodex-resources [data-resource]').on('click', async (event, initialName) => {
        const initialTab = event.currentTarget.dataset.resource;
        const ctx = getContext();
        const key = currentWikiKey(ctx, cfg);
        const corpus = wikiCorpus(cfg);
        if (initialTab === 'canon' && !corpus) return toastr.warning('请先选择书库。');
        if (initialTab !== 'canon' && !key) return toastr.warning('请先打开单个角色的聊天。');
        try {
            const { openWikiEditor } = await import('./wiki_editor.js');
            const chatId = ctx?.chatId;
            const sessionKey = sessionStorageKey(key, chatId);
            const canonKey = canonStorageKey(corpus);
            const maxOrder = normalizeMaxOrder(cfg.maxOrder);
            const local = isUsingLocalEngine(cfg);
            const server = getServerBase(cfg);
            const { archive, research, batchQueue } = await openCorpusResearch(corpus, cfg);
            const session = sessionKey ? await idbGetMeta(sessionKey, { revision: 0, enabled: false, history: [] }) : null;
            const wiki = key ? await idbGetMeta(key, null) : null;
            const adaptations = key && corpus ? await idbGetMeta(cardRoleKey(key), { revision: 0, roles: [] }) : null;
            let savedRevision = wiki?.revision ?? 0;
            const isCurrent = () => corpus === wikiCorpus(cfg) && key === currentWikiKey(getContext(), cfg) && chatId === getContext()?.chatId;
            if (!isCurrent()) return;
            const invalidate = () => {
                dataVersion++;
                activeRetrievalAbort?.abort();
                lastRetrievalCache = lastInjectionSnapshot = null;
                clearInjection(cfg);
                renderLastPreview(cfg);
            };
            const snap = key ? lastInjectionSnapshot : null;
            const readScene = async (id, signal) => {
                if (!isCurrent() || normalizeMaxOrder(cfg.maxOrder) !== maxOrder) throw new Error('聊天或进度已变化，请重新打开。');
                if (!/^[\w.-]{1,80}$/.test(id)) return null;
                return readOriginalScene(corpus, id, maxOrder, local, server, signal);
            };
            const loadCharacters = async (name, signal) => {
                if (!isCurrent() || normalizeMaxOrder(cfg.maxOrder) !== maxOrder) throw new Error('聊天或进度已变化，请重新打开。');
                if (local) return (await getLocalAgent(corpus))?.getCharacterIndex({ maxOrder, name });
                const params = new URLSearchParams({ corpus });
                if (name) params.set('name', name);
                if (maxOrder !== null) params.set('maxOrder', maxOrder);
                const response = await fetch(server + '/tree-characters?' + params, { signal });
                if (!response.ok) throw new Error('人物索引不可用，请检查书库或更新服务端。');
                return response.json();
            };
            openWikiEditor({
                initialTab, initialName, loadCharacters,
                recentPeople: snap?.wikiKey === key ? snap.characterLookups : [],
                card: key ? ctx.characters[ctx.characterId] : null, wiki, worldInfoMod,
                st: { worldInfoMod, headers: stGetRequestHeaders, saveSettings: scriptMod.saveSettings },
                adaptations,
                adaptationApi: () => {
                    if (!isCurrent() || normalizeMaxOrder(cfg.maxOrder) !== maxOrder) throw new Error('聊天或进度已变化，请重新打开。');
                    return buildApiConfig(cfg);
                },
                saveAdaptations: async roles => {
                    if (!isCurrent() || normalizeMaxOrder(cfg.maxOrder) !== maxOrder) throw new Error('聊天或进度已变化，请重新打开。');
                    const next = { revision: adaptations.revision + 1, roles };
                    if (!await idbSetMeta(cardRoleKey(key), next, { expectedRevision: adaptations.revision })) {
                        throw new Error('保存失败或本卡适配已变化，请重新打开。');
                    }
                    Object.assign(adaptations, next);
                    if (isCurrent()) invalidate();
                },
                archive, corpus, research, batchQueue, maxOrder, readScene,
                canonDraft: snap?.wikiKey === key && snap.canonRevision === archive?.revision ? snap.canonDraft : null,
                saveArchive: async (enabled, profiles, resolvedDraft, replacement) => {
                    if (!isCurrent()) throw new Error('聊天已切换，请重新打开。');
                    const next = { lastDraftCheckpoint: archive.lastDraftCheckpoint, enabled, profiles, revision: archive.revision + 1, contentRevision: archive.revision + 1,
                        drafts: (archive.drafts || []).filter(p => p !== resolvedDraft).concat(replacement ? [replacement] : []) };
                    if (profiles.length > 150 || new TextEncoder().encode(JSON.stringify(profiles)).length > 350000) throw new Error('原作档案容量已满。');
                    if (!await idbSetMeta(canonKey, next, { expectedRevision: archive.revision })) throw new Error('原作档案已变化或保存失败，请重新打开。');
                    Object.assign(archive, next);
                    if (isCurrent()) invalidate();
                },
                importCanon: async (input, signal) => {
                    if (!isCurrent() || input?.format !== 'lorecodex-canon-v1' || !Array.isArray(input.facts) ||
                        !input.facts.length) throw new Error('请选择原作档案 .canon.json 文件。');
                    const agent = local ? await getLocalAgent(corpus) : null;
                    const scenes = new Map();
                    for (const row of input.facts) {
                        const id = String(row?.node_id || '');
                        if (!scenes.has(id)) scenes.set(id, await readScene(id, signal));
                    }
                    let aliases = local ? (agent?.getAliases?.(input.name) || []) : [];
                    let result = verifyCanonProfile(input, id => scenes.get(id), aliases);
                    if (!local && (!result || result.facts.length !== input.facts.length) && input.name) {
                        const cfgRes = await fetch(`${getServerBase(cfg)}/corpora/${encodeURIComponent(corpus)}/config`, { signal }).catch(() => null);
                        if (cfgRes?.ok) {
                            const cData = await cfgRes.json().catch(() => null);
                            const low = String(input.name).trim().toLowerCase();
                            aliases = (cData?.aliases || []).filter(g => Array.isArray(g) && g.some(x => String(x || '').trim().toLowerCase() === low)).flat();
                            result = verifyCanonProfile(input, id => scenes.get(id), aliases);
                        }
                    }
                    if (!isCurrent() || result?.facts.length !== input.facts.length) throw new Error('档案证据未全部匹配，请核对书库和防剧透进度。');
                    return result;
                },
                session: session && { enabled: session.enabled, items: sessionState(ctx.chat || [], session).items, decisionMemory: decisionMemoryActive() },
                saveSession: async (enabled, reset) => {
                    if (!isCurrent()) throw new Error('聊天已切换，请重新打开。');
                    const next = { enabled, revision: session.revision + 1, history: reset ? [] : session.history };
                    if (!await idbSetMeta(sessionKey, next, { expectedRevision: session.revision })) throw new Error('本局记忆保存失败或已变化，请重新打开。');
                    Object.assign(session, next);
                    if (isCurrent()) invalidate();
                },
                draft: snap?.wikiKey === key && snap.wikiRevision === wiki?.revision ? snap.wikiDraft : null,
                save: async next => {
                    if (!isCurrent()) throw new Error('聊天已切换，请重新打开。');
                    if (!await idbSetMeta(key, next, { expectedRevision: savedRevision })) throw new Error('保存失败或 Wiki 已变化，请重新打开。');
                    savedRevision = next.revision;
                    if (isCurrent()) invalidate();
                },
            });
        } catch (e) { if (typeof toastr !== 'undefined') toastr.error(escHtml(e?.message || String(e))); }
    });
    applyActiveCharBinding({ persist: false });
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
        if (!cfg.enabled) clearInjection(cfg);
        renderCarry(cfg);
        saveSettingsDebounced();
    });

    const renderProcessorsList = () => {
        const outer = $('#lorecodex_processors_box');
        const box = $('#lorecodex_processors_list');
        const summary = $('#lorecodex_processors_summary');
        const items = resultProcessorRegistry.list();
        if (outer.length) outer.toggle(items.length > 0);
        if (summary.length) {
            if (!items.length) {
                summary.text('第三方处理器');
            } else {
                const enabledCount = items.filter((i) => i.enabled).length;
                const disabledCount = items.length - enabledCount;
                const parts = [];
                if (enabledCount) parts.push(`${enabledCount} 已启用`);
                if (disabledCount) parts.push(`${disabledCount} 已停用`);
                summary.text(`第三方处理器（${parts.join(' · ')}）`);
            }
        }
        if (!box.length) return;
        if (!items.length) {
            box.html('<div class="lorecodex-muted">暂无已注册的第三方处理器。</div>');
            return;
        }
        const statusLabels = { ok: '成功', skipped: '跳过', timeout: '超时', error: '错误', aborted: '取消' };
        box.html(items.map((item) => {
            const st = item.lastStatus
                ? `${statusLabels[item.lastStatus.status] || item.lastStatus.status} · ${Number(item.lastStatus.ms) || 0}ms${item.lastStatus.chars ? ` · +${item.lastStatus.chars}字${item.lastStatus.truncated ? '(截断)' : ''}` : ''}`
                : '尚未运行';
            const modeTag = (item.runOnEmpty ? ' · 含零命中' : '') + (item.inheritOnQuiet ? '' : ' · 静默不继承');
            const timeoutLabel = item.timeoutMs > 0 ? `超时 ${item.timeoutMs}ms` : '不限时';
            return `<div class="lorecodex-conn-bar" style="align-items:flex-start;gap:8px;margin-top:6px;">
                <div style="min-width:0;flex:1;">
                    <div><strong>${escHtml(item.label)}</strong> <code>${escHtml(item.id)}</code></div>
                    <div class="lorecodex-muted">${timeoutLabel} · 优先级 ${item.priority}${modeTag} · 最近：${escHtml(st)}</div>
                    ${item.canOmitScenes ? `<label><input type="checkbox" class="lorecodex-proc-omit" data-proc-id="${escHtml(item.id)}" ${item.allowOmitScenes ? 'checked' : ''} /> 允许省略已处理原幕（仅自动检索）</label>` : ''}
                </div>
                <label class="lorecodex-switch" title="开启后向该处理器传入本轮允许注入的资料">
                    <input type="checkbox" class="lorecodex-proc-toggle" data-proc-id="${escHtml(item.id)}" ${item.enabled ? 'checked' : ''} />
                    <span class="lorecodex-switch-track"></span>
                    <span class="lorecodex-switch-label">${item.enabled ? '已启用' : '已停用'}</span>
                </label>
            </div>`;
        }).join(''));
        box.find('.lorecodex-proc-omit').on('change', function () {
            resultProcessorRegistry.setOmissionAllowed(this.dataset.procId, this.checked);
        });
        box.find('.lorecodex-proc-toggle').on('change', function () {
            const id = String(this.dataset.procId || '');
            const enabled = $(this).prop('checked');
            resultProcessorRegistry.setEnabled(id, enabled);
        });
    };
    renderProcessorsPanel = renderProcessorsList;
    renderProcessorsList();

    $('#lorecodex_loresense_enabled').on('change', function () {
        cfg.loreSenseEnabled = $(this).prop('checked');
        renderReuse(cfg);
        saveSettingsDebounced();
        clearLoreSenseSwipeCache?.();
        if (!cfg.loreSenseEnabled) clearLoreSenseInjection();
    });

    $('#lorecodex_loresense_shelf_toggle').on('click', async function () {
        loreSenseShelfOpen = !loreSenseShelfOpen;
        $(this).text(loreSenseShelfOpen ? '收起世界书条目' : '选择世界书条目');
        await renderLoreSenseShelf();
    });

    $('#lorecodex_missing_canon').on('change', function () {
        cfg.autoQueueMissingCanon = this.value;
        saveSettingsDebounced();
    });

    $('#lorecodex_loresense_mode').on('change', function () {
        cfg.loreSenseMode = String($(this).val() || 'auto');
        renderReuse(cfg);
        saveSettingsDebounced();
        clearLoreSenseSwipeCache?.();
    });

    $('#lorecodex_loresense_max_chars').on('change', function () {
        const next = normalizeNonNegInt($(this).val(), LORESENSE_DEFAULT_MAX_CHARS);
        cfg.loreSenseMaxChars = next;
        renderReuse(cfg);
        $(this).val(next);
        saveSettingsDebounced();
    });

    $('#lorecodex_loresense_max_entries').on('change', function () {
        const next = normalizeNonNegInt($(this).val(), LORESENSE_DEFAULT_MAX_ENTRIES);
        cfg.loreSenseMaxEntries = next;
        renderReuse(cfg);
        $(this).val(next);
        saveSettingsDebounced();
    });

    $('#lorecodex_loresense_threshold').on('change', function () {
        const next = normalizeLoreSenseThreshold($(this).val(), LORESENSE_DEFAULT_THRESHOLD);
        cfg.loreSenseThreshold = next;
        renderReuse(cfg);
        $(this).val(next);
        saveSettingsDebounced();
        clearLoreSenseSwipeCache?.();
    });

    $('#lorecodex_loresense_crossfire').on('change', function () {
        cfg.loreSenseCrossfire = Boolean($(this).prop('checked'));
        renderReuse(cfg);
        saveSettingsDebounced();
        clearLoreSenseSwipeCache?.();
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
            lastLoreSenseSnapshot = { messageOnly: '请先启用一本世界书。' };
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
                    skillV2: true,
                    llmCfg: apiCfg,
                    signal: ctrl.signal,
                    onBatchSaved: async (nextCache) => {
                        await idbSetMeta(book.skillCacheKey, nextCache).catch(() => {});
                    },
                    onProgress: (p) => {
                        lastLoreSenseSnapshot = {
                            messageOnly: `正在构建「${book.name}」摘要 ${p.done}/${p.total}（成功 ${p.built}${p.failed ? ` · 失败 ${p.failed}` : ''}）`,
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
                lastLoreSenseSnapshot = { messageOnly: `已停止生成摘要：本次新增 ${totalBuilt} 条，已自动缓存（覆盖 ${covered}/${totalGreen}）` };
            } else if (totalBuilt === 0 && totalFailed === 0) {
                lastLoreSenseSnapshot = { messageOnly: `当前世界书均已有摘要（覆盖 ${covered}/${totalGreen}，无需重复构建）` };
            } else {
                lastLoreSenseSnapshot = {
                    messageOnly: `摘要生成完成：新增 ${totalBuilt} 条${totalFailed ? `，失败 ${totalFailed} 条` : ''}（总覆盖 ${covered}/${totalGreen}）`,
                    error: totalBuilt === 0 && totalFailed > 0,
                };
            }
            renderLoreSensePreview();
        } catch (err) {
            lastLoreSenseSnapshot = { messageOnly: `摘要生成失败: ${err?.message || '未知错误'}`, error: true };
            renderLoreSensePreview();
        } finally {
            loreSenseSkillAbort = null;
            $btn.text('建立世界书摘要');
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

    const setTimeline = (range) => {
        if (!getContext()?.chatId || !wikiCorpus(cfg)) return;
        const key = carryKey(cfg);
        if (range) (cfg.timelineByChat ??= {})[key] = range;
        else delete cfg.timelineByChat?.[key];
        saveSettingsDebounced();
        dataVersion++;
        activeRetrievalAbort?.abort();
        clearInjection(cfg);
        clearLoreSenseInjection();
        clearLoreSenseSwipeCache?.();
        lastRetrievalCache = lastInjectionSnapshot = lastLoreSenseSnapshot = null;
        carriedNodes.clear();
        $('#lorecodex_history').prop('open', false);
        renderCarry(cfg);
        renderLastPreview(cfg);
        renderLoreSensePreview();
    };
    $('#lorecodex_timeline_apply').on('click', () => {
        const from = Number($('#lorecodex_timeline_from').val());
        const to = Number($('#lorecodex_timeline_to').val());
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) {
            return toastr.warning('请输入正整数，起始序不能大于结束序');
        }
        setTimeline({ from, to });
    });
    $('#lorecodex_timeline_clear').on('click', () => setTimeline(null));

    $('#lorecodex_corpus').on('change', function () {
        cfg.corpus = $(this).val();
        renderCarry(cfg);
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
            unboundBaseline = null;
            saveSettingsDebounced();
            updateBindingButton();
            if (typeof toastr !== 'undefined') toastr.info(`已解除「${escHtml(charKey)}」的专属书库绑定`);
        } else {
            const boundCorpus = isExplicitNoCorpus(cfg) ? NO_CORPUS_ID : (cfg.corpus || serverDefaultCorpus || '');
            cfg.charBindings[charKey] = {
                corpus: boundCorpus,
                maxOrder: normalizeMaxOrder(cfg.maxOrder),
                pov: cfg.pov || '',
            };
            saveSettingsDebounced();
            updateBindingButton();
            const bindLabel = boundCorpus === NO_CORPUS_ID ? '「不使用书库」' : '当前书库';
            if (typeof toastr !== 'undefined') toastr.success(`已将${bindLabel}绑定给「${escHtml(charKey)}」`);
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
                if (!isExplicitNoCorpus(cfg) && (!cfg.corpus || !corporaMap.has(cfg.corpus)) && localCfg.defaultCorpus && corporaMap.has(localCfg.defaultCorpus)) {
                    cfg.corpus = localCfg.defaultCorpus;
                }
            }
        }
        saveSettingsDebounced();
        renderConnStatus(ok);
        renderCorpusDropdown();
        syncUiFromCfg();
    };

    $('#lorecodex_reuse_hold').on('change', function () { setReuseMode(cfg, this.checked ? 'hold' : ''); });
    $('#lorecodex_reuse').on('click', () => setReuseMode(cfg, lastRetrievalCache?.reuseMode === 'once' ? '' : 'once'));
    $('#lorecodex_history').on('toggle', function () { showHistory(this, cfg); });
    $('#lorecodex_carry button').on('click', () => {
        carriedNodes.clear();
        renderCarry(cfg);
    });
    window.addEventListener('message', async (ev) => {
        const iframe = document.getElementById('lorecodex_wb_iframe');
        if (!iframe || ev.source !== iframe.contentWindow) return;
        if (!iframe.src || iframe.src === 'about:blank') return;
        let expectedOrigin = '';
        try {
            expectedOrigin = new URL(iframe.src, window.location?.href || window.location?.origin).origin;
        } catch {
            return;
        }
        if (!expectedOrigin || expectedOrigin === 'null' || ev.origin !== expectedOrigin) return;
        const msg = ev.data;
        if (!msg || typeof msg !== 'object') return;
        const targetOrigin = expectedOrigin;

        if (msg.type === 'lorecodex:carry') {
            ev.source.postMessage({ type: 'lorecodex:carry-state', ...updateCarry(cfg, msg) }, targetOrigin);
        } else if (msg.type === 'lorecodex:open-canon') {
            if (msg.corpusId !== wikiCorpus(cfg) ||
                typeof msg.name !== 'string' || !msg.name.trim() || msg.name.length > 48) return;
            $('#lorecodex_canon_open').trigger('click', [msg.name]);
        } else if (msg.type === 'lorecodex:st-get-settings') {
            ev.source.postMessage({ type: 'lorecodex:st-settings', settings: getStSettingsPayload() }, targetOrigin);
        } else if (msg.type === 'lorecodex:st-save-settings' && msg.patch && typeof msg.patch === 'object') {
            const p = msg.patch;
            const prevLocalMode = cfg.localMode;
            const prevStorageMode = normalizeStorageMode(cfg.storageMode);
            const prevServer = cfg.ragServer;
            if (p.enabled !== undefined) {
                cfg.enabled = Boolean(p.enabled);
                if (!cfg.enabled) clearInjection(cfg);
            }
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
            if (p.recentTurns !== undefined) cfg.recentTurns = Math.max(1, Number(p.recentTurns) || 2);
            if (p.depth !== undefined) cfg.depth = Math.max(0, Number(p.depth) || 0);
            if (p.pov !== undefined) cfg.pov = String(p.pov || '').trim();
            if (p.maxOrder !== undefined || p.pov !== undefined) {
                syncActiveCharBindingFields({ maxOrder: p.maxOrder !== undefined, pov: p.pov !== undefined });
            }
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
