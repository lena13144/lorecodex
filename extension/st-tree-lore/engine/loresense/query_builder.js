/**
 * LoreSense - Dual-Channel RP Query Builder & Optional 1-Shot LLM Intent Rewriter
 * Zero external runtime dependencies.
 */

import { resolveReadOnlyMacros } from './worldbook_adapter.js';

const CN_DEICTIC_RE =
    /(他|她|它|他们|她们|它们|这|那|这里|那里|这边|那边|这个|那个|这些|那些|此事|那事|刚才|之前|上面|老地方|继续|接着|然后|嗯|哦|啊|好吧|行吧|走吧|去吧|为什么|怎么了|是的|不是)/;

const EN_DEICTIC_RE =
    /\b(he|she|it|they|them|him|her|his|their|this|that|these|those|here|there|then|continue|go on|yes|no|why|how|same|again)\b/i;

const EN_STOPWORDS = new Set([
    'The', 'This', 'That', 'These', 'Those', 'There', 'Here', 'Then', 'When',
    'Where', 'What', 'Which', 'Who', 'Why', 'How', 'And', 'But', 'For', 'Nor',
    'With', 'From', 'Into', 'About', 'After', 'Before', 'Under', 'Over', 'Yes',
    'No', 'Well', 'Now', 'Just', 'Only', 'Very', 'Some', 'Many', 'Much', 'You',
    'Your', 'They', 'Their', 'She', 'Her', 'His', 'Him', 'Its', 'Our', 'We',
]);

export function resolveOptionalLimit(val, fallback) {
    if (val === 0 || val === '0') return Infinity;
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function sanitizeSurrogates(input) {
    const str = String(input ?? '');
    let out = '';
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
            if (next >= 0xdc00 && next <= 0xdfff) {
                out += str[i] + str[i + 1];
                i++;
            }
            continue;
        }
        if (code >= 0xdc00 && code <= 0xdfff) continue;
        out += str[i];
    }
    return out;
}

function fnv1a64Hex(text) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= (c + i) & 0xffff;
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

