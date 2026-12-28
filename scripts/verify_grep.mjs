import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTreeAgent } from '../src/tree_agent.js';
import { createBrowserTreeAgent } from '../extension/st-tree-lore/engine/tree_agent.js';
import { buildCharacterTimeline, runDecisionPoolSearch } from '../extension/st-tree-lore/engine/retrieval.js';

const config = { aliases: [['禾风', '青鸟']], spoiler_gate: { hard_cap: 4 } };
const texts = [
  '青鸟前来。\n清晨。\n青鸟离开。\n又过了一周。\n据目击者说，青鸟看见了极光。\n仍待核查。',
  '绿光，极光  消失。\nbonjour',
  '青鸟独行。',
  '绿光消失。\n普通行一。\n绿光再现。\n普通行二。\n普通行三。\n普通行四。\n远处出现星尘证言。',
  '青鸟 隐藏词',
];
const scenes = texts.map((text, i) => ({ node_id: String(i), order: i + 1, title: '标题词', tone_tags: ['winter'] }));
const indexData = { arcs: [{ arc_id: '1', title: '记录', category: '档案', scenes }] };
const textsData = Object.fromEntries(texts.map((text, i) => [i, { text, arc_id: '1' }]));
const dir = mkdtempSync(join(tmpdir(), 'lorecodex-grep-'));
const savedFetch = globalThis.fetch;
try {
  writeFileSync(join(dir, 'tree_index.json'), JSON.stringify(indexData));
  writeFileSync(join(dir, 'tree_texts.json'), JSON.stringify(textsData));
  const node = createTreeAgent({ corpusId: 'test', corpusDir: dir, corpusConfig: config });
  const browser = createBrowserTreeAgent({ id: 'test', config, indexData, textsData });
  for (const { grepScenes: grep, search } of [browser, node]) {
    const strict = { match_mode: 'strict' }, literal = { match_mode: 'literal' };
    const q = '禾风 极光 不存在';
    const legacy = grep('青鸟', { focusSnippet: false }).hits;
    assert.deepEqual(grep('青鸟').hits, legacy);
    assert.equal(grep('禾风 青鸟').hits[0].snippet, legacy[0].snippet, 'two aliases are not independent evidence');
    const wide = grep(q);
    assert.equal(wide.match_mode, 'discover');
    assert.equal(wide.total, 3);
    assert.equal(wide.fallback, true);
    const first = wide.hits.find(h => h.node_id === '0');
    assert.deepEqual(first.matched_groups, ['禾风', '极光']);
    assert.deepEqual(first.missing_groups, ['不存在']);
    assert.match(first.snippet, /据目击者说，青鸟看见了极光。/);
    assert.match(first.snippet, /又过了一周。/, 'short earlier hits must not clip later co-occurring context');
    assert.match(first.snippet, /仍待核查。/, 'complete context lines must not be hard-sliced');
    const separated = grep('绿光 星尘');
    assert.equal(separated.total, 1);
    assert.match(separated.hits[0].snippet, /绿光/);
    assert.match(separated.hits[0].snippet, /星尘证言/, 'distant second group must still appear in snippet');
    assert.equal(grep('禾风 极光').total, 1);
    assert.equal(grep('禾风 极光', strict).total, 0);
    assert.equal(grep('青鸟 极光', strict).total, 1);
    assert.equal(grep('青鸟 极光', literal).total, 0);
    assert.equal(grep('绿光，极光  消失。', literal).total, 1);
    assert.equal(grep('绿光，极光 消失。', literal).total, 0);
    assert.equal(grep('标题词', literal).total, 0);
    assert.ok(grep('标题词').total);
    assert.equal(grep('青鸟 隐藏词', strict).total, 0);
    assert.equal(grep('极光', { ...strict, maxOrder: 1 }).total, 1);
    for (const f of [{ category: '其他' }, { tone: 'summer' }]) assert.equal(grep(q, f).total, 0);
    assert.equal(grep('青鸟 绿光', strict).fallback, false);
    assert.equal(grep('青鸟 绿光', strict).total, 0);
    assert.equal(grep('青鸟 绿光').total, 4);
    assert.equal(grep('，、 ', strict).total, 0);
    assert.deepEqual(grep(q, 1).hits, wide.hits.slice(0, 1));
    assert.deepEqual(grep(q, { offset: 1, limit: 1 }).hits, wide.hits.slice(1, 2));
    const beyond = grep(q, { offset: 20 });
    assert.equal(beyond.total, 3);
    assert.equal(beyond.fallback, true);
    assert.deepEqual(beyond.hits, []);
    let receipts;
    globalThis.fetch = async (_, init) => {
      const { messages, tools } = JSON.parse(init.body);
      assert.ok(tools.find(t => t.function.name === 'grep_scenes').function.parameters.properties.match_mode);
      receipts = messages.filter(m => m.role === 'tool').map(m => m.content);
      const message = receipts.length ? { role: 'assistant', content: '{"skip":true}' } : {
        role: 'assistant', tool_calls: [{ query: q }, { query: '青鸟 绿光', ...strict }].map((args, i) =>
          ({ id: String(i), type: 'function', function: { name: 'grep_scenes', arguments: JSON.stringify(args) } })),
      };
      return new Response(JSON.stringify({ choices: [{ message }] }));
    };
    await search({ query: '极光', disableMemoryWrite: true }, { chatBase: 'https://mock.invalid/v1', chatKey: 'mock', chatModel: 'mock', llmStream: false });
    assert.match(receipts[0], /无全词同幕.*部分匹配/);
    assert.match(receipts[0], /中:禾风、极光 缺:不存在/);
    assert.match(receipts[0], /据目击者说，青鸟看见了极光。/);
    assert.doesNotMatch(receipts[0], /客串/);
    assert.match(receipts[1], /strict.*零命中/);

    const scoped = { query: '青鸟', timeline: { from: 2, to: 3 }, maxOrder: 0, disableMemoryWrite: true };
    const api = { chatBase: 'https://mock.invalid/v1', chatKey: 'mock', llmStream: false };
    const local = await search({ ...scoped, query: '继续', recentChat: [{ text: '青鸟' }] }, {});
    assert.deepEqual(local.scenes.map(s => s.node_id), ['2'], 'use previous turn inside manual timeline');
    assert.equal((await search({ ...scoped, maxOrder: 2 }, {})).max_order, 2);
    assert.equal((await search({ ...scoped, timeline: { from: 1, to: 105 } }, {})).max_order, 4);
    await assert.rejects(search({ ...scoped, maxOrder: 1 }, {}), /防剧透/);
    await assert.rejects(search({ ...scoped, timeline: { from: 4, to: 3 } }, {}), /时间线/);
    await assert.rejects(search({ ...scoped, retrievalMode: 'low-cost' }, {}), /Decision API Key/);
    await assert.rejects(search({ ...scoped, retrievalMode: 'low-cost' }, api), /Decision API Key/);
    let selected = ['0', '2', '3', '4'];
    globalThis.fetch = async (_, init) => {
      const body = JSON.parse(init.body);
      if (body.questions) {
        assert.doesNotMatch(init.body, /前来|隐藏词|星尘证言/);
        const qs = body.questions;
        const shot = Object.values(qs)[0]?.type;
        const answers = {};
        if (shot === 'noul') {
          for (const k of Object.keys(qs)) answers[k] = { noul: 0.95 };
        } else {
          const state = String(body.state || body.input || '');
          for (const [k, qDef] of Object.entries(qs)) {
            const idx = String(qDef?.instructions || '');
            const line = state.split('\n').find((l) => l.startsWith(idx + ' ')) || '';
            answers[k] = { score: /青鸟独行/.test(line) ? 3 : 0 };
          }
        }
        return Response.json({ answers, usage: { input_tokens: 10 } });
      }
      const { messages, tools, tool_choice } = body;
      assert.match(messages[0].content, /手动时间线 · 序 2–3/);
      assert.doesNotMatch(init.body, /前来|隐藏词|星尘证言/);
      const results = messages.filter(m => m.role === 'tool');
      if (tools && !results.length) assert.equal(tool_choice, 'required');
      if (results.length) {
        assert.match(results[0].content, /青鸟独行/);
        assert.match(results[1].content, /blocked/);
      }
      const message = tools && !results.length ? {
        role: 'assistant', tool_calls: [['grep_scenes', { query: '青鸟' }], ['read_scene', { scene_node_ids: ['0', '2', '3'] }]]
          .map(([name, args], i) => ({ id: String(i), type: 'function', function: { name, arguments: JSON.stringify(args) } })),
      } : { role: 'assistant', content: JSON.stringify({ skip: false, selected_nodes: selected, scene_node_ids: selected, guide: '' }) };
      return Response.json({ choices: [{ message }] });
    };
    const agentRes = await search({ ...scoped, retrievalMode: 'agent' }, api);
    assert.equal(agentRes.min_order, 2);
    assert.equal(agentRes.max_order, 3);
    assert.deepEqual(agentRes.scenes.map(s => s.node_id), ['2']);
    assert.ok(agentRes.turns > 0);
    const lowCostRes = await search({ ...scoped, retrievalMode: 'low-cost' }, { decisionKeys: 'mock', decisionBase: 'https://mock.invalid/decision', decisionModel: 'drex-max-v2' });
    assert.equal(lowCostRes.min_order, 2);
    assert.equal(lowCostRes.max_order, 3);
    assert.deepEqual(lowCostRes.scenes.map(s => s.node_id), ['2']);
    assert.equal(lowCostRes.turns, 2);
    selected = [];
    const empty = await search(scoped, api);
    assert.equal(empty.skip, true);
    assert.deepEqual(empty.scenes, []);
    assert.deepEqual(empty.outlines, []);
  }
  const french = node.grepScenes('法语 极光');
  assert.equal(french.total, 1);
  assert.deepEqual(french.hits[0].matched_groups, ['法语', '极光']);
  assert.match(french.hits[0].snippet, /bonjour/);
  const longSummary = '前半段铺垫：'.repeat(12) + '后半段关键证言FT33799记忆重写';
  const tl = buildCharacterTimeline('禾风', [{
    arc: { arc_id: 'a1', title: '卷1', characters: ['青鸟'] },
    scenes: [{ node_id: 's1', title: '幕1', summary: longSummary }],
  }], { aliases: config.aliases, maxChars: 32000 });
  assert.match(tl.text, /后半段关键证言FT33799记忆重写/, 'timeline must not hard-clip to 60 chars when under maxChars budget');

  // Regression 1: 16,000+ char single unwrapped line must extract complete evidence sentence, not dump 16k chars.
  const hugeLine = '背景铺垫内容。'.repeat(1200) + '这里是核心原句：现实发生了某种修正现象。' + '后续无关段落。'.repeat(1200);
  const hugeDir = mkdtempSync(join(tmpdir(), 'lorecodex-huge-'));
  try {
    const hIdx = { arcs: [{ arc_id: 'h1', title: '超长段', scenes: [{ node_id: 'h_0', order: 1, title: '长段' }] }] };
    const hTxt = { h_0: { text: hugeLine, arc_id: 'h1' } };
    writeFileSync(join(hugeDir, 'tree_index.json'), JSON.stringify(hIdx));
    writeFileSync(join(hugeDir, 'tree_texts.json'), JSON.stringify(hTxt));
    const hNode = createTreeAgent({ corpusId: 'huge', corpusDir: hugeDir, corpusConfig: {} });
    const hBrowser = createBrowserTreeAgent({ id: 'huge', config: {}, indexData: hIdx, textsData: hTxt });
    for (const ag of [hBrowser, hNode]) {
      const r = ag.grepScenes('这里是核心原句：现实发生了某种修正现象。', { match_mode: 'literal' });
      assert.equal(r.total, 1);
      assert.match(r.hits[0].snippet, /这里是核心原句：现实发生了某种修正现象。/);
      assert.ok(r.hits[0].snippet.length < 600, `huge unwrapped line leaked ${r.hits[0].snippet.length} chars`);
    }
  } finally {
    rmSync(hugeDir, { recursive: true, force: true });
  }

  // Regression 2: extraSceneIds must fill only remaining Shot 2 slots and never evict Shot 1 hits.
  const twoArcs = [
    { arc: { arc_id: '10', title: 'Shot1命中卷', characters: ['甲'] }, scenes: [{ node_id: 's_shot1', title: '主线正答', summary: '核心答案' }] },
    { arc: { arc_id: '20', title: '补搜卷', characters: ['乙'] }, scenes: [{ node_id: 's_rescue', title: '补搜幕', summary: '补充线索' }] },
  ];
  for (const [budget, expectIds] of [[1, ['s_shot1']], [2, ['s_shot1', 's_rescue']]]) {
    let shot2State = '';
    globalThis.fetch = async (_, init) => {
      const body = JSON.parse(init.body);
      const qs = body.questions || {};
      const shot = Object.values(qs)[0]?.type;
      if (shot === 'score') shot2State = String(body.state || body.input || '');
      const answers = {};
      for (const k of Object.keys(qs)) answers[k] = shot === 'noul' ? { noul: k === 'a_10' ? 0.95 : 0.01 } : { score: 1.5 };
      return new Response(JSON.stringify({ answers, usage: { input_tokens: 10 } }));
    };
    const dec = await runDecisionPoolSearch('核心答案', twoArcs, {
      decisionKeys: 'mock', decisionBase: 'https://console.nace.ai/v1/systemone', decisionModel: 'drex-max-v2',
      extraSceneIds: ['s_rescue'], retrievalLimits: { shot2Budget: budget },
    });
    assert.deepEqual(dec.candidates.map((c) => c.node_id).sort(), [...expectIds].sort(), `shot2Budget=${budget} must preserve Shot 1 before rescue`);
    assert.match(shot2State, /主线正答/);
  }

  // Regression 3: repeated get_character_timeline calls for same alias group within one search are deduplicated.
  const tlBrowser = createBrowserTreeAgent({
    id: 'tl-dedup', config,
    indexData: { arcs: [{ arc_id: '1', title: '记录', characters: ['青鸟'], scenes: [{ node_id: '0', order: 1, title: '幕1', summary: '青鸟登场' }] }] },
    textsData: { '0': { text: '青鸟前来。', arc_id: '1' } },
  });
  let tlReceipts = [];
  globalThis.fetch = async (_, init) => {
    const { messages } = JSON.parse(init.body);
    tlReceipts = messages.filter((m) => m.role === 'tool').map((m) => m.content);
    const message = tlReceipts.length ? { role: 'assistant', content: '{"skip":true}' } : {
      role: 'assistant',
      tool_calls: ['禾风', '青鸟'].map((character, i) => ({
        id: String(i), type: 'function', function: { name: 'get_character_timeline', arguments: JSON.stringify({ character }) },
      })),
    };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  };
  await tlBrowser.search({ query: '青鸟', disableMemoryWrite: true }, { chatBase: 'https://mock.invalid/v1', chatKey: 'mock', chatModel: 'mock', llmStream: false });
  assert.equal(tlReceipts.length, 2);
  assert.match(tlReceipts[0], /人物全量时间线: 禾风/);
  assert.match(tlReceipts[1], /同别名组.*无需重复拉取/);

  // Regression 4: 40-hit workbench page where hit term sits past char 260 must retain the hit term in 40/40 snippets.
  const pageDir = mkdtempSync(join(tmpdir(), 'lorecodex-page40-'));
  try {
    const pScenes = [];
    const pTexts = {};
    for (let i = 0; i < 40; i++) {
      const nid = `p_${i}`;
      pScenes.push({ node_id: nid, order: i + 1, title: `幕${i}` });
      pTexts[nid] = { arc_id: 'pa', text: '前文长句铺垫内容。'.repeat(30) + `关键证词ALPHA_${i}在此出现。` + '尾句。' };
    }
    const pIdx = { arcs: [{ arc_id: 'pa', title: '长页测试', scenes: pScenes }] };
    writeFileSync(join(pageDir, 'tree_index.json'), JSON.stringify(pIdx));
    writeFileSync(join(pageDir, 'tree_texts.json'), JSON.stringify(pTexts));
    const pNode = createTreeAgent({ corpusId: 'p40', corpusDir: pageDir, corpusConfig: {} });
    const pBrowser = createBrowserTreeAgent({ id: 'p40', config: {}, indexData: pIdx, textsData: pTexts });
    for (const ag of [pBrowser, pNode]) {
      const r40 = ag.grepScenes('关键证词ALPHA', { limit: 40 });
      assert.equal(r40.hits.length, 40);
      const kept = r40.hits.filter((h) => h.snippet.includes('关键证词ALPHA')).length;
      assert.equal(kept, 40, `expected 40/40 snippets to retain hit term, got ${kept}/40`);
    }
  } finally {
    rmSync(pageDir, { recursive: true, force: true });
  }

  // Regression 5: dual-character additive rescue (250 + 250 scenes) must strictly cap extraSceneIds at 300.
  const capArcs = [];
  const capTexts = {};
  for (let a = 0; a < 2; a++) {
    const scenesA = [];
    const scenesB = [];
    for (let s = 0; s < 125; s++) {
      const idA = `a${a}_${s}`, idB = `b${a}_${s}`;
      scenesA.push({ node_id: idA, title: `甲幕${idA}`, summary: '阿甲出场' });
      scenesB.push({ node_id: idB, title: `乙幕${idB}`, summary: '阿乙出场' });
      capTexts[idA] = { arc_id: `arcA_${a}`, text: '阿甲' };
      capTexts[idB] = { arc_id: `arcB_${a}`, text: '阿乙' };
    }
    capArcs.push({ arc_id: `arcA_${a}`, title: `甲卷${a}`, characters: ['阿甲'], scenes: scenesA });
    capArcs.push({ arc_id: `arcB_${a}`, title: `乙卷${a}`, characters: ['阿乙'], scenes: scenesB });
  }
  const scenesC = [];
  for (let s = 0; s < 10; s++) {
    const idC = `c_${s}`;
    scenesC.push({ node_id: idC, title: `丙幕${idC}`, summary: '无关背景' });
    capTexts[idC] = { arc_id: 'arcC', text: '丙' };
  }
  capArcs.push({ arc_id: 'arcC', title: '丙卷', characters: ['阿丙'], scenes: scenesC });
  const capAgent = createBrowserTreeAgent({ id: 'cap300', config: {}, indexData: { arcs: capArcs }, textsData: capTexts });
  let shot2Count = 0;
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(init.body);
    const qs = body.questions || {};
    const shot = Object.values(qs)[0]?.type;
    if (shot === 'score') shot2Count += Object.keys(qs).length;
    const answers = {};
    for (const k of Object.keys(qs)) answers[k] = shot === 'noul' ? { noul: k === 'a_arcC' ? 0.9 : 0.01 } : { score: 1.0 };
    return new Response(JSON.stringify({ answers, usage: { input_tokens: 10 } }));
  };
  await capAgent.crossfireSearch('阿甲和阿乙的秘密', {
    fastEngine: 'decision', decisionBase: 'https://console.nace.ai/v1/systemone', decisionModel: 'drex-max-v2', decisionKeys: 'mock',
  });
  assert.equal(shot2Count, 310, `expected 10 (Shot 1 arcC) + 300 (strict rescue cap) = 310, got ${shot2Count}`);

  console.log('PASS grep: browser + Node, scoped matches, pagination, snippets, huge-line, page40-hit-retention, Shot2-priority, cap300, timeline-dedup and language regex');
} finally {
  globalThis.fetch = savedFetch;
  rmSync(dir, { recursive: true, force: true });
}
