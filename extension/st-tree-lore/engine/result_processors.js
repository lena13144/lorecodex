// Public v1 third-party retrieval result processor runtime (DOM-free, offline-testable).

export const API_VERSION = 1;
export const API_CAPABILITIES = Object.freeze(['append', 'runOnEmpty', 'inheritOnQuiet', 'omitScenes', 'receipt']);
export const DEFAULT_PRIORITY = 100;
export const DEFAULT_TIMEOUT_MS = 0; // 0 = no timeout (wait until completion or AbortSignal)
export const DEFAULT_CHAIN_TIMEOUT_MS = 0; // 0 = no chain timeout
export const DEFAULT_PER_PROCESSOR_MAX_CODEPOINTS = 0; // 0 = no truncation
export const DEFAULT_TOTAL_MAX_CODEPOINTS = 0; // 0 = no total truncation
export const PROCESSOR_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const READY_EVENT_NAME = 'lorecodex:ready';

const OWNED_API_MARKER = Symbol('lorecodex.api.v1');

export function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.freeze(value);
    for (const key of Object.keys(value)) {
        deepFreeze(value[key]);
    }
    return value;
}

export function normalizeProcessorSettings(raw) {
    const out = Object.create(null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [id, entry] of Object.entries(raw)) {
        if (!PROCESSOR_ID_RE.test(id)) continue;
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            out[id] = { enabled: entry.enabled === true, allowOmitScenes: entry.allowOmitScenes === true };
        }
    }
    return out;
}

