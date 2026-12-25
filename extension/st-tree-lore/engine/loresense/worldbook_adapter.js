/**
 * LoreSense - Worldbook Adapter & Lexical/Graph Engine
 * Zero-dependency ES Module compatible with Browsers and Node.js ESM.
 */

export const SELECTIVE_LOGIC = Object.freeze({
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
});

const SELECTIVE_LOGIC_MAP = Object.freeze({
    0: 0,
    1: 1,
    2: 2,
    3: 3,
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
});

const MAX_REGEX_LENGTH = 512;

export function normalizeSelectiveLogic(value) {
    if (typeof value === 'number' && value >= 0 && value <= 3) {
        return Math.trunc(value);
    }
    if (typeof value === 'string') {
        const trimmed = value.trim().toUpperCase();
        if (trimmed in SELECTIVE_LOGIC_MAP) return SELECTIVE_LOGIC_MAP[trimmed];
        const asNum = Number(trimmed);
        if (Number.isInteger(asNum) && asNum >= 0 && asNum <= 3) return asNum;
    }
    return 0;
}

function deepCloneJson(value) {
    if (value === null || typeof value !== 'object') return value;
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall back to JSON
        }
    }
    return JSON.parse(JSON.stringify(value));
}

function normalizeKeyList(raw) {
    if (Array.isArray(raw)) {
        return raw.map((x) => (x == null ? '' : String(x).trim())).filter(Boolean);
    }
    if (typeof raw === 'string') {
        return raw.split(',').map((x) => x.trim()).filter(Boolean);
    }
    return [];
}

function toNumber(value, fallback) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
}

function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Linear O(n) ReDoS heuristic detector:
 * rejects patterns > 512 chars, nested quantifiers ((a+)+, (a*)*, ([a-z]+)*),
 * adjacent quantifiers, or quantified backreferences.
 */
function isUnsafeRegexPattern(source) {
    if (source.length > MAX_REGEX_LENGTH) return true;
    const groupStack = [];
    let inCharClass = false;
    let escaped = false;
    let lastWasQuantifier = false;
    const isQuant = (ch) => ch === '+' || ch === '*' || ch === '{';

    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (escaped) {
            if (!inCharClass && ch >= '1' && ch <= '9') {
                const next = source[i + 1];
                if (next && isQuant(next)) return true;
            }
            escaped = false;
            lastWasQuantifier = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (inCharClass) {
            if (ch === ']') inCharClass = false;
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            lastWasQuantifier = false;
            continue;
        }
        if (ch === '(') {
            groupStack.push({ hasQuantifier: false, hasAlternation: false });
            lastWasQuantifier = false;
            continue;
        }
        if (ch === ')') {
            const frame = groupStack.pop();
            const next = source[i + 1];
            const groupQuantified = Boolean(next && isQuant(next));
            if (frame) {
                if (groupQuantified && frame.hasQuantifier) return true;
                if (groupQuantified && frame.hasAlternation && source.length > 32) return true;
                if (groupStack.length > 0) {
                    const parent = groupStack[groupStack.length - 1];
                    if (frame.hasQuantifier || groupQuantified) parent.hasQuantifier = true;
                    if (frame.hasAlternation) parent.hasAlternation = true;
                }
            }
            lastWasQuantifier = false;
            continue;
        }
        if (ch === '|') {
            if (groupStack.length > 0) groupStack[groupStack.length - 1].hasAlternation = true;
            lastWasQuantifier = false;
            continue;
        }
        if (ch === '+' || ch === '*') {
            if (lastWasQuantifier) return true;
            if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuantifier = true;
            lastWasQuantifier = true;
            continue;
        }
        if (ch === '{') {
            const closeIdx = source.indexOf('}', i + 1);
            if (closeIdx !== -1) {
                const body = source.slice(i + 1, closeIdx);
                if (/^\d+(?:,\d*)?$/.test(body)) {
                    if (lastWasQuantifier) return true;
                    if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuantifier = true;
                    lastWasQuantifier = true;
                    i = closeIdx;
                    continue;
                }
            }
            lastWasQuantifier = false;
            continue;
        }
        if (ch === '?') {
            if (!lastWasQuantifier) lastWasQuantifier = true;
            continue;
        }
        lastWasQuantifier = false;
    }
    return false;
}

