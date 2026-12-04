'use strict';

const fs = require('fs');
const path = require('path');
const { stripMarkup, extractJsonObject, normalizeOrder, isOrderAllowed, formatCharCount } = require('./utils');
const { createGrepEngine } = require('./grep_engine');
const { postChatCompletion } = require('./llm_stream');
const { loadSharedEngine } = require('./engine_bridge');
const {
  normalizeCorpusConfig,
  normalizeSessionRecall,
  buildTools,
  buildSystemPrompt,
  buildUserMessage,
} = require('./prompt_builder');
const {
  loadLibrarianMemory,
  saveLibrarianMemory,
  matchLibrarianNotes,
  formatLibrarianHints,
  deriveNoteFromSearch,
  recordLibrarianNote,
  applyMemoryAction,
} = require('./librarian_memory');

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

function resolveCorpusFiles(corpusDir) {
  const idxCandidates = ['tree_index.json', 'full_tree_index.json'].map((f) => path.join(corpusDir, f));
  const txtCandidates = ['tree_texts.json', 'full_tree_texts.json'].map((f) => path.join(corpusDir, f));
  const indexPath = idxCandidates.find((p) => fs.existsSync(p)) || null;
  const textsPath = txtCandidates.find((p) => fs.existsSync(p)) || null;
  return { indexPath, textsPath };
}

