import { stripMarkup, formatCharCount, normalizeOrder, isOrderAllowed, extractJsonObject, normalizeCorpusConfig } from './core_utils.js';
import { postChatCompletion } from './llm_stream.js';
import { normalizeLibrarianMemoryInBrowser, matchLibrarianNotesInBrowser, formatLibrarianHintsInBrowser, deriveLibrarianNoteInBrowser, recordLibrarianNoteInBrowser, applyLibrarianMemoryActionInBrowser } from './librarian_memory.js';
import { buildCharacterTimeline, buildSceneObiText, createBm25fIndex, scoreVectorCrossFire, rrfFuseLists, requestSceneRerank, requestTocEmbeddings, resolveFastEngine, runDecisionPoolSearch, runChunkedRerankSearch } from './retrieval.js';
import { idbGetTocVectors, idbGetLibrarianMemory, persistLibrarianMemory } from './storage.js';

// In-Browser Tree Agent & Grep Runtime
/** 本局记忆召回：数据库插件附在用户消息里的「编号(摘要)」条目，由扩展端提取后传入。 */
export function normalizeSessionRecall(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const out = [];
    let total = 0;
    for (const item of list) {
        const line = String(item || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        if (!line) continue;
        if (total + line.length > 1200 || out.length >= 30) break;
        out.push(line);
        total += line.length;
    }
    return out;
}

function cleanRecentMessageText(raw) {
    let s = String(raw || '');
    const taggedUser = s.match(/<本轮用户输入\b[^>]*>([\s\S]*?)<\/本轮用户输入>/i);
    if (taggedUser) s = taggedUser[1];
    return s
        .replace(/<(thinking|think|thought|inner_thought|inner_voice|心里话|内心独白|内心|details|recall|supplement|bbi_image|tableEdit)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<([a-z0-9_]+_source_reference)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/```html[\s\S]*?```/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function createBrowserTreeAgent(pack) {
    const corpusId = pack.id;
    const corpusConfig = normalizeCorpusConfig(pack.config, corpusId);
    const indexData = pack.indexData || { arcs: [] };
    const textsData = pack.textsData || {};
    const seriesSummaries = indexData.series_summaries || {};
    let librarianNotes = normalizeLibrarianMemoryInBrowser(pack.librarianMemory || []);

    const arcMap = new Map();
    const sceneMetaMap = new Map();
    const arcBaseHayMap = new Map();
    const arcFullHayMap = new Map();
    const sceneSearchHayMap = new Map();
    const searchableScenes = [];
    const categorySet = new Set();
    const toneCounts = new Map();
    const bumpTone = (t) => {
        if (!t) return;
        toneCounts.set(t, (toneCounts.get(t) || 0) + 1);
    };
    const seriesStatsMap = new Map();
    let maxOrderAvailable = 0;

    const aliasMap = new Map();
    for (const grp of corpusConfig.aliases || []) {
        if (!Array.isArray(grp)) continue;
        const clean = grp.map((x) => String(x || '').trim()).filter(Boolean);
        for (const item of clean) {
            const low = item.toLowerCase();
            aliasMap.set(low, [...new Set([...(aliasMap.get(low) || []), ...clean])]);
        }
    }
    const expandAliases = (term) => {
        const t = String(term || '').trim();
        if (!t) return [];
        return aliasMap.get(t.toLowerCase()) || [t];
    };

    const effectiveSceneOrder = (sc, arc) => {
        if (sc && sc.order !== undefined && sc.order !== null && sc.order !== '') return Number(sc.order);
        if (arc && arc.order !== undefined && arc.order !== null && arc.order !== '') return Number(arc.order);
        return null;
    };

    let summarizedScenes = 0;
    let summarizedArcs = 0;

    for (const arc of indexData.arcs || []) {
        arcMap.set(arc.arc_id, arc);
        const arcSeries = String(arc.series || '').trim();
        const arcCat = String(arc.category || '').trim();
        if (arcCat) categorySet.add(arcCat);
        const arcTones = Array.isArray(arc.tone_tags) ? arc.tone_tags.map(String).filter(Boolean) : [];
        arcTones.forEach(bumpTone);
        if (arc.order != null && Number.isFinite(Number(arc.order))) {
            maxOrderAvailable = Math.max(maxOrderAvailable, Number(arc.order));
        }

        const serKey = arcSeries || arcCat || '默认分卷';
        if (!seriesStatsMap.has(serKey)) {
            seriesStatsMap.set(serKey, {
                series: serKey,
                arcs: 0,
                scenes: 0,
                total_chars: 0,
                min_order: null,
                max_order: null,
                categories: new Set(),
            });
        }
        const ss = seriesStatsMap.get(serKey);
        ss.arcs += 1;
        ss.scenes += (arc.scenes || []).length;
        ss.total_chars += Number(arc.total_chars) || 0;
        if (arcCat) ss.categories.add(arcCat);
        if (arc.order != null && Number.isFinite(Number(arc.order))) {
            const ord = Number(arc.order);
            ss.min_order = ss.min_order === null ? ord : Math.min(ss.min_order, ord);
            ss.max_order = ss.max_order === null ? ord : Math.max(ss.max_order, ord);
        }

        const arcMetaHay = [arc.title, arc.description, arcSeries, ...(arc.characters || []), ...(arc.key_items || [])]
            .join(' ')
            .toLowerCase();
        const arcBaseHay = [arc.title, arc.description, ...(arc.characters || [])].join(' ').toLowerCase();
        arcBaseHayMap.set(arc.arc_id, arcBaseHay);
        const arcSceneHays = [];

        const arcScenes = arc.scenes || [];
        let arcAllScenesDone = arcScenes.length > 0;
        for (const sc of arcScenes) {
            const scDone = sc._llm_done === true || (sc._llm_done !== false && Boolean(String(sc.summary || '').trim()));
            if (scDone) summarizedScenes += 1;
            else arcAllScenesDone = false;
            const scOrder = effectiveSceneOrder(sc, arc);
            if (scOrder !== null && Number.isFinite(scOrder)) {
                maxOrderAvailable = Math.max(maxOrderAvailable, scOrder);
            }
            const scTones = Array.isArray(sc.tone_tags) && sc.tone_tags.length ? sc.tone_tags : arcTones;
            scTones.forEach(bumpTone);
            const scHay = `${sc.title || ''} ${sc.summary || ''}`.toLowerCase();
            sceneSearchHayMap.set(sc.node_id, scHay);
            arcSceneHays.push(scHay);
            sceneMetaMap.set(sc.node_id, {
                ...sc,
                arc_id: arc.arc_id,
                arc_title: arc.title,
                arc_series: arcSeries,
                arc_category: arcCat,
                arc_characters: arc.characters || [],
                effective_order: scOrder,
                effective_tones: scTones,
            });
            const rawItem = textsData[sc.node_id];
            if (rawItem && rawItem.text) {
                const cleanText = stripMarkup(rawItem.text);
                const lines = cleanText
                    .split(/\n+/)
                    .map((l) => l.trim())
                    .filter(Boolean);
                searchableScenes.push({
                    node_id: sc.node_id,
                    arc_id: arc.arc_id,
                    arc_title: arc.title,
                    series: arcSeries,
                    category: arcCat,
                    title: sc.title || sc.group_title || '',
                    order: scOrder,
                    tone_tags: scTones,
                    chars: sc.chars || cleanText.length,
                    metaHay: `${arcMetaHay} ${sc.title || ''} ${sc.summary || ''}`.toLowerCase(),
                    lowerTitle: `${arc.title || ''} ${sc.title || ''}`.toLowerCase(),
                    cleanText,
                    lowerText: cleanText.toLowerCase(),
                    lines,
                });
            }
        }
        if (arc._llm_done === true || (arc._llm_done !== false && arcAllScenesDone && arcScenes.length > 0)) {
            summarizedArcs += 1;
        }
        arcFullHayMap.set(arc.arc_id, `${arcBaseHay} ${arcSceneHays.join(' ')}`);
    }

    const explicitLlmScenes = typeof indexData.stats?.llm_scenes === 'number' ? indexData.stats.llm_scenes : null;
    const explicitLlmArcs = typeof indexData.stats?.llm_arcs === 'number' ? indexData.stats.llm_arcs : null;
    const resolvedLlmScenes = explicitLlmScenes !== null
        ? explicitLlmScenes
        : (explicitLlmArcs === 0 ? 0 : summarizedScenes);
    const resolvedLlmArcs = explicitLlmArcs !== null
        ? explicitLlmArcs
        : (explicitLlmScenes === 0 ? 0 : summarizedArcs);

    const stats = {
        arcs: indexData.stats?.arcs || (indexData.arcs || []).length,
        scenes: indexData.stats?.scenes || sceneMetaMap.size,
        total_chars: indexData.stats?.total_chars || searchableScenes.reduce((a, s) => a + s.chars, 0),
        max_order: maxOrderAvailable,
        llm_scenes: resolvedLlmScenes,
        llm_arcs: resolvedLlmArcs,
    };
    const categories = [...categorySet];
    const seriesList = [...seriesStatsMap.values()].map((s) => ({
        ...s,
        categories: [...s.categories],
        summary: String(seriesSummaries[s.series] || '').trim(),
    }));
    // Cap to top 12 by frequency so legacy corpora with unconstrained tags do not bloat agent prompts.
    const toneTags = [...toneCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([t]) => t);

    let cachedBm25fIndex = null;
    function getBm25fIndex() {
        if (!cachedBm25fIndex) {
            cachedBm25fIndex = createBm25fIndex(indexData.arcs || [], corpusConfig);
        }
        return cachedBm25fIndex;
    }

    function resolveMaxOrder(rawMaxOrder) {
        if (rawMaxOrder === undefined || rawMaxOrder === null || rawMaxOrder === '') {
            return corpusConfig.spoiler_gate?.enabled
                ? normalizeOrder(corpusConfig.spoiler_gate.default_max_order)
                : null;
        }
        return normalizeOrder(rawMaxOrder);
    }

    function seriesHasHiddenArcs(serKey, maxOrder) {
        if (maxOrder === null || maxOrder === undefined) return false;
        for (const arc of indexData.arcs || []) {
            const k = String(arc.series || arc.category || '默认分卷').trim();
            if (k !== serKey) continue;
            if (!isOrderAllowed(arc.order, maxOrder)) return true;
            if ((arc.scenes || []).some((s) => !isOrderAllowed(effectiveSceneOrder(s, arc), maxOrder))) return true;
        }
        return false;
    }

    function buildSeriesListFromVisible(visibleEntries, maxOrder) {
        if (maxOrder === null || maxOrder === undefined) return seriesList;
        const map = new Map();
        for (const entry of visibleEntries) {
            const arc = entry.arc || entry;
            const scenes = entry.scenes || [];
            const serKey = String(arc.series || arc.category || '默认分卷').trim();
            if (!map.has(serKey)) {
                map.set(serKey, {
                    series: serKey,
                    arcs: 0,
                    scenes: 0,
                    total_chars: 0,
                    min_order: null,
                    max_order: null,
                    categories: new Set(),
                });
            }
            const ss = map.get(serKey);
            ss.arcs += 1;
            ss.scenes += scenes.length;
            ss.total_chars += scenes.reduce((acc, s) => acc + (Number(s.chars) || 0), 0) || Number(arc.total_chars) || 0;
            if (arc.category) ss.categories.add(arc.category);
            if (arc.order != null && Number.isFinite(Number(arc.order))) {
                const ord = Number(arc.order);
                ss.min_order = ss.min_order === null ? ord : Math.min(ss.min_order, ord);
                ss.max_order = ss.max_order === null ? ord : Math.max(ss.max_order, ord);
            }
        }
        return [...map.values()].map((s) => ({
            ...s,
            categories: [...s.categories],
            summary: seriesHasHiddenArcs(s.series, maxOrder) ? '' : String(seriesSummaries[s.series] || '').trim(),
        }));
    }

    function getTreeIndex({ maxOrder: rawMaxOrder } = {}) {
        const maxOrder = resolveMaxOrder(rawMaxOrder);
        const visible = [];
        for (const arc of indexData.arcs || []) {
            if (!isOrderAllowed(arc.order, maxOrder)) continue;
            const rawScenes = arc.scenes || [];
            const visScenes = rawScenes.filter((s) => isOrderAllowed(effectiveSceneOrder(s, arc), maxOrder));
            if (rawScenes.length > 0 && visScenes.length === 0) continue;
            visible.push({ ...arc, scenes: visScenes });
        }
        const visScenesCount = visible.reduce((acc, a) => acc + (a.scenes || []).length, 0);
        const visChars = visible.reduce(
            (acc, a) => acc + (a.scenes || []).reduce((sAcc, s) => sAcc + (Number(s.chars) || 0), 0),
            0
        );
        const visSeries = buildSeriesListFromVisible(visible, maxOrder);
        const visSeriesSummaries =
            maxOrder !== null
                ? Object.fromEntries(visSeries.filter((s) => s.summary).map((s) => [s.series, s.summary]))
                : seriesSummaries;
        return {
            corpus_id: corpusId,
            corpus_name: corpusConfig.name,
            version: indexData.version || 2,
            source: indexData.source || '',
            built_at: indexData.built_at || '',
            max_order: maxOrder,
            stats:
                maxOrder !== null
                    ? {
                          arcs: visible.length,
                          scenes: visScenesCount,
                          total_chars: visChars,
                          max_order: stats.max_order,
                          llm_scenes: stats.llm_scenes,
                          llm_arcs: stats.llm_arcs,
                      }
                    : stats,
            categories,
            series: visSeries,
            series_summaries: visSeriesSummaries,
            tone_tags: toneTags,
            arcs: visible,
            aliases: corpusConfig.aliases || [],
            corpus: {
                id: corpusId,
                name: corpusConfig.name,
                description: corpusConfig.description,
                spoiler_gate: corpusConfig.spoiler_gate,
                ui: corpusConfig.ui,
            },
        };
    }

    function getSceneText(nodeId, { maxOrder: rawMaxOrder } = {}) {
        const id = String(nodeId || '').trim();
        const item = textsData[id];
        if (!item) return null;
        const hasMeta = sceneMetaMap.has(id);
        const sm = hasMeta ? sceneMetaMap.get(id) : {};
        const arc = arcMap.get(item.arc_id) || {};
        const scOrder = sm.effective_order ?? null;
        const maxOrder = resolveMaxOrder(rawMaxOrder);
        if ((maxOrder !== null && !hasMeta) || !isOrderAllowed(scOrder, maxOrder)) {
            return { blocked: true, order: scOrder, max_order: maxOrder };
        }
        const clean = stripMarkup(item.text);
        return {
            node_id: id,
            arc_id: item.arc_id,
            arc_title: item.arc_title || arc.title || '',
            series: sm.arc_series || arc.series || '',
            category: sm.arc_category || arc.category || '',
            group: item.group,
            group_title: item.group_title || sm.group_title || '',
            title: sm.title || item.group_title || '',
            order: scOrder,
            tone_tags: sm.effective_tones || [],
            summary: sm.summary || '',
            chars: clean.length,
            characters: sm.arc_characters || arc.characters || [],
            text: clean,
        };
    }

    function grepScenes(rawQuery, opts = {}) {
        const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 60);
        const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
        const rawSortBy = String(opts.sort_by || opts.sortBy || 'relevance').trim().toLowerCase();
        const sortBy = rawSortBy === 'diversity' || rawSortBy === 'rarity' ? rawSortBy : 'relevance';
        const maxOrder = opts.maxOrder ?? null;
        const catFilter = String(opts.category || '').trim();
        const toneFilter = String(opts.tone || '').trim().toLowerCase();
        const t0 = performance.now();
        const q = String(rawQuery || '').trim();
        if (!q) {
            return { took_ms: 0, total: 0, cameo_count: 0, all_matched: false, sort_by: sortBy, offset, has_more: false, next_offset: null, buckets: [], hits: [] };
        }

        const tokens = q.split(/[\s,，、]+/).map((x) => x.trim()).filter(Boolean);
        const groups = tokens.map((tk) => expandAliases(tk).map((a) => a.toLowerCase()));
        const flatAliases = [...new Set(groups.flat())];

        const eligible = searchableScenes.filter((sc) => {
            if (!isOrderAllowed(sc.order, maxOrder)) return false;
            if (catFilter && sc.category !== catFilter) return false;
            if (toneFilter && !(sc.tone_tags || []).some((t) => String(t).toLowerCase().includes(toneFilter))) return false;
            return true;
        });

        const collect = (requireAll) => {
            const matched = [];
            for (const sc of eligible) {
                let groupsHit = 0;
                let totalOccurrences = 0;
                for (const grp of groups) {
                    let grpCount = 0;
                    for (const term of grp) {
                        let idx = sc.lowerText.indexOf(term);
                        if (idx >= 0) {
                            while (idx >= 0) {
                                grpCount += 1;
                                idx = sc.lowerText.indexOf(term, idx + term.length);
                            }
                        } else if (sc.lowerTitle.includes(term)) {
                            grpCount += 1;
                        }
                    }
                    if (grpCount > 0) {
                        groupsHit += 1;
                        totalOccurrences += grpCount;
                    }
                }
                if (requireAll ? groupsHit < groups.length : groupsHit === 0) continue;
                const cameo = !flatAliases.some((a) => sc.metaHay.includes(a));
                const snippets = [];
                for (let i = 0; i < sc.lines.length; i++) {
                    const low = sc.lines[i].toLowerCase();
                    if (flatAliases.some((a) => low.includes(a))) {
                        const win = sc.lines.slice(Math.max(0, i - 1), Math.min(sc.lines.length, i + 2));
                        snippets.push(win.join(' / '));
                        if (snippets.length >= 2) break;
                    }
                }
                matched.push({
                    node_id: sc.node_id,
                    arc_id: sc.arc_id,
                    arc_title: sc.arc_title,
                    series: sc.series,
                    category: sc.category,
                    title: sc.title,
                    order: sc.order,
                    tone_tags: sc.tone_tags,
                    chars: sc.chars,
                    groups_hit: groupsHit,
                    match_count: totalOccurrences,
                    cameo,
                    snippet: snippets.join(' … ').slice(0, 260),
                });
            }
            return matched;
        };

        let allMatched = true;
        let pool = collect(true);
        if (!pool.length && groups.length > 1) {
            allMatched = false;
            pool = collect(false);
        }
        pool.sort((a, b) => Number(b.cameo) - Number(a.cameo) || b.groups_hit - a.groups_hit || b.match_count - a.match_count);
        const numeric = pool.filter((h) => h.order !== null && h.order !== undefined && Number.isFinite(Number(h.order)));
        const nonNumeric = pool.filter((h) => !(h.order !== null && h.order !== undefined && Number.isFinite(Number(h.order))));
        const rawBuckets = [];
        if (numeric.length) {
            let minOrd = Infinity;
            let maxOrd = -Infinity;
            for (const h of numeric) {
                const o = Number(h.order);
                if (o < minOrd) minOrd = o;
                if (o > maxOrd) maxOrd = o;
            }
            const bucketCount = maxOrd > minOrd && numeric.length >= 5 ? Math.min(8, Math.max(5, Math.ceil(numeric.length / 4))) : 1;
            const span = Math.max(1, maxOrd - minOrd + 1);
            for (let idx = 0; idx < bucketCount; idx++) {
                const bMin = minOrd + Math.floor((idx * span) / bucketCount);
                const bMax = idx === bucketCount - 1 ? maxOrd : Math.max(bMin, minOrd + Math.floor(((idx + 1) * span) / bucketCount) - 1);
                rawBuckets.push({ min_order: bMin, max_order: bMax, items: [] });
            }
            for (const h of numeric) {
                const o = Number(h.order);
                const idx = bucketCount === 1 ? 0 : Math.min(bucketCount - 1, Math.floor(((o - minOrd) * bucketCount) / span));
                rawBuckets[idx].items.push(h);
            }
        }
        let ordered = pool;
        if (sortBy === 'diversity' && rawBuckets.length > 1) {
            ordered = [];
            const cursors = rawBuckets.map(() => 0);
            let added = true;
            while (added) {
                added = false;
                for (let i = 0; i < rawBuckets.length; i++) {
                    if (cursors[i] < rawBuckets[i].items.length) {
                        ordered.push(rawBuckets[i].items[cursors[i]++]);
                        added = true;
                    }
                }
            }
            ordered.push(...nonNumeric);
        } else if (sortBy === 'rarity') {
            const arcFreq = new Map();
            for (const h of pool) arcFreq.set(h.arc_id, (arcFreq.get(h.arc_id) || 0) + 1);
            ordered = [...pool].sort((a, b) => (arcFreq.get(a.arc_id) || 0) - (arcFreq.get(b.arc_id) || 0) || a.match_count - b.match_count || b.groups_hit - a.groups_hit);
        }
        const hits = ordered.slice(offset, offset + limit);
        const hasMore = offset + hits.length < ordered.length;
        const nextOffset = hasMore ? offset + hits.length : null;
        const buckets = rawBuckets.filter((b) => b.items.length > 0).map((b) => ({ min_order: b.min_order, max_order: b.max_order, count: b.items.length }));
        const cameos = pool.filter((x) => x.cameo);
        return {
            took_ms: Number((performance.now() - t0).toFixed(2)),
            total: pool.length,
            cameo_count: cameos.length,
            all_matched: allMatched,
            sort_by: sortBy,
            offset,
            has_more: hasMore,
            next_offset: nextOffset,
            buckets,
            hits,
        };
    }

    async function callChat({ base, key, model, messages, tools, toolChoice = 'auto', maxTokens, temperature, reasoningEffort, stream = true, onDelta = null, signal = null }) {
        const cleanBase = String(base || '')
            .trim()
            .replace(/\/+$/, '')
            .replace(/\/(?:chat\/completions|models)$/i, '')
            .replace(/\/+$/, '');
        const body = { model, messages };
        if (temperature !== undefined && temperature !== null && temperature !== '' && Number.isFinite(Number(temperature))) {
            body.temperature = Number(temperature);
        }
        const re = String(reasoningEffort || '').trim().toLowerCase();
        if (re) body.reasoning_effort = re;
        const mt = Number(maxTokens);
        if (Number.isFinite(mt) && mt > 0) body.max_tokens = Math.floor(mt);
        if (tools && tools.length) {
            body.tools = tools;
            body.tool_choice = toolChoice || 'auto';
        }
        // stream=true: SSE assembled back into one message, idle timeout instead of a total timeout.
        const maxAttempts = 2;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (signal?.aborted) throw new Error('检索请求已中止');
            try {
                return await postChatCompletion({ url: `${cleanBase}/chat/completions`, key, body, stream: stream !== false, idleMs: 90000, signal, onDelta });
            } catch (err) {
                if (signal?.aborted) throw err;
                const status = Number(err?.status) || 0;
                if (body.tool_choice === 'none' && [400, 422].includes(status) && attempt + 1 < maxAttempts) {
                    delete body.tools;
                    delete body.tool_choice;
                    continue;
                }
                const isTransient = [429, 502, 503, 504].includes(status);
                if (isTransient && attempt + 1 < maxAttempts) {
                    const waitMs = err.retryAfterMs ? Math.min(5000, Math.max(500, err.retryAfterMs)) : 1500;
                    await new Promise((resolve, reject) => {
                        if (signal?.aborted) { reject(new Error('检索请求已中止')); return; }
                        const onAbort = () => { clearTimeout(tm); reject(new Error('检索请求已中止')); };
                        const tm = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, waitMs);
                        signal?.addEventListener?.('abort', onAbort, { once: true });
                    });
                    continue;
                }
                throw err && err.status ? new Error(`LLM ${err.message.slice(0, 170)}`) : err;
            }
        }
    }

    async function searchLowCost(payload, apiCfg, { onProgress = null, signal = null, t0, maxOrder, maxScenes, pov, visibleArcs }) {
        const query = String(payload.query || '').trim();
        const recentChat = Array.isArray(payload.recentChat) ? payload.recentChat : [];
        const sessionRecall = Array.isArray(payload.sessionRecall) ? payload.sessionRecall : [];
        const onDemand = String(payload.onDemand || '').trim();
        const trace = [];
        const steps = [];

        // Build visible obi pool (strictly filtered by maxOrder spoiler gate) + neighbor map for ±1 continuity
        const obiPool = [];
        const obiById = new Map();
        const visibleArcScenes = new Map();
        for (const { arc, scenes } of visibleArcs) {
            const arcIds = [];
            for (const sc of scenes) {
                const nid = String(sc.node_id || '').trim();
                if (!nid) continue;
                const scOrder = effectiveSceneOrder(sc, arc);
                const obi = buildSceneObiText(arc, sc);
                const rec = {
                    node_id: nid,
                    arc_id: arc.arc_id,
                    arc_title: arc.title || '',
                    series: arc.series || arc.category || '',
                    title: sc.title || sc.group_title || '',
                    summary: sc.summary || '',
                    characters: Array.isArray(sc.characters) && sc.characters.length ? sc.characters : (arc.characters || []),
                    order: scOrder,
                    text: obi,
                    idxInArc: arcIds.length,
                };
                arcIds.push(nid);
                obiPool.push(rec);
                obiById.set(nid, rec);
            }
            if (arcIds.length) visibleArcScenes.set(arc.arc_id, arcIds);
        }

        // Load librarian memory & match hints (update outer closure variable, never shadow)
        try {
            librarianNotes = await idbGetLibrarianMemory(corpusId);
            pack.librarianMemory = librarianNotes;
        } catch (_) {
            librarianNotes = Array.isArray(pack.librarianMemory) ? pack.librarianMemory : librarianNotes;
        }
        const primaryQuery = onDemand || query;
        const recentSnippet = recentChat
            .slice(-3)
            .map((m) => cleanRecentMessageText(m?.text || m?.mes || m?.content || ''))
            .filter(Boolean)
            .join('\n');
        const queryContext = [primaryQuery, recentSnippet.slice(0, 300)].filter(Boolean).join('\n');
        const matchedNotes = matchLibrarianNotesInBrowser(librarianNotes, queryContext, { expandAliases, maxOrder });

        // Query Dissection: separate primary focus, quoted clues, domain entities & coref context
        const bm25fIdx = getBm25fIndex();
        const signals = bm25fIdx.extractQuerySignals(primaryQuery, recentSnippet.slice(0, 360), { expandAliases });

        // Route 1: Multi-Probe Vector Cross-Fire (1 batched /embeddings call = 0 extra RPM, graceful fallback)
        let vectorHits = [];
        let vectorStatus = 'skipped';
        let vectorWeight = 0;
        let vectorMeta = null;
        const vecIdx = pack.tocVectors || (await idbGetTocVectors(corpusId));
        if (vecIdx && Array.isArray(vecIdx.items) && vecIdx.items.length) {
            pack.tocVectors = vecIdx;
            const embedModel = String(apiCfg.embedModel || vecIdx.model || '').trim();
            const hasEmbedEndpoint = Boolean(String(apiCfg.embedBase || apiCfg.chatBase || '').trim());
            const hasAnyKey = Boolean(String(apiCfg.embedKey || apiCfg.chatKey || '').trim());
            if (embedModel && hasEmbedEndpoint && hasAnyKey && vecIdx.model === embedModel) {
                try {
                    const probes = signals.vectorProbes.length
                        ? signals.vectorProbes
                        : [{ name: 'focus', text: primaryQuery.slice(0, 320), weight: 1.0 }];
                    // Pass embedBase/chatBase and embedKey/chatKey separately so requestTocEmbeddings enforces same-origin key isolation.
                    const qVecs = await requestTocEmbeddings(probes.map((p) => p.text), {
                        embedBase: apiCfg.embedBase || '',
                        chatBase: apiCfg.chatBase || '',
                        embedKey: apiCfg.embedKey || '',
                        chatKey: apiCfg.chatKey || '',
                        embedModel,
                    }, { signal });
                    const validPairs = Array.isArray(qVecs)
                        ? probes.map((p, i) => ({ probe: p, vec: qVecs[i] })).filter((x) => x.vec && (!vecIdx.dims || x.vec.length === vecIdx.dims))
                        : [];
                    if (validPairs.length) {
                        const cf = scoreVectorCrossFire(validPairs.map((x) => x.probe), validPairs.map((x) => x.vec), vecIdx.items, obiById, { limit: 80 });
                        vectorHits = cf.hits;
                        vectorWeight = cf.vectorWeight;
                        vectorMeta = { probes: validPairs.length, confidence: cf.confidence, weight: cf.vectorWeight, z: cf.zScore };
                        vectorStatus = `ok:${vectorHits.length}(p=${validPairs.length},c=${cf.confidence})`;
                    }
                } catch (e) {
                    vectorStatus = `fallback:${e?.message || 'embed_err'}`;
                }
            }
        }

        // Route 2: Alias-Group Deduplicated Domain-Trie BM25F (primary/context weighted separately)
        const bm25Hits = signals.bm25Groups.length
            ? bm25fIdx.searchGroups(signals.bm25Groups, { allowedIds: obiById, limit: 60 })
            : bm25fIdx.search(primaryQuery, { allowedIds: obiById, limit: 60 });

        // Route 3: Dual-Stage Full-Text Grep Cross-Fire (only high-SNR exact co-occurrence or rare clues enter RRF!)
        const grepHitMap = new Map(); // node_id -> { node_id, boost, snippet, cameo, allMatched, groupsHit }
        const ranGrepQueries = [];
        for (const gq of signals.grepQueries) {
            if (!gq?.query) continue;
            ranGrepQueries.push(gq.query);
            const grepRes = grepScenes(gq.query, { limit: gq.limit || 14, sort_by: gq.sort_by || 'relevance', maxOrder });
            const totalHits = Number(grepRes.total) || 0;
            // Reject noisy fallback hits (e.g. co-occurrence fell back to single ubiquitous protagonist name across 200+ scenes)
            if (gq.kind === 'cooccur' && !grepRes.all_matched) continue;
            if ((gq.kind === 'rare_clue' || gq.kind === 'clue') && totalHits > 35) continue;
            if (gq.kind === 'entity' && totalHits > 25) continue;
            for (const h of grepRes.hits || []) {
                if (!obiById.has(h.node_id)) continue;
                const isExactCooccur = gq.kind === 'cooccur' && grepRes.all_matched && h.groups_hit >= 2;
                const isRareExact = (gq.kind === 'rare_clue' || gq.kind === 'clue') && totalHits <= 20;
                const boost = isExactCooccur ? 2.1 : (isRareExact ? 1.55 : (h.cameo ? 1.25 : 1.0));
                const prev = grepHitMap.get(h.node_id);
                if (!prev || boost > prev.boost) {
                    grepHitMap.set(h.node_id, {
                        node_id: h.node_id,
                        boost,
                        snippet: String(h.snippet || '').trim(),
                        cameo: Boolean(h.cameo),
                        allMatched: Boolean(isExactCooccur),
                        groupsHit: Number(h.groups_hit) || 1,
                    });
                }
            }
            // If primary co-occurrence grep already returned strong exact hits, skip redundant rare-clue fallback
            if (gq.kind === 'cooccur' && grepRes.all_matched && (grepRes.hits || []).length >= 3) break;
        }
        const grepHits = [...grepHitMap.values()].sort((a, b) => b.boost - a.boost || b.groupsHit - a.groupsHit);
        const grepQueryTerms = ranGrepQueries.join(' | ');

        // Route 4: Librarian Memory refs + 1-hop link expansion (strictly spoiler-gated via obiById)
        const memHits = [];
        const seenMem = new Set();
        const noteById = new Map((librarianNotes || []).map((n) => [n.id, n]));
        for (const n of matchedNotes) {
            for (const r of n.refs || []) {
                if (r?.node_id && obiById.has(r.node_id) && !seenMem.has(r.node_id)) {
                    seenMem.add(r.node_id);
                    memHits.push({ node_id: r.node_id, boost: 1.15 });
                }
            }
            for (const linkedId of Object.keys(n.links || {}).slice(0, 3)) {
                const ln = noteById.get(linkedId);
                if (!ln) continue;
                for (const r of ln.refs || []) {
                    if (r?.node_id && obiById.has(r.node_id) && !seenMem.has(r.node_id)) {
                        seenMem.add(r.node_id);
                        memHits.push({ node_id: r.node_id, boost: 0.75 });
                    }
                }
            }
        }

        const hasLexicalAnchor = signals.primaryEntities.length > 0 || signals.quotedPhrases.length > 0 || signals.recentEntities.length > 0;
        const bm25Weight = hasLexicalAnchor ? 1.2 : (vectorHits.length && (vectorMeta?.confidence || 0) >= 0.45 ? 0.65 : 1.0);
        const effVectorWeight = vectorHits.length
            ? (hasLexicalAnchor ? vectorWeight : Number(Math.min(1.45, vectorWeight * 1.25).toFixed(3)))
            : 0;

        const rerankModel = String(apiCfg.rerankModel || '').trim();
        const hasRerankCfg = Boolean(
            rerankModel
            && String(apiCfg.rerankBase || apiCfg.embedBase || apiCfg.chatBase || '').trim()
            && String(apiCfg.rerankKey || apiCfg.embedKey || apiCfg.chatKey || '').trim()
        );

        const distinctSeriesCount = new Set(obiPool.map((x) => x.series).filter(Boolean)).size;
        const fused = rrfFuseLists(
            [
                { source: 'vector', items: vectorHits, weight: effVectorWeight },
                { source: 'bm25', items: bm25Hits, weight: bm25Weight },
                { source: 'grep', items: grepHits, weight: 1.2 },
                { source: 'memory', items: memHits, weight: 1.1 },
            ],
            {
                rrfK: 50,
                limit: hasRerankCfg ? 36 : 22,
                pureTop: hasRerankCfg ? 18 : 12,
                maxPerArc: hasRerankCfg ? 3 : 2,
                arcOfId: (id) => obiById.get(id)?.arc_id,
                maxPerSeries: distinctSeriesCount >= 4 ? (hasRerankCfg ? 8 : 5) : 0,
                seriesOfId: (id) => obiById.get(id)?.series,
                crossFire: true,
            }
        );

        // Zero-vector fast engines (Decision / Chunked Rerank) or optional Stage-2 Cross-Encoder Rerank
        let rerankStatus = hasRerankCfg ? 'skipped' : 'off';
        let rankedFused = [];
        const fastEngine = resolveFastEngine(apiCfg);
        if (fastEngine === 'decision' || fastEngine === 'chunked-rerank') {
            const fastGrep = [
                ...grepHits.map((g) => ({ node_id: g.node_id, score: g.score || 1, snippet: grepHitMap.get(g.node_id)?.snippet || '' })),
                ...memHits.map((m) => ({ node_id: m.node_id, score: 1.5, snippet: '' })),
            ];
            const hasChunked = Boolean(
                String(apiCfg.rerankModel || '').trim() &&
                (String(apiCfg.rerankBase || '').trim() || String(apiCfg.embedBase || '').trim()) &&
                (String(apiCfg.rerankKey || '').trim() || String(apiCfg.embedKey || '').trim())
            );
            let tryChunked = fastEngine === 'chunked-rerank';
            if (fastEngine === 'decision') {
                try {
                    const decRes = await runDecisionPoolSearch(primaryQuery, visibleArcs, {
                        decisionKeys: apiCfg.decisionKeys || apiCfg.decisionKey,
                        decisionBase: apiCfg.decisionBase,
                        decisionModel: apiCfg.decisionModel,
                        aliases: corpusConfig.aliases || [],
                        grepHits: fastGrep,
                        bm25Hits,
                        graphEdges: Array.isArray(pack.graph) ? pack.graph : [],
                        limit: 22,
                        signal,
                    });
                    if (decRes.candidates.length) {
                        rankedFused = decRes.candidates.map((c) => ({
                            node_id: c.node_id,
                            rrfScore: c._score || 0,
                            rerankScore: c._score ?? null,
                            sources: c._rrf?.sources || ['decision'],
                        }));
                        vectorStatus = decRes.vectorStatus;
                        rerankStatus = `ok:${decRes.rerankStatus}`;
                    }
                } catch (e) {
                    if (signal?.aborted) throw e;
                    rerankStatus = `fallback:${String(e?.message || 'decision_429').slice(0, 60)}`;
                    if (hasChunked) tryChunked = true;
                }
            }
            if (!rankedFused.length && tryChunked && hasChunked) {
                try {
                    const rrRes = await runChunkedRerankSearch(primaryQuery, visibleArcs, {
                        rerankBase: apiCfg.rerankBase,
                        rerankKey: apiCfg.rerankKey,
                        rerankModel: apiCfg.rerankModel,
                        embedBase: apiCfg.embedBase,
                        embedKey: apiCfg.embedKey,
                        aliases: corpusConfig.aliases || [],
                        grepHits: fastGrep,
                        limit: 22,
                        signal,
                    });
                    if (rrRes.candidates.length) {
                        rankedFused = rrRes.candidates.map((c) => ({
                            node_id: c.node_id,
                            rrfScore: c._score || 0,
                            rerankScore: c._score ?? null,
                            sources: c._rrf?.sources || ['rerank'],
                        }));
                        vectorStatus = rrRes.vectorStatus;
                        rerankStatus = `ok:${rrRes.rerankStatus}`;
                    }
                } catch (e) {
                    if (signal?.aborted) throw e;
                    rerankStatus = `fallback:${String(e?.message || 'chunked_err').slice(0, 60)}`;
                }
            }
        }
        if (!rankedFused.length && hasRerankCfg && fused.length > 4) {
            try {
                const rerankEntities = [
                    ...signals.canonicalEntities,
                    ...(signals.needsCoref ? signals.recentEntities.map((e) => e.canon) : []),
                ];
                const rerankQuery = [
                    signals.vectorProbes[0]?.text || primaryQuery,
                    rerankEntities.length ? `相关人物:${[...new Set(rerankEntities)].slice(0, 6).join('、')}` : '',
                ].filter(Boolean).join('\n').slice(0, 500);
                const rerankDocs = fused.map((f) => {
                    const rec = obiById.get(f.node_id);
                    const rawEntry = textsData[f.node_id];
                    const body = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '');
                    return [rec?.text || '', body.slice(0, 1800)].filter(Boolean).join('\n');
                });
                const rrRes = await requestSceneRerank(rerankQuery, rerankDocs, {
                    rerankBase: apiCfg.rerankBase || '',
                    rerankKey: apiCfg.rerankKey || '',
                    rerankModel,
                    embedBase: apiCfg.embedBase || '',
                    embedKey: apiCfg.embedKey || '',
                    chatBase: apiCfg.chatBase || '',
                    chatKey: apiCfg.chatKey || '',
                }, { signal });
                if (rrRes.length) {
                    const rrMap = new Map(rrRes.map((r) => [r.index, r.relevanceScore]));
                    rankedFused = fused
                        .map((f, idx) => ({
                            ...f,
                            rerankScore: rrMap.has(idx) ? rrMap.get(idx) : null,
                            sources: rrMap.has(idx) && !f.sources.includes('rerank') ? [...f.sources, 'rerank'] : f.sources,
                        }))
                        .sort((a, b) => {
                            const ra = a.rerankScore ?? -Infinity;
                            const rb = b.rerankScore ?? -Infinity;
                            return rb !== ra ? rb - ra : b.rrfScore - a.rrfScore;
                        })
                        .slice(0, 22);
                    rerankStatus = `ok:${rrRes.length}/${fused.length}`;
                } else {
                    rankedFused = fused.slice(0, 22);
                    rerankStatus = 'fallback:empty';
                }
            } catch (e) {
                if (signal?.aborted) throw e;
                rankedFused = fused.slice(0, 22);
                rerankStatus = `fallback:${String(e?.message || 'rerank_err').slice(0, 60)}`;
            }
        } else if (!rankedFused.length) {
            rankedFused = fused.slice(0, 22);
        }

        // Continuity Expansion: attach up to 2 immediate ±1 neighbor scenes of Top-2 core hits (mimics agent's get_arc_scenes)
        const candidates = rankedFused.map((f) => ({ ...obiById.get(f.node_id), _rrf: f, _grep: grepHitMap.get(f.node_id) || null })).filter((x) => x && x.node_id);
        const candIds = new Set(candidates.map((c) => c.node_id));
        let neighborsAdded = 0;
        for (const anchor of candidates.slice(0, 2)) {
            if (neighborsAdded >= 2 || candidates.length >= 24) break;
            const arcList = visibleArcScenes.get(anchor.arc_id);
            if (!arcList || arcList.length < 2) continue;
            const idx = anchor.idxInArc;
            for (const nIdx of [idx + 1, idx - 1]) {
                if (nIdx < 0 || nIdx >= arcList.length) continue;
                const nid = arcList[nIdx];
                if (candIds.has(nid) || !obiById.has(nid)) continue;
                const nRec = obiById.get(nid);
                candIds.add(nid);
                candidates.push({
                    ...nRec,
                    _rrf: { node_id: nid, rrfScore: 0, sources: ['neighbor'], denseScore: null, bm25Score: null },
                    _grep: grepHitMap.get(nid) || null,
                });
                neighborsAdded += 1;
                if (neighborsAdded >= 2 || candidates.length >= 24) break;
            }
        }

        const prefilterPreview = `候选书腰 ${candidates.length} 条（向量 ${vectorStatus} / BM25F ${bm25Hits.length} / 正文grep ${grepHits.length} / Rerank ${rerankStatus} / 手账 ${memHits.length}${neighborsAdded ? ` / 邻幕 +${neighborsAdded}` : ''}）:\n` +
            candidates.slice(0, 8).map((c) => `- [${c.node_id}] ${c.arc_title} · ${c.title}`).join('\n');
        trace.push({
            turn: 0,
            tool: 'low_cost_prefilter',
            args: { vectorStatus, vectorMeta, rerankStatus, vectorHits: vectorHits.length, bm25Hits: bm25Hits.length, grepHits: grepHits.length, memHits: memHits.length, neighborsAdded, grepQueries: ranGrepQueries },
            result_preview: prefilterPreview,
        });
        steps.push({
            turn: 0,
            kind: 'tools',
            llm_ms: 0,
            tool_ms: Date.now() - t0,
            reasoning: '',
            calls: [{
                name: 'low_cost_prefilter',
                args: { vectorStatus, vectorMeta, rerankStatus, vectorHits: vectorHits.length, bm25Hits: bm25Hits.length, grepHits: grepHits.length, memHits: memHits.length, neighborsAdded },
                summary: `交火预筛：向量(${vectorStatus}) + BM25F(${bm25Hits.length}) + 正文(${grepHits.length})${rerankStatus !== 'off' ? ` + Rerank(${rerankStatus})` : ''} → ${candidates.length}条书腰`,
                result_preview: prefilterPreview,
                meta: {},
            }],
        });

        if (!candidates.length) {
            return {
                ok: true,
                corpus_id: corpusId,
                corpus_name: corpusConfig.name,
                retrieval_mode: 'low-cost',
                max_order: maxOrder,
                skip: true,
                reason: '无匹配候选目录',
                took_ms: Date.now() - t0,
                turns: 0,
                trace,
                steps,
                traversal: { series_listed: false, listed_arcs: [], expanded_arcs: [], read_scenes: [], selected_nodes: [], greps: [] },
                prompts: { system: '', user: '' },
                raw_answer: '',
                usage: { prompt: 0, completion: 0 },
                timeline_note: '',
                guide: '',
                scenes: [],
                outlines: [],
                relations: [],
                librarian_memory: { matched: matchedNotes.map((n) => ({ id: n.id, topic: n.topic, hits: n.hits })), saved: null },
            };
        }

        // Single-round lightweight LLM final decision (NO tools -> guaranteed 1 turn)
        if (typeof onProgress === 'function') {
            onProgress({ turn: 1, kind: 'content', toolNames: [] });
        }
        const sourceLabelMap = { vector: '向量', bm25: '词法', ppr: '多跳', grep: '正文', memory: '手账', neighbor: '邻幕脉络', rerank: '精排', decision: '决策' };
        const candBlock = candidates
            .map((c, idx) => {
                const tags = (c._rrf?.sources || []).map((s) => (s === 'rerank' && typeof c._rrf?.rerankScore === 'number' ? `精排${c._rrf.rerankScore.toFixed(2)}` : (sourceLabelMap[s] || s)));
                if (c._grep?.cameo) tags.push('客串');
                const tagStr = tags.length ? `[${tags.join('+')}]` : '';
                const head = `${idx + 1}. [${c.node_id}]${c.order ? `(序${c.order})` : ''}${tagStr} ${c.text}`;
                const snip = c._grep?.snippet ? `\n   ↳ 正文线索: ${c._grep.snippet.slice(0, 120)}` : '';
                return head + snip;
            })
            .join('\n');
        const recentBlock = recentChat
            .slice(-5)
            .map((m) => {
                const txt = cleanRecentMessageText(m?.text || m?.mes || m?.content || '').slice(0, 240);
                return txt ? `${m.role === 'user' ? '用户' : (m.name || '角色')}: ${txt}` : '';
            })
            .filter(Boolean)
            .join('\n');
        const glossaryList = Array.isArray(corpusConfig.glossary) ? corpusConfig.glossary : [];
        const queryLow = queryContext.toLowerCase();
        const filteredGlossary = glossaryList.length <= 8
            ? glossaryList
            : glossaryList.filter((entry) => {
                const head = String(entry || '').replace(/^[\s\-•*·]+/, '').split(/[:：]/)[0].trim().toLowerCase();
                return head && (queryLow.includes(head) || signals.canonicalEntities.some((e) => head.includes(e.toLowerCase())));
            }).slice(0, 8);
        const glossaryBlock = filteredGlossary.length ? `\n【相关设定术语】\n${filteredGlossary.join('\n')}\n` : '';
        const premiseBlock = corpusConfig.world_premise ? `\n【世界观前提】\n${String(corpusConfig.world_premise).slice(0, 260)}\n` : '';
        const librarianHints = formatLibrarianHintsInBrowser(matchedNotes);
        const normRecall = normalizeSessionRecall(sessionRecall);
        const repLimit = Math.min(maxScenes, 3);
        const customPromptText = String(apiCfg.customRetrievalPrompt || payload.customRetrievalPrompt || '').trim();
        const customBlock = customPromptText
            ? `\n【用户自定义检索指令（在不破坏严格 JSON 输出与候选 node_id 约束的前提下优先遵循）】\n${customPromptText}\n`
            : '';
        const sysPrompt =
            `你是《${corpusConfig.name}》的低成本典籍终审员。下面已由「多探针向量交火 + 领域词法 BM25F + 正文精确扫描 + 邻幕脉络」为你初筛出最多 24 条跨卷候选书腰（部分附带正文命中线索）。${premiseBlock}${glossaryBlock}` +
            `请先通览全部候选书腰与正文线索把握完整脉络，结合最近对话消解指代，只做一次判断并严格输出 JSON（不要 Markdown 多余废话）：\n` +
            `{"skip":boolean,"reason":"简短理由","scene_node_ids":["最核心的代表性原文node_id"],"outline_node_ids":["其余关键阶段仅作脉络大纲的node_id"],"guide":"完整脉络导读（跨章节大题可写3~5句覆盖全阶段，skip时为空）"}\n` +
            `规则：\n` +
            `1) 若当前消息只是纯日常闲聊或原作未载的同人/原创设定，务必设 skip=true、scene_node_ids=[]、outline_node_ids=[]。\n` +
            `2) 优先采信多路交叉命中（如[向量+词法+正文]）或附带精确「正文线索」的幕；scene_node_ids 精选最具代表性的 1~${repLimit} 幕（将注入完整原文）；若是跨章节/全景问题，把其他重要阶段放入 outline_node_ids（最多 8 条，只注入精炼脉络大纲不塞原文）。\n` +
            `3) 所有 node_id 必须来自下方候选列表，严禁编造。\n` +
            (pov ? `4) 当前检索视角角色：${pov}。\n` : '') +
            customBlock;
        const userPrompt =
            (normRecall.length ? `【本局记忆召回】（本局已发生的事，不是原作内容；只用于理解指代）\n${normRecall.join('\n')}\n\n` : '') +
            (librarianHints ? `${librarianHints}\n\n` : '') +
            (recentBlock ? `【近期对话】（仅用于理解上下文指代，不要把前几轮旧话题当成检索目标）\n${recentBlock}\n\n` : '') +
            `【本轮用户输入】\n${query || onDemand}\n\n` +
            `【候选目录书腰（仅可从中挑选 node_id）】\n${candBlock}`;

        const res = await callChat({
            base: apiCfg.chatBase,
            key: apiCfg.chatKey,
            model: apiCfg.chatModel || 'deepseek-chat',
            messages: [
                { role: 'system', content: sysPrompt },
                { role: 'user', content: userPrompt },
            ],
            tools: null,
            maxTokens: apiCfg.maxTokens,
            temperature: apiCfg.temperature,
            reasoningEffort: apiCfg.reasoningEffort,
            stream: apiCfg.llmStream !== false,
            onDelta: typeof onProgress === 'function' ? (d) => onProgress({ turn: 1, ...d }) : null,
            signal,
        });

        const rawAnswer = String(res?.choices?.[0]?.message?.content || res?.message?.content || '').trim();
        const promptTokens = Number(res?.usage?.prompt_tokens) || 0;
        const completionTokens = Number(res?.usage?.completion_tokens) || 0;
        const parsed = extractJsonObject(rawAnswer) || {};
        const allowedIds = new Set(candidates.map((c) => c.node_id));
        const pickedIds = Array.isArray(parsed.scene_node_ids)
            ? [...new Set(parsed.scene_node_ids.map((x) => String(x || '').trim()).filter((id) => allowedIds.has(id)))].slice(0, maxScenes)
            : [];
        const pickedSet = new Set(pickedIds);
        const outlineIds = Array.isArray(parsed.outline_node_ids)
            ? [...new Set(parsed.outline_node_ids.map((x) => String(x || '').trim()).filter((id) => allowedIds.has(id) && !pickedSet.has(id)))].slice(0, 8)
            : [];
        const shouldSkip = Boolean(parsed.skip) || (pickedIds.length === 0 && outlineIds.length === 0);
        const finalScenes = [];
        const finalOutlines = [];
        if (!shouldSkip) {
            for (const nid of pickedIds) {
                const sc = getSceneText(nid, { maxOrder });
                if (sc && !sc.blocked) finalScenes.push(sc);
            }
            // Preserve chronological story order for injected scenes (prevents inverted causality in downstream RP)
            finalScenes.sort((a, b) => {
                const oa = obiById.get(a.node_id)?.order ?? Infinity;
                const ob = obiById.get(b.node_id)?.order ?? Infinity;
                if (oa !== ob) return oa - ob;
                return (obiById.get(a.node_id)?.idxInArc ?? 0) - (obiById.get(b.node_id)?.idxInArc ?? 0);
            });
            const byArc = new Map();
            for (const nid of outlineIds) {
                const rec = obiById.get(nid);
                if (!rec) continue;
                const key = String(rec.arc_id || nid);
                if (!byArc.has(key)) {
                    const arcObj = arcMap.get(rec.arc_id) || {};
                    byArc.set(key, {
                        arc_id: rec.arc_id || key,
                        title: rec.arc_title || arcObj.title || rec.title,
                        category: rec.series || arcObj.series || arcObj.category || '',
                        description: String(arcObj.description || arcObj.summary || '').slice(0, 140),
                        lines: [],
                    });
                }
                byArc.get(key).lines.push(`- [${rec.node_id}] ${rec.title}${rec.summary ? '：' + rec.summary : ''}`);
            }
            for (const o of byArc.values()) {
                finalOutlines.push({
                    arc_id: o.arc_id,
                    title: o.title,
                    category: o.category,
                    scene_count: o.lines.length,
                    description: o.description,
                    outline_text: o.lines.join('\n'),
                });
            }
        }
        const guide = shouldSkip ? '' : String(parsed.guide || '').trim();
        const reason = shouldSkip ? String(parsed.reason || '本轮无需翻查原著').trim() : '';

        let savedMemory = null;
        if (finalScenes.length > 0) {
            try {
                const candidate = deriveLibrarianNoteInBrowser(
                    { query: onDemand || query, sceneAnchor: payload.sceneAnchor },
                    { guide, scenes: finalScenes },
                    corpusConfig
                );
                if (candidate) {
                    const readSet = new Set(finalScenes.map((s) => s.node_id));
                    const usedMatchedIds = matchedNotes
                        .filter((n) => (n.refs || []).some((r) => readSet.has(r.node_id)))
                        .map((n) => n.id);
                    const memRes = recordLibrarianNoteInBrowser(librarianNotes, candidate, { matchedIds: usedMatchedIds });
                    librarianNotes = memRes.notes;
                    pack.librarianMemory = librarianNotes;
                    savedMemory = memRes.saved;
                    persistLibrarianMemory(corpusId, librarianNotes).catch(() => {});
                }
            } catch (_) {}
        }

        return {
            ok: true,
            corpus_id: corpusId,
            corpus_name: corpusConfig.name,
            retrieval_mode: 'low-cost',
            max_order: maxOrder,
            skip: !finalScenes.length && !finalOutlines.length && !guide,
            reason: !finalScenes.length && !finalOutlines.length && !guide ? (reason || '无命中片段') : '',
            took_ms: Date.now() - t0,
            turns: 1,
            trace,
            steps,
            traversal: {
                series_listed: false,
                listed_arcs: [...new Set(candidates.map((c) => c.arc_id).filter(Boolean))],
                expanded_arcs: [...new Set([...finalScenes, ...finalOutlines].map((s) => s.arc_id).filter(Boolean))],
                read_scenes: finalScenes.map((s) => s.node_id),
                selected_nodes: [...new Set([...finalScenes.map((s) => s.node_id), ...finalOutlines.map((o) => o.node_id)])],
                greps: grepQueryTerms ? [grepQueryTerms] : [],
            },
            prompts: { system: sysPrompt, user: userPrompt },
            raw_answer: rawAnswer,
            usage: { prompt: promptTokens, completion: completionTokens },
            timeline_note: '',
            guide,
            scenes: finalScenes,
            outlines: finalOutlines,
            relations: [],
            librarian_memory: {
                matched: matchedNotes.map((n) => ({ id: n.id, topic: n.topic, hits: n.hits })),
                saved: savedMemory,
            },
        };
    }

    // Shared on-demand Cross-Fire search helper for Deep Agent tool (zero Turn-0 anchoring bias, strictly spoiler-gated)
    async function runAgentCrossFireTool(rawQuery, apiCfg, { visibleArcs, maxOrder, limit = 18, signal = null } = {}) {
        const t0 = performance.now();
        const q = String(rawQuery || '').trim();
        const cap = Math.min(Math.max(Math.floor(Number(limit) || 18), 3), 24);
        if (!q) return { took_ms: 0, candidates: [], vectorStatus: 'skipped', rerankStatus: 'off', bm25Hits: 0, grepHits: 0 };

        const obiPool = [];
        const obiById = new Map();
        for (const { arc, scenes } of visibleArcs) {
            for (const sc of scenes) {
                const nid = String(sc.node_id || '').trim();
                if (!nid) continue;
                const rec = {
                    node_id: nid,
                    arc_id: arc.arc_id,
                    arc_title: arc.title || '',
                    series: arc.series || arc.category || '',
                    title: sc.title || sc.group_title || '',
                    summary: sc.summary || '',
                    order: effectiveSceneOrder(sc, arc),
                    text: buildSceneObiText(arc, sc),
                };
                obiPool.push(rec);
                obiById.set(nid, rec);
            }
        }
        const bm25fIdx = getBm25fIndex();
        const signals = bm25fIdx.extractQuerySignals(q, '', { expandAliases });

        // Fast zero-vector engines: Gemini Decision (with instant failover to chunked-rerank on 429)
        const fastEngine = resolveFastEngine(apiCfg);
        const hasChunkedRerank = Boolean(
            String(apiCfg.rerankModel || '').trim() &&
            (String(apiCfg.rerankBase || '').trim() || String(apiCfg.embedBase || '').trim()) &&
            (String(apiCfg.rerankKey || '').trim() || String(apiCfg.embedKey || '').trim())
        );
        if (fastEngine === 'decision' || fastEngine === 'chunked-rerank') {
            const fastGrepHits = [];
            const fastGrepMap = new Map();
            const fastTerms = signals.grepQueries?.length ? signals.grepQueries.slice(0, 3) : [q];
            for (const gq of fastTerms) {
                const g = grepScenes({ query: gq, maxOrder, limit: 15, sortBy: 'relevance' });
                for (const h of g.hits || []) {
                    if (!obiById.has(h.node_id) || fastGrepMap.has(h.node_id)) continue;
                    fastGrepMap.set(h.node_id, h);
                    fastGrepHits.push({ node_id: h.node_id, score: h.score || 1, snippet: h.snippet || '', cameo: h.cameo || false });
                }
            }
            let tryChunked = fastEngine === 'chunked-rerank';
            if (fastEngine === 'decision') {
                try {
                    const fastBm25Hits = signals.bm25Groups.length
                        ? bm25fIdx.searchGroups(signals.bm25Groups, { allowedIds: obiById, limit: 50 })
                        : bm25fIdx.search(q, { allowedIds: obiById, limit: 50 });
                    const decRes = await runDecisionPoolSearch(q, visibleArcs, {
                        decisionKeys: apiCfg.decisionKeys || apiCfg.decisionKey,
                        decisionBase: apiCfg.decisionBase,
                        decisionModel: apiCfg.decisionModel,
                        aliases: corpusConfig.aliases || [],
                        grepHits: fastGrepHits,
                        bm25Hits: fastBm25Hits,
                        graphEdges: Array.isArray(pack.graph) ? pack.graph : [],
                        limit: cap,
                        signal,
                    });
                    if (decRes.candidates.length) {
                        return {
                            ...decRes,
                            candidates: decRes.candidates.map((c) => ({ ...obiById.get(c.node_id), ...c, _grep: fastGrepMap.get(c.node_id) || c._grep || null })),
                        };
                    }
                } catch (err) {
                    console.warn(`[browser-agent:${corpusId}] decision failed, falling back:`, err?.message || err);
                    if (hasChunkedRerank) tryChunked = true;
                }
            }
            if (tryChunked && hasChunkedRerank) {
                try {
                    const rrRes = await runChunkedRerankSearch(q, visibleArcs, {
                        rerankBase: apiCfg.rerankBase,
                        rerankKey: apiCfg.rerankKey,
                        rerankModel: apiCfg.rerankModel,
                        embedBase: apiCfg.embedBase,
                        embedKey: apiCfg.embedKey,
                        aliases: corpusConfig.aliases || [],
                        grepHits: fastGrepHits,
                        limit: cap,
                        signal,
                    });
                    if (rrRes.candidates.length) {
                        return {
                            ...rrRes,
                            candidates: rrRes.candidates.map((c) => ({ ...obiById.get(c.node_id), ...c, _grep: fastGrepMap.get(c.node_id) || c._grep || null })),
                        };
                    }
                } catch (err) {
                    console.warn(`[browser-agent:${corpusId}] chunked-rerank failed, falling back:`, err?.message || err);
                }
            }
        }

        // Route 1: Optional multi-probe vector cross-fire (only when user built vectors & configured embed)
        let vectorHits = [];
        let vectorStatus = 'skipped';
        let vectorWeight = 0;
        let vectorConf = 0;
        const vecIdx = pack.tocVectors || (typeof indexedDB !== 'undefined' ? await idbGetTocVectors(corpusId).catch(() => null) : null);
        if (vecIdx && Array.isArray(vecIdx.items) && vecIdx.items.length) {
            pack.tocVectors = vecIdx;
            const embedModel = String(apiCfg.embedModel || vecIdx.model || '').trim();
            const hasEmbedEndpoint = Boolean(String(apiCfg.embedBase || apiCfg.chatBase || '').trim());
            const hasAnyKey = Boolean(String(apiCfg.embedKey || apiCfg.chatKey || '').trim());
            if (embedModel && hasEmbedEndpoint && hasAnyKey && vecIdx.model === embedModel) {
                try {
                    const probes = signals.vectorProbes.length ? signals.vectorProbes : [{ name: 'focus', text: q.slice(0, 320), weight: 1.0 }];
                    const qVecs = await requestTocEmbeddings(probes.map((p) => p.text), {
                        embedBase: apiCfg.embedBase || '',
                        chatBase: apiCfg.chatBase || '',
                        embedKey: apiCfg.embedKey || '',
                        chatKey: apiCfg.chatKey || '',
                        embedModel,
                    }, { signal });
                    const validPairs = Array.isArray(qVecs)
                        ? probes.map((p, i) => ({ probe: p, vec: qVecs[i] })).filter((x) => x.vec && (!vecIdx.dims || x.vec.length === vecIdx.dims))
                        : [];
                    if (validPairs.length) {
                        const cf = scoreVectorCrossFire(validPairs.map((x) => x.probe), validPairs.map((x) => x.vec), vecIdx.items, obiById, { limit: 60 });
                        vectorHits = cf.hits;
                        vectorWeight = cf.vectorWeight;
                        vectorConf = cf.confidence;
                        vectorStatus = `ok:${vectorHits.length}(p=${validPairs.length},c=${cf.confidence})`;
                    }
                } catch (e) {
                    if (signal?.aborted) throw e;
                    vectorStatus = `fallback:${String(e?.message || 'embed_err').slice(0, 40)}`;
                }
            }
        }

        // Route 2: Domain-Trie BM25F
        const bm25Hits = signals.bm25Groups.length
            ? bm25fIdx.searchGroups(signals.bm25Groups, { allowedIds: obiById, limit: 50 })
            : bm25fIdx.search(q, { allowedIds: obiById, limit: 50 });

        // Route 3: High-SNR Full-Text Grep
        const grepHitMap = new Map();
        for (const gq of signals.grepQueries) {
            if (!gq?.query) continue;
            const grepRes = grepScenes(gq.query, { limit: 12, sort_by: gq.sort_by || 'relevance', maxOrder });
            const totalHits = Number(grepRes.total) || 0;
            if (gq.kind === 'cooccur' && !grepRes.all_matched) continue;
            if ((gq.kind === 'rare_clue' || gq.kind === 'clue') && totalHits > 35) continue;
            if (gq.kind === 'entity' && totalHits > 25) continue;
            for (const h of grepRes.hits || []) {
                if (!obiById.has(h.node_id)) continue;
                const boost = (gq.kind === 'cooccur' && grepRes.all_matched && h.groups_hit >= 2) ? 2.1 : (totalHits <= 20 ? 1.55 : 1.0);
                const prev = grepHitMap.get(h.node_id);
                if (!prev || boost > prev.boost) {
                    grepHitMap.set(h.node_id, { node_id: h.node_id, boost, snippet: String(h.snippet || '').trim(), cameo: Boolean(h.cameo) });
                }
            }
            if (gq.kind === 'cooccur' && grepRes.all_matched && (grepRes.hits || []).length >= 3) break;
        }
        const grepHits = [...grepHitMap.values()].sort((a, b) => b.boost - a.boost);

        const rerankModel = String(apiCfg.rerankModel || '').trim();
        const hasRerankCfg = Boolean(
            rerankModel
            && String(apiCfg.rerankBase || apiCfg.embedBase || apiCfg.chatBase || '').trim()
            && String(apiCfg.rerankKey || apiCfg.embedKey || apiCfg.chatKey || '').trim()
        );
        const hasLexicalAnchor = signals.primaryEntities.length > 0 || signals.quotedPhrases.length > 0;
        const bm25Weight = hasLexicalAnchor ? 1.2 : (vectorHits.length && vectorConf >= 0.45 ? 0.65 : 1.0);
        const effVectorWeight = vectorHits.length ? (hasLexicalAnchor ? vectorWeight : Number(Math.min(1.45, vectorWeight * 1.25).toFixed(3))) : 0;

        const fused = rrfFuseLists(
            [
                { source: 'vector', items: vectorHits, weight: effVectorWeight },
                { source: 'bm25', items: bm25Hits, weight: bm25Weight },
                { source: 'grep', items: grepHits, weight: 1.2 },
            ],
            {
                rrfK: 50,
                limit: hasRerankCfg ? Math.max(24, cap * 2) : cap,
                pureTop: Math.min(12, cap),
                maxPerArc: 2,
                arcOfId: (id) => obiById.get(id)?.arc_id,
                crossFire: true,
            }
        );

        let rerankStatus = hasRerankCfg ? 'skipped' : 'off';
        let ranked = fused;
        if (hasRerankCfg && fused.length > 3) {
            try {
                const docs = fused.map((f) => {
                    const rec = obiById.get(f.node_id);
                    const rawEntry = textsData[f.node_id];
                    const body = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '');
                    return [rec?.text || '', body.slice(0, 1800)].filter(Boolean).join('\n');
                });
                const rrRes = await requestSceneRerank(q.slice(0, 500), docs, {
                    rerankBase: apiCfg.rerankBase || '',
                    rerankKey: apiCfg.rerankKey || '',
                    rerankModel,
                    embedBase: apiCfg.embedBase || '',
                    embedKey: apiCfg.embedKey || '',
                    chatBase: apiCfg.chatBase || '',
                    chatKey: apiCfg.chatKey || '',
                }, { signal });
                if (rrRes.length) {
                    const rrMap = new Map(rrRes.map((r) => [r.index, r.relevanceScore]));
                    ranked = fused
                        .map((f, idx) => ({
                            ...f,
                            rerankScore: rrMap.has(idx) ? rrMap.get(idx) : null,
                            sources: rrMap.has(idx) && !f.sources.includes('rerank') ? [...f.sources, 'rerank'] : f.sources,
                        }))
                        .sort((a, b) => ((b.rerankScore ?? -Infinity) !== (a.rerankScore ?? -Infinity) ? (b.rerankScore ?? -Infinity) - (a.rerankScore ?? -Infinity) : b.rrfScore - a.rrfScore))
                        .slice(0, cap);
                    rerankStatus = `ok:${rrRes.length}/${fused.length}`;
                } else {
                    ranked = fused.slice(0, cap);
                    rerankStatus = 'fallback:empty';
                }
            } catch (e) {
                if (signal?.aborted) throw e;
                ranked = fused.slice(0, cap);
                rerankStatus = `fallback:${String(e?.message || 'rerank_err').slice(0, 40)}`;
            }
        } else {
            ranked = fused.slice(0, cap);
        }

        const candidates = ranked
            .map((f) => ({ ...obiById.get(f.node_id), _rrf: f, _grep: grepHitMap.get(f.node_id) || null }))
            .filter((x) => x && x.node_id);
        return {
            took_ms: Number((performance.now() - t0).toFixed(1)),
            candidates,
            vectorStatus,
            rerankStatus,
            bm25Hits: bm25Hits.length,
            grepHits: grepHits.length,
        };
    }

    async function search(payload, apiCfg, { onProgress = null, signal = null } = {}) {
        const t0 = Date.now();
        const maxOrder = resolveMaxOrder(payload.maxOrder);
        const maxTurns = Math.min(Math.max(Number(payload.maxTurns) || 8, 2), 12);
        const rawMaxScenes = Number(payload.maxScenes);
        const maxScenes = rawMaxScenes > 0 ? Math.min(rawMaxScenes, 12) : 10;
        const pov = String(payload.sceneAnchor?.pov || payload.pov || '').trim();

        if (!apiCfg?.chatBase || !apiCfg?.chatKey) {
            throw new Error('内置免服务端模式需要先在下方「旁路推理 Agent 模型配置」填写 API Base URL 与 API Key');
        }

        const visibleArcs = (indexData.arcs || [])
            .filter((a) => isOrderAllowed(a.order, maxOrder))
            .map((a) => ({
                arc: a,
                scenes: (a.scenes || []).filter((s) => isOrderAllowed(effectiveSceneOrder(s, a), maxOrder)),
            }))
            .filter((x) => x.scenes.length > 0);

        const retrievalMode = String(payload.retrievalMode || apiCfg?.retrievalMode || 'agent').trim().toLowerCase();
        if (retrievalMode === 'low-cost') {
            return searchLowCost(payload, apiCfg, { onProgress, signal, t0, maxOrder, maxScenes, pov, visibleArcs });
        }
        const visibleSeriesList = buildSeriesListFromVisible(visibleArcs, maxOrder);

        const hasSeriesTool = visibleSeriesList.length >= 2;
        const tools = [];
        if (hasSeriesTool) {
            tools.push({
                type: 'function',
                function: {
                    name: 'list_series',
                    description: `列出《${corpusConfig.name}》Level-0 分卷总览`,
                    parameters: { type: 'object', properties: { keyword: { type: 'string' } }, required: [] },
                },
            });
        }
        tools.push(
            {
                type: 'function',
                function: {
                    name: 'list_story_arcs',
                    description: `列出《${corpusConfig.name}》篇章目录（支持 series, category, character, keyword, tone 过滤）`,
                    parameters: {
                        type: 'object',
                        properties: {
                            series: { type: 'string' },
                            category: { type: 'string' },
                            character: { type: 'string' },
                            keyword: { type: 'string' },
                            tone: { type: 'string' },
                        },
                        required: [],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'get_arc_scenes',
                    description: '展开 1~5 个篇章下的分幕摘要目录',
                    parameters: {
                        type: 'object',
                        properties: { arc_ids: { type: 'array', items: { type: 'string' } } },
                        required: ['arc_ids'],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'read_scene',
                    description: '批量读取 1~10 个场景节点的完整无损原文（可选 focus_query 仅提取命中行上下文窗口）',
                    parameters: {
                        type: 'object',
                        properties: {
                            scene_node_ids: { type: 'array', items: { type: 'string' } },
                            focus_query: { type: 'string', description: '可选：只提取包含该关键词（自动展开别名）的上下文窗口，节省 token' },
                        },
                        required: ['scene_node_ids'],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'grep_scenes',
                    description: '全库正文毫秒级精确扫描（自动展开人物别名与客串发现）',
                    parameters: {
                        type: 'object',
                        properties: {
                            query: { type: 'string' },
                            category: { type: 'string' },
                            tone: { type: 'string' },
                            sort_by: { type: 'string', enum: ['relevance', 'diversity', 'rarity'], description: 'relevance(默认) | diversity(按order分段均衡采样防高频刷屏) | rarity(低频稀有线索优先)' },
                            offset: { type: 'integer', description: '分页偏移量，默认 0' },
                        },
                        required: ['query'],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'crossfire_search',
                    description: '【首选全库高速定位雷达】一步完成跨卷全库目录语义定位与正文精排（支持 Gemini Decision 三池决策 / 小分块高并发 Rerank / 混合交火），直接返回最相关的 Top 18~24 幕 node_id 与摘要。凡涉及人物性格/过往、跨章剧情、事件来龙去脉，Turn 1 应优先调用本工具（传入提炼后的干净查询意图），可并行 1 次 grep_scenes 补扫精确专有名词或冷门台词，避免多轮翻目录。',
                    parameters: {
                        type: 'object',
                        properties: {
                            query: { type: 'string', description: '提炼后的干净查询意图（消解代词、带上角色名或核心事件）' },
                            limit: { type: 'integer', description: '返回候选条数（3~24，默认 18）' },
                        },
                        required: ['query'],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'get_character_timeline',
                    description: '【人物全量时间线 · 100% 覆盖无遗漏】按时间线一次性列出指定角色（自动展开全部别名）在整本书中出场过的全部篇章与每一幕摘要。凡涉及“总结某人一整本书做过什么 / 从头到尾的完整过往 / 人物弧光”，Turn 1 应直接调用本工具拿全量编年史，再挑最关键的 4~10 幕批量 read_scene 精读原文。',
                    parameters: {
                        type: 'object',
                        properties: {
                            character: { type: 'string', description: '角色名或别名（如 可露凯、AR15、黑眼、星渊）' },
                            category: { type: 'string', description: '可选：限定分类/分部（留空则全书 100% 覆盖）' },
                        },
                        required: ['character'],
                    },
                },
            }
        );

        const glossaryList = corpusConfig.glossary || [];
        const queryCtx = [
            payload.query,
            payload.onDemand,
            ...(Array.isArray(payload.recentChat) ? payload.recentChat.map((m) => m?.text) : []),
            ...(Array.isArray(payload.messages) ? payload.messages.map((m) => m?.content) : []),
        ].filter(Boolean).join('\n').toLowerCase();
        const filteredGlossary = glossaryList.length <= 15
            ? glossaryList
            : glossaryList.filter((entry) => {
                const term = String(entry || '').split(/[:：]/)[0].trim().toLowerCase();
                return term && queryCtx.includes(term);
            }).slice(0, 15);
        const glossaryBlock = filteredGlossary.length
            ? `\n【核心世界观与设定术语】\n` + filteredGlossary.join('\n')
            : '';

        const customPromptText = String(apiCfg.customRetrievalPrompt || payload.customRetrievalPrompt || '').trim();
        const customBlock = customPromptText
            ? `\n\n【用户自定义检索指令（在不破坏上述工具核实与严格 JSON 输出协议的前提下优先遵循）】\n${customPromptText}`
            : '';

        const sysPrompt = `你是《${corpusConfig.name}》树形记忆检索 Agent（${stats.arcs} 卷 / ${stats.scenes} 幕 / ${formatCharCount(stats.total_chars)}）。${maxOrder ? `防剧透锁定：order <= ${maxOrder}，严禁泄露后续内容。` : ''}
${corpusConfig.world_premise || ''}${glossaryBlock}
【规则】
1. 跳过判定：纯无关闲聊或未收录原创设定直接输出 {"skip":true,"reason":"..."}；涉及过往经历、设定或台词细节时主动检索。
2. 寻路：若【图书馆管理员笔记】与当前问题相关，首轮直接 read_scene 核实所列节点；否则：总结某人物全书/跨代完整过往或性格弧光时，Turn 1 优先调用 get_character_timeline 拿 100% 覆盖全量编年史；查询具体事件、因果或细节时，Turn 1 优先调用 crossfire_search（单主题只调 1 次；仅当存在独立第二子主题或首轮明显未命中时最多补 1 次，上限 2 次；传入提炼后的干净查询意图，一步直达全库 Top 18~24 候选幕；若有精确冷门词/台词可并行 1 次 grep_scenes），Turn 2 直接批量 read_scene（1~10 个纯编号）精读核实，其余细节补漏优先用本地零成本的 grep_scenes / get_arc_scenes / get_character_timeline。selected_nodes 须经 read_scene 核实，严禁编造。
3. 选幕：紧扣当前对话直接焦点，严禁发散联想外围大设定或无关背景词（够答即停、勿画蛇添足）；定点查证 1~3 幕；宏观/群像/势力过往 4~10 幕并跨阶段覆盖，宏观脉络可填 selected_arcs。
4. 原作未载：对话往事可能来自同人、角色卡或本局经历。grep_scenes 未命中先翻相关人物目录（list_story_arcs + get_arc_scenes）一轮；仍找不到即停搜，最多再 read_scene 一次补原作背景后输出（无背景则 skip）。guide 只写“此事原作未载”及原作能对上的部分，不否定或纠正用户。
5. 停止调工具后仅输出单个严格 JSON：
{"skip":false,"selected_nodes":["经read_scene核实的node_id"],"selected_arcs":["可选宏观arc_id"],"timeline_note":"时间线阶段","guide":"结构化导读并标注[node_id]","memory_note":{"topic":"可选：8~24字主题","triggers":["3~6个角色+场景线索词"],"summary":"1句话路标"}}${customBlock}`;

        if (typeof indexedDB !== 'undefined') {
            librarianNotes = await idbGetLibrarianMemory(corpusId);
        }
        const memoryQueryCtx = [
            payload.query,
            payload.onDemand,
            ...(Array.isArray(payload.recentChat) ? payload.recentChat.slice(-2).map((m) => m?.text) : []),
        ].filter(Boolean).join('\n');
        const matchedNotes = matchLibrarianNotesInBrowser(librarianNotes, memoryQueryCtx, {
            expandAliases,
            maxOrder,
            limit: 5,
        });
        const librarianHints = formatLibrarianHintsInBrowser(matchedNotes);

        const userParts = [];
        const anchorBits = [];
        if (payload.sceneAnchor?.charName) anchorBits.push(`当前角色：${payload.sceneAnchor.charName} | 用户：${payload.sceneAnchor.userName || '旅人'}`);
        if (pov) anchorBits.push(`检索视角(POV)：${pov}`);
        if (anchorBits.length) userParts.push(anchorBits.join(' | '));
        const sessionRecall = normalizeSessionRecall(payload.sessionRecall);
        if (sessionRecall.length) userParts.push(`【本局记忆召回】（本局已发生的事，不是原作内容；只用于理解对话里的指代，不要据此去原作里找本局独有的事件）\n${sessionRecall.join('\n')}`);
        if (librarianHints) userParts.push(librarianHints);
        if (Array.isArray(payload.recentChat) && payload.recentChat.length) {
            const cleanLines = payload.recentChat
                .map((m) => {
                    const txt = cleanRecentMessageText(m?.text || m?.mes || m?.content || '');
                    return txt ? `[${m.name || m.role}]: ${txt}` : '';
                })
                .filter(Boolean);
            if (cleanLines.length) {
                userParts.push(`【最近对话】（仅用于理解上下文指代，不要把前几轮旧话题当成检索目标）\n` + cleanLines.join('\n'));
            }
        }
        if (payload.onDemand) userParts.push(`【显式检索】\n${payload.onDemand}`);
        if (payload.query) userParts.push(`【当前输入】\n${payload.query}`);

        const userPromptText = userParts.join('\n\n');
        const messages = [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: userPromptText },
        ];

        const readScenesMap = new Map();
        const trace = [];
        const steps = [];
        const listedArcsSet = new Set();
        const expandedArcsSet = new Set();
        const readNodesSet = new Set();
        let promptTokens = 0;
        let completionTokens = 0;

        const execTool = async (fnName, args) => {
            if (fnName === 'list_series') {
                const kw = String(args?.keyword || '').toLowerCase();
                const rows = visibleSeriesList
                    .filter((s) => !kw || s.series.toLowerCase().includes(kw) || s.summary.toLowerCase().includes(kw))
                    .map((s) => `[${s.series}] ${s.arcs}卷 ${s.scenes}幕 (${formatCharCount(s.total_chars)})${s.summary ? ' | ' + s.summary : ''}`);
                return {
                    text: rows.join('\n') || '无匹配分部',
                    summary: `列出 ${rows.length} 个分部`,
                    meta: {},
                };
            }
            if (fnName === 'list_story_arcs') {
                const ser = String(args?.series || '').toLowerCase();
                const cat = String(args?.category || '').toLowerCase();
                const ch = String(args?.character || '').toLowerCase();
                const kw = String(args?.keyword || '').toLowerCase();
                const tone = String(args?.tone || '').trim().toLowerCase();
                const chTerms = ch ? expandAliases(ch).map((x) => x.toLowerCase()) : [];
                const kwTerms = kw ? expandAliases(kw).map((x) => x.toLowerCase()) : [];
                const arcMatchesTerms = (arc, scenes, terms) => {
                    if (maxOrder === null || scenes.length === (arc.scenes || []).length) {
                        const fullHay = arcFullHayMap.get(arc.arc_id) || '';
                        return terms.some((t) => fullHay.includes(t));
                    }
                    const baseHay = arcBaseHayMap.get(arc.arc_id) || '';
                    return terms.some(
                        (t) => baseHay.includes(t) || scenes.some((s) => (sceneSearchHayMap.get(s.node_id) || '').includes(t))
                    );
                };
                const matched = visibleArcs.filter(({ arc, scenes }) => {
                    if (ser && !String(arc.series || arc.category || '').toLowerCase().includes(ser)) return false;
                    if (cat && !String(arc.category || '').toLowerCase().includes(cat)) return false;
                    if (tone) {
                        const arcToneHit = (arc.tone_tags || []).some((t) => String(t).toLowerCase().includes(tone));
                        const scToneHit = scenes.some((s) => (s.tone_tags || []).some((t) => String(t).toLowerCase().includes(tone)));
                        if (!arcToneHit && !scToneHit) return false;
                    }
                    if (chTerms.length && !arcMatchesTerms(arc, scenes, chTerms)) return false;
                    if (kwTerms.length && !arcMatchesTerms(arc, scenes, kwTerms)) return false;
                    return true;
                });
                const shown = matched.slice(0, 60);
                const arcIds = shown.map((x) => x.arc.arc_id);
                arcIds.forEach((id) => listedArcsSet.add(id));
                return {
                    text:
                        shown
                            .map(({ arc, scenes }) => {
                                const castStr = (arc.characters || []).length ? ` | 人物:${arc.characters.slice(0, 8).join('、')}` : '';
                                return `- [${arc.arc_id}] (${arc.series || arc.category}${arc.order != null ? '·序' + arc.order : ''}) 《${arc.title}》 (${scenes.length}幕${castStr}): ${arc.description || ''}`;
                            })
                            .join('\n') || '无匹配篇章',
                    summary: `匹配 ${matched.length} 卷篇章`,
                    meta: { arc_ids: arcIds },
                };
            }
            if (fnName === 'get_arc_scenes') {
                const ids = (Array.isArray(args?.arc_ids) ? args.arc_ids : []).map(String).slice(0, 5);
                const hitArcs = [];
                const hitNodes = [];
                const text = ids
                    .map((aid) => {
                        const found = visibleArcs.find((x) => x.arc.arc_id === aid);
                        if (!found) return `[${aid}] 未找到`;
                        hitArcs.push(aid);
                        expandedArcsSet.add(aid);
                        for (const s of found.scenes) hitNodes.push(s.node_id);
                        const castStr = (found.arc.characters || []).length ? ` | 人物: ${found.arc.characters.join('、')}` : '';
                        const descStr = found.arc.description ? `\n  简介: ${found.arc.description}` : '';
                        return `[${aid}] 《${found.arc.title}》(${found.scenes.length}幕${castStr}):${descStr}\n` + found.scenes.map((s) => `  * [${s.node_id}] 《${s.title}》(${s.chars}字): ${s.summary}`).join('\n');
                    })
                    .join('\n\n');
                return {
                    text,
                    summary: `展开 ${hitArcs.length} 卷共 ${hitNodes.length} 幕`,
                    meta: { arc_ids: hitArcs, node_ids: hitNodes },
                };
            }
            if (fnName === 'read_scene') {
                const ids = (Array.isArray(args?.scene_node_ids) ? args.scene_node_ids : [])
                    .map((rawId) => String(rawId || '').replace(/^node:/i, '').split('|')[0].trim())
                    .filter(Boolean)
                    .slice(0, 10);
                const focusQuery = String(args?.focus_query || '').trim();
                const focusTerms = focusQuery
                    ? [...new Set(focusQuery.split(/[\s,，、]+/).filter(Boolean).flatMap((t) => expandAliases(t)).map((t) => t.toLowerCase()))]
                    : [];
                const extractFocus = (fullText) => {
                    if (!focusTerms.length) return { text: fullText, focused: false };
                    const lines = fullText.split('\n');
                    const ranges = [];
                    for (let i = 0; i < lines.length; i++) {
                        const low = lines[i].toLowerCase();
                        if (focusTerms.some((t) => low.includes(t))) {
                            const s = Math.max(0, i - 3);
                            const e = Math.min(lines.length - 1, i + 3);
                            if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) {
                                ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
                            } else {
                                ranges.push([s, e]);
                            }
                        }
                    }
                    if (!ranges.length) {
                        return { text: `[未直接命中 focus_query="${focusQuery}"，以下为开头节选]\n` + fullText.slice(0, 800), focused: true };
                    }
                    const chunks = [];
                    let used = 0;
                    for (const [s, e] of ranges) {
                        const seg = lines.slice(s, e + 1).join('\n');
                        if (used > 0 && used + seg.length > 2500) break;
                        chunks.push(`[L${s + 1}-L${e + 1}]\n${seg}`);
                        used += seg.length;
                    }
                    return { text: chunks.join('\n...\n'), focused: true };
                };
                const out = [];
                const nodeIds = [];
                const arcIds = [];
                for (const sid of ids) {
                    const sm = sceneMetaMap.get(sid);
                    const raw = textsData[sid];
                    if (!sm || !raw || !isOrderAllowed(sm.effective_order, maxOrder)) continue;
                    const cleanText = stripMarkup(raw.text);
                    const { text: bodyText, focused } = extractFocus(cleanText);
                    const rec = {
                        node_id: sid,
                        arc_id: sm.arc_id,
                        arc_title: sm.arc_title,
                        category: sm.arc_category,
                        title: sm.title || sm.group_title,
                        order: sm.effective_order,
                        chars: cleanText.length,
                        ...(focused ? { focused: true } : {}),
                        text: bodyText,
                    };
                    readScenesMap.set(sid, rec);
                    readNodesSet.add(sid);
                    nodeIds.push(sid);
                    if (sm.arc_id && !arcIds.includes(sm.arc_id)) arcIds.push(sm.arc_id);
                    out.push(rec);
                }
                return {
                    text: JSON.stringify(out),
                    summary: `精读 ${out.length} 幕原文`,
                    meta: { arc_ids: arcIds, node_ids: nodeIds },
                };
            }
            if (fnName === 'grep_scenes') {
                const sortBy = String(args?.sort_by || 'relevance').trim().toLowerCase();
                const offset = Math.max(0, Math.floor(Number(args?.offset) || 0));
                const res = grepScenes(args?.query || '', { limit: 20, offset, sort_by: sortBy, maxOrder, category: args?.category, tone: args?.tone });
                const nodeIds = res.hits.map((h) => h.node_id);
                const arcIds = [...new Set(res.hits.map((h) => h.arc_id))];
                arcIds.forEach((id) => listedArcsSet.add(id));
                let text;
                if (!res.total) {
                    text = `[全文扫描 ${res.took_ms}ms] 零命中`;
                } else if (!res.hits.length) {
                    text = `[全文扫描 ${res.took_ms}ms] 共命中 ${res.total} 幕，但 offset=${offset} 已超出范围。`;
                } else {
                    const sortTag = res.sort_by !== 'relevance' ? ` | sort=${res.sort_by}` : '';
                    const pageTag = offset > 0 || res.has_more ? ` | 展示 ${offset + 1}~${offset + res.hits.length}/${res.total}` : '';
                    const radar = [];
                    if ((res.buckets && res.buckets.length > 1) || res.total > res.hits.length) {
                        if (res.buckets && res.buckets.length > 0) {
                            radar.push(`范围分布: ${res.buckets.map((b) => `${b.min_order}~${b.max_order}(${b.count})`).join(' · ')}`);
                        }
                        if (res.has_more && res.next_offset !== null) {
                            radar.push(`翻页提示: 可传 offset=${res.next_offset} 查看后续命中`);
                        }
                    }
                    text = `[全文扫描 ${res.took_ms}ms | 命中 ${res.total} 幕${sortTag}${pageTag}]\n` +
                        (radar.length ? radar.join(' | ') + '\n' : '') +
                        res.hits.map((h) => `- [node_id=${h.node_id} | arc_id=${h.arc_id} | order=${h.order ?? '?'}] ${h.arc_title} · ${h.title}${h.cameo ? '[客串]' : ''} (${h.match_count}处): ${h.snippet}`).join('\n');
                }
                return {
                    text,
                    summary: `Grep "${args?.query || ''}" -> ${res.total} 幕 (${res.took_ms}ms)`,
                    meta: { arc_ids: arcIds, node_ids: nodeIds },
                };
            }
            if (fnName === 'get_character_timeline') {
                const ch = String(args?.character || '').trim();
                const tl = buildCharacterTimeline(ch, visibleArcs, {
                    aliases: corpusConfig.aliases || [],
                    category: args?.category || '',
                });
                tl.arcIds.forEach((id) => listedArcsSet.add(id));
                return {
                    text: tl.text,
                    summary: `人物时间线 "${ch}" -> ${tl.totalArcs} 卷 / ${tl.totalScenes} 幕 (${tl.took_ms}ms)`,
                    meta: { arc_ids: tl.arcIds, node_ids: tl.nodeIds },
                };
            }
            if (fnName === 'crossfire_search') {
                const cf = await runAgentCrossFireTool(args?.query || '', apiCfg, { visibleArcs, maxOrder, limit: args?.limit, signal });
                const nodeIds = cf.candidates.map((c) => c.node_id);
                const arcIds = [...new Set(cf.candidates.map((c) => c.arc_id).filter(Boolean))];
                arcIds.forEach((id) => listedArcsSet.add(id));
                const srcMap = { vector: '向量', bm25: '词法', ppr: '多跳', grep: '正文', rerank: '精排', decision: '决策' };
                const text = cf.candidates.length
                    ? `[交火检索 ${cf.took_ms}ms | 向量:${cf.vectorStatus} | BM25F:${cf.bm25Hits} | 正文:${cf.grepHits}${cf.rerankStatus !== 'off' ? ` | Rerank:${cf.rerankStatus}` : ''}]\n` +
                      cf.candidates.map((c, idx) => {
                          const tags = (c._rrf?.sources || []).map((s) => (s === 'rerank' && typeof c._rrf?.rerankScore === 'number' ? `精排${c._rrf.rerankScore.toFixed(2)}` : (srcMap[s] || s)));
                          if (c._grep?.cameo) tags.push('客串');
                          const head = `${idx + 1}. [node_id=${c.node_id} | arc_id=${c.arc_id} | order=${c.order ?? '?'}][${tags.join('+')}] ${c.text}`;
                          const snip = c._grep?.snippet ? `\n   ↳ 正文线索: ${c._grep.snippet.slice(0, 120)}` : '';
                          return head + snip;
                      }).join('\n')
                    : `[交火检索 ${cf.took_ms}ms] 零命中`;
                return {
                    text,
                    summary: `交火 "${String(args?.query || '').slice(0, 24)}" -> ${cf.candidates.length} 幕 (${cf.took_ms}ms)`,
                    meta: { arc_ids: arcIds, node_ids: nodeIds },
                };
            }
            return { text: '[]', summary: '无输出', meta: {} };
        };

        let rawAnswer = '';
        let finalTurn = 1;
        for (let turn = 1; turn <= maxTurns; turn++) {
            finalTurn = turn;
            if (turn === maxTurns && turn > 1) {
                messages.push({
                    role: 'user',
                    content: '已到达最后一轮，请立即停止调用工具，基于已读原文直接输出单个严格 JSON 对象（包含 selected_nodes 与完整 guide，字符串内换行请用 \\n 转义）。',
                });
            }
            const tReq = Date.now();
            const resp = await callChat({
                base: apiCfg.chatBase,
                key: apiCfg.chatKey,
                model: apiCfg.chatModel || 'deepseek-chat',
                messages,
                tools,
                toolChoice: turn < maxTurns ? 'auto' : 'none',
                maxTokens: apiCfg.maxTokens,
                temperature: apiCfg.temperature,
                reasoningEffort: apiCfg.reasoningEffort ?? apiCfg.reasoning_effort,
                stream: apiCfg.llmStream !== false,
                onDelta: onProgress ? (d) => onProgress({ turn, ...d }) : null,
                signal,
            });
            const reqMs = Date.now() - tReq;
            if (resp?.usage) {
                promptTokens += Number(resp.usage.prompt_tokens) || 0;
                completionTokens += Number(resp.usage.completion_tokens) || 0;
            }
            const msg = resp?.choices?.[0]?.message;
            if (!msg) throw new Error('模型返回为空');
            const reasoning = String(msg.reasoning_content || msg.reasoning || '').trim();
            messages.push(msg);
            const tcs = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
            if (!tcs.length) {
                rawAnswer = msg.content || '';
                steps.push({
                    turn,
                    kind: 'final',
                    llm_ms: reqMs,
                    tool_ms: 0,
                    reasoning,
                    calls: [],
                });
                break;
            }
            const tTool = Date.now();
            const callLogs = [];
            const stepCalls = [];
            for (const tc of tcs) {
                const fnName = tc?.function?.name || '';
                let fArgs = {};
                try {
                    fArgs = JSON.parse(tc?.function?.arguments || '{}');
                } catch (_) {}
                callLogs.push(`${fnName}(${JSON.stringify(fArgs)})`);
                const toolOut = await execTool(fnName, fArgs);
                messages.push({ role: 'tool', tool_call_id: tc.id, content: toolOut.text });
                stepCalls.push({
                    name: fnName,
                    args: fArgs,
                    summary: toolOut.summary,
                    result_chars: toolOut.text.length,
                    result_preview: toolOut.text.slice(0, 1200),
                    meta: toolOut.meta || {},
                });
            }
            const toolMs = Date.now() - tTool;
            steps.push({
                turn,
                kind: 'tools',
                llm_ms: reqMs,
                tool_ms: toolMs,
                reasoning,
                calls: stepCalls,
            });
            trace.push(`T${turn}(${reqMs}ms): ${callLogs.join(' ; ')}`);
        }

        if (!rawAnswer) {
            messages.push({
                role: 'user',
                content:
                    '已达到最大工具轮次，请立即停止调用工具，直接输出最终严格 JSON 对象（若未查到匹配原文请输出 {"skip":true,"reason":"..."}）。',
            });
            const tFinal = Date.now();
            const finalResp = await callChat({
                base: apiCfg.chatBase,
                key: apiCfg.chatKey,
                model: apiCfg.chatModel || 'deepseek-chat',
                messages,
                tools,
                toolChoice: 'none',
                maxTokens: apiCfg.maxTokens,
                temperature: apiCfg.temperature,
                reasoningEffort: apiCfg.reasoningEffort ?? apiCfg.reasoning_effort,
                stream: apiCfg.llmStream !== false,
                onDelta: onProgress ? (d) => onProgress({ turn: maxTurns + 1, ...d }) : null,
                signal,
            });
            const finalMs = Date.now() - tFinal;
            if (finalResp?.usage) {
                promptTokens += Number(finalResp.usage.prompt_tokens) || 0;
                completionTokens += Number(finalResp.usage.completion_tokens) || 0;
            }
            const fMsg = finalResp?.choices?.[0]?.message;
            const fReasoning = String(fMsg?.reasoning_content || fMsg?.reasoning || '').trim();
            rawAnswer = fMsg?.content || '';
            finalTurn = maxTurns + 1;
            steps.push({
                turn: finalTurn,
                kind: 'final_forced',
                llm_ms: finalMs,
                tool_ms: 0,
                reasoning: fReasoning,
                calls: [],
            });
        }

        const parsed = extractJsonObject(rawAnswer);
        const took_ms = Date.now() - t0;
        const baseTraversal = {
            listed_arcs: [...listedArcsSet],
            expanded_arcs: [...expandedArcsSet],
            read_scenes: [...readNodesSet],
            selected_nodes: [],
        };
        const basePrompts = {
            system: sysPrompt,
            user: userPromptText,
        };
        if (parsed?.skip === true) {
            return {
                ok: true,
                corpus_id: corpusId,
                corpus_name: corpusConfig.name,
                max_order: maxOrder,
                skip: true,
                reason: parsed.reason || '无需检索',
                took_ms,
                turns: finalTurn,
                trace,
                steps,
                traversal: baseTraversal,
                prompts: basePrompts,
                raw_answer: rawAnswer,
                usage: { prompt: promptTokens, completion: completionTokens },
                guide: '',
                scenes: [],
                outlines: [],
                relations: [],
            };
        }

        const wantedIds = Array.isArray(parsed?.selected_nodes)
            ? parsed.selected_nodes.map((rawId) => String(rawId || '').replace(/^(?:node_id=|node:)/i, '').split('|')[0].trim()).filter(Boolean)
            : [];
        const finalScenes = [];
        const pickedIds = new Set();
        const povTerms = pov ? expandAliases(pov) : [];
        const withPresent = (sc) => {
            const chars = sc.characters || sceneMetaMap.get(sc.node_id)?.arc_characters || [];
            const textLow = String(sc.text || '').toLowerCase();
            const charsLow = chars.map((c) => String(c || '').toLowerCase());
            const present = povTerms.length
                ? povTerms.some((term) => {
                    const low = term.toLowerCase();
                    return textLow.includes(low) || charsLow.some((c) => c.includes(low));
                })
                : null;
            return { ...sc, present };
        };
        for (const id of wantedIds) {
            if (pickedIds.has(id)) continue;
            if (readScenesMap.has(id) && finalScenes.length < maxScenes) {
                finalScenes.push(withPresent(readScenesMap.get(id)));
                pickedIds.add(id);
            }
        }
        if (!finalScenes.length && readScenesMap.size > 0) {
            for (const [id, sc] of readScenesMap.entries()) {
                if (finalScenes.length >= Math.min(3, maxScenes)) break;
                if (pickedIds.has(id)) continue;
                finalScenes.push(withPresent(sc));
                pickedIds.add(id);
            }
        }
        baseTraversal.selected_nodes = finalScenes.map((s) => s.node_id);

        const wantedArcIds = [...new Set(
            (Array.isArray(parsed?.selected_arcs) ? parsed.selected_arcs : [])
                .map((x) => String(x).trim())
                .filter(Boolean)
        )].slice(0, 10);
        const allowedOutlineArcs = wantedArcIds
            .map((aid) => visibleArcs.find((x) => x.arc.arc_id === aid))
            .filter(Boolean);
        const finalOutlines = [];
        if (allowedOutlineArcs.length) {
            const perArcBudget = Math.max(800, Math.floor(10000 / allowedOutlineArcs.length));
            for (const found of allowedOutlineArcs) {
                const scenes = found.scenes;
                const lines = [];
                let used = 0;
                const sumCap = scenes.length > 18 ? 70 : 120;
                for (let i = 0; i < scenes.length; i++) {
                    const s = scenes[i];
                    const sum = String(s.summary || '').replace(/\s+/g, ' ').trim();
                    const shortSum = sum.length > sumCap ? sum.slice(0, sumCap) + '…' : sum;
                    const line = `  - [${s.node_id}] 《${s.title}》${shortSum ? `: ${shortSum}` : ''}`;
                    if (used + line.length > perArcBudget && lines.length >= 3) {
                        lines.push(`  …（本卷共 ${scenes.length} 幕，后续 ${scenes.length - i} 幕从略）`);
                        break;
                    }
                    lines.push(line);
                    used += line.length + 1;
                }
                finalOutlines.push({
                    arc_id: found.arc.arc_id,
                    title: found.arc.title,
                    category: found.arc.category || '',
                    description: found.arc.description || '',
                    scene_count: scenes.length,
                    outline_text: lines.join('\n'),
                });
            }
        }

        // Do not inject unparsed raw LLM prose as a verified guide when JSON parsing fails.
        const guide = parsed && typeof parsed.guide === 'string' ? parsed.guide.trim() : '';
        let savedMemory = null;
        const forcedFinal = steps.some((s) => s.kind === 'final_forced');
        if (finalScenes.length > 0 && payload.disableMemoryWrite !== true) {
            try {
                const candidate = deriveLibrarianNoteInBrowser({
                    parsedMemoryNote: parsed?.memory_note,
                    guide,
                    scenes: finalScenes,
                    outlines: finalOutlines.map((o) => ({ ...o, order: arcMap.get(o.arc_id)?.order ?? null })),
                    forcedFinal,
                });
                if (candidate) {
                    const usedMatchedIds = matchedNotes
                        .filter((n) => (n.refs || []).some((r) => readNodesSet.has(r.node_id)))
                        .map((n) => n.id);
                    const memRes = recordLibrarianNoteInBrowser(librarianNotes, candidate, {
                        matchedIds: usedMatchedIds,
                    });
                    librarianNotes = memRes.notes;
                    pack.librarianMemory = librarianNotes;
                    savedMemory = memRes.saved;
                    persistLibrarianMemory(corpusId, librarianNotes).catch(() => {});
                }
            } catch (_) {}
        }
        return {
            ok: true,
            corpus_id: corpusId,
            corpus_name: corpusConfig.name,
            max_order: maxOrder,
            skip: !finalScenes.length && !finalOutlines.length && !guide,
            reason: !finalScenes.length && !finalOutlines.length && !guide ? '无命中片段' : '',
            took_ms,
            turns: finalTurn,
            trace,
            steps,
            traversal: baseTraversal,
            prompts: basePrompts,
            raw_answer: rawAnswer,
            usage: { prompt: promptTokens, completion: completionTokens },
            timeline_note: parsed?.timeline_note || '',
            guide,
            scenes: finalScenes,
            outlines: finalOutlines,
            relations: [],
            librarian_memory: {
                matched: matchedNotes.map((n) => ({ id: n.id, topic: n.topic, hits: n.hits, score: n._score })),
                saved: savedMemory,
            },
        };
    }

    return {
        id: corpusId,
        name: corpusConfig.name,
        config: corpusConfig,
        stats,
        categories,
        seriesList,
        toneTags,
        getTreeIndex,
        getSceneText,
        grepScenes,
        getLibrarianMemory: () => librarianNotes,
        updateLibrarianMemory: async (actionPayload) => {
            const res = applyLibrarianMemoryActionInBrowser(librarianNotes, actionPayload);
            librarianNotes = res.notes;
            pack.librarianMemory = librarianNotes;
            await persistLibrarianMemory(corpusId, librarianNotes).catch(() => {});
            return { ok: true, corpus_id: corpusId, count: librarianNotes.length, changed: res.changed, notes: librarianNotes };
        },
        search,
    };
}
