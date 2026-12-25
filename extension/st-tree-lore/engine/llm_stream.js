// ---- Streaming chat-completions client (kept in sync with src/llm_stream.js) ----
/**
 * POST an OpenAI-compatible /chat/completions request and always return the
 * non-stream response shape `{ choices: [{ message, finish_reason }], usage }`.
 *
 * stream=true (default): sends `stream: true` and assembles SSE deltas (content,
 * reasoning_content, tool_calls whose arguments arrive in fragments) back into one
 * message, so callers never see the difference. The timeout is an idle timeout
 * (no bytes for idleMs), so long reasoning is never cut off mid-thought.
 * If the endpoint ignores `stream` and answers with plain JSON, that is accepted.
 * If it rejects streaming (HTTP 400/404/415/422), the call is retried once without it.
 *
 * Errors carry `.status` (HTTP code) and `.retryAfterMs` when the server sent Retry-After.
 */
// Replace unpaired UTF-16 surrogates (e.g. from .slice() splitting an emoji) so strict JSON parsers never return HTTP 400.
function safeJsonStringify(value) {
    return JSON.stringify(value, (_k, v) => {
        if (typeof v !== 'string') return v;
        if (typeof v.toWellFormed === 'function') return v.toWellFormed();
        return v.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
    });
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function normalizeCustomHeaders(input) {
    if (!input) return {};
    let obj = input;
    if (typeof input === 'string') {
        const raw = input.trim();
        if (!raw) return {};
        if (raw.startsWith('{')) {
            try {
                obj = JSON.parse(raw);
            } catch (_) {
                return {};
            }
        } else {
            obj = {};
            for (const line of raw.split(/\r?\n/)) {
                const s = line.trim();
                if (!s || s.startsWith('#')) continue;
                const idx = s.indexOf(':');
                if (idx <= 0) continue;
                obj[s.slice(0, idx).trim()] = s.slice(idx + 1).trim();
            }
        }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    const seen = new Map();
    for (const [k, v] of Object.entries(obj)) {
        const name = String(k || '').trim();
        if (!name || !HEADER_NAME_RE.test(name)) continue;
        if (v === null || v === undefined) continue;
        const val = String(v).replace(/[\r\n]+/g, ' ').trim();
        const lower = name.toLowerCase();
        if (seen.has(lower)) delete out[seen.get(lower)];
        seen.set(lower, name);
        out[name] = val;
    }
    return out;
}

export function mergeRequestHeaders(baseHeaders, customHeaders) {
    const out = { ...(baseHeaders || {}) };
    const extra = normalizeCustomHeaders(customHeaders);
    const keysByLower = new Map(Object.keys(out).map((k) => [k.toLowerCase(), k]));
    for (const [k, v] of Object.entries(extra)) {
        const lower = k.toLowerCase();
        if (keysByLower.has(lower)) delete out[keysByLower.get(lower)];
        keysByLower.set(lower, k);
        out[k] = v;
    }
    return out;
}

export function resolveMaskedCustomHeaders(submitted, existing, sameBase = true) {
    const next = normalizeCustomHeaders(submitted);
    const prev = normalizeCustomHeaders(existing);
    const prevByLower = new Map(Object.entries(prev).map(([k, v]) => [k.toLowerCase(), v]));
    const out = {};
    for (const [k, v] of Object.entries(next)) {
        if (/^\*+$/.test(v)) {
            if (sameBase && prevByLower.has(k.toLowerCase())) {
                out[k] = prevByLower.get(k.toLowerCase());
            }
            continue;
        }
        out[k] = v;
    }
    return out;
}

export async function postChatCompletion({ transport, url, key, body, headers = null, stream = true, idleMs = 90000, totalMs = 60000, signal = null, onDelta = null }) {
    const effectiveTotalMs = Number(totalMs) > 0 ? Number(totalMs) : 60000;
    const attemptOnce = async (useStream) => {
        const ctrl = new AbortController();
        let timedOut = '';
        let timer = null;
        const arm = (ms, why) => {
            if (timer) clearTimeout(timer);
            if (ms > 0) {
                timer = setTimeout(() => {
                    timedOut = why;
                    ctrl.abort();
                }, ms);
            }
        };
        const onOuterAbort = () => ctrl.abort();
        if (signal) {
            if (signal.aborted) ctrl.abort();
            else signal.addEventListener('abort', onOuterAbort, { once: true });
        }
        const reqBody = { ...body };
        if (useStream) {
            reqBody.stream = true;
            reqBody.stream_options = { include_usage: true };
        }
        const idleWhy = `流式响应超过 ${Math.round(idleMs / 1000)} 秒没有收到数据`;
        if (useStream) arm(idleMs, idleWhy);
        else arm(effectiveTotalMs, `请求超过 ${Math.round(effectiveTotalMs / 1000)} 秒未完成`);
        let reader = null;
        let streamDone = false;
        try {
            const resp = await fetchWithStCorsProxyFallback(fetch, url, {
                method: 'POST',
                headers: mergeRequestHeaders(
                    {
                        'Content-Type': 'application/json',
                        Accept: useStream ? 'text/event-stream, application/json' : 'application/json',
                        Authorization: `Bearer ${key}`,
                    },
                    headers
                ),
                body: safeJsonStringify(reqBody),
                signal: ctrl.signal,
            });
            if (!resp.ok) {
                const errTxt = await resp.text().catch(() => '');
                const err = new Error(`HTTP ${resp.status}: ${errTxt.slice(0, 200)}`);
                err.status = resp.status;
                const ra = resp.headers && resp.headers.get ? resp.headers.get('retry-after') : null;
                if (ra) {
                    const sec = Number(ra);
                    const ts = Date.parse(ra);
                    if (Number.isFinite(sec) && sec > 0) err.retryAfterMs = Math.round(sec * 1000);
                    else if (Number.isFinite(ts)) err.retryAfterMs = Math.max(0, ts - Date.now());
                }
                throw err;
            }
            const ct = String((resp.headers && resp.headers.get && resp.headers.get('content-type')) || '');
            const plainJson = /json/i.test(ct) && !/event-stream/i.test(ct);
            if (!useStream || plainJson || !resp.body || typeof resp.body.getReader !== 'function') {
                // Endpoint ignored `stream` and answered with a normal JSON body: accept it as-is.
                return parseChatPayloadText(await resp.text());
            }
            const acc = createChatStreamAccumulator(onDelta);
            reader = resp.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let buf = '';
            for (;;) {
                const { value, done } = await reader.read();
                if (done) {
                    streamDone = true;
                    break;
                }
                arm(idleMs, idleWhy);
                buf += decoder.decode(value, { stream: true });
                let nl;
                while ((nl = buf.indexOf('\n')) >= 0) {
                    acc.feedLine(buf.slice(0, nl));
                    buf = buf.slice(nl + 1);
                }
            }
            buf += decoder.decode();
            if (buf) buf.split(/\r?\n/).forEach((l) => acc.feedLine(l));
            return acc.finish();
        } catch (err) {
            if (timedOut && !(signal && signal.aborted)) {
                const e = new Error(`LLM ${timedOut}`);
                e.name = 'TimeoutError';
                throw e;
            }
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onOuterAbort);
            if (reader) {
                if (!streamDone) {
                    try {
                        if (!ctrl.signal.aborted) ctrl.abort();
                    } catch (_) {}
                    try {
                        await reader.cancel();
                    } catch (_) {}
                }
                try {
                    reader.releaseLock();
                } catch (_) {}
            }
        }
    };
    if (!stream || transport?.streamUnsupported) return attemptOnce(false);
    try {
        return await attemptOnce(true);
    } catch (err) {
        if (err && [400, 404, 415, 422].includes(err.status)) {
            // Some relays reject `stream` / `stream_options`; fall back to a plain request once.
            const result = await attemptOnce(false);
            // Only remember a successful fallback within this Agent search.
            if (transport) transport.streamUnsupported = true;
            return result;
        }
        throw err;
    }
}

/** Parse a response body that should be JSON, tolerating an SSE body sent without the SSE content-type. */
export function parseChatPayloadText(txt) {
    const s = String(txt || '');
    try {
        return JSON.parse(s);
    } catch (_) {
        if (/^\s*data:/m.test(s)) {
            const acc = createChatStreamAccumulator(null);
            s.split(/\r?\n/).forEach((l) => acc.feedLine(l));
            return acc.finish();
        }
        throw new Error(`LLM 返回无法解析：${s.slice(0, 160)}`);
    }
}

/** Accumulate OpenAI-style SSE chunks into a single non-stream chat completion. */
export function createChatStreamAccumulator(onDelta) {
    let content = '';
    let reasoning = '';
    let finishReason = null;
    let usage = null;
    let role = 'assistant';
    let sawChoice = false;
    let plain = '';
    const tools = [];
    const emit = (kind, text) => {
        if (typeof onDelta !== 'function') return;
        try {
            onDelta({
                kind,
                text,
                contentChars: content.length,
                reasoningChars: reasoning.length,
                toolNames: tools.filter(Boolean).map((t) => t.function.name),
            });
        } catch (_) {}
    };
    return {
        feedLine(rawLine) {
            const line = String(rawLine || '').replace(/\r$/, '');
            if (!line.startsWith('data:')) {
                // Not SSE: keep it, in case the whole body is a plain JSON object.
                if (line.trim() && !line.startsWith(':') && !/^(event|id|retry):/.test(line)) plain += line + '\n';
                return;
            }
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') return;
            let j;
            try {
                j = JSON.parse(data);
            } catch (_) {
                return;
            }
            if (j && j.error) {
                const m = typeof j.error === 'string' ? j.error : j.error.message || JSON.stringify(j.error);
                throw new Error(`LLM 流式错误：${String(m).slice(0, 200)}`);
            }
            if (j && j.usage) usage = j.usage;
            const ch = j && Array.isArray(j.choices) ? j.choices[0] : null;
            if (!ch) return;
            sawChoice = true;
            if (ch.finish_reason) finishReason = ch.finish_reason;
            const d = ch.delta || ch.message || {};
            if (d.role) role = d.role;
            if (typeof d.content === 'string' && d.content) {
                content += d.content;
                emit('content', d.content);
            }
            const r =
                typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
            if (r) {
                reasoning += r;
                emit('reasoning', r);
            }
            if (Array.isArray(d.tool_calls)) {
                for (const tc of d.tool_calls) {
                    if (!tc) continue;
                    let idx = Number.isInteger(tc.index) ? tc.index : -1;
                    if (idx >= 0 && tc.id && tools[idx]?.id && tools[idx].id !== tc.id) {
                        const existing = tools.findIndex((t) => t && t.id === tc.id);
                        idx = existing >= 0 ? existing : tools.length;
                    }
                    if (idx < 0) {
                        // Some relays omit `index`: a new id or new function name starts a new call, otherwise append to the last one.
                        const last = tools.length - 1;
                        const newId = tc.id && tools[last]?.id && tools[last].id !== tc.id;
                        const newFn = !tc.id && tc.function?.name && tools[last]?.function?.name;
                        idx = last < 0 || newId || newFn ? tools.length : last;
                    }
                    const slot = tools[idx] || (tools[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } });
                    if (tc.id) slot.id = tc.id;
                    if (tc.type) slot.type = tc.type;
                    const fn = tc.function || {};
                    if (fn.name && !slot.function.name) {
                        slot.function.name = fn.name;
                        emit('tool', fn.name);
                    }
                    if (typeof fn.arguments === 'string') slot.function.arguments += fn.arguments;
                    else if (fn.arguments && typeof fn.arguments === 'object') slot.function.arguments = JSON.stringify(fn.arguments);
                }
            }
        },
        finish() {
            if (!sawChoice && plain.trim()) return parseChatPayloadText(plain);
            if (!sawChoice) throw new Error('LLM 流式响应为空');
            const calls = tools.filter(Boolean).map((t, i) => ({ ...t, id: t.id || `call_${i}` }));
            const message = { role, content: content || (calls.length ? null : '') };
            if (reasoning) message.reasoning_content = reasoning;
            if (calls.length) message.tool_calls = calls;
            return { choices: [{ index: 0, message, finish_reason: finishReason }], usage };
        },
    };
}