export function sanitizeAppendText(text, maxCodePoints = DEFAULT_PER_PROCESSOR_MAX_CODEPOINTS) {
    if (typeof text !== 'string') return { text: '', codePoints: 0, truncated: false };
    const trimmed = text.trim();
    if (!trimmed) return { text: '', codePoints: 0, truncated: false };
    // Neutralize all SillyTavern macros and any forged closing XML/HTML tags.
    let safe = trimmed
        .replace(/\{\{/g, '｛｛')
        .replace(/\}\}/g, '｝｝')
        .replace(/<\s*\//g, '&lt;/');
    const limit = Number.isFinite(maxCodePoints) && maxCodePoints > 0 ? Math.floor(maxCodePoints) : 0;
    const cps = Array.from(safe);
    let truncated = false;
    if (limit > 0 && cps.length > limit) {
        safe = cps.slice(0, limit).join('');
        truncated = true;
    }
    const finalText = safe.trim();
    const finalCount = finalText ? Array.from(finalText).length : 0;
    return { text: finalText, codePoints: finalCount, truncated };
}

function normalizeFiniteOrder(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeNullableString(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    return s ? s : null;
}

function normalizeNullableFloor(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Build a whitelisted, deeply-frozen v1 Turn snapshot from already-filtered retrieval artifacts.
 * Never copies cfg, API keys, raw chat arrays, swipes, hidden reasoning, or internal object refs.
 */
export function projectTurnSnapshot({
    requestId,
    retrievalId,
    chatId = null,
    corpusId = '',
    generationType = 'unknown',
    userFloor = null,
    targetFloor = null,
    swipeId = null,
    cacheHit = false,
    query = '',
    maxOrder = null,
    scenes = [],
    characters = [],
    wikiPages = null,
    characterMetaMap = null,
    maxChars = DEFAULT_PER_PROCESSOR_MAX_CODEPOINTS,
    chainTimeoutMs = DEFAULT_CHAIN_TIMEOUT_MS,
} = {}) {
    const projectedScenes = [];
    for (const s of Array.isArray(scenes) ? scenes : []) {
        if (!s || typeof s !== 'object') continue;
        const nodeId = typeof s.nodeId === 'string' ? s.nodeId.trim() : (typeof s.node_id === 'string' ? s.node_id.trim() : '');
        if (!nodeId) continue;
        const text = typeof s.text === 'string' ? s.text : '';
        if (!text) continue;
        const source = s.source === 'carry' || s._lcSource === 'carry' ? 'carry' : 'retrieved';
        projectedScenes.push({
            nodeId,
            arcId: normalizeNullableString(s.arcId ?? s.arc_id),
            title: typeof s.title === 'string' ? s.title : '',
            order: normalizeFiniteOrder(s.order),
            text,
            source,
        });
    }

    const projectedCharacters = [];
    if (Array.isArray(wikiPages) && characterMetaMap instanceof Map) {
        const seen = new Set();
        for (const p of wikiPages) {
            if (!p || typeof p.id !== 'string' || seen.has(p.id)) continue;
            const meta = characterMetaMap.get(p.id);
            if (!meta || (meta.kind !== 'canon' && meta.kind !== 'adaptation')) continue;
            const body = typeof p.body === 'string' ? p.body : '';
            if (!body.trim()) continue;
            seen.add(p.id);
            projectedCharacters.push({
                id: p.id,
                name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : String(p.title || p.id),
                kind: meta.kind,
                body,
                sliced: Boolean(p.sliced),
            });
        }
    } else if (Array.isArray(characters)) {
        const seen = new Set();
        for (const c of characters) {
            if (!c || typeof c.id !== 'string' || !c.id.trim() || seen.has(c.id)) continue;
            if (c.kind !== 'canon' && c.kind !== 'adaptation') continue;
            const body = typeof c.body === 'string' ? c.body : '';
            if (!body.trim()) continue;
            seen.add(c.id);
            projectedCharacters.push({
                id: c.id,
                name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : c.id,
                kind: c.kind,
                body,
                sliced: Boolean(c.sliced),
            });
        }
    }

    const genType = typeof generationType === 'string' && generationType.trim() ? generationType.trim() : 'unknown';
    const budgetMaxChars = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0;
    const budgetChainMs = Number.isFinite(chainTimeoutMs) && chainTimeoutMs > 0 ? Math.floor(chainTimeoutMs) : 0;

    return deepFreeze({
        apiVersion: API_VERSION,
        requestId: String(requestId || ''),
        retrievalId: String(retrievalId || ''),
        chatId: normalizeNullableString(chatId),
        corpusId: String(corpusId || ''),
        generationType: genType,
        userFloor: normalizeNullableFloor(userFloor),
        targetFloor: normalizeNullableFloor(targetFloor),
        swipeId: normalizeNullableFloor(swipeId),
        cacheHit: Boolean(cacheHit),
        emptyHit: projectedScenes.length === 0 && projectedCharacters.length === 0,
        query: typeof query === 'string' ? query : '',
        maxOrder: normalizeFiniteOrder(maxOrder),
        budget: {
            maxChars: budgetMaxChars,
            chainTimeoutMs: budgetChainMs,
        },
        scenes: projectedScenes,
        characters: projectedCharacters,
    });
}

function validateSpec(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new TypeError('Processor spec must be an object.');
    }
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    if (!PROCESSOR_ID_RE.test(id)) {
        throw new RangeError('Processor id must be 1-64 characters matching [A-Za-z0-9._-].');
    }
    if (typeof spec.process !== 'function') {
        throw new TypeError(`Processor "${id}" must provide a process(ctx, signal) function.`);
    }
    if (spec.label !== undefined && typeof spec.label !== 'string') {
        throw new TypeError(`Processor "${id}" label must be a string when provided.`);
    }
    let priority = DEFAULT_PRIORITY;
    if (spec.priority !== undefined) {
        if (typeof spec.priority !== 'number' || !Number.isFinite(spec.priority)) {
            throw new RangeError(`Processor "${id}" priority must be a finite number.`);
        }
        priority = spec.priority;
    }
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    if (spec.timeoutMs !== undefined) {
        if (typeof spec.timeoutMs !== 'number' || !Number.isFinite(spec.timeoutMs) || spec.timeoutMs < 0) {
            throw new RangeError(`Processor "${id}" timeoutMs must be a non-negative finite number (0 = no timeout).`);
        }
        timeoutMs = Math.floor(spec.timeoutMs);
    }
    if (spec.runOnEmpty !== undefined && typeof spec.runOnEmpty !== 'boolean') {
        throw new TypeError(`Processor "${id}" runOnEmpty must be a boolean when provided.`);
    }
    const label = (typeof spec.label === 'string' ? spec.label.trim() : '').slice(0, 80) || id;
    if (spec.inheritOnQuiet !== undefined && typeof spec.inheritOnQuiet !== 'boolean') {
        throw new TypeError(`Processor "${id}" inheritOnQuiet must be a boolean when provided.`);
    }
    if (spec.canOmitScenes !== undefined && typeof spec.canOmitScenes !== 'boolean') {
        throw new TypeError('canOmitScenes must be a boolean.');
    }
    if (spec.onCommit !== undefined && typeof spec.onCommit !== 'function') {
        throw new TypeError('onCommit must be a function.');
    }
    return {
        canOmitScenes: spec.canOmitScenes === true,
        onCommit: spec.onCommit,
        id, label, priority, timeoutMs, process: spec.process,
        runOnEmpty: spec.runOnEmpty === true,
        inheritOnQuiet: spec.inheritOnQuiet !== false,
    };
}

export function createResultProcessorRegistry({
    getConfig = () => ({}),
    setConfig = () => {},
    onChange = null,
} = {}) {
    const entries = new Map();
    let seq = 0;

    function notify() {
        if (typeof onChange === 'function') {
            try { onChange(); } catch (_) {}
        }
    }

    function readConfig() {
        return normalizeProcessorSettings(getConfig());
    }

    function isEnabledId(id) {
        return readConfig()[id]?.enabled !== false;
    }

    function abortInFlight(entry, reason = 'revoked') {
        for (const ctrl of [...entry.inFlight]) {
            try { ctrl.abort(reason); } catch (_) {}
        }
        entry.inFlight.clear();
    }

    function registerProcessor(spec) {
        const validated = validateSpec(spec);
        if (entries.has(validated.id)) {
            throw new Error(`Processor "${validated.id}" is already registered.`);
        }
        const entry = {
            ...validated,
            seq: ++seq,
            active: true,
            inFlight: new Set(),
            lastStatus: null,
        };
        entries.set(entry.id, entry);
        notify();

        let unregistered = false;
        return function unregister() {
            if (unregistered) return;
            unregistered = true;
            if (entries.get(entry.id) !== entry) return;
            entry.active = false;
            entries.delete(entry.id);
            abortInFlight(entry, 'unregistered');
            notify();
        };
    }

    function setEnabled(id, enabled) {
        if (!PROCESSOR_ID_RE.test(String(id || ''))) return false;
        const flag = Boolean(enabled);
        const next = readConfig();
        next[id] = { ...next[id], enabled: flag };
        setConfig(next);
        if (!flag) {
            const entry = entries.get(id);
            if (entry) abortInFlight(entry, 'unauthorized');
        }
        notify();
        return true;
    }

    function setOmissionAllowed(id, allowed) {
        if (!entries.get(id)?.canOmitScenes) return;
        const next = readConfig();
        next[id] = { enabled: next[id]?.enabled !== false, allowOmitScenes: allowed === true };
        setConfig(next);
        notify();
    }

    function canOmit(entry) {
        return isAuthorized(entry) && entry.canOmitScenes && readConfig()[entry.id]?.allowOmitScenes === true;
    }

    function isAuthorized(entry) {
        return Boolean(entry && entry.active && entries.get(entry.id) === entry && isEnabledId(entry.id));
    }

    function getOrderedEntries() {
        return [...entries.values()].sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));
    }

    function getAuthorizedEntries({ emptyHit = false } = {}) {
        return getOrderedEntries().filter((e) => isEnabledId(e.id) && (!emptyHit || e.runOnEmpty === true));
    }

    function recordStatus(entry, statusObj) {
        if (!entry || entries.get(entry.id) !== entry) return;
        entry.lastStatus = {
            status: statusObj.status,
            ms: statusObj.ms,
            chars: statusObj.chars,
            truncated: Boolean(statusObj.truncated),
            at: Date.now(),
        };
        notify();
    }

    function list() {
        const cfg = readConfig();
        return getOrderedEntries().map((e) => ({
            id: e.id,
            label: e.label,
            priority: e.priority,
            timeoutMs: e.timeoutMs,
            runOnEmpty: e.runOnEmpty === true,
            inheritOnQuiet: e.inheritOnQuiet,
            canOmitScenes: e.canOmitScenes,
            allowOmitScenes: cfg[e.id]?.allowOmitScenes === true,
            enabled: cfg[e.id]?.enabled !== false,
            lastStatus: e.lastStatus ? { ...e.lastStatus } : null,
        }));
    }

    return {
        registerProcessor,
        setEnabled,
        setOmissionAllowed,
        canOmit,
        isAuthorized,
        getOrderedEntries,
        getAuthorizedEntries,
        recordStatus,
        list,
        hasAuthorized: (opts) => getAuthorizedEntries(opts).length > 0,
        size: () => entries.size,
    };
}

