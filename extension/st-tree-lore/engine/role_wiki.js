import { isExternalIndexedEntry } from './loresense/worldbook_adapter.js';

// A turn sees only the current card's approved pages, never the editor or its source snapshots.
export function wikiStorageKey(ctx, corpus) {
    const avatar = ctx?.characters?.[ctx.characterId]?.avatar;
    if (!avatar || (ctx.groupId != null && ctx.groupId !== '')) return '';
    return 'role_wiki:' + JSON.stringify([avatar, corpus || '']);
}

export function cardRoleKey(wikiKey) {
    return wikiKey ? 'card_roles:' + wikiKey : '';
}

const adaptationScope = '本卡适配，原作经历不自动成立';

// Approved adaptations are L2 card pages, independent of shared L3 profiles and the optional Wiki.
// A role handed to a native lorebook (role.native) is injected by SillyTavern, never by us.
export function activeCardRoles(store, maxOrder) {
    return (store?.roles || []).filter(p => p.enabled && !p.native && wikiPageValid(p) && cleanCanonCard(p.body)
        && !(maxOrder > 0 && p.order > maxOrder)).map(({ id, title, body, order, name, aliases }) =>
        ({ id, title, body, order, aliases: aliases || [name], entityId: name, scope: adaptationScope }));
}