const DEFAULT_STRIP_TAGS_RE =
    /<([^\s<>/"'=]*(?:think|thought|cot|reason|analy|scratchpad|monolog|inner_|plan|reflect|ooc|status|hud|panel|style|script|updatevar|tableedit|details|recall|supplement|bbi_image|source_reference|思考|思维|推理|推演|分析|构思|草稿|自检|内心|心里话|独白|幕后|状态栏|面板|变量)[^\s<>/"'=]*)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;

function stripTaggedBlocks(text, stripTags = '', reasoningDelims = null) {
    let s = String(text ?? '');
    const taggedUser = s.match(/<本轮用户输入(?:\s[^>]*)?>([\s\S]*?)<\/本轮用户输入>/i);
    if (taggedUser) s = taggedUser[1];
    if (reasoningDelims?.prefix && reasoningDelims?.suffix) {
        const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        s = s.replace(new RegExp(`${esc(reasoningDelims.prefix)}[\\s\\S]*?${esc(reasoningDelims.suffix)}`, 'gi'), '');
    }
    s = s.replace(DEFAULT_STRIP_TAGS_RE, '');
    if (stripTags) {
        const names = [];
        const seen = new Set();
        for (const part of String(stripTags).split(/[,，;；\s]+/)) {
            const name = part.trim().replace(/^<\/?/, '').replace(/\/?>$/, '').trim();
            if (!name) continue;
            const key = name.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            names.push(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        }
        if (names.length) {
            s = s.replace(new RegExp(`<(${names.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`, 'gi'), '');
        }
    }
    const wrapped = s.match(/以下是用户的本轮输入[：:]\s*([\s\S]*?)(?:\n\s*以下输入的代码为|$)/);
    if (wrapped) s = wrapped[1];
    return s
        .replace(/\[时间约束词\][\s\S]*$/i, '')
        .replace(/# 记忆召回[\s\S]*$/i, '');
}

function normalizeMessage(msg, ctx, stripTags = '', reasoningDelims = null) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.is_system || msg.role === 'system') return null;
    const isUser = Boolean(msg.is_user || msg.role === 'user');
    const rawText = msg.mes ?? msg.content ?? msg.text ?? '';
    const text = sanitizeSurrogates(stripTaggedBlocks(resolveReadOnlyMacros(String(rawText), ctx), stripTags, reasoningDelims))
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (!text) return null;
    const speaker = msg.name || (isUser ? ctx.userName || 'User' : ctx.charName || 'Character');
    return { isUser, speaker, text };
}

function compressTurnText(text, maxChars) {
    if (!text || text.length <= maxChars) return text;
    const clean = text.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    if (clean.length <= maxChars) return clean;
    const headLen = Math.floor(maxChars * 0.62);
    const tailLen = Math.max(24, maxChars - headLen - 3);
    return `${clean.slice(0, headLen).trim()}…${clean.slice(clean.length - tailLen).trim()}`;
}

function effectiveLength(text) {
    return String(text || '').replace(/[\s\p{P}\p{S}]/gu, '').length;
}

function normalizeAliases(aliases) {
    const list = [];
    if (!aliases) return list;
    if (Array.isArray(aliases)) {
        for (const item of aliases) {
            if (!item) continue;
            if (Array.isArray(item)) {
                const cleaned = item.map((s) => String(s || '').trim()).filter(Boolean);
                if (cleaned.length) list.push({ canonical: cleaned[0], patterns: cleaned });
            } else if (item.canonical) {
                const canonical = String(item.canonical).trim();
                const raw = Array.isArray(item.aliases) ? item.aliases : item.aliases ? [item.aliases] : [];
                list.push({ canonical, patterns: [canonical, ...raw.map((s) => String(s).trim())].filter(Boolean) });
            }
        }
        return list;
    }
    if (typeof aliases === 'object') {
        for (const [k, v] of Object.entries(aliases)) {
            const canonical = String(k).trim();
            if (!canonical) continue;
            const raw = Array.isArray(v) ? v : v ? [v] : [];
            list.push({ canonical, patterns: [canonical, ...raw.map((s) => String(s).trim())].filter(Boolean) });
        }
    }
    return list;
}

function extractMentionedEntities(corpus, { aliases, stickyTitles = [], charName = '', userName = '' }) {
    const found = [];
    const seen = new Set();
    const pushEntity = (name) => {
        const clean = String(name || '').trim();
        if (!clean || clean.length < 2 || clean.length > 32) return;
        const key = clean.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        found.push(clean);
    };

    const lowerCorpus = corpus.toLowerCase();
    for (const { canonical, patterns } of normalizeAliases(aliases)) {
        for (const pat of patterns) {
            if (pat.length >= 2 && lowerCorpus.includes(pat.toLowerCase())) {
                pushEntity(canonical);
                break;
            }
        }
    }
    for (const title of stickyTitles || []) pushEntity(title);

    const bracketRe = /[《「『【\[]([^》」』】\]\n]{2,18})[》」』】\]]/g;
    let m;
    while ((m = bracketRe.exec(corpus)) !== null) pushEntity(m[1]);

    const enProperRe = /\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){0,2})\b/g;
    while ((m = enProperRe.exec(corpus)) !== null) {
        const candidate = m[1].trim();
        if (!EN_STOPWORDS.has(candidate)) pushEntity(candidate);
    }

    if (charName && lowerCorpus.includes(charName.toLowerCase())) pushEntity(charName);
    if (userName && lowerCorpus.includes(userName.toLowerCase())) pushEntity(userName);

    return found;
}

/**
 * Build dual-channel lexical (qLex) and semantic (qSem) RP queries.
 */