function createTreeAgent({ corpusId, corpusDir, corpusConfig: rawConfig, fallbackSearchFn = null }) {
  const corpusConfig = normalizeCorpusConfig(rawConfig, corpusId);
  const { indexPath, textsPath } = resolveCorpusFiles(corpusDir);

  const makeUnloadedAgent = () => ({
    loaded: false,
    corpusId,
    corpusConfig,
    stats: { arcs: 0, scenes: 0, total_chars: 0, max_order: 0 },
    categories: [],
    seriesList: [],
    toneTags: [],
    getTreeIndex() {
      return null;
    },
    getSceneText() {
      return null;
    },
    getAliases() {
      return corpusConfig.aliases || [];
    },
    grepScenes() {
      return { took_ms: 0, total: 0, cameo_count: 0, all_matched: false, hits: [] };
    },
    async search() {
      throw new Error(`Tree index files not found or corrupt for corpus "${corpusId}" in ${corpusDir}`);
    },
  });

  if (!indexPath || !textsPath) {
    console.warn(`[tree-agent:${corpusId}] tree_index.json or tree_texts.json missing in ${corpusDir}`);
    return makeUnloadedAgent();
  }

  let indexData;
  let textsData;
  try {
    indexData = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    textsData = JSON.parse(fs.readFileSync(textsPath, 'utf8'));
  } catch (err) {
    console.warn(`[tree-agent:${corpusId}] failed to parse tree JSON in ${corpusDir}: ${err.message}`);
    return makeUnloadedAgent();
  }
  const seriesSummaries =
    indexData.series_summaries && typeof indexData.series_summaries === 'object'
      ? indexData.series_summaries
      : {};

  const arcMap = new Map();
  const sceneMetaMap = new Map();
  const searchableScenes = [];
  const categorySet = new Set();
  const toneCounts = new Map();
  const bumpTone = (t) => {
    if (!t) return;
    toneCounts.set(t, (toneCounts.get(t) || 0) + 1);
  };
  const seriesStatsMap = new Map();
  let maxOrderAvailable = 0;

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
    for (const t of arcTones) bumpTone(t);
    if (arc.order !== null && arc.order !== undefined && Number.isFinite(Number(arc.order))) {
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
    if (arc.order !== null && arc.order !== undefined && Number.isFinite(Number(arc.order))) {
      const ord = Number(arc.order);
      ss.min_order = ss.min_order === null ? ord : Math.min(ss.min_order, ord);
      ss.max_order = ss.max_order === null ? ord : Math.max(ss.max_order, ord);
    }

    const arcMetaHay = [
      arc.title,
      arc.description,
      arcSeries,
      ...(arc.characters || []),
      ...(arc.key_items || []),
      ...arcTones,
    ]
      .join(' ')
      .toLowerCase();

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
      const scTones = Array.isArray(sc.tone_tags) && sc.tone_tags.length ? sc.tone_tags.map(String).filter(Boolean) : arcTones;
      for (const t of scTones) bumpTone(t);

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

      const item = Object.prototype.hasOwnProperty.call(textsData, sc.node_id) ? textsData[sc.node_id] : null;
      if (!item) continue;
      const clean = stripMarkup(item.text);
      searchableScenes.push({
        node_id: sc.node_id,
        arc_id: arc.arc_id,
        arc_title: arc.title,
        series: arcSeries,
        category: arcCat,
        title: sc.title || sc.group_title || '',
        lowerTitle: String(sc.title || sc.group_title || '').toLowerCase(),
        order: scOrder,
        tone_tags: scTones,
        chars: clean.length,
        cleanText: clean,
        lowerText: clean.toLowerCase(),
        lines: clean
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean),
        metaHay: `${arcMetaHay} ${String(sc.title || '').toLowerCase()} ${String(sc.summary || '').toLowerCase()}`,
      });
    }
    if (arc._llm_done === true || (arc._llm_done !== false && arcAllScenesDone && arcScenes.length > 0)) {
      summarizedArcs += 1;
    }
  }

  const totalChars = (indexData.arcs || []).reduce((acc, a) => acc + (Number(a.total_chars) || 0), 0);
  const explicitLlmScenes = typeof indexData.stats?.llm_scenes === 'number' ? indexData.stats.llm_scenes : null;
  const explicitLlmArcs = typeof indexData.stats?.llm_arcs === 'number' ? indexData.stats.llm_arcs : null;
  const resolvedLlmScenes = explicitLlmScenes !== null
    ? explicitLlmScenes
    : (explicitLlmArcs === 0 ? 0 : summarizedScenes);
  const resolvedLlmArcs = explicitLlmArcs !== null
    ? explicitLlmArcs
    : (explicitLlmScenes === 0 ? 0 : summarizedArcs);
  const stats = {
    arcs: arcMap.size,
    scenes: sceneMetaMap.size,
    total_chars: indexData.stats?.total_chars || totalChars,
    max_order: maxOrderAvailable,
    llm_scenes: resolvedLlmScenes,
    llm_arcs: resolvedLlmArcs,
  };
  const categories = [...categorySet];
  // Cap to top 12 by frequency so legacy corpora with unconstrained tags do not bloat agent prompts.
  const toneTags = [...toneCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([t]) => t);
  const seriesList = [...seriesStatsMap.values()].map((s) => ({
    series: s.series,
    arcs: s.arcs,
    scenes: s.scenes,
    total_chars: s.total_chars,
    min_order: s.min_order,
    max_order: s.max_order,
    categories: [...s.categories],
    summary: String(seriesSummaries[s.series] || '').trim(),
  }));

  const grepEngine = createGrepEngine(searchableScenes, corpusConfig);
  let librarianNotes = loadLibrarianMemory(corpusDir);
  console.log(
    `[tree-agent:${corpusId}] loaded ${stats.arcs} arcs, ${stats.scenes} scenes (${formatCharCount(stats.total_chars)}, notes=${librarianNotes.length})`
  );

  function resolveMaxOrder(rawMaxOrder) {
    const cfgHardCap = normalizeOrder(corpusConfig.spoiler_gate?.hard_cap);
    const envHardCap = normalizeOrder(process.env.LORECODEX_MAX_ORDER_CAP);
    let hardCap = cfgHardCap;
    if (envHardCap !== null) {
      hardCap = hardCap === null ? envHardCap : Math.min(hardCap, envHardCap);
    }
    let requested = null;
    if (rawMaxOrder === undefined || rawMaxOrder === null || rawMaxOrder === '') {
      requested = corpusConfig.spoiler_gate?.enabled
        ? normalizeOrder(corpusConfig.spoiler_gate.default_max_order)
        : null;
    } else {
      requested = normalizeOrder(rawMaxOrder);
    }
    if (hardCap !== null) {
      return requested !== null ? Math.min(requested, hardCap) : hardCap;
    }
    return requested;
  }

  function getVisibleArcs(maxOrder) {
    const out = [];
    for (const arc of indexData.arcs || []) {
      if (!isOrderAllowed(arc.order, maxOrder)) continue;
      const rawScenes = arc.scenes || [];
      const visScenes = rawScenes.filter((s) => isOrderAllowed(effectiveSceneOrder(s, arc), maxOrder));
      if (rawScenes.length > 0 && visScenes.length === 0) continue;
      out.push({ arc, scenes: visScenes });
    }
    return out;
  }

  function getHiddenSeriesSet(maxOrder) {
    const hidden = new Set();
    if (maxOrder === null || maxOrder === undefined) return hidden;
    for (const arc of indexData.arcs || []) {
      const serKey = String(arc.series || arc.category || '默认分卷').trim();
      const arcAllowed = isOrderAllowed(arc.order, maxOrder);
      const allScenesAllowed = (arc.scenes || []).every((s) =>
        isOrderAllowed(effectiveSceneOrder(s, arc), maxOrder)
      );
      if (!arcAllowed || !allScenesAllowed) {
        hidden.add(serKey);
      }
    }
    return hidden;
  }

  function computeSeriesOverview(visibleArcEntries, maxOrder = null) {
    const map = new Map();
    for (const { arc, scenes } of visibleArcEntries) {
      const ser = String(arc.series || arc.category || '默认分卷').trim();
      if (!map.has(ser)) {
        map.set(ser, {
          series: ser,
          arcs: 0,
          scenes: 0,
          total_chars: 0,
          min_order: null,
          max_order: null,
          categories: new Set(),
          characters: new Map(),
        });
      }
      const entry = map.get(ser);
      entry.arcs += 1;
      entry.scenes += scenes.length;
      entry.total_chars += scenes.reduce((acc, s) => acc + (Number(s.chars) || 0), 0) || Number(arc.total_chars) || 0;
      if (arc.category) entry.categories.add(arc.category);
      if (arc.order !== null && arc.order !== undefined && Number.isFinite(Number(arc.order))) {
        const ord = Number(arc.order);
        entry.min_order = entry.min_order === null ? ord : Math.min(entry.min_order, ord);
        entry.max_order = entry.max_order === null ? ord : Math.max(entry.max_order, ord);
      }
      for (const ch of arc.characters || []) {
        entry.characters.set(ch, (entry.characters.get(ch) || 0) + 1);
      }
    }
    const hiddenSeriesSet = getHiddenSeriesSet(maxOrder);
    return [...map.values()].map((e) => ({
      series: e.series,
      arcs: e.arcs,
      scenes: e.scenes,
      total_chars: e.total_chars,
      min_order: e.min_order,
      max_order: e.max_order,
      categories: [...e.categories],
      top_characters: [...e.characters.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map((x) => x[0]),
      summary: hiddenSeriesSet.has(e.series) ? '' : String(seriesSummaries[e.series] || '').trim(),
    }));
  }

  function grepScenes(rawQuery, opts = {}) {
    const normalizedOpts = typeof opts === 'number' ? { limit: opts } : { ...(opts || {}) };
    normalizedOpts.maxOrder = resolveMaxOrder(normalizedOpts.maxOrder);
    return grepEngine.grepScenes(rawQuery, normalizedOpts);
  }

  let cachedBm25fIdx = null;
  function getBm25fIndex(retrieval) {
    if (!cachedBm25fIdx) {
      cachedBm25fIdx = retrieval.createBm25fIndex(indexData.arcs || [], corpusConfig);
    }
    return cachedBm25fIdx;
  }

  function buildVisibleObiPool(visibleArcs, retrieval) {
    const obiPool = [];
    const obiById = new Map();
    const visibleArcScenes = new Map();
    for (const { arc, scenes } of visibleArcs) {
      const arcIds = [];
      for (const sc of scenes) {
        const nid = String(sc.node_id || '').trim();
        if (!nid) continue;
        const scOrder = effectiveSceneOrder(sc, arc);
        const rec = {
          node_id: nid,
          arc_id: arc.arc_id,
          arc_title: arc.title || '',
          series: arc.series || arc.category || '',
          title: sc.title || sc.group_title || '',
          summary: sc.summary || '',
          characters: Array.isArray(sc.characters) && sc.characters.length ? sc.characters : (arc.characters || []),
          order: scOrder,
          text: retrieval.buildSceneObiText(arc, sc),
          idxInArc: arcIds.length,
        };
        arcIds.push(nid);
        obiPool.push(rec);
        obiById.set(nid, rec);
      }
      if (arcIds.length) visibleArcScenes.set(arc.arc_id, arcIds);
    }
    return { obiPool, obiById, visibleArcScenes };
  }

  function runGrepCrossFire(signals, obiById, maxOrder, { defaultLimit = 12, cameoBoost = false } = {}) {
    const grepHitMap = new Map();
    const ranGrepQueries = [];
    for (const gq of signals.grepQueries) {
      if (!gq?.query) continue;
      ranGrepQueries.push(gq.query);
      const grepRes = grepScenes(gq.query, { limit: gq.limit || defaultLimit, sort_by: gq.sort_by || 'relevance', maxOrder });
      const totalHits = Number(grepRes.total) || 0;
      if (gq.kind === 'cooccur' && !grepRes.all_matched) continue;
      if ((gq.kind === 'rare_clue' || gq.kind === 'clue') && totalHits > 35) continue;
      if (gq.kind === 'entity' && totalHits > 25) continue;
      for (const h of grepRes.hits || []) {
        if (!obiById.has(h.node_id)) continue;
        const isExactCooccur = gq.kind === 'cooccur' && grepRes.all_matched && h.groups_hit >= 2;
        const isRareExact = (gq.kind === 'rare_clue' || gq.kind === 'clue') && totalHits <= 20;
        const boost = isExactCooccur ? 2.1 : (isRareExact ? 1.55 : (cameoBoost && h.cameo ? 1.25 : 1.0));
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
      if (gq.kind === 'cooccur' && grepRes.all_matched && (grepRes.hits || []).length >= 3) break;
    }
    const grepHits = [...grepHitMap.values()].sort((a, b) => b.boost - a.boost || b.groupsHit - a.groupsHit);
    return { grepHits, grepHitMap, ranGrepQueries };
  }

  function getRerankConfig(effectiveCfg) {
    const rerankModel = String(effectiveCfg?.rerankModel || '').trim();
    const hasRerankCfg = Boolean(
      rerankModel
      && String(effectiveCfg?.rerankBase || effectiveCfg?.chatBase || '').trim()
      && String(effectiveCfg?.rerankKey || effectiveCfg?.chatKey || '').trim()
    );
    return { rerankModel, hasRerankCfg };
  }

  async function runOptionalRerank(rerankQuery, fused, obiById, effectiveCfg, retrieval, { minFused = 3, cap = 10 } = {}) {
    const { rerankModel, hasRerankCfg } = getRerankConfig(effectiveCfg);
    let rerankStatus = hasRerankCfg ? 'skipped' : 'off';
    let ranked = fused;
    if (hasRerankCfg && fused.length > minFused) {
      try {
        const docs = fused.map((f) => {
          const rec = obiById.get(f.node_id);
          const rawEntry = textsData[f.node_id];
          const body = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '');
          return [rec?.text || '', body.slice(0, 1800)].filter(Boolean).join('\n');
        });
        const rrRes = await retrieval.requestSceneRerank(String(rerankQuery || '').slice(0, 500), docs, {
          rerankBase: effectiveCfg.rerankBase || '',
          rerankKey: effectiveCfg.rerankKey || '',
          rerankModel,
          chatBase: effectiveCfg.chatBase || '',
          chatKey: effectiveCfg.chatKey || '',
        });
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
        ranked = fused.slice(0, cap);
        rerankStatus = `fallback:${String(e?.message || 'rerank_err').slice(0, 40)}`;
      }
    } else {
      ranked = fused.slice(0, cap);
    }
    return { ranked, rerankStatus };
  }

  async function runAgentCrossFireTool(rawQuery, effectiveCfg, { visibleArcs, maxOrder, limit = 18, retrieval }) {
    const t0 = Date.now();
    const q = String(rawQuery || '').trim();
    const cap = Math.min(Math.max(Math.floor(Number(limit) || 18), 3), 24);
    if (!q) return { took_ms: 0, candidates: [], rerankStatus: 'off', bm25Hits: 0, grepHits: 0 };

    const { obiById } = buildVisibleObiPool(visibleArcs, retrieval);
    const bm25fIdx = getBm25fIndex(retrieval);
    const signals = bm25fIdx.extractQuerySignals(q, '', { expandAliases: grepEngine.expandAliases });
    const { grepHits, grepHitMap } = runGrepCrossFire(signals, obiById, maxOrder, { defaultLimit: 18, cameoBoost: false });
    const fastBm25Hits = bm25fIdx.searchGroups(signals.bm25Groups || [], { allowedIds: new Set(obiById.keys()), limit: 80 });

    // Fast zero-vector engines: Hybrid (Rerank Top-24 -> 4D Decision), Decision, or Chunked Rerank
    const fastEngine = typeof retrieval.resolveFastEngine === 'function' ? retrieval.resolveFastEngine(effectiveCfg) : 'legacy';
    const hasChunkedRerank = Boolean(
      typeof retrieval.runChunkedRerankSearch === 'function' &&
      String(effectiveCfg.rerankModel || '').trim() &&
      String(effectiveCfg.rerankBase || '').trim() &&
      String(effectiveCfg.rerankKey || '').trim()
    );
    let tryChunkedRerank = fastEngine === 'chunked-rerank';
    if (fastEngine === 'hybrid' && typeof retrieval.runHybridRerankDecisionSearch === 'function') {
      try {
        const hybRes = await retrieval.runHybridRerankDecisionSearch(q, visibleArcs, {
          rerankBase: effectiveCfg.rerankBase,
          rerankKey: effectiveCfg.rerankKey,
          rerankModel: effectiveCfg.rerankModel,
          decisionKeys: effectiveCfg.decisionKeys || effectiveCfg.decisionKey,
          decisionBase: effectiveCfg.decisionBase,
          decisionModel: effectiveCfg.decisionModel,
          aliases: corpusConfig.aliases || [],
          grepHits,
          bm25Hits: fastBm25Hits,
          retrievalLimits: effectiveCfg.retrievalLimits,
          limit: cap,
        });
        if (hybRes.candidates.length) {
          return {
            ...hybRes,
            candidates: hybRes.candidates.map((c) => ({ ...obiById.get(c.node_id), ...c, _grep: grepHitMap.get(c.node_id) || c._grep || null })),
          };
        }
      } catch (err) {
        console.warn(`[tree-agent:${corpusId}] hybrid search failed, falling back:`, err?.message || err);
        if (hasChunkedRerank) tryChunkedRerank = true;
      }
    }
    if (fastEngine === 'decision' && typeof retrieval.runDecisionPoolSearch === 'function') {
      try {
        const decRes = await retrieval.runDecisionPoolSearch(q, visibleArcs, {
          decisionKeys: effectiveCfg.decisionKeys || effectiveCfg.decisionKey,
          decisionBase: effectiveCfg.decisionBase,
          decisionModel: effectiveCfg.decisionModel,
          aliases: corpusConfig.aliases || [],
          grepHits,
          bm25Hits: fastBm25Hits,
          retrievalLimits: effectiveCfg.retrievalLimits,
          limit: cap,
        });
        if (decRes.candidates.length) {
          return {
            ...decRes,
            candidates: decRes.candidates.map((c) => ({ ...obiById.get(c.node_id), ...c, _grep: grepHitMap.get(c.node_id) || c._grep || null })),
          };
        }
      } catch (err) {
        console.warn(`[tree-agent:${corpusId}] decision search failed, falling back:`, err?.message || err);
        if (hasChunkedRerank) tryChunkedRerank = true;
      }
    }
    if (tryChunkedRerank && hasChunkedRerank) {
      try {
        const rrRes = await retrieval.runChunkedRerankSearch(q, visibleArcs, {
          rerankBase: effectiveCfg.rerankBase,
          rerankKey: effectiveCfg.rerankKey,
          rerankModel: effectiveCfg.rerankModel,
          aliases: corpusConfig.aliases || [],
          grepHits,
          bm25Hits: fastBm25Hits,
          retrievalLimits: effectiveCfg.retrievalLimits,
          limit: cap,
        });
        if (rrRes.candidates.length) {
          return {
            ...rrRes,
            candidates: rrRes.candidates.map((c) => ({ ...obiById.get(c.node_id), ...c, _grep: grepHitMap.get(c.node_id) || c._grep || null })),
          };
        }
      } catch (err) {
        console.warn(`[tree-agent:${corpusId}] chunked-rerank failed, falling back:`, err?.message || err);
      }
    }

    const bm25Hits = signals.bm25Groups.length
      ? bm25fIdx.searchGroups(signals.bm25Groups, { allowedIds: obiById, limit: 50 })
      : bm25fIdx.search(q, { allowedIds: obiById, limit: 50 });

    const { hasRerankCfg } = getRerankConfig(effectiveCfg);
    const hasLexicalAnchor = signals.primaryEntities.length > 0 || signals.quotedPhrases.length > 0;
    const bm25Weight = hasLexicalAnchor ? 1.2 : 1.0;

    const fused = retrieval.rrfFuseLists(
      [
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

    const { ranked, rerankStatus } = await runOptionalRerank(q, fused, obiById, effectiveCfg, retrieval, { minFused: 3, cap });
    const candidates = ranked
      .map((f) => ({ ...obiById.get(f.node_id), _rrf: f, _grep: grepHitMap.get(f.node_id) || null }))
      .filter((x) => x && x.node_id);

    return {
      took_ms: Date.now() - t0,
      candidates,
      rerankStatus,
      bm25Hits: bm25Hits.length,
      grepHits: grepHits.length,
    };
  }

  async function callChat({ base, key, model, messages, tools, toolChoice = 'auto', maxTokens = null, temperature = null, reasoningEffort = null, stream = true, onDelta = null }) {
    const cleanBase = String(base || '')
      .trim()
      .replace(/\/+$/, '')
      .replace(/\/(?:chat\/completions|models)$/i, '')
      .replace(/\/+$/, '');
    const url = cleanBase + '/chat/completions';
    const body = {
      model,
      messages,
    };
    if (temperature !== null && temperature !== undefined && temperature !== '' && Number.isFinite(Number(temperature))) {
      body.temperature = Number(temperature);
    }
    const re = String(reasoningEffort || '').trim().toLowerCase();
    if (re) {
      body.reasoning_effort = re;
    }
    const parsedMaxTokens = Number(maxTokens);
    if (Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0) {
      body.max_tokens = Math.floor(parsedMaxTokens);
    }
    if (tools && tools.length) {
      body.tools = tools;
      body.tool_choice = toolChoice || 'auto';
    }

    // stream=true: idle timeout (90s without any byte), so long reasoning is not cut off.
    // stream=false: the old behaviour, a 45s total timeout.
    const useStream = stream !== false;
    const maxAttempts = 2;
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await postChatCompletion({
          url,
          key,
          body,
          stream: useStream,
          idleMs: 90000,
          totalMs: 45000,
          onDelta,
        });
      } catch (err) {
        lastErr = err;
        const status = Number(err?.status) || 0;
        if (body.tool_choice === 'none' && [400, 422].includes(status) && attempt + 1 < maxAttempts) {
          delete body.tools;
          delete body.tool_choice;
          continue;
        }
        const isTransient =
          [429, 502, 503, 504].includes(status) ||
          (!status &&
            (err?.name === 'TimeoutError' ||
              err?.name === 'AbortError' ||
              /timeout|aborted|fetch failed|terminated|ECONNRESET|ETIMEDOUT/i.test(String(err?.message || ''))));
        if (isTransient && attempt + 1 < maxAttempts) {
          console.warn(`[tree-agent:${corpusId}] transient error (${err.message}), retrying in 1.5s...`);
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw status ? new Error(`chat ${err.message}`) : err;
      }
    }
    throw lastErr;
  }

  function normalizeNodeId(rawId) {
    return String(rawId || '')
      .replace(/^(?:node_id=|node:)/i, '')
      .split('|')[0]
      .trim();
  }

  async function execTool(name, args, state, effectiveCfg) {
    const maxOrder = state.maxOrder;
    const autoThreshold = corpusConfig.hierarchy?.auto_series_threshold || 250;

    if (name === 'list_series') {
      const kw = String(args?.keyword || '').trim().toLowerCase();
      const visible = getVisibleArcs(maxOrder);
      let items = computeSeriesOverview(visible, maxOrder);
      if (kw) {
        items = items.filter(
          (x) =>
            x.series.toLowerCase().includes(kw) ||
            x.categories.some((c) => c.toLowerCase().includes(kw)) ||
            x.top_characters.some((c) => c.toLowerCase().includes(kw)) ||
            String(x.summary || '').toLowerCase().includes(kw)
        );
      }
      const lines = items.map((s) => {
        const range = s.min_order !== null ? ` | 序:${s.min_order}~${s.max_order}` : '';
        const chars = s.top_characters.length ? ` | 核心人物:${s.top_characters.join(',')}` : '';
        const sumStr = s.summary ? ` | 简介:${s.summary}` : '';
        return `[${s.series}] ${s.arcs}卷 ${s.scenes}幕 (${formatCharCount(s.total_chars)})${range}${chars}${sumStr}`;
      });
      return {
        text: lines.length ? lines.join('\n') : '未匹配到任何分部',
        meta: { count: items.length, summary: `返回 ${items.length} 个分部概览` },
      };
    }

    if (name === 'list_story_arcs') {
      const ser = String(args?.series || '').trim();
      const cat = String(args?.category || '').trim();
      const ch = String(args?.character || '').trim();
      const kw = String(args?.keyword || '').trim();
      const tone = String(args?.tone || '').trim().toLowerCase();

      const visibleArcs = getVisibleArcs(maxOrder);
      const seriesOverview = computeSeriesOverview(visibleArcs, maxOrder);

      // 3-tier protection: fold into Level-0 series when huge unfiltered catalog
      if (!ser && !cat && !ch && !kw && !tone && visibleArcs.length > autoThreshold && seriesOverview.length >= 2) {
        const lines = [
          `[目录规模提示] 当前可见篇章共 ${visibleArcs.length} 卷，超过首轮直铺阈值 (${autoThreshold})，已自动折叠为 Level-0 分部概览。请传 series、character、keyword 或 tone 参数调用 list_story_arcs 细查，或直接调用 grep_scenes：`,
          ...seriesOverview.map((s) => {
            const range = s.min_order !== null ? ` | 序:${s.min_order}~${s.max_order}` : '';
            const chars = s.top_characters.length ? ` | 人物:${s.top_characters.join(',')}` : '';
            const sumStr = s.summary ? ` | 简介:${s.summary}` : '';
            return `- [${s.series}] ${s.arcs}卷 ${s.scenes}幕 (${formatCharCount(s.total_chars)})${range}${chars}${sumStr}`;
          }),
        ];
        return {
          text: lines.join('\n'),
          meta: { count: seriesOverview.length, folded: true, summary: `篇章数 ${visibleArcs.length} > ${autoThreshold}，返回 ${seriesOverview.length} 个分部概览` },
        };
      }

      const chTerms = grepEngine.expandAliases(ch);
      const kwTerms = grepEngine.expandAliases(kw);
      const arcHasTerm = (arc, visScenes, terms) =>
        terms.some((term) => {
          const low = term.toLowerCase();
          return (
            (arc.characters || []).some((c) => String(c).toLowerCase().includes(low)) ||
            String(arc.title || '').toLowerCase().includes(low) ||
            String(arc.description || '').toLowerCase().includes(low) ||
            String(arc.series || '').toLowerCase().includes(low) ||
            (arc.key_items || []).some((k) => String(k).toLowerCase().includes(low)) ||
            visScenes.some(
              (s) =>
                String(s.title || '').toLowerCase().includes(low) ||
                String(s.group_title || '').toLowerCase().includes(low) ||
                String(s.summary || '').toLowerCase().includes(low)
            )
          );
        });

      const rows = [];
      const matchedArcIds = [];

      for (const { arc, scenes: visScenes } of visibleArcs) {
        if (ser && String(arc.series || arc.category || '') !== ser && !String(arc.series || '').includes(ser)) continue;
        if (cat && arc.category !== cat) continue;
        if (tone) {
          const arcToneHit = (arc.tone_tags || []).some((t) => String(t).toLowerCase().includes(tone));
          const scToneHit = visScenes.some((s) => (s.tone_tags || []).some((t) => String(t).toLowerCase().includes(tone)));
          if (!arcToneHit && !scToneHit) continue;
        }
        if (chTerms.length && !arcHasTerm(arc, visScenes, chTerms)) continue;
        if (kwTerms.length && !arcHasTerm(arc, visScenes, kwTerms)) continue;

        matchedArcIds.push(arc.arc_id);
        state.traversal.listedArcs.add(arc.arc_id);
        const keyPreview = (arc.key_items || []).slice(0, 3).join(' / ');
        let hitSceneNote = '';
        const qTerms = kwTerms.length ? kwTerms : chTerms;
        if (qTerms.length) {
          const hitTitles = visScenes
            .filter((s) =>
              qTerms.some((t) => {
                const low = t.toLowerCase();
                return (
                  String(s.title || '').toLowerCase().includes(low) ||
                  String(s.summary || '').toLowerCase().includes(low) ||
                  String(s.group_title || '').toLowerCase().includes(low)
                );
              })
            )
            .map((s) => s.title)
            .filter(Boolean)
            .slice(0, 2);
          if (hitTitles.length) {
            hitSceneNote = ` | 命中片段:${hitTitles.join(' / ')}`;
          }
        }
        const orderStr = arc.order !== null && arc.order !== undefined ? `序${arc.order}·` : '';
        const toneStr = (arc.tone_tags || []).length ? ` | 氛围:${arc.tone_tags.slice(0, 2).join(',')}` : '';
        const keyStr = keyPreview ? ` | 节选:${keyPreview}` : '';
        rows.push(
          `[${arc.arc_id}] ${orderStr}${arc.title} | 人物:${(arc.characters || []).join(',')}${toneStr}${keyStr}${hitSceneNote} | ${String(arc.description || '')}`
        );
      }

      if (!rows.length) {
        const text = `未找到匹配(series=${ser}, category=${cat}, character=${ch}, keyword=${kw}, tone=${tone})的篇章，请更换同义词或放宽过滤条件重查，或在 Turn 2 使用 grep_scenes 扫描全库正文。`;
        return {
          text,
          meta: { count: 0, arc_ids: [], summary: '未命中任何篇章' },
        };
      }

      return {
        text: rows.join('\n'),
        meta: {
          count: matchedArcIds.length,
          arc_ids: matchedArcIds.slice(0, 30),
          summary: `返回 ${matchedArcIds.length} 个篇章 (${matchedArcIds.slice(0, 6).join(', ')}${matchedArcIds.length > 6 ? '...' : ''})`,
        },
      };
    }

    if (name === 'get_arc_scenes') {
      const rawAids = args?.arc_ids ?? args?.arc_id ?? [];
      const rawExp = effectiveCfg?.retrievalLimits?.maxExpandArcs;
      const expCap = rawExp === 0 || rawExp === '0' ? Infinity : (Number(rawExp) > 0 ? Math.floor(Number(rawExp)) : 12);
      const rawAidsList = (Array.isArray(rawAids) ? rawAids : [rawAids]).map((x) => String(x)).filter(Boolean);
      const aids = Number.isFinite(expCap) ? rawAidsList.slice(0, expCap) : rawAidsList;
      const out = [];
      let sceneCount = 0;

      for (const aid of aids) {
        const a = arcMap.get(aid);
        if (!a) {
          out.push({ arc_id: aid, error: 'not found' });
          continue;
        }
        if (!isOrderAllowed(a.order, maxOrder)) {
          out.push({ arc_id: aid, error: 'blocked by spoiler gate' });
          continue;
        }
        const visScenes = (a.scenes || []).filter((s) => isOrderAllowed(effectiveSceneOrder(s, a), maxOrder));
        if (!visScenes.length && (a.scenes || []).length > 0) {
          out.push({ arc_id: aid, error: 'blocked by spoiler gate' });
          continue;
        }
        state.traversal.expandedArcs.add(aid);
        const scenes = visScenes.map((s) => ({
          node_id: s.node_id,
          group: s.group,
          title: s.title,
          order: effectiveSceneOrder(s, a),
          tone_tags: s.tone_tags || a.tone_tags || [],
          chars: s.chars,
          summary: s.summary,
        }));
        sceneCount += scenes.length;
        out.push({
          arc_id: aid,
          series: a.series || '',
          title: a.title,
          category: a.category,
          order: a.order ?? null,
          scenes,
        });
      }

      return {
        text: JSON.stringify(out),
        meta: {
          arc_ids: aids,
          scene_count: sceneCount,
          summary: `展开 ${out.filter((x) => !x.error).length} 个篇章，共 ${sceneCount} 幕`,
        },
      };
    }

    if (name === 'read_scene') {
      const rawSids =
        args?.scene_node_ids ?? args?.node_ids ?? args?.scene_ids ?? args?.node_id ?? args?.scene_id ?? args?.id ?? [];
      const rawRead = effectiveCfg?.retrievalLimits?.maxReadScenes;
      const readCap = rawRead === 0 || rawRead === '0' ? Infinity : (Number(rawRead) > 0 ? Math.floor(Number(rawRead)) : 10);
      const rawSidsList = (Array.isArray(rawSids) ? rawSids : [rawSids]).map(normalizeNodeId).filter(Boolean);
      const sids = Number.isFinite(readCap) ? rawSidsList.slice(0, readCap) : rawSidsList;
      const focusQuery = String(args?.focus_query || '').trim();
      const focusTerms = focusQuery
        ? [
            ...new Set(
              focusQuery
                .split(/[\s,，、]+/)
                .map((tk) => tk.trim())
                .filter(Boolean)
                .flatMap((tk) => grepEngine.expandAliases(tk))
                .map((t) => String(t || '').toLowerCase())
                .filter(Boolean),
            ),
          ]
        : [];
      const out = [];
      let totalChars = 0;
      let blockedCount = 0;

      const seenReadIds = new Set();
      for (const sid of sids) {
        let realId = sid;
        let item = Object.prototype.hasOwnProperty.call(textsData, realId) ? textsData[realId] : null;
        if (!item) {
          const arc = arcMap.get(sid);
          if (arc && Array.isArray(arc.scenes)) {
            const allowedScenes = arc.scenes.filter((s) => {
              const sm = sceneMetaMap.get(String(s.node_id));
              return sm && isOrderAllowed(sm.effective_order, maxOrder);
            });
            if (allowedScenes.length === 1) {
              realId = String(allowedScenes[0].node_id);
              item = Object.prototype.hasOwnProperty.call(textsData, realId) ? textsData[realId] : null;
            } else if (allowedScenes.length > 1) {
              out.push({
                arc_id: arc.arc_id,
                error: '传入的是篇章 arc_id 而非幕 node_id，请改用下方 available_node_ids 中的 node_id 调用 read_scene',
                available_node_ids: allowedScenes.slice(0, 12).map((s) => ({ node_id: s.node_id, title: s.title })),
              });
              continue;
            }
          }
        }
        if (!item || seenReadIds.has(realId)) continue;
        const hasMeta = sceneMetaMap.has(realId);
        const sm = hasMeta ? sceneMetaMap.get(realId) : {};
        const scOrder = sm.effective_order ?? null;
        if ((maxOrder !== null && !hasMeta) || !isOrderAllowed(scOrder, maxOrder)) {
          blockedCount += 1;
          out.push({ node_id: realId, error: 'blocked by spoiler gate' });
          continue;
        }
        seenReadIds.add(realId);
        const cleanText = stripMarkup(item.text);
        const rec = {
          node_id: realId,
          arc_id: item.arc_id,
          arc_title: item.arc_title || sm.arc_title || '',
          series: sm.arc_series || '',
          category: sm.arc_category || '',
          group: item.group,
          title: sm.title || item.group_title || '',
          order: scOrder,
          tone_tags: sm.effective_tones || [],
          chars: cleanText.length,
          characters: sm.arc_characters || [],
          text: cleanText,
        };
        state.readScenes.set(realId, rec);
        state.traversal.readScenes.add(realId);

        let displayText = cleanText;
        if (focusTerms.length) {
          const lines = cleanText.split(/\r?\n/);
          const windows = [];
          for (let i = 0; i < lines.length; i++) {
            const low = lines[i].toLowerCase();
            if (focusTerms.some((t) => low.includes(t))) {
              const lo = Math.max(0, i - 3);
              const hi = Math.min(lines.length - 1, i + 3);
              if (windows.length && lo <= windows[windows.length - 1].hi + 1) {
                windows[windows.length - 1].hi = Math.max(windows[windows.length - 1].hi, hi);
              } else {
                windows.push({ lo, hi });
              }
            }
          }
          if (windows.length) {
            const parts = windows.map((w) => lines.slice(w.lo, w.hi + 1).join('\n'));
            const prefix = windows[0].lo > 0 ? '…（前略）…\n' : '';
            const suffix = windows[windows.length - 1].hi < lines.length - 1 ? '\n…（后略）…' : '';
            displayText = prefix + parts.join('\n…（略）…\n') + suffix;
          } else {
            displayText =
              `[未直接命中 focus_query="${focusQuery}"，以下为开头节选]\n` +
              cleanText.slice(0, 400) +
              (cleanText.length > 400 ? '\n…（后略）…' : '');
          }
        }

        totalChars += displayText.length;
        const outItem = {
          node_id: realId,
          arc: rec.arc_title,
          group: item.group,
          title: rec.title,
          order: scOrder,
          tone_tags: rec.tone_tags,
          text: displayText,
        };
        if (focusTerms.length) {
          outItem.focused = true;
          outItem.full_chars = cleanText.length;
        }
        out.push(outItem);
      }

      const okList = out.filter((x) => !x.error);
      return {
        text: JSON.stringify(out),
        meta: {
          node_ids: okList.map((x) => x.node_id),
          chars: totalChars,
          blocked: blockedCount,
          summary: `读取 ${okList.length} 幕${focusTerms.length ? '聚焦片段' : '正文'} (${totalChars} 字)${blockedCount ? `，拦截 ${blockedCount} 幕超进度片段` : ''}: ${okList.map((x) => `${x.node_id}《${x.title}》`).join(', ')}`,
        },
      };
    }

    if (name === 'grep_scenes') {
      const q = String(args?.query || '').trim();
      const cat = String(args?.category || '').trim();
      const tone = String(args?.tone || '').trim();
      const sortBy = String(args?.sort_by || 'relevance').trim().toLowerCase();
      const offset = Math.max(0, Math.floor(Number(args?.offset) || 0));
      const limit = args?.limit ? Math.min(Math.max(Number(args.limit) || 20, 1), 100) : 20;
      if (!q) {
        return { text: '未提供扫描关键词', meta: { count: 0, node_ids: [], summary: '空查询' } };
      }
      const res = grepEngine.grepScenes(q, { limit, offset, sort_by: sortBy, maxOrder, category: cat, tone });
      if (!res.total) {
        return {
          text: `[全文扫描 ${res.took_ms}ms] 未在${maxOrder ? `当前进度(order<=${maxOrder})内的` : ''}全库正文与档案中找到 "${q}"（含别名）的字面出现记录。`,
          meta: { count: 0, took_ms: res.took_ms, node_ids: [], summary: `全文扫描 "${q}" 零命中 (${res.took_ms}ms)` },
        };
      }
      if (!res.hits.length) {
        return {
          text: `[全文扫描 ${res.took_ms}ms] 共命中 ${res.total} 幕，但 offset=${offset} 已超出范围。`,
          meta: { count: res.total, took_ms: res.took_ms, node_ids: [], summary: `全文扫描 "${q}" offset=${offset} 越界` },
        };
      }
      const sortTag = res.sort_by !== 'relevance' ? ` | sort=${res.sort_by}` : '';
      const pageTag = offset > 0 || res.has_more ? ` | 展示 ${offset + 1}~${offset + res.hits.length}/${res.total}` : '';
      const head = `[全文扫描 ${res.took_ms}ms | 共命中 ${res.total} 幕，其中目录未标客串 ${res.cameo_count} 幕${sortTag}${pageTag}${!res.all_matched ? ' | 注：无单幕同时包含全部词，以下为单词部分命中' : ''}]`;

      const radarParts = [];
      if ((res.buckets && res.buckets.length > 1) || res.total > res.hits.length) {
        if (res.buckets && res.buckets.length > 0) {
          const distStr = res.buckets
            .map((b) => (b.min_order === b.max_order ? `序${b.min_order}:${b.count}幕` : `序${b.min_order}~${b.max_order}:${b.count}幕`))
            .join(' | ');
          radarParts.push(`分布雷达: ${distStr}`);
        }
        if (res.has_more && res.next_offset !== null) {
          radarParts.push(`翻页提示: 可传 offset=${res.next_offset} 查看后续命中`);
        }
      }

      const lines = res.hits.map((h) => {
        const ordTag = h.order !== null && h.order !== undefined ? `·序${h.order}` : '';
        return `- [node_id=${h.node_id} | arc_id=${h.arc_id}${ordTag}] ${h.arc_title} · ${h.title}${h.cameo ? ' [目录未标·客串]' : ''} (命中${h.match_count}处)\n  上下文：${h.snippet}`;
      });
      const outLines = radarParts.length ? [head, `[${radarParts.join('；')}]`, ...lines] : [head, ...lines];
      return {
        text: outLines.join('\n'),
        meta: {
          count: res.total,
          cameo_count: res.cameo_count,
          took_ms: res.took_ms,
          sort_by: res.sort_by,
          offset: res.offset,
          next_offset: res.next_offset,
          node_ids: res.hits.map((h) => h.node_id),
          arc_ids: [...new Set(res.hits.map((h) => h.arc_id))],
          summary: `全文扫描 "${q}" 命中 ${res.total} 幕（客串 ${res.cameo_count} 幕，${res.took_ms}ms）`,
        },
      };
    }

    if (name === 'get_character_timeline') {
      const ch = String(args?.character || '').trim();
      const tl = state.retrieval.buildCharacterTimeline(ch, getVisibleArcs(maxOrder), {
        aliases: corpusConfig.aliases || [],
        category: args?.category || '',
        maxChars: effectiveCfg?.retrievalLimits?.timelineMaxChars,
      });
      tl.arcIds.forEach((id) => state.traversal.listedArcs.add(id));
      return {
        text: tl.text,
        meta: {
          arc_ids: tl.arcIds,
          node_ids: tl.nodeIds,
          summary: `人物时间线 "${ch}" -> ${tl.totalArcs} 卷 / ${tl.totalScenes} 幕 (${tl.took_ms}ms)`,
        },
      };
    }

    if (name === 'crossfire_search') {
      const cf = await runAgentCrossFireTool(args?.query || '', effectiveCfg, {
        visibleArcs: getVisibleArcs(maxOrder),
        maxOrder,
        limit: args?.limit,
        retrieval: state.retrieval,
      });
      const nodeIds = cf.candidates.map((c) => c.node_id);
      const arcIds = [...new Set(cf.candidates.map((c) => c.arc_id).filter(Boolean))];
      arcIds.forEach((id) => state.traversal.listedArcs.add(id));
      const srcMap = { bm25: '词法', grep: '正文', rerank: '精排', decision: '决策' };
      const text = cf.candidates.length
        ? `[交火检索 ${cf.took_ms}ms | BM25F:${cf.bm25Hits} | 正文:${cf.grepHits}${cf.rerankStatus !== 'off' ? ` | Rerank:${cf.rerankStatus}` : ''}]\n` +
          cf.candidates.map((c, idx) => {
            const tags = (c._rrf?.sources || []).map((s) => (s === 'rerank' && typeof c._rrf?.rerankScore === 'number' ? `精排${c._rrf.rerankScore.toFixed(2)}` : (srcMap[s] || s)));
            const mdTag = typeof state.retrieval?.formatMultidimTag === 'function'
              ? state.retrieval.formatMultidimTag(c._multidim || c._rrf?.multidim)
              : '';
            if (mdTag) tags.unshift(mdTag);
            if (c._grep?.cameo) tags.push('客串');
            const head = `${idx + 1}. [node_id=${c.node_id} | arc_id=${c.arc_id} | order=${c.order ?? '?'}][${tags.join('+')}] ${c.text}`;
            const snip = c._grep?.snippet ? `\n   ↳ 正文线索: ${c._grep.snippet.slice(0, 120)}` : '';
            return head + snip;
          }).join('\n')
        : `[交火检索 ${cf.took_ms}ms] 零命中`;
      return {
        text,
        meta: {
          arc_ids: arcIds,
          node_ids: nodeIds,
          summary: `交火 "${String(args?.query || '').slice(0, 24)}" -> ${cf.candidates.length} 幕 (${cf.took_ms}ms)`,
        },
      };
    }

    if (name === 'fallback_search') {
      const q = String(args?.query || '').trim();
      if (!q || !fallbackSearchFn) {
        return { text: '[]', meta: { count: 0, chunk_ids: [], summary: '跳过（未启用混合检索通道）' } };
      }
      const hits = await fallbackSearchFn(q, effectiveCfg);
      for (const h of hits) {
        state.fallbackHits.set(String(h.id), h);
      }
      return {
        text: JSON.stringify(hits),
        meta: {
          count: hits.length,
          chunk_ids: hits.map((h) => String(h.id)),
          summary: `混合检索 "${q}" 命中 ${hits.length} 条`,
        },
      };
    }

    return {
      text: JSON.stringify({ error: `unknown tool ${name}` }),
      meta: { error: true, summary: `未知工具 ${name}` },
    };
  }

  function buildArcOutlines(wantedArcIds, maxOrder, { readSceneIds = null, selectedNodeIds = null, guide = '' } = {}) {
    const selectedSet = new Set(selectedNodeIds || []);
    const interpretedSet = new Set();
    for (const id of readSceneIds || []) {
      const s = String(id || '').trim();
      if (s && !selectedSet.has(s)) interpretedSet.add(s);
    }
    const guideMatches = String(guide || '').match(/\[(\d{3,6}|[a-zA-Z0-9_-]{2,24})\]/g) || [];
    for (const raw of guideMatches) {
      const id = raw.slice(1, -1).trim();
      if (id && !selectedSet.has(id) && sceneMetaMap.has(id)) interpretedSet.add(id);
    }

    const arcIdOrder = [];
    const seenArcs = new Set();
    const addArc = (aid) => {
      const k = String(aid || '').trim();
      if (!k || seenArcs.has(k) || !arcMap.has(k)) return;
      if (!isOrderAllowed(arcMap.get(k)?.order, maxOrder)) return;
      seenArcs.add(k);
      arcIdOrder.push(k);
    };
    for (const x of wantedArcIds || []) addArc(x);
    for (const nid of interpretedSet) {
      const rec = sceneMetaMap.get(nid);
      if (rec?.arc_id) addArc(rec.arc_id);
    }
    if (!arcIdOrder.length) return [];

    return arcIdOrder
      .map((aid) => {
        const arc = arcMap.get(aid);
        const visibleScenes = (arc.scenes || []).filter((s) => isOrderAllowed(effectiveSceneOrder(s, arc), maxOrder));
        if (!visibleScenes.length && (arc.scenes || []).length > 0) return null;
        // Only pass scenes actually read or cited by the model (never dump unrelated filler scenes from the arc)
        const relevantScenes = visibleScenes.filter((s) => interpretedSet.has(String(s.node_id)));
        const lines = relevantScenes.map((s) => {
          const sum = String(s.summary || '').replace(/\s+/g, ' ').trim();
          return `- [${s.node_id}] ${s.title}${sum ? `：${sum}` : ''}`;
        });
        const outlineText = lines.length
          ? lines.join('\n')
          : (String(arc.description || '').trim() ? `（卷总览）${String(arc.description).trim()}` : '');
        if (!outlineText) return null;
        return {
          arc_id: aid,
          title: arc.title,
          series: arc.series || '',
          category: arc.category,
          order: arc.order ?? null,
          description: arc.description || '',
          scene_count: relevantScenes.length || visibleScenes.length,
          total_chars: arc.total_chars || 0,
          outline_text: outlineText,
        };
      })
      .filter(Boolean);
  }

  function buildResponse({
    t0,
    turns,
    trace,
    steps,
    usage,
    prompts,
    rawAnswer,
    state,
    maxScenes,
    maxChars = null,
    maxOrder = null,
    pov,
    query,
  }) {
    const parsed = extractJsonObject(rawAnswer);
    const took_ms = Date.now() - t0;

    const explicitlySkipped =
      parsed?.skip === true ||
      (trace.length === 0 && /^\s*NO_RECALL\s*$/i.test(String(rawAnswer || '').trim()));

    const makeTraversal = (selectedNodes = [], rawWanted = [], selectedArcs = []) => ({
      listed_arcs: [...state.traversal.listedArcs],
      expanded_arcs: [...state.traversal.expandedArcs],
      read_scenes: [...state.traversal.readScenes],
      raw_selected_nodes: rawWanted,
      selected_nodes: selectedNodes,
      selected_arcs: selectedArcs,
      fallback_hits: [...state.fallbackHits.keys()],
    });

    if (explicitlySkipped) {
      return {
        ok: true,
        corpus_id: corpusId,
        corpus_name: corpusConfig.name,
        max_order: maxOrder,
        used_fallback: false,
        skip: true,
        reason: String(parsed?.reason || '无需或在当前语料库中未检索到对应记忆'),
        took_ms,
        turns,
        trace,
        steps,
        prompts,
        raw_answer: String(rawAnswer || ''),
        traversal: makeTraversal([], [], []),
        usage,
        timeline_note: '',
        guide: '',
        outlines: [],
        scenes: [],
        chunks: [],
        profiles: [],
        relations: [],
      };
    }

    const hydrateScene = (id) => {
      const item = Object.prototype.hasOwnProperty.call(textsData, id) ? textsData[id] : null;
      if (!item) return null;
      const hasMeta = sceneMetaMap.has(id);
      const sm = hasMeta ? sceneMetaMap.get(id) : {};
      const scOrder = sm.effective_order ?? null;
      if ((maxOrder !== null && !hasMeta) || !isOrderAllowed(scOrder, maxOrder)) return null;
      const cleanText = stripMarkup(item.text);
      return {
        node_id: id,
        arc_id: item.arc_id,
        arc_title: item.arc_title || sm.arc_title || '',
        series: sm.arc_series || '',
        category: sm.arc_category || '',
        group: item.group,
        title: sm.title || item.group_title || '',
        order: scOrder,
        tone_tags: sm.effective_tones || [],
        chars: cleanText.length,
        characters: sm.arc_characters || [],
        text: cleanText,
      };
    };

    const wantedNodes = Array.isArray(parsed?.selected_nodes)
      ? parsed.selected_nodes.map(normalizeNodeId).filter(Boolean)
      : [];
    const orderedScenes = [];
    const pickedIds = new Set();

    for (const id of wantedNodes) {
      if (pickedIds.has(id)) continue;
      const sc = state.readScenes.get(id) || hydrateScene(id);
      if (sc && isOrderAllowed(sc.order, maxOrder)) {
        orderedScenes.push(sc);
        pickedIds.add(id);
      }
    }
    if (!wantedNodes.length) {
      for (const [id, sc] of state.readScenes.entries()) {
        if (orderedScenes.length >= maxScenes) break;
        if (!pickedIds.has(id) && isOrderAllowed(sc.order, maxOrder)) {
          orderedScenes.push(sc);
          pickedIds.add(id);
        }
      }
    }

    let charBudget = maxChars && Number(maxChars) > 0 ? Number(maxChars) : Infinity;
    const finalScenes = [];
    for (const sc of orderedScenes.slice(0, maxScenes)) {
      if (finalScenes.length > 0 && Number.isFinite(charBudget) && charBudget <= 400) break;
      let txt = sc.text;
      if (Number.isFinite(charBudget) && txt.length > charBudget) {
        const cut = txt.slice(0, charBudget);
        const lastNl = cut.lastIndexOf('\n');
        txt = (lastNl > 400 ? cut.slice(0, lastNl) : cut) + '\n…（后文略）';
      }
      if (Number.isFinite(charBudget)) charBudget -= txt.length;
      let present = null;
      if (pov) {
        const povTerms = grepEngine
          .expandAliases(pov)
          .map((t) => String(t || '').toLowerCase())
          .filter(Boolean);
        const lowText = String(sc.text || '').toLowerCase();
        const chars = Array.isArray(sc.characters) ? sc.characters : [];
        present = povTerms.some(
          (term) => lowText.includes(term) || chars.some((c) => String(c || '').toLowerCase().includes(term)),
        );
      }
      finalScenes.push({
        node_id: sc.node_id,
        arc_id: sc.arc_id,
        arc_title: sc.arc_title,
        series: sc.series || '',
        category: sc.category,
        group: sc.group,
        title: sc.title,
        order: sc.order ?? null,
        tone_tags: sc.tone_tags || [],
        chars: txt.length,
        present,
        text: txt,
      });
    }

    const wantedChunks = Array.isArray(parsed?.selected_chunks) ? parsed.selected_chunks.map(String) : [];
    const finalChunks = [];
    const pickedChunkIds = new Set();
    if (fallbackSearchFn) {
      for (const id of wantedChunks) {
        if (state.fallbackHits.has(id) && !pickedChunkIds.has(id)) {
          finalChunks.push(state.fallbackHits.get(id));
          pickedChunkIds.add(id);
        }
      }
      for (const [id, ch] of state.fallbackHits.entries()) {
        if (finalChunks.length >= 4) break;
        if (!pickedChunkIds.has(id)) {
          finalChunks.push(ch);
          pickedChunkIds.add(id);
        }
      }
    }

    const guide =
      parsed && typeof parsed.guide === 'string'
        ? parsed.guide.trim()
        : String(rawAnswer || '').replace(/```[\s\S]*?```/g, '').trim().slice(0, 600);
    const timeline_note =
      parsed && typeof parsed.timeline_note === 'string' ? parsed.timeline_note.trim() : '';
    const outlines = buildArcOutlines(Array.isArray(parsed?.selected_arcs) ? parsed.selected_arcs : [], maxOrder, {
      readSceneIds: state.traversal.readScenes,
      selectedNodeIds: finalScenes.map((s) => s.node_id),
      guide,
    });
    const usedFallback = finalChunks.length > 0 || state.fallbackHits.size > 0;

    if (!finalScenes.length && !finalChunks.length && !outlines.length && !guide) {
      return {
        ok: true,
        corpus_id: corpusId,
        corpus_name: corpusConfig.name,
        max_order: maxOrder,
        used_fallback: usedFallback,
        skip: true,
        reason: '未在当前语料库与允许进度范围内检索到可直接对应的过往片段',
        took_ms,
        turns,
        trace,
        steps,
        prompts,
        raw_answer: String(rawAnswer || ''),
        traversal: makeTraversal([], wantedNodes, []),
        usage,
        timeline_note: '',
        guide: '',
        outlines: [],
        scenes: [],
        chunks: [],
        profiles: [],
        relations: [],
      };
    }

    let savedMemory = null;
    const forcedFinal = Array.isArray(steps) && steps.some((s) => s.kind === 'final_forced');
    if (finalScenes.length > 0 && state.disableMemoryWrite !== true) {
      try {
        const candidate = deriveNoteFromSearch({
          parsedMemoryNote: parsed?.memory_note,
          guide,
          scenes: finalScenes,
          outlines: outlines.map((o) => ({ ...o, order: arcMap.get(o.arc_id)?.order ?? null })),
          forcedFinal,
        });
        if (candidate && fs.existsSync(corpusDir)) {
          // Only reinforce co-access links with matched notes the agent actually read via read_scene
          const usedMatchedIds = (state.matchedNotes || [])
            .filter((n) => (n.refs || []).some((r) => state.traversal.readScenes.has(r.node_id)))
            .map((n) => n.id);
          const diskNotes = loadLibrarianMemory(corpusDir);
          const res = recordLibrarianNote(diskNotes, candidate, {
            matchedIds: usedMatchedIds,
          });
          librarianNotes = saveLibrarianMemory(corpusDir, res.notes);
          savedMemory = res.saved;
        }
      } catch (_) {}
    }

    return {
      ok: true,
      corpus_id: corpusId,
      corpus_name: corpusConfig.name,
      max_order: maxOrder,
      used_fallback: usedFallback,
      skip: false,
      reason: '',
      took_ms,
      turns,
      trace,
      steps,
      prompts,
      raw_answer: String(rawAnswer || ''),
      traversal: makeTraversal(
        finalScenes.map((s) => s.node_id),
        wantedNodes,
        outlines.map((o) => o.arc_id)
      ),
      usage,
      timeline_note,
      guide,
      outlines,
      scenes: finalScenes,
      chunks: finalChunks,
      profiles: [],
      relations: [],
      librarian_memory: {
        matched: (state.matchedNotes || []).map((n) => ({ id: n.id, topic: n.topic, hits: n.hits, score: n._score })),
        saved: savedMemory,
      },
    };
  }

  function getSceneText(nodeId, { maxOrder: rawMaxOrder } = {}) {
    const id = String(nodeId || '').trim();
    const item = Object.prototype.hasOwnProperty.call(textsData, id) ? textsData[id] : null;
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

  async function searchLowCost(payload, effectiveCfg, { t0, maxOrder, maxScenes, pov, visibleArcs, retrieval, prompts }) {
    const query = String(payload.query || '').trim();
    const recentChat = Array.isArray(payload.recentChat) ? payload.recentChat : [];
    const sessionRecall = Array.isArray(payload.sessionRecall) ? payload.sessionRecall : [];
    const onDemand = String(payload.onDemand || '').trim();
    const trace = [];
    const steps = [];

    const { obiPool, obiById, visibleArcScenes } = buildVisibleObiPool(visibleArcs, retrieval);

    const primaryQuery = onDemand || query;
    const recentSnippet = recentChat
      .slice(-3)
      .map((m) => cleanRecentMessageText(m?.text || m?.mes || m?.content || ''))
      .filter(Boolean)
      .join('\n');
    const queryContext = [primaryQuery, recentSnippet.slice(0, 300)].filter(Boolean).join('\n');
    const matchedNotes = matchLibrarianNotes(librarianNotes, queryContext, {
      expandAliases: grepEngine.expandAliases,
      maxOrder,
      limit: 5,
    });

    const bm25fIdx = getBm25fIndex(retrieval);
    const signals = bm25fIdx.extractQuerySignals(primaryQuery, recentSnippet.slice(0, 360), {
      expandAliases: grepEngine.expandAliases,
    });

    // Route 1: Domain-Trie BM25F
    const bm25Hits = signals.bm25Groups.length
      ? bm25fIdx.searchGroups(signals.bm25Groups, { allowedIds: obiById, limit: 60 })
      : bm25fIdx.search(primaryQuery, { allowedIds: obiById, limit: 60 });

    // Route 2: High-SNR Full-Text Grep Cross-Fire
    const { grepHits, grepHitMap, ranGrepQueries } = runGrepCrossFire(signals, obiById, maxOrder, {
      defaultLimit: 14,
      cameoBoost: true,
    });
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
    const bm25Weight = hasLexicalAnchor ? 1.2 : 1.0;

    const { hasRerankCfg } = getRerankConfig(effectiveCfg);
    const distinctSeriesCount = new Set(obiPool.map((x) => x.series).filter(Boolean)).size;
    const fused = retrieval.rrfFuseLists(
      [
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

    const rerankEntities = [
      ...signals.canonicalEntities,
      ...(signals.needsCoref ? signals.recentEntities.map((e) => e.canon) : []),
    ];
    const rerankQuery = [
      signals.vectorProbes[0]?.text || primaryQuery,
      rerankEntities.length ? `相关人物:${[...new Set(rerankEntities)].slice(0, 6).join('、')}` : '',
    ].filter(Boolean).join('\n');

    let rankedFused = [];
    let rerankStatus = 'off';
    const fastEngine = typeof retrieval.resolveFastEngine === 'function' ? retrieval.resolveFastEngine(effectiveCfg) : 'legacy';
    const lowCostCtxHint = recentChat
      .slice(-2)
      .map((m) => cleanRecentMessageText(m?.text || m?.mes || m?.content || '').slice(0, 140))
      .filter(Boolean)
      .join(' | ');
    if (fastEngine === 'hybrid' && typeof retrieval.runHybridRerankDecisionSearch === 'function') {
      try {
        const fastGrep = [
          ...grepHits.map((g) => ({ node_id: g.node_id, score: g.score || 1, snippet: grepHitMap.get(g.node_id)?.snippet || '' })),
          ...memHits.map((m) => ({ node_id: m.node_id, score: 1.5, snippet: '' })),
        ];
        const fastRes = await retrieval.runHybridRerankDecisionSearch(primaryQuery, visibleArcs, {
          rerankBase: effectiveCfg.rerankBase,
          rerankKey: effectiveCfg.rerankKey,
          rerankModel: effectiveCfg.rerankModel,
          decisionKeys: effectiveCfg.decisionKeys || effectiveCfg.decisionKey,
          decisionBase: effectiveCfg.decisionBase,
          decisionModel: effectiveCfg.decisionModel,
          aliases: corpusConfig.aliases || [],
          grepHits: fastGrep,
          bm25Hits,
          retrievalLimits: effectiveCfg.retrievalLimits,
          contextHint: lowCostCtxHint,
          limit: 22,
        });
        if (fastRes.candidates.length) {
          rankedFused = fastRes.candidates.map((c) => ({
            node_id: c.node_id,
            rrfScore: c._score || 0,
            rerankScore: c._score ?? null,
            sources: c._rrf?.sources || ['rerank', 'decision'],
            multidim: c._multidim || c._rrf?.multidim || null,
          }));
          rerankStatus = `ok:${fastRes.rerankStatus}`;
        }
      } catch (e) {
        rerankStatus = `fallback:${String(e?.message || 'hybrid_err').slice(0, 60)}`;
      }
    } else if (fastEngine === 'decision' && typeof retrieval.runDecisionPoolSearch === 'function') {
      try {
        const fastGrep = [
          ...grepHits.map((g) => ({ node_id: g.node_id, score: g.score || 1, snippet: grepHitMap.get(g.node_id)?.snippet || '' })),
          ...memHits.map((m) => ({ node_id: m.node_id, score: 1.5, snippet: '' })),
        ];
        const fastRes = await retrieval.runDecisionPoolSearch(primaryQuery, visibleArcs, {
          decisionKeys: effectiveCfg.decisionKeys || effectiveCfg.decisionKey,
          decisionBase: effectiveCfg.decisionBase,
          decisionModel: effectiveCfg.decisionModel,
          aliases: corpusConfig.aliases || [],
          grepHits: fastGrep,
          bm25Hits,
          retrievalLimits: effectiveCfg.retrievalLimits,
          limit: 22,
        });
        if (fastRes.candidates.length) {
          rankedFused = fastRes.candidates.map((c) => ({
            node_id: c.node_id,
            rrfScore: c._score || 0,
            rerankScore: c._score ?? null,
            sources: c._rrf?.sources || ['decision'],
          }));
          rerankStatus = `ok:${fastRes.rerankStatus}`;
        }
      } catch (e) {
        rerankStatus = `fallback:${String(e?.message || 'decision_err').slice(0, 60)}`;
      }
    } else if (fastEngine === 'chunked-rerank' && typeof retrieval.runChunkedRerankSearch === 'function') {
      try {
        const fastGrep = [
          ...grepHits.map((g) => ({ node_id: g.node_id, score: g.score || 1, snippet: grepHitMap.get(g.node_id)?.snippet || '' })),
          ...memHits.map((m) => ({ node_id: m.node_id, score: 1.5, snippet: '' })),
        ];
        const fastRes = await retrieval.runChunkedRerankSearch(primaryQuery, visibleArcs, {
          rerankBase: effectiveCfg.rerankBase,
          rerankKey: effectiveCfg.rerankKey,
          rerankModel: effectiveCfg.rerankModel,
          aliases: corpusConfig.aliases || [],
          grepHits: fastGrep,
          bm25Hits,
          retrievalLimits: effectiveCfg.retrievalLimits,
          limit: 22,
        });
        if (fastRes.candidates.length) {
          rankedFused = fastRes.candidates.map((c) => ({
            node_id: c.node_id,
            rrfScore: c._score || 0,
            rerankScore: c._score ?? null,
            sources: c._rrf?.sources || ['rerank'],
          }));
          rerankStatus = `ok:${fastRes.rerankStatus}`;
        }
      } catch (e) {
        rerankStatus = `fallback:${String(e?.message || 'chunked_err').slice(0, 60)}`;
      }
    }
    if (!rankedFused.length) {
      const rrOut = await runOptionalRerank(
        rerankQuery,
        fused,
        obiById,
        effectiveCfg,
        retrieval,
        { minFused: 4, cap: 22 }
      );
      rankedFused = rrOut.ranked;
      rerankStatus = rrOut.rerankStatus;
    }

    // Continuity Expansion: attach up to 2 immediate ±1 neighbor scenes of Top-2 core hits
    const candidates = rankedFused
      .map((f) => ({ ...obiById.get(f.node_id), _rrf: f, _grep: grepHitMap.get(f.node_id) || null }))
      .filter((x) => x && x.node_id);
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

    const prefilterPreview =
      `候选书腰 ${candidates.length} 条（BM25F ${bm25Hits.length} / 正文grep ${grepHits.length} / Rerank ${rerankStatus} / 手账 ${memHits.length}${neighborsAdded ? ` / 邻幕 +${neighborsAdded}` : ''}）:\n` +
      candidates.slice(0, 8).map((c) => `- [${c.node_id}] ${c.arc_title} · ${c.title}`).join('\n');
    trace.push({
      turn: 0,
      tool: 'low_cost_prefilter',
      args: { rerankStatus, bm25Hits: bm25Hits.length, grepHits: grepHits.length, memHits: memHits.length, neighborsAdded, grepQueries: ranGrepQueries },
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
        args: { rerankStatus, bm25Hits: bm25Hits.length, grepHits: grepHits.length, memHits: memHits.length, neighborsAdded },
        summary: `交火预筛：BM25F(${bm25Hits.length}) + 正文(${grepHits.length})${rerankStatus !== 'off' ? ` + Rerank(${rerankStatus})` : ''} → ${candidates.length}条书腰`,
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
        used_fallback: false,
        skip: true,
        reason: '无匹配候选目录',
        took_ms: Date.now() - t0,
        turns: 0,
        trace,
        steps,
        prompts: { system: '', user: '' },
        raw_answer: '',
        traversal: {
          listed_arcs: [],
          expanded_arcs: [],
          read_scenes: [],
          raw_selected_nodes: [],
          selected_nodes: [],
          selected_arcs: [],
          fallback_hits: [],
        },
        usage: { prompt: 0, completion: 0 },
        timeline_note: '',
        guide: '',
        outlines: [],
        scenes: [],
        chunks: [],
        profiles: [],
        relations: [],
        librarian_memory: {
          matched: matchedNotes.map((n) => ({ id: n.id, topic: n.topic, hits: n.hits })),
          saved: null,
        },
      };
    }

    const feedFullText = Boolean(effectiveCfg?.retrievalLimits?.lowCostFullText);
    const sourceLabelMap = { bm25: '词法', grep: '正文', memory: '手账', neighbor: '邻幕脉络', rerank: '精排', decision: '决策' };
    const candBlock = candidates
      .map((c, idx) => {
        const tags = (c._rrf?.sources || []).map((s) => (s === 'rerank' && typeof c._rrf?.rerankScore === 'number' ? `精排${c._rrf.rerankScore.toFixed(2)}` : (sourceLabelMap[s] || s)));
        const mdTag = typeof retrieval?.formatMultidimTag === 'function'
          ? retrieval.formatMultidimTag(c._rrf?.multidim)
          : '';
        if (mdTag) tags.unshift(mdTag);
        if (c._grep?.cameo) tags.push('客串');
        const tagStr = tags.length ? `[${tags.join('+')}]` : '';
        const head = `${idx + 1}. [${c.node_id}]${c.order ? `(序${c.order})` : ''}${tagStr} ${c.text}`;
        if (feedFullText) {
          const rawEntry = Object.prototype.hasOwnProperty.call(textsData, c.node_id) ? textsData[c.node_id] : null;
          const body = stripMarkup(typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '')).trim();
          return body ? `${head}\n${body}` : head;
        }
        const snip = c._grep?.snippet ? `\n   ↳ 正文线索: ${c._grep.snippet.slice(0, 120)}` : '';
        return head + snip;
      })
      .join(feedFullText ? '\n\n' : '\n');
    const recentBlock = recentChat
      .slice(-5)
      .map((m) => {
        const txt = cleanRecentMessageText(m?.text || m?.mes || m?.content || '').slice(0, 240);
        return txt ? `${m.role === 'user' ? '用户' : (m.name || '角色')}: ${txt}` : '';
      })
      .filter(Boolean)
      .join('\n');
    const librarianHints = formatLibrarianHints(matchedNotes);
    const normRecall = normalizeSessionRecall(sessionRecall);
    const sysPrompt = prompts.buildLowCostSystemPrompt({
      corpusConfig,
      queryContext,
      canonicalEntities: signals.canonicalEntities || [],
      maxScenes,
      pov,
      fastEngine,
      fullText: feedFullText,
      customRetrievalPrompt: effectiveCfg.customRetrievalPrompt || payload.customRetrievalPrompt || '',
    });
    const userPrompt =
      (normRecall.length ? `【本局记忆召回】（本局已发生的事，不是原作内容；只用于理解指代）\n${normRecall.join('\n')}\n\n` : '') +
      (librarianHints ? `${librarianHints}\n\n` : '') +
      (recentBlock ? `【近期对话】（仅用于理解上下文指代，不要把前几轮旧话题当成检索目标）\n${recentBlock}\n\n` : '') +
      `【本轮用户输入】\n${query || onDemand}\n\n` +
      `【${feedFullText ? '候选完整原文' : '候选目录书腰'}（仅可从中挑选 node_id）】\n${candBlock}`;

    const tReq = Date.now();
    const res = await callChat({
      base: effectiveCfg.chatBase,
      key: effectiveCfg.chatKey,
      model: effectiveCfg.chatModel,
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: userPrompt },
      ],
      tools: undefined,
      maxTokens: effectiveCfg.maxTokens,
      temperature: effectiveCfg.temperature,
      reasoningEffort: effectiveCfg.reasoningEffort ?? effectiveCfg.reasoning_effort,
      stream: effectiveCfg.llmStream !== false,
    });
    const reqMs = Date.now() - tReq;

    const msg = res?.choices?.[0]?.message || res?.message || {};
    const rawAnswer = String(msg.content || '').trim();
    const reasoning = String(msg.reasoning_content || msg.reasoning || '').trim();
    const promptTokens = Number(res?.usage?.prompt_tokens) || 0;
    const completionTokens = Number(res?.usage?.completion_tokens) || 0;
    steps.push({
      turn: 1,
      kind: 'final',
      llm_ms: reqMs,
      tool_ms: 0,
      usage: { prompt: promptTokens, completion: completionTokens },
      reasoning,
      calls: [],
    });

    const parsed = extractJsonObject(rawAnswer) || {};
    const allowedIds = new Set(candidates.map((c) => c.node_id));
    const pickedIds = Array.isArray(parsed.scene_node_ids)
      ? [...new Set(parsed.scene_node_ids.map((x) => normalizeNodeId(x)).filter((id) => allowedIds.has(id)))].slice(0, maxScenes)
      : [];
    const pickedSet = new Set(pickedIds);
    const outlineIds = Array.isArray(parsed.outline_node_ids)
      ? [...new Set(parsed.outline_node_ids.map((x) => normalizeNodeId(x)).filter((id) => allowedIds.has(id) && !pickedSet.has(id)))].slice(0, 8)
      : [];
    const shouldSkip = Boolean(parsed.skip) || (pickedIds.length === 0 && outlineIds.length === 0);

    const finalScenes = [];
    const finalOutlines = [];
    if (!shouldSkip) {
      for (const nid of pickedIds) {
        const sc = getSceneText(nid, { maxOrder });
        if (sc && !sc.blocked) finalScenes.push(sc);
      }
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
            order: arcObj.order ?? null,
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
          series: o.category,
          category: o.category,
          order: o.order,
          scene_count: o.lines.length,
          description: o.description,
          outline_text: o.lines.join('\n'),
        });
      }
    }

    const guide = shouldSkip ? '' : String(parsed.guide || '').trim();
    const reason = shouldSkip ? String(parsed.reason || '本轮无需翻查原著').trim() : '';

    let savedMemory = null;
    if (finalScenes.length > 0 && payload.disableMemoryWrite !== true) {
      try {
        const candidate = deriveNoteFromSearch({
          parsedMemoryNote: parsed?.memory_note,
          guide,
          scenes: finalScenes,
          outlines: finalOutlines,
          forcedFinal: false,
        });
        if (candidate && fs.existsSync(corpusDir)) {
          const readSet = new Set(finalScenes.map((s) => s.node_id));
          const usedMatchedIds = matchedNotes
            .filter((n) => (n.refs || []).some((r) => readSet.has(r.node_id)))
            .map((n) => n.id);
          const diskNotes = loadLibrarianMemory(corpusDir);
          const memRes = recordLibrarianNote(diskNotes, candidate, { matchedIds: usedMatchedIds });
          librarianNotes = saveLibrarianMemory(corpusDir, memRes.notes);
          savedMemory = memRes.saved;
        }
      } catch (_) {}
    }

    const isSkipped = !finalScenes.length && !finalOutlines.length && !guide;
    return {
      ok: true,
      corpus_id: corpusId,
      corpus_name: corpusConfig.name,
      retrieval_mode: 'low-cost',
      max_order: maxOrder,
      used_fallback: false,
      skip: isSkipped,
      reason: isSkipped ? (reason || '无命中片段') : '',
      took_ms: Date.now() - t0,
      turns: 1,
      trace,
      steps,
      prompts: { system: sysPrompt, user: userPrompt },
      raw_answer: rawAnswer,
      traversal: {
        listed_arcs: [...new Set(candidates.map((c) => c.arc_id).filter(Boolean))],
        expanded_arcs: [...new Set([...finalScenes, ...finalOutlines].map((s) => s.arc_id).filter(Boolean))],
        read_scenes: finalScenes.map((s) => s.node_id),
        raw_selected_nodes: [...pickedIds, ...outlineIds],
        selected_nodes: [...new Set([...finalScenes.map((s) => s.node_id), ...outlineIds])],
        selected_arcs: finalOutlines.map((o) => o.arc_id),
        fallback_hits: [],
        greps: grepQueryTerms ? [grepQueryTerms] : [],
      },
      usage: { prompt: promptTokens, completion: completionTokens },
      timeline_note: '',
      guide,
      outlines: finalOutlines,
      scenes: finalScenes,
      chunks: [],
      profiles: [],
      relations: [],
      librarian_memory: {
        matched: matchedNotes.map((n) => ({ id: n.id, topic: n.topic, hits: n.hits })),
        saved: savedMemory,
      },
    };
  }

  async function search(payload, effectiveCfg) {
    const t0 = Date.now();
    const query = String(payload.query || '').trim();
    const onDemand = String(payload.onDemand || '').trim();
    const recentChat = Array.isArray(payload.recentChat) ? payload.recentChat : [];
    const sceneAnchor = payload.sceneAnchor || {};
    const pov = String(sceneAnchor.pov || payload.pov || '').trim();
    const maxTurns = Math.min(Math.max(Number(payload.maxTurns) || 8, 2), 12);
    const rawMaxScenes = payload.maxScenes;
    const maxScenes =
      rawMaxScenes === undefined || rawMaxScenes === null || Number(rawMaxScenes) === 0
        ? 10
        : Math.min(Math.max(Math.round(Number(rawMaxScenes)) || 10, 1), 12);
    const rawMaxChars = Number(payload.maxChars);
    const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars > 0 ? Math.round(rawMaxChars) : null;
    const maxOrder = resolveMaxOrder(payload.maxOrder);

    if (!query && !onDemand && !recentChat.length) {
      throw new Error('empty query and recentChat');
    }
    if (!effectiveCfg?.chatBase || !effectiveCfg?.chatKey) {
      throw new Error('chatBase or chatKey not configured');
    }

    const { retrieval, prompts } = await loadSharedEngine();
    const visibleArcs = getVisibleArcs(maxOrder);
    const retrievalMode = String(payload.retrievalMode || effectiveCfg?.retrievalMode || 'agent').trim().toLowerCase();
    if (retrievalMode === 'low-cost') {
      return searchLowCost(payload, effectiveCfg, { t0, maxOrder, maxScenes, pov, visibleArcs, retrieval, prompts });
    }
    const hasFallback = typeof fallbackSearchFn === 'function';
    const hasSeriesTool = seriesList.length >= 2;
    const activeFastEngine = typeof retrieval.resolveFastEngine === 'function' ? retrieval.resolveFastEngine(effectiveCfg) : 'legacy';
    const tools = prompts.buildAgentTools({
      corpusName: corpusConfig.name,
      categories,
      seriesList,
      toneTags,
      hasSeriesTool,
      hasFallback,
      fastEngine: activeFastEngine,
      retrievalLimits: effectiveCfg.retrievalLimits,
    });

    const queryContext = [query, onDemand, pov, ...recentChat.slice(-6).map((m) => String(m?.text || ''))]
      .filter(Boolean)
      .join('\n');

    // Exclude pov from memory matching so POV character name never cross-triggers unrelated notes
    const memoryQueryContext = [query, onDemand, ...recentChat.slice(-2).map((m) => String(m?.text || ''))]
      .filter(Boolean)
      .join('\n');

    const matchedNotes = matchLibrarianNotes(librarianNotes, memoryQueryContext, {
      expandAliases: grepEngine.expandAliases,
      maxOrder,
      limit: 5,
    });
    const librarianHints = formatLibrarianHints(matchedNotes);

    const sysPrompt = prompts.buildAgentSystemPrompt({
      corpusConfig,
      stats,
      categories,
      toneTags,
      onDemand: Boolean(onDemand),
      maxScenes,
      maxChars,
      maxOrder,
      hasSeriesTool,
      hasFallback,
      visibleArcsCount: visibleArcs.length,
      queryContext,
      fastEngine: activeFastEngine,
      retrievalLimits: effectiveCfg.retrievalLimits,
      customRetrievalPrompt: effectiveCfg.customRetrievalPrompt || payload.customRetrievalPrompt || '',
    });

    const userPrompt = buildUserMessage({
      query,
      recentChat,
      sceneAnchor: { ...sceneAnchor, pov },
      sessionRecall: payload.sessionRecall,
      librarianHints,
      onDemand,
      corpusConfig,
      maxOrder,
    });

    const messages = [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: userPrompt },
    ];

    const state = {
      maxOrder,
      retrieval,
      matchedNotes,
      disableMemoryWrite: Boolean(payload.disableMemoryWrite),
      readScenes: new Map(),
      fallbackHits: new Map(),
      traversal: {
        listedArcs: new Set(),
        expandedArcs: new Set(),
        readScenes: new Set(),
      },
    };
    const trace = [];
    const steps = [];
    const usage = { prompt: 0, completion: 0 };

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (turn === maxTurns && turn > 1) {
        messages.push({
          role: 'user',
          content: '已到达最后一轮，请立即停止调用工具，基于已读原文先输出短 JSON（含 selected_nodes），再在 <guide>...</guide> 标签中写出完整导读。',
        });
      }
      const tReq = Date.now();
      const resp = await callChat({
        base: effectiveCfg.chatBase,
        key: effectiveCfg.chatKey,
        model: effectiveCfg.chatModel,
        messages,
        tools,
        toolChoice: turn < maxTurns ? 'auto' : 'none',
        maxTokens: effectiveCfg.maxTokens,
        temperature: effectiveCfg.temperature,
        reasoningEffort: effectiveCfg.reasoningEffort ?? effectiveCfg.reasoning_effort,
        stream: effectiveCfg.llmStream !== false,
      });
      const reqMs = Date.now() - tReq;
      const u = resp.usage || {};
      usage.prompt += u.prompt_tokens || 0;
      usage.completion += u.completion_tokens || 0;

      const msg = resp?.choices?.[0]?.message;
      if (!msg) throw new Error('empty LLM choice');
      messages.push(msg);
      const reasoning = String(msg.reasoning_content || msg.reasoning || '').trim();

      const tcs = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (!tcs.length) {
        steps.push({
          turn,
          kind: 'final',
          llm_ms: reqMs,
          tool_ms: 0,
          usage: { prompt: u.prompt_tokens || 0, completion: u.completion_tokens || 0 },
          reasoning,
          calls: [],
        });
        return buildResponse({
          t0,
          turns: turn,
          trace,
          steps,
          usage,
          prompts: { system: sysPrompt, user: userPrompt },
          rawAnswer: msg.content || '',
          state,
          maxScenes,
          maxChars,
          maxOrder,
          pov,
          query: onDemand || query,
        });
      }

      const tTool0 = Date.now();
      const callsLog = [];
      const stepCalls = [];
      for (const tc of tcs) {
        const fnName = tc?.function?.name || '';
        let args = {};
        try {
          args = JSON.parse(tc?.function?.arguments || '{}');
        } catch (_) {}
        callsLog.push(`${fnName}(${JSON.stringify(args)})`);
        const res = await execTool(fnName, args, state, effectiveCfg);
        const toolResult = typeof res === 'string' ? res : res.text;
        const meta = typeof res === 'object' && res ? res.meta || {} : {};
        stepCalls.push({
          name: fnName,
          args,
          summary: meta.summary || `${toolResult.length} chars`,
          meta,
          result_chars: toolResult.length,
          result_preview: toolResult.slice(0, 1200),
        });
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolResult,
        });
      }
      const toolMs = Date.now() - tTool0;
      trace.push(`T${turn}(llm=${reqMs}ms, tool=${toolMs}ms): ${callsLog.join(' ; ')}`);
      steps.push({
        turn,
        kind: 'tools',
        llm_ms: reqMs,
        tool_ms: toolMs,
        usage: { prompt: u.prompt_tokens || 0, completion: u.completion_tokens || 0 },
        reasoning,
        calls: stepCalls,
      });
    }

    messages.push({
      role: 'user',
      content:
        '已达到最大工具轮次，请立即停止调用工具，先输出最终短 JSON 对象（含 selected_nodes，未查到则 {"skip":true,"reason":"..."}），再在 <guide>...</guide> 标签中写出完整导读。',
    });
    const tFinal = Date.now();
    const finalResp = await callChat({
      base: effectiveCfg.chatBase,
      key: effectiveCfg.chatKey,
      model: effectiveCfg.chatModel,
      messages,
      tools,
      toolChoice: 'none',
      maxTokens: effectiveCfg.maxTokens,
      temperature: effectiveCfg.temperature,
      reasoningEffort: effectiveCfg.reasoningEffort ?? effectiveCfg.reasoning_effort,
      stream: effectiveCfg.llmStream !== false,
    });
    const finalMs = Date.now() - tFinal;
    const fu = finalResp.usage || {};
    usage.prompt += fu.prompt_tokens || 0;
    usage.completion += fu.completion_tokens || 0;
    const fMsg = finalResp?.choices?.[0]?.message;
    const fReasoning = String(fMsg?.reasoning_content || fMsg?.reasoning || '').trim();
    steps.push({
      turn: maxTurns + 1,
      kind: 'final_forced',
      llm_ms: finalMs,
      tool_ms: 0,
      usage: { prompt: fu.prompt_tokens || 0, completion: fu.completion_tokens || 0 },
      reasoning: fReasoning,
      calls: [],
    });

    return buildResponse({
      t0,
      turns: maxTurns + 1,
      trace,
      steps,
      usage,
      prompts: { system: sysPrompt, user: userPrompt },
      rawAnswer: fMsg?.content || '',
      state,
      maxScenes,
      maxChars,
      maxOrder,
      pov,
      query: onDemand || query,
    });
  }

  return {
    loaded: true,
    corpusId,
    corpusConfig,
    stats,
    categories,
    seriesList,
    toneTags,
    getTreeIndex({ maxOrder: rawMaxOrder } = {}) {
      const maxOrder = resolveMaxOrder(rawMaxOrder);
      const visible = getVisibleArcs(maxOrder);
      const arcs = visible.map(({ arc, scenes }) => ({
        ...arc,
        scenes,
      }));
      const visScenesCount = arcs.reduce((acc, a) => acc + (a.scenes || []).length, 0);
      const visChars = arcs.reduce(
        (acc, a) => acc + (a.scenes || []).reduce((sAcc, s) => sAcc + (Number(s.chars) || 0), 0),
        0
      );
      const series = computeSeriesOverview(visible, maxOrder);
      let visibleSeriesSummaries = seriesSummaries;
      if (maxOrder !== null) {
        const visibleSeriesSet = new Set(series.map((s) => s.series));
        const hiddenSeriesSet = getHiddenSeriesSet(maxOrder);
        visibleSeriesSummaries = {};
        for (const [k, v] of Object.entries(seriesSummaries)) {
          if (visibleSeriesSet.has(k) && !hiddenSeriesSet.has(k)) {
            visibleSeriesSummaries[k] = v;
          }
        }
      }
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
                arcs: arcs.length,
                scenes: visScenesCount,
                total_chars: visChars,
                max_order: stats.max_order,
                llm_scenes: stats.llm_scenes,
                llm_arcs: stats.llm_arcs,
              }
            : stats,
        categories,
        series,
        series_summaries: visibleSeriesSummaries,
        tone_tags: toneTags,
        arcs,
        aliases: corpusConfig.aliases || [],
        corpus: {
          id: corpusId,
          name: corpusConfig.name,
          description: corpusConfig.description,
          spoiler_gate: corpusConfig.spoiler_gate,
          ui: corpusConfig.ui,
        },
      };
    },
    getSceneText,
    getAliases() {
      return corpusConfig.aliases || [];
    },
    getLibrarianMemory() {
      return librarianNotes;
    },
    updateLibrarianMemory(actionPayload) {
      if (!fs.existsSync(corpusDir)) {
        throw new Error(`Corpus directory does not exist: ${corpusDir}`);
      }
      const diskNotes = loadLibrarianMemory(corpusDir);
      const res = applyMemoryAction(diskNotes, actionPayload);
      librarianNotes = saveLibrarianMemory(corpusDir, res.notes);
      return { notes: librarianNotes, changed: res.changed, note: res.note || null };
    },
    grepScenes,
    search,
  };
}

module.exports = { createTreeAgent, resolveCorpusFiles };
