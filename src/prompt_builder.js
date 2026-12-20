'use strict';

const { compilePatterns, normalizeOrder, formatCharCount } = require('./utils');

const DEFAULT_STAGE_PATTERNS = [
  '(?:世界|城市|模拟器|舞台|总览|合集|世界书|沙盒|sandbox|world|city|simulator)',
];

function normalizeCorpusConfig(raw, corpusId) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const name = String(cfg.name || corpusId || 'LoreCodex').trim();
  const pf = cfg.prompt_framing && typeof cfg.prompt_framing === 'object' ? cfg.prompt_framing : {};
  const sg = cfg.spoiler_gate && typeof cfg.spoiler_gate === 'object' ? cfg.spoiler_gate : {};
  const ug = cfg.user_identity_guard && typeof cfg.user_identity_guard === 'object' ? cfg.user_identity_guard : {};
  const hier = cfg.hierarchy && typeof cfg.hierarchy === 'object' ? cfg.hierarchy : {};
  const grep = cfg.grep && typeof cfg.grep === 'object' ? cfg.grep : {};
  const ui = cfg.ui && typeof cfg.ui === 'object' ? cfg.ui : {};

  return {
    id: String(cfg.id || corpusId || 'default').trim(),
    name,
    description: String(cfg.description || '').trim(),
    language: String(cfg.language || 'zh-CN').trim(),
    world_premise:
      String(cfg.world_premise || '').trim() ||
      `当前语料库收录了《${name}》的完整故事章节与设定档案。你负责消解对话中的模糊指代（如“她/那件事/当年/那个约定/某项设定”），从目录树中定位并核实原始文本片段，供正文模型直接衔接。`,
    active_recall_triggers:
      String(cfg.active_recall_triggers || '').trim() ||
      '追忆往昔、今昔对比、角色心结暗涌、提及人物过往相处与旧事、或询问/涉及世界观设定、组织机构、器物装备与特定台词细节',
    skip_criteria:
      String(cfg.skip_criteria || '').trim() ||
      '完全属于与原著过往/世界观设定无关的纯日常琐事、普通闲聊且没有任何怀旧或设定查阅需求',
    aliases: Array.isArray(cfg.aliases) ? cfg.aliases : [],
    glossary: Array.isArray(cfg.glossary) ? cfg.glossary.map(String).filter(Boolean) : [],
    ...(Array.isArray(cfg.locked_aliases) ? { locked_aliases: cfg.locked_aliases } : {}),
    ...(Array.isArray(cfg.locked_glossary) ? { locked_glossary: cfg.locked_glossary.map(String).filter(Boolean) } : {}),
    stage_card_patterns:
      Array.isArray(cfg.stage_card_patterns) && cfg.stage_card_patterns.length
        ? cfg.stage_card_patterns
        : DEFAULT_STAGE_PATTERNS,
    user_identity_guard: {
      enabled: ug.enabled !== false,
      note: String(ug.note || '用户身份（玩家本尊，严禁将其误判为同名或谐音角色去检索）').trim(),
    },
    oc_examples: Array.isArray(cfg.oc_examples) ? cfg.oc_examples.map(String).filter(Boolean) : [],
    tone_routing_hints: String(cfg.tone_routing_hints || '').trim(),
    spoiler_gate: {
      enabled: Boolean(sg.enabled),
      order_label: String(sg.order_label || '章节进度').trim(),
      default_max_order: normalizeOrder(sg.default_max_order),
      hard_cap: normalizeOrder(sg.hard_cap),
    },
    hierarchy: {
      auto_series_threshold: Math.max(20, Number(hier.auto_series_threshold) || 250),
    },
    grep: {
      english_exclude_terms: Array.isArray(grep.english_exclude_terms)
        ? grep.english_exclude_terms.map(String).filter(Boolean)
        : [],
    },
    prompt_framing: {
      xml_tag: String(pf.xml_tag || 'lore_source_reference').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'lore_source_reference',
      header:
        String(pf.header || '').trim() ||
        `以下为《${name}》典籍中检索并核实的过往剧情原文与设定片段。请将其作为角色回忆、既有经历或背景常识自然融入扮演，不要机械复读旁白。`,
      priority_rule:
        String(pf.priority_rule || '').trim() ||
        '【事实优先级】若原作片段细节与当前世界书/角色卡设定或本局对话已确认的新发展存在冲突，一律以本局当前时间线为准；早期阶段片段仅作回忆对照，请留意章节与时间标记，勿误当成当下未解开的旧态度。',
    },
    ui: {
      subtitle: String(ui.subtitle || '典籍阅读与树检索工作台').trim(),
      default_char: String(ui.default_char || '').trim(),
      default_user: String(ui.default_user || '旅人').trim(),
      presets: Array.isArray(ui.presets) ? ui.presets : [],
    },
  };
}

