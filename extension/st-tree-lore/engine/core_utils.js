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

function cleanCharacterName(raw) {
    const s = String(raw ?? '').trim();
    if (!s || s.length > 48 || /[\r\n<>{}]/.test(s)) return '';
    return s;
}

function dedupeCharacterList(list) {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
        const s = String(item ?? '').trim();
        if (!s) continue;
        const k = s.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(s);
    }
    return out;
}

function rewriteCharacterList(list, matchKeys, replacement) {
    if (!Array.isArray(list) || !list.length) return { changed: false, list };
    let changed = false;
    const next = [];
    const seen = new Set();
    for (const raw of list) {
        const s = String(raw ?? '').trim();
        if (!s) {
            changed = true;
            continue;
        }
        const k = s.toLowerCase();
        let val = s;
        if (matchKeys.has(k)) {
            changed = true;
            if (!replacement) continue;
            val = replacement;
        }
        const vk = val.toLowerCase();
        if (seen.has(vk)) {
            changed = true;
            continue;
        }
        seen.add(vk);
        next.push(val);
    }
    return { changed, list: changed ? next : list };
}

/**
 * Apply manual character edits (rename / merge / split / delete) to indexData & config.aliases in-place.
 * Skips worldbook arcs (arc_key starting with "lore_") whose characters field stores keywords.
 */
