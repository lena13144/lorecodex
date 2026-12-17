// ---- Directory-level Obi Vector Index (zero-chunking) + CJK BM25 + RRF ----
import { mergeRequestHeaders } from './llm_stream.js';

export function buildSceneObiText(arc, scene) {
    const parts = [];
    const series = String(arc?.series || arc?.category || '').trim();
    const arcTitle = String(arc?.title || '').trim();
    const scTitle = String(scene?.title || scene?.group_title || '').trim();
    const head = [series ? `[${series}]` : '', arcTitle, scTitle && scTitle !== arcTitle ? `/ ${scTitle}` : '']
        .filter(Boolean)
        .join(' ');
    if (head) parts.push(head);
    const chars = Array.isArray(scene?.characters) && scene.characters.length
        ? scene.characters
        : (Array.isArray(arc?.characters) ? arc.characters : []);
    if (chars.length) parts.push(`人物:${chars.join('、')}`);
    const tones = Array.isArray(scene?.tone_tags) && scene.tone_tags.length
        ? scene.tone_tags
        : (Array.isArray(arc?.tone_tags) ? arc.tone_tags : []);
    if (tones.length) parts.push(`基调:${tones.join('、')}`);
    const summary = String(scene?.summary || arc?.summary || '').trim();
    if (summary) parts.push(summary);
    return parts.join(' | ');
}

const BM25F_STOP_CHARS = new Set([
    '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '有', '和', '与', '就',
    '都', '也', '很', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '着', '过', '把', '被', '从', '到',
    '对', '为', '不', '没', '说', '道', '看', '去', '来', '要', '会', '能', '可', '以', '个', '一',
]);

const LOWCOST_NOISE_PHRASES = [
    /(?:^|[，。！？\s])(?:我|你|他|她)?(?:靠着|倚着|轻轻|慢慢|忽然|突然|刚才|刚刚|先不说|别转移|说起来|对了|顺便|其实|好像|大概|应该|记得|印象|之前|以前|那天|当时|后来|到底|具体|什么情况|怎么回事|还有印象吗|忘了问你|叹了口气|晃了晃|敲着桌面|抬眼看向|喝茶的时候)/g,
];

const COREF_HINT_RE = /(?:他|她|它|他们|她们|那个|那件|那把|那次|那天|当时|后来|刚才|这事|那事|这件事|那件事|对方|那人)/;

const BM25F_FIELDS = [
    { key: 'characters', weight: 3.0, b: 0.2 },
    { key: 'title', weight: 2.8, b: 0.35 },
    { key: 'arc_title', weight: 1.8, b: 0.4 },
    { key: 'summary', weight: 1.0, b: 0.75 },
    { key: 'series', weight: 0.4, b: 0.5 },
];

export function extractGlossaryTerms(glossary) {
    const out = [];
    if (!glossary) return out;
    if (Array.isArray(glossary)) {
        for (const entry of glossary) {
            const raw = String(entry || '').replace(/^[\s\-•*·]+/, '').trim();
            if (!raw) continue;
            const head = raw.split(/[:：]/)[0].trim();
            if (!head) continue;
            // Extract outer term and parenthetical aliases (e.g. "闪电小队（艾莫号主力）")
            const base = head.replace(/[（(][^）)]*[）)]/g, ' ').trim();
            for (const part of base.split(/[\/、，,\s]+/)) {
                const s = part.trim().toLowerCase();
                if (s.length >= 2 && s.length <= 16) out.push(s);
            }
            const parenRe = /[（(]([^）)]{2,18})[）)]/g;
            let pm;
            while ((pm = parenRe.exec(head)) !== null) {
                for (const part of pm[1].split(/[\/、，,\s]+/)) {
                    const s = part.trim().toLowerCase();
                    if (s.length >= 2 && s.length <= 16) out.push(s);
                }
            }
        }
    } else if (typeof glossary === 'object') {
        for (const k of Object.keys(glossary)) {
            const s = String(k || '').trim().toLowerCase();
            if (s.length >= 2 && s.length <= 16) out.push(s);
        }
    }
    return out;
}

export function buildDomainTrie(corpusConfig, arcs) {
    const terms = new Set();
    for (const grp of corpusConfig?.aliases || []) {
        if (!Array.isArray(grp)) continue;
        for (const w of grp) {
            const s = String(w || '').trim().toLowerCase();
            if (s.length >= 2) terms.add(s);
        }
    }
    for (const gt of extractGlossaryTerms(corpusConfig?.glossary)) {
        terms.add(gt);
    }
    const entityFreq = new Map();
    const bump = (raw, maxLen = 10) => {
        const s = String(raw || '').trim().toLowerCase();
        if (s.length >= 2 && s.length <= maxLen) entityFreq.set(s, (entityFreq.get(s) || 0) + 1);
    };
    for (const a of arcs || []) {
        for (const c of a.characters || []) {
            const s = String(c || '').trim().toLowerCase();
            if (s.length >= 2 && s.length <= 12) terms.add(s);
        }
        for (const it of a.key_items || []) bump(it, 8);
        for (const sc of a.scenes || []) {
            for (const c of sc.characters || []) {
                const s = String(c || '').trim().toLowerCase();
                if (s.length >= 2 && s.length <= 12) terms.add(s);
            }
        }
    }
    for (const [term, cnt] of entityFreq.entries()) {
        if (cnt >= 2) terms.add(term);
    }
    const root = Object.create(null);
    for (const term of terms) {
        let node = root;
        for (let i = 0; i < term.length; i++) {
            const ch = term[i];
            node = node[ch] || (node[ch] = Object.create(null));
        }
        node.$ = true;
    }
    return { root, terms };
}

export function createDomainTokenizer(trieRoot) {
    return function tokenizeDomain(text) {
        const s = String(text || '').toLowerCase();
        const tokens = [];
        const len = s.length;
        let i = 0;
        let cjkBuf = '';
        const flushCjk = () => {
            if (!cjkBuf) return;
            if (cjkBuf.length === 1) {
                if (!BM25F_STOP_CHARS.has(cjkBuf)) tokens.push(cjkBuf);
            } else {
                for (let k = 0; k < cjkBuf.length - 1; k++) {
                    const a = cjkBuf[k];
                    const b = cjkBuf[k + 1];
                    if (BM25F_STOP_CHARS.has(a) && BM25F_STOP_CHARS.has(b)) continue;
                    tokens.push(a + b);
                }
            }
            cjkBuf = '';
        };
        while (i < len) {
            let node = trieRoot;
            let matchEnd = -1;
            for (let j = i; j < len; j++) {
                const next = node[s[j]];
                if (!next) break;
                node = next;
                if (node.$) matchEnd = j + 1;
            }
            if (matchEnd > i) {
                flushCjk();
                const matched = s.slice(i, matchEnd);
                tokens.push(matched);
                // Keep embedded alphanumeric code (e.g. "404" in "404小队") so partial queries still match.
                const alnum = matched.match(/[a-z0-9_]{2,}/g);
                if (alnum) {
                    for (const sub of alnum) {
                        if (sub !== matched) tokens.push(sub);
                    }
                }
                i = matchEnd;
                continue;
            }
            const ch = s[i];
            if (/[\u3400-\u9fff]/.test(ch)) {
                cjkBuf += ch;
                i += 1;
            } else if (/[a-z0-9_]/.test(ch)) {
                flushCjk();
                let j = i + 1;
                while (j < len && /[a-z0-9_-]/.test(s[j])) j++;
                tokens.push(s.slice(i, j));
                i = j;
            } else {
                flushCjk();
                i += 1;
            }
        }
        flushCjk();
        return tokens;
    };
}

