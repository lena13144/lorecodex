import { extractJsonObject } from './core_utils.js';
import { postChatCompletion } from './llm_stream.js';

const ALLOWED_TONE_TAGS = ['战斗/危机', '温情/日常', '心理/独白', '权谋/悬疑', '设定/档案', '叙事/剧情'];
const TONE_TAG_KEYWORDS = [
    ['战斗/危机', ['战斗', '危机', '打斗', '交锋', '激战', '追杀', '遇袭', '生死', '斗法']],
    ['温情/日常', ['温情', '日常', '温馨', '休闲', '治愈', '相处', '轻松', '欢快']],
    ['心理/独白', ['心理', '独白', '内心', '回忆', '情感', '情绪', '纠葛', '纠结', '迷惘', '感伤', '暧昧']],
    ['权谋/悬疑', ['权谋', '悬疑', '阴谋', '暗流', '谜团', '揭秘', '推理', '秘密', '密谋', '侦查', '诡秘']],
    ['设定/档案', ['设定', '档案', '世界观', '背景', '资料', '科普', '说明', '介绍']],
    ['叙事/剧情', ['叙事', '剧情', '主线', '推进', '过渡', '转折', '发展']],
];

function normalizeToneTags(raw, fallback = null, limit = 2) {
    const rawItems = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
    const items = [];
    for (const entry of rawItems) {
        const str = String(entry || '').trim();
        if (!str) continue;
        for (const part of str.split(/[,，、;；|]+/)) {
            const p = part.trim();
            if (p) items.push(p);
        }
    }
    const out = [];
    for (const s of items) {
        let matched = null;
        if (ALLOWED_TONE_TAGS.includes(s)) {
            matched = s;
        } else {
            for (const [canon, kws] of TONE_TAG_KEYWORDS) {
                if (kws.some((k) => s.includes(k))) {
                    matched = canon;
                    break;
                }
            }
        }
        if (matched && !out.includes(matched)) {
            out.push(matched);
            if (out.length >= limit) break;
        }
    }
    if (!out.length) {
        const fb = fallback ? normalizeToneTags(fallback, null, limit) : [];
        return fb.length ? fb : ['叙事/剧情'];
    }
    return out.slice(0, limit);
}

function mergeAliasGroupsInBrowser(existingGroups = [], newGroups = [], maxGroups = 60, lockedAliases = []) {
    const existingTermsLower = new Set();
    const lockedTokens = new Set();
    for (const raw of lockedAliases || []) {
        const s = String(raw || '').trim().toLowerCase();
        if (!s) continue;
        lockedTokens.add(s);
        for (const part of s.split(/[,，=]+/)) {
            const p = part.trim();
            if (p) lockedTokens.add(p);
        }
    }
    const isGroupLocked = (grp) => {
        if (!lockedTokens.size || !Array.isArray(grp)) return false;
        const joined = grp.map((t) => String(t || '').trim()).filter(Boolean).join(', ').toLowerCase();
        if (joined && lockedTokens.has(joined)) return true;
        return grp.some((t) => lockedTokens.has(String(t || '').trim().toLowerCase()));
    };
    const lockedMerged = [];
    const lockedTermsLower = new Set();
    const merged = [];

    const absorb = (group, isNew = false) => {
        if (!Array.isArray(group)) return;
        const seenLocal = new Set();
        const clean = [];
        for (const raw of group) {
            const term = String(raw || '').trim();
            if (!term) continue;
            const low = term.toLowerCase();
            if (isNew && term.length < 2 && !existingTermsLower.has(low)) continue;
            if (seenLocal.has(low)) continue;
            seenLocal.add(low);
            clean.push(term);
        }
        if (clean.length < 2) return;
        if (!isNew && isGroupLocked(clean)) {
            lockedMerged.push(clean);
            for (const t of clean) {
                existingTermsLower.add(t.toLowerCase());
                lockedTermsLower.add(t.toLowerCase());
            }
            return;
        }
        if (isNew && clean.some((t) => lockedTermsLower.has(t.toLowerCase()))) return;
        if (!isNew) {
            for (const t of clean) existingTermsLower.add(t.toLowerCase());
        }
        const cleanLower = new Set(clean.map((t) => t.toLowerCase()));
        const hitIndices = [];
        for (let idx = 0; idx < merged.length; idx++) {
            if (merged[idx].some((t) => cleanLower.has(t.toLowerCase()))) {
                hitIndices.push(idx);
            }
        }
        if (!hitIndices.length) {
            merged.push(clean);
            return;
        }
        const primary = hitIndices[0];
        const combined = [];
        const combinedLower = new Set();
        for (const idx of hitIndices) {
            for (const t of merged[idx]) {
                if (!combinedLower.has(t.toLowerCase())) {
                    combinedLower.add(t.toLowerCase());
                    combined.push(t);
                }
            }
        }
        for (const t of clean) {
            if (!combinedLower.has(t.toLowerCase())) {
                combinedLower.add(t.toLowerCase());
                combined.push(t);
            }
        }
        merged[primary] = combined;
        for (let i = hitIndices.length - 1; i >= 1; i--) {
            merged.splice(hitIndices[i], 1);
        }
    };

    for (const g of existingGroups) absorb(g, false);
    for (const g of newGroups) absorb(g, true);
    return [...lockedMerged, ...merged].slice(0, Math.max(maxGroups, lockedMerged.length));
}

