#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { execFile } = require('child_process');
const { createCorpusManager } = require('./corpus_manager');
const { resolveCorpusFiles } = require('./tree_agent');
const { normalizeCustomHeaders } = require('./llm_stream');
const { detectPythonBin, formatCharCount, writeJsonAtomic } = require('./utils');

const execFileAsync = promisify(execFile);

const ROOT_DIR = path.resolve(__dirname, '..');
const CFG_FILE = path.join(ROOT_DIR, 'config.json');
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
})();

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--corpora-dir' && argv[i + 1]) out.corporaDir = path.resolve(argv[++i]);
    else if (a === '--corpus' && argv[i + 1]) out.defaultCorpus = String(argv[++i]);
    else if (a === '--config' && argv[i + 1]) out.configFile = path.resolve(argv[++i]);
  }
  return out;
}

const cli = parseArgs(process.argv);
const CORPORA_DIR = cli.corporaDir || path.resolve(process.env.CORPORA_DIR || path.join(ROOT_DIR, 'corpora'));
const CONFIG_PATH = cli.configFile || CFG_FILE;

function parseOptionalTemp(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : null;
}

function loadRuntimeConfig() {
  const base = {
    defaultCorpus: 'demo-chronicles',
    chatBase: '',
    chatKey: '',
    chatModel: 'deepseek-chat',
    maxTokens: null,
    temperature: null,
    reasoningEffort: null,
    customHeaders: {},
  };
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (fileCfg && typeof fileCfg === 'object') {
        Object.assign(base, fileCfg);
      }
    } catch (_) {}
  }
  const envChatBase = String(process.env.CHAT_BASE || process.env.OPENAI_BASE_URL || '').trim();
  const envChatKey = String(process.env.CHAT_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  const envChatModel = String(process.env.CHAT_MODEL || '').trim();
  const envMaxTokens = String(process.env.CHAT_MAX_TOKENS || '').trim();
  if (envChatBase) base.chatBase = envChatBase;
  if (envChatKey) base.chatKey = envChatKey;
  if (envChatModel) base.chatModel = envChatModel;
  if (!base.chatBase) {
    base.chatBase = process.env.DEEPSEEK_API_KEY ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1';
  }
  const rawMaxTokens = envMaxTokens || base.maxTokens || base.max_tokens;
  const parsedMaxTokens = Number(rawMaxTokens);
  base.maxTokens = Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0 ? Math.floor(parsedMaxTokens) : null;
  if (process.env.CHAT_TEMPERATURE !== undefined && String(process.env.CHAT_TEMPERATURE).trim() !== '') {
    base.temperature = parseOptionalTemp(process.env.CHAT_TEMPERATURE);
  } else {
    base.temperature = parseOptionalTemp(base.temperature);
  }
  const envEffort = String(process.env.CHAT_REASONING_EFFORT || '').trim();
  base.reasoningEffort = (envEffort || String(base.reasoningEffort ?? base.reasoning_effort ?? '').trim()).toLowerCase() || null;
  base.llmStream = base.llmStream !== false && !/^(0|false|no|off)$/i.test(String(process.env.CHAT_STREAM || '').trim());
  base.customHeaders = normalizeCustomHeaders(
    process.env.CHAT_HEADERS !== undefined ? process.env.CHAT_HEADERS : base.customHeaders
  );
  if (cli.defaultCorpus) base.defaultCorpus = cli.defaultCorpus;
  if (process.env.DEFAULT_CORPUS) base.defaultCorpus = process.env.DEFAULT_CORPUS;
  return base;
}

const corpusWriteLocks = new Map();

async function withCorpusLock(corpusId, fn) {
  const key = String(corpusId || '').trim();
  const prev = corpusWriteLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next, () => next);
  corpusWriteLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (corpusWriteLocks.get(key) === chained) {
      corpusWriteLocks.delete(key);
    }
  }
}

const corpusManager = createCorpusManager(CORPORA_DIR);

function resolveCorpusId(requested) {
  const req = String(requested || '').trim();
  if (req && corpusManager.hasCorpus(req)) return req;
  if (req && !corpusManager.hasCorpus(req)) {
    throw new Error(
      `Corpus "${req}" not found. Available corpora: ${corpusManager
        .listCorpora()
        .map((c) => c.id)
        .join(', ')}`
    );
  }
  const cfg = loadRuntimeConfig();
  if (corpusManager.hasCorpus(cfg.defaultCorpus)) return cfg.defaultCorpus;
  const list = corpusManager.listCorpora();
  if (list.length) return list[0].id;
  throw new Error('No corpora found in ' + CORPORA_DIR);
}

