// ---- Directory-level Obi Vector Index (zero-chunking) + CJK BM25 + RRF ----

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
    if (chars.length) parts.push(`人物:${chars.slice(0, 12).join('、')}`);
    const tones = Array.isArray(scene?.tone_tags) && scene.tone_tags.length
        ? scene.tone_tags
        : (Array.isArray(arc?.tone_tags) ? arc.tone_tags : []);
    if (tones.length) parts.push(`基调:${tones.slice(0, 6).join('、')}`);
    const summary = String(scene?.summary || arc?.summary || '').trim();
    if (summary) parts.push(summary);
    return parts.join(' | ').slice(0, 600);
}

export function l2NormalizeVector(vec) {
    if (!Array.isArray(vec) || !vec.length) return null;
    let sumSq = 0;
    const out = new Float32Array(vec.length);
    for (let i = 0; i < vec.length; i++) {
        const v = Number(vec[i]);
        if (!Number.isFinite(v)) return null;
        out[i] = v;
        sumSq += v * v;
    }
    const norm = Math.sqrt(sumSq);
    if (!(norm > 0)) return null;
    for (let i = 0; i < out.length; i++) out[i] /= norm;
    return out;
}

export function quantizeUnitVectorToBase64(unitVec) {
    const u8 = new Uint8Array(unitVec.length);
    for (let i = 0; i < unitVec.length; i++) {
        const q = Math.max(-127, Math.min(127, Math.round(unitVec[i] * 127)));
        u8[i] = q & 0xff;
    }
    const CHUNK = 0x6000;
    const parts = [];
    for (let i = 0; i < u8.length; i += CHUNK) {
        const sub = u8.subarray(i, i + CHUNK);
        let bin = '';
        for (let j = 0; j < sub.length; j++) bin += String.fromCharCode(sub[j]);
        parts.push(btoa(bin));
    }
    return parts.join('');
}

const tocVecDecodeCache = new WeakMap();

export function getDecodedInt8Vector(item) {
    let q8 = tocVecDecodeCache.get(item);
    if (!q8) {
        q8 = decodeBase64ToInt8(item.q8);
        tocVecDecodeCache.set(item, q8);
    }
    return q8;
}

export function decodeBase64ToInt8(b64) {
    const bin = atob(String(b64 || ''));
    const out = new Int8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        const b = bin.charCodeAt(i);
        out[i] = b > 127 ? b - 256 : b;
    }
    return out;
}

