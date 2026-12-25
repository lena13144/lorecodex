/**
 * LoreSense - Whole-Entry Injector & Prompt-Cache-Safe Formatter
 *
 * Hard rules:
 * 1. NEVER truncate any individual worldbook entry's body text.
 * 2. No artificial small entry count cap or silent char ceiling; pack whole entries
 *    (default maxTotalChars = 0 = unlimited; optional positive ceiling honored verbatim).
 * 3. Default injection at Depth 3 (IN_CHAT) to protect main LLM Prompt Cache (KV Cache).
 */

/**
 * Pack selected (and optionally pinned constant) entries whole without truncating any single entry.
 */
export function packWorldbookEntries({
    pinned = [],
    selected = [],
    maxTotalChars = 0,
    maxEntries = 0,
    includeConstantInInjection = false,
} = {}) {
    const unlimited = !Number.isFinite(Number(maxTotalChars)) || Number(maxTotalChars) <= 0;
    const ceiling = unlimited ? Infinity : Math.floor(Number(maxTotalChars));
    const entryCap = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
        ? Math.floor(Number(maxEntries))
        : Infinity;

    const injectedEntries = [];
    const overflowedEntries = [];
    const seen = new Set();
    let totalChars = 0;
    let selectedInjectedCount = 0;

    const tryAdd = (item, { countTowardEntryCap = false } = {}) => {
        const entry = item?.entry || item;
        if (!entry) return;
        const id = String(item?.id ?? entry.id ?? entry.uid ?? '');
        if (id && seen.has(id)) return;
        const body = String(entry.content || '');
        const len = body.length;
        const normalized = item?.entry
            ? item
            : { id, title: entry.title || entry.comment || id, entry, score: countTowardEntryCap ? 0 : 1, sources: countTowardEntryCap ? [] : ['constant'] };

        if (countTowardEntryCap && selectedInjectedCount >= entryCap) {
            overflowedEntries.push({ ...normalized, reason: '超出条数上限' });
            return;
        }

        if (totalChars + len <= ceiling) {
            if (id) seen.add(id);
            totalChars += len;
            if (countTowardEntryCap) selectedInjectedCount++;
            injectedEntries.push(normalized);
        } else {
            overflowedEntries.push({ ...normalized, reason: '超出总字数上限' });
        }
    };

    if (includeConstantInInjection) {
        const onlyLocal = includeConstantInInjection === 'local';
        const filteredPinned = onlyLocal
            ? pinned.filter((p) => (p?.entry?._bookSource || p?._bookSource) === 'local')
            : pinned;
        const sortedPinned = [...filteredPinned].sort((a, b) => (Number(a?.entry?.order ?? a?.order ?? 100)) - (Number(b?.entry?.order ?? b?.order ?? 100)));
        for (const p of sortedPinned) tryAdd(p);
    }

    // Selected entries are already ranked by relevance score; pack whole entries in score order
    for (const s of selected) {
        tryAdd(s, { countTowardEntryCap: true });
    }

    // Sort final injected list by ST insertion `order` ascending (lower order appears earlier, higher closer to bottom)
    injectedEntries.sort((a, b) => {
        const oa = Number(a?.entry?.order ?? a?.order ?? 100);
        const ob = Number(b?.entry?.order ?? b?.order ?? 100);
        return oa - ob;
    });

    return {
        injectedEntries,
        overflowedEntries,
        totalChars,
    };
}

/**
 * Format packed entries into clean prompt payload(s), defaulting to Depth 3 to preserve Prompt Cache.
 */
export function formatPromptPayload(
    injectedEntries = [],
    { xmlTag = 'loresense_worldbook', defaultDepth = 3, groupByPosition = false } = {}
) {
    const safeTag = String(xmlTag || 'loresense_worldbook').replace(/[^a-zA-Z0-9_-]/g, '') || 'loresense_worldbook';
    const depth = Number.isFinite(Number(defaultDepth)) ? Math.max(0, Math.floor(Number(defaultDepth))) : 3;

    if (!Array.isArray(injectedEntries) || injectedEntries.length === 0) {
        return {
            text: '',
            depth,
            blocks: [],
            entryCount: 0,
            totalChars: 0,
        };
    }

    const formatItem = (item) => {
        const entry = item?.entry || item;
        const title = String(item?.title || entry.title || entry.comment || '').trim();
        const body = String(entry.content || '').trim();
        return title ? `### ${title}\n${body}` : body;
    };

    if (!groupByPosition) {
        const inner = injectedEntries.map(formatItem).filter(Boolean).join('\n\n');
        const text = inner ? `<${safeTag}>\n${inner}\n</${safeTag}>` : '';
        return {
            text,
            depth,
            blocks: text ? [{ position: 4, depth, text, count: injectedEntries.length }] : [],
            entryCount: injectedEntries.length,
            totalChars: text.length,
        };
    }

    const groups = new Map();
    for (const item of injectedEntries) {
        const entry = item?.entry || item;
        const pos = Number.isFinite(Number(entry.position)) ? Number(entry.position) : 4;
        const d = pos === 4 && Number.isFinite(Number(entry.depth)) ? Number(entry.depth) : depth;
        const key = `${pos}:${d}`;
        if (!groups.has(key)) groups.set(key, { position: pos, depth: d, items: [] });
        groups.get(key).items.push(item);
    }

    const blocks = [];
    for (const g of groups.values()) {
        const inner = g.items.map(formatItem).filter(Boolean).join('\n\n');
        if (!inner) continue;
        blocks.push({
            position: g.position,
            depth: g.depth,
            text: `<${safeTag}>\n${inner}\n</${safeTag}>`,
            count: g.items.length,
        });
    }

    const combinedText = blocks.map((b) => b.text).join('\n\n');
    return {
        text: combinedText,
        depth,
        blocks,
        entryCount: injectedEntries.length,
        totalChars: combinedText.length,
    };
}
