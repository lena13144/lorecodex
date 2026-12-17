import { fetchWithStCorsProxyFallback } from '../llm_stream.js';
/**
 * LoreSense - Incremental LLM Skill Metadata Builder & Cache Merger
 *
 * Generates concise { description, triggerWhen } metadata for worldbook entries
 * that do not already have native ACU_SKILL_META comments. Results are cached
 * outside ST worldbook files (via LoreCodex meta storage) keyed by content hash,
 * so original worldbooks are never mutated and unchanged entries are never rebuilt.
 */

import { sanitizeSurrogates } from './query_builder.js';
import { isExternalIndexedEntry } from './worldbook_adapter.js';

const BATCH_MAX_ENTRIES = 6;
const BATCH_SOFT_CHARS = 12000;
const DEFAULT_CONCURRENCY = 2;

export function computeEntrySkillHash(entry) {
    const title = String(entry?.title || entry?.comment || '').trim();
    const keys = Array.isArray(entry?.keys) ? entry.keys.join(',') : Array.isArray(entry?.key) ? entry.key.join(',') : '';
    const body = String(entry?.content || '');
    const str = `${title}\n${keys}\n${body}`;
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= (c + i) & 0xffff;
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Merge cached skill metadata onto parsed entries when an entry lacks native ACU_SKILL_META
 * and its content hash matches the cached record.
 */
export function mergeCachedSkillMeta(entries = [], cacheMap = {}) {
    if (!Array.isArray(entries) || !cacheMap || typeof cacheMap !== 'object') return entries || [];
    return entries.map((entry) => {
        if (!entry || entry.skillMeta) return entry;
        const uid = String(entry.uid ?? entry.id ?? '');
        const rec = cacheMap[uid];
        if (!rec || typeof rec !== 'object') return entry;
        if (rec.hash && rec.hash !== computeEntrySkillHash(entry)) return entry;
        const description = typeof rec.description === 'string' ? rec.description.trim() : '';
        const triggerWhen = typeof rec.triggerWhen === 'string' ? rec.triggerWhen.trim() : '';
        if (!description && !triggerWhen) return entry;
        return {
            ...entry,
            skillMeta: { description, triggerWhen },
            _skillSource: 'cache',
        };
    });
}

function resolveChatEndpoint(rawBase) {
    const clean = String(rawBase || '').trim().replace(/\/+$/, '');
    if (!clean) return '';
    return /\/chat\/completions$/i.test(clean) ? clean : `${clean}/chat/completions`;
}

function parseSkillBatchResponse(rawText) {
    const cleaned = sanitizeSurrogates(String(rawText || ''))
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
    if (!cleaned) return [];
    const s = cleaned.indexOf('{');
    const e = cleaned.lastIndexOf('}');
    const arrS = cleaned.indexOf('[');
    const arrE = cleaned.lastIndexOf(']');
    let parsed = null;
    try {
        if (s !== -1 && e > s) {
            parsed = JSON.parse(cleaned.slice(s, e + 1));
        } else if (arrS !== -1 && arrE > arrS) {
            parsed = JSON.parse(cleaned.slice(arrS, arrE + 1));
        }
    } catch {
        return [];
    }
    const list = Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed) ? parsed : [];
    return list.filter((it) => it && typeof it === 'object');
}

function buildBatches(entries) {
    const batches = [];
    let current = [];
    let chars = 0;
    for (const entry of entries) {
        const len = String(entry.content || '').length + String(entry.title || '').length + 80;
        if (current.length > 0 && (current.length >= BATCH_MAX_ENTRIES || chars + len > BATCH_SOFT_CHARS)) {
            batches.push(current);
            current = [];
            chars = 0;
        }
        current.push(entry);
        chars += len;
    }
    if (current.length > 0) batches.push(current);
    return batches;
}

/**
 * Incrementally build Skill metadata ({ description, triggerWhen }) for green-dot entries
 * using the configured OpenAI-compatible sidecar LLM.
 */