function parseRegexLiteral(raw) {
    if (raw.length >= 2 && raw.startsWith('/')) {
        for (let i = raw.length - 1; i > 0; i--) {
            if (raw[i] === '/') {
                let backslashes = 0;
                for (let j = i - 1; j >= 0 && raw[j] === '\\'; j--) backslashes++;
                if (backslashes % 2 === 0) {
                    const flags = raw.slice(i + 1);
                    if (/^[dgimsuvy]*$/.test(flags)) {
                        return { isLiteral: true, source: raw.slice(1, i), flags };
                    }
                }
                break;
            }
        }
    }
    return { isLiteral: false, source: raw, flags: '' };
}

/**
 * Read-only macro replacement strictly for scanning/scoring.
 * Replaces ONLY {{char}} and {{user}} (case-insensitive).
 * Never evaluates {{getvar}}, {{setvar}}, {{random}}, etc.
 */
export function resolveReadOnlyMacros(text, options = {}) {
    if (typeof text !== 'string' || text.length === 0) return '';
    const charVal = options.charName ?? options.char ?? '';
    const userVal = options.userName ?? options.user ?? '';
    return text.replace(/\{\{(char|user)\}\}/gi, (match, token) => {
        const lower = token.toLowerCase();
        if (lower === 'char') return charVal ? String(charVal) : match;
        if (lower === 'user') return userVal ? String(userVal) : match;
        return match;
    });
}

/**
 * Safely compile a regex from `/pattern/flags` or plain pattern with ReDoS protection.
 * Returns null if the pattern is invalid or poses a ReDoS risk (callers fall back to literal match).
 */
export function safeCompileRegex(pattern, { caseSensitive = false } = {}) {
    if (typeof pattern !== 'string') return null;
    const trimmed = pattern.trim();
    if (!trimmed) return null;

    const parsed = parseRegexLiteral(trimmed);
    const source = parsed.source;
    let flags = parsed.flags.replace(/[gy]/g, '');

    if (!parsed.isLiteral) {
        flags = caseSensitive ? '' : 'i';
    } else if (!caseSensitive && !flags.includes('i')) {
        flags += 'i';
    }
    flags = Array.from(new Set(flags.split(''))).join('');

    if (isUnsafeRegexPattern(source)) {
        return null;
    }

    try {
        return new RegExp(source, flags);
    } catch {
        return null;
    }
}

const MACHINE_INDEX_KEY_RE = /^[A-Za-z]{1,6}[-_]?\d{2,}$/;
const EXTERNAL_MANAGED_COMMENT_RE = /^(?:TavernDB-|ACU-CustomExport)/i;

/**
 * Detect entries managed by external database/memory plugins (e.g. pure machine-ID
 * lookup keys like `AM0001` or `TavernDB-*` auto-exported summaries) that should not
 * be semantically scanned or skill-indexed by LoreSense.
 */
export function isExternalIndexedEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    // Entries LoreCodex mirrored into a native lorebook are triggered by SillyTavern; never feed them back to retrieval.
    if (entry.extensions?.lorecodex || entry.stPassthrough?.extensions?.lorecodex) return true;
    const rawTitle = String(entry.title || entry.comment || '').trim();
    if (rawTitle && EXTERNAL_MANAGED_COMMENT_RE.test(rawTitle)) return true;
    const keys = normalizeKeyList(entry.keys ?? entry.key);
    if (keys.length > 0 && keys.every((k) => MACHINE_INDEX_KEY_RE.test(k))) {
        return true;
    }
    return false;
}

const ACU_SKILL_META_RE = /<!--\s*ACU_SKILL_META_START\s*([\s\S]*?)\s*ACU_SKILL_META_END\s*-->/i;
const ACU_COMMENT_BLOCKS_RE = /<!--\s*ACU_(?:SKILL|AGENT_WORLDBOOK_TAKEOVER)_META_START[\s\S]*?ACU_(?:SKILL|AGENT_WORLDBOOK_TAKEOVER)_META_END\s*-->/gi;