function mergeGlossaryInBrowser(existingList = [], newList = [], maxItems = 40, lockedGlossary = []) {
    const headOf = (item) => {
        for (const sep of ['：', ':']) {
            const pos = item.indexOf(sep);
            if (pos > 0) {
                const h = item.slice(0, pos).trim().replace(/^-+\s*/, '').toLowerCase();
                if (h) return h;
            }
        }
        return item.trim().replace(/^-+\s*/, '').toLowerCase();
    };
    const lockedSet = new Set();
    for (const raw of lockedGlossary || []) {
        const s = String(raw || '').trim();
        if (!s) continue;
        lockedSet.add(s.toLowerCase());
        lockedSet.add(headOf(s));
    }
    const isLocked = (item) => lockedSet.has(item.toLowerCase()) || lockedSet.has(headOf(item));
    const out = [];
    const headToIdx = new Map();
    const seenFull = new Set();
    const lockedHeads = new Set();
    for (const raw of existingList || []) {
        const item = String(raw || '').trim();
        if (!item) continue;
        const h = headOf(item);
        const full = item.toLowerCase();
        if (seenFull.has(full)) continue;
        const itemLocked = isLocked(item);
        if (itemLocked) lockedHeads.add(h);
        if (headToIdx.has(h)) {
            const idx = headToIdx.get(h);
            if (!lockedHeads.has(h) && item.length > out[idx].length && item.length <= 240) {
                out[idx] = item;
                seenFull.add(full);
            }
            continue;
        }
        headToIdx.set(h, out.length);
        seenFull.add(full);
        out.push(item);
    }
    for (const raw of newList || []) {
        const item = String(raw || '').trim();
        if (!item || item.length > 240) continue;
        const h = headOf(item);
        const full = item.toLowerCase();
        if (seenFull.has(full) || lockedHeads.has(h) || lockedSet.has(full)) continue;
        if (headToIdx.has(h)) {
            const idx = headToIdx.get(h);
            if (item.length > out[idx].length) {
                out[idx] = item;
                seenFull.add(full);
            }
            continue;
        }
        if (out.length >= maxItems) break;
        headToIdx.set(h, out.length);
        seenFull.add(full);
        out.push(item);
    }
    return out.slice(0, Math.max(maxItems, lockedHeads.size));
}

