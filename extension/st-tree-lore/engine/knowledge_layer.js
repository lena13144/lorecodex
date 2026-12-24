/**
 * LoreCodex Unified Knowledge Layer & Prompt Assembler
 *
 * Bridges LoreSense (fast recall), Role Wiki (card/worldline knowledge),
 * Canon Profiles (reusable canon baselines), Session Memory (current chat deltas),
 * and Tree Agent (scene understanding + canon evidence retrieval) under shared
 * entity identities, explicit knowledge layers, and a single prompt assembler.
 */

import { visibleWikiPages, wikiSections, sessionPageId, canonAliases, mentionOffset } from './role_wiki.js';

export const KNOWLEDGE_LAYERS = Object.freeze({
    SESSION: 'L1_session',
    CARD_WIKI: 'L2_card_wiki',
    WORLDBOOK: 'L2_worldbook',
    CANON_PROFILE: 'L3_canon_profile',
    CANON_SCENE: 'L4_canon_scene',
});

export const LAYER_LABELS = Object.freeze({
    [KNOWLEDGE_LAYERS.SESSION]: '本局记忆 (L1 · 最高优先)',
    [KNOWLEDGE_LAYERS.CARD_WIKI]: '本卡 Wiki (L2 · 当前世界线设定)',
    [KNOWLEDGE_LAYERS.WORLDBOOK]: '世界书设定 (L2 · 当前卡/全局)',
    [KNOWLEDGE_LAYERS.CANON_PROFILE]: '原作人物档案 (L3 · 跨卡原作基线)',
    [KNOWLEDGE_LAYERS.CANON_SCENE]: '原著正文与考据 (L4 · 最终可追溯证据)',
});

function splitTitleAliases(title) {
    return String(title || '')
        .replace(/^原作\s*[·・:：]\s*/, '')
        .split(/[（()）/、,，|｜·・]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && s.length <= 48 && !/^\d+$/.test(s));
}

/**
 * Shared entity/alias resolver backed by corpus aliases (and optional extra groups).
 * Maps any alias (e.g. "HK416", "416", "可露凯") to one canonical entityId + full alias list.
 */
export function createEntityResolver(rawAliases = {}) {
    const termToCanon = new Map();
    const canonToGroup = new Map();

    const registerGroup = (canonical, list) => {
        const cleanCanon = String(canonical || '').trim();
        if (!cleanCanon) return;
        const canonKey = cleanCanon.toLowerCase();
        const existingKey = termToCanon.get(canonKey) || canonKey;
        const groupSet = canonToGroup.get(existingKey) || new Set();
        const allTerms = canonAliases(cleanCanon, list);
        for (const t of allTerms) {
            groupSet.add(t);
            const low = t.toLowerCase();
            if (!termToCanon.has(low)) termToCanon.set(low, existingKey);
        }
        canonToGroup.set(existingKey, groupSet);
    };

    if (Array.isArray(rawAliases)) {
        for (const item of rawAliases) {
            if (Array.isArray(item) && item.length) {
                registerGroup(item[0], item.slice(1));
            } else if (item && typeof item === 'object' && item.canonical) {
                registerGroup(item.canonical, item.aliases);
            }
        }
    } else if (rawAliases && typeof rawAliases === 'object') {
        for (const [k, v] of Object.entries(rawAliases)) {
            registerGroup(k, Array.isArray(v) ? v : v ? [v] : []);
        }
    }

    const resolveId = (name) => {
        const clean = String(name || '').trim();
        if (!clean) return '';
        const low = clean.toLowerCase();
        return termToCanon.get(low) || low;
    };

    const expand = (name) => {
        const clean = String(name || '').trim();
        if (!clean) return [];
        const id = resolveId(clean);
        const group = canonToGroup.get(id);
        return group ? [...group] : [clean];
    };

    const inferFromTitleAndMeta = (title, explicitEntityIds = [], explicitAliases = []) => {
        const entityIds = new Set();
        const aliasSet = new Set();
        const addTerm = (term) => {
            const clean = String(term || '').trim();
            if (!clean || clean.length < 2 || /^\d+$/.test(clean)) return;
            const id = resolveId(clean);
            if (id) entityIds.add(id);
            for (const a of expand(clean)) {
                if (a.length >= 2 && !/^\d+$/.test(a)) aliasSet.add(a);
            }
        };
        for (const eid of Array.isArray(explicitEntityIds) ? explicitEntityIds : []) addTerm(eid);
        for (const a of Array.isArray(explicitAliases) ? explicitAliases : []) addTerm(a);
        for (const part of splitTitleAliases(title)) addTerm(part);
        return { entityIds: [...entityIds], aliases: [...aliasSet] };
    };

    const findMentionedEntityIds = (text) => {
        const raw = String(text || '');
        if (!raw) return [];
        const found = new Set();
        for (const [canonKey, group] of canonToGroup.entries()) {
            for (const term of group) {
                if (term.length < 2 || /^\d+$/.test(term)) continue;
                if (mentionOffset(raw, term) >= 0) {
                    found.add(canonKey);
                    break;
                }
            }
        }
        return [...found];
    };

    return {
        resolveId,
        expand,
        inferFromTitleAndMeta,
        findMentionedEntityIds,
        toAliasMap() {
            const out = {};
            for (const [, group] of canonToGroup.entries()) {
                const arr = [...group];
                if (arr.length) out[arr[0]] = arr.slice(1);
            }
            return out;
        },
    };
}