export function extractAcuSkillMeta(rawComment) {
    if (typeof rawComment !== 'string' || !rawComment) {
        return { cleanComment: '', skillMeta: null };
    }
    let skillMeta = null;
    const match = rawComment.match(ACU_SKILL_META_RE);
    if (match && match[1]) {
        try {
            const parsed = JSON.parse(match[1].trim());
            const description = typeof parsed?.description === 'string' ? parsed.description.trim() : '';
            const triggerWhen = typeof parsed?.triggerWhen === 'string' ? parsed.triggerWhen.trim() : '';
            if (description || triggerWhen) {
                skillMeta = { description, triggerWhen };
            }
        } catch {
            // Ignore malformed skill meta comment
        }
    }
    const cleanComment = rawComment
        .replace(ACU_COMMENT_BLOCKS_RE, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return { cleanComment, skillMeta };
}

function normalizeRawEntry(raw, index, bookId, bookName) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const ext = source.extensions && typeof source.extensions === 'object' ? source.extensions : {};

    const rawUid = source.uid ?? source.id ?? index;
    const uid = String(rawUid);
    const content = typeof source.content === 'string'
        ? source.content
        : typeof source.text === 'string'
            ? source.text
            : '';

    const keys = normalizeKeyList(source.key !== undefined ? source.key : source.keys);
    const secondaryKeys = normalizeKeyList(
        source.keysecondary !== undefined
            ? source.keysecondary
            : source.secondary_keys !== undefined
                ? source.secondary_keys
                : source.secondaryKeys
    );

    const { cleanComment, skillMeta } = extractAcuSkillMeta(typeof source.comment === 'string' ? source.comment : '');
    const title =
        cleanComment ||
        (typeof source.title === 'string' && source.title.trim()) ||
        (typeof source.name === 'string' && source.name.trim()) ||
        keys[0] ||
        `条目 #${uid}`;

    const disabled =
        typeof source.disable === 'boolean'
            ? source.disable
            : typeof source.disabled === 'boolean'
                ? source.disabled
                : typeof source.enabled === 'boolean'
                    ? !source.enabled
                    : false;

    const constant = Boolean(source.constant || ext.constant);
    const selective =
        typeof source.selective === 'boolean'
            ? source.selective
            : secondaryKeys.length > 0;

    const selectiveLogic = normalizeSelectiveLogic(
        source.selectiveLogic ?? ext.selectiveLogic ?? source.selective_logic
    );

    const useRegex = Boolean(source.useRegex ?? source.use_regex ?? ext.use_regex);
    const caseSensitive = Boolean(source.caseSensitive ?? source.case_sensitive ?? ext.case_sensitive);
    const matchWholeWords = Boolean(source.matchWholeWords ?? source.match_whole_words ?? ext.match_whole_words);

    const order = toNumber(source.order ?? source.insertion_order ?? source.priority, 100);
    const position = toNumber(source.position ?? ext.position, 4);
    const depth = toNumber(source.depth ?? ext.depth, 3);
    const probability = toNumber(source.probability ?? ext.probability, 100);
    const group = String(source.group ?? ext.group ?? '').trim();
    const groupWeight = toNumber(source.groupWeight ?? source.group_weight ?? ext.group_weight, 100);
    const groupOverride = Boolean(source.groupOverride ?? source.group_override ?? ext.group_override);
    const sticky = toNumber(source.sticky ?? ext.sticky, 0);
    const cooldown = toNumber(source.cooldown ?? ext.cooldown, 0);
    const delay = toNumber(source.delay ?? ext.delay, 0);
    const excludeRecursion = Boolean(source.excludeRecursion ?? source.exclude_recursion ?? ext.exclude_recursion);
    const preventRecursion = Boolean(source.preventRecursion ?? source.prevent_recursion ?? ext.prevent_recursion);

    const passthrough = deepCloneJson(source);
    delete passthrough.content;

    return {
        id: `${bookId}:${uid}`,
        bookId,
        bookName,
        uid,
        title,
        content,
        keys,
        secondaryKeys,
        constant,
        disabled,
        selective,
        selectiveLogic,
        useRegex,
        caseSensitive,
        matchWholeWords,
        order,
        position,
        depth,
        probability,
        group,
        groupWeight,
        groupOverride,
        sticky,
        cooldown,
        delay,
        excludeRecursion,
        preventRecursion,
        skillMeta,
        chars: content.length,
        stPassthrough: passthrough,
    };
}