export function createBm25fIndex(arcs, corpusConfig) {
    const { root: trieRoot, terms: domainTerms } = buildDomainTrie(corpusConfig, arcs);
    const tokenize = createDomainTokenizer(trieRoot);
    const docs = [];
    for (const arc of arcs || []) {
        for (const sc of arc.scenes || []) {
            const nid = String(sc.node_id || '').trim();
            if (!nid) continue;
            const chars = Array.isArray(sc.characters) && sc.characters.length ? sc.characters : (arc.characters || []);
            docs.push({
                node_id: nid,
                fields: {
                    characters: chars.join(' '),
                    title: String(sc.title || sc.group_title || ''),
                    arc_title: String(arc.title || ''),
                    summary: String(sc.summary || ''),
                    series: String(arc.series || arc.category || ''),
                },
            });
        }
    }
    const N = docs.length;
    const k1 = 1.5;
    const maxIdf = Math.log(1 + (N + 0.5) / 0.5);
    const fieldAvg = {};
    const fieldTokenized = Object.fromEntries(BM25F_FIELDS.map((f) => [f.key, new Array(N)]));
    for (const f of BM25F_FIELDS) {
        let sum = 0;
        for (let i = 0; i < N; i++) {
            const toks = tokenize(docs[i].fields[f.key]);
            fieldTokenized[f.key][i] = toks;
            sum += toks.length;
        }
        fieldAvg[f.key] = sum / Math.max(1, N);
    }
    const postings = new Map();
    for (let i = 0; i < N; i++) {
        const ptfMap = new Map();
        for (const f of BM25F_FIELDS) {
            const toks = fieldTokenized[f.key][i];
            if (!toks.length) continue;
            const tf = new Map();
            for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
            const avgL = fieldAvg[f.key];
            const norm = avgL > 0 ? 1 - f.b + f.b * (toks.length / avgL) : 1;
            const factor = f.weight / Math.max(0.1, norm);
            for (const [t, c] of tf.entries()) {
                ptfMap.set(t, (ptfMap.get(t) || 0) + c * factor);
            }
        }
        for (const [t, ptf] of ptfMap.entries()) {
            let arr = postings.get(t);
            if (!arr) {
                arr = [];
                postings.set(t, arr);
            }
            arr.push({ docIdx: i, ptf });
        }
    }

    function idfOf(token) {
        const key = String(token || '').toLowerCase();
        const list = postings.get(key);
        if (!list) return maxIdf;
        return Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
    }

    function isDomainTerm(token) {
        return domainTerms.has(String(token || '').toLowerCase());
    }

    // Alias-group deduplicated BM25F: each equivalence group contributes at most its best matching alias per doc.
    function searchGroups(weightedGroups, { allowedIds = null, limit = 60 } = {}) {
        if (!Array.isArray(weightedGroups) || !weightedGroups.length || !N) return [];
        const scores = new Map();
        for (const grp of weightedGroups) {
            const weight = Number(grp?.weight) || 1;
            const rawTerms = Array.isArray(grp?.terms) ? grp.terms : [];
            const uniqTerms = [...new Set(rawTerms.map((t) => String(t || '').toLowerCase()).filter(Boolean))];
            if (!uniqTerms.length) continue;
            if (uniqTerms.length === 1) {
                const list = postings.get(uniqTerms[0]);
                if (!list) continue;
                const idf = Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
                for (let j = 0; j < list.length; j++) {
                    const { docIdx, ptf } = list[j];
                    if (allowedIds && !allowedIds.has(docs[docIdx].node_id)) continue;
                    const add = weight * idf * ((ptf * (k1 + 1)) / (ptf + k1));
                    scores.set(docIdx, (scores.get(docIdx) || 0) + add);
                }
            } else {
                // Take max contribution across aliases in the same equivalence group so multi-alias entities don't distort score.
                const groupBest = new Map();
                for (const qt of uniqTerms) {
                    const list = postings.get(qt);
                    if (!list) continue;
                    const idf = Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
                    for (let j = 0; j < list.length; j++) {
                        const { docIdx, ptf } = list[j];
                        if (allowedIds && !allowedIds.has(docs[docIdx].node_id)) continue;
                        const add = weight * idf * ((ptf * (k1 + 1)) / (ptf + k1));
                        const prev = groupBest.get(docIdx) || 0;
                        if (add > prev) groupBest.set(docIdx, add);
                    }
                }
                for (const [docIdx, add] of groupBest.entries()) {
                    scores.set(docIdx, (scores.get(docIdx) || 0) + add);
                }
            }
        }
        return [...scores.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([docIdx, score]) => ({ node_id: docs[docIdx].node_id, score }));
    }

    function search(queryText, { allowedIds = null, limit = 60 } = {}) {
        const qTokens = [...new Set(tokenize(queryText))];
        if (!qTokens.length || !N) return [];
        return searchGroups(qTokens.map((t) => ({ terms: [t], weight: 1 })), { allowedIds, limit });
    }

    function extractQuerySignals(primaryText, recentText = '', { expandAliases = null } = {}) {
        const primary = String(primaryText || '').trim();
        const recent = String(recentText || '').trim();
        const expFn = typeof expandAliases === 'function' ? expandAliases : (t) => [t];

        // 1. Extract quoted / emphasized phrases (high-value RP event or dialogue clues)
        const quotedPhrases = [];
        const quoteRe = /[「《“"]([^」》”"\n]{2,18})[」》”"]/g;
        let qm;
        while ((qm = quoteRe.exec(primary)) !== null) {
            const p = qm[1].trim();
            if (p.length >= 2 && !quotedPhrases.includes(p)) quotedPhrases.push(p);
        }

        // 2. Tokenize primary query & classify domain entities vs high-IDF content terms
        const primaryToks = tokenize(primary);
        const primaryEntities = [];
        const seenPrimaryEnt = new Set();
        const canonicalEntities = [];
        const seenCanon = new Set();
        const contentToks = [];
        const seenContent = new Set();

        for (const tk of primaryToks) {
            const aliases = expFn(tk);
            if (isDomainTerm(tk) || aliases.length > 1) {
                const canon = String(aliases[0] || tk).trim();
                const canonLow = canon.toLowerCase();
                if (!seenPrimaryEnt.has(tk)) {
                    seenPrimaryEnt.add(tk);
                    primaryEntities.push({ raw: tk, canon, aliases: [...new Set(aliases.map((a) => String(a || '').trim()).filter(Boolean))] });
                }
                if (canon && !seenCanon.has(canonLow)) {
                    seenCanon.add(canonLow);
                    canonicalEntities.push(canon);
                }
            } else if (!seenContent.has(tk)) {
                seenContent.add(tk);
                contentToks.push(tk);
            }
        }

        // 3. Context entities from recentChat (weighted down to prevent topic-shift hijacking, boosted on coreference)
        const needsCoref = !primaryEntities.length || (COREF_HINT_RE.test(primary) && primaryEntities.length <= 1);
        const recentEntities = [];
        const seenRecentEnt = new Set();
        if (recent) {
            const recentToks = tokenize(recent);
            for (const tk of recentToks) {
                const aliases = expFn(tk);
                if (isDomainTerm(tk) || aliases.length > 1) {
                    const canon = String(aliases[0] || tk).trim();
                    const canonLow = canon.toLowerCase();
                    if (!seenCanon.has(canonLow) && !seenRecentEnt.has(canonLow)) {
                        seenRecentEnt.add(canonLow);
                        recentEntities.push({ raw: tk, canon, aliases: [...new Set(aliases.map((a) => String(a || '').trim()).filter(Boolean))] });
                    }
                }
            }
        }

        // 4. Build deduplicated weighted BM25F equivalence groups
        const bm25Groups = [];
        const seenGroupKey = new Set();
        const addGroup = (terms, weight) => {
            const clean = [...new Set(terms.map((t) => String(t || '').toLowerCase()).filter(Boolean))];
            if (!clean.length) return;
            const key = [...clean].sort().join('|');
            if (seenGroupKey.has(key)) return;
            seenGroupKey.add(key);
            bm25Groups.push({ terms: clean, weight });
        };

        for (const ent of primaryEntities.slice(0, 10)) {
            const expanded = [];
            for (const a of ent.aliases) {
                expanded.push(a.toLowerCase());
                for (const sub of tokenize(a)) expanded.push(sub);
            }
            addGroup(expanded, 1.15);
        }
        for (const qp of quotedPhrases.slice(0, 4)) {
            for (const tk of tokenize(qp)) {
                if (!seenPrimaryEnt.has(tk)) addGroup([tk], 1.25);
            }
        }
        const sortedContent = [...contentToks].sort((a, b) => idfOf(b) - idfOf(a));
        for (const tk of sortedContent.slice(0, 22)) {
            addGroup([tk], 1.0);
        }
        // Only add recent entities with controlled weight: 0.55 when coref needed, 0.10 on explicit topic shift
        const recentWeight = !primaryEntities.length ? 0.65 : (needsCoref ? 0.35 : 0.10);
        if (recentEntities.length && recentWeight > 0.08) {
            for (const ent of recentEntities.slice(0, 4)) {
                const expanded = [];
                for (const a of ent.aliases) {
                    expanded.push(a.toLowerCase());
                    for (const sub of tokenize(a)) expanded.push(sub);
                }
                addGroup(expanded, recentWeight);
            }
        }

        // 5. Build clean, high-precision Grep queries (fixing full-sentence RP noise bug)
        const grepQueries = [];
        const primaryAnchorEntity = primaryEntities[0]?.canon || (!primaryEntities.length ? recentEntities[0]?.canon : '') || '';
        // Prefer quoted phrases or highest-IDF content tokens as clue terms
        const clueTerms = [];
        for (const qp of quotedPhrases) {
            const cleanQp = qp.replace(/[\s,，。？！?!、:：;；]+/g, '').trim();
            if (cleanQp.length >= 2 && cleanQp.length <= 12 && !clueTerms.includes(cleanQp)) {
                clueTerms.push(cleanQp);
            }
        }
        if (!clueTerms.length) {
            // Also scan primary text for non-stop CJK runs (2-6 chars) with high IDF
            for (const tk of sortedContent) {
                if (tk.length >= 2 && !seenPrimaryEnt.has(tk) && !clueTerms.includes(tk)) {
                    clueTerms.push(tk);
                    if (clueTerms.length >= 2) break;
                }
            }
        }
        if (primaryAnchorEntity && clueTerms.length) {
            grepQueries.push({ query: `${primaryAnchorEntity} ${clueTerms[0]}`, kind: 'cooccur', limit: 16, sort_by: 'relevance' });
        } else if (primaryEntities.length >= 2) {
            grepQueries.push({ query: `${primaryEntities[0].canon} ${primaryEntities[1].canon}`, kind: 'cooccur', limit: 16, sort_by: 'relevance' });
        } else if (clueTerms.length) {
            grepQueries.push({ query: clueTerms.slice(0, 2).join(' '), kind: 'clue', limit: 14, sort_by: 'rarity' });
        } else if (primaryAnchorEntity) {
            grepQueries.push({ query: primaryAnchorEntity, kind: 'entity', limit: 12, sort_by: 'diversity' });
        }
        // Secondary rare-clue grep so dialogue-only details (not in summary) always surface even if entity wasn't on the same line
        if (clueTerms.length && primaryAnchorEntity) {
            grepQueries.push({ query: clueTerms[0], kind: 'rare_clue', limit: 12, sort_by: 'rarity' });
        }

        // 6. Build multi-probe vector crossfire queries (1 batched /embeddings call = 0 extra RPM)
        let cleanedFocus = primary;
        for (const re of LOWCOST_NOISE_PHRASES) cleanedFocus = cleanedFocus.replace(re, ' ');
        cleanedFocus = cleanedFocus.replace(/\s+/g, ' ').trim();
        if (cleanedFocus.length < 6) cleanedFocus = primary;

        const vectorProbes = [];
        const addProbe = (name, text, weight) => {
            const t = String(text || '').trim().slice(0, 320);
            if (t.length < 2) return;
            if (vectorProbes.some((p) => p.text === t)) return;
            vectorProbes.push({ name, text: t, weight });
        };
        addProbe('focus', cleanedFocus, 1.0);
        // Domain-aligned probe matching buildSceneObiText format ("人物:xxx | 关键词") with canonical aliases!
        const allCanonEnts = [...canonicalEntities, ...(needsCoref ? recentEntities.slice(0, 2).map((e) => e.canon) : [])];
        const topClues = [...quotedPhrases.slice(0, 3), ...sortedContent.slice(0, 8)];
        if (allCanonEnts.length || topClues.length) {
            const aligned = [
                allCanonEnts.length ? `人物:${allCanonEnts.slice(0, 6).join('、')}` : '',
                topClues.slice(0, 10).join(' '),
            ].filter(Boolean).join(' | ');
            addProbe('entity_aligned', aligned, 1.05);
        }
        if (needsCoref && recentEntities.length) {
            addProbe('coref', `${recentEntities.slice(0, 3).map((e) => e.canon).join('、')} ${cleanedFocus.slice(0, 160)}`, 0.85);
        }

        return {
            bm25Groups,
            grepQueries,
            quotedPhrases,
            primaryEntities,
            recentEntities,
            canonicalEntities,
            needsCoref,
            vectorProbes,
        };
    }

    return { tokenize, search, searchGroups, idfOf, isDomainTerm, extractQuerySignals };
}