export function detectMissingCanonEntities({ mentionedEntities = [], canonProfiles = [], entityResolver = null, queuedNames = [] } = {}) {
    const covered = new Set();
    const keys = name => [name.toLowerCase(), entityResolver?.resolveId(name) || name.toLowerCase()];
    for (const raw of [...canonProfiles.map(p => p?.name), ...queuedNames]) {
        if (typeof raw === 'string') keys(raw.trim()).forEach(key => covered.add(key));
    }
    const missing = [];
    const valid = name => name && name.length <= 48 && !/[\r\n<>{}]/.test(name);
    for (const raw of mentionedEntities) {
        const name = typeof raw === 'string' ? raw.trim() : '';
        if (!valid(name)) continue;
        const display = entityResolver?.expand(name)?.[0]?.trim() || name;
        const ids = [...keys(name), display.toLowerCase()];
        if (!valid(display) || ids.some(key => covered.has(key))) continue;
        ids.forEach(key => covered.add(key));
        missing.push(display);
    }
    return missing;
}

/**
 * Adapt visible Role Wiki pages (L2) and approved Canon Profiles (L3) into
 * LoreSense-compatible entries so LoreSense performs unified fast recall across
 * ST worldbooks, card Wiki pages, and canon profiles using shared aliases.
 */
export function wikiToLoreSenseEntries(wiki, { maxOrder = null, entityResolver = null } = {}) {
    if (!wiki) return [];
    const resolver = entityResolver || createEntityResolver();
    const pages = visibleWikiPages(wiki, maxOrder);
    const out = [];
    let idx = 0;

    for (const page of pages.values()) {
        if (page.id === sessionPageId) continue;
        const isCanon = page.id.startsWith('@canon-');
        const layer = isCanon ? KNOWLEDGE_LAYERS.CANON_PROFILE : KNOWLEDGE_LAYERS.CARD_WIKI;
        const sections = wikiSections(page.body).map((s) => s.name);
        const { entityIds, aliases } = resolver.inferFromTitleAndMeta(
            page.title,
            page.entityIds || (page.entityId ? [page.entityId] : []),
            page.aliases || []
        );
        const keys = [...new Set([
            ...aliases,
            ...splitTitleAliases(page.title),
        ])].filter((k) => k.length >= 2);

        const scopeHint = page.scope ? `适用范围:${page.scope}` : (isCanon ? '跨卡原作基线' : '当前角色卡设定');
        const sectionHint = sections.length ? `小节:${sections.join('、')}` : '';

        out.push({
            id: `wiki:${page.id}`,
            uid: `wiki:${page.id}`,
            bookId: isCanon ? 'lorecodex:canon' : 'lorecodex:wiki',
            bookName: isCanon ? '原作人物档案' : '角色 Wiki',
            title: page.title,
            content: page.body,
            keys,
            secondaryKeys: [],
            constant: false,
            disabled: false,
            selective: false,
            selectiveLogic: 0,
            useRegex: false,
            caseSensitive: false,
            matchWholeWords: false,
            order: isCanon ? 120 + idx : 90 + idx,
            position: 4,
            depth: 3,
            probability: 100,
            group: '',
            groupWeight: 100,
            groupOverride: false,
            sticky: 0,
            cooldown: 0,
            delay: 0,
            excludeRecursion: false,
            preventRecursion: false,
            skillMeta: {
                description: `[${LAYER_LABELS[layer]}] ${page.title}${sectionHint ? ' · ' + sectionHint : ''}`,
                triggerWhen: `当剧情涉及${keys.length ? keys.slice(0, 8).join('、') : page.title}（${scopeHint}）时触发`,
            },
            chars: page.body.length,
            _bookSource: isCanon ? 'canon' : 'wiki',
            _layer: layer,
            _wikiId: page.id,
            _entityIds: entityIds,
            _sections: sections,
            _order: page.order ?? null,
            ...(isCanon ? { _sliced: page.sliced, _slicedOrder: page.slicedOrder, _hiddenFactCount: page.hiddenFactCount } : {}),
        });
        idx++;
    }
    return out;
}