export function dotQueryUnitWithInt8(qUnit, q8) {
    const len = Math.min(qUnit.length, q8.length);
    if (!len) return 0;
    let sum = 0;
    for (let i = 0; i < len; i++) {
        sum += qUnit[i] * q8[i];
    }
    return sum / 127;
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

export function scoreVectorCrossFire(probes, qVecs, vecItems, allowedIds, { limit = 80 } = {}) {
    if (!Array.isArray(qVecs) || !qVecs.length || !Array.isArray(vecItems) || !vecItems.length) {
        return { hits: [], confidence: 0, vectorWeight: 0, probeHitCounts: [] };
    }
    const probeCount = Math.min(probes.length, qVecs.length);
    // Score every visible item against each probe
    const perProbeTop = Array.from({ length: probeCount }, () => []);
    const itemScores = new Map(); // node_id -> { best, weightedSum, weightTotal, scores: [] }
    for (const it of vecItems) {
        if (!it?.node_id || !it.q8 || (allowedIds && !allowedIds.has(it.node_id))) continue;
        const q8 = getDecodedInt8Vector(it);
        let best = -Infinity;
        let wSum = 0;
        let wTot = 0;
        const pScores = new Array(probeCount);
        for (let p = 0; p < probeCount; p++) {
            const s = dotQueryUnitWithInt8(qVecs[p], q8);
            pScores[p] = s;
            const w = Number(probes[p]?.weight) || 1;
            if (s > best) best = s;
            wSum += s * w;
            wTot += w;
            perProbeTop[p].push({ node_id: it.node_id, score: s });
        }
        itemScores.set(it.node_id, { best, mean: wTot > 0 ? wSum / wTot : best, pScores });
    }
    if (!itemScores.size) return { hits: [], confidence: 0, vectorWeight: 0, probeHitCounts: [] };

    // Identify Top-40 per probe to measure multi-probe cross-fire consensus
    const topSets = perProbeTop.map((arr) => {
        arr.sort((a, b) => b.score - a.score);
        const set = new Set();
        const cap = Math.min(40, arr.length);
        for (let i = 0; i < cap; i++) set.add(arr[i].node_id);
        return set;
    });

    const combined = [];
    for (const [nid, info] of itemScores.entries()) {
        let hitProbes = 0;
        for (let p = 0; p < probeCount; p++) {
            if (topSets[p].has(nid)) hitProbes += 1;
        }
        // Cross-fire score: emphasize best probe + weighted mean + multi-probe consensus boost
        const crossBonus = probeCount > 1 && hitProbes >= 2 ? 0.06 * (hitProbes - 1) : 0;
        const score = 0.65 * info.best + 0.35 * info.mean + crossBonus;
        combined.push({ node_id: nid, score, hitProbes, rawBest: info.best });
    }
    combined.sort((a, b) => b.score - a.score);

    // Adaptive SNR / margin gate: distinguish sharp semantic focus from flat noisy vector drift
    const topSlice = combined.slice(0, Math.min(5, combined.length));
    const tailStart = Math.min(40, Math.floor(combined.length * 0.2));
    const tailEnd = Math.min(240, combined.length);
    const tailSlice = combined.slice(tailStart, Math.max(tailStart + 1, tailEnd));
    const top5Mean = topSlice.reduce((s, x) => s + x.rawBest, 0) / Math.max(1, topSlice.length);
    const tailMean = tailSlice.reduce((s, x) => s + x.rawBest, 0) / Math.max(1, tailSlice.length);
    const tailVar = tailSlice.reduce((s, x) => s + (x.rawBest - tailMean) ** 2, 0) / Math.max(1, tailSlice.length);
    const tailStd = Math.sqrt(tailVar) + 1e-4;
    const top1 = combined[0]?.rawBest || 0;
    const top10 = combined[Math.min(9, combined.length - 1)]?.rawBest || tailMean;
    const zScore = (top1 - tailMean) / tailStd;
    const margin = top5Mean - tailMean;
    const peakGap = top1 - top10;
    // Confidence in [0, 1]: high when top1 stands out sharply above both top10 and background tail
    const zConf = Math.max(0, Math.min(1, (zScore - 2.2) / 3.2));
    const mConf = Math.max(0, Math.min(1, (margin - 0.04) / 0.12));
    const pConf = Math.max(0, Math.min(1, (peakGap - 0.02) / 0.10));
    const confidence = Number((0.45 * zConf + 0.30 * mConf + 0.25 * pConf).toFixed(3));
    const vectorWeight = Number((0.20 + 1.05 * confidence).toFixed(3));

    return {
        hits: combined.slice(0, limit),
        confidence,
        vectorWeight,
        zScore: Number(zScore.toFixed(2)),
        margin: Number(margin.toFixed(4)),
    };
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

export function resolveEmbedEndpoint(rawBase) {
    const clean = String(rawBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|models)$/i, '')
        .replace(/\/+$/, '');
    if (!clean) return '';
    return /\/embeddings$/i.test(clean) ? clean : `${clean}/embeddings`;
}

export function resolveRerankEndpoint(rawBase) {
    const clean = String(rawBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|embeddings|models)$/i, '')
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

export async function requestSceneRerank(query, documents, rerankCfg = {}, { signal = null, timeoutMs = 30000 } = {}) {
    const q = String(query || '').trim();
    const docs = Array.isArray(documents) ? documents.map((d) => String(d ?? '').trim().slice(0, 2000)) : [];
    if (!q || !docs.length) return [];
    const rawRerankBase = String(rerankCfg.rerankBase || '').trim();
    const rawEmbedBase = String(rerankCfg.embedBase || '').trim();
    const rawChatBase = String(rerankCfg.chatBase || '').trim();
    const fallbackBase = rawEmbedBase || rawChatBase;
    const endpoint = resolveRerankEndpoint(rawRerankBase || fallbackBase);
    const hasExplicitKey = Boolean(String(rerankCfg.rerankKey || '').trim());
    const isSameOrigin = (a, b) => {
        if (!a || !b) return false;
        try { return new URL(resolveRerankEndpoint(a)).origin === new URL(resolveRerankEndpoint(b)).origin; }
        catch (_) { return false; }
    };
    const sameAsEmbed = !rawRerankBase ? Boolean(rawEmbedBase) : isSameOrigin(rawRerankBase, rawEmbedBase);
    const sameAsChat = !rawRerankBase ? (!rawEmbedBase && Boolean(rawChatBase)) : isSameOrigin(rawRerankBase, rawChatBase);
    if (rawRerankBase && !hasExplicitKey && !sameAsEmbed && !sameAsChat) {
        throw new Error('自定义不同域名的 Rerank API Base 时请同时填写对应的 Rerank API Key（防止其他 API Key 发送至第三方地址）');
    }
    const apiKey = String(
        rerankCfg.rerankKey
        || (sameAsEmbed ? rerankCfg.embedKey : '')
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
    const timer = setTimeout(() => controller.abort(), Math.max(5000, Number(timeoutMs) || 30000));
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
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

export async function requestTocEmbeddings(texts, embedCfg = {}, { signal = null } = {}) {
    const list = Array.isArray(texts) ? texts.map((t) => String(t || '').trim()).filter(Boolean) : [];
    if (!list.length) return [];
    const rawEmbedBase = String(embedCfg.embedBase || '').trim();
    const rawChatBase = String(embedCfg.chatBase || '').trim();
    const endpoint = resolveEmbedEndpoint(rawEmbedBase || rawChatBase);
    const hasExplicitEmbedKey = Boolean(String(embedCfg.embedKey || '').trim());
    let sameOriginAsChat = !rawEmbedBase || !rawChatBase;
    if (!sameOriginAsChat) {
        try {
            sameOriginAsChat = new URL(resolveEmbedEndpoint(rawEmbedBase)).origin === new URL(resolveEmbedEndpoint(rawChatBase)).origin;
        } catch (_) {
            sameOriginAsChat = false;
        }
    }
    if (rawEmbedBase && !sameOriginAsChat && !hasExplicitEmbedKey) {
        throw new Error('自定义不同域名的 Embedding API Base 时请同时填写对应的 Embedding API Key（防止 Chat API Key 发送至第三方地址）');
    }
    const apiKey = String(embedCfg.embedKey || (sameOriginAsChat ? embedCfg.chatKey : '') || '').trim();
    const model = String(embedCfg.embedModel || '').trim();
    if (!endpoint || !apiKey || !model) {
        throw new Error('请先配置 Embedding 模型（embedModel）及 API Base / Key');
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(endpoint);
    } catch (_) {
        throw new Error('Embedding API Base URL 格式不合法');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Embedding API Base URL 仅支持 http/https');
    }
    const maxAttempts = 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: safeJsonStringify({ model, input: list }),
            signal: signal || undefined,
        });
        if (!res.ok) {
            const rawErr = await res.text().catch(() => '');
            const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
            if (retryable && attempt + 1 < maxAttempts && !signal?.aborted) {
                const ra = Number(res.headers?.get?.('retry-after'));
                const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(5000, ra * 1000) : 1200;
                await new Promise((resolve, reject) => {
                    if (signal?.aborted) {
                        reject(new Error('Embedding 请求已中止'));
                        return;
                    }
                    const onAbort = () => {
                        clearTimeout(timer);
                        reject(new Error('Embedding 请求已中止'));
                    };
                    const timer = setTimeout(() => {
                        signal?.removeEventListener?.('abort', onAbort);
                        resolve();
                    }, waitMs);
                    signal?.addEventListener?.('abort', onAbort, { once: true });
                });
                continue;
            }
            throw new Error(`Embedding HTTP ${res.status}${rawErr ? ': ' + rawErr.slice(0, 140) : ''}`);
        }
        const j = await res.json();
        const rawArr = Array.isArray(j?.data) ? j.data : Array.isArray(j?.embeddings) ? j.embeddings : [];
        const sorted = rawArr
            .map((it, idx) => ({
                index: Number.isInteger(it?.index) ? it.index : idx,
                vec: l2NormalizeVector(it?.embedding ?? it),
            }))
            .filter((x) => x.vec !== null)
            .sort((a, b) => a.index - b.index);
        if (sorted.length !== list.length) {
            throw new Error(`Embedding 返回条数不匹配（预期 ${list.length}，实际 ${sorted.length}）`);
        }
        return sorted.map((x) => x.vec);
    }
    return [];
}

