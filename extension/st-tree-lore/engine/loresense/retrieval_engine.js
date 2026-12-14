/**
 * LoreSense - Zero-Vector Full-Catalog Semantic Worldbook Retrieval Engine
 *
 * Design pillars:
 * 1. Never gate semantic models behind keywords: in rerank / decision / hybrid modes,
 *    EVERY active green-dot entry is evaluated semantically. Keywords act as boost, never gatekeeper.
 * 2. Never truncate individual entry bodies; no artificial small entry count cap.
 * 3. Optional 1-shot lightweight LLM intent rewrite before semantic sweep; otherwise pure 0-LLM.
 * 4. Hard timeout circuit breaker (default 2500ms) -> silent local fallback; 0ms Swipe cache.
 */

import {
    matchEntryLexical,
    buildLinkGraph,
    buildScanCardText,
    isExternalIndexedEntry,
} from './worldbook_adapter.js';
import { buildRpQuery, sanitizeSurrogates, resolveOptionalLimit, createTimeoutAbort } from './query_builder.js';

function normalizeCustomHeaders(input) {
    if (!input) return {};
    let obj = input;
    if (typeof input === 'string') {
        const raw = input.trim();
        if (!raw) return {};
        if (raw.startsWith('{')) {
            try { obj = JSON.parse(raw); } catch (_) { return {}; }
        } else {
            obj = {};
            for (const line of raw.split(/\r?\n/)) {
                const s = line.trim();
                if (!s || s.startsWith('#')) continue;
                const idx = s.indexOf(':');
                if (idx > 0) obj[s.slice(0, idx).trim()] = s.slice(idx + 1).trim();
            }
        }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        const name = String(k || '').trim();
        if (!name || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || v === null || v === undefined) continue;
        out[name] = String(v).replace(/[\r\n]+/g, ' ').trim();
    }
    return out;
}

const RERANK_CHUNK_SIZE = 30;
const RERANK_DEFAULT_QUERY_MAX_CHARS = 500;
function isSplittableLimitError(err) {
    const st = Number(err?.status || 0);
    const msg = String(err?.message || '');
    if (st === 413) return true;
    if (st === 429) return Boolean(err?.isTokenLimit) || /token|tpm|too large|exceed/i.test(msg);
    if (st === 400 || st === 422) {
        if (/unknown parameter|api.?key|unrecognized|not found|invalid.*model|permission|unauthorized/i.test(msg)) {
            return false;
        }
        return true;
    }
    return false;
}

async function runWithAutoSplit(items, runSingleBatch, signal = null, depth = 0) {
    try {
        return [await runSingleBatch(items)];
    } catch (err) {
        if (signal?.aborted) throw err;
        const st = Number(err?.status || 0);
        // Cap 429 splits at depth < 2 (at most 4 chunks) so an exhausted-quota key never triggers a 2N-1 429 storm.
        const allowedByDepth = st === 429 ? depth < 2 : true;
        if (isSplittableLimitError(err) && allowedByDepth && items.length > 1) {
            const mid = Math.ceil(items.length / 2);
            const [left, right] = await Promise.all([
                runWithAutoSplit(items.slice(0, mid), runSingleBatch, signal, depth + 1),
                runWithAutoSplit(items.slice(mid), runSingleBatch, signal, depth + 1),
            ]);
            return [...left, ...right];
        }
        throw err;
    }
}
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_SWIPE_CACHE_TTL_MS = 120000;
const MAX_SWIPE_CACHE_ENTRIES = 32;
const DEFAULT_VIBE_FLOOR = 0.25;

const DECISION_REL_CRITERIA = ['无关', '边缘提及', '相关', '核心必备'];
const DECISION_VIBE_CRITERIA = {
    true: '情绪氛围契合当前对话基调，自然不出戏',
    false: '氛围违和、过重/沉重黑历史打断日常，会出戏',
};
const DECISION_NEED_CRITERIA = {
    true: '当前剧情满足触发时机，或主模型下一轮回复需要/能自然用到此设定以保持人设与世界观一致',
    false: '与当前情节无关的背景噪音，当前无需注入',
};

/** @type {Map<string, { ts: number, result: object }>} */
const swipeCache = new Map();

const DECISION_429_COOLDOWN_MS = 45000;
let decisionKeyRot = 0;
const decisionKeyCooldownUntil = new Map();
const decisionSchemaCache = new Map(); // url -> 'state' | 'input'

export function clearSwipeCache() {
    swipeCache.clear();
    decisionKeyCooldownUntil.clear();
    decisionSchemaCache.clear();
    decisionKeyRot = 0;
}

function getEntryId(entry, idx = 0) {
    if (entry?.id !== undefined && entry?.id !== null) return String(entry.id);
    if (entry?.uid !== undefined && entry?.uid !== null) return String(entry.uid);
    return `entry_${idx}`;
}

function getEntryTitle(entry, fallbackId) {
    const t = entry?.title || entry?.comment || entry?.name || '';
    if (t) return String(t).trim();
    const keys = Array.isArray(entry?.keys) ? entry.keys : Array.isArray(entry?.key) ? entry.key : [];
    return keys[0] ? String(keys[0]).trim() : fallbackId;
}

function tokenizeMixed(text) {
    const clean = sanitizeSurrogates(String(text || '')).toLowerCase();
    const tokens = [];
    const latinRe = /[a-z0-9_]{2,}/g;
    let m;
    while ((m = latinRe.exec(clean)) !== null) tokens.push(m[0]);

    const cjkRe = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
    while ((m = cjkRe.exec(clean)) !== null) {
        const run = m[0];
        if (run.length === 1) {
            tokens.push(run);
        } else {
            for (let i = 0; i < run.length - 1; i++) {
                tokens.push(run.slice(i, i + 2));
            }
        }
    }
    return tokens;
}

function countTerms(tokens) {
    const tf = new Map();
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        tf.set(t, (tf.get(t) || 0) + 1);
    }
    return tf;
}

/**
 * Pure JS zero-dependency Chinese-English hybrid BM25F over title / keys / content.
 * Returns Map<entryId, normalizedScore in [0, 1]>.
 */