export function rrfFuseLists(lists, { rrfK = 60, limit = 12, pureTop = 0, maxPerArc = 0, arcOfId = null, maxPerSeries = 0, seriesOfId = null, crossFire = false } = {}) {
    const byId = new Map();
    const arcSources = new Map(); // arc_id -> Set<source> (only cross-modal distinct sources count for resonance!)
    for (const { source, items, weight = 1 } of lists) {
        if (!Array.isArray(items) || !items.length || !(weight > 0)) continue;
        const topScore = typeof items[0]?.score === 'number' && items[0].score > 0 ? items[0].score : 0;
        items.forEach((item, idx) => {
            const id = String(item?.node_id || '').trim();
            if (!id) return;
            const prev = byId.get(id) || { node_id: id, rrfScore: 0, sources: [], strongSources: [], denseScore: null, bm25Score: null };
            const itemBoost = Number(item?.boost) || 1;
            // Score-aware peak preservation: sharp Top-1/Top-3 dominance in BM25F or Vector stays protected against mediocre rank-15 overlaps
            const relScore = topScore > 0 && typeof item.score === 'number' ? Math.max(0, Math.min(1, item.score / topScore)) : 0;
            const peakFactor = crossFire && topScore > 0 ? (0.72 + 0.45 * relScore) : 1;
            prev.rrfScore += (weight * itemBoost * peakFactor) / (rrfK + idx + 1);
            if (!prev.sources.includes(source)) prev.sources.push(source);
            if (idx < 20 && !prev.strongSources.includes(source)) prev.strongSources.push(source);
            if (source === 'vector' && typeof item.score === 'number') prev.denseScore = item.score;
            if (source === 'bm25' && typeof item.score === 'number') prev.bm25Score = item.score;
            byId.set(id, prev);
            if (crossFire && idx < 15 && typeof arcOfId === 'function') {
                const aid = String(arcOfId(id) || '');
                if (aid) {
                    let s = arcSources.get(aid);
                    if (!s) {
                        s = new Set();
                        arcSources.set(aid, s);
                    }
                    s.add(source);
                }
            }
        });
    }
    if (crossFire) {
        for (const entry of byId.values()) {
            // Cross-modal consensus boost only when corroborated in Top-20 of >=2 distinct modalities
            const nStrong = entry.strongSources.length;
            if (nStrong === 2) entry.rrfScore *= 1.18;
            else if (nStrong === 3) entry.rrfScore *= 1.35;
            else if (nStrong >= 4) entry.rrfScore *= 1.50;
            // Arc-level cross-modal resonance: only when >=2 DIFFERENT modalities hit the same arc
            if (typeof arcOfId === 'function') {
                const aid = String(arcOfId(entry.node_id) || '');
                const srcCnt = aid ? (arcSources.get(aid)?.size || 0) : 0;
                if (srcCnt >= 2) {
                    entry.rrfScore *= 1 + Math.min(0.08, (srcCnt - 1) * 0.04);
                }
            }
        }
    }
    const sorted = [...byId.values()].sort((a, b) => b.rrfScore - a.rrfScore);
    const useArcCap = maxPerArc > 0 && typeof arcOfId === 'function';
    const useSeriesCap = maxPerSeries > 0 && typeof seriesOfId === 'function';
    if (!useArcCap && !useSeriesCap) {
        return sorted.slice(0, limit);
    }
    const arcCounts = new Map();
    const seriesCounts = new Map();
    const picked = [];
    const pickedIds = new Set();
    // Phase 1: Pure relevance fast-lane so focused single-arc queries (e.g. a specific battle) keep all top scenes.
    const directCount = Math.min(Math.max(0, Math.floor(Number(pureTop) || 0)), limit, sorted.length);
    for (let i = 0; i < directCount; i++) {
        const item = sorted[i];
        picked.push(item);
        pickedIds.add(item.node_id);
        const aid = useArcCap ? String(arcOfId(item.node_id) || '') : '';
        const sid = useSeriesCap ? String(seriesOfId(item.node_id) || '') : '';
        if (aid) arcCounts.set(aid, (arcCounts.get(aid) || 0) + 1);
        if (sid) seriesCounts.set(sid, (seriesCounts.get(sid) || 0) + 1);
    }
    // Phase 2: Diversity-balanced slots to surface cross-series / late-story arcs for broad queries.
    const overflow = [];
    for (const item of sorted) {
        if (picked.length >= limit) break;
        if (pickedIds.has(item.node_id)) continue;
        const aid = useArcCap ? String(arcOfId(item.node_id) || '') : '';
        const sid = useSeriesCap ? String(seriesOfId(item.node_id) || '') : '';
        if ((aid && (arcCounts.get(aid) || 0) >= maxPerArc) || (sid && (seriesCounts.get(sid) || 0) >= maxPerSeries)) {
            overflow.push(item);
            continue;
        }
        if (aid) arcCounts.set(aid, (arcCounts.get(aid) || 0) + 1);
        if (sid) seriesCounts.set(sid, (seriesCounts.get(sid) || 0) + 1);
        picked.push(item);
        pickedIds.add(item.node_id);
    }
    for (const item of overflow) {
        if (picked.length >= limit) break;
        picked.push(item);
    }
    return picked;
}

// Display only the failure category, since API errors may echo request content.
export function retrievalFailureReason(err) {
    const detail = [err?.status, err?.cause?.name, err?.name, err?.message].join(' ');
    if (/429/.test(detail)) return '限流 (429)';
    if (/timeout|timedout|abort|超时/i.test(detail)) return '超时';
    if (/fetch|network|ECONN/i.test(detail)) return '网络异常';
    const status = detail.match(/\b[45]\d\d\b/)?.[0];
    return status ? '请求失败 (' + status + ')' : '请求失败';
}

export function resolveRerankEndpoint(rawBase) {
    const clean = String(rawBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|models)$/i, '')
        .replace(/\/+$/, '');
    if (!clean) return '';
    return /\/rerank$/i.test(clean) ? clean : `${clean}/rerank`;
}

// Cross-Encoder Rerank gateway (zero host/CSRF headers, same-origin key isolation, abortable 30s timeout)
// Replace unpaired UTF-16 surrogates (e.g. from .slice() splitting an emoji) so strict JSON parsers never return HTTP 400.
function safeJsonStringify(value) {
    return JSON.stringify(value, (_k, v) => {
        if (typeof v !== 'string') return v;
        if (typeof v.toWellFormed === 'function') return v.toWellFormed();
        return v.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
    });
}

