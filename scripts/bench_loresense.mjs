#!/usr/bin/env node
import { menu } from './bench_menu.mjs';
import { selectAgentic } from './bench_agentic.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWorldbookJson, matchEntryLexical, isExternalIndexedEntry } from '../extension/st-tree-lore/engine/loresense/worldbook_adapter.js';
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

async function main() {
    const args = process.argv.includes('--menu') ? await menu() : parseArgs(process.argv.slice(2));
    if (!args) return;
    if (args.compare && args.offline) throw new Error('三方对比需要两个模型，不能与离线模式同时使用');
    if (args.help) {
        console.log('用法：node scripts/bench_loresense.mjs [--menu | --offline | --compare --agent-base URL --agent-model MODEL --agent-key KEY] [--suite cases.json] [--case id] [--worldbook wb.json --chat chat.jsonl] [--sample 8] [--turns 19,31] [--threshold 0.50] [--decision-base URL --decision-key KEY --decision-model MODEL] [--skill-cache cache.json] [--build-skill --chat-base URL --chat-key KEY --chat-model MODEL] [--out report.json]');
        return;
    }

    if (args.offline && args['build-skill']) throw new Error('--offline cannot build remote Skills');
    if (args.suite && (args.worldbook || args.chat)) throw new Error('Choose --suite or --worldbook + --chat');
    if (args.chat && !args.worldbook) throw new Error('--chat requires --worldbook');
    const get = (option, env) => String(args[option] ?? process.env['LORESENSE_' + env] ?? '').trim();
    const agent = {base:get('agent-base','AGENT_BASE'), model:get('agent-model','AGENT_MODEL'), key:get('agent-key','AGENT_KEY')};
    const decisionBase = args.offline ? '' : get('decision-base','DECISION_BASE');
    const decisionKey = get('decision-key','DECISION_KEY');
    const decisionModel = get('decision-model','DECISION_MODEL');
    const threshold = Number.isFinite(Number(args.threshold)) ? Number(args.threshold) : 0.50;

    if (args.threshold !== undefined && (args.threshold === true || !Number.isFinite(Number(args.threshold)) || threshold < 0 || threshold > 1)) {
        throw new Error('--threshold must be between 0 and 1');
    }
    const hasDecision = Boolean(decisionBase && decisionModel);
    if (args.compare && !(hasDecision && agent.base && agent.model)) throw new Error('请填写聊天模型和评分模型各自的地址及名称');
    if (args.sample !== undefined && (!Number.isInteger(+args.sample) || +args.sample < 1)) throw new Error('抽样轮数必须为正整数');
    let entries = [];
    let cases = [];
    let datasetLabel = '';

    if (args.worldbook) {
        const wbRaw = JSON.parse(fs.readFileSync(args.worldbook, 'utf8'));
        entries = parseWorldbookJson(wbRaw, { bookId: path.basename(args.worldbook, '.json') }).entries;
        datasetLabel = `自选世界书 (${path.basename(args.worldbook)}, ${entries.length} 条)`;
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
        if (!validTurns.length) throw new Error('没找到相邻的角色回复和用户输入');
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
        }));
    } else {
        const sample = JSON.parse(fs.readFileSync(args.suite || DEFAULT_SAMPLE_PATH, 'utf8'));
        const parsed = parseWorldbookJson(sample.worldbook, { bookId: 'public_sample' });
        entries = parsed.entries.map((e) => {
            const raw = sample.worldbook.entries[String(e.uid)];
            return raw?.skillMeta ? { ...e, skillMeta: raw.skillMeta } : e;
        });
        cases = sample.cases;
        datasetLabel = `${sample.name} (${entries.length} 条，${cases.length} 个场景)`;
    }

    if (args.case) cases = cases.filter(c => c.id === args.case);
    if (!cases.length) throw new Error('找不到这个场景，请检查编号');
    for (const c of cases) {
        if (![1, 2].includes(c.messages?.length) || (c.messages.length === 2 && c.messages[0].is_user) ||
            !c.messages.at(-1).is_user ||
            c.messages.some(m => typeof m.mes !== 'string' || !m.mes.trim())) {
            throw new Error(c.id + ' 需要本轮用户输入，可附上一条角色回复');
        }
    }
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

    // Compare selection alone, without random omission, group limits or prior-turn state.
    const active = entries.filter(e => !e.disabled && !e.disable && !e.constant && !isExternalIndexedEntry(e))
        .map(e => ({...e, probability: 100, delay: 0, group: ''}));
    if (!active.length) throw new Error('没有可供选择的条目');
    const names = { lexical: '关键词', agentic: 'Agentic', semantic: 'LoreSense' };
    const methods = ['lexical', ...(args.compare ? ['agentic'] : []), ...(hasDecision ? ['semantic'] : [])];
    const report = [];
    console.log(datasetLabel, '共', cases.length, '轮，比较', methods.map(m => names[m]).join(' / '));
    for (const c of cases) {
        const { qLex } = buildRpQuery(c.messages, {scanDepth:2});
        const pool = active.filter(e => !matchEntryLexical(e, qLex).excluded);
        const expected = c.expectedIds?.map(String);
        const forbidden = (c.forbiddenIds || []).map(String);
        const row = {id:c.id, category:c.category, candidates:pool.length, expectedIds:expected, forbiddenIds:forbidden};
        console.log('\n' + c.id, c.category, '可选', pool.length, '条');
        for (const method of methods) {
            const start = Date.now();
            let hits, meta = {};
            try {
                if (!pool.length) throw new Error('没有可选条目');
                if (method === 'lexical') hits = pool.filter(e => matchEntryLexical(e, qLex).matched);
                if (method === 'agentic') hits = await selectAgentic(pool, c.messages, agent);
                if (method === 'semantic') {
                    const res = await runSemanticWorldbookSearch({
                        entries:pool, chatMessages:c.messages,
                        config:{mode:'decision', decisionBase, decisionKeys:decisionKey, decisionModel,
                            decisionV2:true, singleQuestion:'graded', decisionThreshold:threshold,
                            timeoutMs:25000, bypassCache:true, scanDepth:2}
                    });
                    const trace = res.trace;
                    meta = {modeUsed:trace?.modeUsed, strategyUsed:trace?.strategyUsed, semWindowSize:trace?.semWindowSize,
                        validDecision:trace?.modeUsed === 'decision' && trace?.strategyUsed === 'univr2_graded' && !trace?.fallbackNote};
                    if (!meta.validDecision) throw new Error('评分未成功或改用了其他方式');
                    hits = res.selected;
                }
                const selected = hits.map(h => ({uid:String((h.entry || h).uid), title:(h.entry || h).title, score:h.score}));
                const ids = selected.map(h => h.uid);
                const chars = hits.reduce((sum,h) => sum + String((h.entry || h).content || '').length, 0);
                const missed = expected?.filter(id => !ids.includes(id));
                const wrong = forbidden.filter(id => ids.includes(id));
                row[method] = {...meta, valid:true, count:ids.length, chars, ids, selected, missed, wrong, ms:Date.now()-start};
                const describe = list => list.map(id => pool.find(e => String(e.uid) === id)?.title || id).join('、') || '无';
                const labels = expected ? '，找回 ' + (expected.length-missed.length) + '/' + expected.length +
                    '，漏选 ' + describe(missed) + '，误选 ' + describe(wrong) : '';
                console.log(names[method] + '：' + ids.length + ' 条，' + chars + ' 字符' + labels + (expected ? '' : '，选中 ' + describe(ids)));
            } catch (err) {
                const error = err instanceof SyntaxError ? '服务返回格式错误' : err.message;
                row[method] = {...meta, valid:false, error, ms:Date.now()-start};
                console.log(names[method] + '：' + error);
            }
        }
        row.included = methods.every(m => row[m].valid);
        report.push(row);
    }
    const good = report.filter(r => r.included);
    const n = good.length;
    const summary = {};
    console.log('\n共同完成 ' + n + '/' + report.length + ' 轮，未完成的轮次不参与任何一方的汇总。');
    if (!good.some(r => r.expectedIds)) console.log('没有可用标注，不计算找回率。');
    for (const m of methods) {
        if (!n) break;
        const sum = fn => good.reduce((total,r) => total + fn(r), 0);
        const total = sum(r => r.expectedIds?.length || 0);
        const found = total - sum(r => r[m].missed?.length || 0);
        const wrong = sum(r => r[m].wrong.length);
        const avgCount = +(sum(r => r[m].count)/n).toFixed(2);
        const avgChars = Math.round(sum(r => r[m].chars)/n);
        summary[m] = {rounds:n, total, found, wrong, avgCount, avgChars};
        console.log(names[m] + '：' + (total ? '找回 ' + found + '/' + total + '，误选 ' + wrong + ' 次，' : '') +
            '平均 ' + avgCount + ' 条，' + avgChars + ' 字符');
    }
    const semValidCases = report.filter(r => r.semantic?.validDecision).length;
    if (args.out) {
        fs.writeFileSync(String(args.out), JSON.stringify({dataset:datasetLabel, threshold, model:hasDecision ? decisionModel : null,
            agentModel:args.compare ? agent.model : null, semValidCases, semFallbackCases:hasDecision ? cases.length-semValidCases : 0,
            summary, report}, null, 2));
        console.log('详细结果已保存到 ' + args.out);
    }
    if (n !== report.length) process.exitCode = 2;
}

await main().catch(err => {
    console.error('测试停止：', err.message);
    process.exitCode = 1;
});
