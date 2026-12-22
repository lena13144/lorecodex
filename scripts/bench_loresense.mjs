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
import { parseWorldbookJson, matchEntryLexical } from '../extension/st-tree-lore/engine/loresense/worldbook_adapter.js';
import { buildRpQuery } from '../extension/st-tree-lore/engine/loresense/query_builder.js';
import { runSemanticWorldbookSearch } from '../extension/st-tree-lore/engine/loresense/retrieval_engine.js';
import { generateWorldbookSkillMeta, mergeCachedSkillMeta } from '../extension/st-tree-lore/engine/loresense/skill_builder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SAMPLE_PATH = path.resolve(__dirname, '../benchmarks/loresense_public_sample.json');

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
    const lines = fs.readFileSync(chatPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    for (const line of lines) {
        if (!line.trim()) continue;
        const d = JSON.parse(line);
        if (!d.mes || (d.is_system && !(d.is_user || d.gen_started || d.swipes))) continue;
        msgs.push({ is_user: Boolean(d.is_user), mes: String(d.mes) });
    }
    return msgs;
}

function buildEntityTerms(entries) {
    const map = new Map();
    for (const e of entries) {
        if (!e || e.disabled || e.disable || e.constant) continue;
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

function runLexicalBaseline(entries, messages) {
    const { qLex } = buildRpQuery(messages, { scanDepth: 2 });
    const hits = [];
    for (const e of entries) {
        if (e.disabled || e.disable || e.constant) continue;
        const m = matchEntryLexical(e, qLex);
        if (m.matched) hits.push(e);
    }
    return hits;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log('Usage: node scripts/bench_loresense.mjs [--offline] [--suite cases.json] [--case id] [--worldbook wb.json --chat chat.jsonl] [--sample 8] [--turns 19,31] [--threshold 0.50] [--decision-base URL --decision-key KEY --decision-model MODEL] [--skill-cache cache.json] [--build-skill --chat-base URL --chat-key KEY --chat-model MODEL] [--out report.json]');
        return;
    }

    if (args.offline && args['build-skill']) throw new Error('--offline cannot build remote Skills');
    if (args.suite && (args.worldbook || args.chat)) throw new Error('Choose --suite or --worldbook + --chat');
    if (args.chat && !args.worldbook) throw new Error('--chat requires --worldbook');
    const decisionBase = args.offline ? '' : String(args['decision-base'] || process.env.LORESENSE_DECISION_BASE || '').trim();
    const decisionKey = String(args['decision-key'] || process.env.LORESENSE_DECISION_KEY || '').trim();
    const decisionModel = String(args['decision-model'] || process.env.LORESENSE_DECISION_MODEL || '').trim();
    const threshold = Number.isFinite(Number(args.threshold)) ? Number(args.threshold) : 0.50;

    if (args.threshold !== undefined && (args.threshold === true || !Number.isFinite(Number(args.threshold)) || threshold < 0 || threshold > 1)) {
        throw new Error('--threshold must be between 0 and 1');
    }
    let entries = [];
    let cases = [];
    let datasetLabel = '';

    if (args.worldbook) {
        const wbRaw = JSON.parse(fs.readFileSync(args.worldbook, 'utf8'));
        entries = parseWorldbookJson(wbRaw, { bookId: path.basename(args.worldbook, '.json') }).entries;
        datasetLabel = `Custom Worldbook (${path.basename(args.worldbook)}, ${entries.length} entries)`;
        if (!args.chat) {
            throw new Error('When using --worldbook, please also provide --chat <sillytavern_chat.jsonl>');
        }
        const chatMsgs = loadChatJsonl(args.chat);
        const validTurns = [];
        for (let i = 1; i < chatMsgs.length; i++) {
            if (chatMsgs[i].is_user && !chatMsgs[i - 1].is_user && !chatMsgs[i + 1]?.is_user) {
                validTurns.push(i);
            }
        }
        if (!validTurns.length) throw new Error('No assistant/user message pairs found');
        let picked = [];
        if (args.turns) {
            picked = String(args.turns).split(',').map((s) => Number(s.trim()));
            if (!picked.every(t => validTurns.includes(t))) throw new Error('--turns must identify valid user turns');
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
        cases = picked.map((t) => ({
            id: `turn_${t}`,
            category: `Turn ${t}`,
            messages: [chatMsgs[t - 1], chatMsgs[t]],
            nextReply: chatMsgs[t + 1]?.mes || '',
        }));
    } else {
        const sample = JSON.parse(fs.readFileSync(args.suite || DEFAULT_SAMPLE_PATH, 'utf8'));
        const parsed = parseWorldbookJson(sample.worldbook, { bookId: 'public_sample' });
        entries = parsed.entries.map((e) => {
            const raw = sample.worldbook.entries[String(e.uid)];
            return raw?.skillMeta ? { ...e, skillMeta: raw.skillMeta } : e;
        });
        cases = sample.cases;
        datasetLabel = `${sample.name} (${entries.length} entries, ${cases.length} cases)`;
    }

    if (args.case) cases = cases.filter(c => c.id === args.case);
    if (!cases.length) throw new Error('No matching cases');
    // Optional Skill V3 cache load / build
    const skillCachePath = args['skill-cache'] ? String(args['skill-cache']) : '';
    let skillCache = skillCachePath && fs.existsSync(skillCachePath)
        ? JSON.parse(fs.readFileSync(skillCachePath, 'utf8'))
        : {};

    if (args['build-skill']) {
        const chatBase = String(args['chat-base'] || process.env.LORESENSE_CHAT_BASE || '').trim();
        const chatKey = String(args['chat-key'] || process.env.LORESENSE_CHAT_KEY || '').trim();
        const chatModel = String(args['chat-model'] || process.env.LORESENSE_CHAT_MODEL || '').trim();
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

    const activeEntries = entries.filter((e) => !e.disabled && !e.disable && !e.constant);
    const entityTerms = buildEntityTerms(activeEntries);
    const hasDecision = Boolean(decisionBase && decisionModel);

    console.log(`\n=== LoreSense Benchmark ===`);
    console.log(`Dataset: ${datasetLabel}`);
    console.log(`Mode: ${hasDecision ? `Lexical vs UnivR2 (graded, th=${threshold.toFixed(2)}, model=${decisionModel})` : 'Lexical-only (pass --decision-base / --decision-key / --decision-model to run semantic UnivR2)'}\n`);

    const report = [];
    let lexSumCnt = 0, lexSumChars = 0, lexMaxChars = 0;
    let semSumCnt = 0, semSumChars = 0, semMaxChars = 0, semValidCases = 0, semFallbackCases = 0;
    let expectedTotal = 0, expectedHitLex = 0, expectedTotalSem = 0, expectedHitSem = 0;
    let forbiddenHitLex = 0, forbiddenHitSem = 0;

    for (const c of cases) {
        const lexHits = runLexicalBaseline(activeEntries, c.messages);
        const lexChars = lexHits.reduce((a, e) => a + String(e.content || '').length, 0);
        lexSumCnt += lexHits.length;
        lexSumChars += lexChars;
        if (lexChars > lexMaxChars) lexMaxChars = lexChars;

        let semHits = [];
        let semChars = 0;
        let trace = null;
        let isDecisionValid = false;

        if (hasDecision) {
            const res = await runSemanticWorldbookSearch({
                entries: activeEntries,
                chatMessages: c.messages,
                config: {
                    mode: 'decision',
                    decisionBase,
                    decisionKeys: decisionKey,
                    decisionModel,
                    decisionV2: true,
                    singleQuestion: 'graded',
                    decisionThreshold: threshold,
                    timeoutMs: 25000,
                    bypassCache: true,
                },
            });
            semHits = res.selected || [];
            semChars = semHits.reduce((a, e) => a + String(e.entry?.content ?? e.content ?? '').length, 0);
            trace = res.trace;
            isDecisionValid = trace?.modeUsed === 'decision' && trace?.strategyUsed === 'univr2_graded' && !trace?.fallbackNote;
            if (isDecisionValid) {
                semValidCases++;
                semSumCnt += semHits.length;
                semSumChars += semChars;
                if (semChars > semMaxChars) semMaxChars = semChars;
            } else {
                semFallbackCases++;
            }
        }

        const lexIds = new Set(lexHits.map((e) => String(e.uid ?? e.id)));
        const semIds = new Set(semHits.map((e) => String(e.entry?.uid ?? e.uid ?? e.id)));

        let evalNote = '';
        if (Array.isArray(c.expectedIds)) {
            expectedTotal += c.expectedIds.length;
            const lh = c.expectedIds.filter((id) => lexIds.has(String(id))).length;
            const sh = c.expectedIds.filter((id) => semIds.has(String(id))).length;
            expectedHitLex += lh;
            const lf = (c.forbiddenIds || []).filter((id) => lexIds.has(String(id))).length;
            const sf = (c.forbiddenIds || []).filter((id) => semIds.has(String(id))).length;
            forbiddenHitLex += lf;
            if (isDecisionValid) {
                expectedTotalSem += c.expectedIds.length;
                expectedHitSem += sh;
                forbiddenHitSem += sf;
            }
            evalNote = hasDecision
                ? (isDecisionValid
                    ? ` | Expect: Lex ${lh}/${c.expectedIds.length}(trap ${lf}) -> UnivR2 ${sh}/${c.expectedIds.length}(trap ${sf})`
                    : ` | Expect: Lex ${lh}/${c.expectedIds.length}(trap ${lf}) -> EXCLUDED(${trace?.strategyUsed || trace?.modeUsed})`)
                : ` | Expect: Lex ${lh}/${c.expectedIds.length}(trap ${lf})`;
        } else if (c.nextReply) {
            const nextEnts = countEntities(c.nextReply, entityTerms).slice(0, 6);
            evalNote = ` | NextReplyTop: ${nextEnts.map((x) => `${x.canonical}(${x.count})`).join(', ') || '-'}`;
        }

        const semStr = hasDecision
            ? (isDecisionValid
                ? ` | UnivR2(win=${trace?.semWindowSize ?? '?'}): ${semHits.length}条/${semChars}c [${semHits.slice(0, 5).map((e) => `${e.title}(${(e.score || 0).toFixed(2)})`).join(', ')}]`
                : ` | NON-UNIVR2(${trace?.strategyUsed || trace?.modeUsed || 'unknown'}): ${trace?.fallbackNote || 'strategy downgraded'}`)
            : '';
        console.log(`[${c.id}] (${c.category}) Lex: ${lexHits.length}条/${lexChars}c${semStr}${evalNote}`);

        report.push({
            id: c.id,
            category: c.category,
            ...(Array.isArray(c.expectedIds) ? { expectedIds: c.expectedIds, forbiddenIds: c.forbiddenIds || [] } : {}),
            lexical: { count: lexHits.length, chars: lexChars, ids: [...lexIds] },
            semantic: hasDecision ? { validDecision: isDecisionValid, strategyUsed: trace?.strategyUsed || null, fallbackNote: trace?.fallbackNote || null, semWindowSize: trace?.semWindowSize ?? null, count: semHits.length, chars: semChars, selected: semHits.map((e) => ({ uid: e.entry?.uid ?? e.uid, title: e.title, score: e.score })), modeUsed: trace?.modeUsed } : null,
        });
    }

    const n = Math.max(1, cases.length);
    console.log('\n=== SUMMARY ===');
    console.log(`Lexical Baseline : avg ${(lexSumCnt / n).toFixed(2)} 条 / ${Math.round(lexSumChars / n)} 字 (max ${lexMaxChars} 字)`);
    if (hasDecision) {
        if (semValidCases > 0) {
            console.log(`UnivR2 (th=${threshold.toFixed(2)}) : avg ${(semSumCnt / semValidCases).toFixed(2)} 条 / ${Math.round(semSumChars / semValidCases)} 字 (max ${semMaxChars} 字) [valid ${semValidCases}/${cases.length}, fallback ${semFallbackCases}]`);
        } else {
            console.log(`UnivR2 (th=${threshold.toFixed(2)}) : NO VALID DECISION RESULTS (all ${semFallbackCases}/${cases.length} cases fell back)`);
        }
    }
    if (expectedTotal > 0) {
        console.log(`Expected Recall  : Lexical ${expectedHitLex}/${expectedTotal} (traps hit: ${forbiddenHitLex})` +
            (hasDecision ? (semValidCases > 0 ? ` | UnivR2 ${expectedHitSem}/${expectedTotalSem} (traps hit: ${forbiddenHitSem}, fallback excluded: ${semFallbackCases})` : ` | UnivR2 N/A (all fallback)`) : ''));
    }

    if (args.out) {
        fs.writeFileSync(String(args.out), JSON.stringify({ dataset: datasetLabel, threshold, model: hasDecision ? decisionModel : null, semValidCases, semFallbackCases, report }, null, 2));
        console.log(`Detailed report written to ${args.out}`);
    }
    if (hasDecision && semFallbackCases > 0) {
        console.error(`[bench_loresense] WARNING: ${semFallbackCases}/${cases.length} case(s) fell back from decision mode and were excluded from UnivR2 metrics.`);
        process.exitCode = 2;
    }
}

main().catch((err) => {
    console.error('[bench_loresense] Error:', err?.message || err);
    process.exit(1);
});
