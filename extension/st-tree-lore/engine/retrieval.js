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
            body: JSON.stringify({ model, query: q, documents: docs, return_documents: false }),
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
            body: JSON.stringify({ model, input: list }),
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