/**
 * Parse ST native worldbook.json, Character Card V2, or plain entry array.
 */
export function parseWorldbookJson(rawJson, { bookId, bookName, name } = {}) {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;

    let rawEntriesList = [];
    let inferredName = '';

    if (Array.isArray(parsed)) {
        rawEntriesList = parsed;
    } else if (parsed && typeof parsed === 'object') {
        if (parsed.data?.character_book?.entries) {
            const cb = parsed.data.character_book;
            inferredName = cb.name || parsed.data.name || parsed.name || '';
            rawEntriesList = Array.isArray(cb.entries) ? cb.entries : Object.values(cb.entries);
        } else if (parsed.character_book?.entries) {
            const cb = parsed.character_book;
            inferredName = cb.name || parsed.name || '';
            rawEntriesList = Array.isArray(cb.entries) ? cb.entries : Object.values(cb.entries);
        } else if (parsed.entries !== undefined) {
            inferredName = parsed.name || '';
            rawEntriesList = Array.isArray(parsed.entries)
                ? parsed.entries
                : parsed.entries && typeof parsed.entries === 'object'
                    ? Object.values(parsed.entries)
                    : [];
        } else {
            throw new Error('不支持的世界书 JSON 格式：未找到 entries 或 character_book 字段');
        }
    } else {
        throw new Error('无效的世界书输入：需要 JSON 字符串、对象或数组');
    }

    const resolvedBookName = String(bookName || name || inferredName || '未命名世界书').trim();
    const resolvedBookId =
        String(bookId || '').trim() ||
        resolvedBookName
            .toLowerCase()
            .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')
            .replace(/^_+|_+$/g, '') ||
        'default_book';

    const entries = rawEntriesList.map((raw, idx) =>
        normalizeRawEntry(raw, idx, resolvedBookId, resolvedBookName)
    );

    let constantCount = 0;
    let activeCount = 0;
    let disabledCount = 0;
    let totalChars = 0;

    for (const entry of entries) {
        totalChars += entry.chars;
        if (entry.disabled) {
            disabledCount++;
        } else {
            activeCount++;
            if (entry.constant) constantCount++;
        }
    }

    return {
        bookId: resolvedBookId,
        bookName: resolvedBookName,
        entries,
        stats: {
            total: entries.length,
            constant: constantCount,
            active: activeCount,
            disabled: disabledCount,
            totalChars,
        },
    };
}

/**
 * Losslessly export a LoreSense book back to ST native `worldbook.json` format,
 * using each entry's `stPassthrough` as base so unknown ST fields/extensions stay intact.
 */