export async function generateWorldbookSkillMeta({
    entries = [],
    existingCache = {},
    llmCfg = {},
    concurrency = DEFAULT_CONCURRENCY,
    signal = null,
    fetchImpl = fetch,
    onBatchSaved = null,
    onProgress = null,
} = {}) {
    const cache = existingCache && typeof existingCache === 'object' ? { ...existingCache } : {};
    const greenEntries = (Array.isArray(entries) ? entries : []).filter(
        (e) => e && !e.disabled && !e.disable && !e.constant && !isExternalIndexedEntry(e)
    );

    const pending = [];
    let nativeCount = 0;
    let cachedCount = 0;

    for (const entry of greenEntries) {
        if (entry.skillMeta && entry._skillSource !== 'cache') {
            nativeCount++;
            continue;
        }
        const uid = String(entry.uid ?? entry.id ?? '');
        const hash = computeEntrySkillHash(entry);
        const hit = cache[uid];
        if (hit && hit.hash === hash && (hit.description || hit.triggerWhen)) {
            cachedCount++;
            continue;
        }
        pending.push({ entry, uid, hash });
    }

    const total = pending.length;
    if (total === 0) {
        return {
            cache,
            totalGreen: greenEntries.length,
            nativeCount,
            cachedCount,
            built: 0,
            failed: 0,
            aborted: false,
        };
    }

    const endpoint = resolveChatEndpoint(llmCfg.chatBase || llmCfg.baseUrl || llmCfg.apiUrl || '');
    const apiKey = String(llmCfg.chatKey || llmCfg.apiKey || '').trim();
    const model = String(llmCfg.chatModel || llmCfg.model || '').trim();
    const runnerFetch = llmCfg.fetchImpl || fetchImpl;
    if (!endpoint || !model || typeof runnerFetch !== 'function') {
        throw new Error('请先配置旁路 LLM 的 Base URL 与 Model');
    }

    const batches = buildBatches(pending.map((p) => p.entry));
    const pendingByUid = new Map(pending.map((p) => [p.uid, p]));

    let done = 0;
    let built = 0;
    let failed = 0;
    let aborted = false;
    let nextBatchIdx = 0;

    const systemPrompt =
        '你是角色扮演世界书 Skill 化索引生成器。为输入的每条世界书生成极简摘要与精准触发时机，用于语义检索和防误触发门控。\n' +
        '仅输出合法 JSON：{"items":[{"uid":"条目uid","description":"1-2句概括该条目的核心设定内容（约30-80字）","triggerWhen":"当剧情涉及……时触发（约30-100字，写明具体场景、角色、物品、话题或行动）"}]}。\n' +
        '严禁省略任何条目，严禁输出 JSON 以外的文字。';

    const processBatch = async (batch) => {
        if (signal?.aborted) {
            aborted = true;
            return;
        }
        const lines = batch.map((e) => {
            const uid = String(e.uid ?? e.id ?? '');
            const keys = Array.isArray(e.keys) && e.keys.length ? ` | 关键词: ${e.keys.join('、')}` : '';
            const body = sanitizeSurrogates(String(e.content || '')).trim();
            return `[UID=${uid}] 标题: ${sanitizeSurrogates(String(e.title || '')).trim()}${keys}\n正文:\n${body}`;
        });

        const headers = {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            ...(llmCfg.customHeaders && typeof llmCfg.customHeaders === 'object' ? llmCfg.customHeaders : {}),
            ...(llmCfg.headers && typeof llmCfg.headers === 'object' ? llmCfg.headers : {}),
        };
        const bodyObj = {
            model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: lines.join('\n\n---\n\n') },
            ],
        };
        if (llmCfg.temperature !== undefined && llmCfg.temperature !== null && llmCfg.temperature !== '' && Number.isFinite(Number(llmCfg.temperature))) {
            bodyObj.temperature = Number(llmCfg.temperature);
        }
        const mt = Number(llmCfg.maxTokens);
        if (Number.isFinite(mt) && mt > 0) bodyObj.max_tokens = Math.floor(mt);
        const re = String(llmCfg.reasoningEffort || '').trim().toLowerCase();
        if (re) bodyObj.reasoning_effort = re;

        try {
            const res = await fetchWithStCorsProxyFallback(runnerFetch, endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify(bodyObj),
                signal: signal || undefined,
            });
            if (!res.ok) {
                const errTxt = await res.text().catch(() => '');
                throw new Error(`HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
            }
            const data = await res.json();
            const rawContent = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? '';
            const parsedItems = parseSkillBatchResponse(rawContent);
            const byUid = new Map();
            for (const item of parsedItems) {
                const u = String(item.uid ?? item.id ?? '').trim();
                if (u) byUid.set(u, item);
            }

            let batchAdded = 0;
            for (let i = 0; i < batch.length; i++) {
                const entry = batch[i];
                const uid = String(entry.uid ?? entry.id ?? '');
                const hit = byUid.get(uid) || (parsedItems.length === batch.length ? parsedItems[i] : null);
                const desc = typeof hit?.description === 'string' ? hit.description.trim() : '';
                const trig = typeof hit?.triggerWhen === 'string' ? hit.triggerWhen.trim() : '';
                if (desc || trig) {
                    const meta = pendingByUid.get(uid);
                    cache[uid] = {
                        hash: meta ? meta.hash : computeEntrySkillHash(entry),
                        description: desc,
                        triggerWhen: trig,
                        updatedAt: Date.now(),
                    };
                    built++;
                    batchAdded++;
                } else {
                    failed++;
                }
                done++;
            }
            if (batchAdded > 0 && typeof onBatchSaved === 'function') {
                await onBatchSaved(cache);
            }
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') {
                aborted = true;
                return;
            }
            failed += batch.length;
            done += batch.length;
        }
        if (typeof onProgress === 'function') {
            onProgress({ done, total, built, failed, nativeCount, cachedCount, totalGreen: greenEntries.length });
        }
    };

    const workerCount = Math.max(1, Math.min(Number(concurrency) || DEFAULT_CONCURRENCY, batches.length));
    const workers = Array.from({ length: workerCount }, async () => {
        while (nextBatchIdx < batches.length && !signal?.aborted) {
            const idx = nextBatchIdx++;
            await processBatch(batches[idx]);
        }
    });
    await Promise.all(workers);

    return {
        cache,
        totalGreen: greenEntries.length,
        nativeCount,
        cachedCount,
        built,
        failed,
        aborted: aborted || Boolean(signal?.aborted),
    };
}