export function computeBm25Scores(entries = [], queryText = '') {
    const scores = new Map();
    if (!Array.isArray(entries) || entries.length === 0) return scores;

    const queryTokens = tokenizeMixed(queryText);
    if (queryTokens.length === 0) {
        entries.forEach((e, i) => scores.set(getEntryId(e, i), 0));
        return scores;
    }

    const uniqueTerms = Array.from(new Set(queryTokens));
    const querySet = new Set(uniqueTerms);

    const k1 = 1.5;
    const fields = [
        { name: 'title', weight: 3.0, b: 0.5 },
        { name: 'keys', weight: 2.5, b: 0.4 },
        { name: 'content', weight: 1.0, b: 0.75 },
    ];

    const N = entries.length;
    const df = new Map();
    const totals = { title: 0, keys: 0, content: 0 };
    const docs = new Array(N);

    for (let i = 0; i < N; i++) {
        const e = entries[i] || {};
        const id = getEntryId(e, i);
        const titleToks = tokenizeMixed(getEntryTitle(e, id));
        const keyList = Array.isArray(e.keys) ? e.keys : Array.isArray(e.key) ? e.key : [];
        const keysToks = tokenizeMixed(keyList.join(' '));
        const contentToks = tokenizeMixed(e.content || '');

        totals.title += titleToks.length;
        totals.keys += keysToks.length;
        totals.content += contentToks.length;

        const tfs = {
            title: countTerms(titleToks),
            keys: countTerms(keysToks),
            content: countTerms(contentToks),
        };
        const lens = {
            title: titleToks.length,
            keys: keysToks.length,
            content: contentToks.length,
        };

        const present = new Set();
        for (const f of fields) {
            for (const term of tfs[f.name].keys()) {
                if (querySet.has(term)) present.add(term);
            }
        }
        for (const term of present) df.set(term, (df.get(term) || 0) + 1);
        docs[i] = { id, tfs, lens };
    }

    const avgLens = {
        title: Math.max(1, totals.title / N),
        keys: Math.max(1, totals.keys / N),
        content: Math.max(1, totals.content / N),
    };

    let maxRaw = 0;
    const rawScores = new Array(N);
    for (let i = 0; i < N; i++) {
        const doc = docs[i];
        let sum = 0;
        for (const term of uniqueTerms) {
            const docFreq = df.get(term) || 0;
            if (docFreq === 0) continue;
            const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
            let pseudoTf = 0;
            for (const f of fields) {
                const tf = doc.tfs[f.name].get(term) || 0;
                if (tf === 0) continue;
                const norm = 1 - f.b + f.b * (doc.lens[f.name] / avgLens[f.name]);
                pseudoTf += f.weight * (tf / Math.max(0.25, norm));
            }
            if (pseudoTf > 0) {
                sum += idf * ((pseudoTf * (k1 + 1)) / (pseudoTf + k1));
            }
        }
        rawScores[i] = sum;
        if (sum > maxRaw) maxRaw = sum;
    }

    for (let i = 0; i < N; i++) {
        scores.set(docs[i].id, maxRaw > 0 ? Number((rawScores[i] / maxRaw).toFixed(4)) : 0);
    }
    return scores;
}

function resolveRerankEndpoint(rawBase) {
    const clean = String(rawBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|models)$/i, '')
        .replace(/\/+$/, '');
    if (!clean) return '';
    return /\/rerank$/i.test(clean) ? clean : `${clean}/rerank`;
}

/**
 * Standard Cross-Encoder `/rerank` API call (SiliconFlow / Cohere / Jina / BGE / Qwen3-Reranker).
 */
export async function requestRerankApi(
    query,
    documents,
    rerankCfg = {},
    { signal = null, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {}
) {
    const q = sanitizeSurrogates(String(query || '')).trim();
    const docs = Array.isArray(documents)
        ? documents.map((d) => sanitizeSurrogates(String(d ?? '')).trim())
        : [];
    if (!q || docs.length === 0) return [];

    const endpoint = resolveRerankEndpoint(rerankCfg.baseUrl || rerankCfg.apiUrl || rerankCfg.rerankBase || rerankCfg.endpoint);
    const apiKey = String(rerankCfg.apiKey || rerankCfg.rerankKey || '').trim();
    const model = String(rerankCfg.model || rerankCfg.rerankModel || '').trim();
    const runnerFetch = rerankCfg.fetchImpl || fetchImpl;

    if (!endpoint || !model || typeof runnerFetch !== 'function') {
        throw new Error('Rerank API 未配置完整（需要 baseUrl 与 model）');
    }

    const { signal: mergedSignal, cleanup } = createTimeoutAbort(signal, timeoutMs);
    try {
        const headers = {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            ...normalizeCustomHeaders(rerankCfg.headers),
        };
        const res = await runnerFetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model,
                query: q,
                documents: docs,
                return_documents: false,
            }),
            signal: mergedSignal,
        });
        if (!res.ok) {
            const errTxt = await res.text().catch(() => '');
            throw new Error(`Rerank HTTP ${res.status}: ${errTxt.slice(0, 140)}`);
        }
        const payload = await res.json();
        const rawList = Array.isArray(payload?.results)
            ? payload.results
            : Array.isArray(payload?.data?.results)
                ? payload.data.results
                : Array.isArray(payload?.data)
                    ? payload.data
                    : [];

        const out = [];
        for (let i = 0; i < rawList.length; i++) {
            const it = rawList[i];
            if (!it || typeof it !== 'object') continue;
            const idx = Number.isFinite(Number(it.index ?? it.document_index ?? it.documentIndex))
                ? Math.floor(Number(it.index ?? it.document_index ?? it.documentIndex))
                : i;
            const score = Number(it.relevance_score ?? it.relevanceScore ?? it.score ?? it.rerank_score);
            if (idx >= 0 && idx < docs.length && Number.isFinite(score)) {
                out.push({ index: idx, relevanceScore: score });
            }
        }
        return out;
    } finally {
        cleanup();
    }
}

function isSystemOneProtocol(base = '', model = '') {
    const b = String(base || '').toLowerCase();
    const m = String(model || '').toLowerCase();
    return b.includes('/systemone') || m.startsWith('subq-');
}

function resolveDecisionEndpoint(base = '', model = '') {
    const raw = String(base || '').trim().replace(/\/+$/, '');
    const sysOne = isSystemOneProtocol(raw, model);
    if (!raw) {
        return sysOne
            ? 'https://api.subq.ai/v1/systemone'
            : 'https://generativelanguage.googleapis.com/v1beta/decisions';
    }
    if (sysOne) {
        if (/\/systemone$/i.test(raw)) return raw;
        if (/\/v1$/i.test(raw)) return `${raw}/systemone`;
        if (/^https?:\/\/[^/]+$/i.test(raw)) return `${raw}/v1/systemone`;
        return raw;
    }
    return raw;
}

/**
 * Decision API caller supporting Gemini Decisions (`v1beta/decisions`),
 * SystemOne (`subq-*` / `/systemone`), and OpenAI-compatible JSON fallback.
 */