const MCP_TOOLS = [
  {
    name: 'lorecodex_list_corpora',
    description:
      'List all mounted LoreCodex corpora (novels, worldbooks, game lore archives) with their 3-tier hierarchy statistics (volumes/series, chapters/arcs, scenes, total characters, and spoiler-gate max_order). Call this first to discover available corpus IDs.',
    inputSchema: {
      type: 'object',
      properties: {
        reload: {
          type: 'boolean',
          description: 'If true, rescan the corpora directory on disk before listing.',
        },
      },
      required: [],
    },
  },
  {
    name: 'lorecodex_list_series',
    description:
      'List Level-0 volume / series overview of a corpus, including chapter counts, order ranges, top recurring characters, and LLM-distilled volume summaries. Ideal as the first step for large novels or multi-part game archives.',
    inputSchema: {
      type: 'object',
      properties: {
        corpus: { type: 'string', description: 'Corpus ID (omit to use default corpus)' },
        keyword: { type: 'string', description: 'Optional keyword to filter series by name, character, or summary' },
        max_order: { type: 'number', description: 'Optional spoiler-gate order ceiling (only show chapters <= max_order)' },
      },
      required: [],
    },
  },
  {
    name: 'lorecodex_list_arcs',
    description:
      'List Level-1 story arcs / chapters in the corpus catalog. Supports filtering by series (volume), category, character (automatically expands character aliases), keyword, tone tag, and spoiler-gate max_order.',
    inputSchema: {
      type: 'object',
      properties: {
        corpus: { type: 'string', description: 'Corpus ID (omit to use default corpus)' },
        series: { type: 'string', description: 'Optional volume / series name filter' },
        category: { type: 'string', description: 'Optional category filter' },
        character: { type: 'string', description: 'Optional character / entity name (auto-expands aliases)' },
        keyword: { type: 'string', description: 'Optional keyword matching chapter title, description, key_items, or scene summaries' },
        tone: { type: 'string', description: 'Optional tone tag filter' },
        max_order: { type: 'number', description: 'Optional spoiler-gate order ceiling' },
      },
      required: [],
    },
  },
  {
    name: 'lorecodex_expand_arc',
    description:
      'Expand 1 to 10 story arcs (chapters) into their Level-2 scene catalog (node_id, title, order, tone_tags, character count, and scene summary) without loading raw scene prose.',
    inputSchema: {
      type: 'object',
      properties: {
        corpus: { type: 'string', description: 'Corpus ID (omit to use default corpus)' },
        arc_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of arc_id strings to expand (up to 10, e.g. ["0001", "0002"])',
        },
        max_order: { type: 'number', description: 'Optional spoiler-gate order ceiling' },
      },
      required: ['arc_ids'],
    },
  },
  {
    name: 'lorecodex_grep_scenes',
    description:
      'Millisecond in-RAM full-text alias & cameo scanner across all scenes in the corpus. Automatically expands character aliases, detects unindexed cameo appearances, supports multi-term co-occurrence (space-separated terms), and returns surrounding dialogue snippets with node_id and arc_id.',
    inputSchema: {
      type: 'object',
      properties: {
        corpus: { type: 'string', description: 'Corpus ID (omit to use default corpus)' },
        query: {
          type: 'string',
          description: 'Search query: character name/alias, exact quote, or space-separated co-occurring keywords',
        },
        category: { type: 'string', description: 'Optional category filter' },
        tone: { type: 'string', description: 'Optional tone tag filter' },
        limit: { type: 'number', description: 'Max hits to return (default 20, max 60)' },
        max_order: { type: 'number', description: 'Optional spoiler-gate order ceiling' },
      },
      required: ['query'],
    },
  },
  {
    name: 'lorecodex_read_scenes',
    description:
      'Batch read the full, lossless Level-3 original text of 1 to 10 scene nodes by node_id. Use this after locating candidate scenes via lorecodex_expand_arc or lorecodex_grep_scenes.',
    inputSchema: {
      type: 'object',
      properties: {
        corpus: { type: 'string', description: 'Corpus ID (omit to use default corpus)' },
        scene_node_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of scene node_id strings to read (max 10 per call, e.g. ["0001", "0002"])',
        },
        max_order: { type: 'number', description: 'Optional spoiler-gate order ceiling' },
      },
      required: ['scene_node_ids'],
    },
  },
  {
    name: 'lorecodex_ask_agent',
    description:
      'Delegate a complex lore or plot question to LoreCodex’s autonomous multi-turn Tree Agent. The sidecar agent flips through the 3-tier tree and full-text grep in its own isolated context and returns a distilled memory guide, macro arc outlines, and verified scene quotes. Requires chatBase/chatKey configured in config.json or environment variables.',
    inputSchema: {
      type: 'object',
      properties: {
        corpus: { type: 'string', description: 'Corpus ID (omit to use default corpus)' },
        query: { type: 'string', description: 'Question, plot topic, or macro timeline query to investigate' },
        max_order: { type: 'number', description: 'Optional spoiler-gate order ceiling' },
        max_scenes: { type: 'number', description: 'Max verified scenes to return (0 = auto up to 10)' },
        pov: { type: 'string', description: 'Optional POV character name (marks scenes where POV character was absent)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'lorecodex_build_corpus',
    description:
      'Build a new 3-tier LoreCodex corpus from a local novel (.txt, .md, .epub) or SillyTavern worldbook / character card V2 (.json, .jsonl), or run an in-place LLM summary upgrade on an existing corpus, then hot-reload the server. IMPORTANT: LLM directory summarization (`use_llm: true`, default) is essential for LoreCodex 3-tier tree retrieval because it synthesizes pronoun-resolved scene summaries, volume overviews, character alias groups, and glossary terms. For multi-million-character books, you can either run `use_llm: true` with `series` / `limit_arcs` per volume, or pass `use_llm: false` ONLY as an initial structural split followed immediately by `action: "upgrade"` or `lorecodex_update_index_meta`.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['build_novel', 'build_lore', 'upgrade'],
          description: 'Action: "build_novel" (.txt/.md/.epub), "build_lore" (.json/.jsonl worldbook/card), or "upgrade" (in-place LLM summary & alias synthesis)',
        },
        corpus_id: { type: 'string', description: 'Target corpus ID (alphanumeric/hyphens, e.g. "my-novel")' },
        input_path: { type: 'string', description: 'Absolute path to source file (required for build_novel / build_lore)' },
        name: { type: 'string', description: 'Display name of the work' },
        merge_into: { type: 'string', description: 'For build_lore: optional existing corpus_id to merge lore entries into' },
        use_llm: {
          type: 'boolean',
          description:
            'Whether to run LLM directory summarization, volume summary, and character alias synthesis (default: true). Only set to false if you intend to immediately run action="upgrade" per volume or populate summaries yourself via lorecodex_update_index_meta.',
        },
        series: { type: 'string', description: 'Optional volume/series name to build or upgrade selectively (e.g. "第一卷")' },
        limit_arcs: { type: 'number', description: 'Optional max number of chapters to summarize with LLM in this batch' },
        workers: { type: 'number', description: 'Concurrent LLM worker threads (default 8)' },
        chat_base: { type: 'string', description: 'Optional OpenAI-compatible API Base URL override for LLM build' },
        chat_key: { type: 'string', description: 'Optional API Key override for LLM build' },
        chat_model: { type: 'string', description: 'Optional model name override for LLM build (e.g. "deepseek-chat")' },
      },
      required: ['action', 'corpus_id'],
    },
  },
  {
    name: 'lorecodex_update_index_meta',
    description:
      'Directly write or enrich LLM directory metadata (scene titles/summaries/tone_tags, chapter descriptions/characters, volume series_summaries, character alias groups, and glossary terms) into a corpus without needing an external sidecar API key. Ideal when the host Agent (Claude Code, DeepSeek Harness, Cursor, Antigravity) reads chapters via lorecodex_read_scenes and synthesizes the directory metadata itself.',
    inputSchema: {
      type: 'object',
      properties: {
        corpus: { type: 'string', description: 'Target corpus ID (omit to use default corpus)' },
        scenes: {
          type: 'array',
          description: 'Optional array of scene metadata updates: [{ node_id, title, summary, tone_tags }]',
          items: {
            type: 'object',
            properties: {
              node_id: { type: 'string' },
              title: { type: 'string' },
              summary: { type: 'string' },
              tone_tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['node_id'],
          },
        },
        arcs: {
          type: 'array',
          description: 'Optional array of chapter/arc metadata updates: [{ arc_id, description, characters, tone_tags, key_items }]',
          items: {
            type: 'object',
            properties: {
              arc_id: { type: 'string' },
              description: { type: 'string' },
              characters: { type: 'array', items: { type: 'string' } },
              tone_tags: { type: 'array', items: { type: 'string' } },
              key_items: { type: 'array', items: { type: 'string' } },
            },
            required: ['arc_id'],
          },
        },
        series_summaries: {
          type: 'object',
          description: 'Optional map of { "卷名": "60-120字全卷主线剧情与转折总览" } to merge into tree_index.json',
        },
        aliases: {
          type: 'array',
          description: 'Optional 2D array of character alias groups to merge into corpus.json, e.g. [["苏璃", "Zero-7", "璃姐"]]',
          items: { type: 'array', items: { type: 'string' } },
        },
        glossary: {
          type: 'array',
          description: 'Optional array of glossary entries ("术语名：一句话说明") to merge into corpus.json',
          items: { type: 'string' },
        },
      },
      required: [],
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'lorecodex_list_corpora') {
    if (args.reload) corpusManager.reload();
    const list = corpusManager.listCorpora();
    const cfg = loadRuntimeConfig();
    const defId = corpusManager.hasCorpus(cfg.defaultCorpus) ? cfg.defaultCorpus : list[0]?.id || '';
    const lines = [
      `LoreCodex Mounted Corpora (${list.length} total, default="${defId}"):`,
      ...list.map((c) => {
        const llmArcs = c.stats.llm_arcs ?? 0;
        const llmScenes = c.stats.llm_scenes ?? 0;
        const llmNote =
          c.stats.llm_scenes !== undefined
            ? ` | LLM_TOC: ${llmArcs}/${c.stats.arcs} arcs (${llmScenes}/${c.stats.scenes} scenes)`
            : '';
        return `- [${c.id}] 《${c.name}》: ${c.stats.arcs} arcs, ${c.stats.scenes} scenes, ${formatCharCount(
          c.stats.total_chars
        )}${c.stats.max_order ? `, max_order=${c.stats.max_order}` : ''}${llmNote}${
          c.series?.length ? ` | series(${c.series.length}): ${c.series.slice(0, 8).join(', ')}` : ''
        }`;
      }),
    ];
    return lines.join('\n');
  }

  if (name === 'lorecodex_list_series') {
    const cid = resolveCorpusId(args.corpus);
    const agent = corpusManager.getAgent(cid);
    if (!agent?.loaded) {
      throw new Error(`Corpus "${cid}" is not loaded (missing or invalid tree_index.json / tree_texts.json).`);
    }
    const idx = agent.getTreeIndex({ maxOrder: args.max_order });
    const kw = String(args.keyword || '').trim().toLowerCase();
    const seriesMap = new Map();
    for (const a of idx.arcs || []) {
      const sk = String(a.series || a.category || '默认分卷').trim();
      if (!seriesMap.has(sk)) {
        seriesMap.set(sk, { series: sk, arcs: 0, scenes: 0, chars: 0, minOrder: null, maxOrder: null, charsCount: new Map() });
      }
      const st = seriesMap.get(sk);
      st.arcs += 1;
      st.scenes += (a.scenes || []).length;
      st.chars += Number(a.total_chars) || 0;
      if (a.order != null) {
        st.minOrder = st.minOrder === null ? a.order : Math.min(st.minOrder, a.order);
        st.maxOrder = st.maxOrder === null ? a.order : Math.max(st.maxOrder, a.order);
      }
      for (const ch of a.characters || []) st.charsCount.set(ch, (st.charsCount.get(ch) || 0) + 1);
    }
    let list = [...seriesMap.values()].map((s) => {
      const topChars = [...s.charsCount.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map((x) => x[0]);
      const summary = String(idx.series_summaries?.[s.series] || '').trim();
      return { ...s, topChars, summary };
    });
    if (kw) {
      list = list.filter(
        (s) =>
          s.series.toLowerCase().includes(kw) ||
          s.summary.toLowerCase().includes(kw) ||
          s.topChars.some((c) => c.toLowerCase().includes(kw))
      );
    }
    const lines = [
      `[${cid}] 《${idx.corpus_name}》 Level-0 Series Overview (${list.length} series):`,
      ...list.map((s) => {
        const ord = s.minOrder !== null ? ` | order:${s.minOrder}~${s.maxOrder}` : '';
        const tc = s.topChars.length ? ` | cast:${s.topChars.join(',')}` : '';
        const sum = s.summary ? ` | summary:${s.summary}` : '';
        return `- [${s.series}] ${s.arcs} arcs, ${s.scenes} scenes (${formatCharCount(s.chars)})${ord}${tc}${sum}`;
      }),
    ];
    return lines.join('\n');
  }

  if (name === 'lorecodex_list_arcs') {
    const cid = resolveCorpusId(args.corpus);
    const agent = corpusManager.getAgent(cid);
    if (!agent?.loaded) {
      throw new Error(`Corpus "${cid}" is not loaded (missing or invalid tree_index.json / tree_texts.json).`);
    }
    const idx = agent.getTreeIndex({ maxOrder: args.max_order });
    const ser = String(args.series || '').trim().toLowerCase();
    const cat = String(args.category || '').trim().toLowerCase();
    const ch = String(args.character || '').trim().toLowerCase();
    const kw = String(args.keyword || '').trim().toLowerCase();
    const tone = String(args.tone || '').trim().toLowerCase();

    const expandTerms = (term) => {
      if (!term) return [];
      const out = new Set([term]);
      for (const grp of idx.aliases || []) {
        if (grp.some((g) => g.toLowerCase() === term || g.toLowerCase().includes(term) || term.includes(g.toLowerCase()))) {
          for (const g of grp) out.add(g.toLowerCase());
        }
      }
      return [...out];
    };
    const charTerms = expandTerms(ch);
    const kwTerms = expandTerms(kw);

    const matched = (idx.arcs || []).filter((a) => {
      if (ser && !String(a.series || a.category || '').toLowerCase().includes(ser)) return false;
      if (cat && !String(a.category || '').toLowerCase().includes(cat)) return false;
      if (tone) {
        const hitTone =
          (a.tone_tags || []).some((t) => String(t).toLowerCase().includes(tone)) ||
          (a.scenes || []).some((s) => (s.tone_tags || []).some((t) => String(t).toLowerCase().includes(tone)));
        if (!hitTone) return false;
      }
      const hay = [
        a.arc_id,
        a.title,
        a.series,
        a.category,
        a.description,
        ...(a.characters || []),
        ...(a.key_items || []),
        ...(a.scenes || []).flatMap((s) => [s.title, s.summary]),
      ]
        .join(' ')
        .toLowerCase();
      if (charTerms.length && !charTerms.some((t) => hay.includes(t))) return false;
      if (kwTerms.length && !kwTerms.some((t) => hay.includes(t))) return false;
      return true;
    });

    const shown = matched.slice(0, 80);
    const lines = [
      `[${cid}] Matched ${matched.length} arcs${matched.length > shown.length ? ` (showing first ${shown.length})` : ''}:`,
      ...shown.map((a) => {
        const ord = a.order != null ? ` | order:${a.order}` : '';
        const serTag = a.series ? `${a.series}·` : '';
        const cast = (a.characters || []).length ? ` | cast:${a.characters.slice(0, 8).join(',')}` : '';
        return `- [arc_id=${a.arc_id}] (${serTag}${a.category}${ord}) 《${a.title}》 (${(a.scenes || []).length} scenes, ${a.total_chars} chars)${cast}\n  desc: ${a.description || '-'}`;
      }),
    ];
    return lines.join('\n');
  }

  if (name === 'lorecodex_expand_arc') {
    const cid = resolveCorpusId(args.corpus);
    const agent = corpusManager.getAgent(cid);
    if (!agent?.loaded) {
      throw new Error(`Corpus "${cid}" is not loaded (missing or invalid tree_index.json / tree_texts.json).`);
    }
    const idx = agent.getTreeIndex({ maxOrder: args.max_order });
    const arcMap = new Map((idx.arcs || []).map((a) => [String(a.arc_id), a]));
    const wanted = (Array.isArray(args.arc_ids) ? args.arc_ids : []).map((x) => String(x).trim()).slice(0, 10);
    const blocks = [];
    for (const aid of wanted) {
      const a = arcMap.get(aid);
      if (!a) {
        blocks.push(`[arc_id=${aid}] not found or blocked by max_order`);
        continue;
      }
      const scLines = (a.scenes || []).map(
        (s) =>
          `  * [node_id=${s.node_id}] (${s.chars} chars${s.order != null ? `, order=${s.order}` : ''}${
            (s.tone_tags || []).length ? `, tone=${s.tone_tags.join('/')}` : ''
          }) 《${s.title || s.group_title}》: ${s.summary || ''}`
      );
      blocks.push(
        `[arc_id=${a.arc_id}] 《${a.title}》 (${a.series ? a.series + ' · ' : ''}${a.category}, ${(a.scenes || []).length} scenes):\n  desc: ${
          a.description || ''
        }\n${scLines.join('\n')}`
      );
    }
    return blocks.join('\n\n') || 'No arc_ids provided.';
  }

  if (name === 'lorecodex_grep_scenes') {
    const cid = resolveCorpusId(args.corpus);
    const agent = corpusManager.getAgent(cid);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 60);
    const res = agent.grepScenes(String(args.query || ''), {
      limit,
      category: args.category || '',
      tone: args.tone || '',
      maxOrder: args.max_order,
    });
    if (!res.hits.length) {
      return `[${cid}] Full-text grep (${res.took_ms}ms): 0 hits for "${args.query}"`;
    }
    const head = `[${cid}] Full-text grep (${res.took_ms}ms): ${res.total} scenes matched (${res.cameo_count} cameo scenes)${
      !res.all_matched ? ' [partial token match]' : ''
    }`;
    const rows = res.hits.map(
      (h) =>
        `- [node_id=${h.node_id} | arc_id=${h.arc_id}${h.order != null ? ` | order=${h.order}` : ''}] ${h.arc_title} · 《${h.title}》${
          h.cameo ? ' [CAMEO]' : ''
        } (${h.match_count} matches, ${h.chars} chars)\n  snippet: ${h.snippet}`
    );
    return [head, ...rows].join('\n');
  }

  if (name === 'lorecodex_read_scenes') {
    const cid = resolveCorpusId(args.corpus);
    const agent = corpusManager.getAgent(cid);
    const ids = (Array.isArray(args.scene_node_ids) ? args.scene_node_ids : [])
      .map((x) => String(x).trim())
      .filter(Boolean)
      .slice(0, 10);
    const blocks = [];
    for (const nid of ids) {
      const sc = agent.getSceneText(nid, { maxOrder: args.max_order });
      if (!sc) {
        blocks.push(`[node_id=${nid}] not found`);
      } else if (sc.blocked) {
        blocks.push(`[node_id=${nid}] blocked by spoiler gate (order=${sc.order} > max_order=${sc.max_order})`);
      } else {
        blocks.push(
          `=== [node_id=${sc.node_id} | arc_id=${sc.arc_id}] ${sc.arc_title} (${sc.category}${
            sc.order != null ? ` · order=${sc.order}` : ''
          }) · 《${sc.title}》 (${sc.chars} chars) ===\n${sc.text}`
        );
      }
    }
    return blocks.join('\n\n') || 'No scene_node_ids provided.';
  }

  if (name === 'lorecodex_ask_agent') {
    const cid = resolveCorpusId(args.corpus);
    const agent = corpusManager.getAgent(cid);
    const cfg = loadRuntimeConfig();
    if (!cfg.chatBase || !cfg.chatKey) {
      throw new Error(
        'chatBase or chatKey is not configured in config.json / environment. Use atomic tools (lorecodex_list_series, lorecodex_grep_scenes, lorecodex_read_scenes) directly, or configure config.json.'
      );
    }
    const out = await agent.search(
      {
        corpus: cid,
        query: String(args.query || ''),
        onDemand: String(args.query || ''),
        maxOrder: args.max_order,
        maxScenes: Number(args.max_scenes) || 0,
        pov: args.pov || '',
      },
      cfg
    );
    const parts = [
      `[${out.corpus_name || cid}] Sidecar Agent completed in ${out.took_ms}ms (${out.turns} turns, skip=${out.skip})`,
    ];
    if (out.timeline_note) parts.push(`Timeline: ${out.timeline_note}`);
    if (out.guide) parts.push(`\n【Distilled Guide】\n${out.guide}`);
    if (out.outlines?.length) {
      parts.push(
        `\n【Selected Arc Outlines (${out.outlines.length})】\n` +
          out.outlines.map((o) => `《${o.title} [${o.arc_id}]》\n${o.outline_text}`).join('\n\n')
      );
    }
    if (out.scenes?.length) {
      parts.push(
        `\n【Verified Original Scenes (${out.scenes.length})】\n` +
          out.scenes
            .map((s) => `=== [node:${s.node_id} | arc:${s.arc_id}] ${s.arc_title} · ${s.title} (${s.chars} chars) ===\n${s.text}`)
            .join('\n\n')
      );
    }
    return parts.join('\n');
  }

  if (name === 'lorecodex_build_corpus') {
    const action = String(args.action || 'build_novel').trim();
    const corpusId = String(args.corpus_id || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(corpusId)) {
      throw new Error('corpus_id must be 1-48 alphanumeric, underscore, or hyphen characters');
    }
    const mergeInto = args.merge_into !== undefined && args.merge_into !== null ? String(args.merge_into).trim() : '';
    if (mergeInto && !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(mergeInto)) {
      throw new Error('merge_into must be 1-48 alphanumeric, underscore, or hyphen characters');
    }
    const pyBin = detectPythonBin();
    const useLlm = args.use_llm !== false; // Default true: LLM directory building is required for full 3-tier tree quality
    const workers = Math.min(Math.max(Number(args.workers) || 8, 1), 24);

    // Prepare effective config file for Python builders (supports inline chat_base/chat_key/chat_model or env vars)
    const runtimeCfg = loadRuntimeConfig();
    if (args.chat_base) runtimeCfg.chatBase = String(args.chat_base).trim();
    if (args.chat_key) runtimeCfg.chatKey = String(args.chat_key).trim();
    if (args.chat_model) runtimeCfg.chatModel = String(args.chat_model).trim();

    if ((useLlm || action === 'upgrade') && (!runtimeCfg.chatBase || !runtimeCfg.chatKey)) {
      throw new Error(
        'LLM directory construction requires an API key (chat_key / CHAT_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY or config.json). ' +
          'Either pass chat_base/chat_key/chat_model to lorecodex_build_corpus, configure config.json, or if you want the host Agent itself to write summaries without an external API key, run with use_llm=false and then call lorecodex_update_index_meta.'
      );
    }

    let tmpCfgPath = null;
    let effectiveCfgPath = CONFIG_PATH;
    if (useLlm || action === 'upgrade') {
      if (!fs.existsSync(CONFIG_PATH) || args.chat_base || args.chat_key || args.chat_model) {
        tmpCfgPath = path.join(ROOT_DIR, `.tmp-mcp-cfg-${crypto.randomBytes(6).toString('hex')}.json`);
        fs.writeFileSync(tmpCfgPath, JSON.stringify(runtimeCfg, null, 2), { encoding: 'utf8', mode: 0o600 });
        effectiveCfgPath = tmpCfgPath;
      }
    }

    const execOpts = {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    };

    const lockTarget = action === 'build_lore' && mergeInto ? mergeInto : corpusId;
    return withCorpusLock(lockTarget, async () => {
    try {
      if (action === 'upgrade') {
        const pyArgs = [
          path.join(ROOT_DIR, 'builders', 'build_novel.py'),
          '--upgrade',
          '--corpus-id',
          corpusId,
          '--out-dir',
          CORPORA_DIR,
          '--config',
          effectiveCfgPath,
          '--workers',
          String(workers),
        ];
        if (args.series) pyArgs.push('--series', String(args.series));
        if (Number(args.limit_arcs) > 0) pyArgs.push('--limit-arcs', String(Number(args.limit_arcs)));
        const { stdout } = await execFileAsync(pyBin, pyArgs, execOpts);
        corpusManager.reloadCorpus(corpusId);
        return `Upgraded and reloaded corpus "${corpusId}" with LLM directory & alias synthesis:\n${String(stdout || '').trim()}`;
      }

      const inputPath = path.resolve(String(args.input_path || ''));
      if (!args.input_path || !fs.existsSync(inputPath)) {
        throw new Error(`input_path does not exist: ${inputPath}`);
      }
      if (action === 'build_lore') {
        const pyArgs = [
          path.join(ROOT_DIR, 'builders', 'build_lore.py'),
          '--input',
          inputPath,
          '--corpus-id',
          corpusId,
          '--out-dir',
          CORPORA_DIR,
          '--config',
          effectiveCfgPath,
          '--filter-game-stats',
        ];
        if (args.name) pyArgs.push('--name', String(args.name));
        if (mergeInto) pyArgs.push('--merge-into', path.join(CORPORA_DIR, mergeInto));
        if (!useLlm) pyArgs.push('--no-llm');
        const { stdout } = await execFileAsync(pyBin, pyArgs, execOpts);
        corpusManager.reloadCorpus(mergeInto || corpusId);
        return `Built lore corpus "${mergeInto || corpusId}" (use_llm=${useLlm}):\n${String(stdout || '').trim()}`;
      }

      const pyArgs = [
        path.join(ROOT_DIR, 'builders', 'build_novel.py'),
        '--input',
        inputPath,
        '--corpus-id',
        corpusId,
        '--name',
        String(args.name || corpusId),
        '--out-dir',
        CORPORA_DIR,
        '--config',
        effectiveCfgPath,
        '--workers',
        String(workers),
      ];
      if (args.series) pyArgs.push('--series', String(args.series));
      if (Number(args.limit_arcs) > 0) pyArgs.push('--limit-arcs', String(Number(args.limit_arcs)));
      if (!useLlm) pyArgs.push('--no-llm');
      const { stdout } = await execFileAsync(pyBin, pyArgs, execOpts);
      corpusManager.reloadCorpus(corpusId);
      const followUp = !useLlm
        ? '\n[IMPORTANT] Corpus was split without LLM summaries (use_llm=false). You MUST now either call lorecodex_build_corpus(action="upgrade") per volume or populate LLM directory summaries, series_summaries, and character aliases via lorecodex_update_index_meta.'
        : '';
      return `Built novel corpus "${corpusId}" (use_llm=${useLlm}):\n${String(stdout || '').trim()}${followUp}`;
    } finally {
      if (tmpCfgPath && fs.existsSync(tmpCfgPath)) {
        try {
          fs.unlinkSync(tmpCfgPath);
        } catch (_) {}
      }
    }
    });
  }

  if (name === 'lorecodex_update_index_meta') {
    const cid = resolveCorpusId(args.corpus);
    return withCorpusLock(cid, async () => {
    const corpusDir = path.join(CORPORA_DIR, cid);
    const { indexPath: idxPath } = resolveCorpusFiles(corpusDir);
    const cfgFilePath = path.join(corpusDir, 'corpus.json');
    if (!idxPath || !fs.existsSync(idxPath)) {
      throw new Error(`tree_index.json not found for corpus "${cid}"`);
    }
    const idxData = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    const arcs = idxData.arcs || [];
    const arcMap = new Map(arcs.map((a) => [String(a.arc_id), a]));
    const sceneMap = new Map();
    for (const a of arcs) {
      for (const sc of a.scenes || []) {
        sceneMap.set(String(sc.node_id), { sc, arc: a });
      }
    }

    let updatedScenes = 0;
    let updatedArcs = 0;
    if (Array.isArray(args.scenes)) {
      for (const item of args.scenes) {
        const hit = sceneMap.get(String(item?.node_id || '').trim());
        if (!hit) continue;
        if (item.title) hit.sc.title = String(item.title).trim();
        if (item.summary) hit.sc.summary = String(item.summary).trim();
        if (Array.isArray(item.tone_tags) && item.tone_tags.length) {
          hit.sc.tone_tags = item.tone_tags.map((x) => String(x).trim()).filter(Boolean);
        }
        hit.sc._llm_done = true;
        updatedScenes += 1;
        // Auto-propagate single-scene summary to its parent arc if arc description wasn't explicitly set
        if ((hit.arc.scenes || []).length === 1 && item.summary && !hit.arc._host_updated) {
          hit.arc.description = String(item.summary).trim();
          hit.arc._llm_done = true;
        }
      }
    }

    if (Array.isArray(args.arcs)) {
      for (const item of args.arcs) {
        const arc = arcMap.get(String(item?.arc_id || '').trim());
        if (!arc) continue;
        if (item.description) arc.description = String(item.description).trim();
        if (Array.isArray(item.characters) && item.characters.length) {
          arc.characters = item.characters.map((x) => String(x).trim()).filter(Boolean);
        }
        if (Array.isArray(item.tone_tags) && item.tone_tags.length) {
          arc.tone_tags = item.tone_tags.map((x) => String(x).trim()).filter(Boolean);
        }
        if (Array.isArray(item.key_items) && item.key_items.length) {
          arc.key_items = item.key_items.map((x) => String(x).trim()).filter(Boolean);
        }
        arc._llm_done = true;
        arc._host_updated = true;
        updatedArcs += 1;
      }
    }
    for (const a of arcs) delete a._host_updated;

    let updatedSeries = 0;
    if (args.series_summaries && typeof args.series_summaries === 'object') {
      idxData.series_summaries = idxData.series_summaries || {};
      for (const [k, v] of Object.entries(args.series_summaries)) {
        const val = String(v || '').trim();
        if (k && val) {
          idxData.series_summaries[k] = val;
          updatedSeries += 1;
        }
      }
    }

    let llmScenes = 0;
    let llmArcs = 0;
    for (const a of arcs) {
      const aScenes = a.scenes || [];
      let allScenesDone = aScenes.length > 0;
      for (const s of aScenes) {
        const sDone = s._llm_done !== false && Boolean(String(s.summary || '').trim());
        if (sDone) llmScenes += 1;
        else allScenesDone = false;
      }
      const aDone =
        a._llm_done !== false &&
        (Boolean(String(a.description || '').trim()) || (aScenes.length > 0 && allScenesDone));
      if (aDone) llmArcs += 1;
    }
    idxData.stats = idxData.stats || {};
    idxData.stats.llm_scenes = llmScenes;
    idxData.stats.llm_arcs = llmArcs;
    writeJsonAtomic(idxPath, idxData);

    let addedAliasGroups = 0;
    let addedGlossary = 0;
    if ((Array.isArray(args.aliases) && args.aliases.length) || (Array.isArray(args.glossary) && args.glossary.length)) {
      const rawCfg = fs.existsSync(cfgFilePath) ? JSON.parse(fs.readFileSync(cfgFilePath, 'utf8')) : { id: cid };
      if (Array.isArray(args.aliases) && args.aliases.length) {
        const existing = Array.isArray(rawCfg.aliases) ? rawCfg.aliases : [];
        for (const grp of args.aliases) {
          if (!Array.isArray(grp)) continue;
          const clean = [...new Set(grp.map((x) => String(x || '').trim()).filter(Boolean))];
          if (clean.length < 2) continue;
          const cleanLow = new Set(clean.map((x) => x.toLowerCase()));
          const matchIdx = existing.findIndex((eg) => Array.isArray(eg) && eg.some((t) => cleanLow.has(String(t).toLowerCase())));
          if (matchIdx >= 0) {
            const combined = [...existing[matchIdx]];
            for (const c of clean) {
              if (!combined.some((t) => String(t).toLowerCase() === c.toLowerCase())) combined.push(c);
            }
            existing[matchIdx] = combined;
          } else {
            existing.push(clean);
          }
          addedAliasGroups += 1;
        }
        rawCfg.aliases = existing;
      }
      if (Array.isArray(args.glossary) && args.glossary.length) {
        const existingG = Array.isArray(rawCfg.glossary) ? rawCfg.glossary : [];
        for (const g of args.glossary) {
          const item = String(g || '').trim();
          if (!item) continue;
          const head = item.split(/[：:]/)[0].trim().toLowerCase();
          if (!existingG.some((eg) => String(eg).split(/[：:]/)[0].trim().toLowerCase() === head)) {
            existingG.push(item);
            addedGlossary += 1;
          }
        }
        rawCfg.glossary = existingG;
      }
      writeJsonAtomic(cfgFilePath, rawCfg);
    }

    corpusManager.reloadCorpus(cid);
    return `[${cid}] Updated LLM directory metadata and hot-reloaded: scenes=${updatedScenes}, arcs=${updatedArcs}, series_summaries=${updatedSeries}, alias_groups_merged=${addedAliasGroups}, glossary_added=${addedGlossary}`;
    });
  }

  throw new Error(`Unknown MCP tool: ${name}`);
}

let useHeaderFraming = false;

function sendRpcMessage(obj) {
  const json = JSON.stringify(obj);
  if (useHeaderFraming) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

async function handleRpcRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientProto = params?.protocolVersion || '2024-11-05';
      return sendRpcMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientProto,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'lorecodex-mcp',
            version: PKG_VERSION,
          },
        },
      });
    }

    if (method === 'ping') {
      return sendRpcMessage({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return sendRpcMessage({
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOLS,
        },
      });
    }

    if (method === 'tools/call') {
      const toolName = params?.name || '';
      const toolArgs = params?.arguments || {};
      try {
        const text = await handleToolCall(toolName, toolArgs);
        return sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String(text) }],
            isError: false,
          },
        });
      } catch (toolErr) {
        return sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error: ${toolErr.message}` }],
            isError: true,
          },
        });
      }
    }

    if (method === 'resources/list') {
      return sendRpcMessage({ jsonrpc: '2.0', id, result: { resources: [] } });
    }

    if (method === 'prompts/list') {
      return sendRpcMessage({ jsonrpc: '2.0', id, result: { prompts: [] } });
    }

    return sendRpcMessage({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    });
  } catch (err) {
    return sendRpcMessage({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err.message || 'Internal error',
      },
    });
  }
}

let inputBuffer = Buffer.alloc(0);

function startMcpStdioServer() {
  console.log = (...a) => console.error(...a);
  process.stdin.on('data', (chunk) => {
    inputBuffer = Buffer.concat([inputBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);

    while (inputBuffer.length > 0) {
      const preview = inputBuffer.slice(0, Math.min(inputBuffer.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(preview)) {
        useHeaderFraming = true;
        const sepIdx = inputBuffer.indexOf('\r\n\r\n');
        const altSepIdx = inputBuffer.indexOf('\n\n');
        const headerEnd = sepIdx >= 0 ? sepIdx : altSepIdx;
        const sepLen = sepIdx >= 0 ? 4 : 2;
        if (headerEnd < 0) break;

        const headerStr = inputBuffer.slice(0, headerEnd).toString('utf8');
        const match = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          inputBuffer = inputBuffer.slice(headerEnd + sepLen);
          continue;
        }
        const bodyLen = Number(match[1]);
        const totalLen = headerEnd + sepLen + bodyLen;
        if (inputBuffer.length < totalLen) break;

        const bodyStr = inputBuffer.slice(headerEnd + sepLen, totalLen).toString('utf8');
        inputBuffer = inputBuffer.slice(totalLen);
        try {
          const parsed = JSON.parse(bodyStr);
          handleRpcRequest(parsed);
        } catch (_) {}
      } else {
        const nlIdx = inputBuffer.indexOf('\n');
        if (nlIdx < 0) break;
        const line = inputBuffer.slice(0, nlIdx).toString('utf8').trim();
        inputBuffer = inputBuffer.slice(nlIdx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          handleRpcRequest(parsed);
        } catch (_) {}
      }
    }
  });
}

if (require.main === module) {
  startMcpStdioServer();
}

module.exports = {
  MCP_TOOLS,
  handleToolCall,
  corpusManager,
  loadRuntimeConfig,
  resolveCorpusId,
  startMcpStdioServer,
};