function isStageCardName(name, corpusConfig) {
  const s = String(name || '').trim();
  if (!s) return false;
  const regexes = compilePatterns(corpusConfig?.stage_card_patterns, DEFAULT_STAGE_PATTERNS);
  return regexes.some((re) => re.test(s));
}

function buildTools({ corpusConfig, stats, categories, seriesList, toneTags, hasSeriesTool, hasFallback }) {
  const name = corpusConfig?.name || 'LoreCodex';
  const catDesc = categories.length ? categories.join(' / ') : '全部分类';
  const toneDesc = toneTags.length ? toneTags.join(' / ') : '战斗/危机 / 温情/日常 / 设定/档案 / 心理/独白 / 权谋/悬疑';
  const tools = [];

  if (hasSeriesTool) {
    tools.push({
      type: 'function',
      function: {
        name: 'list_series',
        description: `列出 Level-0 分部总览（共 ${seriesList.length} 个分部），用于大书库先定范围。`,
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '可选分部/关键词过滤' },
          },
          required: [],
        },
      },
    });
  }

  const arcProps = {
    category: { type: 'string', description: `可选分类：${catDesc}` },
    character: { type: 'string', description: '可选人物名（自动展开别名）' },
    keyword: { type: 'string', description: '可选主题/组织/地点/事件词' },
    tone: { type: 'string', description: `可选氛围：${toneDesc}` },
  };
  if (seriesList.length) {
    arcProps.series = {
      type: 'string',
      description: `可选分部：${seriesList.slice(0, 12).map((s) => s.series).join(' / ')}`,
    };
  }

  tools.push({
    type: 'function',
    function: {
      name: 'list_story_arcs',
      description: '按条件列出目录树篇章；无过滤且篇章过多时自动折叠为分部概览。',
      parameters: {
        type: 'object',
        properties: arcProps,
        required: [],
      },
    },
  });

  tools.push({
    type: 'function',
    function: {
      name: 'get_arc_scenes',
      description: '展开 1~5 个篇章的分幕摘要目录（不含正文）。',
      parameters: {
        type: 'object',
        properties: {
          arc_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'arc_id 列表（最多 5 个）',
          },
        },
        required: ['arc_ids'],
      },
    },
  });

  tools.push({
    type: 'function',
    function: {
      name: 'read_scene',
      description: '批量读取 1~10 个场景节点的完整无截断正文。',
      parameters: {
        type: 'object',
        properties: {
          scene_node_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'scene node_id 数组（1~10 个，尽量合并批量读取）',
          },
          focus_query: {
            type: 'string',
            description: '可选聚焦词（空格分隔，自动展开别名）：仅返回命中行上下文窗口',
          },
        },
        required: ['scene_node_ids'],
      },
    },
  });

  tools.push({
    type: 'function',
    function: {
      name: 'grep_scenes',
      description: '查证原句用 literal，查正文全词同幕用 strict。默认 discover 展开别名、检索标题与正文，无全词同幕时返回部分命中，仅供发现线索。',
      parameters: {
        type: 'object',
        properties: {
          match_mode: { type: 'string', enum: ['discover', 'strict', 'literal'], description: 'strict 按空白或逗号、顿号分词，literal 保留整句标点和内部空格；两者不扩别名、不放宽。' },
          query: { type: 'string', description: '人名/别名、原句或空格分隔的共现词' },
          category: { type: 'string', description: `可选分类：${catDesc}` },
          tone: { type: 'string', description: `可选氛围：${toneDesc}` },
          sort_by: {
            type: 'string',
            enum: ['relevance', 'diversity', 'rarity'],
            description: 'relevance(默认) | diversity(跨进度分桶防刷屏) | rarity(低频稀有优先)',
          },
          offset: {
            type: 'integer',
            description: '分页偏移量（默认 0）',
          },
        },
        required: ['query'],
      },
    },
  });

  tools.push({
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
  });

  tools.push({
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
  });

  if (hasFallback) {
    tools.push({
      type: 'function',
      function: {
        name: 'fallback_search',
        description: '兜底检索；仅当目录与 grep 均未命中时从 Turn 2 起按需调用。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词或短句' },
          },
          required: ['query'],
        },
      },
    });
  }

  return tools;
}