export function exportWorldbookJson(book) {
    const entries = Array.isArray(book) ? book : Array.isArray(book?.entries) ? book.entries : [];
    const outEntries = {};

    entries.forEach((entry, idx) => {
        const base = entry?.stPassthrough && typeof entry.stPassthrough === 'object'
            ? deepCloneJson(entry.stPassthrough)
            : {};

        const rawUid = entry.uid !== undefined && entry.uid !== null ? entry.uid : idx;
        const numericUid = Number(rawUid);
        const uid = Number.isInteger(numericUid) && String(numericUid) === String(rawUid)
            ? numericUid
            : rawUid;

        const rawBaseComment = typeof base.comment === 'string' ? base.comment : '';
        const preservedComment =
            rawBaseComment && ACU_COMMENT_BLOCKS_RE.test(rawBaseComment) && extractAcuSkillMeta(rawBaseComment).cleanComment === (entry.title ?? '')
                ? rawBaseComment
                : (entry.title ?? base.comment ?? '');
        ACU_COMMENT_BLOCKS_RE.lastIndex = 0;

        const merged = {
            ...base,
            uid,
            key: Array.isArray(entry.keys) ? [...entry.keys] : [],
            keysecondary: Array.isArray(entry.secondaryKeys) ? [...entry.secondaryKeys] : [],
            comment: preservedComment,
            content: entry.content ?? '',
            constant: Boolean(entry.constant),
            selective: Boolean(entry.selective),
            selectiveLogic: normalizeSelectiveLogic(entry.selectiveLogic),
            order: toNumber(entry.order, 100),
            position: entry.position !== undefined ? entry.position : (base.position ?? 4),
            disable: Boolean(entry.disabled),
            excludeRecursion: Boolean(entry.excludeRecursion),
            preventRecursion: Boolean(entry.preventRecursion),
            probability: toNumber(entry.probability, 100),
            depth: toNumber(entry.depth, 3),
            group: entry.group ?? '',
            groupOverride: Boolean(entry.groupOverride),
            groupWeight: toNumber(entry.groupWeight, 100),
            caseSensitive: Boolean(entry.caseSensitive),
            matchWholeWords: Boolean(entry.matchWholeWords),
            sticky: toNumber(entry.sticky, 0),
            cooldown: toNumber(entry.cooldown, 0),
            delay: toNumber(entry.delay, 0),
        };

        if (entry.useRegex !== undefined || 'useRegex' in base) {
            merged.useRegex = Boolean(entry.useRegex);
        }

        outEntries[String(uid)] = merged;
    });

    return { entries: outEntries };
}

function testSingleKey(rawKey, scanText, { useRegex = false, caseSensitive = false, matchWholeWords = false }) {
    const key = String(rawKey || '').trim();
    if (!key) return false;

    const parsedLiteral = parseRegexLiteral(key);
    if (useRegex || parsedLiteral.isLiteral) {
        const regex = safeCompileRegex(key, { caseSensitive });
        if (regex) return regex.test(scanText);
        // Safe literal fallback when regex is invalid or ReDoS-blocked
        const fallbackNeedle = parsedLiteral.isLiteral ? parsedLiteral.source : key;
        return caseSensitive
            ? scanText.includes(fallbackNeedle)
            : scanText.toLowerCase().includes(fallbackNeedle.toLowerCase());
    }

    if (matchWholeWords) {
        const startsAsciiWord = /^[A-Za-z0-9_]/.test(key);
        const endsAsciiWord = /[A-Za-z0-9_]$/.test(key);
        if (startsAsciiWord || endsAsciiWord) {
            const prefix = startsAsciiWord ? '(?<![A-Za-z0-9_])' : '';
            const suffix = endsAsciiWord ? '(?![A-Za-z0-9_])' : '';
            try {
                return new RegExp(`${prefix}${escapeRegExp(key)}${suffix}`, caseSensitive ? '' : 'i').test(scanText);
            } catch {
                // Fall back to substring
            }
        }
    }

    return caseSensitive
        ? scanText.includes(key)
        : scanText.toLowerCase().includes(key.toLowerCase());
}

/**
 * Full SillyTavern lexical matcher implementing keys, secondaryKeys, selective,
 * and selectiveLogic (0=AND_ANY, 1=NOT_ALL, 2=NOT_ANY, 3=AND_ALL).
 */
