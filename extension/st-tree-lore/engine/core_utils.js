const DEFAULT_STAGE_PATTERNS = [
    '(?:世界|城市|模拟器|舞台|总览|合集|世界书|沙盒|sandbox|world|city|simulator)',
];

export function stripMarkup(text) {
    return String(text || '')
        .replace(/<\/?(?:color|size|b|i|u|s|ruby|rt)(?:=[^>]*)?>/gi, '')
        .replace(/\r\n/g, '\n');
}

export function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function formatCharCount(n) {
    const num = Number(n) || 0;
    return num >= 10000 ? `${(num / 10000).toFixed(1)} 万字` : `${num.toLocaleString()} 字`;
}

export function normalizeOrder(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.floor(n);
}

export function isOrderAllowed(order, maxOrder) {
    const limit = normalizeOrder(maxOrder);
    if (limit === null) return true;
    // Null/undefined explicitly marks timeless worldbook/lore entries without a chapter order.
    if (order === null || order === undefined) return true;
    if (order === '') return false;
    const n = Number(order);
    if (!Number.isFinite(n) || n <= 0) return false;
    return n <= limit;
}

function normalizeGuideValue(val) {
    if (typeof val === 'string') return val.trim();
    if (Array.isArray(val)) {
        return val.map((item) => normalizeGuideValue(item)).filter(Boolean).join('\n').trim();
    }
    if (val && typeof val === 'object') {
        const lines = [];
        for (const [k, v] of Object.entries(val)) {
            const body = normalizeGuideValue(v);
            if (body) lines.push(`【${k}】\n${body}`);
        }
        return lines.join('\n\n').trim();
    }
    return '';
}