export function applyCharacterEdit(indexData, config, payload, textsData = null) {
    if (!indexData || !Array.isArray(indexData.arcs)) {
        const err = new Error('invalid indexData');
        err.statusCode = 400;
        throw err;
    }
    const action = String(payload?.action || '').trim().toLowerCase();
    const rawAliases = Array.isArray(config?.aliases) ? config.aliases : [];
    const aliasGroups = rawAliases
        .map((g) => (Array.isArray(g) ? dedupeCharacterList(g) : []))
        .filter((g) => g.length >= 2);

    const mutateArcs = (matchKeys, replacement) => {
        let updatedArcs = 0;
        let updatedScenes = 0;
        for (const arc of indexData.arcs) {
            if (String(arc?.arc_key || '').startsWith('lore_')) continue;
            const aRes = rewriteCharacterList(arc.characters, matchKeys, replacement);
            if (aRes.changed) {
                arc.characters = aRes.list;
                updatedArcs += 1;
            }
            for (const sc of arc.scenes || []) {
                const sRes = rewriteCharacterList(sc.characters, matchKeys, replacement);
                if (sRes.changed) {
                    sc.characters = sRes.list;
                    updatedScenes += 1;
                }
            }
        }
        return { updatedArcs, updatedScenes };
    };

    if (action === 'rename') {
        const from = cleanCharacterName(payload?.from);
        const to = cleanCharacterName(payload?.to);
        if (!from || !to) {
            const err = new Error('原人名与新人名均不能为空（且不超过 48 字）');
            err.statusCode = 400;
            throw err;
        }
        if (from === to) {
            const err = new Error('新人名与原人名相同');
            err.statusCode = 400;
            throw err;
        }
        const keepAsAlias = Boolean(payload?.keepAsAlias);
        const fromKey = from.toLowerCase();
        const toKey = to.toLowerCase();
        const matchKeys = new Set([fromKey]);
        const { updatedArcs, updatedScenes } = mutateArcs(matchKeys, to);

        const hitGroups = [];
        const restGroups = [];
        for (const grp of aliasGroups) {
            if (grp.some((m) => {
                const k = m.toLowerCase();
                return k === fromKey || k === toKey;
            })) {
                hitGroups.push(grp);
            } else {
                restGroups.push(grp);
            }
        }
        const merged = [to];
        if (keepAsAlias && fromKey !== toKey) merged.push(from);
        for (const grp of hitGroups) {
            for (const m of grp) {
                if (!keepAsAlias && m.toLowerCase() === fromKey) continue;
                merged.push(m);
            }
        }
        const finalGroup = dedupeCharacterList(merged);
        if (finalGroup.length >= 2) restGroups.push(finalGroup);
        if (config && typeof config === 'object') config.aliases = restGroups;

        return {
            action: 'rename',
            from,
            targetName: to,
            updatedArcs,
            updatedScenes,
            aliases: restGroups,
        };
    }

    if (action === 'merge') {
        const target = cleanCharacterName(payload?.target);
        const targetKey = target.toLowerCase();
        const rawSources = Array.isArray(payload?.sources) ? payload.sources : [];
        const cleanSources = dedupeCharacterList(rawSources.map(cleanCharacterName).filter(Boolean))
            .filter((s) => s.toLowerCase() !== targetKey);
        if (!target || !cleanSources.length) {
            const err = new Error('请指定有效的目标人名和至少一个待合并人名');
            err.statusCode = 400;
            throw err;
        }
        const keepAsAlias = payload?.keepAsAlias !== false;
        const sourceKeys = new Set(cleanSources.map((s) => s.toLowerCase()));
        const replaceKeys = new Set(sourceKeys);

        const targetGroups = [];
        const sourceGroups = [];
        const restGroups = [];
        for (const grp of aliasGroups) {
            const hitsTarget = grp.some((m) => m.toLowerCase() === targetKey);
            const hitsSource = grp.some((m) => sourceKeys.has(m.toLowerCase()));
            if (hitsTarget) {
                targetGroups.push(grp);
            } else if (hitsSource) {
                sourceGroups.push(grp);
                for (const m of grp) replaceKeys.add(m.toLowerCase());
            } else {
                restGroups.push(grp);
            }
        }

        const { updatedArcs, updatedScenes } = mutateArcs(replaceKeys, target);

        const merged = [target];
        if (keepAsAlias) {
            for (const grp of targetGroups) merged.push(...grp);
            merged.push(...cleanSources);
            for (const grp of sourceGroups) merged.push(...grp);
        } else {
            for (const grp of targetGroups) {
                for (const m of grp) {
                    if (!replaceKeys.has(m.toLowerCase())) merged.push(m);
                }
            }
        }
        const finalGroup = dedupeCharacterList(merged);
        if (finalGroup.length >= 2) restGroups.push(finalGroup);
        if (config && typeof config === 'object') config.aliases = restGroups;

        return {
            action: 'merge',
            targetName: target,
            mergedCount: cleanSources.length,
            updatedArcs,
            updatedScenes,
            aliases: restGroups,
        };
    }

    if (action === 'delete') {
        const rawNames = Array.isArray(payload?.names) ? payload.names : (payload?.name ? [payload.name] : []);
        const cleanNames = dedupeCharacterList(rawNames.map(cleanCharacterName).filter(Boolean));
        if (!cleanNames.length) {
            const err = new Error('请指定至少一个要删除的人名');
            err.statusCode = 400;
            throw err;
        }
        const deleteKeys = new Set(cleanNames.map((n) => n.toLowerCase()));
        for (const grp of aliasGroups) {
            if (grp[0] && deleteKeys.has(grp[0].toLowerCase())) {
                for (const m of grp) deleteKeys.add(m.toLowerCase());
            }
        }
        const { updatedArcs, updatedScenes } = mutateArcs(deleteKeys, null);
        const restGroups = aliasGroups
            .map((grp) => grp.filter((m) => !deleteKeys.has(m.toLowerCase())))
            .filter((grp) => grp.length >= 2);
        if (config && typeof config === 'object') config.aliases = restGroups;

        return {
            action: 'delete',
            deletedCount: cleanNames.length,
            updatedArcs,
            updatedScenes,
            aliases: restGroups,
        };
    }

    if (action === 'split') {
        const from = cleanCharacterName(payload?.from);
        const target = cleanCharacterName(payload?.target);
        const fromKey = from.toLowerCase();
        const targetKey = target.toLowerCase();
        if (!from || !target) {
            const err = new Error('原人名与要拆出的人名均不能为空（且不超过 48 字）');
            err.statusCode = 400;
            throw err;
        }
        if (fromKey === targetKey) {
            const err = new Error('要拆出的人名不能与原人名相同');
            err.statusCode = 400;
            throw err;
        }
        const rawTargetAliases = Array.isArray(payload?.targetAliases) ? payload.targetAliases : [];
        const targetMembers = dedupeCharacterList([target, ...rawTargetAliases.map(cleanCharacterName).filter(Boolean)])
            .filter((m) => m.toLowerCase() !== fromKey);
        const splitKeys = new Set(targetMembers.map((m) => m.toLowerCase()));

        const fromRemainingAliases = [];
        const existingTargetAliases = [];
        const restGroups = [];
        for (const grp of aliasGroups) {
            const hasFrom = grp.some((m) => m.toLowerCase() === fromKey);
            const hasTarget = grp.some((m) => m.toLowerCase() === targetKey);
            if (hasFrom) {
                const kept = grp.filter((m) => !splitKeys.has(m.toLowerCase()));
                for (const m of kept) {
                    if (m.toLowerCase() !== fromKey) fromRemainingAliases.push(m);
                }
                if (kept.length >= 2) restGroups.push(kept);
            } else if (hasTarget) {
                existingTargetAliases.push(...grp);
            } else {
                const kept = grp.filter((m) => !splitKeys.has(m.toLowerCase()));
                if (kept.length >= 2) restGroups.push(kept);
            }
        }
        const newTargetGroup = dedupeCharacterList([target, ...targetMembers, ...existingTargetAliases])
            .filter((m) => m.toLowerCase() !== fromKey);
        if (newTargetGroup.length >= 2) restGroups.push(newTargetGroup);
        if (config && typeof config === 'object') config.aliases = restGroups;

        const fromTerms = dedupeCharacterList([from, ...fromRemainingAliases]).map((s) => s.toLowerCase());
        const targetTerms = newTargetGroup.map((s) => s.toLowerCase());
        const matchesTerms = (haystack, ownTerms, otherTerms) => {
            if (!haystack) return false;
            for (const term of ownTerms) {
                if (!term) continue;
                const longerOthers = otherTerms.filter((o) => o.length > term.length && o.includes(term));
                let text = haystack;
                if (longerOthers.length) {
                    for (const o of longerOthers) text = text.split(o).join(' ');
                }
                if (text.includes(term)) return true;
            }
            return false;
        };

        let updatedArcs = 0;
        let updatedScenes = 0;
        let movedScenes = 0;
        let sharedScenes = 0;
        let keptScenes = 0;
        for (const arc of indexData.arcs) {
            if (String(arc?.arc_key || '').startsWith('lore_')) continue;
            const scenes = Array.isArray(arc.scenes) ? arc.scenes : [];
            let arcTouched = false;
            for (const sc of scenes) {
                const chars = Array.isArray(sc.characters) ? sc.characters : [];
                if (!chars.some((c) => String(c || '').trim().toLowerCase() === fromKey)) continue;
                const rawEntry = textsData && typeof textsData === 'object' ? textsData[sc.node_id] : null;
                const body = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '');
                const hay = [sc.title, sc.summary, body].filter(Boolean).join('\n').toLowerCase();
                const hasTarget = matchesTerms(hay, targetTerms, fromTerms);
                const hasFrom = matchesTerms(hay, fromTerms, targetTerms);
                if (hasTarget && !hasFrom) {
                    const next = dedupeCharacterList(
                        chars.map((c) => (String(c || '').trim().toLowerCase() === fromKey ? target : c))
                    );
                    sc.characters = next;
                    movedScenes += 1;
                    updatedScenes += 1;
                    arcTouched = true;
                } else if (hasTarget && hasFrom) {
                    sharedScenes += 1;
                    if (!chars.some((c) => String(c || '').trim().toLowerCase() === targetKey)) {
                        sc.characters = dedupeCharacterList([...chars, target]);
                        updatedScenes += 1;
                        arcTouched = true;
                    }
                } else {
                    keptScenes += 1;
                }
            }
            if (arcTouched && scenes.length) {
                const sceneHasFrom = scenes.some((sc) =>
                    (sc.characters || []).some((c) => String(c || '').trim().toLowerCase() === fromKey)
                );
                const sceneHasTarget = scenes.some((sc) =>
                    (sc.characters || []).some((c) => String(c || '').trim().toLowerCase() === targetKey)
                );
                const prevArcChars = Array.isArray(arc.characters) ? arc.characters : [];
                let nextArcChars = prevArcChars.slice();
                if (!sceneHasFrom) {
                    nextArcChars = nextArcChars.filter((c) => String(c || '').trim().toLowerCase() !== fromKey);
                }
                if (sceneHasTarget && !nextArcChars.some((c) => String(c || '').trim().toLowerCase() === targetKey)) {
                    nextArcChars.push(target);
                }
                nextArcChars = dedupeCharacterList(nextArcChars);
                if (
                    nextArcChars.length !== prevArcChars.length ||
                    nextArcChars.some((c, i) => c !== prevArcChars[i])
                ) {
                    arc.characters = nextArcChars;
                    updatedArcs += 1;
                }
            } else if (!scenes.length && Array.isArray(arc.characters) && arc.characters.some((c) => String(c || '').trim().toLowerCase() === fromKey)) {
                const hay = [arc.title, arc.summary].filter(Boolean).join('\n').toLowerCase();
                const hasTarget = matchesTerms(hay, targetTerms, fromTerms);
                const hasFrom = matchesTerms(hay, fromTerms, targetTerms);
                if (hasTarget && !hasFrom) {
                    arc.characters = dedupeCharacterList(
                        arc.characters.map((c) => (String(c || '').trim().toLowerCase() === fromKey ? target : c))
                    );
                    updatedArcs += 1;
                } else if (hasTarget && hasFrom && !arc.characters.some((c) => String(c || '').trim().toLowerCase() === targetKey)) {
                    arc.characters = dedupeCharacterList([...arc.characters, target]);
                    updatedArcs += 1;
                }
            }
        }

        return {
            action: 'split',
            from,
            targetName: target,
            movedScenes,
            sharedScenes,
            keptScenes,
            updatedArcs,
            updatedScenes,
            aliases: restGroups,
        };
    }

    const err = new Error(`unsupported character edit action: ${action || '(empty)'}`);
    err.statusCode = 400;
    throw err;
}