export function matchEntryLexical(entry, scanText, options = {}) {
    if (!entry || entry.disabled || entry.disable || typeof scanText !== 'string' || scanText.length === 0) {
        return { matched: false, excluded: false, matchedKeys: [] };
    }

    const resolvedScan = resolveReadOnlyMacros(scanText, options);
    const matchFlags = {
        useRegex: Boolean(entry.useRegex),
        caseSensitive: Boolean(entry.caseSensitive),
        matchWholeWords: Boolean(entry.matchWholeWords),
    };

    const primaryKeys = normalizeKeyList(entry.keys ?? entry.key);
    const secondaryKeys = normalizeKeyList(entry.secondaryKeys ?? entry.keysecondary);

    const matchedPrimary = [];
    for (const rawKey of primaryKeys) {
        const resolvedKey = resolveReadOnlyMacros(rawKey, options);
        if (testSingleKey(resolvedKey, resolvedScan, matchFlags)) {
            matchedPrimary.push(rawKey);
        }
    }

    const primaryMatched = matchedPrimary.length > 0;
    const isSelective = entry.selective !== undefined ? Boolean(entry.selective) : secondaryKeys.length > 0;

    if (!isSelective || secondaryKeys.length === 0) {
        return {
            matched: primaryMatched,
            excluded: false,
            matchedKeys: matchedPrimary,
        };
    }

    const matchedSecondary = [];
    for (const rawSec of secondaryKeys) {
        const resolvedSec = resolveReadOnlyMacros(rawSec, options);
        if (testSingleKey(resolvedSec, resolvedScan, matchFlags)) {
            matchedSecondary.push(rawSec);
        }
    }

    const logic = normalizeSelectiveLogic(entry.selectiveLogic);
    let secondaryPassed = false;
    let excluded = false;

    switch (logic) {
        case SELECTIVE_LOGIC.AND_ANY:
            secondaryPassed = matchedSecondary.length > 0;
            break;
        case SELECTIVE_LOGIC.NOT_ALL:
            excluded = matchedSecondary.length === secondaryKeys.length;
            secondaryPassed = !excluded;
            break;
        case SELECTIVE_LOGIC.NOT_ANY:
            excluded = matchedSecondary.length > 0;
            secondaryPassed = !excluded;
            break;
        case SELECTIVE_LOGIC.AND_ALL:
            secondaryPassed = matchedSecondary.length === secondaryKeys.length;
            break;
        default:
            secondaryPassed = matchedSecondary.length > 0;
    }

    const matched = primaryMatched && secondaryPassed;
    const matchedKeys = matched
        ? Array.from(new Set(
            logic === SELECTIVE_LOGIC.AND_ANY || logic === SELECTIVE_LOGIC.AND_ALL
                ? [...matchedPrimary, ...matchedSecondary]
                : matchedPrimary
        ))
        : [];

    return { matched, excluded, matchedKeys };
}

const linkId = (entry, idx) => String(entry?.id ?? entry?.uid ?? idx);

// Prepare targets once per turn. Only entries reached by diffusion need outgoing edges.
export function createLinkLookup(entries, cache = null) {
    const targets = entries
        .map((entry, idx) => ({ entry, id: linkId(entry, idx) }))
        .filter(({ entry }) => entry && !entry.disabled && !entry.disable && !entry.excludeRecursion)
        .map(({ entry, id }) => {
            const terms = [];
            const seen = new Set();
            const title = String(entry.title || entry.comment || '').trim();
            if (title.length >= 2) {
                seen.add(title.toLowerCase());
                terms.push({ term: title, lower: title.toLowerCase(), weight: 1.0 });
            }
            const keys = normalizeKeyList(entry.keys ?? entry.key);
            for (const k of keys) {
                if (k.length < 2 || k.startsWith('/')) continue;
                const lower = k.toLowerCase();
                if (seen.has(lower)) continue;
                seen.add(lower);
                terms.push({ term: k, lower, weight: 0.85 });
            }
            return { id, terms };
        })
        .filter((t) => t.terms.length > 0);

    // Only cache source-to-target matches. Eligibility and target order can change every turn.
    if (cache) {
        const signature = JSON.stringify(targets);
        if (cache.signature !== signature) {
            cache.signature = signature;
            cache.rows = new Map();
        }
    }
    const rows = cache?.rows;
    return (src, srcId) => {
        if (!src || src.disabled || src.disable || src.preventRecursion) return [];
        const content = String(src.content || '');
        const hit = rows?.get(srcId);
        if (hit?.content === content) return hit.edges;
        const contentLower = content.toLowerCase();
        if (!contentLower) return [];

        const edges = [];
        for (const target of targets) {
            if (target.id === srcId) continue;
            let bestTerm = '';
            let bestWeight = 0;
            for (const { term, lower, weight } of target.terms) {
                if (contentLower.includes(lower)) {
                    const score = weight * (term.length >= 4 ? 1.1 : 1.0);
                    if (score > bestWeight) {
                        bestWeight = score;
                        bestTerm = term;
                    }
                }
            }
            if (bestWeight > 0) {
                edges.push({ targetId: target.id, weight: Number(bestWeight.toFixed(3)), matchedTerm: bestTerm });
            }
        }
        edges.sort((a, b) => b.weight - a.weight);
        if (rows && content.length <= 65536 && edges.length <= 256) {
            if (!rows.has(srcId) && rows.size >= 256) rows.delete(rows.keys().next().value);
            rows.set(srcId, { content, edges });
        }
        return edges;
    };
}

