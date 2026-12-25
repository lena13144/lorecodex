#!/usr/bin/env node
/**
 * LoreSense Universal Benchmark CLI
 *
 * Run on the bundled public sample (0 private data):
 *   node scripts/bench_loresense.mjs
 *   node scripts/bench_loresense.mjs --decision-base https://api.subq.ai/v1/systemone --decision-key sk-... --decision-model subq-snap-1.3
 *
 * Run on ANY SillyTavern worldbook JSON + chat log JSONL locally:
 *   node scripts/bench_loresense.mjs --worldbook path/to/worldbook.json --chat path/to/chat.jsonl --sample 10 \
 *     --decision-base https://api.subq.ai/v1/systemone --decision-key sk-... --decision-model subq-snap-1.3
 *
 * Optional flags:
 *   --turns 19,31,723          Evaluate specific filtered user turn indices in chat JSONL
 *   --sample N                 Stratified random sample of N user turns from chat JSONL (default: 8)
 *   --seed N                   Deterministic PRNG seed for --sample (default: 42)
 *   --threshold 0.50           Decision threshold for UnivR2 graded mode (default: 0.50)
 *   --skill-cache path.json    Load/save Skill V3 cache JSON for custom worldbook
 *   --build-skill              Build Skill V3 cache via OpenAI-compatible sidecar LLM before eval
 *   --chat-base / --chat-key / --chat-model   Sidecar LLM settings for --build-skill
 *   --out report.json          Write detailed JSON report
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    parseWorldbookJson,
    matchEntryLexical,
    isExternalIndexedEntry,
} from '../extension/st-tree-lore/engine/loresense/worldbook_adapter.js';
import { buildRpQuery } from '../extension/st-tree-lore/engine/loresense/query_builder.js';
import { runSemanticWorldbookSearch } from '../extension/st-tree-lore/engine/loresense/retrieval_engine.js';
import { packWorldbookEntries } from '../extension/st-tree-lore/engine/loresense/injector.js';
import { generateWorldbookSkillMeta, mergeCachedSkillMeta } from '../extension/st-tree-lore/engine/loresense/skill_builder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SAMPLE_PATH = path.resolve(__dirname, '../benchmarks/loresense_public_sample.json');
const ACU_TAKEOVER_RE = /<!--\s*ACU_(?:AGENT_WORLDBOOK_TAKEOVER|SKILL)_META_START/i;
const ROLLING_HISTORY_WINDOW = 10;
const VALID_MODES = new Set(['decision', 'llm', 'local', 'all']);

function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const eq = a.indexOf('=');
        if (eq !== -1) {
            out[a.slice(2, eq)] = a.slice(eq + 1);
        } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
            out[a.slice(2)] = argv[++i];
        } else {
            out[a.slice(2)] = true;
        }
    }
    return out;
}

function mulberry32(seed) {
    let t = seed >>> 0;
    return () => {
        t += 0x6d2b79f5;
        let r = Math.imul(t ^ (t >>> 15), 1 | t);
        r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
}

function loadChatJsonl(chatPath) {
    const msgs = [];
    const meta = { charName: '', userName: '', sceneNote: '' };
    const lines = fs.readFileSync(chatPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    for (const line of lines) {
        if (!line.trim()) continue;
        const d = JSON.parse(line);
        if (d && typeof d === 'object' && !d.mes) {
            if (!meta.charName && d.character_name) meta.charName = String(d.character_name).trim();
            if (!meta.userName && d.user_name) meta.userName = String(d.user_name).trim();
            if (!meta.sceneNote && d.chat_metadata?.note_prompt) meta.sceneNote = String(d.chat_metadata.note_prompt).trim();
            continue;
        }
        if (!d || !d.mes || (d.is_system && !(d.is_user || d.gen_started || d.swipes))) continue;
        const is_user = Boolean(d.is_user);
        const name = d.name ? String(d.name).trim() : '';
        if (is_user && name && !meta.userName) meta.userName = name;
        if (!is_user && name && !meta.charName) meta.charName = name;
        msgs.push({ is_user, ...(name ? { name } : {}), mes: String(d.mes) });
    }
    return { msgs, meta };
}

function entryKeyId(e) {
    return String(e?.entry?.uid ?? e?.uid ?? e?.id ?? '');
}

function entryTitle(e) {
    const raw = e?.entry || e;
    return String(e?.title || raw?.title || raw?.comment || entryKeyId(e)).trim();
}

function buildEntityTerms(entries) {
    const map = new Map();
    for (const e of entries) {
        if (!e || e.disabled || e.disable || e.constant || isExternalIndexedEntry(e)) continue;
        const terms = (Array.isArray(e.skillMeta?.entities) && e.skillMeta.entities.length ? e.skillMeta.entities : (e.keys || []))
            .map((s) => String(s || '').trim())
            .filter((s) => s.length >= 2 && s.length <= 24 && !/^\d+$/.test(s));
        if (!terms.length) continue;
        const canonical = terms[0];
        if (!map.has(canonical)) map.set(canonical, new Set());
        for (const t of terms.slice(0, 4)) map.get(canonical).add(t);
    }
    return Array.from(map.entries()).map(([canonical, set]) => ({ canonical, aliases: Array.from(set) }));
}

function countEntities(text, entityTerms) {
    const s = String(text || '');
    const out = [];
    for (const { canonical, aliases } of entityTerms) {
        let count = 0;
        for (const al of aliases) {
            let idx = s.indexOf(al);
            while (idx !== -1) { count++; idx = s.indexOf(al, idx + al.length); }
        }
        if (count > 0) out.push({ canonical, count });
    }
    return out.sort((a, b) => b.count - a.count);
}

function runLexicalBaseline(entries, messages, context = {}) {
    const { qLex } = buildRpQuery(messages, {
        scanDepth: 2,
        charName: context.charName || '',
        userName: context.userName || '',
        sceneNote: context.sceneNote || '',
    });
    const hits = [];
    for (const e of entries) {
        if (!e || e.disabled || e.disable || e.constant || isExternalIndexedEntry(e)) continue;
        const m = matchEntryLexical(e, qLex, {
            charName: context.charName || '',
            userName: context.userName || '',
        });
        if (m.matched) hits.push(e);
    }
    return hits;
}

function computeSymmetricDiff(lexHits, semHits) {
    const lexById = new Map(lexHits.map((e) => [entryKeyId(e), entryTitle(e)]));
    const semById = new Map(semHits.map((e) => [entryKeyId(e), entryTitle(e)]));
    const semOnlyIds = [];
    const semOnlyTitles = [];
    for (const [id, title] of semById.entries()) {
        if (!lexById.has(id)) {
            semOnlyIds.push(id);
            semOnlyTitles.push(title);
        }
    }
    const lexOnlyIds = [];
    const lexOnlyTitles = [];
    for (const [id, title] of lexById.entries()) {
        if (!semById.has(id)) {
            lexOnlyIds.push(id);
            lexOnlyTitles.push(title);
        }
    }
    return { semOnlyIds, semOnlyTitles, lexOnlyIds, lexOnlyTitles };
}

function isTierResultValid(tier, trace) {
    if (tier === 'decision') {
        return trace?.modeUsed === 'decision' && trace?.strategyUsed === 'univr2_graded' && !trace?.fallbackNote;
    }
    if (tier === 'llm') {
        return trace?.modeUsed === 'llm' && !trace?.fallbackNote;
    }
    if (tier === 'local') {
        return trace?.modeUsed === 'local';
    }
    return false;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log(
            'Usage: node scripts/bench_loresense.mjs [--worldbook wb.json --chat chat.jsonl] [--sample 8] [--turns 19,31] ' +
            '[--mode decision|llm|local|all] [--threshold 0.50] [--timeout-ms 0] [--max-chars 0] [--max-entries 0] ' +
            '[--include-takeover] [--batch-size N] [--decision-base URL --decision-key KEY --decision-model MODEL] ' +
            '[--llm-base URL --llm-key KEY --llm-model MODEL] [--skill-cache cache.json] ' +
            '[--build-skill --chat-base URL --chat-key KEY --chat-model MODEL] [--out|--report report.json]'
        );
        return;
    }

    const modeArg = String(args.mode || 'decision').trim().toLowerCase();
    if (!VALID_MODES.has(modeArg)) {
        throw new Error(`Invalid --mode "${modeArg}". Expected one of: decision, llm, local, all`);
    }

    const decisionBase = String(args['decision-base'] || process.env.LORESENSE_DECISION_BASE || '').trim();
    const decisionKey = String(args['decision-key'] || process.env.LORESENSE_DECISION_KEY || '').trim();
    const decisionModel = String(args['decision-model'] || process.env.LORESENSE_DECISION_MODEL || '').trim();
    const llmBase = String(args['llm-base'] || args['chat-base'] || process.env.LORESENSE_LLM_BASE || process.env.LORESENSE_CHAT_BASE || '').trim();
    const llmKey = String(args['llm-key'] || args['chat-key'] || process.env.LORESENSE_LLM_KEY || process.env.LORESENSE_CHAT_KEY || '').trim();
    const llmModel = String(args['llm-model'] || args['chat-model'] || process.env.LORESENSE_LLM_MODEL || process.env.LORESENSE_CHAT_MODEL || '').trim();
    const threshold = Number.isFinite(Number(args.threshold)) ? Number(args.threshold) : 0.50;
    const timeoutMs = args['timeout-ms'] !== undefined && Number.isFinite(Number(args['timeout-ms'])) && Number(args['timeout-ms']) > 0
        ? Math.floor(Number(args['timeout-ms']))
        : 0;
    const maxTotalChars = args['max-chars'] !== undefined && Number.isFinite(Number(args['max-chars']))
        ? Math.max(0, Math.floor(Number(args['max-chars'])))
        : 0;
    const maxEntries = args['max-entries'] !== undefined && Number.isFinite(Number(args['max-entries']))
        ? Math.max(0, Math.floor(Number(args['max-entries'])))
        : 0;
    const decisionBatchSize = args['batch-size'] !== undefined && Number.isFinite(Number(args['batch-size'])) && Number(args['batch-size']) > 0
        ? Math.floor(Number(args['batch-size']))
        : undefined;
    const includeTakeover = Boolean(args['include-takeover']);
    const outPath = args.out ? String(args.out) : args.report ? String(args.report) : '';

    let entries = [];
    let cases = [];
    let datasetLabel = '';
    let chatContext = { chatId: 'public_sample', charName: '', userName: '', sceneNote: '' };

    if (args.worldbook) {
        const wbRaw = JSON.parse(fs.readFileSync(args.worldbook, 'utf8'));
        entries = parseWorldbookJson(wbRaw, { bookId: path.basename(args.worldbook, '.json') }).entries;
        datasetLabel = `Custom Worldbook (${path.basename(args.worldbook)}, ${entries.length} entries)`;
        if (!args.chat) {
            throw new Error('When using --worldbook, please also provide --chat <sillytavern_chat.jsonl>');
        }
        const { msgs: chatMsgs, meta } = loadChatJsonl(args.chat);
        chatContext = {
            chatId: path.basename(args.chat, path.extname(args.chat)),
            charName: meta.charName,
            userName: meta.userName,
            sceneNote: meta.sceneNote,
        };
        const validTurns = [];
        const userOrdinalByIdx = new Map();
        let userOrd = 0;
        for (let i = 0; i < chatMsgs.length; i++) {
            if (chatMsgs[i].is_user) userOrd++;
            userOrdinalByIdx.set(i, userOrd);
            if (i >= 1 && i < chatMsgs.length - 1 && chatMsgs[i].is_user && !chatMsgs[i - 1].is_user && !chatMsgs[i + 1].is_user) {
                validTurns.push(i);
            }
        }
        let picked = [];
        if (args.turns) {
            picked = String(args.turns).split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n < chatMsgs.length);
        } else {
            const n = Math.max(1, Math.min(validTurns.length, Number(args.sample) || 8));
            const rng = mulberry32(Number(args.seed) || 42);
            const step = validTurns.length / n;
            for (let k = 0; k < n; k++) {
                const lo = Math.floor(k * step);
                const hi = Math.max(lo + 1, Math.floor((k + 1) * step));
                picked.push(validTurns[lo + Math.floor(rng() * (hi - lo))]);
            }
        }
        picked = Array.from(new Set(picked)).sort((a, b) => a - b);
        cases = picked.map((t) => ({
            id: `turn_${t}`,
            category: `Turn ${t}`,
            turnIndex: userOrdinalByIdx.get(t) || t,
            messages: chatMsgs.slice(Math.max(0, t - ROLLING_HISTORY_WINDOW + 1), t + 1),
            nextReply: chatMsgs[t + 1]?.mes || '',
        }));
    } else {
        const sample = JSON.parse(fs.readFileSync(DEFAULT_SAMPLE_PATH, 'utf8'));
        const parsed = parseWorldbookJson(sample.worldbook, { bookId: 'public_sample' });
        entries = parsed.entries.map((e) => {
            const raw = sample.worldbook.entries[String(e.uid)];
            return raw?.skillMeta ? { ...e, skillMeta: raw.skillMeta } : e;
        });
        cases = sample.cases.map((c, idx) => ({ ...c, turnIndex: idx + 1 }));
        datasetLabel = `${sample.name} (${entries.length} entries, ${cases.length} cases)`;
    }

    // Optional in-memory re-enable of disabled ACU takeover entries (never mutates source files)
    let reEnabledTakeoverCount = 0;
    if (includeTakeover) {
        entries = entries.map((e) => {
            if (!e || !(e.disabled || e.disable) || e.constant) return e;
            const rawComment = String(e.stPassthrough?.comment || '');
            if (ACU_TAKEOVER_RE.test(rawComment)) {
                reEnabledTakeoverCount++;
                return { ...e, disabled: false, disable: false };
            }
            return e;
        });
    }

    // Optional Skill V3 cache load / build
    const skillCachePath = args['skill-cache'] ? String(args['skill-cache']) : '';
    let skillCache = skillCachePath && fs.existsSync(skillCachePath)
        ? JSON.parse(fs.readFileSync(skillCachePath, 'utf8'))
        : {};

    if (args['build-skill']) {
        const chatBase = String(args['chat-base'] || args['llm-base'] || process.env.LORESENSE_CHAT_BASE || process.env.LORESENSE_LLM_BASE || '').trim();
        const chatKey = String(args['chat-key'] || args['llm-key'] || process.env.LORESENSE_CHAT_KEY || process.env.LORESENSE_LLM_KEY || '').trim();
        const chatModel = String(args['chat-model'] || args['llm-model'] || process.env.LORESENSE_CHAT_MODEL || process.env.LORESENSE_LLM_MODEL || '').trim();
        if (!chatBase || !chatModel) throw new Error('--build-skill requires --chat-base and --chat-model');
        console.log(`Building universal Skill V3 metadata for ${entries.length} entries...`);
        const buildRes = await generateWorldbookSkillMeta({
            entries,
            existingCache: skillCache,
            skillV2: true,
            llmCfg: { chatBase, chatKey, chatModel },
            onBatchSaved: (next) => { if (skillCachePath) fs.writeFileSync(skillCachePath, JSON.stringify(next, null, 2)); },
        });
        skillCache = buildRes.cache;
        if (skillCachePath) fs.writeFileSync(skillCachePath, JSON.stringify(skillCache, null, 2));
        console.log(`Skill V3 ready: built=${buildRes.built}, cached=${buildRes.cachedCount}, failed=${buildRes.failed}`);
    }

    if (Object.keys(skillCache).length > 0) {
        entries = mergeCachedSkillMeta(entries, skillCache, { skillV2: true });
    }

    const nonConstantEnabled = entries.filter((e) => e && !e.disabled && !e.disable && !e.constant);
    const activeEntries = nonConstantEnabled.filter((e) => !isExternalIndexedEntry(e));
    const skippedExternalCount = nonConstantEnabled.length - activeEntries.length;
    const entityTerms = buildEntityTerms(activeEntries);

    const hasDecision = Boolean(decisionBase && decisionModel);
    const hasLlm = Boolean(llmBase && llmModel);
    const tiersToRun = [];
    if (modeArg === 'decision') {
        if (hasDecision) tiersToRun.push('decision');
    } else if (modeArg === 'llm') {
        if (!hasLlm) throw new Error('--mode llm requires --llm-base (or --chat-base) and --llm-model (or --chat-model)');
        tiersToRun.push('llm');
    } else if (modeArg === 'local') {
        tiersToRun.push('local');
    } else if (modeArg === 'all') {
        if (hasDecision) tiersToRun.push('decision');
        else console.warn('[bench_loresense] --mode all: skipping decision tier (no --decision-base/--decision-model)');
        if (hasLlm) tiersToRun.push('llm');
        else console.warn('[bench_loresense] --mode all: skipping llm tier (no --llm-base/--llm-model)');
        tiersToRun.push('local');
    }

    console.log(`\n=== LoreSense Benchmark ===`);
    console.log(`Dataset: ${datasetLabel} | activeGreen=${activeEntries.length}${skippedExternalCount ? `, skippedExternal=${skippedExternalCount}` : ''}${reEnabledTakeoverCount ? `, reEnabledTakeover=${reEnabledTakeoverCount}` : ''}`);
    if (chatContext.charName || chatContext.userName) {
        console.log(`Context: char="${chatContext.charName || '-'}", user="${chatContext.userName || '-'}", historyWindow=${ROLLING_HISTORY_WINDOW}, timeoutMs=${timeoutMs || 'unlimited'}, budget=${maxTotalChars || 'unlimited'}c/${maxEntries || 'unlimited'}条`);
    }
    const modeDesc = tiersToRun.length
        ? `Lexical vs [${tiersToRun.join(', ')}] (th=${threshold.toFixed(2)}, timeout=${timeoutMs ? `${timeoutMs}ms` : 'unlimited'})`
        : 'Lexical-only (pass --decision-base / --decision-key / --decision-model or --mode local|llm|all)';
    console.log(`Mode: ${modeDesc}\n`);

    const report = [];
    let lexSumCnt = 0, lexSumChars = 0, lexMaxChars = 0, lexSumPackedChars = 0, lexDroppedTotal = 0;
    let expectedTotal = 0, expectedHitLex = 0, forbiddenHitLex = 0;

    const tierStats = {};
    const tierRuntimeStates = {};
    for (const tier of tiersToRun) {
        tierStats[tier] = {
            validCases: 0,
            fallbackCases: 0,
            sumCnt: 0,
            sumChars: 0,
            maxChars: 0,
            sumPackedCnt: 0,
            sumPackedChars: 0,
            droppedByBudget: 0,
            sumMs: 0,
            maxMs: 0,
            semOnlyTotal: 0,
            lexOnlyTotal: 0,
            expectedTotal: 0,
            expectedHit: 0,
            forbiddenHit: 0,
        };
        tierRuntimeStates[tier] = { chatId: chatContext.chatId, turnCounter: 0, stickyMap: {}, cooldownMap: {}, mutedIds: [] };
    }

    for (const c of cases) {
        const turnContext = { ...chatContext, turnIndex: c.turnIndex };
        const lexHits = runLexicalBaseline(activeEntries, c.messages, turnContext);
        const lexChars = lexHits.reduce((a, e) => a + String(e.content || '').length, 0);
        const lexPacked = packWorldbookEntries({ selected: lexHits, maxTotalChars, maxEntries });
        lexSumCnt += lexHits.length;
        lexSumChars += lexChars;
        if (lexChars > lexMaxChars) lexMaxChars = lexChars;
        lexSumPackedChars += lexPacked.totalChars;
        lexDroppedTotal += lexPacked.overflowedEntries.length;

        const lexIds = new Set(lexHits.map((e) => entryKeyId(e)));
        const hasExpected = Array.isArray(c.expectedIds);
        let lh = 0, lf = 0;
        if (hasExpected) {
            expectedTotal += c.expectedIds.length;
            lh = c.expectedIds.filter((id) => lexIds.has(String(id))).length;
            lf = (c.forbiddenIds || []).filter((id) => lexIds.has(String(id))).length;
            expectedHitLex += lh;
            forbiddenHitLex += lf;
        }

        const tierResults = {};
        const tierParts = [];

        for (const tier of tiersToRun) {
            const tierCfg = {
                mode: tier,
                decisionThreshold: threshold,
                timeoutMs,
                bypassCache: true,
                ...(decisionBatchSize ? { decisionBatchSize } : {}),
                ...(tier === 'decision' ? {
                    decisionBase,
                    decisionKeys: decisionKey,
                    decisionModel,
                    decisionV2: true,
                    singleQuestion: 'graded',
                } : {}),
                ...(tier === 'llm' ? {
                    llmBase,
                    llmKey,
                    llmModel,
                } : {}),
            };

            const res = await runSemanticWorldbookSearch({
                entries: activeEntries,
                chatMessages: c.messages,
                runtimeState: tierRuntimeStates[tier],
                context: turnContext,
                config: tierCfg,
            });
            if (res.nextRuntimeState) {
                tierRuntimeStates[tier] = res.nextRuntimeState;
            }

            const selected = res.selected || [];
            const rawChars = selected.reduce((a, e) => a + String(e.entry?.content ?? e.content ?? '').length, 0);
            const packed = packWorldbookEntries({ selected, maxTotalChars, maxEntries });
            const trace = res.trace || {};
            const valid = isTierResultValid(tier, trace);
            const tookMs = Number.isFinite(Number(res.tookMs)) ? Number(res.tookMs) : 0;
            const diff = computeSymmetricDiff(lexHits, selected);
            const semIds = new Set(selected.map((e) => entryKeyId(e)));

            const st = tierStats[tier];
            if (valid) {
                st.validCases++;
                st.sumCnt += selected.length;
                st.sumChars += rawChars;
                if (rawChars > st.maxChars) st.maxChars = rawChars;
                st.sumPackedCnt += packed.injectedEntries.length;
                st.sumPackedChars += packed.totalChars;
                st.droppedByBudget += packed.overflowedEntries.length;
                st.sumMs += tookMs;
                if (tookMs > st.maxMs) st.maxMs = tookMs;
                st.semOnlyTotal += diff.semOnlyIds.length;
                st.lexOnlyTotal += diff.lexOnlyIds.length;
                if (hasExpected) {
                    const sh = c.expectedIds.filter((id) => semIds.has(String(id))).length;
                    const sf = (c.forbiddenIds || []).filter((id) => semIds.has(String(id))).length;
                    st.expectedTotal += c.expectedIds.length;
                    st.expectedHit += sh;
                    st.forbiddenHit += sf;
                }
            } else {
                st.fallbackCases++;
            }

            tierResults[tier] = {
                valid,
                validDecision: tier === 'decision' ? valid : undefined,
                modeUsed: trace.modeUsed || res.modeUsed || null,
                strategyUsed: trace.strategyUsed || null,
                fallbackNote: trace.fallbackNote || null,
                semWindowSize: trace.semWindowSize ?? null,
                tookMs,
                count: selected.length,
                chars: rawChars,
                packedCount: packed.injectedEntries.length,
                packedChars: packed.totalChars,
                droppedByBudget: packed.overflowedEntries.length,
                semOnlyIds: diff.semOnlyIds,
                semOnlyTitles: diff.semOnlyTitles,
                lexOnlyIds: diff.lexOnlyIds,
                lexOnlyTitles: diff.lexOnlyTitles,
                selected: selected.map((e) => ({
                    uid: entryKeyId(e),
                    title: entryTitle(e),
                    score: e.score,
                    reason: e.reason || '',
                    chars: String(e.entry?.content ?? e.content ?? '').length,
                })),
            };

            const tag = tier === 'decision' ? 'UnivR2' : tier.toUpperCase();
            if (valid) {
                const diffStr = `+${diff.semOnlyIds.length}/-${diff.lexOnlyIds.length}`;
                const budStr = packed.overflowedEntries.length ? `, ovf=${packed.overflowedEntries.length}` : '';
                tierParts.push(
                    `${tag}(win=${trace.semWindowSize ?? '?'}, ${tookMs}ms): ${selected.length}条/${rawChars}c (diff ${diffStr}${budStr}) [${selected.slice(0, 4).map((e) => `${entryTitle(e)}(${(e.score || 0).toFixed(2)})`).join(', ')}]`
                );
            } else {
                tierParts.push(`NON-${tag}(${trace.strategyUsed || trace.modeUsed || 'unknown'}, ${tookMs}ms): ${trace.fallbackNote || 'strategy downgraded'}`);
            }
        }

        let evalNote = '';
        if (hasExpected) {
            const decRes = tierResults.decision;
            if (decRes) {
                const sh = c.expectedIds.filter((id) => decRes.selected.some((s) => String(s.uid) === String(id))).length;
                const sf = (c.forbiddenIds || []).filter((id) => decRes.selected.some((s) => String(s.uid) === String(id))).length;
                evalNote = decRes.valid
                    ? ` | Expect: Lex ${lh}/${c.expectedIds.length}(trap ${lf}) -> UnivR2 ${sh}/${c.expectedIds.length}(trap ${sf})`
                    : ` | Expect: Lex ${lh}/${c.expectedIds.length}(trap ${lf}) -> EXCLUDED(${decRes.strategyUsed || decRes.modeUsed})`;
            } else {
                evalNote = ` | Expect: Lex ${lh}/${c.expectedIds.length}(trap ${lf})`;
            }
        } else if (c.nextReply) {
            const nextEnts = countEntities(c.nextReply, entityTerms).slice(0, 6);
            evalNote = ` | NextReplyTop: ${nextEnts.map((x) => `${x.canonical}(${x.count})`).join(', ') || '-'}`;
        }

        const tierLog = tierParts.length ? ` | ${tierParts.join(' | ')}` : '';
        console.log(`[${c.id}] (${c.category}) Lex: ${lexHits.length}条/${lexChars}c${tierLog}${evalNote}`);

        report.push({
            id: c.id,
            category: c.category,
            turnIndex: c.turnIndex,
            sceneMessages: c.messages,
            lexical: {
                count: lexHits.length,
                chars: lexChars,
                packedCount: lexPacked.injectedEntries.length,
                packedChars: lexPacked.totalChars,
                droppedByBudget: lexPacked.overflowedEntries.length,
                ids: [...lexIds],
                entries: lexHits.map((e) => ({ uid: entryKeyId(e), title: entryTitle(e), chars: String(e.content || '').length })),
            },
            semantic: tierResults.decision || null,
            tiers: tierResults,
        });
    }

    const n = Math.max(1, cases.length);
    console.log('\n=== SUMMARY ===');
    console.log(`Lexical Baseline : avg ${(lexSumCnt / n).toFixed(2)} 条 / ${Math.round(lexSumChars / n)} 字 (max ${lexMaxChars} 字, packed avg ${Math.round(lexSumPackedChars / n)} 字, budgetDrops ${lexDroppedTotal})`);
    for (const tier of tiersToRun) {
        const st = tierStats[tier];
        const label = tier === 'decision'
            ? `UnivR2 (th=${threshold.toFixed(2)})`
            : `${tier.toUpperCase()} (th=${threshold.toFixed(2)})`;
        if (st.validCases > 0) {
            const vc = st.validCases;
            console.log(
                `${label.padEnd(17)}: avg ${(st.sumCnt / vc).toFixed(2)} 条 / ${Math.round(st.sumChars / vc)} 字 (max ${st.maxChars} 字, packed ${(st.sumPackedCnt / vc).toFixed(2)}条/${Math.round(st.sumPackedChars / vc)}字, budgetDrops ${st.droppedByBudget}) | ` +
                `latency avg ${Math.round(st.sumMs / vc)}ms / max ${st.maxMs}ms | diff +${(st.semOnlyTotal / vc).toFixed(2)}/-${(st.lexOnlyTotal / vc).toFixed(2)} [valid ${vc}/${cases.length}, fallback ${st.fallbackCases}]`
            );
        } else {
            console.log(`${label.padEnd(17)}: NO VALID RESULTS (all ${st.fallbackCases}/${cases.length} cases fell back)`);
        }
    }
    if (expectedTotal > 0) {
        const parts = [`Lexical ${expectedHitLex}/${expectedTotal} (traps hit: ${forbiddenHitLex})`];
        for (const tier of tiersToRun) {
            const st = tierStats[tier];
            const tag = tier === 'decision' ? 'UnivR2' : tier.toUpperCase();
            parts.push(st.validCases > 0
                ? `${tag} ${st.expectedHit}/${st.expectedTotal} (traps hit: ${st.forbiddenHit}, fallback excluded: ${st.fallbackCases})`
                : `${tag} N/A (all fallback)`);
        }
        console.log(`Expected Recall  : ${parts.join(' | ')}`);
    }

    const decStats = tierStats.decision || { validCases: 0, fallbackCases: 0 };
    if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify({
            dataset: datasetLabel,
            mode: modeArg,
            tiersRun: tiersToRun,
            threshold,
            timeoutMs,
            maxTotalChars,
            maxEntries,
            activeGreenCount: activeEntries.length,
            skippedExternalCount,
            reEnabledTakeoverCount,
            context: chatContext,
            semValidCases: decStats.validCases,
            semFallbackCases: decStats.fallbackCases,
            tierSummary: tierStats,
            report,
        }, null, 2));
        console.log(`Detailed report written to ${outPath}`);
    }
    if (modeArg === 'decision' && hasDecision && decStats.fallbackCases > 0) {
        console.error(`[bench_loresense] WARNING: ${decStats.fallbackCases}/${cases.length} case(s) fell back from decision mode and were excluded from UnivR2 metrics.`);
        process.exitCode = 2;
    }
}

main().catch((err) => {
    console.error('[bench_loresense] Error:', err?.message || err);
    process.exit(1);
});