const stCorsProxyOrigins = new Set();
let cachedStProxyCsrf = '';

function isCorsLikeFetchError(err) {
    return err?.name === 'TypeError' && /fetch|network|cors/i.test(String(err?.message || ''));
}

function isStBrowser() {
    if (typeof window === 'undefined' || typeof location === 'undefined') return '';
    if (!/^https?:$/i.test(String(location.protocol || ''))) return '';
    // A standalone workbench tab has no parent SillyTavern context.
    let hasSt = Boolean(globalThis?.SillyTavern) || location.pathname?.includes('/scripts/extensions/third-party/');
    if (!hasSt) {
        try {
            hasSt = Boolean(window.parent && window.parent !== window && window.parent.SillyTavern);
        } catch (_) {}
    }
    return hasSt;
}

function getStCrossOriginProxyOrigin(url) {
    if (!isStBrowser()) return '';
    try {
        const parsed = new URL(String(url || ''));
        if (!/^https?:$/i.test(parsed.protocol)) return '';
        if (parsed.origin === location.origin) return '';
        return parsed.origin;
    } catch (_) {
        return '';
    }
}

async function getStProxyCsrfToken(runnerFetch, forceRefresh = false, signal = undefined) {
    if (!forceRefresh) {
        try {
            const h = globalThis?.SillyTavern?.getContext?.()?.getRequestHeaders?.();
            const t = h?.['X-CSRF-Token'] || h?.['x-csrf-token'];
            if (t) return String(t);
        } catch (_) {}
        try {
            if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
                const h = window.parent.SillyTavern?.getContext?.()?.getRequestHeaders?.();
                const t = h?.['X-CSRF-Token'] || h?.['x-csrf-token'];
                if (t) return String(t);
            }
        } catch (_) {}
        if (cachedStProxyCsrf) return cachedStProxyCsrf;
    }
    try {
        const r = await runnerFetch('/csrf-token', { cache: 'no-store', ...(signal ? { signal } : {}) });
        if (r?.ok) {
            const j = await r.json().catch(() => null);
            if (j && typeof j.token === 'string' && j.token) {
                cachedStProxyCsrf = j.token;
                return cachedStProxyCsrf;
            }
        }
    } catch (err) {
        if (signal?.aborted) throw err;
    }
    return '';
}