function salvageTruncatedJson(str) {
    const out = {};
    const skipM = str.match(/"skip"\s*:\s*(true|false)/i);
    if (skipM) out.skip = skipM[1].toLowerCase() === 'true';
    for (const key of ['selected_nodes', 'scene_node_ids', 'selected_arcs', 'outline_node_ids']) {
        const arrM = str.match(new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)\\]`));
        if (arrM) {
            const items = [...arrM[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
            if (items.length) out[key] = items;
        }
    }
    const tlM = str.match(/"timeline_note"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (tlM) {
        try { out.timeline_note = JSON.parse(`"${tlM[1]}"`); } catch (_) { out.timeline_note = tlM[1]; }
    }
    const gStart = str.match(/"guide"\s*:\s*"/);
    if (gStart) {
        const after = str.slice(gStart.index + gStart[0].length);
        const nextField = after.search(/"\s*,\s*"(?:memory_note|timeline_note|selected_|scene_|outline_|reason|skip)"\s*:/);
        let rawGuide = nextField >= 0 ? after.slice(0, nextField) : after.replace(/"\s*}?\s*$/, '');
        rawGuide = rawGuide.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').trim();
        if (rawGuide) out.guide = rawGuide;
    }
    return Object.keys(out).length ? out : null;
}

export function extractJsonObject(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;

    // 1) Extract out-of-band <guide>...</guide> (tolerates truncated closing tag) so prose never breaks JSON
    let tagGuide = '';
    let jsonSource = raw;
    const guideMatch = raw.match(/<guide>([\s\S]*?)(?:<\/guide>|$)/i);
    if (guideMatch) {
        tagGuide = guideMatch[1].trim();
        jsonSource = raw.slice(0, guideMatch.index) + raw.slice(guideMatch.index + guideMatch[0].length);
    }

    const finalize = (obj) => {
        if (!obj || typeof obj !== 'object') {
            return tagGuide ? { skip: false, guide: tagGuide } : null;
        }
        if (tagGuide) {
            obj.guide = tagGuide;
        } else if (obj.guide !== undefined && typeof obj.guide !== 'string') {
            obj.guide = normalizeGuideValue(obj.guide);
        }
        return obj;
    };

    const s = jsonSource.trim();
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : s;
    if (candidate) {
        try {
            return finalize(JSON.parse(candidate));
        } catch (_) {}
    }
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first >= 0 && last > first) {
        const slice = candidate.slice(first, last + 1);
        try {
            return finalize(JSON.parse(slice));
        } catch (_) {}
        // Repair unescaped raw newlines inside JSON string literals (common when LLMs write long multi-paragraph guides)
        const repairStringLiterals = (input, fixInnerQuotes) => {
            const isClosingQuote = (str, pos) => {
                let j = pos + 1;
                while (j < str.length && (str[j] === ' ' || str[j] === '\t' || str[j] === '\n' || str[j] === '\r')) j++;
                if (j >= str.length) return true;
                const next = str[j];
                if (next === ':') {
                    let k = j + 1;
                    while (k < str.length && (str[k] === ' ' || str[k] === '\t' || str[k] === '\n' || str[k] === '\r')) k++;
                    const v = str[k];
                    return v === '"' || v === '{' || v === '[' || v === '-' || v === 't' || v === 'f' || v === 'n' || (v >= '0' && v <= '9');
                }
                if (next === '}' || next === ']') {
                    let k = j + 1;
                    while (k < str.length && (str[k] === ' ' || str[k] === '\t' || str[k] === '\n' || str[k] === '\r')) k++;
                    return k >= str.length || str[k] === ',' || str[k] === '}' || str[k] === ']';
                }
                if (next === ',') {
                    let k = j + 1;
                    while (k < str.length && (str[k] === ' ' || str[k] === '\t' || str[k] === '\n' || str[k] === '\r')) k++;
                    const v = str[k];
                    if (v === '{' || v === '[' || v === '-' || (v >= '0' && v <= '9')) return true;
                    if (str.startsWith('true', k) || str.startsWith('false', k) || str.startsWith('null', k)) return true;
                    if (v === '"') return /^"[^"\r\n]*"\s*(?:[:,\]}])/.test(str.slice(k));
                    return false;
                }
                return false;
            };
            let inStr = false;
            let esc = false;
            let fixed = '';
            for (let i = 0; i < input.length; i++) {
                const ch = input[i];
                if (esc) { fixed += ch; esc = false; continue; }
                if (ch === '\\') { fixed += ch; esc = true; continue; }
                if (ch === '"') {
                    if (inStr && fixInnerQuotes && !isClosingQuote(input, i)) {
                        fixed += '\\"';
                        continue;
                    }
                    inStr = !inStr;
                    fixed += ch;
                    continue;
                }
                if (inStr && ch === '\n') { fixed += '\\n'; continue; }
                if (inStr && ch === '\r') { continue; }
                if (inStr && ch === '\t') { fixed += '\\t'; continue; }
                fixed += ch;
            }
            return fixed;
        };
        try {
            return finalize(JSON.parse(repairStringLiterals(slice, false)));
        } catch (_) {}
        // Fallback: also escape unescaped ASCII double quotes inside JSON string values (e.g. quoted dialogue in guide)
        try {
            return finalize(JSON.parse(repairStringLiterals(slice, true)));
        } catch (_) {}
    }
    if (first >= 0) {
        const salvaged = salvageTruncatedJson(candidate.slice(first));
        if (salvaged) return finalize(salvaged);
    }
    return finalize(null);
}

export function normalizeCorpusConfig(raw, corpusId) {
    const cfg = raw && typeof raw === 'object' ? raw : {};
    const name = String(cfg.name || corpusId || 'LoreCodex').trim();
    const pf = cfg.prompt_framing && typeof cfg.prompt_framing === 'object' ? cfg.prompt_framing : {};
    const sg = cfg.spoiler_gate && typeof cfg.spoiler_gate === 'object' ? cfg.spoiler_gate : {};
    const ug = cfg.user_identity_guard && typeof cfg.user_identity_guard === 'object' ? cfg.user_identity_guard : {};
    const hier = cfg.hierarchy && typeof cfg.hierarchy === 'object' ? cfg.hierarchy : {};
    const grep = cfg.grep && typeof cfg.grep === 'object' ? cfg.grep : {};

    return {
        id: String(cfg.id || corpusId || 'default').trim(),
        name,
        description: String(cfg.description || '').trim(),
        language: String(cfg.language || 'zh-CN').trim(),
        world_premise:
            String(cfg.world_premise || '').trim() ||
            `当前语料库收录了《${name}》的完整故事章节与设定档案。你负责消解对话中的模糊指代，从目录树中定位并核实原始文本片段，供正文模型直接衔接。`,
        active_recall_triggers:
            String(cfg.active_recall_triggers || '').trim() ||
            '追忆往昔、今昔对比、角色心结暗涌、提及人物过往相处与旧事、或询问/涉及世界观设定、组织机构、器物装备与特定台词细节',
        skip_criteria:
            String(cfg.skip_criteria || '').trim() ||
            '完全属于与原著过往/世界观设定无关的纯日常琐事、普通闲聊且没有任何怀旧或设定查阅需求',
        aliases: Array.isArray(cfg.aliases) ? cfg.aliases : [],
        glossary: Array.isArray(cfg.glossary) ? cfg.glossary.map(String).filter(Boolean) : [],
        locked_aliases: Array.isArray(cfg.locked_aliases) ? cfg.locked_aliases.map(String).filter(Boolean) : [],
        locked_glossary: Array.isArray(cfg.locked_glossary) ? cfg.locked_glossary.map(String).filter(Boolean) : [],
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
                '【事实优先级】若原作片段细节与当前世界书/角色卡设定或本局对话已确认的新发展存在冲突，一律以本局当前时间线为准。',
        },
    };
}

export function fnv1aHex(str) {
    let h = 0x811c9dc5;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}