/**
 * Summarize LoreSense unified fast recall for the Tree Agent so the Agent knows
 * exactly what ST worldbook entries, card Wiki pages, and canon profiles were
 * recalled before deciding whether to keep/trim them or dig deeper.
 */
export function summarizeFastRecallForAgent(recallResult, { previewChars = 180 } = {}) {
    if (!recallResult || typeof recallResult !== 'object') return null;
    const selected = Array.isArray(recallResult.selected) ? recallResult.selected : [];
    const worldbook = [];
    const wikiHits = [];

    for (const item of selected) {
        const entry = item?.entry || item;
        if (!entry) continue;
        const src = entry._bookSource || 'st';
        const snippet = String(entry.skillMeta?.description || entry.content || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, previewChars);
        if (src === 'wiki' || src === 'canon') {
            wikiHits.push({
                id: entry._wikiId || String(item.id || '').replace(/^wiki:/, ''),
                title: item.title || entry.title || '',
                layer: entry._layer || (src === 'canon' ? KNOWLEDGE_LAYERS.CANON_PROFILE : KNOWLEDGE_LAYERS.CARD_WIKI),
                entity_ids: Array.isArray(entry._entityIds) ? entry._entityIds : [],
                sections: Array.isArray(entry._sections) ? entry._sections : [],
                sources: Array.isArray(item.sources) ? item.sources : [],
                reason: item.reason || '',
                score: Number(item.score ?? 0),
            });
        } else {
            worldbook.push({
                id: String(item.id ?? entry.id ?? ''),
                title: item.title || entry.title || '',
                book: entry.bookName || '',
                sources: Array.isArray(item.sources) ? item.sources : [],
                reason: item.reason || '',
                score: Number(item.score ?? 0),
                preview: snippet,
            });
        }
    }

    const mentionedEntities = Array.isArray(recallResult.trace?.query?.mentionedEntities)
        ? recallResult.trace.query.mentionedEntities
        : [];

    if (!worldbook.length && !wikiHits.length && !mentionedEntities.length) return null;
    return {
        modeUsed: recallResult.modeUsed || 'local',
        mentionedEntities,
        worldbook,
        wiki: wikiHits,
    };
}

function escapeNonMacroBraces(text) {
    return String(text || '').replace(/\{\{(?!\s*(?:char|user)\s*\}\})/gi, '｛｛');
}

function defaultEscapeClosingTag(text, xmlTag) {
    const safeTag = String(xmlTag || 'lorecodex_memory').replace(/[^a-zA-Z0-9_-]/g, '') || 'lorecodex_memory';
    return String(text || '').replace(new RegExp(`</\\s*${safeTag}\\s*>`, 'gi'), `&lt;/${xmlTag}&gt;`);
}