async function fetchViaStCorsProxy(runnerFetch, url, init) {
    const proxyUrl = `/proxy/${encodeURIComponent(url)}`;
    const send = async (forceRefreshCsrf) => {
        const csrf = await getStProxyCsrfToken(runnerFetch, forceRefreshCsrf, init?.signal);
        const headers = { ...(init?.headers || {}) };
        if (csrf && !headers['X-CSRF-Token'] && !headers['x-csrf-token']) {
            headers['X-CSRF-Token'] = csrf;
        }
        return runnerFetch(proxyUrl, { ...init, headers });
    };
    let res = await send(false);
    if (res.status === 403) {
        const txt = await res.clone().text().catch(() => '');
        if (/csrf/i.test(txt)) {
            res = await send(true);
        }
    }
    if (res.status === 404 || res.status === 403) {
        const txt = await res.clone().text().catch(() => '');
        if (/cors\s*proxy is disabled|enableCorsProxy/i.test(txt)) {
            const err = new Error('酒馆未开启跨域代理，请在 config.yaml 设置 enableCorsProxy: true 并重启酒馆');
            err.isCorsProxyDisabled = true;
            throw err;
        }
    }
    return res;
}

const ST_PROXY_KEY = 'lorecodex.stProxyMode';

export async function getStProxyMode(config) {
    if (!isStBrowser()) return undefined;
    if (config === undefined && typeof indexedDB !== 'undefined') {
        const { idbGetMeta } = await import('./storage.js');
        config = await idbGetMeta('local_api_config', null);
    }
    const saved = config?.stProxyMode;
    if (saved === 'direct' || saved === 'proxy' || saved === 'auto') return saved;
    try {
        const mode = localStorage.getItem(ST_PROXY_KEY);
        return mode === 'direct' || mode === 'proxy' ? mode : 'auto';
    } catch {
        return 'auto';
    }
}