function buildSystemPrompt({
  corpusConfig,
  stats,
  categories,
  seriesList,
  toneTags,
  onDemand,
  maxScenes = 10,
  maxChars = null,
  maxOrder = null,
  hasSeriesTool = false,
  hasFallback = false,
  visibleArcsCount = 0,
  queryContext = '',
  customRetrievalPrompt = '',
}) {
  const autoThreshold = corpusConfig?.hierarchy?.auto_series_threshold || 250;
  const needSeriesFirst = hasSeriesTool && visibleArcsCount > autoThreshold;

  const gateRule = onDemand
    ? '1. 跳过判定：本次为显式检索请求，必须查证并给出核实后的场景或设定节点。'
    : `1. 跳过判定：仅当对话属于【${corpusConfig.skip_criteria}】时，才直接输出 {"skip":true,"reason":"简述原因"}；涉及【${corpusConfig.active_recall_triggers}】时主动调工具查证原文。`;

  const spoilerBlock =
    maxOrder !== null
      ? `\n【防剧透锁定（${corpusConfig.spoiler_gate.order_label} <= ${maxOrder}）】工具已自动过滤超前章节，guide 与 timeline_note 严禁泄露或暗示超过 ${maxOrder} 的后续真相。\n`
      : '';

  const rawGlossary = Array.isArray(corpusConfig.glossary) ? corpusConfig.glossary : [];
  const lowCtx = String(queryContext || '').toLowerCase();
  const activeGlossary =
    rawGlossary.length > 15 && lowCtx
      ? rawGlossary
          .filter((entry) => {
            const prefix = String(entry || '').split(/[:：]/)[0].trim().toLowerCase();
            return prefix && (lowCtx.includes(prefix) || prefix.split(/[\s/／,，、()（）]+/).some((t) => t.length >= 2 && lowCtx.includes(t)));
          })
          .slice(0, 15)
      : rawGlossary;
  const glossaryBlock = activeGlossary.length
    ? `\n【编制 / 势力 / 术语速查】\n${activeGlossary.join('\n')}\n`
    : '';

  const turn1Rule = needSeriesFirst
    ? '首轮先调 `list_series` 或带过滤的 `list_story_arcs`，也可并发调用 `grep_scenes` 扫专有名词与别名'
    : '首轮可并发组合 `list_story_arcs`' +
      (hasSeriesTool ? '、`list_series`' : '') +
      ' 与 `grep_scenes`';

  const ocHint = corpusConfig.oc_examples.length
    ? `（如“${corpusConfig.oc_examples.join('”“')}”）`
    : '';

  const toneRoutingExtra = corpusConfig.tone_routing_hints
    ? `（氛围分流：${corpusConfig.tone_routing_hints}）`
    : '';

  const fallbackStep = hasFallback
    ? '；前两者未命中再用 `fallback_search` 兜底'
    : '';

  const fallbackFieldLine = hasFallback
    ? '\n  "selected_chunks": ["可选 chunk_id，否则 []"],'
    : '';

  const customPromptText = String(customRetrievalPrompt || '').trim();
  const customBlock = customPromptText
    ? `\n\n【用户自定义检索指令（在不破坏上述工具核实与严格 JSON 输出协议的前提下优先遵循）】\n${customPromptText}`
    : '';

  return `你是《${corpusConfig.name}》树形记忆检索 Agent，负责核实原著文本供正文衔接（${stats.arcs} 卷 / ${stats.scenes} 幕 / ${formatCharCount(stats.total_chars)}；分类：${categories.join('、') || '通用'}${toneTags.length ? `；tone：${toneTags.join('、')}` : ''}）。
${corpusConfig.world_premise}
${spoilerBlock}${glossaryBlock}
【规则】
${gateRule}未收录原创/外部设定${ocHint}直接 skip。
2. 寻路：若【图书馆管理员笔记】与当前问题相关，首轮直接 \`read_scene\` 核实所列节点；否则：**总结某人物全书/跨代完整过往或性格弧光时，Turn 1 优先调用 \`get_character_timeline\` 拿 100% 覆盖全量编年史**；查询具体事件、因果或细节时，**Turn 1 优先调用 \`crossfire_search\`（单主题只调 1 次；仅当存在独立第二子主题或首轮明显未命中时最多补 1 次，上限 2 次；传入提炼后的干净查询意图，一步直达全库 Top 18~24 候选幕；若有精确冷门词/台词可并行 1 次 \`grep_scenes\`）**${fallbackStep}，Turn 2 直接批量 \`read_scene\`（最多 10 个）精读核实，其余细节补漏优先用本地零成本的 \`grep_scenes\` / \`get_arc_scenes\` / \`get_character_timeline\`。\`selected_nodes\` 必须经 \`read_scene\` 核实，严禁编造。
3. 选幕（上限 ${maxScenes} 幕${maxChars ? ` / ${maxChars.toLocaleString()} 字` : ''}）：紧扣当前对话直接焦点，**严禁发散联想外围大设定或无关背景词**（够答即停、勿画蛇添足）；定点查证 1~3 幕（注意连读相邻幕）；宏观/群像/势力过往 4~10 幕并跨阶段覆盖，宏观脉络可填 \`selected_arcs\`（1~10 个）${toneRoutingExtra}。
4. 原作未载：对话提及的往事可能来自同人、角色卡或本局经历。\`grep_scenes\` 未命中可先尝试 \`crossfire_search\` 或翻相关人物目录（\`list_story_arcs\` + \`get_arc_scenes\`）一轮；仍找不到即停搜，最多再 \`read_scene\` 一次补原作人物/地点背景后输出（无背景则 skip）。\`guide\` 只写“此事原作未载”及原作能对上的部分，不否定或纠正用户。
5. 停止调工具后按「短 JSON + <guide> 标签」格式输出（把长导读写在 JSON 外的 <guide> 中，无需转义引号与换行；skip=true 时省略 <guide>）：
{
  "skip": false,
  "selected_nodes": ["经 read_scene 核实的 node_id"],
  "selected_arcs": ["可选宏观 arc_id，否则 []"],${fallbackFieldLine}
  "timeline_note": "时间线阶段或跨度",
  "memory_note": {"topic": "可选：8~24字主题（仅核实有复用价值的原文时填）", "triggers": ["3~6个角色+场景线索词"], "summary": "1句话路标"}
}
<guide>
结构化导读并标注 [node_id]（自由分段与引用原句，无需 JSON 转义）
</guide>${customBlock}`;
}