/**
 * Single Unified Prompt Assembler for the writing model.
 * Orders knowledge explicitly by layer priority:
 *   L1 Session Memory -> L2 Card Wiki & Worldbook -> L3 Canon Profiles -> L4 Canon Evidence & Guide
 * Deduplicates by ID, preserves multi-layer profiles for the same entity instead of silently
 * dropping canon layers, and emits a single prompt-cache-friendly XML block.
 */
export function assembleUnifiedPrompt({
    framing = {},
    data = {},
    cfg = {},
    wikiPages = [],
    worldbookEntries = [],
    processorSections = [],
    omittedSceneIds = null,
    maxPromptChars = 0,
    escapeClosingXmlTag = defaultEscapeClosingTag,
} = {}) {
    const scenes = Array.isArray(data.scenes) ? data.scenes : [];
    const chunks = Array.isArray(data.chunks) ? data.chunks : [];
    const outlines = Array.isArray(data.outlines) ? data.outlines : [];
    const profiles = Array.isArray(data.profiles) ? data.profiles : [];
    const relations = Array.isArray(data.relations) ? data.relations : [];

    const seenWiki = new Set();
    const sessionBlocks = [];
    const cardWikiBlocks = [];
    const canonProfileBlocks = [];

    for (const p of Array.isArray(wikiPages) ? wikiPages : []) {
        if (!p || !p.id || seenWiki.has(p.id)) continue;
        seenWiki.add(p.id);
        const safeBody = escapeNonMacroBraces(p.body || '');
        if (!safeBody.trim()) continue;
        if (p.id === sessionPageId) {
            sessionBlocks.push(`【${LAYER_LABELS[KNOWLEDGE_LAYERS.SESSION]} · 历史对话摘录，以当前对话为准】\n${safeBody}`);
        } else if (p.id.startsWith('@canon-')) {
            const stage = p.sliced ? ` · 已按当前进度(序 <= ${p.slicedOrder})安全切片，隐藏 ${p.hiddenFactCount} 条后期事实` : '';
            canonProfileBlocks.push(`【${LAYER_LABELS[KNOWLEDGE_LAYERS.CANON_PROFILE]} · 仅继承人物性格底色、行为反应模式与当前允许时间线内的过往；当前同人卡设(L2)与本局记忆(L1)对世界观、关系与当下认知状态优先，严禁强行套用其他时间线记忆${stage}】\n### ${p.title}\n${safeBody}`);
        } else {
            cardWikiBlocks.push(`【${LAYER_LABELS[KNOWLEDGE_LAYERS.CARD_WIKI]} · 扮演参考，示例不代表原作事件】\n### ${p.title}\n${safeBody}`);
        }
    }

    const seenWb = new Set();
    const wbItems = [];
    for (const item of Array.isArray(worldbookEntries) ? worldbookEntries : []) {
        const entry = item?.entry || item;
        if (!entry) continue;
        const id = String(item?.id ?? entry.id ?? entry.uid ?? '');
        if (id && seenWb.has(id)) continue;
        if (id) seenWb.add(id);
        const title = String(item?.title || entry.title || entry.comment || '').trim();
        const body = escapeNonMacroBraces(String(entry.content || '').trim());
        if (!body) continue;
        wbItems.push(title ? `### ${title}\n${body}` : body);
    }
    const worldbookBlock = wbItems.length
        ? `【${LAYER_LABELS[KNOWLEDGE_LAYERS.WORLDBOOK]}】\n${wbItems.join('\n\n')}`
        : '';

    const profLines = profiles.slice(0, 3);
    const profBlock = profLines.length
        ? `\n\n【角色档案参考】\n` + profLines.map((p) => `《${p.tag}》\n${String(p.text || '').slice(0, 700)}`).join('\n\n')
        : '';
    const relLines = relations.slice(0, 8);
    const relBlock = relLines.length ? `\n\n【实体关系图谱】\n${relLines.join('\n')}` : '';

    const guideBlock = data.guide
        ? `\n\n【记忆导读${data.timeline_note ? ' | ' + data.timeline_note : ''}】\n${data.guide}`
        : '';

    const outlineBlock = outlines.length
        ? `\n\n【跨篇章宏观脉络大纲】\n` + outlines.map((o) =>
            `《${o.title} [${o.arc_id}]》（${o.category} · ${o.scene_count}幕）\n概要：${o.description || ''}\n${o.outline_text}`
        ).join('\n\n')
        : '';

    // Keep the original evidence gate for profiles, relations and progress even if all scenes are omitted.
    const visibleScenes = omittedSceneIds?.size ? scenes.filter(s => {
        const id = typeof s.nodeId === 'string' ? s.nodeId : s.node_id;
        return s._lcSource !== 'retrieved' || typeof id !== 'string' || !omittedSceneIds.has(id.trim());
    }) : scenes;
    const sceneBlock = visibleScenes.length
        ? '\n\n' + visibleScenes.map((s, i) => {
            const povNote = (cfg.pov && s.present === false) ? ` | 注：${cfg.pov}当时不在场，仅作背景或转述记忆` : '';
            const cat = s.category ? ` (${s.category})` : '';
            const st = s.title ? ` | ${s.title}` : '';
            const ord = s.order !== null && s.order !== undefined ? ` | 序${s.order}` : '';
            return `【原著场景 ${i + 1} | ${s.arc_title || ''}${cat}${st}${ord} [node:${s.node_id}]${povNote}】\n${s.text}`;
        }).join('\n\n')
        : '';

    const chunkBlock = chunks.length
        ? '\n\n' + chunks.map((c, i) =>
            `【设定/补全词条 ${i + 1} | ${c.era || ''}${c.tag || c.group}${c.chapter ? ' | 所属：' + c.chapter : ''}】\n${c.text}`
        ).join('\n\n')
        : '';

    const spoilerNote = data.max_order
        ? `\n【防剧透进度锁定】当前仅解锁至进度序 <= ${data.max_order} 的已知章节，请严守角色当下认知边界。`
        : '';

    const hasCanonEvidence = Boolean(scenes.length || chunks.length || outlines.length || data.guide);
    const canonBlock = hasCanonEvidence
        ? `${framing.header || ''}\n${framing.priorityRule || ''}${spoilerNote}${guideBlock}${outlineBlock}${profBlock}${sceneBlock}${chunkBlock}${relBlock}`.trim()
        : '';

    const sections = [
        ...sessionBlocks,
        ...cardWikiBlocks,
        worldbookBlock,
        ...canonProfileBlocks,
        canonBlock,
    ].filter(Boolean);

    const extraRefItems = [];
    for (const item of Array.isArray(processorSections) ? processorSections : []) {
        const rawText = typeof item === 'string' ? item : item?.text;
        const text = typeof rawText === 'string' ? rawText.trim() : '';
        if (!text) continue;
        const label = typeof item === 'object' && typeof item?.label === 'string' && item.label.trim()
            ? item.label.trim()
            : '';
        extraRefItems.push(label ? `### ${label}\n${text}` : text);
    }

    if (!sections.length && !extraRefItems.length) {
        return { text: '', hasContent: false, worldbookCount: 0, wikiCount: 0 };
    }

    if (extraRefItems.length) {
        const refBlock = `【第三方表演参考 · 仅作表达与演绎补充，优先级低于上文原著证据、人物档案与防剧透边界】\n${extraRefItems.join('\n\n')}`;
        const budget = Number.isFinite(maxPromptChars) && maxPromptChars > 0 ? Math.floor(maxPromptChars) : 0;
        const baseLen = sections.join('\n\n').length;
        const addedLen = sections.length ? (2 + refBlock.length) : refBlock.length;
        if (!budget || (baseLen + addedLen <= budget)) {
            sections.push(refBlock);
        }
    }

    if (!sections.length) {
        return { text: '', hasContent: false, worldbookCount: 0, wikiCount: 0 };
    }

    const xmlTag = String(framing.xmlTag || 'lorecodex_memory').replace(/[^a-zA-Z0-9_-]/g, '') || 'lorecodex_memory';
    const safeBody = escapeClosingXmlTag(sections.join('\n\n'), xmlTag);
    return {
        text: `<${xmlTag}>\n${safeBody}\n</${xmlTag}>`,
        hasContent: true,
        worldbookCount: wbItems.length,
        wikiCount: seenWiki.size,
    };
}