export async function fetchWithStCorsProxyFallback(runnerFetch, url, init, mode) {
    const crossOrigin = getStCrossOriginProxyOrigin(url);
    if (!crossOrigin) return runnerFetch(url, init);
    mode ??= await getStProxyMode();
    if (mode === 'direct') return runnerFetch(url, init);
    if (mode === 'proxy' || stCorsProxyOrigins.has(crossOrigin)) {
        return fetchViaStCorsProxy(runnerFetch, url, init);
    }
    try {
        return await runnerFetch(url, init);
    } catch (err) {
        if (init?.signal?.aborted || !isCorsLikeFetchError(err)) throw err;
        const proxyRes = await fetchViaStCorsProxy(runnerFetch, url, init);
        if (proxyRes.ok) stCorsProxyOrigins.add(crossOrigin);
        return proxyRes;
    }
}

const QUOTA_EXHAUSTED_RE = /insufficient[_\s-]*quota|billing|credit(?:s)?\s*(?:exhausted|depleted|limit)|quota\s*(?:exceeded|exhausted|depleted)/i;

const PAYLOAD_LIMIT_RE = new RegExp(
    [
        'payload\\s*too\\s*large',
        'request\\s*(?:entity\\s*)?too\\s*large',
        'content\\s*too\\s*large',
        'body\\s*(?:is\\s*)?too\\s*(?:large|big)',
        'too\\s*many\\s*(?:questions|items|documents|entries|tokens?)',
        'at\\s*most\\s*\\d+\\s*(?:questions|items|documents|entries|tokens?)',
        'max(?:imum)?\\s*(?:number\\s*of\\s*)?(?:\\d+\\s*)?(?:questions|items|documents|entries|batch\\s*size)(?:\\s*(?:exceed(?:ed)?|reached|limit|allowed|is\\b))?',
        '(?:questions|items|documents|entries)\\s*(?:limit|count)\\s*(?:exceed(?:ed)?|reached)',
        'input\\s*tokens?\\s*(?:per\\s*minute|limit|exceed(?:ed)?|too\\s*large)',
        'tokens?\\s*per\\s*minute',
        'tpm\\s*(?:limit|exceed(?:ed)?)',
        'token\\s*limit\\s*(?:exceed(?:ed)?|reached)',
        'context[_\\s-]*(?:length|window|size)?\\s*(?:exceed(?:ed)?|overflow|limit|too\\s*long)',
        'max(?:imum)?[_\\s-]*(?:context|token|input|content|prompt|request|body|payload)[_\\s-]*(?:length|size|tokens?|limit)?\\s*(?:exceed(?:ed)?|reached|is\\b)',
        'input\\s*(?:is\\s*)?too\\s*long',
        'prompt\\s*(?:is\\s*)?too\\s*long',
    ].join('|'),
    'i'
);

/**
 * Shared detector for payload / batch-size / per-request token capacity errors.
 * Explicitly excludes ordinary RPM rate limits ("rate limit exceeded") and quota exhaustion.
 */
export function isPayloadLimitMessage(text) {
    const msg = String(text || '');
    if (!msg) return false;
    if (QUOTA_EXHAUSTED_RE.test(msg)) return false;
    return PAYLOAD_LIMIT_RE.test(msg);
}

/**
 * Shared gate for deciding whether a failed Decision/Rerank batch should be split in half.
 * - 413: always split
 * - 400/422/500: split only when message explicitly indicates payload/question-count/token-capacity overflow
 * - 429: split only when flagged as token-capacity limit (e.g. input tokens per minute), never on ordinary RPM or quota limits
 * - 502/503/504: never split (handled via bounded backoff retry)
 */
export function isSplittableLimitError(err) {
    const st = Number(err?.status || 0);
    const msg = String(err?.message || '');
    if (st === 413) return true;
    if (st === 500 || st === 400 || st === 422) return isPayloadLimitMessage(msg);
    if (st === 429) return Boolean(err?.isTokenLimit) || isPayloadLimitMessage(msg);
    return false;
}