/**
 * Run authorized processors serially within per-processor and chain budgets.
 * Never throws; individual failures/timeouts/aborts degrade gracefully.
 */
export async function runResultProcessors({
    registry,
    turn,
    started = new Map(),
    signal = null,
    chainTimeoutMs = DEFAULT_CHAIN_TIMEOUT_MS,
    maxPerProcessor = DEFAULT_PER_PROCESSOR_MAX_CODEPOINTS,
    maxTotal = DEFAULT_TOTAL_MAX_CODEPOINTS,
    now = () => Date.now(),
} = {}) {
    const empty = { blocks: [], reports: [], totalChars: 0, aborted: Boolean(signal?.aborted) };
    if (!registry || !turn) return empty;
    if (signal?.aborted) return { ...empty, aborted: true };

    let candidates;
    try {
        candidates = registry.getAuthorizedEntries({ emptyHit: Boolean(turn.emptyHit) });
    } catch (_) {
        return empty;
    }
    if (!candidates.length) return empty;

    const totalBudgetMs = Number.isFinite(chainTimeoutMs) && chainTimeoutMs > 0
        ? Math.floor(chainTimeoutMs)
        : 0;
    const deadline = totalBudgetMs > 0 ? now() + totalBudgetMs : 0;
    const totalLimit = Number.isFinite(maxTotal) && maxTotal > 0 ? Math.floor(maxTotal) : 0;
    const perLimit = Number.isFinite(maxPerProcessor) && maxPerProcessor > 0
        ? Math.floor(maxPerProcessor)
        : 0;

    const blocks = [];
    const reports = [];
    let remainingChars = totalLimit > 0 ? totalLimit : Infinity;
    let totalChars = 0;

    for (const entry of candidates) {
        if (signal?.aborted) {
            return { blocks: [], reports, totalChars: 0, aborted: true };
        }
        if (!registry.isAuthorized(entry)) {
            const rep = { id: entry.id, label: entry.label, status: 'skipped', ms: 0, chars: 0, truncated: false };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            continue;
        }
        let budgetMs = entry.timeoutMs > 0 ? entry.timeoutMs : 0;
        if (deadline > 0) {
            const remainingMs = deadline - now();
            if (remainingMs <= 0) {
                const rep = { id: entry.id, label: entry.label, status: 'timeout', ms: 0, chars: 0, truncated: false };
                reports.push(rep);
                registry.recordStatus(entry, rep);
                continue;
            }
            budgetMs = budgetMs > 0 ? Math.min(budgetMs, remainingMs) : remainingMs;
        }
        const startMs = now();
        const subCtrl = new AbortController();
        entry.inFlight.add(subCtrl);

        const onParentAbort = () => {
            try { subCtrl.abort('turn-aborted'); } catch (_) {}
        };
        if (signal) {
            if (signal.aborted) onParentAbort();
            else signal.addEventListener('abort', onParentAbort, { once: true });
        }

        let timerId = null;
        let outcome;
        let canOmitScenes = false;
        try {
            const invocation = Promise.resolve().then(() => {
                if (subCtrl.signal.aborted || !registry.isAuthorized(entry)) return;
                canOmitScenes = registry.canOmit(entry);
                const { process } = entry;
                started.set(entry.id, entry);
                return process(Object.freeze({ ...turn, canOmitScenes }), subCtrl.signal);
            });
            // Prevent unhandled rejection if a processor rejects after timeout or abort.
            invocation.catch(() => {});

            const raceGuard = new Promise((resolve) => {
                const onSubAbort = () => resolve({ kind: 'aborted' });
                if (subCtrl.signal.aborted) {
                    resolve({ kind: 'aborted' });
                    return;
                }
                subCtrl.signal.addEventListener('abort', onSubAbort, { once: true });
                if (budgetMs > 0) {
                    timerId = setTimeout(() => {
                        subCtrl.signal.removeEventListener('abort', onSubAbort);
                        try { subCtrl.abort('timeout'); } catch (_) {}
                        resolve({ kind: 'timeout' });
                    }, budgetMs);
                }
                invocation.then(
                    (value) => {
                        if (timerId !== null) clearTimeout(timerId);
                        subCtrl.signal.removeEventListener('abort', onSubAbort);
                        resolve({ kind: 'resolved', value });
                    },
                    () => {
                        if (timerId !== null) clearTimeout(timerId);
                        subCtrl.signal.removeEventListener('abort', onSubAbort);
                        resolve({ kind: 'error' });
                    },
                );
            });
            outcome = await raceGuard;
        } catch (_) {
            outcome = { kind: 'error' };
        } finally {
            if (timerId !== null) clearTimeout(timerId);
            if (signal) signal.removeEventListener('abort', onParentAbort);
            entry.inFlight.delete(subCtrl);
        }

        const elapsed = Math.max(0, now() - startMs);
        if (signal?.aborted) {
            const rep = { id: entry.id, label: entry.label, status: 'aborted', ms: elapsed, chars: 0, truncated: false };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            return { blocks: [], reports, totalChars: 0, aborted: true };
        }

        if (outcome.kind === 'timeout') {
            const rep = { id: entry.id, label: entry.label, status: 'timeout', ms: elapsed, chars: 0, truncated: false };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            continue;
        }
        if (outcome.kind === 'aborted' || subCtrl.signal.aborted || !registry.isAuthorized(entry)) {
            const rep = { id: entry.id, label: entry.label, status: 'aborted', ms: elapsed, chars: 0, truncated: false };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            continue;
        }
        if (outcome.kind === 'error') {
            const rep = { id: entry.id, label: entry.label, status: 'error', ms: elapsed, chars: 0, truncated: false };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            continue;
        }

        let append, requested;
        try {
            const raw = outcome.value;
            if (raw && typeof raw === 'object') {
                append = raw.append;
                if (canOmitScenes) {
                    const ids = raw.omitSceneIds;
                    if (Array.isArray(ids)) requested = new Set(ids);
                }
            }
        } catch {
            const rep = { id: entry.id, label: entry.label, status: 'error', ms: elapsed, chars: 0, truncated: false };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            continue;
        }
        if (typeof append !== 'string') {
            const rep = { id: entry.id, label: entry.label, status: 'skipped', ms: elapsed, chars: 0, truncated: false };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            continue;
        }

        if (totalLimit > 0 && remainingChars <= 0) {
            const rep = { id: entry.id, label: entry.label, status: 'skipped', ms: elapsed, chars: 0, truncated: true };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            continue;
        }

        const cap = perLimit > 0 && totalLimit > 0
            ? Math.min(perLimit, remainingChars)
            : (perLimit > 0 ? perLimit : (totalLimit > 0 ? remainingChars : 0));
        const cleaned = sanitizeAppendText(append, cap);
        if (!cleaned.text) {
            const rep = { id: entry.id, label: entry.label, status: 'skipped', ms: elapsed, chars: 0, truncated: false };
            reports.push(rep);
            registry.recordStatus(entry, rep);
            continue;
        }

        if (totalLimit > 0) remainingChars -= cleaned.codePoints;
        totalChars += cleaned.codePoints;
        const block = { id: entry.id, label: entry.label, text: cleaned.text, inheritOnQuiet: entry.inheritOnQuiet };
        if (requested?.size) {
            block.omitSceneIds = turn.scenes
                .filter(s => s.source === 'retrieved' && requested.has(s.nodeId))
                .map(s => s.nodeId);
        }
        blocks.push(block);
        const rep = {
            id: entry.id,
            label: entry.label,
            status: 'ok',
            ms: elapsed,
            chars: cleaned.codePoints,
            truncated: cleaned.truncated,
        };
        reports.push(rep);
        registry.recordStatus(entry, rep);
    }

    return { blocks, reports, totalChars, aborted: false };
}