export function parseDecisionKeys(raw) {
    const items = Array.isArray(raw) ? raw : String(raw || '').split(/[\r\n,;]+/);
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const k = String(item || '').trim();
        if (k && !/^\*+$/.test(k) && !seen.has(k)) {
            seen.add(k);
            out.push(k);
        }
    }
    return out;
}

function formatFetchError(err, label) {
    const msg = err?.message || 'error';
    if (err?.name === 'TypeError' && /fetch|network|cors/i.test(msg)) {
        return `${label} 网络或浏览器 CORS 跨域被拦截 (${msg})`;
    }
    return `${label} 超时或异常 (${msg})`;
}

export async function requestDecisionApi(
    sharedInput,
    questions,
    decisionCfg = {},
    { signal = null, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {}
) {
    const rawBase = String(decisionCfg.baseUrl || decisionCfg.apiUrl || decisionCfg.decisionBase || decisionCfg.endpoint || '').trim();
    const candidateKeys = parseDecisionKeys(decisionCfg.decisionKeys || decisionCfg.apiKey || decisionCfg.decisionKey || '');
    const model = String(decisionCfg.model || decisionCfg.decisionModel || '').trim();
    const runnerFetch = decisionCfg.fetchImpl || fetchImpl;

    if (!candidateKeys.length && !rawBase) {
        throw new Error('Decision API 未配置');
    }

    const trimmedBase = rawBase.replace(/\/+$/, '');
    const isOpenAiChat = /\/chat\/completions$/i.test(trimmedBase);
    const isSysOne = !isOpenAiChat && isSystemOneProtocol(trimmedBase, model);
    const url = isOpenAiChat ? trimmedBase : resolveDecisionEndpoint(trimmedBase, model);
    const effectiveModel = model || (isSysOne ? 'subq-snap-1.3' : 'gemini-decision-1');

    const sanitizedInput = sanitizeSurrogates(String(sharedInput || ''));
    const buildBody = (schema) => {
        if (isOpenAiChat) {
            const obj = {
                model: effectiveModel,
                messages: [
                    {
                        role: 'system',
                        content:
                            '你是世界书门控评估器。仅输出合法 JSON：' +
                            '{"decisions":[{"index":0,"id":"条目id","relevance":0.0,"vibe":0.0,"need":0.0,"reason":"简短理由"}]}。' +
                            '对输入中每个 [E{index}] 条目评估 relevance(0-1)、vibe(0-1，防日常误弹沉重黑历史出戏)、need(0-1)。若条目包含「触发时机」，优先对照触发时机与当前剧情的匹配度判断，不要输出额外说明。',
                    },
                    { role: 'user', content: sanitizedInput },
                ],
            };
            if (decisionCfg.temperature !== undefined && decisionCfg.temperature !== null && decisionCfg.temperature !== '' && Number.isFinite(Number(decisionCfg.temperature))) {
                obj.temperature = Number(decisionCfg.temperature);
            }
            const mt = Number(decisionCfg.maxTokens);
            if (Number.isFinite(mt) && mt > 0) obj.max_tokens = Math.floor(mt);
            const re = String(decisionCfg.reasoningEffort || '').trim().toLowerCase();
            if (re) obj.reasoning_effort = re;
            return JSON.stringify(obj);
        }
        if (schema === 'state') {
            return JSON.stringify({ model: effectiveModel, state: sanitizedInput, questions });
        }
        // Gemini Decisions (`input` schema) rejects object criteria `{ true, false }` on `noul` questions;
        // fold guidance into `instructions` and omit object `criteria`.
        const inputQuestions = {};
        for (const [k, q] of Object.entries(questions || {})) {
            if (q?.type === 'noul' && q.criteria && typeof q.criteria === 'object' && !Array.isArray(q.criteria)) {
                const { criteria, ...rest } = q;
                const hint = criteria.true ? `（是：${criteria.true}）` : '';
                inputQuestions[k] = hint && !String(rest.instructions || '').includes(criteria.true)
                    ? { ...rest, instructions: `${rest.instructions || ''}${hint}` }
                    : rest;
            } else {
                inputQuestions[k] = q;
            }
        }
        return JSON.stringify({ model: effectiveModel, input: sanitizedInput, questions: inputQuestions });
    };
    const cachedSchema = isOpenAiChat ? 'chat' : decisionSchemaCache.get(url);
    const initialSchema = cachedSchema || (isSysOne ? 'state' : 'input');
    const schemasToTry = isOpenAiChat || cachedSchema
        ? [initialSchema]
        : [initialSchema, initialSchema === 'state' ? 'input' : 'state'];

    const now = Date.now();
    let orderedKeys;
    if (candidateKeys.length === 0) {
        orderedKeys = [''];
    } else {
        const ready = candidateKeys.filter((k) => (decisionKeyCooldownUntil.get(k) || 0) <= now);
        if (!ready.length) {
            throw new Error('Decision 所有 API Key 均处于 429 冷却中');
        }
        const start = decisionKeyRot % ready.length;
        decisionKeyRot = (decisionKeyRot + 1) >>> 0;
        orderedKeys = [...ready.slice(start), ...ready.slice(0, start)];
    }

    const questionCount = questions && typeof questions === 'object' ? Object.keys(questions).length : 0;
    const { signal: mergedSignal, cleanup } = createTimeoutAbort(signal, timeoutMs);
    try {
        let lastErr = null;
        for (const apiKey of orderedKeys) {
            const headers = {
                'Content-Type': 'application/json; charset=utf-8',
                ...normalizeCustomHeaders(decisionCfg.headers),
            };
            if (apiKey) {
                if (!isOpenAiChat && (apiKey.startsWith('AIza') || apiKey.startsWith('AQ.') || (/\/v1beta\/decisions$/i.test(url) && !apiKey.startsWith('ya29.') && !apiKey.startsWith('sk-')))) {
                    headers['x-goog-api-key'] = apiKey;
                } else {
                    headers.Authorization = `Bearer ${apiKey}`;
                }
            }

            let hitRateLimit = false;
            let firstSchemaErr = null;
            for (let si = 0; si < schemasToTry.length; si++) {
                const schema = schemasToTry[si];
                const res = await runnerFetch(url, {
                    method: 'POST',
                    headers,
                    body: buildBody(schema),
                    signal: mergedSignal,
                });
                if (res.status === 429 && apiKey) {
                    const raw429 = await res.text().catch(() => '');
                    const isTokenLimit = /input token|token.*limit|too large|exceed/i.test(raw429);
                    const err429 = new Error(`Decision HTTP 429: ${raw429 ? raw429.slice(0, 140) : 'rate limited'}`);
                    err429.status = 429;
                    err429.isTokenLimit = isTokenLimit;
                    if (!isOpenAiChat && isTokenLimit && questionCount > 1) {
                        throw err429;
                    }
                    decisionKeyCooldownUntil.set(apiKey, Date.now() + DECISION_429_COOLDOWN_MS);
                    lastErr = err429;
                    hitRateLimit = true;
                    break;
                }
                if (!res.ok) {
                    const errTxt = await res.text().catch(() => '');
                    const err = new Error(`Decision HTTP ${res.status}: ${errTxt.slice(0, 140)}`);
                    err.status = res.status;
                    if (!firstSchemaErr) firstSchemaErr = err;
                    if (!isOpenAiChat && (res.status === 400 || res.status === 422) && si + 1 < schemasToTry.length) {
                        continue; // negotiate alternate state/input schema once on uncached endpoint
                    }
                    throw firstSchemaErr;
                }
                if (!isOpenAiChat) decisionSchemaCache.set(url, schema);
                return await res.json();
            }
            if (hitRateLimit) continue;
            if (firstSchemaErr) throw firstSchemaErr;
        }
        throw lastErr || Object.assign(new Error('Decision 所有 API Key 均触发 429 限流'), { status: 429 });
    } finally {
        cleanup();
    }
}

function resolveEffectiveMode(config = {}) {
    const raw = String(config.mode || 'auto').trim().toLowerCase();
    const hasRerank = Boolean((config.rerankBase || config.rerankApiUrl) && (config.rerankModel || config.rerankApiKey || config.rerankKey));
    const hasDecision = Boolean(parseDecisionKeys(config.decisionKeys || config.decisionKey || config.decisionApiKey).length > 0 || (config.decisionBase || config.decisionApiUrl));

    if (raw === 'local') return 'local';
    if (raw === 'rerank') return hasRerank ? 'rerank' : 'local';
    if (raw === 'decision') return hasDecision ? 'decision' : 'local';
    if (raw === 'hybrid') {
        if (hasRerank && hasDecision) return 'hybrid';
        if (hasDecision) return 'decision';
        if (hasRerank) return 'rerank';
        return 'local';
    }
    // 'auto' or 'zero_llm': prefer full-catalog Decision over Rerank pre-filter when configured
    if (hasDecision) return 'decision';
    if (hasRerank) return 'rerank';
    return 'local';
}

function buildRerankQuery(queryBundle, semanticQuery, { maxChars = RERANK_DEFAULT_QUERY_MAX_CHARS } = {}) {
    const base = String(semanticQuery || '').trim();
    if (!Number.isFinite(maxChars) || maxChars <= 0 || base.length <= maxChars) return base;

    // Cross-encoder rerankers (e.g. bge-reranker-v2-m3 512 tokens) concatenate query + document.
    // Prioritize latest user input + entities + tail of recent dialogue so long AI prose cannot crowd out the user turn.
    const latest = String(queryBundle?.latestUserText || '').replace(/\s+/g, ' ').trim();
    const entities = Array.isArray(queryBundle?.mentionedEntities) ? queryBundle.mentionedEntities : [];
    const header = entities.length ? `[提及实体] ${entities.slice(0, 12).join('、')}\n` : '';
    const userPart = latest ? `[本轮输入] ${latest}` : '';
    const fixedLen = header.length + userPart.length;

    if (fixedLen >= maxChars) {
        return (header + userPart).slice(0, maxChars);
    }
    const tailBudget = maxChars - fixedLen - 12;
    if (tailBudget >= 60) {
        const recent = String(queryBundle?.qLex || base).replace(/\s+/g, ' ').trim();
        const tail = recent.length > tailBudget ? `…${recent.slice(-tailBudget)}` : recent;
        return `${header}[近期上下文] ${tail}\n${userPart}`.trim();
    }
    return `${header}${userPart}`.trim();
}

/**
 * Stratified round-robin chunking to avoid topical cluster bias across Rerank chunks.
 */
function stratifiedChunk(items, chunkSize = RERANK_CHUNK_SIZE) {
    if (items.length <= chunkSize) return [items];
    const numChunks = Math.ceil(items.length / chunkSize);
    const buckets = Array.from({ length: numChunks }, () => []);
    for (let i = 0; i < items.length; i++) {
        buckets[i % numChunks].push(items[i]);
    }
    return buckets.filter((b) => b.length > 0);
}

function clamp01(val, fallback) {
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
}

function parseDecisionAnswers(rawResponse, batch) {
    // Format A: Native Gemini Decisions / SystemOne { answers: { r_0: { score }, v_0: { noul }, n_0: { noul } } }
    if (rawResponse && rawResponse.answers && typeof rawResponse.answers === 'object' && Object.keys(rawResponse.answers).length > 0) {
        const ans = rawResponse.answers;
        return batch.map((_, i) => {
            const rAns = ans[`r_${i}`];
            let safeRaw = 0;
            let relNorm = 0;
            if (rAns && rAns.score !== undefined && rAns.score !== null) {
                const n = Number(rAns.score);
                safeRaw = Number.isFinite(n) ? n : 0;
                relNorm = Math.max(0, Math.min(1, safeRaw / 3));
            } else {
                const n = Number(rAns?.noul ?? 0);
                safeRaw = Number.isFinite(n) ? n : 0;
                relNorm = Math.max(0, Math.min(1, safeRaw));
            }
            const vibe = ans[`v_${i}`]?.noul !== undefined ? clamp01(ans[`v_${i}`].noul, 0.5) : 0.8;
            const need = ans[`n_${i}`]?.noul !== undefined ? clamp01(ans[`n_${i}`].noul, 0) : relNorm;
            return { rel: relNorm, relRaw: safeRaw, vibe, need, reason: '' };
        });
    }

    // Format B: OpenAI-compatible JSON fallback { choices: [{ message: { content: '{"decisions":[...]}' } }] }
    const content = rawResponse?.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
        try {
            const objStart = content.indexOf('{');
            const arrStart = content.indexOf('[');
            let slice = content;
            if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
                const arrEnd = content.lastIndexOf(']');
                if (arrEnd > arrStart) slice = content.slice(arrStart, arrEnd + 1);
            } else if (objStart !== -1) {
                const objEnd = content.lastIndexOf('}');
                if (objEnd > objStart) slice = content.slice(objStart, objEnd + 1);
            }
            const parsed = JSON.parse(slice);
            const list = Array.isArray(parsed?.decisions) ? parsed.decisions : Array.isArray(parsed) ? parsed : [];
            const byId = new Map();
            const byIndex = new Map();
            for (const item of list) {
                if (!item || typeof item !== 'object') continue;
                const key = String(item.id ?? item.uid ?? '').trim();
                if (key) byId.set(key, item);
                const rawIdx = item.index ?? item.idx;
                if (rawIdx !== undefined && rawIdx !== null && rawIdx !== '') {
                    const numIdx = Number(String(rawIdx).replace(/^E/i, ''));
                    if (Number.isFinite(numIdx)) byIndex.set(Math.floor(numIdx), item);
                }
            }
            return batch.map((c, idx) => {
                const hit = byIndex.get(idx) || byId.get(c.id) || byId.get(String(c.entry.uid)) || byId.get(`E${idx}`);
                if (!hit) return { rel: 0, relRaw: 0, vibe: 0.5, need: 0, reason: '' };
                const rel = clamp01(hit.relevance ?? hit.rel ?? (hit.inject ? 0.85 : 0.1), 0);
                const vibe = clamp01(hit.vibe ?? 0.85, 0.5);
                const need = clamp01(hit.need ?? (hit.inject === false ? 0.1 : rel), 0);
                return {
                    rel,
                    relRaw: rel * 3,
                    vibe,
                    need,
                    reason: String(hit.reason || ''),
                };
            });
        } catch {
            // Fall through
        }
    }

    return null;
}