function buildSeriesDigestInBrowser(serArcs, maxSamples = 80, maxChars = 6500) {
    let sampled = serArcs;
    if (serArcs.length > maxSamples) {
        const idxs = new Set();
        for (let i = 0; i < maxSamples; i++) {
            idxs.add(Math.floor((i * (serArcs.length - 1)) / (maxSamples - 1)));
        }
        sampled = [...idxs].map((i) => serArcs[i]);
    }
    const lines = [];
    let used = 0;
    for (const a of sampled) {
        const ordTag = a.order != null ? `第${a.order}章 ` : '';
        const desc = String(a.description || '').replace(/\s+/g, ' ').trim().slice(0, 65);
        const line = `- ${ordTag}${a.title || ''}: ${desc}`;
        if (used + line.length + 1 > maxChars && lines.length) break;
        lines.push(line);
        used += line.length + 1;
    }
    const freq = new Map();
    for (const a of serArcs) {
        for (const ch of a.characters || []) {
            const cs = String(ch || '').trim();
            if (cs) freq.set(cs, (freq.get(cs) || 0) + 1);
        }
    }
    const topChars = [...freq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map((x) => x[0]);
    return { digestText: lines.join('\n'), topChars };
}

function sleepWithSignal(ms, signal) {
    if (signal?.aborted) {
        return Promise.reject(new Error('用户已暂停/终止 LLM 建库'));
    }
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            if (signal) signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            clearTimeout(timer);
            cleanup();
            reject(new Error('用户已暂停/终止 LLM 建库'));
        };
        const timer = setTimeout(() => {
            cleanup();
            resolve();
        }, Math.max(0, ms));
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

const BUILD_LOCK_PREFIX = 'lorecodex_build_lock_';
const BUILD_LOCK_TTL_MS = 25000;
const BUILD_LOCK_HEARTBEAT_MS = 5000;

export function getCorpusBuildLock(corpusId) {
    const cid = String(corpusId || '').trim();
    if (!cid) return null;
    try {
        const ls = globalThis?.localStorage;
        if (!ls) return null;
        const raw = ls.getItem(`${BUILD_LOCK_PREFIX}${cid}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !parsed.token) return null;
        if (Date.now() - Number(parsed.heartbeatAt || 0) > BUILD_LOCK_TTL_MS) {
            ls.removeItem(`${BUILD_LOCK_PREFIX}${cid}`);
            return null;
        }
        return parsed;
    } catch (_) {
        return null;
    }
}

export function acquireCorpusBuildLock(corpusId, ownerLabel = '当前窗口') {
    const cid = String(corpusId || '').trim() || 'default';
    const token = `lock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let ls = null;
    try {
        ls = globalThis?.localStorage || null;
    } catch (_) {
        ls = null;
    }
    if (!ls) {
        return { ok: true, token, release() {} };
    }
    const key = `${BUILD_LOCK_PREFIX}${cid}`;
    const existing = getCorpusBuildLock(cid);
    if (existing && existing.token !== token) {
        return { ok: false, holder: existing };
    }
    const writeLock = () => {
        try {
            ls.setItem(key, JSON.stringify({
                token,
                owner: String(ownerLabel || '当前窗口'),
                heartbeatAt: Date.now(),
            }));
        } catch (_) {}
    };
    writeLock();
    const hbTimer = setInterval(() => {
        try {
            const curRaw = ls.getItem(key);
            if (curRaw) {
                const cur = JSON.parse(curRaw);
                if (cur?.token && cur.token !== token) return;
            }
            writeLock();
        } catch (_) {}
    }, BUILD_LOCK_HEARTBEAT_MS);
    if (typeof hbTimer?.unref === 'function') {
        hbTimer.unref();
    }
    let released = false;
    return {
        ok: true,
        token,
        release() {
            if (released) return;
            released = true;
            clearInterval(hbTimer);
            try {
                const curRaw = ls.getItem(key);
                if (curRaw) {
                    const cur = JSON.parse(curRaw);
                    if (cur?.token === token) {
                        ls.removeItem(key);
                    }
                }
            } catch (_) {}
        },
    };
}

async function callLlmJsonInBrowser(apiCfg, prompt, signal, retries = 3, rateGate = null) {
    const cleanBase = String(apiCfg.chatBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|models)$/i, '')
        .replace(/\/+$/, '');
    const model = String(apiCfg.chatModel || 'deepseek-chat').trim();
    const mt = Number(apiCfg.maxTokens);
    const rawTemp = apiCfg.temperature;
    const hasTemp = rawTemp !== undefined && rawTemp !== null && rawTemp !== '' && Number.isFinite(Number(rawTemp));
    const re = String(apiCfg.reasoningEffort || apiCfg.reasoning_effort || '').trim().toLowerCase();
    let lastErr = null;
    let maxAttempts = Math.max(1, Number(retries) || 3);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted) throw new Error('用户已暂停/终止 LLM 建库');
        if (rateGate) {
            const coolMs = rateGate.untilMs - Date.now();
            if (coolMs > 0) await sleepWithSignal(coolMs, signal);
            if (rateGate.gapMs > 0) await sleepWithSignal(rateGate.gapMs, signal);
        }
        const body = {
            model,
            messages: [{ role: 'user', content: prompt }],
        };
        if (hasTemp) body.temperature = Number(rawTemp);
        if (re) body.reasoning_effort = re;
        if (Number.isFinite(mt) && mt > 0) body.max_tokens = Math.floor(mt);
        let suggestedWaitMs = 0;
        try {
            let data;
            try {
                data = await postChatCompletion({
                    url: `${cleanBase}/chat/completions`,
                    key: apiCfg.chatKey,
                    body,
                    headers: apiCfg.customHeaders,
                    stream: apiCfg.llmStream !== false,
                    idleMs: 90000,
                    signal,
                });
            } catch (httpErr) {
                if (httpErr && httpErr.status === 429) {
                    maxAttempts = Math.max(maxAttempts, 5);
                    const ra = httpErr.retryAfterMs ? Math.min(30000, Math.max(1000, httpErr.retryAfterMs)) : 0;
                    suggestedWaitMs = ra || Math.min(30000, 2000 * (2 ** attempt) + Math.floor(Math.random() * 500));
                    if (rateGate) {
                        rateGate.untilMs = Math.max(rateGate.untilMs, Date.now() + suggestedWaitMs);
                        rateGate.gapMs = Math.min(2000, Math.max(250, (rateGate.gapMs || 150) * 2));
                    }
                }
                throw httpErr && httpErr.status ? new Error(httpErr.message.slice(0, 146)) : httpErr;
            }
            if (rateGate && rateGate.gapMs > 0) {
                rateGate.gapMs = Math.floor(rateGate.gapMs * 0.5);
            }
            const txt = data?.choices?.[0]?.message?.content || '';
            const parsed = extractJsonObject(txt);
            if (!parsed || typeof parsed !== 'object') {
                throw new Error('LLM 未返回有效 JSON');
            }
            return parsed;
        } catch (err) {
            if (signal?.aborted) throw new Error('用户已暂停/终止 LLM 建库');
            lastErr = err;
            if (attempt + 1 < maxAttempts) {
                const waitMs = suggestedWaitMs || 1000 * (attempt + 1);
                await sleepWithSignal(waitMs, signal);
            }
        }
    }
    throw lastErr || new Error('LLM 请求失败');
}

export function preserveExistingArcLlmFlags(existingPack) {
    const oldIndex = existingPack?.indexData;
    const oldArcs = Array.isArray(oldIndex?.arcs) ? oldIndex.arcs : [];
    if (!oldArcs.length) return [];
    return oldArcs.map((arc) => {
        if (!arc || typeof arc !== 'object') return arc;
        if (!isArcLlmDone(arc, oldIndex)) return arc;
        const scenes = Array.isArray(arc.scenes)
            ? arc.scenes.map((sc) => (sc && typeof sc === 'object' && sc._llm_done === undefined ? { ...sc, _llm_done: true } : sc))
            : arc.scenes;
        return { ...arc, _llm_done: true, scenes };
    });
}