/**
 * Expose globalThis.LoreCodex v1 and fire window "lorecodex:ready" once.
 * Never overwrites an incompatible pre-existing globalThis.LoreCodex object.
 */
export function installGlobalApi(globalObj, registry, { targetWindow = null, logger = console } = {}) {
    if (!globalObj || !registry) return { installed: false, conflict: false };
    const existing = globalObj.LoreCodex;
    if (existing !== undefined) {
        if (existing && typeof existing === 'object' && existing[OWNED_API_MARKER] === true) {
            return { installed: true, conflict: false, api: existing };
        }
        logger?.warn?.('[LoreCodex] globalThis.LoreCodex already exists and is incompatible; keeping existing object.');
        return { installed: false, conflict: true };
    }

    const api = Object.freeze({
        [OWNED_API_MARKER]: true,
        apiVersion: API_VERSION,
        capabilities: API_CAPABILITIES,
        registerProcessor(spec) {
            return registry.registerProcessor(spec);
        },
    });

    try {
        Object.defineProperty(globalObj, 'LoreCodex', {
            value: api,
            writable: false,
            enumerable: true,
            configurable: true,
        });
    } catch (_) {
        logger?.warn?.('[LoreCodex] Failed to define globalThis.LoreCodex; continuing without public API.');
        return { installed: false, conflict: true };
    }

    const win = targetWindow || (typeof globalObj.dispatchEvent === 'function' ? globalObj : null);
    if (win && typeof win.dispatchEvent === 'function') {
        try {
            const Ev = typeof globalObj.CustomEvent === 'function'
                ? globalObj.CustomEvent
                : (typeof CustomEvent === 'function' ? CustomEvent : Event);
            win.dispatchEvent(new Ev(READY_EVENT_NAME));
        } catch (_) {}
    }

    return { installed: true, conflict: false, api };
}