/**
 * Full 4-stage semantic worldbook retrieval pipeline.
 */
export async function runSemanticWorldbookSearch({
    entries = [],
    chatMessages,
    messages,
    runtimeState = {},
    config = {},
    context = {},
    fetchImpl = fetch,
    signal = null,
} = {}) {
    const t0 = Date.now();
    const msgs = Array.isArray(chatMessages) ? chatMessages : Array.isArray(messages) ? messages : [];
    const charName = String(context.charName || context.char || '');
    const userName = String(context.userName || context.user || '');
    const sceneNote = String(context.sceneNote || '');
    const aliases = config.aliases || context.aliases || {};
    const lim = config.retrievalLimits && typeof config.retrievalLimits === 'object' ? config.retrievalLimits : {};
    const timeoutMs = Math.max(200, Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS);
    const vibeFloor = Number.isFinite(Number(config.vibeFloor)) ? Number(config.vibeFloor) : DEFAULT_VIBE_FLOOR;
    const chunkSize = resolveOptionalLimit(lim.rerankChunkSize ?? config.rerankChunkSize ?? config.chunkSize, RERANK_CHUNK_SIZE);
    const scanCardMaxChars = resolveOptionalLimit(lim.scanCardMaxChars ?? config.scanCardMaxChars, 2000);
    const rerankQueryMaxChars = resolveOptionalLimit(lim.rerankQueryMaxChars ?? config.rerankQueryMaxChars, RERANK_DEFAULT_QUERY_MAX_CHARS);
    const turnMaxChars = resolveOptionalLimit(lim.turnMaxChars ?? config.turnMaxChars, Infinity);
    const decisionMaxQuestions = resolveOptionalLimit(lim.decisionBatchSize ?? config.decisionBatchSize, Infinity);
    const hybridDecisionCap = resolveOptionalLimit(lim.hybridDecisionCap ?? config.hybridDecisionCap, Infinity);
    const linkMaxSeeds = resolveOptionalLimit(lim.linkMaxSeeds ?? config.linkMaxSeeds, 24);
    const linkMaxEdges = resolveOptionalLimit(lim.linkMaxEdgesPerNode ?? config.linkMaxEdgesPerNode, 12);

    const prevTurn = Number(runtimeState?.turnCounter ?? context.turnIndex ?? 0);
    const currentTurn = Number.isFinite(Number(context.turnIndex)) ? Number(context.turnIndex) : prevTurn + 1;
    const stickyMap = { ...(runtimeState?.stickyMap || {}) };
    const cooldownMap = { ...(runtimeState?.cooldownMap || {}) };
    const mutedSet = new Set([
        ...(Array.isArray(runtimeState?.mutedIds) ? runtimeState.mutedIds.map(String) : []),
        ...(Array.isArray(config.mutedIds) ? config.mutedIds.map(String) : []),
    ]);

    // Stage 0: Partition constant, cooldown, delay, muted, sticky, active pool
    const pinned = [];
    const activeEntries = [];
    const activeStickyEntries = [];
    const entryMap = new Map();
    let skippedExternalCount = 0;

    entries.forEach((entry, idx) => {
        if (!entry || entry.disabled || entry.disable) return;
        const id = getEntryId(entry, idx);
        const normalizedEntry = entry.id ? entry : { ...entry, id, title: getEntryTitle(entry, id) };
        entryMap.set(id, normalizedEntry);

        if (mutedSet.has(id) || mutedSet.has(String(entry.uid))) return;

        if (normalizedEntry.constant) {
            pinned.push({
                entry: normalizedEntry,
                id,
                title: normalizedEntry.title,
                sources: ['constant'],
                score: 1.0,
                scores: { rel: 1, vibe: 1, need: 1 },
                reason: '蓝灯常驻',
            });
            return;
        }

        if (config.includeExternalIndexed !== true && isExternalIndexedEntry(normalizedEntry)) {
            skippedExternalCount++;
            return;
        }

        const delay = Number(normalizedEntry.delay || 0);
        if (delay > 0 && currentTurn < delay) return;

        const stickyUntil = Number(stickyMap[id] || 0);
        const isStickyNow = stickyUntil >= currentTurn;
        if (!isStickyNow) {
            const cdUntil = Number(cooldownMap[id] || 0);
            if (cdUntil > currentTurn) return;
        } else {
            activeStickyEntries.push(normalizedEntry);
        }
        activeEntries.push(normalizedEntry);
    });

    const stickyTitles = activeStickyEntries.map((e) => e.title);
    const queryBundle = buildRpQuery(msgs, {
        charName,
        userName,
        sceneNote,
        stickyTitles,
        aliases,
        scanDepth: Number(config.scanDepth) || 2,
        turnMaxChars,
        stripTags: config.stripTags || '',
        reasoningDelims: config.reasoningDelims || null,
    });

    const requestedMode = resolveEffectiveMode(config);
    const cfgSig = [
        config.decisionModel || '',
        config.decisionBase || config.decisionApiUrl || '',
        config.rerankModel || '',
        config.rerankBase || config.rerankApiUrl || '',
        config.vibeFloor ?? '',
        config.rerankThreshold ?? '',
    ].join('|');
    const fullCacheKey = `${String(context.chatId || '')}|${queryBundle.cacheKey}|${requestedMode}|${cfgSig}|${entries.length}|${[...mutedSet].sort().join(',')}`;

    // 0ms Swipe Cache check
    if (!config.bypassCache && swipeCache.has(fullCacheKey)) {
        const cached = swipeCache.get(fullCacheKey);
        if (Date.now() - cached.ts <= DEFAULT_SWIPE_CACHE_TTL_MS) {
            return {
                ...cached.result,
                tookMs: 0,
                reused: true,
                // Preserve runtimeState untouched on Swipe
                nextRuntimeState: {
                    chatId: runtimeState?.chatId || context.chatId || 'default',
                    turnCounter: prevTurn,
                    stickyMap,
                    cooldownMap,
                    mutedIds: Array.from(mutedSet),
                },
            };
        }
        swipeCache.delete(fullCacheKey);
    }

    if (!queryBundle.qLex && !queryBundle.qSem) {
        return {
            pinned,
            selected: [],
            dropped: [],
            skipped: pinned.length === 0,
            reason: '无有效对话内容',
            modeUsed: requestedMode,
            tookMs: Date.now() - t0,
            reused: false,
            nextRuntimeState: {
                chatId: runtimeState?.chatId || context.chatId || 'default',
                turnCounter: currentTurn,
                stickyMap,
                cooldownMap,
                mutedIds: Array.from(mutedSet),
            },
            trace: { stages: ['empty_query'] },
        };
    }

    // Stage 1A: Local exact lexical match + NOT_ANY/NOT_ALL guardrail + BM25F
    const semanticQuery = queryBundle.qSem;
    const lexicalScanText = queryBundle.qLex;
    const bm25Map = computeBm25Scores(activeEntries, semanticQuery);
    const lexicalMap = new Map();
    const excludedIds = new Set();

    for (const entry of activeEntries) {
        const res = matchEntryLexical(entry, lexicalScanText, { charName, userName });
        lexicalMap.set(entry.id, res);
        if (res.excluded) excludedIds.add(entry.id);
    }

    const eligibleEntries = activeEntries.filter((e) => !excludedIds.has(e.id));
    const stickySet = new Set(activeStickyEntries.map((e) => e.id));

    // Stage 1B: Full-catalog semantic sweep (EVERY eligible green-dot entry is evaluated!)
    const rerankScoreMap = new Map();
    let modeUsed = requestedMode;
    let fallbackNote = '';

    if (eligibleEntries.length > 0 && (requestedMode === 'rerank' || requestedMode === 'hybrid')) {
        try {
            const rerankCfg = {
                baseUrl: config.rerankBase || config.rerankApiUrl || '',
                apiKey: config.rerankKey || config.rerankApiKey || '',
                model: config.rerankModel || 'bge-reranker-v2-m3',
                headers: config.customHeaders,
            };
            const rerankQuery = buildRerankQuery(queryBundle, semanticQuery, {
                maxChars: rerankQueryMaxChars,
            });
            const chunks = Number.isFinite(chunkSize) ? stratifiedChunk(eligibleEntries, chunkSize) : [eligibleEntries];
            const chunkResults = await Promise.all(
                chunks.map(async (slice) => {
                    const docs = slice.map((e) => buildScanCardText(e, { charName, userName, maxChars: scanCardMaxChars }));
                    const hits = await requestRerankApi(rerankQuery, docs, rerankCfg, {
                        signal,
                        timeoutMs,
                        fetchImpl,
                    });
                    return hits.map((h) => ({ id: slice[h.index].id, score: h.relevanceScore }));
                })
            );
            for (const list of chunkResults) {
                for (const { id, score } of list) {
                    rerankScoreMap.set(id, score);
                }
            }
        } catch (err) {
            if (signal?.aborted) throw err;
            fallbackNote = `${formatFetchError(err, 'Rerank')}，已静默退化`;
            modeUsed = requestedMode === 'hybrid' && (parseDecisionKeys(config.decisionKeys || config.decisionKey || config.decisionApiKey).length > 0 || config.decisionBase || config.decisionApiUrl)
                ? 'decision'
                : 'local';
        }
    }

    // Build initial scored candidate pool
    const candidateMap = new Map();
    const upsertCandidate = (entry, source, baseScore, provenance = '') => {
        const existing = candidateMap.get(entry.id);
        if (existing) {
            if (!existing.sources.includes(source)) existing.sources.push(source);
            if (baseScore > existing.baseScore) existing.baseScore = baseScore;
            if (provenance && !existing.provenance) existing.provenance = provenance;
            return;
        }
        candidateMap.set(entry.id, {
            id: entry.id,
            entry,
            title: entry.title,
            sources: [source],
            baseScore,
            rerankScore: rerankScoreMap.get(entry.id) ?? 0,
            bm25Score: bm25Map.get(entry.id) ?? 0,
            isExplicit: Boolean(lexicalMap.get(entry.id)?.matched),
            isSticky: stickySet.has(entry.id),
            matchedKeys: lexicalMap.get(entry.id)?.matchedKeys || [],
            provenance,
            scores: null,
            reason: '',
        });
    };

    const rerankThreshold = Number.isFinite(Number(config.rerankThreshold)) ? Number(config.rerankThreshold) : 0.42;

    for (const entry of eligibleEntries) {
        const lex = lexicalMap.get(entry.id);
        const bm25 = bm25Map.get(entry.id) ?? 0;
        const rr = rerankScoreMap.get(entry.id) ?? 0;

        if (stickySet.has(entry.id)) {
            upsertCandidate(entry, 'sticky', Math.max(0.75, rr, bm25));
        }
        if (lex?.matched) {
            upsertCandidate(entry, 'keyword', Math.max(0.82, rr, bm25));
        }
        if (rerankScoreMap.has(entry.id)) {
            if (rr >= Math.min(0.28, rerankThreshold) || modeUsed === 'hybrid') {
                upsertCandidate(entry, 'semantic', rr);
            }
        } else if (modeUsed === 'local' && bm25 >= 0.45) {
            upsertCandidate(entry, 'bm25', bm25 * 0.78);
        } else if (modeUsed === 'decision') {
            // Full-catalog Decision: EVERY eligible entry enters the pool!
            upsertCandidate(entry, 'semantic', Math.max(bm25, 0.2));
        }
    }

    // Stage 2: 2-Hop in-memory LinkGraph diffusion (1-2ms, zero extra API calls)
    if (config.enableLinkExpansion !== false && eligibleEntries.length > 1) {
        const rawHops = config.maxHops === 0 || config.maxHops === '0' ? 0 : (Number(config.maxHops) || 2);
        const maxHops = Number.isFinite(rawHops) && rawHops > 0 ? Math.floor(rawHops) : 0;
        if (maxHops > 0) {
        const linkGraph = buildLinkGraph(eligibleEntries);
        const sortedSeeds = Array.from(candidateMap.values())
            .filter((c) => c.isExplicit || c.isSticky || c.rerankScore >= 0.62 || c.bm25Score >= 0.72)
            .sort((a, b) => b.baseScore - a.baseScore);
        const seedIds = (Number.isFinite(linkMaxSeeds) ? sortedSeeds.slice(0, linkMaxSeeds) : sortedSeeds)
            .map((c) => c.id);

        let frontier = seedIds;
        const visited = new Set(seedIds);

        for (let hop = 1; hop <= maxHops; hop++) {
            const nextFrontier = [];
            for (const srcId of frontier) {
                const srcEntry = entryMap.get(srcId);
                const rawEdges = linkGraph.get(srcId) || [];
                const edges = Number.isFinite(linkMaxEdges) ? rawEdges.slice(0, linkMaxEdges) : rawEdges;
                for (const edge of edges) {
                    if (visited.has(edge.targetId) || excludedIds.has(edge.targetId)) continue;
                    const target = entryMap.get(edge.targetId);
                    if (!target || target.constant) continue;
                    visited.add(edge.targetId);
                    nextFrontier.push(edge.targetId);
                    const hopScore = hop === 1 ? 0.68 * edge.weight : 0.58 * edge.weight;
                    upsertCandidate(
                        target,
                        'two_hop',
                        Math.min(0.85, hopScore),
                        `由[${srcEntry?.title || srcId}]引出 (${edge.matchedTerm})`
                    );
                }
            }
            frontier = nextFrontier;
            if (!frontier.length) break;
        }
        }
    }

    // Stage 3: Decision 3-Dim Gating OR Rerank/Local Adaptive Scoring
    let evaluated = Array.from(candidateMap.values());
    const dropped = [];

    if ((modeUsed === 'hybrid' || modeUsed === 'decision') && evaluated.length > 0) {
        const decisionCfg = {
            baseUrl: config.decisionBase || config.decisionApiUrl || '',
            apiKey: config.decisionKey || config.decisionApiKey || '',
            decisionKeys: config.decisionKeys || '',
            model: config.decisionModel || '',
            maxTokens: config.maxTokens,
            temperature: config.temperature,
            reasoningEffort: config.reasoningEffort,
            headers: config.customHeaders,
        };

        // In hybrid mode, respect configurable Decision pool cap (default 40 = 1 SystemOne batch; 0 = unlimited)
        if (modeUsed === 'hybrid' && Number.isFinite(hybridDecisionCap) && evaluated.length > hybridDecisionCap) {
            evaluated.sort((a, b) => (b.baseScore + (b.isExplicit ? 0.2 : 0)) - (a.baseScore + (a.isExplicit ? 0.2 : 0)));
            evaluated = evaluated.slice(0, hybridDecisionCap);
        }

        // Batch size driven by decisionBatchSize (default 256 questions -> 85 entries * 3 = 255 questions; 0 = unlimited single batch)
        const batchEntryCap = Number.isFinite(decisionMaxQuestions)
            ? Math.max(1, Math.floor(decisionMaxQuestions / 3))
            : Infinity;
        const batches = [];
        if (!Number.isFinite(batchEntryCap) || evaluated.length <= batchEntryCap) {
            batches.push(evaluated);
        } else {
            for (let i = 0; i < evaluated.length; i += batchEntryCap) {
                batches.push(evaluated.slice(i, i + batchEntryCap));
            }
        }

        const droppedBeforeDecision = dropped.length;
        try {
            const nestedResponses = await Promise.all(
                batches.map((batch) =>
                    runWithAutoSplit(
                        batch,
                        async (subBatch) => {
                            const lines = [
                                `当前对话与语境：\n${semanticQuery}`,
                                '',
                                '规则：评估以下每条世界书是否应该注入本轮 RP：',
                                '(1) 相关度(0-3档)；(2) 氛围是否契合当前对话、避免日常闲聊误弹黑历史出戏；(3) 若条目带有「触发时机」，优先对照触发时机与当前剧情判断是否需要注入。',
                                '',
                            ];
                            const qs = {};
                            subBatch.forEach((c, i) => {
                                const card = buildScanCardText(c.entry, { charName, userName, maxChars: scanCardMaxChars });
                                const prov = c.provenance ? ` | [${c.provenance}]` : '';
                                lines.push(`[E${i}] (id=${c.id}) ${card}${prov}`);
                                qs[`r_${i}`] = { type: 'score', instructions: `[E${i}]与当前对话相关度`, criteria: DECISION_REL_CRITERIA };
                                qs[`v_${i}`] = { type: 'noul', instructions: `[E${i}]氛围是否契合当前对话不出戏？`, criteria: DECISION_VIBE_CRITERIA };
                                qs[`n_${i}`] = { type: 'noul', instructions: `[E${i}]下一轮回复是否需要此设定？`, criteria: DECISION_NEED_CRITERIA };
                            });
                            const raw = await requestDecisionApi(lines.join('\n'), qs, decisionCfg, {
                                signal,
                                timeoutMs,
                                fetchImpl,
                            });
                            return { batch: subBatch, parsed: parseDecisionAnswers(raw, subBatch) };
                        },
                        signal
                    )
                )
            );
            const batchResponses = nestedResponses.flat();

            const kept = [];
            for (const { batch, parsed } of batchResponses) {
                if (!parsed) throw new Error('Decision 响应格式无法解析');
                batch.forEach((c, i) => {
                    const d = parsed[i];
                    const relEff = Math.min(1.0, d.rel + (c.isExplicit ? 0.15 : 0) + (c.isSticky ? 0.1 : 0));
                    const triggerScore = Math.pow(Math.max(0.001, relEff), 0.4)
                        * Math.pow(Math.max(0.001, d.need), 0.35)
                        * Math.pow(Math.max(0.001, d.vibe), 0.25);

                    c.scores = {
                        rel: Number(d.rel.toFixed(3)),
                        vibe: Number(d.vibe.toFixed(3)),
                        need: Number(d.need.toFixed(3)),
                        trigger: Number(triggerScore.toFixed(3)),
                    };
                    c.score = c.scores.trigger;

                    // Anti-OOC hard veto
                    if (d.vibe < vibeFloor) {
                        c.reason = d.reason || `氛围不符被拦截 (vibe=${d.vibe.toFixed(2)} < ${vibeFloor})`;
                        dropped.push(c);
                        return;
                    }
                    if (triggerScore < 0.45 && !c.isSticky) {
                        c.reason = d.reason || `综合分未过阈值 (${triggerScore.toFixed(2)})`;
                        dropped.push(c);
                        return;
                    }
                    c.reason = d.reason || (c.provenance || (c.isExplicit ? `关键词命中(${c.matchedKeys.slice(0, 2).join('/')})` : '语义与氛围契合'));
                    kept.push(c);
                });
            }
            evaluated = kept;
        } catch (err) {
            if (signal?.aborted) throw err;
            dropped.length = droppedBeforeDecision;
            fallbackNote = `${formatFetchError(err, 'Decision')}，已优雅降级`;
            modeUsed = rerankScoreMap.size > 0 ? 'rerank' : 'local';
        }
    }

    // Rerank-only or Local scoring & Adaptive Elbow filtering
    if (modeUsed === 'rerank' || modeUsed === 'local') {
        const kept = [];
        let maxScore = 0;
        for (const c of evaluated) {
            const hybridScore = modeUsed === 'rerank'
                ? 0.65 * c.rerankScore + 0.20 * c.bm25Score + 0.15 * (c.isExplicit ? 1 : 0) + (c.isSticky ? 0.12 : 0) + (c.sources.includes('two_hop') ? 0.15 : 0)
                : Math.max(c.isExplicit ? 0.85 : 0, c.isSticky ? 0.8 : 0, c.sources.includes('two_hop') ? c.baseScore : 0, c.bm25Score * 0.78);

            c.score = Number(Math.min(1, hybridScore).toFixed(4));
            c.scores = {
                rel: Number((modeUsed === 'rerank' ? c.rerankScore : Math.max(c.bm25Score, c.isExplicit ? 0.9 : c.baseScore)).toFixed(3)),
                vibe: null,
                need: null,
                trigger: c.score,
            };
            if (c.score > maxScore) maxScore = c.score;
        }

        const adaptiveFloor = modeUsed === 'rerank'
            ? Math.max(rerankThreshold, maxScore - 0.32)
            : 0.42;

        for (const c of evaluated) {
            const pass = c.isSticky || c.isExplicit || c.sources.includes('two_hop') || c.score >= adaptiveFloor;
            if (pass) {
                c.reason = c.provenance
                    || (c.isSticky ? '粘性延续中' : '')
                    || (c.isExplicit ? `关键词命中(${c.matchedKeys.slice(0, 3).join('/')})` : '')
                    || (modeUsed === 'rerank' ? `语义全量命中 (${c.rerankScore.toFixed(2)})` : `BM25 命中 (${c.bm25Score.toFixed(2)})`);
                kept.push(c);
            } else {
                c.reason = `未达动态阈值 (${c.score.toFixed(2)} < ${adaptiveFloor.toFixed(2)})`;
                dropped.push(c);
            }
        }
        evaluated = kept;
    }

    // Stage 4: Group Mutual Exclusion Arbitration + Probability check
    const byGroup = new Map();
    const ungrouped = [];
    for (const c of evaluated) {
        const g = String(c.entry.group || '').trim();
        if (!g) {
            ungrouped.push(c);
        } else {
            if (!byGroup.has(g)) byGroup.set(g, []);
            byGroup.get(g).push(c);
        }
    }

    const afterGroup = [...ungrouped];
    for (const [, groupMembers] of byGroup.entries()) {
        if (groupMembers.length === 1) {
            afterGroup.push(groupMembers[0]);
            continue;
        }
        groupMembers.sort((a, b) => {
            if (Boolean(a.entry.groupOverride) !== Boolean(b.entry.groupOverride)) {
                return a.entry.groupOverride ? -1 : 1;
            }
            const effA = a.score * (1 + 0.08 * Math.log(1 + Math.max(0, Number(a.entry.groupWeight ?? 100))));
            const effB = b.score * (1 + 0.08 * Math.log(1 + Math.max(0, Number(b.entry.groupWeight ?? 100))));
            if (effB !== effA) return effB - effA;
            return (Number(b.entry.order) || 100) - (Number(a.entry.order) || 100);
        });
        afterGroup.push(groupMembers[0]);
        for (let i = 1; i < groupMembers.length; i++) {
            groupMembers[i].reason = `互斥组 [${groupMembers[i].entry.group}] 竞争落败于 [${groupMembers[0].title}]`;
            dropped.push(groupMembers[i]);
        }
    }

    const rng = typeof config.randomFn === 'function' ? config.randomFn : Math.random;
    const selected = [];
    for (const c of afterGroup) {
        const prob = Number.isFinite(Number(c.entry.probability)) ? Number(c.entry.probability) : 100;
        if (prob < 100 && rng() * 100 >= prob) {
            c.reason = `概率判定未触发 (${prob}%)`;
            dropped.push(c);
            continue;
        }
        selected.push(c);
    }

    selected.sort((a, b) => (b.score - a.score) || ((Number(b.entry.order) || 100) - (Number(a.entry.order) || 100)));

    // Update sticky & cooldown runtime state ONLY for selected entries
    const nextStickyMap = {};
    for (const [k, v] of Object.entries(stickyMap)) {
        if (Number(v) >= currentTurn) nextStickyMap[k] = Number(v);
    }
    const nextCooldownMap = {};
    for (const [k, v] of Object.entries(cooldownMap)) {
        if (Number(v) > currentTurn) nextCooldownMap[k] = Number(v);
    }
    for (const c of selected) {
        const st = Number(c.entry.sticky || 0);
        if (st > 0 && !c.isSticky) {
            nextStickyMap[c.id] = currentTurn + st;
        }
        const cd = Number(c.entry.cooldown || 0);
        if (cd > 0) {
            nextCooldownMap[c.id] = currentTurn + cd;
        }
    }

    const result = {
        pinned,
        selected,
        dropped,
        skipped: selected.length === 0 && pinned.length === 0,
        reason: fallbackNote || (selected.length ? `命中 ${selected.length} 条世界书` : '本轮无新触发条目'),
        modeUsed,
        tookMs: Date.now() - t0,
        reused: false,
        nextRuntimeState: {
            chatId: runtimeState?.chatId || context.chatId || 'default',
            turnCounter: currentTurn,
            stickyMap: nextStickyMap,
            cooldownMap: nextCooldownMap,
            mutedIds: Array.from(mutedSet),
        },
        trace: {
            requestedMode,
            modeUsed,
            totalEntries: entries.length,
            activeGreenEntries: activeEntries.length,
            skillMetaCount: activeEntries.filter((e) => Boolean(e.skillMeta)).length,
            skippedExternalCount,
            excludedCount: excludedIds.size,
            rerankScored: rerankScoreMap.size,
            fallbackNote,
            query: queryBundle,
        },
    };

    // Store in Swipe cache only when not degraded by transient API fallback
    if (!fallbackNote) {
        if (swipeCache.size >= MAX_SWIPE_CACHE_ENTRIES) {
            const oldestKey = swipeCache.keys().next().value;
            swipeCache.delete(oldestKey);
        }
        swipeCache.set(fullCacheKey, { ts: Date.now(), result });
    }

    return result;
}