export function cardWikiSources(card, book) {
    const data = card?.data || card || {};
    const rows = [];
    const add = (title, text) => {
        if (typeof text !== 'string' || !text.trim() || /<script\b|\{\{\s*(?:setvar|addvar|run)\b/i.test(text)) return;
        rows.push({ title: String(title).trim().slice(0, 100), body: text });
    };
    for (const [field, label] of Object.entries({
        description: '角色描述', personality: '性格', scenario: '情境', mes_example: '对话示例', first_mes: '开场白',
    })) add(label, data[field] ?? card?.[field]);
    if (Array.isArray(data.alternate_greetings)) data.alternate_greetings.forEach((s, i) => add('备选开场 ' + (i + 1), s));
    const entries = book?.entries ?? data.character_book?.entries ?? card?.character_book?.entries ?? {};
    for (const [key, e] of Object.entries(entries)) {
        if (!e || e.disable || e.disabled || e.enabled === false) continue;
        // A memory export in a bound worldbook belongs to one chat, not the shared character.
        if (isExternalIndexedEntry(e)) continue;
        add(e.comment || e.title || e.name || '条目 ' + (e.uid ?? e.id ?? key), e.content || e.text);
    }
    return rows;
}

export function wikiPageValid(page) {
    return typeof page?.title === 'string' && page.title.trim() && page.title.length <= 100 &&
        typeof page.body === 'string' && page.body.trim() &&
        (page.order === null || (Number.isSafeInteger(page.order) && page.order > 0));
}

export const profileHeadings = ['核心设定', '口吻与称呼', '行为习惯', '扮演禁忌', '人际关系', '认知边界', '秘密', '非事实示例', '过往历程', '原作出处', '卡设差异'];
export const memoryHeadings = ['当前状态', '约定进展', '已知事实', '认知变化'];
export const sessionPageId = '@session';

// Only unique level-two headings are addressable. Keep source offsets for lossless edits.
export function wikiSections(body) {
    const parts = [];
    const names = new Set(), duplicates = new Set();
    let fence = '';
    for (const line of body.matchAll(/^.*$/gm)) {
        const mark = line[0].match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
        if (fence) {
            if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = '';
        } else if (mark) fence = mark[1];
        else {
            const name = line[0].match(/^##[ \t]+(.+)$/)?.[1].trim();
            if (!name) continue;
            if (names.has(name)) duplicates.add(name);
            names.add(name);
            parts.push({ name, start: line.index, content: line.index + line[0].length });
        }
    }
    for (const [i, part] of parts.entries()) part.end = parts[i + 1]?.start ?? body.length;
    return parts.filter(p => p.name.length <= 60 && !duplicates.has(p.name));
}

export function normalizeLockedSections(list, card = '') {
    if (!Array.isArray(list)) return [];
    const names = card && new Set(wikiSections(card).map(p => p.name));
    const locks = new Set();
    for (const value of list) {
        if (typeof value !== 'string' || /[<>{}\r\n]/.test(value)) continue;
        const name = value.trim();
        if (name && name.length <= 60 && (!names || names.has(name))) locks.add(name);
        if (locks.size === 12) break;
    }
    return [...locks];
}

export function checkLockedCardSections(nextCard, priorCard, lockedSections = []) {
    const next = wikiSections(nextCard);
    const violated = [];
    for (const p of wikiSections(priorCard)) {
        if (!lockedSections.includes(p.name)) continue;
        const q = next.find(part => part.name === p.name);
        if (!q || nextCard.slice(q.start, q.content) !== priorCard.slice(p.start, p.content) ||
            nextCard.slice(q.content, q.end).trim() !== priorCard.slice(p.content, p.end).trim()) {
            violated.push(p.name);
        }
    }
    return { ok: !violated.length, violated };
}

export function patchWikiSection(page, section, body) {
    const parts = wikiSections(page.body);
    const part = parts.find(p => p.name === section);
    if (!part || page.lockedSections?.includes(section) || !body?.trim() || /^##[ \t]/m.test(body)) return null;
    const next = page.body.slice(0, part.content) + '\n' + body.trim() + '\n\n' + page.body.slice(part.end);
    if (JSON.stringify(wikiSections(next).map(p => p.name)) !== JSON.stringify(parts.map(p => p.name))) return null;
    return next;
}

export function sessionStorageKey(wikiKey, chatId) {
    return wikiKey && typeof chatId === 'string' && chatId.trim() ? 'session:' + JSON.stringify([wikiKey, chatId]) : '';
}

// A different swipe or an edit invalidates updates from that point forward.
// Ignore replies after the last user message so a reroll cannot remember its discarded answer.
export function sessionState(chat, stored) {
    let through = chat.length - 1;
    while (through >= 0 && (!chat[through]?.is_user || chat[through].is_system || !chat[through].mes)) through--;
    const history = [];
    let hash = 2166136261;
    const stamps = new Map((stored?.history || []).map(e => [e.through, e]));
    for (let i = 0; i <= through; i++) {
        const m = chat[i];
        const text = JSON.stringify([m?.is_user, m?.is_system, m?.name, m?.mes]);
        for (let j = 0; j < text.length; j++) hash = Math.imul(hash ^ text.charCodeAt(j), 16777619);
        const entry = stamps.get(i);
        if (entry && entry.hash === hash) history.push(entry);
    }
    const latest = rows => [...new Map(rows.map(e => [e.section, e])).values()];
    return { through, hash, history, items: latest(history), priorItems: latest(history.filter(e => e.through < through)) };
}

export function sessionUpdate(proposal, state, chat, clean, maxOrder) {
    const section = proposal?.section;
    const quote = typeof proposal?.quote === 'string' ? proposal.quote.trim() : '';
    if (!memoryHeadings.includes(section) || quote.length < 4 || quote.length > 160 || /[\r\n]|\{\{/.test(quote)) return null;
    if (state.history.at(-1)?.through === state.through || state.items.some(e => e.section === section && e.quote === quote)) return null;
    for (let i = state.through; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system || !m.mes || String(m.mes).startsWith('[Pi 工作流]')) continue;
        if (i !== state.through && m.is_user) break;
        if (String(m.mes).includes(quote) && clean(m.mes).includes(quote)) {
            return { section, quote, speaker: m.is_user ? '用户' : '角色', floor: i + 1, through: state.through, hash: state.hash, limit: maxOrder || null };
        }
        if (!m.is_user) break;
    }
    return null;
}

export const canonSections = ['身份与来历', '性格与行为', '口吻与称呼', '原初记忆', '与主角的关系', '认知边界'];

export function canonStorageKey(corpus) {
    return corpus ? 'canon_roles:' + JSON.stringify(corpus) : '';
}

export function canonAliases(name, aliases = []) {
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean) return [];
    const seen = new Set([clean.toLowerCase()]);
    const out = [clean];
    for (const raw of Array.isArray(aliases) ? aliases : []) {
        const t = String(raw || '').trim();
        if (!t || t.length > 48 || /[\r\n<>{}]/.test(t)) continue;
        if (/^\d{1,2}$/.test(t)) continue;
        const low = t.toLowerCase();
        if (seen.has(low)) continue;
        seen.add(low);
        out.push(t);
    }
    return out;
}

export function mentionOffset(text, term) {
    if (typeof text !== 'string' || !term) return -1;
    if (!/^[a-z0-9._-]+$/i.test(term)) return text.indexOf(term);
    if (!text.toLowerCase().includes(term.toLowerCase())) return -1;
    const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.search(new RegExp('(?<![a-z0-9])' + esc + '(?![a-z0-9])', 'i'));
}

export function textMentionsAny(text, terms) {
    return Array.isArray(terms) && terms.some(term => mentionOffset(text, term) >= 0);
}

export function cleanCanonCard(card) {
    if (typeof card !== 'string') return '';
    const body = card.replace(/\r\n?/g, '\n').trim();
    if (!body || body.length > 8000 || /[<>{}]/.test(body)) return '';
    const parts = wikiSections(body);
    if (parts.length < 2 || parts.some(p => !p.name || p.name.length > 60)) return '';
    if (new Set(parts.map(p => p.name)).size !== parts.length) return '';
    return body;
}

export function auditCanonCardLocally(card, facts = [], sceneFor = null) {
    const body = cleanCanonCard(card);
    const issues = [];
    let checkedQuotes = 0;
    if (!body) issues.push({ severity: 'error', category: 'invalid_card', detail: '扮演卡格式无效。' });
    if (/\[(?:s\d+|(?:node|arc):[^\]\n]+)\]/i.test(body)) {
        issues.push({ severity: 'error', category: 'leaked_node_id', detail: '请删除扮演卡中的幕或篇章编号。' });
    }
    const scenes = new Map();
    for (const match of body.matchAll(/「([^」]*)」|『([^』]*)』|“([^”]*)”/g)) {
        const quote = (match[1] ?? match[2] ?? match[3]).trim();
        if (quote.length < 4) continue;
        checkedQuotes++;
        if (facts.some(f => f.quote.includes(quote))) continue;
        if (sceneFor && facts.some(({ node_id }) => {
            if (!scenes.has(node_id)) scenes.set(node_id, sceneFor(node_id)?.text || '');
            return scenes.get(node_id).includes(quote);
        })) continue;
        issues.push({ severity: 'error', category: 'unverified_quote', quote, detail: '未核实原句：' + quote });
    }
    return { ok: !issues.length, issues, checkedQuotes };
}

export function normalizeCanonAudit(audit) {
    const clean = (value, limit) => typeof value === 'string' ? value.slice(0, limit).replace(/[<>{}]/g, '').trim() : '';
    const issues = Array.isArray(audit.issues) ? audit.issues.slice(0, 20).map(issue => ({
        severity: issue?.severity === 'warn' ? 'warn' : 'error',
        category: clean(issue?.category, 40) || 'other',
        detail: clean(issue?.detail, 300) || '请人工复核。',
    })) : [];
    return {
        status: issues.length || audit.status === 'issues' ? 'issues' : audit.status === 'passed' ? 'passed' : 'unchecked',
        issues,
        checkedQuotes: Number.isSafeInteger(audit.checkedQuotes) ? Math.max(0, Math.min(8000, audit.checkedQuotes)) : 0,
        ...(Number.isSafeInteger(audit.checkedAt) && audit.checkedAt > 0 ? { checkedAt: audit.checkedAt } : {}),
    };
}

// A mention in somebody else's line isn't a sample of the subject's voice.
export function reportedSpeech(line, terms) {
    return terms.some(term => {
        let at = mentionOffset(line, term);
        while (at >= 0) {
            const tail = line.slice(at + term.length);
            if (/^(?:教我|告诉我|跟我说|对我说|让我转告|送给我|给我的|拜托我)/.test(tail.trim())) return true;
            const next = mentionOffset(tail, term);
            if (next < 0) break;
            at += term.length + next;
        }
        return false;
    });
}

// Only accept quotes from the exact windows shown to the agent. Recheck against the corpus on reuse.
export function verifyCanonFacts(input, sceneFor, aliases = []) {
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 48 || /[\r\n<>{}]/.test(name) || !Array.isArray(input.facts)) return null;
    const terms = canonAliases(name, aliases);
    const facts = [];
    for (const f of input.facts) {
        if (!canonSections.includes(f?.section) || typeof f.text !== 'string' || typeof f.quote !== 'string') continue;
        const text = f.text.trim(), quote = f.quote.trim(), node_id = String(f.node_id || '');
        if (!text || text.length > 220 || quote.length < 6 || quote.length > 160 ||
            /[\r\n<>{}]/.test(text + quote) || !/^[\w.-]{1,80}$/.test(node_id)) continue;
        const sc = sceneFor(node_id);
        if (!sc?.text?.includes(quote) || !textMentionsAny(sc.text, terms)) continue;
        if (f.section === '口吻与称呼') {
            const lines = sc.text.split('\n').filter(line => line.includes(quote));
            if (!lines.some(line => !reportedSpeech(line, terms))) continue;
        }
        facts.push({ section: f.section, text, quote, node_id, order: sc.order ?? null });
    }
    const card = cleanCanonCard(input.card);
    const profile = { name, facts, ...(card ? { card } : {}) };
    if (Array.isArray(input.lockedSections)) profile.lockedSections = normalizeLockedSections(input.lockedSections, card);
    if (input.audit && typeof input.audit === 'object') {
        profile.audit = normalizeCanonAudit(input.audit);
        if (profile.audit.status === 'passed') {
            const local = auditCanonCardLocally(card, facts, sceneFor);
            if (!local.ok || facts.length !== input.facts.length) {
                profile.audit = normalizeCanonAudit({ ...local, status: local.ok ? 'unchecked' : 'issues' });
            }
        }
    }
    return profile;
}

export function canonReady(facts) {
    return facts.some(f => f.section === '身份与来历') && facts.some(f => f.section === '原初记忆');
}

export function verifyCanonProfile(input, sceneFor, aliases = []) {
    const checked = verifyCanonFacts(input, sceneFor, aliases);
    return checked && canonReady(checked.facts) ? checked : null;
}

export function canonEvidenceBody(profile) {
    const { facts = [] } = profile || {};
    return canonSections.map(section => {
        const rows = facts.filter(f => f.section === section);
        return rows.length ? '## ' + section + '\n' + rows.map(f =>
            '- ' + f.text + '\n  [' + f.node_id + '] 「' + f.quote + '」').join('\n') : '';
    }).filter(Boolean).join('\n\n');
}

export function visibleCanonFacts(facts, maxOrder) {
    return maxOrder > 0 ? facts.filter(f => f.order == null || f.order <= maxOrder) : facts;
}

export function canonPage(profile, { maxOrder = null } = {}) {
    const { name, card } = profile;
    const allFacts = Array.isArray(profile?.facts) ? profile.facts : [];
    const allowedFacts = visibleCanonFacts(allFacts, maxOrder);
    if (maxOrder > 0 && !allowedFacts.length && (allFacts.length || !cleanCanonCard(card))) return null;
    const id = '@canon-' + Array.from(name, c => c.codePointAt(0).toString(16)).join('-');
    const order = Math.max(0, ...allowedFacts.map(f => f.order || 0)) || null;
    const hiddenFactCount = allFacts.length - allowedFacts.length;
    const page = { id, title: '原作 · ' + name, order, sliced: hiddenFactCount > 0, hiddenFactCount };
    if (!page.sliced) return { ...page, body: cleanCanonCard(card) || canonEvidenceBody({ ...profile, facts: allFacts }) };
    const body = `> 【阶段认知边界 · 仅包含进度序 <= ${maxOrder} 的已核验设定，已隐藏 ${hiddenFactCount} 条后期事实；严禁剧透或引用未解锁阶段的经历与关系】\n\n`
        + canonEvidenceBody({ ...profile, facts: allowedFacts });
    return { ...page, body, slicedOrder: maxOrder };
}

export function visibleWikiPages(wiki, maxOrder) {
    const pages = new Map();
    if (!Array.isArray(wiki?.pages)) return pages;
    for (const p of wiki.pages) {
        if (!wikiPageValid(p) || typeof p.id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(p.id)) continue;
        if (p.order !== null && maxOrder > 0 && p.order > maxOrder) continue;
        pages.set(p.id, {
            id: p.id, title: p.title, body: p.body, order: p.order,
            ...(Array.isArray(p.lockedSections) ? { lockedSections: p.lockedSections } : {}),
            ...(Array.isArray(p.entityIds) ? { entityIds: p.entityIds } : {}),
            ...(typeof p.entityId === 'string' && p.entityId.trim() ? { entityId: p.entityId.trim() } : {}),
            ...(Array.isArray(p.aliases) ? { aliases: p.aliases } : {}),
            ...(typeof p.scope === 'string' && p.scope.trim() ? { scope: p.scope.trim() } : {}),
        });
    }
    for (const profile of wiki.canon || []) {
        const page = canonPage(profile, { maxOrder });
        if (!page) continue;
        if (wikiPageValid(page)) pages.set(page.id, page);
    }
    if (Array.isArray(wiki.session)) {
        const body = wiki.session.filter(e => memoryHeadings.includes(e?.section) && (!maxOrder || (e.limit > 0 && e.limit <= maxOrder)))
            .map(e => '## ' + e.section + '\n第 ' + e.floor + ' 条消息 · ' + e.speaker + '原文 · ' + e.quote).join('\n\n');
        if (body) pages.set(sessionPageId, { id: sessionPageId, title: '本局记忆', body, order: null });
    }
    return pages;
}

export function createWikiReader(wiki, maxOrder) {
    const pages = visibleWikiPages(wiki, maxOrder);
    const read = new Set();
    const grants = new Map();
    const canDraft = wiki?.allowDraft === true;
    const directory = Array.from(pages.values(), ({ id, title, body, lockedSections }) => {
        const names = wikiSections(body).map(p => p.name);
        return names.length ? [id, title, names, lockedSections || []] : [id, title];
    });
    function excerpt(page, sections, budget = Infinity) {
        if (!sections) return page;
        const parts = wikiSections(page.body).filter(p => {
            if (!sections.includes(p.name)) return false;
            const size = page.body.slice(p.start, p.end).trimEnd().length;
            if (size > budget) return false;
            budget -= size + 2;
            return true;
        });
        if (!parts.length) return null;
        return { ...page, body: parts.map(p => page.body.slice(p.start, p.end).trimEnd()).join('\n\n') };
    }
    return {
        directory, canDraft, read, grants,
        open(ids, sections, budget = Infinity) {
            const found = [];
            if (sections != null && (!Array.isArray(sections) || !sections.length)) ids = [];
            for (const id of new Set(Array.isArray(ids) ? ids : [])) {
                if (!pages.has(id)) continue;
                const page = excerpt(pages.get(id), sections, budget);
                if (!page || page.body.length > budget) continue;
                budget -= page.body.length;
                if (!read.has(id) || grants.get(id)) {
                    grants.set(id, sections ? [...new Set([...(grants.get(id) || []), ...wikiSections(page.body).map(p => p.name)])] : null);
                }
                read.add(id);
                found.push({ id, title: page.title, body: page.body });
            }
            return {
                text: JSON.stringify(found),
                summary: '阅读角色 Wiki ' + found.length + ' 页',
                meta: { page_ids: found.map(p => p.id) },
            };
        },
        select(ids, budget = Infinity) {
            const selected = [];
            for (const id of new Set(Array.isArray(ids) ? ids : [])) {
                if (!read.has(id)) continue;
                const page = excerpt(pages.get(id), grants.get(id));
                if (!page || page.body.length > budget) continue;
                selected.push(page);
                budget -= page.body.length;
            }
            return selected;
        },
        draft(proposal) {
            if (!canDraft || !proposal || typeof proposal.body !== 'string') return null;
            const id = proposal.page_id || '';
            if (id === sessionPageId || String(id).startsWith('@canon-') || (id && !read.has(id))) return null;
            const original = pages.get(id);
            if (original?.scope === adaptationScope) return null;
            if (proposal.section) {
                if (!original || (grants.get(id) && !grants.get(id).includes(proposal.section))) return null;
                if (!patchWikiSection(original, proposal.section, proposal.body)) return null;
                return { id, title: original.title, section: proposal.section, body: proposal.body.trim(), order: original.order };
            }
            if (original && (grants.get(id) || /^##[ \t]/m.test(original.body) || original.lockedSections?.length)) return null;
            const page = { id, title: proposal.title, body: proposal.body, order: original?.order ?? null };
            return wikiPageValid(page) ? page : null;
        },
    };
}