export function isArcLlmDone(arc, indexData) {
    if (!arc) return false;
    if (arc._llm_done === true) return true;
    if (arc._llm_done === false) return false;
    const stats = indexData?.stats || {};
    if (stats.llm_arcs === 0 && stats.llm_scenes === 0) return false;
    if (typeof stats.llm_arcs === 'number' && stats.llm_arcs < (indexData?.arcs?.length || 0)) {
        return false;
    }
    return Boolean(String(arc.description || '').trim());
}

/**
 * Format duration in milliseconds to compact human-readable Chinese text.
 */
export function formatDurationZh(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) < 0) {
        return '计算中...';
    }
    const n = Number(ms);
    if (n <= 0) return '0秒';
    if (n < 1000) return '<1秒';
    const totalSec = Math.round(n / 1000);
    if (totalSec < 60) return `${totalSec}秒`;
    const totalMin = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    if (totalMin < 60) {
        return sec === 0 ? `${totalMin}分钟` : `${totalMin}分${String(sec).padStart(2, '0')}秒`;
    }
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins === 0 ? `${hours}小时` : `${hours}小时${String(mins).padStart(2, '0')}分`;
}

/**
 * Compute exact pending LLM call workload and pre-run estimated duration range for a pack.
 */
export function estimateBrowserLlmUpgradePlan(pack, opts = {}) {
    if (!pack || !pack.indexData) {
        return {
            targetArcs: [],
            totalArcs: 0,
            totalScenes: 0,
            arcSummaryCalls: 0,
            phase1Calls: 0,
            totalSeriesMeta: 0,
            totalCalls: 0,
            workers: 8,
            effectiveWorkers: 1,
            estMinMs: 0,
            estMaxMs: 0,
        };
    }
    const seriesFilter = String(opts.series || '').trim();
    const limitArcs = Number(opts.limitArcs) > 0 ? Math.floor(Number(opts.limitArcs)) : 0;
    const workers = Math.min(Math.max(Number(opts.workers) || 8, 1), 24);
    const force = Boolean(opts.force);
    const skipMeta = Boolean(opts.skipMeta);

    const allArcs = pack.indexData.arcs || [];
    const textsData = pack.textsData || {};
    let targetArcs = allArcs.filter((a) => !seriesFilter || String(a.series || a.category || '').trim() === seriesFilter);
    if (!force) {
        targetArcs = targetArcs.filter((a) => !isArcLlmDone(a, pack.indexData));
    }
    if (limitArcs > 0) {
        targetArcs = targetArcs.slice(0, limitArcs);
    }

    let totalScenes = 0;
    let arcSummaryCalls = 0;
    const touchedSeries = new Set();

    for (const arc of targetArcs) {
        const scenes = arc.scenes || [];
        const arcAlreadyDone = isArcLlmDone(arc, pack.indexData);
        for (const sc of scenes) {
            if (!force && (sc._llm_done || arcAlreadyDone) && sc.summary) continue;
            const rawText = String(textsData[sc.node_id]?.text || '');
            if (!rawText.trim()) continue;
            totalScenes += 1;
        }
        if (scenes.length > 1) {
            arcSummaryCalls += 1;
        }
        touchedSeries.add(String(arc.series || arc.category || '正文卷').trim());
    }

    const totalSeriesMeta = skipMeta ? 0 : touchedSeries.size;
    const phase1Calls = totalScenes + arcSummaryCalls;
    const totalCalls = phase1Calls + totalSeriesMeta;
    const effectiveWorkers = Math.min(workers, Math.max(1, phase1Calls || targetArcs.length));
    const estMinMs = totalCalls > 0 ? Math.round((phase1Calls / effectiveWorkers + totalSeriesMeta) * 2500) : 0;
    const estMaxMs = totalCalls > 0 ? Math.round((phase1Calls / effectiveWorkers + totalSeriesMeta) * 8000) : 0;

    return {
        targetArcs,
        totalArcs: targetArcs.length,
        totalScenes,
        arcSummaryCalls,
        phase1Calls,
        totalSeriesMeta,
        totalCalls,
        workers,
        effectiveWorkers,
        estMinMs,
        estMaxMs,
    };
}

/**
 * In-Browser LLM Corpus Directory Builder & In-Place Upgrader (100% parity with build_novel.py --upgrade)
 * Uses global scene-level pool (Phase 1A) + multi-scene arc summary pool (Phase 1B) + series synthesis (Phase 2).
 */