export function resolveOptionalLimit(val, fallback) {
    if (val === 0 || val === '0') return Infinity;
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export async function requestSceneRerank(query, documents, rerankCfg = {}, { signal = null, timeoutMs = 30000, fetchImpl = fetch } = {}) {
    const q = String(query || '').trim();
    const docCap = resolveOptionalLimit(rerankCfg?.retrievalLimits?.rerankDocMaxChars ?? rerankCfg?.rerankDocMaxChars, 2000);
    const docs = Array.isArray(documents)
        ? documents.map((d) => {
            const s = String(d ?? '').trim();
            return Number.isFinite(docCap) ? s.slice(0, docCap) : s;
        })
        : [];
    if (!q || !docs.length) return [];
    const rawRerankBase = String(rerankCfg.rerankBase || '').trim();
    const rawChatBase = String(rerankCfg.chatBase || '').trim();
    const endpoint = resolveRerankEndpoint(rawRerankBase || rawChatBase);
    const hasExplicitKey = Boolean(String(rerankCfg.rerankKey || '').trim());
    const isSameOrigin = (a, b) => {
        if (!a || !b) return false;
        try { return new URL(resolveRerankEndpoint(a)).origin === new URL(resolveRerankEndpoint(b)).origin; }
        catch (_) { return false; }
    };
    const sameAsChat = !rawRerankBase ? Boolean(rawChatBase) : isSameOrigin(rawRerankBase, rawChatBase);
    if (rawRerankBase && !hasExplicitKey && !sameAsChat) {
        throw new Error('自定义不同域名的 Rerank API Base 时请同时填写对应的 Rerank API Key（防止其他 API Key 发送至第三方地址）');
    }
    const apiKey = String(
        rerankCfg.rerankKey
        || (sameAsChat ? rerankCfg.chatKey : '')
        || ''
    ).trim();
    const model = String(rerankCfg.rerankModel || '').trim();
    if (!endpoint || !apiKey || !model) {
        throw new Error('请先配置 Rerank 模型（rerankModel）及 API Base / Key');
    }
    let parsedUrl;
    try { parsedUrl = new URL(endpoint); }
    catch (_) { throw new Error('Rerank API Base URL 格式不合法'); }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Rerank API Base URL 仅支持 http/https');
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal?.aborted) throw new Error('检索请求已中止');
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || 30000));
    try {
        const res = await fetchImpl(endpoint, {
            method: 'POST',
            headers: mergeRequestHeaders(
                {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`,
                },
                sameAsChat ? rerankCfg.customHeaders : null
            ),
            body: safeJsonStringify({ model, query: q, documents: docs, return_documents: false }),
            signal: controller.signal,
        });
        const rawText = await res.text();
        if (!res.ok) {
            throw new Error(`Rerank API ${res.status}: ${rawText.slice(0, 180)}`);
        }
        const payload = JSON.parse(rawText);
        const rawList = Array.isArray(payload?.results)
            ? payload.results
            : Array.isArray(payload?.data?.results)
                ? payload.data.results
                : Array.isArray(payload?.data)
                    ? payload.data
                    : [];
        const out = [];
        for (let i = 0; i < rawList.length; i++) {
            const it = rawList[i];
            if (!it || typeof it !== 'object') continue;
            const idx = Number.isFinite(Number(it.index ?? it.document_index ?? it.documentIndex))
                ? Math.floor(Number(it.index ?? it.document_index ?? it.documentIndex))
                : i;
            const score = Number(it.relevance_score ?? it.relevanceScore ?? it.score ?? it.rerank_score);
            if (idx >= 0 && idx < docs.length && Number.isFinite(score)) {
                out.push({ index: idx, relevanceScore: score });
            }
        }
        return out;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
    }
}

// ---- Zero-Vector High-Concurrency Engines: Gemini Decisions (3-Pool) & Chunked Rerank ----

const DEFAULT_DECISION_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const DEFAULT_SYSTEMONE_ENDPOINT = 'https://api.subq.ai/v1/systemone';
const DEFAULT_DECISION_MODEL = 'gemini-decision-1';
const DEFAULT_SYSTEMONE_MODEL = 'subq-snap-1.3';

function isSplittableLimitError(err) {
    const st = Number(err?.status || 0);
    const msg = String(err?.message || '');
    if (st === 413) return true;
    if (st === 429) return Boolean(err?.isTokenLimit) || /token|tpm|too large|exceed/i.test(msg);
    if (st === 400 || st === 422) {
        if (/unknown parameter|api.?key|unrecognized|not found|invalid.*model|permission|unauthorized/i.test(msg)) {
            return false;
        }
        return true;
    }
    return false;
}

async function runWithAutoSplit(items, runSingleBatch, signal = null, depth = 0) {
    try {
        return [await runSingleBatch(items)];
    } catch (err) {
        if (signal?.aborted) throw err;
        const st = Number(err?.status || 0);
        // Cap 429 splits at depth < 2 (at most 4 chunks) so an exhausted-quota key never triggers a 2N-1 429 storm.
        const allowedByDepth = st === 429 ? depth < 2 : true;
        if (isSplittableLimitError(err) && allowedByDepth && items.length > 1) {
            const mid = Math.ceil(items.length / 2);
            const [left, right] = await Promise.all([
                runWithAutoSplit(items.slice(0, mid), runSingleBatch, signal, depth + 1),
                runWithAutoSplit(items.slice(mid), runSingleBatch, signal, depth + 1),
            ]);
            return [...left, ...right];
        }
        throw err;
    }
}
const DECISION_SCENE_CRITERIA = ['无关', '弱', '中', '核'];
const DECISION_SCORE_RULE = '打分标尺：0=无关或纯日常闲聊(纯寒暄/闲聊必须评0)；1=仅边缘提及；2=同事件/伏笔/氛围；3=直接包含所问情节、原句、关键因果或核心氛围。';
const SYSTEMONE_NOUL_CRITERIA = { true: '该篇章包含回答用户查询的核心剧情或细节', false: '无关或仅泛化提及' };

function isSystemOneProtocol(decisionBase = '', decisionModel = '') {
    const b = String(decisionBase || '').trim().toLowerCase();
    const m = String(decisionModel || '').trim().toLowerCase();
    return b.includes('/systemone') || m.startsWith('subq-');
}

const decisionSchemaCache = new Map(); // url -> 'state' | 'input'

function buildDecisionPayload(schema, model, sharedInput, questions) {
    if (schema === 'state') {
        const stateQuestions = {};
        for (const [k, q] of Object.entries(questions || {})) {
            stateQuestions[k] = q?.type === 'noul' && !q.criteria
                ? { ...q, criteria: SYSTEMONE_NOUL_CRITERIA }
                : q;
        }
        return { model, state: sharedInput, questions: stateQuestions };
    }
    // Gemini Decisions (`input` schema) rejects object criteria `{ true, false }` on `noul` questions;
    // fold criteria guidance into `instructions` and omit object `criteria`.
    const inputQuestions = {};
    for (const [k, q] of Object.entries(questions || {})) {
        if (q?.type === 'noul' && q.criteria && typeof q.criteria === 'object' && !Array.isArray(q.criteria)) {
            const { criteria, ...rest } = q;
            const hint = criteria.true ? `（是：${criteria.true}）` : '';
            inputQuestions[k] = hint && !String(rest.instructions || '').includes(criteria.true)
                ? { ...rest, instructions: `${rest.instructions || ''}${hint}` }
                : rest;
        } else {
            inputQuestions[k] = q;
        }
    }
    return { model, input: sharedInput, questions: inputQuestions };
}

function resolveDecisionEndpoint(decisionBase = '', decisionModel = '') {
    const raw = String(decisionBase || '').trim().replace(/\/+$/, '');
    const sysOne = isSystemOneProtocol(raw, decisionModel);
    if (!raw) return sysOne ? DEFAULT_SYSTEMONE_ENDPOINT : DEFAULT_DECISION_ENDPOINT;
    if (sysOne) {
        if (/\/systemone$/i.test(raw)) return raw;
        if (/\/v1$/i.test(raw)) return `${raw}/systemone`;
        // Bare origin without path (e.g. https://proxy.example.com) -> append /v1/systemone; custom full paths stay verbatim
        if (/^https?:\/\/[^/]+$/i.test(raw)) return `${raw}/v1/systemone`;
        return raw;
    }
    return raw;
}
const stCorsProxyOrigins = new Set();
let cachedStProxyCsrf = '';

function isCorsLikeFetchError(err) {
    return err?.name === 'TypeError' && /fetch|network|cors/i.test(String(err?.message || ''));
}

function getStCrossOriginProxyOrigin(url) {
    if (typeof window === 'undefined' || typeof location === 'undefined') return '';
    if (!/^https?:$/i.test(String(location.protocol || ''))) return '';
    let hasSt = Boolean(globalThis?.SillyTavern);
    if (!hasSt) {
        try {
            hasSt = Boolean(window.parent && window.parent !== window && window.parent.SillyTavern);
        } catch (_) {}
    }
    if (!hasSt) return '';
    try {
        const parsed = new URL(String(url || ''));
        if (!/^https?:$/i.test(parsed.protocol)) return '';
        if (parsed.origin === location.origin) return '';
        return parsed.origin;
    } catch (_) {
        return '';
    }
}

async function getStProxyCsrfToken(runnerFetch, forceRefresh = false) {
    if (!forceRefresh) {
        try {
            const h = globalThis?.SillyTavern?.getContext?.()?.getRequestHeaders?.();
            const t = h?.['X-CSRF-Token'] || h?.['x-csrf-token'];
            if (t) return String(t);
        } catch (_) {}
        try {
            if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
                const h = window.parent.SillyTavern?.getContext?.()?.getRequestHeaders?.();
                const t = h?.['X-CSRF-Token'] || h?.['x-csrf-token'];
                if (t) return String(t);
            }
        } catch (_) {}
        if (cachedStProxyCsrf) return cachedStProxyCsrf;
    }
    try {
        const r = await runnerFetch('/csrf-token', { cache: 'no-store' });
        if (r?.ok) {
            const j = await r.json().catch(() => null);
            if (j && typeof j.token === 'string' && j.token) {
                cachedStProxyCsrf = j.token;
                return cachedStProxyCsrf;
            }
        }
    } catch (_) {}
    return '';
}

async function fetchViaStCorsProxy(runnerFetch, url, init) {
    const proxyUrl = `/proxy/${encodeURIComponent(url)}`;
    const send = async (forceRefreshCsrf) => {
        const csrf = await getStProxyCsrfToken(runnerFetch, forceRefreshCsrf);
        const headers = { ...(init?.headers || {}) };
        if (csrf && !headers['X-CSRF-Token'] && !headers['x-csrf-token']) {
            headers['X-CSRF-Token'] = csrf;
        }
        return runnerFetch(proxyUrl, { ...init, headers });
    };
    let res = await send(false);
    if (res.status === 403) {
        const txt = await res.clone().text().catch(() => '');
        if (/csrf/i.test(txt)) {
            res = await send(true);
        }
    }
    return res;
}

async function fetchWithStCorsProxyFallback(runnerFetch, url, init) {
    const crossOrigin = getStCrossOriginProxyOrigin(url);
    if (crossOrigin && stCorsProxyOrigins.has(crossOrigin)) {
        return fetchViaStCorsProxy(runnerFetch, url, init);
    }
    try {
        return await runnerFetch(url, init);
    } catch (err) {
        if (init?.signal?.aborted || !crossOrigin || !isCorsLikeFetchError(err)) {
            throw err;
        }
        let proxyRes;
        try {
            proxyRes = await fetchViaStCorsProxy(runnerFetch, url, init);
        } catch (_) {
            throw err;
        }
        if (proxyRes.status === 404 || proxyRes.status === 403) {
            const txt = await proxyRes.clone().text().catch(() => '');
            if (proxyRes.status === 404 || !txt || /cors\s*proxy|disabled|forbidden/i.test(txt)) {
                const disabledErr = new Error('跨域被拦截；酒馆未开启 enableCorsProxy（请在 config.yaml 设置 enableCorsProxy: true 并重启）');
                disabledErr.isCorsProxyDisabled = true;
                throw disabledErr;
            }
        }
        stCorsProxyOrigins.add(crossOrigin);
        return proxyRes;
    }
}

let decisionKeyRot = 0;
const decisionKeyCooldownUntil = new Map(); // key -> epoch ms when 429 cooldown expires
const DECISION_429_COOLDOWN_MS = 45000;

export function parseDecisionKeys(raw) {
    const items = Array.isArray(raw)
        ? raw
        : String(raw || '').split(/[\r\n,;]+/);
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const k = String(item || '').trim();
        if (k && !/^\*+$/.test(k) && !seen.has(k)) {
            seen.add(k);
            out.push(k);
        }
    }
    return out;
}

export function resolveFastEngine(cfg = {}) {
    const raw = String(cfg?.fastEngine || 'auto').trim().toLowerCase();
    const hasDecision = parseDecisionKeys(cfg?.decisionKeys || cfg?.decisionKey).length > 0;
    const hasRerank = Boolean(
        String(cfg?.rerankModel || '').trim() &&
        String(cfg?.rerankBase || '').trim() &&
        String(cfg?.rerankKey || '').trim()
    );

    if (raw === 'legacy' || raw === 'off') return 'legacy';
    // Legacy 'hybrid' config transparently resolves to pure Decision (or chunked-rerank if no decision key)
    if (raw === 'hybrid') {
        if (hasDecision) return 'decision';
        if (hasRerank) return 'chunked-rerank';
        return 'legacy';
    }
    if (raw === 'decision') return hasDecision ? 'decision' : 'legacy';
    if (raw === 'chunked-rerank' || raw === 'rerank') return hasRerank ? 'chunked-rerank' : 'legacy';
    // auto: prefer full-catalog Decision over Rerank pre-filter when configured
    if (hasDecision) return 'decision';
    if (hasRerank) return 'chunked-rerank';
    return 'legacy';
}

export function partitionArcsIntoPools(visibleArcs = [], maxPools = 3) {
    const list = Array.isArray(visibleArcs) ? visibleArcs : [];
    if (!list.length) return [];
    const cap = Math.max(1, Math.floor(Number(maxPools) || 3));
    if (cap <= 1) return [{ name: 'pool1_all', entries: list }];

    // Group generically by arc category/series (zero corpus-specific hardcoding)
    const byGroup = new Map();
    for (const v of list) {
        const key = String(v?.arc?.category || v?.arc?.series || 'default').trim() || 'default';
        if (!byGroup.has(key)) byGroup.set(key, []);
        byGroup.get(key).push(v);
    }

    let basePools;
    if (byGroup.size >= 2) {
        const groups = [...byGroup.entries()].map(([name, entries]) => ({ name, entries }));
        if (groups.length <= cap) {
            basePools = groups;
        } else {
            // Bin-pack categories into `cap` balanced pools (largest categories first)
            groups.sort((a, b) => b.entries.length - a.entries.length);
            basePools = Array.from({ length: cap }, (_, i) => ({ name: `pool${i + 1}`, entries: [] }));
            for (const g of groups) {
                basePools.sort((a, b) => a.entries.length - b.entries.length);
                basePools[0].entries.push(...g.entries);
            }
            basePools = basePools.filter((p) => p.entries.length > 0);
        }
    } else if (list.length <= 1 || cap <= 1) {
        return [{ name: 'pool1_all', entries: list }];
    } else {
        const poolCount = Math.min(cap, list.length);
        const buckets = Array.from({ length: poolCount }, (_, i) => ({ name: `pool${i + 1}`, entries: [] }));
        list.forEach((v, i) => buckets[i % poolCount].entries.push(v));
        return buckets.filter((b) => b.entries.length > 0);
    }

    // Split the largest pool until pool count matches available keys/cap (no hardcoded 50-arc floor)
    while (basePools.length < cap) {
        let largestIdx = -1;
        let largestLen = 1;
        for (let i = 0; i < basePools.length; i++) {
            if (basePools[i].entries.length > largestLen) {
                largestLen = basePools[i].entries.length;
                largestIdx = i;
            }
        }
        if (largestIdx === -1) break;
        const target = basePools[largestIdx];
        const mid = Math.ceil(target.entries.length / 2);
        basePools.splice(
            largestIdx,
            1,
            { name: `${target.name}_a`, entries: target.entries.slice(0, mid) },
            { name: `${target.name}_b`, entries: target.entries.slice(mid) }
        );
    }
    return basePools;
}

function buildAliasHint(query, aliases = []) {
    const ql = String(query || '').toLowerCase();
    const groups = [];
    for (const g of Array.isArray(aliases) ? aliases : []) {
        if (Array.isArray(g) && g.some((a) => ql.includes(String(a || '').toLowerCase()))) {
            groups.push(g.map((a) => String(a || '').trim()).filter(Boolean));
        }
    }
    return groups;
}

function buildArcCatalogLine(arc) {
    const aid = String(arc?.arc_id || '');
    const cat = String(arc?.category || arc?.series || '').trim();
    const title = String(arc?.title || '').trim();
    const chars = (Array.isArray(arc?.characters) ? arc.characters : []).join('、');
    const desc = String(arc?.description || '').trim();
    return `[A${aid}] (${cat}) ${title}${chars ? ` | 人物:${chars}` : ''}${desc ? ` | ${desc}` : ''}`;
}

function selectScenesFromArc(scenes = [], quota = 40, bm25ScoreMap = null) {
    const list = Array.isArray(scenes) ? scenes : [];
    const cap = Math.max(1, Math.floor(Number(quota) || list.length || 1));
    if (list.length <= cap) return list;

    const picked = [];
    const pickedIdx = new Set();
    if (bm25ScoreMap && bm25ScoreMap.size) {
        const scored = [];
        for (let i = 0; i < list.length; i++) {
            const s = bm25ScoreMap.get(String(list[i]?.node_id || '')) || 0;
            if (s > 0) scored.push({ i, s });
        }
        scored.sort((a, b) => b.s - a.s);
        for (const item of scored) {
            if (picked.length >= cap) break;
            picked.push(list[item.i]);
            pickedIdx.add(item.i);
        }
    }
    // Fill any remaining slots with evenly-spaced scenes across the full arc (preserving head + climax tail)
    const need = cap - picked.length;
    if (need > 0) {
        const rest = [];
        for (let i = 0; i < list.length; i++) {
            if (!pickedIdx.has(i)) rest.push(list[i]);
        }
        if (rest.length <= need) {
            picked.push(...rest);
        } else if (need === 1) {
            picked.push(rest[rest.length - 1]);
        } else {
            const step = (rest.length - 1) / (need - 1);
            const used = new Set();
            for (let k = 0; k < need; k++) {
                const idx = Math.min(rest.length - 1, Math.round(k * step));
                if (!used.has(idx)) {
                    used.add(idx);
                    picked.push(rest[idx]);
                }
            }
        }
    }
    return picked;
}

function applyMaxPerArc(scored, limit, maxPerArc = 4, poolOfArc = null) {
    const primary = [];
    const overflow = [];
    const arcCnt = new Map();
    const poolCnt = new Map();
    const unlimitedArc = !Number.isFinite(maxPerArc) || maxPerArc <= 0;
    const distinctPools = !unlimitedArc && poolOfArc ? new Set(scored.map((x) => poolOfArc.get(String(x.arc_id || ''))).filter(Boolean)).size : 0;
    const maxPerPool = distinctPools >= 3 ? Math.max(4, Math.ceil(limit * 0.6)) : (distinctPools === 2 ? Math.max(4, Math.ceil(limit * 0.7)) : limit);

    for (const item of scored) {
        const aid = String(item.arc_id || '');
        const pid = poolOfArc ? (poolOfArc.get(aid) || '') : '';
        const ac = arcCnt.get(aid) || 0;
        const pc = pid ? (poolCnt.get(pid) || 0) : 0;
        if ((!unlimitedArc && aid && ac >= maxPerArc) || (!unlimitedArc && pid && pc >= maxPerPool)) {
            overflow.push(item);
            continue;
        }
        arcCnt.set(aid, ac + 1);
        if (pid) poolCnt.set(pid, pc + 1);
        primary.push(item);
        if (primary.length >= limit) break;
    }
    if (primary.length < limit) {
        for (const item of overflow) {
            primary.push(item);
            if (primary.length >= limit) break;
        }
    }
    return primary;
}

export async function requestGeminiDecisions(
    sharedInput,
    questions,
    { apiKey, fallbackKeys = [], decisionBase = '', decisionModel = '', signal = null, timeoutMs = 30000, onKeyUsed = null } = {}
) {
    const candidateKeys = [apiKey, ...(Array.isArray(fallbackKeys) ? fallbackKeys : [])]
        .map((k) => String(k || '').trim())
        .filter((k, i, arr) => k && arr.indexOf(k) === i);
    if (!candidateKeys.length) throw new Error('Gemini Decisions API key missing');

    const isSystemOne = isSystemOneProtocol(decisionBase, decisionModel);
    const url = resolveDecisionEndpoint(decisionBase, decisionModel);
    const model = String(decisionModel || '').trim() || (isSystemOne ? DEFAULT_SYSTEMONE_MODEL : DEFAULT_DECISION_MODEL);
    const cachedSchema = decisionSchemaCache.get(url);
    const initialSchema = cachedSchema || (isSystemOne ? 'state' : 'input');
    const now = Date.now();
    const questionCount = questions && typeof questions === 'object' ? Object.keys(questions).length : 0;

    // Try only keys not currently in 429 cooldown; fail fast so caller can fall back to chunked-rerank immediately
    const readyKeys = candidateKeys.filter((k) => (decisionKeyCooldownUntil.get(k) || 0) <= now);
    if (!readyKeys.length) {
        const err = new Error('Gemini Decisions all keys cooling down (429)');
        err.status = 429;
        throw err;
    }

    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort();
    if (signal) {
        if (signal.aborted) ctrl.abort();
        else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null;

    try {
        let lastErr = null;
        for (const key of readyKeys) {
            const headers = { 'Content-Type': 'application/json; charset=utf-8' };
            if (key.startsWith('AIza') || key.startsWith('AQ.') || (/\/v1beta\/decisions$/i.test(url) && !key.startsWith('ya29.') && !key.startsWith('sk-'))) {
                headers['x-goog-api-key'] = key;
            } else {
                headers.Authorization = `Bearer ${key}`;
            }
            const schemasToTry = cachedSchema
                ? [cachedSchema]
                : [initialSchema, initialSchema === 'state' ? 'input' : 'state'];
            let hitRateLimit = false;
            let firstSchemaErr = null;
            for (let si = 0; si < schemasToTry.length; si++) {
                const schema = schemasToTry[si];
                const body = safeJsonStringify(buildDecisionPayload(schema, model, sharedInput, questions));
                let res = null;
                for (let netTry = 0; netTry < 2; netTry++) {
                    try {
                        res = await fetchWithStCorsProxyFallback(fetch, url, {
                            method: 'POST',
                            headers,
                            body,
                            signal: ctrl.signal,
                        });
                        if (netTry === 0 && (res.status === 502 || res.status === 503 || res.status === 504)) {
                            await res.text().catch(() => '');
                            await new Promise((r) => setTimeout(r, 300));
                            continue;
                        }
                        break;
                    } catch (netErr) {
                        if (netTry === 0 && !netErr?.isCorsProxyDisabled && !ctrl.signal.aborted && !signal?.aborted) {
                            await new Promise((r) => setTimeout(r, 300));
                            continue;
                        }
                        throw netErr;
                    }
                }
                if (res.status === 429) {
                    const raw429 = await res.text().catch(() => '');
                    const isTokenLimit = /input token|token.*limit|too large|exceed/i.test(raw429);
                    const err429 = new Error(`Gemini Decisions rate limited (429)${raw429 ? ': ' + raw429.slice(0, 140) : ''}`);
                    err429.status = 429;
                    err429.isTokenLimit = isTokenLimit;
                    // If a multi-question batch exceeds per-minute input token cap, bubble up immediately so
                    // runWithAutoSplit can halve the batch instead of burning and cooling down every key.
                    if (isTokenLimit && questionCount > 1) {
                        throw err429;
                    }
                    decisionKeyCooldownUntil.set(key, Date.now() + DECISION_429_COOLDOWN_MS);
                    lastErr = err429;
                    hitRateLimit = true;
                    break; // instant failover to next ready key, zero 15s sleep
                }
                if (!res.ok) {
                    const rawErr = await res.text().catch(() => '');
                    const err = new Error(`Gemini Decisions HTTP ${res.status}${rawErr ? ': ' + rawErr.slice(0, 140) : ''}`);
                    err.status = res.status;
                    if (!firstSchemaErr) firstSchemaErr = err;
                    if ((res.status === 400 || res.status === 422) && si + 1 < schemasToTry.length) {
                        continue; // negotiate alternate state/input schema once on uncached endpoint
                    }
                    throw firstSchemaErr;
                }
                decisionSchemaCache.set(url, schema);
                if (typeof onKeyUsed === 'function') onKeyUsed(key);
                return await res.json();
            }
            if (hitRateLimit) continue;
            if (firstSchemaErr) throw firstSchemaErr;
        }
        throw lastErr || Object.assign(new Error('Gemini Decisions all keys rate limited (429)'), { status: 429 });
    } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
}

export async function runDecisionPoolSearch(
    rawQuery,
    visibleArcs,
    {
        decisionKeys = '',
        decisionBase = '',
        decisionModel = '',
        aliases = [],
        grepHits = [],
        bm25Hits = [],
        retrievalLimits = null,
        skipArcPrefilter = false,
        limit = 10,
        maxPerArc = 4,
        signal = null,
    } = {}
) {
    const t0 = Date.now();
    const q = String(rawQuery || '').trim();
    const keys = parseDecisionKeys(decisionKeys);
    const cap = Math.min(Math.max(Math.floor(Number(limit) || 10), 3), 24);
    if (!q || !keys.length || !Array.isArray(visibleArcs) || !visibleArcs.length) {
        return { took_ms: 0, candidates: [], vectorStatus: 'skipped', rerankStatus: 'off', bm25Hits: 0, grepHits: 0, inputTokens: 0 };
    }

    const lim = retrievalLimits && typeof retrievalLimits === 'object' ? retrievalLimits : {};
    const effectiveMaxPerArc = lim.maxPerArc !== undefined && lim.maxPerArc !== '' && lim.maxPerArc !== null
        ? resolveOptionalLimit(lim.maxPerArc, maxPerArc)
        : maxPerArc;
    const aliasGroups = buildAliasHint(q, aliases);
    const aliasHint = aliasGroups.length ? '别名对照：' + aliasGroups.map((g) => g.join('=')).join('；') : '';
    const isSystemOne = isSystemOneProtocol(decisionBase, decisionModel);
    const hasUserBatch = lim.decisionBatchSize !== undefined && lim.decisionBatchSize !== '' && lim.decisionBatchSize !== null;
    const effectiveBatch = hasUserBatch
        ? resolveOptionalLimit(lim.decisionBatchSize, Infinity)
        : Infinity;
    let pools;
    if (hasUserBatch) {
        // Honor user-configured decisionBatchSize verbatim (0 = Infinity, no silent clamping)
        if (!Number.isFinite(effectiveBatch) || visibleArcs.length <= effectiveBatch) {
            pools = [{ name: 'pool1_all', entries: visibleArcs }];
        } else {
            pools = [];
            for (let i = 0; i < visibleArcs.length; i += effectiveBatch) {
                pools.push({ name: `batch_${pools.length + 1}`, entries: visibleArcs.slice(i, i + effectiveBatch) });
            }
        }
    } else if (isSystemOne || (decisionBase && keys.length <= 1)) {
        // Zero hardcoded model cap: send as one batch and auto-split on HTTP 400/413/422 if the endpoint enforces a limit
        pools = [{ name: 'pool1_all', entries: visibleArcs }];
    } else {
        pools = partitionArcsIntoPools(visibleArcs, Math.max(3, keys.length));
    }
    const rot = decisionKeyRot++;
    const keyToks = new Array(keys.length).fill(0);
    let totalTokens = 0;

    const directFullScene = Boolean(skipArcPrefilter);

    // Shot 1: parallel noul across pools (skipped when caller scoped arc_ids or small catalog on SystemOne)
    let splitRot = 0;
    const poolResults = directFullScene
        ? []
        : await Promise.all(
        pools.map(async (pool, idx) => {
            const subResults = await runWithAutoSplit(
                pool.entries,
                async (entries) => {
                    const kIdx = (rot + splitRot++) % keys.length;
                    const lines = [
                        `用户查询：${q}`,
                        aliasHint,
                        '规则：以查询中的核心人物、专有名词、事件为首要锚点，判断各篇章是否包含答案。纯日常闲聊全部判否，勿因泛化标题误判。',
                        '',
                    ];
                    const qs = {};
                    for (const { arc } of entries) {
                        const aid = String(arc.arc_id);
                        lines.push(buildArcCatalogLine(arc));
                        qs[`a_${aid}`] = { type: 'noul', instructions: `[A${aid}]含答案？` };
                    }
                    let usedKeyIdx = kIdx;
                    const data = await requestGeminiDecisions(lines.filter(Boolean).join('\n'), qs, {
                        apiKey: keys[kIdx],
                        fallbackKeys: keys.filter((_, i) => i !== kIdx),
                        decisionBase,
                        decisionModel,
                        signal,
                        onKeyUsed: (usedKey) => {
                            const foundIdx = keys.indexOf(usedKey);
                            if (foundIdx >= 0) usedKeyIdx = foundIdx;
                        },
                    });
                    if (!data?.answers || typeof data.answers !== 'object' || Object.keys(data.answers).length === 0) {
                        throw new Error('Gemini Decisions returned empty answers');
                    }
                    const tok = Number(data?.usage?.total_input_tokens ?? data?.usage?.input_tokens ?? 0);
                    keyToks[usedKeyIdx] += tok;
                    totalTokens += tok;
                    return data;
                },
                signal
            );
            const mergedAnswers = {};
            for (const d of subResults) Object.assign(mergedAnswers, d?.answers || {});
            return { pool, data: { answers: mergedAnswers } };
        })
    );

    const arcEntryMap = new Map(visibleArcs.map((v) => [String(v.arc.arc_id), v]));
    const poolOfArc = new Map();
    for (const p of pools) {
        for (const v of p.entries) poolOfArc.set(String(v.arc.arc_id), p.name);
    }
    const sceneLookup = new Map();
    for (const v of visibleArcs) {
        for (const sc of v.scenes || []) sceneLookup.set(String(sc.node_id), { arc: v.arc, sc });
    }

    const candMap = new Map();
    const bm25ScoreMap = new Map();
    for (const bh of Array.isArray(bm25Hits) ? bm25Hits : []) {
        const nid = String(bh?.node_id || '');
        const sc = Number(bh?.score || 0);
        if (nid && sc > 0 && (!bm25ScoreMap.has(nid) || sc > bm25ScoreMap.get(nid))) {
            bm25ScoreMap.set(nid, sc);
        }
    }
    // 1. Guaranteed slots for top grep hits (capped at 18 so they never crowd out pool picks)
    for (const gh of (Array.isArray(grepHits) ? grepHits : []).slice(0, 18)) {
        const nid = String(gh?.node_id || '');
        const found = sceneLookup.get(nid);
        if (!found || candMap.has(nid)) continue;
        const snippet = String(gh.snippet || '').slice(0, 120);
        candMap.set(nid, {
            node_id: nid,
            arc: found.arc,
            sc: found.sc,
            text: buildSceneObiText(found.arc, found.sc),
            grepNote: snippet ? `[正文命中:${snippet.slice(0, 48)}]` : '[正文命中]',
            grepMeta: gh,
            sources: ['grep'],
            prio: 100 + Number(gh.score || 0),
        });
    }
    // 1b. Guaranteed slots for top BM25F scene hits (capped at 12, rescues climax scenes missed by Shot 1)
    let bm25Added = 0;
    for (const bh of Array.isArray(bm25Hits) ? bm25Hits : []) {
        if (bm25Added >= 12) break;
        const nid = String(bh?.node_id || '');
        const found = sceneLookup.get(nid);
        if (!found) continue;
        if (candMap.has(nid)) {
            candMap.get(nid).sources.push('bm25');
            continue;
        }
        candMap.set(nid, {
            node_id: nid,
            arc: found.arc,
            sc: found.sc,
            text: buildSceneObiText(found.arc, found.sc),
            grepNote: '',
            grepMeta: null,
            sources: ['bm25'],
            prio: 50 + Number(bh.score || 0),
        });
        bm25Added += 1;
    }

    // 2. Fair per-pool quota for Shot 2 (default unlimited; respects user shot2Budget verbatim)
    const totalShot2Budget = resolveOptionalLimit(lim.shot2Budget, Infinity);
    const perPoolBudget = Number.isFinite(totalShot2Budget)
        ? Math.max(16, Math.floor((totalShot2Budget - candMap.size) / Math.max(1, poolResults.length)))
        : Infinity;

    const shortlistedArcIds = new Set();
    if (directFullScene) {
        for (const entry of visibleArcs) {
            shortlistedArcIds.add(String(entry.arc.arc_id));
            for (const sc of entry.scenes || []) {
                const nid = String(sc.node_id);
                if (!candMap.has(nid)) {
                    candMap.set(nid, {
                        node_id: nid,
                        arc: entry.arc,
                        sc,
                        text: buildSceneObiText(entry.arc, sc),
                        grepNote: '',
                        grepMeta: null,
                        sources: ['decision'],
                        prio: 10,
                    });
                } else {
                    candMap.get(nid).sources.push('decision');
                }
            }
        }
    }
    for (const { data } of poolResults) {
        const ans = data?.answers || {};
        const scored = Object.entries(ans)
            .map(([k, v]) => [Number(v?.noul || 0), k.slice(2)])
            .sort((a, b) => b[0] - a[0]);
        const picks = scored.filter(([p]) => p >= 0.35).slice(0, 6);
        if (!picks.length && scored.length) picks.push(scored[0]);
        const arcQuota = Math.max(12, Math.floor(perPoolBudget / Math.max(1, picks.length)));
        let addedForPool = 0;
        for (const [p, aid] of picks) {
            shortlistedArcIds.add(String(aid));
            if (addedForPool >= perPoolBudget) break;
            const entry = arcEntryMap.get(aid);
            if (!entry) continue;
            const remaining = perPoolBudget - addedForPool;
            const chosenScenes = selectScenesFromArc(entry.scenes || [], Math.min(arcQuota, remaining), bm25ScoreMap);
            for (const sc of chosenScenes) {
                if (addedForPool >= perPoolBudget) break;
                const nid = String(sc.node_id);
                if (!candMap.has(nid)) {
                    candMap.set(nid, {
                        node_id: nid,
                        arc: entry.arc,
                        sc,
                        text: buildSceneObiText(entry.arc, sc),
                        grepNote: '',
                        grepMeta: null,
                        sources: ['decision'],
                        prio: p * 10,
                    });
                    addedForPool += 1;
                } else {
                    candMap.get(nid).sources.push('decision');
                }
            }
        }
    }

    const candidates = Number.isFinite(totalShot2Budget) ? [...candMap.values()].slice(0, totalShot2Budget) : [...candMap.values()];
    if (!candidates.length) {
        return { took_ms: Date.now() - t0, candidates: [], vectorStatus: decisionModel || DEFAULT_DECISION_MODEL, rerankStatus: 'off', bm25Hits: 0, grepHits: grepHits.length, inputTokens: totalTokens };
    }

    // Shot 2: score merged candidates (auto-shard evenly across multiple keys when unbatched; auto-split on 400/413/422)
    const shot2Idx = keyToks.indexOf(Math.min(...keyToks));
    const shot2Batches = [];
    if (hasUserBatch) {
        if (!Number.isFinite(effectiveBatch) || candidates.length <= effectiveBatch) {
            shot2Batches.push(candidates);
        } else {
            for (let i = 0; i < candidates.length; i += effectiveBatch) {
                shot2Batches.push(candidates.slice(i, i + effectiveBatch));
            }
        }
    } else if (keys.length > 1 && candidates.length >= keys.length * 8) {
        const perKey = Math.ceil(candidates.length / keys.length);
        for (let i = 0; i < candidates.length; i += perKey) {
            shot2Batches.push(candidates.slice(i, i + perKey));
        }
    } else {
        shot2Batches.push(candidates);
    }
    let shot2SplitRot = 0;
    const shot2Nested = await Promise.all(
        shot2Batches.map((batch, bIdx) =>
            runWithAutoSplit(
                batch,
                async (subBatch) => {
                    const scLines = [
                        `用户查询：${q}`,
                        aliasHint,
                        DECISION_SCORE_RULE,
                        '',
                    ];
                    const scQs = {};
                    subBatch.forEach((c, i) => {
                        scLines.push(`[S${i}] ${c.text}${c.grepNote ? ' | ' + c.grepNote : ''}`);
                        scQs[`s_${i}`] = { type: 'score', instructions: `[S${i}]`, criteria: DECISION_SCENE_CRITERIA };
                    });
                    const kIdx = (shot2Idx + shot2SplitRot++) % keys.length;
                    const r2 = await requestGeminiDecisions(scLines.filter(Boolean).join('\n'), scQs, {
                        apiKey: keys[kIdx],
                        fallbackKeys: keys.filter((_, i) => i !== kIdx),
                        decisionBase,
                        decisionModel,
                        signal,
                    });
                    if (!r2?.answers || typeof r2.answers !== 'object' || Object.keys(r2.answers).length === 0) {
                        throw new Error('Gemini Decisions Shot 2 returned empty answers');
                    }
                    totalTokens += Number(r2?.usage?.total_input_tokens ?? r2?.usage?.input_tokens ?? 0);
                    return { batch: subBatch, ans: r2.answers };
                },
                signal
            )
        )
    );
    const shot2Results = shot2Nested.flat();

    const scoredScenes = [];
    for (const { batch, ans: ans2 } of shot2Results) {
        batch.forEach((c, i) => {
            const sc = Number(ans2[`s_${i}`]?.score || 0);
            scoredScenes.push({
                node_id: c.node_id,
                arc_id: c.arc.arc_id,
                order: c.sc.order ?? c.arc.order ?? null,
                text: c.text,
                _rrf: { sources: [...new Set([...c.sources, 'rerank'])], rerankScore: sc, score: sc },
                _grep: c.grepMeta || null,
                _score: sc,
            });
        });
    }
    scoredScenes.sort((a, b) => b._score - a._score);

    const finalScenes = applyMaxPerArc(scoredScenes, cap, effectiveMaxPerArc, poolOfArc);
    return {
        took_ms: Date.now() - t0,
        candidates: finalScenes,
        vectorStatus: decisionModel || DEFAULT_DECISION_MODEL,
        rerankStatus: 'decision-score',
        bm25Hits: bm25ScoreMap.size,
        grepHits: Array.isArray(grepHits) ? grepHits.length : 0,
        inputTokens: totalTokens,
        coverage: {
            totalArcs: visibleArcs.length,
            shortlistedArcs: shortlistedArcIds.size,
            scoredScenes: scoredScenes.length,
            topScore: scoredScenes[0]?._score ?? 0,
            directFullScene,
        },
    };
}

export async function runChunkedRerankSearch(
    rawQuery,
    visibleArcs,
    {
        rerankBase = '',
        rerankKey = '',
        rerankModel = '',
        chatBase = '',
        chatKey = '',
        customHeaders = null,
        aliases = [],
        grepHits = [],
        bm25Hits = [],
        retrievalLimits = null,
        chunkSize = 30,
        limit = 10,
        maxPerArc = 4,
        signal = null,
    } = {}
) {
    const t0 = Date.now();
    const q = String(rawQuery || '').trim();
    const cap = Math.min(Math.max(Math.floor(Number(limit) || 10), 3), 64);
    const step = Math.min(Math.max(Math.floor(Number(chunkSize) || 30), 10), 200);
    if (!q || !rerankModel || !Array.isArray(visibleArcs) || !visibleArcs.length) {
        return { took_ms: 0, candidates: [], rerankStatus: 'off', bm25Hits: 0, grepHits: 0 };
    }

    const lim = retrievalLimits && typeof retrievalLimits === 'object' ? retrievalLimits : {};
    const effectiveMaxPerArc = lim.maxPerArc !== undefined && lim.maxPerArc !== '' && lim.maxPerArc !== null
        ? resolveOptionalLimit(lim.maxPerArc, maxPerArc)
        : maxPerArc;
    const aliasGroups = buildAliasHint(q, aliases);
    const enrichedQuery = aliasGroups.length
        ? `${q} (${aliasGroups.map((g) => g.join('/')).join(', ')})`
        : q;

    const rrOpts = { rerankBase, rerankKey, rerankModel, chatBase, chatKey, customHeaders, retrievalLimits: lim };

    async function rerankInChunks(items, textFn, topPerChunk) {
        const chunks = [];
        for (let i = 0; i < items.length; i += step) {
            chunks.push(items.slice(i, i + step));
        }
        const results = await Promise.all(
            chunks.map(async (slice) => {
                const docs = slice.map(textFn);
                const r = await requestSceneRerank(enrichedQuery, docs, rrOpts, { signal });
                return (r || [])
                    .map((hit) => ({ item: slice[hit.index], score: Number(hit.relevanceScore ?? hit.score) || 0 }))
                    .filter((x) => x.item)
                    .sort((a, b) => b.score - a.score)
                    .slice(0, Math.min(topPerChunk, docs.length));
            })
        );
        return results.flat().sort((a, b) => b.score - a.score);
    }

    // Shot 1: small-chunk high-concurrency Arc rerank
    const pools = partitionArcsIntoPools(visibleArcs, 3);
    const poolOfArc = new Map();
    for (const p of pools) {
        for (const v of p.entries) poolOfArc.set(String(v.arc.arc_id), p.name);
    }
    const arcHits = await rerankInChunks(visibleArcs, (v) => buildArcCatalogLine(v.arc), 10);

    const sceneLookup = new Map();
    for (const v of visibleArcs) {
        for (const sc of v.scenes || []) sceneLookup.set(String(sc.node_id), { arc: v.arc, sc });
    }

    const candMap = new Map();
    const bm25ScoreMap = new Map();
    for (const bh of Array.isArray(bm25Hits) ? bm25Hits : []) {
        const nid = String(bh?.node_id || '');
        const sc = Number(bh?.score || 0);
        if (nid && sc > 0 && (!bm25ScoreMap.has(nid) || sc > bm25ScoreMap.get(nid))) {
            bm25ScoreMap.set(nid, sc);
        }
    }
    for (const gh of (Array.isArray(grepHits) ? grepHits : []).slice(0, 24)) {
        const nid = String(gh?.node_id || '');
        const found = sceneLookup.get(nid);
        if (!found || candMap.has(nid)) continue;
        candMap.set(nid, {
            node_id: nid,
            arc: found.arc,
            sc: found.sc,
            text: buildSceneObiText(found.arc, found.sc),
            grepMeta: gh,
            sources: ['grep'],
        });
    }
    let bm25Added = 0;
    for (const bh of Array.isArray(bm25Hits) ? bm25Hits : []) {
        if (bm25Added >= 12) break;
        const nid = String(bh?.node_id || '');
        const found = sceneLookup.get(nid);
        if (!found) continue;
        if (candMap.has(nid)) {
            candMap.get(nid).sources.push('bm25');
            continue;
        }
        candMap.set(nid, {
            node_id: nid,
            arc: found.arc,
            sc: found.sc,
            text: buildSceneObiText(found.arc, found.sc),
            grepMeta: null,
            sources: ['bm25'],
        });
        bm25Added += 1;
    }

    // Fair per-pool scene budget; respects user shot2Budget (0 = unlimited)
    const totalBudget = resolveOptionalLimit(lim.shot2Budget, 150);
    const perPoolBudget = Number.isFinite(totalBudget)
        ? Math.max(24, Math.floor((totalBudget - candMap.size) / Math.max(1, pools.length)))
        : Infinity;
    for (const p of pools) {
        let addedForPool = 0;
        const poolArcs = arcHits.filter((x) => poolOfArc.get(String(x.item.arc.arc_id)) === p.name).slice(0, 6);
        const arcQuota = Math.max(16, Math.floor(perPoolBudget / Math.max(1, poolArcs.length)));
        for (const h of poolArcs) {
            if (addedForPool >= perPoolBudget) break;
            const remaining = perPoolBudget - addedForPool;
            const chosenScenes = selectScenesFromArc(h.item.scenes || [], Math.min(arcQuota, remaining), bm25ScoreMap);
            for (const sc of chosenScenes) {
                if (addedForPool >= perPoolBudget) break;
                const nid = String(sc.node_id);
                if (!candMap.has(nid)) {
                    candMap.set(nid, {
                        node_id: nid,
                        arc: h.item.arc,
                        sc,
                        text: buildSceneObiText(h.item.arc, sc),
                        grepMeta: null,
                        sources: ['rerank'],
                    });
                    addedForPool += 1;
                } else {
                    candMap.get(nid).sources.push('rerank');
                }
            }
        }
    }

    const candidates = Number.isFinite(totalBudget) ? [...candMap.values()].slice(0, totalBudget) : [...candMap.values()];
    if (!candidates.length) {
        return { took_ms: Date.now() - t0, candidates: [], vectorStatus: 'chunked-rerank', rerankStatus: rerankModel, bm25Hits: 0, grepHits: grepHits.length };
    }

    // Shot 2: small-chunk high-concurrency Scene rerank (scale per-chunk keep count to satisfy requested cap)
    const scChunkCount = Math.max(1, Math.ceil(candidates.length / step));
    const scTopPerChunk = Math.max(8, Math.ceil(cap / scChunkCount));
    const scHits = await rerankInChunks(
        candidates,
        (c) => (c.grepMeta?.snippet ? `${c.text} | [正文命中:${String(c.grepMeta.snippet).slice(0, 80)}]` : c.text),
        scTopPerChunk
    );
    const scoredScenes = scHits.map(({ item: c, score }) => ({
        node_id: c.node_id,
        arc_id: c.arc.arc_id,
        order: c.sc.order ?? c.arc.order ?? null,
        text: c.text,
        _rrf: { sources: [...new Set(c.sources)], rerankScore: score, score },
        _grep: c.grepMeta || null,
        _score: score,
    }));

    const finalScenes = applyMaxPerArc(scoredScenes, cap, effectiveMaxPerArc, poolOfArc);
    return {
        took_ms: Date.now() - t0,
        candidates: finalScenes,
        vectorStatus: 'chunked-rerank',
        rerankStatus: rerankModel,
        bm25Hits: bm25ScoreMap.size,
        grepHits: Array.isArray(grepHits) ? grepHits.length : 0,
    };
}

// ---- 100%-Coverage Character Timeline (Entity Chronology, zero slicing) ----

export function expandCharacterTerms(rawCharacter, aliases = []) {
    const q = String(rawCharacter || '').trim();
    if (!q) return [];
    const ql = q.toLowerCase();
    const termSet = new Set([q]);
    const list = Array.isArray(aliases) ? aliases : [];
    let exactHit = false;
    for (const g of list) {
        if (!Array.isArray(g)) continue;
        if (g.some((a) => String(a || '').trim().toLowerCase() === ql)) {
            exactHit = true;
            for (const a of g) {
                const s = String(a || '').trim();
                if (s) termSet.add(s);
            }
        }
    }
    // Fallback to substring match only when no exact alias group matched, ignoring 1-char codes (e.g. "M", "K")
    if (!exactHit) {
        for (const g of list) {
            if (!Array.isArray(g)) continue;
            const hit = g.some((a) => {
                const al = String(a || '').trim().toLowerCase();
                return al.length >= 2 && ql.includes(al);
            });
            if (hit) {
                for (const a of g) {
                    const s = String(a || '').trim();
                    if (s) termSet.add(s);
                }
            }
        }
    }
    return [...termSet];
}

function compileTermRegexes(terms) {
    return terms.map((t) => {
        const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return /^[A-Za-z0-9_-]+$/.test(t)
            ? new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, 'i')
            : new RegExp(esc, 'i');
    });
}

/**
 * Deterministic scene-level (±1 neighbor) hard-pruning by character presence (0 LLM cost).
 * Eliminates arcs and unrelated scenes within large arcs where requested characters never appear.
 * For multiple characters, intersects arcs first (keeping matched scenes ±1), falling back to union.
 */
export function filterArcsByCharacters(visibleArcs = [], characters = [], aliases = []) {
    const names = (Array.isArray(characters) ? characters : [characters])
        .map((x) => String(x || '').trim())
        .filter(Boolean);
    if (!names.length || !Array.isArray(visibleArcs) || !visibleArcs.length) {
        return { matchedArcs: visibleArcs, mode: 'none', names: [], totalArcs: visibleArcs.length, matchedCount: visibleArcs.length };
    }
    const perCharHits = names.map((name) => {
        const terms = expandCharacterTerms(name, aliases);
        const regexes = compileTermRegexes(terms);
        const hitStr = (s) => Boolean(s) && regexes.some((re) => re.test(String(s)));
        const hitArr = (arr) => Array.isArray(arr) && arr.some((x) => hitStr(x));
        const arcSceneMap = new Map(); // arcIdx -> Set<sceneIdx> (or null if arc-level-only hit)
        for (let i = 0; i < visibleArcs.length; i++) {
            const { arc, scenes } = visibleArcs[i];
            const list = Array.isArray(scenes) ? scenes : [];
            const directIdx = new Set();
            for (let j = 0; j < list.length; j++) {
                const sc = list[j];
                if (hitArr(sc?.characters) || hitStr(sc?.title) || hitStr(sc?.summary)) {
                    directIdx.add(j);
                }
            }
            if (directIdx.size > 0) {
                arcSceneMap.set(i, directIdx);
            } else if (hitArr(arc?.characters) || hitStr(arc?.title)) {
                arcSceneMap.set(i, null);
            }
        }
        return arcSceneMap;
    });

    const buildPrunedEntries = (arcIndices) => {
        const out = [];
        for (const i of arcIndices) {
            const { arc, scenes } = visibleArcs[i];
            const list = Array.isArray(scenes) ? scenes : [];
            if (!list.length) continue;
            const keepIdx = new Set();
            let hasDirect = false;
            for (const m of perCharHits) {
                if (!m.has(i)) continue;
                const sSet = m.get(i);
                if (sSet && sSet.size > 0) {
                    hasDirect = true;
                    for (const j of sSet) {
                        if (j > 0) keepIdx.add(j - 1);
                        keepIdx.add(j);
                        if (j + 1 < list.length) keepIdx.add(j + 1);
                    }
                }
            }
            const prunedScenes = hasDirect
                ? list.filter((_, j) => keepIdx.has(j))
                : (list.length <= 4 ? list : list.slice(0, 2));
            if (prunedScenes.length) out.push({ arc, scenes: prunedScenes });
        }
        return out;
    };

    if (perCharHits.length === 1) {
        const matched = buildPrunedEntries([...perCharHits[0].keys()]);
        return { matchedArcs: matched, mode: 'single', names, totalArcs: visibleArcs.length, matchedCount: matched.length };
    }
    const interIdx = [];
    for (const i of perCharHits[0].keys()) {
        if (perCharHits.every((m) => m.has(i))) interIdx.push(i);
    }
    if (interIdx.length) {
        const matched = buildPrunedEntries(interIdx);
        return { matchedArcs: matched, mode: 'intersection', names, totalArcs: visibleArcs.length, matchedCount: matched.length };
    }
    const unionIdx = new Set();
    for (const m of perCharHits) {
        for (const i of m.keys()) unionIdx.add(i);
    }
    const matched = buildPrunedEntries([...unionIdx].sort((a, b) => a - b));
    return { matchedArcs: matched, mode: 'union', names, totalArcs: visibleArcs.length, matchedCount: matched.length };
}

export function buildCharacterTimeline(
    rawCharacter,
    visibleArcs = [],
    { aliases = [], category = '', maxChars = 32000 } = {}
) {
    const t0 = Date.now();
    const effectiveMaxChars = resolveOptionalLimit(maxChars, 32000);
    const q = String(rawCharacter || '').trim();
    if (!q || !Array.isArray(visibleArcs) || !visibleArcs.length) {
        return { text: '未指定角色或书库为空。', totalArcs: 0, totalScenes: 0, aliasesUsed: [], arcIds: [], nodeIds: [], took_ms: 0 };
    }

    // Expand character name via corpus alias table (exact-match first to prevent 1-char bleed)
    const terms = expandCharacterTerms(q, aliases);
    const termRegexes = compileTermRegexes(terms);
    const catFilter = String(category || '').trim();

    const matchesStr = (s) => {
        if (!s) return false;
        const str = String(s);
        return termRegexes.some((re) => re.test(str));
    };
    const matchesArr = (arr) => Array.isArray(arr) && arr.some((x) => matchesStr(x));

    const matchedArcs = [];
    for (let idx = 0; idx < visibleArcs.length; idx++) {
        const { arc, scenes } = visibleArcs[idx];
        if (catFilter && String(arc?.category || '') !== catFilter && !String(arc?.series || '').includes(catFilter)) {
            continue;
        }
        const arcTitleHit = matchesStr(arc?.title);
        const arcCharHit = matchesArr(arc?.characters);
        const directScenes = [];
        for (const sc of scenes || []) {
            if (matchesArr(sc?.characters) || matchesStr(sc?.title) || matchesStr(sc?.summary)) {
                directScenes.push(sc);
            }
        }
        const hasOrder = arc?.order !== null && arc?.order !== undefined && arc?.order !== '' && Number.isFinite(Number(arc.order));
        const orderVal = hasOrder ? Number(arc.order) : Infinity;
        if (directScenes.length) {
            matchedArcs.push({
                arc,
                scenes: directScenes,
                order: orderVal,
                idx,
            });
        } else if (arcTitleHit || arcCharHit) {
            // Arc mentions the character at arc level only: include scenes if small arc, else arc-level marker
            matchedArcs.push({
                arc,
                scenes: (scenes || []).length <= 4 ? (scenes || []) : [],
                arcOnlyCount: (scenes || []).length,
                order: orderVal,
                idx,
            });
        }
    }

    // Preserve natural corpus order for unordered arcs; sort ordered arcs chronologically by order
    matchedArcs.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.idx - b.idx));

    const totalArcs = matchedArcs.length;
    const totalScenes = matchedArcs.reduce((sum, x) => sum + (x.scenes.length || x.arcOnlyCount || 0), 0);
    const arcIds = matchedArcs.map((x) => String(x.arc.arc_id));
    const nodeIds = matchedArcs.flatMap((x) => x.scenes.map((s) => String(s.node_id)));

    if (!totalArcs) {
        return {
            text: `未在当前可见目录中找到角色「${q}」（别名：${terms.join('/')}）的出场记录。`,
            totalArcs: 0,
            totalScenes: 0,
            aliasesUsed: terms,
            arcIds: [],
            nodeIds: [],
            took_ms: Date.now() - t0,
        };
    }

    // Adaptive rendering so 100% of arcs from start to finish ALWAYS fit without cutting off late chapters
    const renderScenes = (sumLimit) => {
        const lines = [
            `[人物全量时间线: ${q}${terms.length > 1 ? ` (别名:${terms.join('/')})` : ''} | 共 ${totalArcs} 卷 / ${totalScenes} 幕 | 100% 目录覆盖]`,
        ];
        for (const { arc, scenes, arcOnlyCount } of matchedArcs) {
            const ord = Number.isFinite(Number(arc.order)) ? `序${arc.order} ` : '';
            if (!scenes.length) {
                const desc = Number.isFinite(sumLimit)
                    ? String(arc.description || '').replace(/\s+/g, ' ').trim().slice(0, Math.max(40, sumLimit))
                    : String(arc.description || '').replace(/\s+/g, ' ').trim();
                lines.push(`## [${arc.category || arc.series || ''}] ${ord}${arc.title} (arc_id=${arc.arc_id}, 共${arcOnlyCount}幕)${desc ? `：${desc}` : ''}`);
                continue;
            }
            lines.push(`## [${arc.category || arc.series || ''}] ${ord}${arc.title} (arc_id=${arc.arc_id})`);
            for (const sc of scenes) {
                const title = String(sc.title || sc.group_title || '').trim();
                const rawSum = String(sc.summary || '').replace(/\s+/g, ' ').trim();
                const sum = !Number.isFinite(sumLimit) ? rawSum : (sumLimit > 0 ? rawSum.slice(0, sumLimit) : '');
                lines.push(`- [${sc.node_id}] ${title}${sum ? `：${sum}` : ''}`);
            }
        }
        return lines.join('\n');
    };

    const renderArcSummary = () => {
        const lines = [
            `[人物全量时间线(全卷压缩版): ${q}${terms.length > 1 ? ` (别名:${terms.join('/')})` : ''} | 共 ${totalArcs} 卷 / ${totalScenes} 幕 | 100% 篇章覆盖，可对关键卷调用 get_arc_scenes 或 read_scene]`,
        ];
        for (const { arc, scenes, arcOnlyCount } of matchedArcs) {
            const ord = Number.isFinite(Number(arc.order)) ? `序${arc.order} ` : '';
            const sampleNodes = scenes.slice(0, 4).map((s) => `${s.node_id}:${String(s.title || '').slice(0, 18)}`).join(' / ');
            const desc = String(arc.description || '').replace(/\s+/g, ' ').trim().slice(0, 50);
            lines.push(`- [${arc.category || ''}] ${ord}${arc.title} (arc_id=${arc.arc_id}, 命中${scenes.length || arcOnlyCount}幕)${sampleNodes ? ` | ${sampleNodes}` : (desc ? ` | ${desc}` : '')}`);
        }
        return lines.join('\n');
    };

    let text = renderScenes(Number.isFinite(effectiveMaxChars) ? 60 : Infinity);
    if (Number.isFinite(effectiveMaxChars) && text.length > effectiveMaxChars) text = renderScenes(28);
    if (Number.isFinite(effectiveMaxChars) && text.length > effectiveMaxChars) text = renderScenes(0);
    if (Number.isFinite(effectiveMaxChars) && text.length > effectiveMaxChars) text = renderArcSummary();
    if (Number.isFinite(effectiveMaxChars) && text.length > effectiveMaxChars) text = text.slice(0, effectiveMaxChars) + `\n...(共 ${totalArcs} 卷)`;

    return {
        text,
        totalArcs,
        totalScenes,
        aliasesUsed: terms,
        arcIds,
        nodeIds,
        took_ms: Date.now() - t0,
    };
}
