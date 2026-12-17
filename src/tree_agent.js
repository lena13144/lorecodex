'use strict';

const fs = require('fs');
const path = require('path');
const { stripMarkup, normalizeOrder, isOrderAllowed, formatCharCount } = require('./utils');
const { createGrepEngine } = require('./grep_engine');
const { loadSharedEngine } = require('./engine_bridge');
const { normalizeCorpusConfig, buildUserMessage } = require('./prompt_builder');
const { loadLibrarianMemory, saveLibrarianMemory, applyMemoryAction } = require('./librarian_memory');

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
    async getCharacterTimeline() {
      return { text: '语料未加载。', totalArcs: 0, totalScenes: 0, aliasesUsed: [], arcIds: [], nodeIds: [], took_ms: 0 };
    },
    async crossfireSearch() {
      return { took_ms: 0, candidates: [], rerankStatus: 'off', bm25Hits: 0, grepHits: 0 };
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
  const stats = {
    arcs: arcMap.size,
    scenes: sceneMetaMap.size,
    total_chars: indexData.stats?.total_chars || totalChars,
    max_order: maxOrderAvailable,
    llm_scenes: explicitLlmScenes !== null ? explicitLlmScenes : (explicitLlmArcs === 0 ? 0 : summarizedScenes),
    llm_arcs: explicitLlmArcs !== null ? explicitLlmArcs : (explicitLlmScenes === 0 ? 0 : summarizedArcs),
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

  let coreAgentPromise = null;
  async function getSharedCoreAgent() {
    if (!coreAgentPromise) {
      coreAgentPromise = loadSharedEngine()
        .then(({ treeAgent }) =>
          treeAgent.createTreeAgentCore(
            {
              id: corpusId,
              config: corpusConfig,
              indexData,
              textsData,
              librarianMemory: librarianNotes,
            },
            {
              corpusConfig,
              getHardCap: () => process.env.LORECODEX_MAX_ORDER_CAP,
              grepEngine,
              buildUserMessage,
              fallbackSearchFn,
              allowProseGuideFallback: true,
              validateSearchPayload: (p) => {
                const q = String(p?.query || '').trim();
                const od = String(p?.onDemand || '').trim();
                const rc = Array.isArray(p?.recentChat) ? p.recentChat : [];
                if (!q && !od && !rc.length) {
                  throw new Error('empty query and recentChat');
                }
              },
              memoryStore: {
                load: () => {
                  librarianNotes = loadLibrarianMemory(corpusDir);
                  return librarianNotes;
                },
                save: (notes) => {
                  if (!fs.existsSync(corpusDir)) return notes;
                  librarianNotes = saveLibrarianMemory(corpusDir, notes);
                  return librarianNotes;
                },
              },
            }
          )
        )
        .catch((err) => {
          coreAgentPromise = null;
          throw err;
        });
    }
    return coreAgentPromise;
  }

  async function getCharacterTimeline(character, { maxOrder: rawMaxOrder, category = '', maxChars } = {}) {
    const { retrieval } = await loadSharedEngine();
    const maxOrder = resolveMaxOrder(rawMaxOrder);
    const visible = getVisibleArcs(maxOrder);
    return retrieval.buildCharacterTimeline(character, visible, {
      aliases: corpusConfig.aliases || [],
      category,
      maxChars,
    });
  }

  async function crossfireSearch(rawQuery, effectiveCfg = {}, opts = {}) {
    const core = await getSharedCoreAgent();
    return core.crossfireSearch(rawQuery, effectiveCfg, opts);
  }

  async function search(payload, effectiveCfg, opts = {}) {
    const core = await getSharedCoreAgent();
    return core.search(payload, effectiveCfg, opts);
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
    resolveMaxOrder,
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
    getCharacterTimeline,
    async getCharacterIndex(options) { return (await getSharedCoreAgent()).getCharacterIndex(options); },
    crossfireSearch,
    search,
  };
}

module.exports = { createTreeAgent, resolveCorpusFiles };