export function buildRpQuery(
    chatMessages = [],
    {
        charName = '',
        userName = '',
        sceneNote = '',
        stickyTitles = [],
        aliases = {},
        scanDepth = 2,
        turnMaxChars = 0,
        stripTags = '',
        reasoningDelims = null,
    } = {}
) {
    const ctx = { charName: String(charName || ''), userName: String(userName || '') };
    const rawDepth = Number(scanDepth);
    const safeDepth = Number.isFinite(rawDepth) && rawDepth >= 1 ? Math.floor(rawDepth) : 2;
    const turnCap = resolveOptionalLimit(turnMaxChars, Infinity);

    const normalized = (Array.isArray(chatMessages) ? chatMessages : [])
        .map((m) => normalizeMessage(m, ctx, stripTags, reasoningDelims))
        .filter(Boolean);

    let latestUserText = '';
    for (let i = normalized.length - 1; i >= 0; i--) {
        if (normalized[i].isUser) {
            latestUserText = normalized[i].text;
            break;
        }
    }
    if (!latestUserText && normalized.length > 0) {
        latestUserText = normalized[normalized.length - 1].text;
    }

    const effLen = effectiveLength(latestUserText);
    const hasStrongDeictic = CN_DEICTIC_RE.test(latestUserText) || EN_DEICTIC_RE.test(latestUserText);
    const isShortOrDeictic = effLen < 18 || (effLen < 42 && hasStrongDeictic);

    const semWindowSize = isShortOrDeictic ? Math.max(safeDepth, 5) : Math.max(safeDepth, 2);
    const lexMessages = normalized.slice(-safeDepth);
    const semMessages = normalized.slice(-semWindowSize);

    const resolvedSceneNote = sanitizeSurrogates(resolveReadOnlyMacros(String(sceneNote || ''), ctx)).trim();
    const cleanStickyTitles = (Array.isArray(stickyTitles) ? stickyTitles : [])
        .map((t) => sanitizeSurrogates(resolveReadOnlyMacros(String(t || ''), ctx)).trim())
        .filter(Boolean);

    const qLexParts = lexMessages.map((m) => `${m.speaker}: ${m.text}`);
    if (resolvedSceneNote) qLexParts.push(resolvedSceneNote);
    const qLex = qLexParts.join('\n').trim();

    const entityCorpus = [resolvedSceneNote, ...semMessages.map((m) => m.text)].join('\n');
    const mentionedEntities = extractMentionedEntities(entityCorpus, {
        aliases,
        stickyTitles: cleanStickyTitles,
        charName: ctx.charName,
        userName: ctx.userName,
    });

    const semSections = [];
    if (resolvedSceneNote) {
        semSections.push(`[当前场景] ${Number.isFinite(turnCap) ? compressTurnText(resolvedSceneNote, turnCap) : resolvedSceneNote}`);
    }
    if (cleanStickyTitles.length > 0) semSections.push(`[延续条目] ${cleanStickyTitles.join('、')}`);
    if (mentionedEntities.length > 0) semSections.push(`[提及实体] ${mentionedEntities.join('、')}`);
    if (semMessages.length > 0) {
        const turnLines = semMessages.map((m) => (
            `${m.speaker}: ${Number.isFinite(turnCap) ? compressTurnText(m.text, turnCap) : m.text}`
        ));
        semSections.push(`[近期对话]\n${turnLines.join('\n')}`);
    }

    const qSem = semSections.join('\n').trim();

    const cachePayload = JSON.stringify({
        c: ctx.charName,
        u: ctx.userName,
        s: resolvedSceneNote,
        st: cleanStickyTitles,
        m: semMessages.map((m) => [m.isUser ? 1 : 0, m.speaker, m.text]),
    });
    const cacheKey = `lsq_${fnv1a64Hex(cachePayload)}`;

    return {
        qLex,
        qSem,
        latestUserText,
        isShortOrDeictic,
        mentionedEntities,
        cacheKey,
    };
}

export function createTimeoutAbort(parentSignal, timeoutMs) {
    const controller = new AbortController();
    let timer = null;
    let onParentAbort = null;

    if (parentSignal) {
        if (parentSignal.aborted) {
            controller.abort(parentSignal.reason || new Error('Aborted'));
        } else {
            onParentAbort = () => controller.abort(parentSignal.reason || new Error('Aborted'));
            parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !controller.signal.aborted) {
        timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
    }

    const cleanup = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        if (parentSignal && onParentAbort) {
            parentSignal.removeEventListener('abort', onParentAbort);
            onParentAbort = null;
        }
    };

    return { signal: controller.signal, cleanup };
}

function resolveChatEndpoint(endpoint) {
    const trimmed = String(endpoint || '').trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
    return `${trimmed}/chat/completions`;
}