export async function upgradeBrowserCorpusWithLLM(pack, apiCfg, opts = {}) {
    if (!apiCfg?.chatBase || !apiCfg?.chatKey) {
        throw new Error('请先在下方「旁路推理 Agent 模型配置」填写 API Base URL 与 API Key');
    }
    const bookName = pack.config?.name || pack.indexData?.corpus_name || pack.id;
    const workers = Math.min(Math.max(Number(opts.workers) || 8, 1), 24);
    const force = Boolean(opts.force);
    const skipMeta = Boolean(opts.skipMeta);
    const signal = opts.signal || null;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
    const onSave = typeof opts.onSave === 'function' ? opts.onSave : null;

    const allArcs = pack.indexData?.arcs || [];
    const textsData = pack.textsData || {};
    const plan = estimateBrowserLlmUpgradePlan(pack, {
        series: opts.series || '',
        limitArcs: opts.limitArcs || 0,
        workers,
        force,
        skipMeta,
    });
    const targetArcs = plan.targetArcs;
    const totalTargetArcs = plan.totalArcs;

    if (!totalTargetArcs) {
        return {
            upgradedArcs: 0,
            upgradedScenes: 0,
            synthesizedSeries: 0,
            relationsCount: (pack.graphData || []).length,
            elapsedMs: 0,
            message: '所选范围内的章节均已完成 LLM 目录构建（如需重跑请勾选强制重跑）',
        };
    }

    const startedAtMs = Date.now();
    let phase2StartedAtMs = null;
    let completedArcs = 0;
    let upgradedScenes = 0;
    let doneCalls = 0;
    let donePhase1Calls = 0;
    let doneScenes = 0;
    let doneSeries = 0;
    let totalCallMs = 0;
    let phase1CallMs = 0;
    let phase2CallMs = 0;
    let phase2DoneCalls = 0;
    let unsavedCounter = 0;

    const runAbortCtrl = new AbortController();
    const runSignal = runAbortCtrl.signal;
    const onExternalAbort = () => runAbortCtrl.abort();
    if (signal) {
        if (signal.aborted) {
            runAbortCtrl.abort();
        } else {
            signal.addEventListener('abort', onExternalAbort, { once: true });
        }
    }
    let firstFatalErr = null;
    let saveInFlight = null;
    let savePending = false;

    const buildProgressPayload = (extra = {}) => {
        const now = Date.now();
        const elapsedMs = Math.max(0, now - startedAtMs);
        const phase = extra.phase || 'arcs';
        const event = extra.event || 'arc';
        const isDone = event === 'done' || phase === 'done';
        const totalCallsSafe = Math.max(1, plan.totalCalls);
        const rawPct = (doneCalls / totalCallsSafe) * 100;
        const percent = isDone
            ? 100
            : Number(Math.min(99.9, Math.max(0, rawPct)).toFixed(1));
        const avgCallMs = doneCalls > 0 ? Math.round(totalCallMs / doneCalls) : null;

        let etaMs = null;
        if (isDone) {
            etaMs = 0;
        } else if (doneCalls > 0) {
            const remPhase1 = Math.max(0, plan.phase1Calls - donePhase1Calls);
            const remPhase2 = Math.max(0, plan.totalSeriesMeta - doneSeries);
            const curWorkers = Math.max(1, Math.min(plan.effectiveWorkers, Math.max(1, remPhase1)));

            let remP1Ms = 0;
            if (remPhase1 > 0) {
                const p1Avg = donePhase1Calls > 0 ? phase1CallMs / donePhase1Calls : (avgCallMs || 5000);
                if (donePhase1Calls < plan.effectiveWorkers) {
                    remP1Ms = remPhase1 * (p1Avg / curWorkers);
                } else {
                    const wallEnd = phase2StartedAtMs ?? now;
                    const wallP1Ms = Math.max(1, wallEnd - startedAtMs);
                    const wallPerCall = wallP1Ms / donePhase1Calls;
                    const tailFactor = Math.min(plan.effectiveWorkers / curWorkers, 2.5);
                    remP1Ms = remPhase1 * wallPerCall * tailFactor;
                }
            }

            let remP2Ms = 0;
            if (remPhase2 > 0) {
                const p2Avg = phase2DoneCalls > 0 ? phase2CallMs / phase2DoneCalls : (avgCallMs || 5000);
                remP2Ms = remPhase2 * p2Avg;
            }
            etaMs = Math.max(0, Math.round(remP1Ms + remP2Ms));
        }

        const total = phase === 'series_meta' ? plan.totalSeriesMeta : totalTargetArcs;
        const done = phase === 'series_meta' ? doneSeries : completedArcs;

        return {
            phase,
            event,
            done,
            total,
            arcTitle: extra.arcTitle || '',
            series: extra.series || '',
            arcCompleted: Boolean(extra.arcCompleted),
            doneArcs: completedArcs,
            totalArcs: totalTargetArcs,
            doneScenes,
            totalScenes: plan.totalScenes,
            doneCalls,
            totalCalls: plan.totalCalls,
            doneSeries,
            totalSeries: plan.totalSeriesMeta,
            workers: plan.effectiveWorkers,
            percent,
            elapsedMs,
            etaMs,
            avgCallMs,
            estMinMs: plan.estMinMs,
            estMaxMs: plan.estMaxMs,
            startedAtMs,
            sceneTitle: extra.sceneTitle || '',
            sceneIdx: extra.sceneIdx || 0,
            sceneCount: extra.sceneCount || 0,
        };
    };

    const recomputeStats = () => {
        let llmScenesCount = 0;
        let llmArcsCount = 0;
        for (const a of allArcs) {
            const arcDone = isArcLlmDone(a, pack.indexData);
            if (arcDone) llmArcsCount += 1;
            for (const sc of a.scenes || []) {
                if (sc._llm_done || arcDone) llmScenesCount += 1;
            }
        }
        pack.indexData.stats = {
            ...(pack.indexData.stats || {}),
            arcs: allArcs.length,
            scenes: allArcs.reduce((acc, x) => acc + (x.scenes || []).length, 0),
            llm_arcs: llmArcsCount,
            llm_scenes: llmScenesCount,
        };
    };

    const persistStatsAndCheckpoint = async (forceSave = false) => {
        if (!forceSave && unsavedCounter < Math.max(4, workers)) {
            return;
        }
        if (!onSave) {
            recomputeStats();
            unsavedCounter = 0;
            return;
        }
        if (saveInFlight) {
            savePending = true;
            if (forceSave) {
                await saveInFlight;
            }
            return;
        }
        saveInFlight = (async () => {
            try {
                do {
                    savePending = false;
                    unsavedCounter = 0;
                    recomputeStats();
                    await onSave(pack);
                } while (savePending);
            } finally {
                saveInFlight = null;
            }
        })();
        await saveInFlight;
    };

    const finalizeSingleSceneArc = (arc) => {
        const scenes = arc.scenes || [];
        if (scenes.length !== 1 || scenes[0]._llm_done !== true) return false;
        const sc = scenes[0];
        arc.description = sc.summary || arc.description;
        if (sc._chars?.length) arc.characters = sc._chars.slice(0, 8);
        arc.tone_tags = normalizeToneTags(sc.tone_tags, arc.tone_tags);
        arc.key_items = sc.title ? [sc.title] : [];
        arc._llm_done = true;
        delete sc._chars;
        completedArcs += 1;
        return true;
    };

    // Pre-collect global scene tasks & pre-ready arcs (supports resume where leaves finished earlier)
    const sceneTasks = [];
    const arcPendingScenes = new Map();
    const readyMultiArcs = [];
    let preReadyFinalized = 0;

    for (const arc of targetArcs) {
        const scenes = arc.scenes || [];
        const arcAlreadyDone = isArcLlmDone(arc, pack.indexData);
        let pendingForArc = 0;
        for (let i = 0; i < scenes.length; i++) {
            const sc = scenes[i];
            if (!force && (sc._llm_done || arcAlreadyDone) && sc.summary) continue;
            const rawText = String(textsData[sc.node_id]?.text || '');
            if (!rawText.trim()) continue;
            pendingForArc += 1;
            sceneTasks.push({ arc, sc, scIdx: i, sceneCount: scenes.length });
        }
        arcPendingScenes.set(arc.arc_id, pendingForArc);
        if (pendingForArc === 0) {
            if (scenes.length === 1) {
                if (finalizeSingleSceneArc(arc)) preReadyFinalized += 1;
            } else if (scenes.length > 1 && scenes.every((s) => s._llm_done === true)) {
                readyMultiArcs.push(arc);
            }
        }
    }

    onProgress(
        buildProgressPayload({
            phase: 'arcs',
            event: 'start',
            arcTitle: targetArcs[0]?.title || '',
            series: targetArcs[0]?.series || '',
        })
    );

    let synthesizedSeries = 0;
    const rateGate = { untilMs: 0, gapMs: 0 };

    try {
        // Phase 1A: Global concurrent scene indexing pool across all chapters & scenes
        if (sceneTasks.length > 0) {
            let sCursor = 0;
            const leafWorkerCount = Math.min(workers, sceneTasks.length);
            const leafLoops = Array.from({ length: leafWorkerCount }, async () => {
                try {
                    while (sCursor < sceneTasks.length) {
                        if (runSignal.aborted) break;
                        const taskIdx = sCursor++;
                        const { arc, sc, scIdx, sceneCount } = sceneTasks[taskIdx];
                        const rawText = String(textsData[sc.node_id]?.text || '').slice(0, 7000);
                        const leafPrompt =
                            `你是《${bookName}》文本目录索引员。请为下面这段完整场景生成检索索引（注意把人称代词消解为具体人名）：\n` +
                            `1. title: 6-14字场景标题，概括地点/人物或核心事件；\n` +
                            `2. summary: 2句话（70-140字），保留人名、化名/外号、专有名词、重要物品、数字和事件转折；若角色在对话中回忆或提及往事、身世、救援、小队组建等过往经历，必须明确记录“回忆当年/提及某人某事”等线索；\n` +
                            `3. characters: 本幕直接出场或对话中明确提及的关键/过往人物数组（最多6人）；\n` +
                            `4. tone_tags: 仅能从 [${ALLOWED_TONE_TAGS.join(', ')}] 中严格挑选 1-2 个，严禁自造、改写或拆分标签。\n` +
                            `只输出严格 JSON：{"title":"...","summary":"...","characters":[],"tone_tags":[]}\n\n` +
                            `所属篇章：${arc.series || ''} / ${arc.title}\n正文：\n${rawText}`;
                        const tCall = Date.now();
                        const parsed = await callLlmJsonInBrowser(apiCfg, leafPrompt, runSignal, 3, rateGate);
                        if (runSignal.aborted) break;
                        const dt = Math.max(1, Date.now() - tCall);
                        sc.title = String(parsed.title || '').trim() || sc.title || `${arc.title}·片段`;
                        sc.summary = String(parsed.summary || '').trim() || sc.summary;
                        sc.tone_tags = normalizeToneTags(parsed.tone_tags, sc.tone_tags);
                        sc._chars = Array.isArray(parsed.characters)
                            ? parsed.characters.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
                            : [];
                        sc._llm_done = true;
                        upgradedScenes += 1;
                        doneScenes += 1;
                        doneCalls += 1;
                        donePhase1Calls += 1;
                        unsavedCounter += 1;
                        totalCallMs += dt;
                        phase1CallMs += dt;

                        const remForArc = (arcPendingScenes.get(arc.arc_id) || 1) - 1;
                        arcPendingScenes.set(arc.arc_id, remForArc);

                        if (remForArc === 0) {
                            if ((arc.scenes || []).length <= 1) {
                                finalizeSingleSceneArc(arc);
                                void persistStatsAndCheckpoint(false).catch(() => {});
                                onProgress(
                                    buildProgressPayload({
                                        phase: 'arcs',
                                        event: 'arc',
                                        arcCompleted: true,
                                        arcTitle: arc.title,
                                        series: arc.series || '',
                                        sceneTitle: sc.title,
                                        sceneIdx: scIdx + 1,
                                        sceneCount,
                                    })
                                );
                                continue;
                            }
                            readyMultiArcs.push(arc);
                        }

                        if (unsavedCounter >= Math.max(8, workers)) {
                            await persistStatsAndCheckpoint(true);
                        }
                        onProgress(
                            buildProgressPayload({
                                phase: 'arcs',
                                event: 'scene',
                                arcTitle: arc.title,
                                series: arc.series || '',
                                sceneTitle: sc.title,
                                sceneIdx: scIdx + 1,
                                sceneCount,
                            })
                        );
                    }
                } catch (err) {
                    if (!firstFatalErr && !signal?.aborted) {
                        firstFatalErr = err;
                    }
                    runAbortCtrl.abort();
                }
            });
            await Promise.allSettled(leafLoops);
            if (signal?.aborted) throw new Error('用户已暂停/终止 LLM 建库');
            if (firstFatalErr) throw firstFatalErr;
            await persistStatsAndCheckpoint(true);
        }

        if (runSignal.aborted) {
            throw new Error(signal?.aborted ? '用户已暂停/终止 LLM 建库' : (firstFatalErr?.message || 'LLM 构建已中断'));
        }

        // Phase 1B: Concurrent multi-scene arc summary synthesis (all scenes fed, no 25-scene cap)
        if (readyMultiArcs.length > 0) {
            let aCursor = 0;
            const arcWorkerCount = Math.min(workers, readyMultiArcs.length);
            const arcLoops = Array.from({ length: arcWorkerCount }, async () => {
                try {
                    while (aCursor < readyMultiArcs.length) {
                        if (runSignal.aborted) break;
                        const idx = aCursor++;
                        const arc = readyMultiArcs[idx];
                        const scenes = arc.scenes || [];
                        const scLines = scenes
                            .map((s) => `- [${s.node_id}] ${s.title}: ${s.summary}`)
                            .join('\n');
                        const arcPrompt =
                            `根据《${bookName}》篇章的子场景摘要提炼篇章总目信息：\n` +
                            `1. description: 1-2句话（60-120字）概括全章核心人物与事件，必须保留团队/势力/身份变动（如队长交接、更名、分队重组、吸纳新成员）与重要往事揭秘；\n` +
                            `2. characters: 核心出场及关键提及人物数组（最多8人）；\n` +
                            `3. tone_tags: 仅能从 [${ALLOWED_TONE_TAGS.join(', ')}] 中严格挑选 1-2 个，严禁自造、改写或拆分标签。\n` +
                            `只输出 JSON：{"description":"...","characters":[],"tone_tags":[]}\n\n` +
                            `篇章：${arc.series || ''} / ${arc.title}\n子场景：\n${scLines}`;
                        const tArc = Date.now();
                        const parsedArc = await callLlmJsonInBrowser(apiCfg, arcPrompt, runSignal, 3, rateGate);
                        if (runSignal.aborted) break;
                        const dtArc = Math.max(1, Date.now() - tArc);
                        arc.description = String(parsedArc.description || '').trim() || arc.description;
                        const chars = Array.isArray(parsedArc.characters)
                            ? parsedArc.characters.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
                            : [];
                        if (chars.length) arc.characters = chars;
                        const scToneCounts = new Map();
                        for (const sc of scenes) {
                            for (const t of normalizeToneTags(sc.tone_tags)) {
                                scToneCounts.set(t, (scToneCounts.get(t) || 0) + 1);
                            }
                        }
                        const scTopTones = [...scToneCounts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
                        arc.tone_tags = normalizeToneTags(parsedArc.tone_tags, scTopTones.length ? scTopTones : arc.tone_tags);
                        arc.key_items = scenes
                            .slice(0, 8)
                            .map((s) => s.title)
                            .filter(Boolean);
                        arc._llm_done = true;
                        for (const sc of scenes) delete sc._chars;
                        completedArcs += 1;
                        doneCalls += 1;
                        donePhase1Calls += 1;
                        unsavedCounter += 1;
                        totalCallMs += dtArc;
                        phase1CallMs += dtArc;
                        if (unsavedCounter >= Math.max(4, Math.ceil(workers / 2))) {
                            await persistStatsAndCheckpoint(true);
                        }
                        onProgress(
                            buildProgressPayload({
                                phase: 'arcs',
                                event: 'arc',
                                arcCompleted: true,
                                arcTitle: arc.title,
                                series: arc.series || '',
                            })
                        );
                    }
                } catch (err) {
                    if (!firstFatalErr && !signal?.aborted) {
                        firstFatalErr = err;
                    }
                    runAbortCtrl.abort();
                }
            });
            await Promise.allSettled(arcLoops);
            if (signal?.aborted) throw new Error('用户已暂停/终止 LLM 建库');
            if (firstFatalErr) throw firstFatalErr;
            await persistStatsAndCheckpoint(true);
        }

        if (runSignal.aborted) {
            throw new Error(signal?.aborted ? '用户已暂停/终止 LLM 建库' : (firstFatalErr?.message || 'LLM 构建已中断'));
        }

        // Phase 2: Series summary + character aliases + glossary synthesis per touched series
        if (!skipMeta) {
            phase2StartedAtMs = Date.now();
            const groupedSeries = new Map();
            for (const a of targetArcs) {
                if (!isArcLlmDone(a, pack.indexData)) continue;
                const serName = String(a.series || a.category || '正文卷').trim();
                if (!groupedSeries.has(serName)) groupedSeries.set(serName, []);
                groupedSeries.get(serName).push(a);
            }

            pack.indexData.series_summaries = pack.indexData.series_summaries || {};

            for (const [serName] of groupedSeries.entries()) {
                if (runSignal.aborted) throw new Error('用户已暂停/终止 LLM 建库');
                const fullSerArcs = allArcs.filter((a) => String(a.series || a.category || '正文卷').trim() === serName);
                const { digestText, topChars } = buildSeriesDigestInBrowser(fullSerArcs);
                onProgress(
                    buildProgressPayload({
                        phase: 'series_meta',
                        event: 'series_meta_start',
                        series: serName,
                    })
                );
                const metaPrompt =
                    `你是《${bookName}》文本资料库总编。请根据以下「${serName}」的章节脉络与高频人物表，提炼全卷级检索元数据与知识图谱：\n` +
                    `1. series_summary: 60-120字精炼概括本卷主线剧情、核心舞台与关键转折；\n` +
                    `2. aliases: 同一人物/实体的本名、化名、外号、简称对照二维数组（每组至少2项，严禁把不同人混为一组，最多25组）；\n` +
                    `3. glossary: 本卷重要势力、组织、小队编制、能力体系、核心地点或器物速查数组（每条“名称：一句话说明”，对核心小队/组织务必写全各分队或各期成员名单与更迭，如一队/二队/新老成员，最多20条）。\n` +
                    `只输出严格 JSON：{"series_summary":"60-120字概括本卷主线、核心舞台与转折","aliases":[["正式名","化名/外号/简称"]],"glossary":["重要势力/小队/组织/地点：一句话说明（写明成员或分支）"]}\n\n` +
                    `高频人物：${topChars.length ? topChars.join(', ') : '（暂无）'}\n` +
                    `章节脉络（共 ${fullSerArcs.length} 章）：\n${digestText}`;
                const tMeta = Date.now();
                try {
                    const parsedMeta = await callLlmJsonInBrowser(apiCfg, metaPrompt, runSignal, 3, rateGate);
                    const serSum = String(parsedMeta.series_summary || '').trim();
                    let seriesUpdated = false;
                    if (serSum) {
                        pack.indexData.series_summaries[serName] = serSum;
                        synthesizedSeries += 1;
                        seriesUpdated = true;
                    }
                    if (Array.isArray(parsedMeta.aliases) && parsedMeta.aliases.length) {
                        pack.config.aliases = mergeAliasGroupsInBrowser(pack.config.aliases || [], parsedMeta.aliases, 60, pack.config.locked_aliases || []);
                        seriesUpdated = true;
                    }
                    if (Array.isArray(parsedMeta.glossary) && parsedMeta.glossary.length) {
                        pack.config.glossary = mergeGlossaryInBrowser(pack.config.glossary || [], parsedMeta.glossary, 40, pack.config.locked_glossary || []);
                        seriesUpdated = true;
                    }
                    if (seriesUpdated) {
                        await persistStatsAndCheckpoint(true);
                    }
                } catch (err) {
                    if (signal?.aborted || runSignal.aborted) throw err;
                    // Non-fatal if series meta synthesis fails on a single volume
                } finally {
                    const dtMeta = Math.max(1, Date.now() - tMeta);
                    doneCalls += 1;
                    doneSeries += 1;
                    phase2DoneCalls += 1;
                    totalCallMs += dtMeta;
                    phase2CallMs += dtMeta;
                }
                onProgress(
                    buildProgressPayload({
                        phase: 'series_meta',
                        event: 'series_meta_done',
                        series: serName,
                    })
                );
            }

            await persistStatsAndCheckpoint(true);
        } else if (preReadyFinalized > 0 || completedArcs > 0 || upgradedScenes > 0) {
            await persistStatsAndCheckpoint(true);
        }
    } catch (err) {
        if (completedArcs > 0 || upgradedScenes > 0 || synthesizedSeries > 0) {
            await persistStatsAndCheckpoint(true).catch(() => {});
        }
        throw err;
    } finally {
        if (signal) {
            signal.removeEventListener('abort', onExternalAbort);
        }
    }

    onProgress(
        buildProgressPayload({
            phase: 'done',
            event: 'done',
        })
    );

    return {
        upgradedArcs: completedArcs,
        upgradedScenes,
        synthesizedSeries,
        aliasesCount: (pack.config.aliases || []).length,
        glossaryCount: (pack.config.glossary || []).length,
        relationsCount: (pack.graphData || []).length,
        elapsedMs: Math.max(0, Date.now() - startedAtMs),
    };
}