export function buildLinkGraph(entries = []) {
    const graph = new Map();
    if (!Array.isArray(entries) || !entries.length) return graph;
    const lookup = createLinkLookup(entries);
    entries.forEach((entry, idx) => {
        if (!entry) return;
        const id = linkId(entry, idx);
        graph.set(id, lookup(entry, id));
    });
    return graph;
}

/**
 * Build compact scan card text strictly for Rerank/Decision scoring views.
 * Uses ACU_SKILL_META (description + triggerWhen) when present so short-context rerankers
 * (e.g. bge-reranker-v2-m3 512 tokens) and Decision models score concise trigger semantics
 * instead of truncating long entry bodies.
 * Never alters or truncates the original entry content used for final injection.
 */
export function buildScanCardText(entry, { charName = '', userName = '', maxChars = 2000, compactSkill = false } = {}) {
    if (!entry) return '';
    const macroOpts = { charName, userName };
    const rawTitle = String(entry.title || entry.comment || '');
    const title = resolveReadOnlyMacros(extractAcuSkillMeta(rawTitle).cleanComment || rawTitle, macroOpts).trim();
    const keys = normalizeKeyList(entry.keys ?? entry.key)
        .map((k) => resolveReadOnlyMacros(k, macroOpts));

    const skill = entry.skillMeta || extractAcuSkillMeta(typeof entry.comment === 'string' ? entry.comment : '').skillMeta;
    const parts = [];
    if (title) parts.push(`[${title}]`);
    if (keys.length) parts.push(`关键词:${keys.join('、')}`);

    if (skill && (skill.description || skill.triggerWhen)) {
        const desc = resolveReadOnlyMacros(skill.description || '', macroOpts).replace(/\s+/g, ' ').trim();
        const trig = resolveReadOnlyMacros(skill.triggerWhen || '', macroOpts).replace(/\s+/g, ' ').trim();
        if (compactSkill) {
            if (desc) parts.push(`摘要:${desc}`);
            else if (trig) parts.push(`触发时机:${trig}`);
            if (skill.entities?.length) {
                parts.push(`实体:${resolveReadOnlyMacros(skill.entities.join('、'), macroOpts)}`);
            }
        } else {
            if (desc) parts.push(`摘要:${desc}`);
            if (trig) parts.push(`触发时机:${trig}`);
            if (skill.version === 2) {
                if (skill.knowledgeType) parts.push(`类型:${skill.knowledgeType}`);
                for (const [field, label] of [['entities', '实体'], ['implicitTriggers', '隐含线索'], ['excludeWhen', '反例']]) {
                    if (skill[field]?.length) parts.push(`${label}:${resolveReadOnlyMacros(skill[field].join('、'), macroOpts)}`);
                }
            }
        }
    } else {
        const body = resolveReadOnlyMacros(String(entry.content || ''), macroOpts)
            .replace(/\s+/g, ' ')
            .trim();
        if (body) parts.push(body);
    }

    const joined = parts.join(' | ');
    if (Number.isFinite(maxChars) && maxChars > 0 && joined.length > maxChars) {
        return joined.slice(0, maxChars);
    }
    return joined;
}