/** 本局记忆召回：数据库插件附在用户消息里的「编号(摘要)」条目，由扩展端提取后传入。 */
function normalizeSessionRecall(raw) {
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

function buildUserMessage({ query, recentChat, sceneAnchor, sessionRecall, librarianHints, onDemand, corpusConfig, maxOrder }) {
  const parts = [];
  const anchorBits = [];

  if (sceneAnchor?.charName) {
    if (isStageCardName(sceneAnchor.charName, corpusConfig)) {
      anchorBits.push(
        `当前舞台/群像卡：${sceneAnchor.charName}（场景舞台名，非具体角色，严禁拿该词搜目录，请从对话正文识别出场人物）`
      );
    } else {
      anchorBits.push(`当前角色：${sceneAnchor.charName}`);
    }
  }
  if (sceneAnchor?.userName) {
    const label = corpusConfig?.user_identity_guard?.enabled
      ? '用户身份（玩家本尊，严禁当作同名或谐音角色检索）'
      : '用户身份';
    anchorBits.push(`${label}：${sceneAnchor.userName}`);
  }
  if (sceneAnchor?.pov) {
    anchorBits.push(`检索视角(POV)：${sceneAnchor.pov}`);
  }
  if (maxOrder !== null && maxOrder !== undefined) {
    anchorBits.push(`防剧透进度上限(${corpusConfig?.spoiler_gate?.order_label || 'order'} <= ${maxOrder})`);
  }

  if (anchorBits.length) {
    parts.push(`【当前对话锚点】\n${anchorBits.join(' | ')}`);
  }

  const recall = normalizeSessionRecall(sessionRecall);
  if (recall.length) {
    parts.push(`【本局记忆召回】（本局已发生的事，不是原作内容；只用于理解对话里的指代，不要据此去原作里找本局独有的事件）\n${recall.join('\n')}`);
  }

  if (librarianHints) {
    parts.push(String(librarianHints).trim());
  }

  if (Array.isArray(recentChat) && recentChat.length) {
    const lines = recentChat
      .slice(-10)
      .map((m) => {
        const who = m.name || (m.role === 'user' ? sceneAnchor?.userName || '用户' : sceneAnchor?.charName || '角色');
        const rawTxt = String(m.text || '').replace(/\s+/g, ' ').trim();
        const txt = rawTxt.length <= 3500 ? rawTxt : `${rawTxt.slice(0, 1200)} … ${rawTxt.slice(-2300)}`;
        return txt ? `[${who}]: ${txt}` : '';
      })
      .filter(Boolean);
    if (lines.length) {
      parts.push(`【最近对话流（用于消解指代与判断氛围语境）】\n${lines.join('\n')}`);
    }
  }

  if (onDemand) {
    parts.push(`【显式检索要求】\n${String(onDemand).trim()}`);
  }
  if (query) {
    parts.push(`【当前最新输入】\n${String(query).trim()}`);
  }

  parts.push('请判断是否需要检索典籍与设定；需要则按流程翻阅目录树并返回最终严格 JSON。');
  return parts.join('\n\n');
}

module.exports = {
  normalizeSessionRecall,
  normalizeCorpusConfig,
  isStageCardName,
  buildTools,
  buildSystemPrompt,
  buildUserMessage,
};