function parseIntentOutput(raw) {
    const cleaned = sanitizeSurrogates(String(raw || ''))
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
    if (!cleaned) return { entities: [], intent: '', vibe: '' };

    try {
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start !== -1 && end > start) {
            const parsed = JSON.parse(cleaned.slice(start, end + 1));
            const entities = Array.isArray(parsed.entities)
                ? parsed.entities.map((e) => String(e).trim()).filter(Boolean)
                : typeof parsed.entities === 'string'
                    ? parsed.entities.split(/[、,，/]+/).map((s) => s.trim()).filter(Boolean)
                    : [];
            const intent = String(parsed.intent || parsed.rewrittenQuery || '').trim();
            const vibe = String(parsed.vibe || '').trim();
            return { entities, intent, vibe };
        }
    } catch {
        // Fall back to plain text
    }

    return { entities: [], intent: cleaned.replace(/\s+/g, ' ').trim(), vibe: '' };
}

/**
 * Optional 1-shot lightweight OpenAI-compatible intent rewrite (<= 80 chars).
 * Silently falls back to original qSem on error or timeout.
 */
export async function rewriteIntentWithLlm(
    qSem,
    llmCfg,
    { signal = null, timeoutMs = 2500, fetchImpl = fetch } = {}
) {
    const baseQuery = sanitizeSurrogates(String(qSem || '')).trim();
    const fallbackResult = (error) => ({
        used: false,
        fallback: Boolean(error),
        entities: [],
        intent: '',
        vibe: '',
        queryText: baseQuery,
        ...(error ? { error } : {}),
    });

    if (!baseQuery || !llmCfg || typeof llmCfg !== 'object') return fallbackResult();

    const endpoint = resolveChatEndpoint(llmCfg.endpoint || llmCfg.baseUrl || llmCfg.apiUrl || llmCfg.url);
    const model = String(llmCfg.model || '').trim();
    const runnerFetch = llmCfg.fetchImpl || fetchImpl;
    if (!endpoint || !model || typeof runnerFetch !== 'function') return fallbackResult();

    const { signal: mergedSignal, cleanup } = createTimeoutAbort(signal, timeoutMs);

    try {
        const headers = {
            'Content-Type': 'application/json',
            ...(llmCfg.headers && typeof llmCfg.headers === 'object' ? llmCfg.headers : {}),
        };
        if (llmCfg.apiKey) {
            headers.Authorization = `Bearer ${String(llmCfg.apiKey).trim()}`;
        }

        const systemPrompt =
            '你是RPG世界书检索意图提炼器。将玩家的潜台词、代称、隐含动作提炼为简明 JSON。' +
            '仅输出合法JSON：{"entities":["明确实体名"],"intent":"核心事件与意图","vibe":"当前氛围"}，不要输出额外解释。';

        const queryCap = resolveOptionalLimit(llmCfg.queryMaxChars, Infinity);
        const userQuery = Number.isFinite(queryCap) ? baseQuery.slice(0, queryCap) : baseQuery;
        const body = {
            model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userQuery },
            ],
        };
        if (llmCfg.temperature !== undefined && llmCfg.temperature !== null && llmCfg.temperature !== '' && Number.isFinite(Number(llmCfg.temperature))) {
            body.temperature = Number(llmCfg.temperature);
        }
        const mt = Number(llmCfg.maxTokens);
        if (Number.isFinite(mt) && mt > 0) body.max_tokens = Math.floor(mt);
        const re = String(llmCfg.reasoningEffort || '').trim().toLowerCase();
        if (re) body.reasoning_effort = re;

        const res = await runnerFetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: mergedSignal,
        });

        if (!res.ok) return fallbackResult(`LLM HTTP ${res.status}`);

        const data = await res.json();
        const rawContent = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? '';
        const { entities, intent, vibe } = parseIntentOutput(rawContent);
        if (!intent && entities.length === 0 && !vibe) return fallbackResult('Empty intent rewrite output');

        const parts = [];
        if (entities.length > 0) parts.push(`[意图实体] ${entities.join('、')}`);
        if (intent) parts.push(`[核心意图] ${intent}`);
        if (vibe) parts.push(`[当前氛围] ${vibe}`);

        return {
            used: true,
            fallback: false,
            entities,
            intent,
            vibe,
            queryText: `${parts.join('\n')}\n${baseQuery}`.trim(),
        };
    } catch (err) {
        return fallbackResult(err?.message || 'LLM intent rewrite failed');
    } finally {
        cleanup();
    }
}