// ---- Zero-Vector High-Concurrency Engines: Gemini Decisions (3-Pool) & Chunked Rerank ----

const DEFAULT_DECISION_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const DEFAULT_DECISION_MODEL = 'gemini-decision-1';
const DECISION_SCENE_CRITERIA = ['无关', '客串', '相关', '核心'];
const isGf1Category = (cat) => String(cat || '').startsWith('少前1');
const GF2_MAIN_CATS = new Set(['主线', '活动DLC']);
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
        (String(cfg?.rerankBase || '').trim() || String(cfg?.embedBase || '').trim()) &&
        (String(cfg?.rerankKey || '').trim() || String(cfg?.embedKey || '').trim())
    );
    const hasEmbed = Boolean(String(cfg?.embedModel || '').trim());

    if (raw === 'legacy') return 'legacy';
    if (raw === 'decision') return hasDecision ? 'decision' : 'legacy';
    if (raw === 'chunked-rerank') return hasRerank ? 'chunked-rerank' : 'legacy';
    // auto: prefer Gemini Decision if keys are configured; else chunked-rerank when rerankModel is set without embedModel
    if (hasDecision) return 'decision';
    if (hasRerank && !hasEmbed) return 'chunked-rerank';
    return 'legacy';
}

export function partitionArcsIntoPools(visibleArcs = [], maxPools = 3) {
    const list = Array.isArray(visibleArcs) ? visibleArcs : [];
    if (!list.length) return [];
    const cap = Math.max(1, Math.floor(Number(maxPools) || 3));
    const hasGfSplit = list.some((v) => isGf1Category(v?.arc?.category)) && list.some((v) => GF2_MAIN_CATS.has(v?.arc?.category));
    let basePools;
    if (hasGfSplit) {
        const p1 = list.filter((v) => isGf1Category(v?.arc?.category));
        const p2 = list.filter((v) => GF2_MAIN_CATS.has(v?.arc?.category));
        const p3 = list.filter((v) => !isGf1Category(v?.arc?.category) && !GF2_MAIN_CATS.has(v?.arc?.category));
        basePools = [
            { name: 'pool1_gf1', entries: p1 },
            { name: 'pool2_gf2', entries: p2 },
            { name: 'pool3_side', entries: p3 },
        ].filter((p) => p.entries.length > 0);
    } else if (list.length <= 60 || cap <= 1) {
        return [{ name: 'pool1_all', entries: list }];
    } else {
        const poolCount = Math.min(cap, Math.ceil(list.length / 50));
        const buckets = Array.from({ length: poolCount }, (_, i) => ({ name: `pool${i + 1}`, entries: [] }));
        list.forEach((v, i) => buckets[i % poolCount].entries.push(v));
        return buckets.filter((b) => b.entries.length > 0);
    }

    // If caller provides more keys/pools than base semantic pools, split the largest pool (>50 arcs) to balance TPM & latency
    while (basePools.length < cap) {
        let largestIdx = -1;
        let largestLen = 50;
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
    const chars = (Array.isArray(arc?.characters) ? arc.characters : []).slice(0, 6).join('、');
    const desc = String(arc?.description || '').trim().slice(0, 80);
    return `[A${aid}] (${cat}) ${title}${chars ? ` | 人物:${chars}` : ''}${desc ? ` | ${desc}` : ''}`;
}

function applyMaxPerArc(scored, limit, maxPerArc = 2, poolOfArc = null) {
    const primary = [];
    const overflow = [];
    const arcCnt = new Map();
    const poolCnt = new Map();
    // When multiple pools exist, prevent any single pool (e.g. GF1) from monopolizing all slots when other pools have candidates
    const distinctPools = poolOfArc ? new Set(scored.map((x) => poolOfArc.get(String(x.arc_id || ''))).filter(Boolean)).size : 0;
    const maxPerPool = distinctPools >= 3 ? Math.max(2, Math.ceil(limit * 0.4)) : (distinctPools === 2 ? Math.max(3, Math.ceil(limit * 0.55)) : limit);

    for (const item of scored) {
        const aid = String(item.arc_id || '');
        const pid = poolOfArc ? (poolOfArc.get(aid) || '') : '';
        const ac = arcCnt.get(aid) || 0;
        const pc = pid ? (poolCnt.get(pid) || 0) : 0;
        if ((maxPerArc > 0 && aid && ac >= maxPerArc) || (pid && pc >= maxPerPool)) {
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
    { apiKey, fallbackKeys = [], decisionBase = '', decisionModel = '', signal = null } = {}
) {
    const candidateKeys = [apiKey, ...(Array.isArray(fallbackKeys) ? fallbackKeys : [])]
        .map((k) => String(k || '').trim())
        .filter((k, i, arr) => k && arr.indexOf(k) === i);
    if (!candidateKeys.length) throw new Error('Gemini Decisions API key missing');

    const url = String(decisionBase || '').trim() || DEFAULT_DECISION_ENDPOINT;
    const model = String(decisionModel || '').trim() || DEFAULT_DECISION_MODEL;
    const body = safeJsonStringify({ model, input: sharedInput, questions });
    const now = Date.now();

    // Try only keys not currently in 429 cooldown; fail fast so caller can fall back to chunked-rerank immediately
    const readyKeys = candidateKeys.filter((k) => (decisionKeyCooldownUntil.get(k) || 0) <= now);
    if (!readyKeys.length) {
        throw new Error('Gemini Decisions all keys cooling down (429)');
    }

    let lastErr = null;
    for (const key of readyKeys) {
        const headers = { 'Content-Type': 'application/json; charset=utf-8' };
        if (key.startsWith('ya29.')) {
            headers.Authorization = `Bearer ${key}`;
        } else {
            headers['x-goog-api-key'] = key;
        }
        const res = await fetch(url, {
            method: 'POST',
            headers,
            body,
            signal: signal || undefined,
        });
        if (res.status === 429) {
            decisionKeyCooldownUntil.set(key, Date.now() + DECISION_429_COOLDOWN_MS);
            lastErr = new Error('Gemini Decisions rate limited (429)');
            continue; // instant failover to next ready key, zero 15s sleep
        }
        if (!res.ok) {
            const rawErr = await res.text().catch(() => '');
            throw new Error(`Gemini Decisions HTTP ${res.status}${rawErr ? ': ' + rawErr.slice(0, 140) : ''}`);
        }
        return await res.json();
    }
    throw lastErr || new Error('Gemini Decisions all keys rate limited (429)');
}

// ---- BM25-Seeded Personalized PageRank (PPR) Multi-Hop Scene Retrieval ----

export function runBm25SeededPprSearch(
    bm25Hits = [],
    visibleArcs = [],
    {
        aliases = [],
        graphEdges = [],
        seedTopK = 15,
        alpha = 0.25,
        iterations = 15,
        limit = 40,
    } = {}
) {
    if (!Array.isArray(bm25Hits) || !bm25Hits.length || !Array.isArray(visibleArcs) || !visibleArcs.length) {
        return [];
    }

    // 1. Build canonical alias lookup & collect visible scenes (strictly spoiler-gated by visibleArcs)
    const aliasToCanon = new Map();
    const entityMatchers = [];
    const seenTerm = new Set();
    for (const grp of Array.isArray(aliases) ? aliases : []) {
        if (!Array.isArray(grp) || !grp.length) continue;
        const canon = String(grp[0] || '').trim();
        if (!canon) continue;
        for (const raw of grp) {
            const t = String(raw || '').trim();
            if (!t) continue;
            aliasToCanon.set(t.toLowerCase(), canon);
            const tl = t.toLowerCase();
            if (t.length >= 2 && !seenTerm.has(tl)) {
                seenTerm.add(tl);
                entityMatchers.push({ term: tl, canon });
            }
        }
    }
    const toCanon = (raw) => {
        const s = String(raw || '').trim();
        if (!s) return '';
        return aliasToCanon.get(s.toLowerCase()) || s;
    };

    const sceneSet = new Set();
    let maxVisibleOrder = 0;
    const rawSceneEntities = new Map(); // node_id -> Map<canon, weight>
    const arcScenesMap = new Map(); // arc_id -> node_id[]

    const addSceneEnt = (nid, ent, w) => {
        const c = toCanon(ent);
        if (!c || c.length < 2) return;
        let m = rawSceneEntities.get(nid);
        if (!m) {
            m = new Map();
            rawSceneEntities.set(nid, m);
        }
        const prev = m.get(c) || 0;
        if (w > prev) m.set(c, w);
    };

    // Also register arc/scene explicit characters & key_items into matchers for scene text scanning
    for (const v of visibleArcs) {
        const arc = v?.arc || {};
        for (const ent of [...(arc.characters || []), ...(arc.key_items || [])]) {
            const c = toCanon(ent);
            const cl = c.toLowerCase();
            if (c.length >= 2 && !seenTerm.has(cl)) {
                seenTerm.add(cl);
                entityMatchers.push({ term: cl, canon: c });
            }
        }
        for (const sc of v?.scenes || []) {
            for (const ent of [...(sc.characters || []), ...(sc.entities || []), ...(sc.key_items || [])]) {
                const c = toCanon(ent);
                const cl = c.toLowerCase();
                if (c.length >= 2 && !seenTerm.has(cl)) {
                    seenTerm.add(cl);
                    entityMatchers.push({ term: cl, canon: c });
                }
            }
        }
    }

    for (const v of visibleArcs) {
        const arc = v?.arc || {};
        const aid = String(arc.arc_id || '');
        const arcEnts = [...(arc.characters || []), ...(arc.key_items || [])];
        const orderedIds = [];
        for (const sc of v?.scenes || []) {
            const nid = String(sc.node_id || '');
            if (!nid) continue;
            sceneSet.add(nid);
            orderedIds.push(nid);
            const ord = Number(sc.order ?? arc.order ?? 0);
            if (Number.isFinite(ord) && ord > maxVisibleOrder) maxVisibleOrder = ord;

            // Direct scene metadata entities (strongest)
            for (const ent of [...(sc.characters || []), ...(sc.entities || []), ...(sc.key_items || [])]) {
                addSceneEnt(nid, ent, 2.5);
            }
            // Scene title & summary entity matches
            const hay = `${sc.title || ''} ${sc.group_title || ''} ${sc.summary || ''}`.toLowerCase();
            if (hay.trim()) {
                for (const { term, canon } of entityMatchers) {
                    if (hay.includes(term)) addSceneEnt(nid, canon, 2.0);
                }
            }
            // Parent arc contextual entities (weaker tie so intra-arc links don't drown direct mentions)
            for (const ent of arcEnts) {
                addSceneEnt(nid, ent, 0.55);
            }
        }
        if (aid && orderedIds.length > 1) arcScenesMap.set(aid, orderedIds);
    }

    // Filter seeds to visible scenes & build normalized personalization vector
    const validSeeds = bm25Hits
        .filter((h) => h && sceneSet.has(String(h.node_id || '')) && Number(h.score || 0) > 0)
        .slice(0, Math.max(1, seedTopK));
    if (!validSeeds.length) return [];

    // 2. Build weighted undirected adjacency list (hub-dampened by entity document frequency)
    const entDf = new Map();
    for (const m of rawSceneEntities.values()) {
        for (const c of m.keys()) entDf.set(c, (entDf.get(c) || 0) + 1);
    }

    const adj = new Map(); // nodeKey -> Map<neighborKey, weight>
    const addEdge = (u, v, w) => {
        if (!u || !v || u === v || !(w > 0)) return;
        let mu = adj.get(u);
        if (!mu) { mu = new Map(); adj.set(u, mu); }
        mu.set(v, (mu.get(v) || 0) + w);
        let mv = adj.get(v);
        if (!mv) { mv = new Map(); adj.set(v, mv); }
        mv.set(u, (mv.get(u) || 0) + w);
    };

    for (const [nid, entMap] of rawSceneEntities.entries()) {
        const sKey = `s:${nid}`;
        for (const [canon, baseW] of entMap.entries()) {
            const df = entDf.get(canon) || 1;
            const idfDamp = 1 / Math.log2(2 + df);
            addEdge(sKey, `e:${canon}`, baseW * idfDamp);
        }
    }

    // Optional entity-entity triples from graph.json (strictly spoiler-gated by reveal_order)
    for (const edge of Array.isArray(graphEdges) ? graphEdges : []) {
        if (!edge) continue;
        const rev = Number(edge.reveal_order);
        if (Number.isFinite(rev) && rev > 0 && maxVisibleOrder > 0 && rev > maxVisibleOrder) continue;
        const sCanon = toCanon(edge.s);
        const oCanon = toCanon(edge.o);
        if (!sCanon || !oCanon || sCanon === oCanon) continue;
        const w = Math.min(5, Math.max(0.5, Number(edge.w || 1))) * 1.2;
        addEdge(`e:${sCanon}`, `e:${oCanon}`, w);
    }

    // Gentle adjacent-scene narrative continuity edges within the same arc
    for (const ids of arcScenesMap.values()) {
        for (let i = 0; i + 1 < ids.length; i++) {
            addEdge(`s:${ids[i]}`, `s:${ids[i + 1]}`, 0.4);
        }
    }

    // Precompute outgoing weight sums
    const outSum = new Map();
    for (const [u, nbrs] of adj.entries()) {
        let s = 0;
        for (const w of nbrs.values()) s += w;
        if (s > 0) outSum.set(u, s);
    }

    // 3. Initialize personalization vector from BM25 scores (power-scaled to sharpen top anchors)
    const pVec = new Map();
    const seedIdSet = new Set();
    let pSum = 0;
    for (const h of validSeeds) {
        const nid = String(h.node_id);
        seedIdSet.add(nid);
        const k = `s:${nid}`;
        const pw = Math.pow(Number(h.score || 0), 1.2);
        pVec.set(k, (pVec.get(k) || 0) + pw);
        pSum += pw;
    }
    if (!(pSum > 0)) return [];
    for (const [k, v] of pVec.entries()) pVec.set(k, v / pSum);

    // 4. Power iteration: r_{t+1} = alpha * p + (1 - alpha) * P^T r_t
    let rank = new Map(pVec);
    const keep = 1 - alpha;
    const iters = Math.min(Math.max(Math.floor(Number(iterations) || 15), 3), 30);
    for (let it = 0; it < iters; it++) {
        const next = new Map();
        for (const [k, pv] of pVec.entries()) next.set(k, alpha * pv);
        let danglingMass = 0;
        for (const [u, rv] of rank.entries()) {
            if (!(rv > 1e-12)) continue;
            const denom = outSum.get(u);
            if (!denom) {
                danglingMass += rv;
                continue;
            }
            const nbrs = adj.get(u);
            const scale = (keep * rv) / denom;
            for (const [v, w] of nbrs.entries()) {
                next.set(v, (next.get(v) || 0) + scale * w);
            }
        }
        if (danglingMass > 0) {
            for (const [k, pv] of pVec.entries()) {
                next.set(k, (next.get(k) || 0) + keep * danglingMass * pv);
            }
        }
        rank = next;
    }

    // 5. Extract ranked Scene nodes
    const out = [];
    for (const [k, score] of rank.entries()) {
        if (!k.startsWith('s:') || !(score > 0)) continue;
        const nid = k.slice(2);
        if (!sceneSet.has(nid)) continue;
        out.push({
            node_id: nid,
            score,
            isMultiHop: !seedIdSet.has(nid),
        });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, Math.max(1, limit));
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
        graphEdges = [],
        usePprFastPath = true,
        limit = 10,
        maxPerArc = 2,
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

    const aliasGroups = buildAliasHint(q, aliases);
    const aliasHint = aliasGroups.length ? '别名对照：' + aliasGroups.map((g) => g.join('=')).join('；') : '';
    const pools = partitionArcsIntoPools(visibleArcs, Math.max(3, keys.length));
    const rot = decisionKeyRot++;
    const keyToks = new Array(keys.length).fill(0);
    let totalTokens = 0;

    const poolOfArc = new Map();
    for (const p of pools) {
        for (const v of p.entries) poolOfArc.set(String(v.arc.arc_id), p.name);
    }
    const sceneLookup = new Map();
    for (const v of visibleArcs) {
        for (const sc of v.scenes || []) sceneLookup.set(String(sc.node_id), { arc: v.arc, sc });
    }

    // Fast 1-Shot Path: BM25 + BM25-seeded PPR parallel union (NO RRF) -> direct Decision score
    const validBm25 = Array.isArray(bm25Hits)
        ? bm25Hits.filter((h) => h && sceneLookup.has(String(h.node_id || '')) && Number(h.score || 0) > 0)
        : [];
    if (usePprFastPath && validBm25.length > 0) {
        const [bm25Branch, pprBranch] = await Promise.all([
            Promise.resolve(validBm25.slice(0, 30)),
            Promise.resolve(runBm25SeededPprSearch(validBm25, visibleArcs, {
                aliases,
                graphEdges,
                seedTopK: 15,
                alpha: 0.25,
                iterations: 15,
                limit: 48,
            })),
        ]);

        const fastCandMap = new Map();
        const addFastCand = (nid, source, grepMeta = null) => {
            const found = sceneLookup.get(nid);
            if (!found) return false;
            const existing = fastCandMap.get(nid);
            if (existing) {
                if (!existing.sources.includes(source)) existing.sources.push(source);
                if (grepMeta && !existing.grepMeta) {
                    const snippet = String(grepMeta.snippet || '').slice(0, 120);
                    existing.grepMeta = grepMeta;
                    existing.grepNote = snippet ? `[正文命中:${snippet.slice(0, 48)}]` : '[正文命中]';
                }
                return false;
            }
            const snippet = grepMeta ? String(grepMeta.snippet || '').slice(0, 120) : '';
            fastCandMap.set(nid, {
                node_id: nid,
                arc: found.arc,
                sc: found.sc,
                text: buildSceneObiText(found.arc, found.sc),
                grepNote: grepMeta ? (snippet ? `[正文命中:${snippet.slice(0, 48)}]` : '[正文命中]') : '',
                grepMeta,
                sources: [source],
            });
            return true;
        };

        // Direct union deduplication without RRF: Grep anchors + BM25 direct + PPR multi-hop
        for (const gh of (Array.isArray(grepHits) ? grepHits : []).slice(0, 16)) {
            addFastCand(String(gh?.node_id || ''), 'grep', gh);
        }
        for (const bh of bm25Branch.slice(0, 28)) {
            addFastCand(String(bh.node_id), 'bm25');
        }
        // Prioritize novel multi-hop PPR discoveries first, then top overall PPR nodes
        const pprNovel = pprBranch.filter((x) => x.isMultiHop);
        const pprRest = pprBranch.filter((x) => !x.isMultiHop);
        let pprAdded = 0;
        for (const ph of [...pprNovel, ...pprRest]) {
            if (fastCandMap.size >= 72 || pprAdded >= 28) break;
            if (addFastCand(String(ph.node_id), 'ppr')) pprAdded += 1;
        }

        if (fastCandMap.size >= 3) {
            // Order candidates chronologically so Decision sees coherent narrative context
            const fastCandidates = [...fastCandMap.values()]
                .slice(0, 72)
                .sort((a, b) => Number(a.sc.order ?? a.arc.order ?? 0) - Number(b.sc.order ?? b.arc.order ?? 0));

            const kIdx = rot % keys.length;
            const scLines = [
                `用户查询：${q}`,
                aliasHint,
                '规则：逐一评估各候选幕是否直接包含回答用户问题所需的具体剧情与人物刻画。',
                '',
            ];
            const scQs = {};
            fastCandidates.forEach((c, i) => {
                scLines.push(`[S${i}] ${c.text.slice(0, 360)}${c.grepNote ? ' | ' + c.grepNote : ''}`);
                scQs[`s_${i}`] = { type: 'score', instructions: `[S${i}]相关度`, criteria: DECISION_SCENE_CRITERIA };
            });
            const rDirect = await requestGeminiDecisions(scLines.filter(Boolean).join('\n'), scQs, {
                apiKey: keys[kIdx],
                fallbackKeys: keys.filter((_, i) => i !== kIdx),
                decisionBase,
                decisionModel,
                signal,
            });
            totalTokens += Number(rDirect?.usage?.total_input_tokens || 0);
            const ansDirect = rDirect?.answers || {};

            const scoredFast = fastCandidates
                .map((c, i) => {
                    const sc = Number(ansDirect[`s_${i}`]?.score || 0);
                    return {
                        node_id: c.node_id,
                        arc_id: c.arc.arc_id,
                        order: c.sc.order ?? c.arc.order ?? null,
                        text: c.text,
                        _rrf: { sources: [...new Set([...c.sources, 'decision'])], rerankScore: sc, score: sc },
                        _grep: c.grepMeta || null,
                        _score: sc,
                    };
                })
                .sort((a, b) => b._score - a._score);

            const finalFast = applyMaxPerArc(scoredFast, cap, maxPerArc, poolOfArc);
            return {
                took_ms: Date.now() - t0,
                candidates: finalFast,
                vectorStatus: decisionModel || DEFAULT_DECISION_MODEL,
                rerankStatus: 'decision-ppr-score',
                bm25Hits: validBm25.length,
                pprHits: pprBranch.length,
                grepHits: Array.isArray(grepHits) ? grepHits.length : 0,
                inputTokens: totalTokens,
            };
        }
    }

    // Fallback Shot 1: parallel noul across pools (when BM25 has no lexical seeds)
    const poolResults = await Promise.all(
        pools.map(async (pool, idx) => {
            const kIdx = (idx + rot) % keys.length;
            const lines = [
                `用户查询：${q}`,
                aliasHint,
                '规则：以查询中的核心人物、专有名词、事件为首要锚点，判断各篇章是否包含答案。勿因泛化标题误判。',
                '',
            ];
            const qs = {};
            for (const { arc } of pool.entries) {
                const aid = String(arc.arc_id);
                lines.push(buildArcCatalogLine(arc));
                qs[`a_${aid}`] = { type: 'noul', instructions: `[A${aid}]含答案？` };
            }
            const data = await requestGeminiDecisions(lines.filter(Boolean).join('\n'), qs, {
                apiKey: keys[kIdx],
                fallbackKeys: keys.filter((_, i) => i !== kIdx),
                decisionBase,
                decisionModel,
                signal,
            });
            const tok = Number(data?.usage?.total_input_tokens || 0);
            keyToks[kIdx] += tok;
            totalTokens += tok;
            return { pool, data };
        })
    );

    const arcEntryMap = new Map(visibleArcs.map((v) => [String(v.arc.arc_id), v]));

    const candMap = new Map();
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

    // 2. Collect ALL scenes from winning arcs (no blind sequential slicing!) and batch Shot 2 if > 72
    const maxShot2Total = 216;
    const shot2BatchSize = 72;
    const perPoolBudget = Math.max(24, Math.floor((maxShot2Total - candMap.size) / Math.max(1, poolResults.length)));

    for (const { data } of poolResults) {
        const ans = data?.answers || {};
        const scored = Object.entries(ans)
            .map(([k, v]) => [Number(v?.noul || 0), k.slice(2)])
            .sort((a, b) => b[0] - a[0]);
        const picks = scored.filter(([p]) => p >= 0.35).slice(0, 3);
        if (!picks.length && scored.length) picks.push(scored[0]);
        let addedForPool = 0;
        for (const [p, aid] of picks) {
            if (addedForPool >= perPoolBudget) break;
            const entry = arcEntryMap.get(aid);
            if (!entry) continue;
            for (const sc of entry.scenes || []) {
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

    const candidates = [...candMap.values()].slice(0, maxShot2Total);
    if (!candidates.length) {
        return { took_ms: Date.now() - t0, candidates: [], vectorStatus: 'gemini-decision-1', rerankStatus: 'off', bm25Hits: 0, grepHits: grepHits.length, inputTokens: totalTokens };
    }

    // Shot 2: score ALL merged candidates in parallel batches (single batch when <= 72)
    const shot2Batches = [];
    for (let i = 0; i < candidates.length; i += shot2BatchSize) {
        shot2Batches.push(candidates.slice(i, i + shot2BatchSize));
    }
    const keyOrder = keyToks
        .map((tok, idx) => ({ tok, idx }))
        .sort((a, b) => a.tok - b.tok)
        .map((x) => x.idx);
    const batchAnswers = await Promise.all(
        shot2Batches.map(async (batch, bIdx) => {
            const kIdx = keyOrder[bIdx % keyOrder.length];
            const scLines = [
                `用户查询：${q}`,
                aliasHint,
                '规则：逐一评估各候选幕是否直接包含回答用户问题所需的具体剧情与人物刻画。',
                '',
            ];
            const scQs = {};
            batch.forEach((c, i) => {
                scLines.push(`[S${i}] ${c.text.slice(0, 360)}${c.grepNote ? ' | ' + c.grepNote : ''}`);
                scQs[`s_${i}`] = { type: 'score', instructions: `[S${i}]相关度`, criteria: DECISION_SCENE_CRITERIA };
            });
            const r2 = await requestGeminiDecisions(scLines.filter(Boolean).join('\n'), scQs, {
                apiKey: keys[kIdx],
                fallbackKeys: keys.filter((_, i) => i !== kIdx),
                decisionBase,
                decisionModel,
                signal,
            });
            totalTokens += Number(r2?.usage?.total_input_tokens || 0);
            return r2?.answers || {};
        })
    );

    const scoredScenes = candidates
        .map((c, globalIdx) => {
            const bIdx = Math.floor(globalIdx / shot2BatchSize);
            const localIdx = globalIdx % shot2BatchSize;
            const sc = Number(batchAnswers[bIdx]?.[`s_${localIdx}`]?.score || 0);
            return {
                node_id: c.node_id,
                arc_id: c.arc.arc_id,
                order: c.sc.order ?? c.arc.order ?? null,
                text: c.text,
                _rrf: { sources: [...new Set([...c.sources, 'rerank'])], rerankScore: sc, score: sc },
                _grep: c.grepMeta || null,
                _score: sc,
            };
        })
        .sort((a, b) => b._score - a._score);

    const finalScenes = applyMaxPerArc(scoredScenes, cap, maxPerArc, poolOfArc);
    return {
        took_ms: Date.now() - t0,
        candidates: finalScenes,
        vectorStatus: decisionModel || DEFAULT_DECISION_MODEL,
        rerankStatus: 'decision-score',
        bm25Hits: 0,
        grepHits: Array.isArray(grepHits) ? grepHits.length : 0,
        inputTokens: totalTokens,
    };
}

export async function runChunkedRerankSearch(
    rawQuery,
    visibleArcs,
    {
        rerankBase = '',
        rerankKey = '',
        rerankModel = '',
        embedBase = '',
        embedKey = '',
        aliases = [],
        grepHits = [],
        chunkSize = 30,
        limit = 10,
        maxPerArc = 2,
        signal = null,
    } = {}
) {
    const t0 = Date.now();
    const q = String(rawQuery || '').trim();
    const cap = Math.min(Math.max(Math.floor(Number(limit) || 10), 3), 24);
    const step = Math.min(Math.max(Math.floor(Number(chunkSize) || 30), 10), 200);
    if (!q || !rerankModel || !Array.isArray(visibleArcs) || !visibleArcs.length) {
        return { took_ms: 0, candidates: [], vectorStatus: 'skipped', rerankStatus: 'off', bm25Hits: 0, grepHits: 0 };
    }

    const aliasGroups = buildAliasHint(q, aliases);
    const enrichedQuery = aliasGroups.length
        ? `${q} (${aliasGroups.map((g) => g.join('/')).join(', ')})`
        : q;

    const rrOpts = { rerankBase, rerankKey, rerankModel, embedBase, embedKey };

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

    // Fair per-pool scene budget so pool1_gf1 never truncates pool2_gf2 / pool3_side (no blind 12-scene arc truncation)
    const totalBudget = 240;
    const perPoolBudget = Math.max(40, Math.floor((totalBudget - candMap.size) / Math.max(1, pools.length)));
    for (const p of pools) {
        let addedForPool = 0;
        const poolArcs = arcHits.filter((x) => poolOfArc.get(String(x.item.arc.arc_id)) === p.name).slice(0, 4);
        for (const h of poolArcs) {
            if (addedForPool >= perPoolBudget) break;
            for (const sc of h.item.scenes || []) {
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

    const candidates = [...candMap.values()].slice(0, totalBudget);
    if (!candidates.length) {
        return { took_ms: Date.now() - t0, candidates: [], vectorStatus: 'chunked-rerank', rerankStatus: rerankModel, bm25Hits: 0, grepHits: grepHits.length };
    }

    // Shot 2: small-chunk high-concurrency Scene rerank
    const scHits = await rerankInChunks(candidates, (c) => c.text.slice(0, 320), 8);
    const scoredScenes = scHits.map(({ item: c, score }) => ({
        node_id: c.node_id,
        arc_id: c.arc.arc_id,
        order: c.sc.order ?? c.arc.order ?? null,
        text: c.text,
        _rrf: { sources: [...new Set(c.sources)], rerankScore: score, score },
        _grep: c.grepMeta || null,
        _score: score,
    }));

    const finalScenes = applyMaxPerArc(scoredScenes, cap, maxPerArc, poolOfArc);
    return {
        took_ms: Date.now() - t0,
        candidates: finalScenes,
        vectorStatus: 'chunked-rerank',
        rerankStatus: rerankModel,
        bm25Hits: 0,
        grepHits: Array.isArray(grepHits) ? grepHits.length : 0,
    };
}

// ---- 100%-Coverage Character Timeline (Entity Chronology, zero slicing) ----

export function buildCharacterTimeline(
    rawCharacter,
    visibleArcs = [],
    { aliases = [], category = '', maxChars = 12000 } = {}
) {
    const t0 = Date.now();
    const q = String(rawCharacter || '').trim();
    if (!q || !Array.isArray(visibleArcs) || !visibleArcs.length) {
        return { text: '未指定角色或书库为空。', totalArcs: 0, totalScenes: 0, aliasesUsed: [], arcIds: [], nodeIds: [], took_ms: 0 };
    }

    // Expand character name via corpus alias table
    const ql = q.toLowerCase();
    const termSet = new Set([q]);
    for (const g of Array.isArray(aliases) ? aliases : []) {
        if (Array.isArray(g) && g.some((a) => String(a || '').toLowerCase() === ql || ql.includes(String(a || '').toLowerCase()))) {
            for (const a of g) {
                const s = String(a || '').trim();
                if (s) termSet.add(s);
            }
        }
    }
    const terms = [...termSet];
    const termRegexes = terms.map((t) => {
        const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return /^[A-Za-z0-9_-]+$/.test(t)
            ? new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, 'i')
            : new RegExp(esc, 'i');
    });
    const catFilter = String(category || '').trim();

    const matchesStr = (s) => {
        if (!s) return false;
        const str = String(s);
        return termRegexes.some((re) => re.test(str));
    };
    const matchesArr = (arr) => Array.isArray(arr) && arr.some((x) => matchesStr(x));

    // Era rank for natural chronological ordering: GF1 (0) -> GF2 Main/DLC (1) -> GF2 Side/Personal/Archive (2)
    const eraRank = (arc) => {
        const cat = String(arc?.category || '');
        if (isGf1Category(cat)) return 0;
        if (GF2_MAIN_CATS.has(cat)) return 1;
        return 2;
    };

    const matchedArcs = [];
    for (const { arc, scenes } of visibleArcs) {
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
        if (directScenes.length) {
            matchedArcs.push({
                arc,
                scenes: directScenes,
                era: eraRank(arc),
                order: Number.isFinite(Number(arc?.order)) ? Number(arc.order) : 999999,
            });
        } else if (arcTitleHit || arcCharHit) {
            // Arc mentions the character at arc level only: include scenes if small arc, else arc-level marker
            matchedArcs.push({
                arc,
                scenes: (scenes || []).length <= 4 ? (scenes || []) : [],
                arcOnlyCount: (scenes || []).length,
                era: eraRank(arc),
                order: Number.isFinite(Number(arc?.order)) ? Number(arc.order) : 999999,
            });
        }
    }

    matchedArcs.sort((a, b) => (a.era !== b.era ? a.era - b.era : a.order - b.order));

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
                const desc = String(arc.description || '').replace(/\s+/g, ' ').trim().slice(0, Math.max(40, sumLimit));
                lines.push(`## [${arc.category || arc.series || ''}] ${ord}${arc.title} (arc_id=${arc.arc_id}, 共${arcOnlyCount}幕)${desc ? `：${desc}` : ''}`);
                continue;
            }
            lines.push(`## [${arc.category || arc.series || ''}] ${ord}${arc.title} (arc_id=${arc.arc_id})`);
            for (const sc of scenes) {
                const title = String(sc.title || sc.group_title || '').trim();
                const sum = sumLimit > 0 ? String(sc.summary || '').replace(/\s+/g, ' ').trim().slice(0, sumLimit) : '';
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

    let text = renderScenes(60);
    if (text.length > maxChars) text = renderScenes(28);
    if (text.length > maxChars) text = renderScenes(0);
    if (text.length > maxChars) text = renderArcSummary();
    if (text.length > maxChars) text = text.slice(0, maxChars) + `\n...(共 ${totalArcs} 卷)`;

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
