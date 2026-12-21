import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { draftWriter, openBatchResearchQueue, openResearchJob } from '../extension/st-tree-lore/canon_jobs.js';
import { newResearch, researchBudget, researchCost } from '../extension/st-tree-lore/engine/canon_research.js';
import { auditCanonCardLocally, createWikiReader, canonPage, visibleWikiPages, verifyCanonProfile } from '../extension/st-tree-lore/engine/role_wiki.js';
import { createBrowserTreeAgent } from '../extension/st-tree-lore/engine/tree_agent.js';

const { createTreeAgent } = createRequire(import.meta.url)('../src/tree_agent.js');

function toolReply(calls, content = '') {
  return new Response(JSON.stringify({
    choices: [{
      message: {
        content,
        ...(calls.length ? { tool_calls: calls.map((c, i) => ({ id: 'tc_' + i, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}),
      },
    }],
    usage: { prompt_tokens: 180, completion_tokens: 50 },
  }), { headers: { 'content-type': 'application/json' } });
}

async function testBatchQueue() {
  let record, state, queue;
  const started = [], completed = [];
  const job = {
    async start(name, options) {
      started.push(name);
      assert.equal(options.turns, 8);
      if (name === 'B') throw new Error('request failed');
      if (name === 'E' && started.length === 5) {
        assert.equal(await open(), queue);
        queue.pause();
      }
      state = { name, facts: [{ section: '身份与来历' }, { section: '原初记忆' }] };
    },
    pause() {},
    getState: () => state,
  };
  const open = () => openBatchResearchQueue({
    key: 'batch', job,
    load: async (_, fallback) => structuredClone(record || fallback),
    save: async (_, next, { expectedRevision }) => {
      assert.equal(expectedRevision, record?.revision || 0);
      record = structuredClone(next);
      return true;
    },
    onComplete: ({ name }) => {
      if (name === 'F') throw new Error('draft failed');
      completed.push(name);
    },
  });
  queue = await open();
  assert.equal(await queue.enqueue(' A ,a，B\n C, ,<bad>,{bad}'), 3);
  assert.equal(await queue.enqueue(['a', '', 'x'.repeat(49), 'bad\nname']), 0);
  await queue.start({ turns: 8 });
  const statuses = () => queue.getState().items.map(i => i.status);
  assert.deepEqual(statuses(), ['done', 'failed', 'done']);
  assert.equal(queue.getState().items[1].error, 'request failed');
  assert.deepEqual(completed, ['A', 'C']);
  await queue.clearDone();
  await queue.enqueue(['D', 'E', 'F', 'G']);
  await queue.start();
  assert.deepEqual(statuses(), ['done', 'pending', 'pending', 'pending']);
  queue = await open();
  await queue.start();
  assert.deepEqual(started.slice(3), ['D', 'E', 'E', 'F', 'G']);
  assert.deepEqual(statuses(), ['done', 'done', 'failed', 'done']);
  assert.equal(queue.getState().items[2].error, 'draft failed');
  let history;
  const off = queue.subscribe(q => { history = q.items[0]; });
  off();
  await queue.enqueue('D');
  await queue.remove('D', history);
  assert.deepEqual(statuses(), ['done', 'failed', 'done', 'pending']);
}

export async function testCanonResearch() {
  await testBatchQueue();
  const mixed = {
    name: '旅人', card: '## 性格与底色\n谨慎\n## 关系\n已与同伴订婚',
    facts: [
      { section: '身份与来历', text: '初到港口', quote: '旅人刚刚抵达港口', node_id: 'early', order: 2 },
      { section: '原初记忆', text: '得知密令', quote: '旅人拆开密封信件', node_id: 'late', order: 20 },
    ],
  };
  const visible = maxOrder => visibleWikiPages({ pages: [], canon: [mixed] }, maxOrder);
  const full = canonPage(mixed);
  assert.equal(canonPage(mixed, { maxOrder: 1 }), null);
  assert.equal(visible(1).size, 0);
  const slice = visible(5).get(full.id);
  assert.deepEqual(slice, canonPage(mixed, { maxOrder: 5 }));
  assert.equal(slice.sliced, true);
  assert.equal(slice.slicedOrder, 5);
  assert.equal(slice.hiddenFactCount, 1);
  assert.equal(slice.order, 2);
  assert.match(slice.body, /^> 【阶段认知边界 .*序 <= 5.*已隐藏 1 条后期事实/);
  assert(slice.body.includes('初到港口') && slice.body.includes('旅人刚刚抵达港口'));
  assert.doesNotMatch(slice.body, /得知密令|密封信件|late|订婚|谨慎/);
  assert.equal(full.body, mixed.card);
  assert.equal(full.sliced, false);
  assert.equal(full.hiddenFactCount, 0);
  assert.equal(full.order, 20);
  for (const limit of [20, 25, null, 0]) assert.deepEqual(visible(limit).get(full.id), full);
  assert.equal(canonPage({ ...mixed, facts: [], card: '' }, { maxOrder: 5 }), null);
  assert.equal(canonPage({ ...mixed, facts: [{ ...mixed.facts[0], order: null }] }, { maxOrder: 1 }).order, null);

  const modes = ['update', 'create', 'deep'];
  assert.equal(researchBudget({ mode: 'create' }).auditLimit, 2);
  assert.throws(() => researchBudget({ mode: 'create', auditLimit: 0 }));
  assert.deepEqual(modes.map(mode => researchBudget({ mode }).turns), [12, 32, 64]);
  assert.throws(() => researchBudget({ mode: 'create', turns: 65 }));
  assert.throws(() => researchBudget({ mode: 'update', turns: 25 }));
  assert.throws(() => researchBudget({ mode: 'deep', cost: 2 }));
  assert.equal(researchBudget({ mode: 'deep', turns: 90 }).turns, 90);
  assert.equal(researchCost({ prompt: 10000, completion: 1000 }, { input: 2, output: 5 }), 0.025);

  const scenes = Array.from({ length: 12 }, (_, i) => ({
    node_id: 's' + i, title: '港口 ' + i, order: i + 1, summary: '小岚第' + i + '次返航。', characters: ['小岚'],
  }));
  const indexData = { arcs: [{ arc_id: 'a1', title: '旧港', category: '主线', characters: ['小岚'], scenes }] };
  const textsData = Object.fromEntries(scenes.map((s, i) => [s.node_id, { arc_id: 'a1', text: '小岚记得第' + i + '次返航时港口的钟声。' }]));
  const card = '## 性格与底色\n沉稳克制\n## 关键经历\n返航\n## 语料与称呼\n「返航时港口的钟声」\n## 阶段态·条件示例\n初次返航';
  const fabricated = card.replace('返航时港口的钟声', '编造的台词');
  const revised = card.replace('沉稳克制', '回忆返航时，她记得的是港口的钟声。');
  const updated = revised.replace('初次返航', '第1次返航');
  const evidence = [{ node_id: 's0', quote: textsData.s0.text }];
  assert.deepEqual(auditCanonCardLocally(card, evidence), { ok: true, issues: [], checkedQuotes: 1 });
  assert(!auditCanonCardLocally('无小节').ok);
  const bad = auditCanonCardLocally(fabricated + '[s0]', evidence);
  assert.deepEqual(bad.issues.map(i => i.category).sort(), ['leaked_node_id', 'unverified_quote']);
  assert.equal(bad.issues.find(i => i.quote).quote, '编造的台词');
  assert(auditCanonCardLocally(card + '『补充原话』“补充原话”', evidence, id => id === 's0' && { text: '补充原话' }).ok);
  for (const tag of ['[node:s0]', '[arc:a1]']) assert(!auditCanonCardLocally(card + tag, evidence).ok);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-research-'));
  const original = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(root, 'tree_index.json'), JSON.stringify(indexData));
    fs.writeFileSync(path.join(root, 'tree_texts.json'), JSON.stringify(textsData));
    const agents = [
      createBrowserTreeAgent({ id: 'port', indexData, textsData, config: { name: '港' } }),
      createTreeAgent({ corpusId: 'port', corpusDir: root }),
    ];

    let calls = 0, mode = 'normal';
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      assert(!JSON.stringify(body).includes('隐藏聊天'));
      assert.equal(body.max_tokens, undefined, 'should not inject hardcoded max_tokens when unset');
      const toolNames = (body.tools || []).map(t => t.function.name);
      assert(toolNames.includes('update_canon_draft'));
      assert(!toolNames.includes('read_wiki'));
      const user = JSON.parse(body.messages.at(-1).content);
      calls++;
      if (toolNames.includes('submit_canon_audit')) {
        assert.deepEqual(toolNames, ['submit_canon_audit', 'update_canon_draft']);
        assert.deepEqual(Object.keys(user).sort(), ['aliases', 'card', 'name', 'verified_facts']);
        assert.equal(body.messages.length, 2);
        assert.equal(user.verified_facts['原初记忆'][0][3], textsData.s1.text);
        assert([card, revised, updated].includes(user.card));
        return toolReply([{ name: 'submit_canon_audit', args: (user.card === revised || user.card === updated) && mode !== 'fail'
          ? { passed: true }
          : { passed: false, issues: [{ severity: 'error', category: 'generic_labels', detail: '需要具体行为' }] } }]);
      }
      if (user.audit_issues) {
        const local = user.card === fabricated;
        assert.equal(user.audit_issues[0].category, local ? 'unverified_quote' : 'generic_labels');
        assert.match(user.last_tool_results[0].text, local ? /AUDIT_LOCAL_FAIL.*编造的台词/ : /需要具体行为/);
        return toolReply([{ name: 'update_canon_draft', args: { card: local ? card : revised } }]);
      }
      assert(toolNames.includes('read_scene'));
      assert(toolNames.includes('grep_scenes'));
      if (mode === 'idle') return toolReply([], '还没查完');
      if (mode === 'update') {
        assert.equal(user.focus, '返航经历');
        assert.deepEqual(user.locked_sections, ['性格与底色']);
        assert.equal(user.card, revised);
        if (user.turn === 1) {
          assert.deepEqual(user.read_scene_ids, ['s0', 's1']);
          return toolReply([{ name: 'update_canon_draft', args: { card } }]);
        }
        if (user.turn === 2) {
          assert.match(user.last_tool_results[0].text, /REJECT card: 锁定小节（性格与底色）/);
          return toolReply([{ name: 'read_scene', args: { node_ids: ['s2'] } }]);
        }
        if (user.turn === 3) {
          return toolReply([{
            name: 'update_canon_draft',
            args: {
              card: updated,
              operations: [
                { action: 'replace', index: 0, section: '身份与来历', text: '小岚常年在旧港返航（更新合并）', node_id: 's2', quote: '小岚记得第2次返航时港口的钟声。' },
                { action: 'replace', index: 1, section: '原初记忆', text: '伪造替换应被拒', node_id: 's2', quote: '不存在的伪造引文' },
              ],
            },
          }]);
        }
        return toolReply([], '增量更新完成');
      }
      if (user.turn === 1) {
        return toolReply([
          { name: 'get_character_timeline', args: { character_name: '小岚' } },
          { name: 'grep_scenes', args: { query: '小岚' } },
        ]);
      }
      if (user.turn === 2) {
        assert(user.last_tool_results.some(r => r.tool === 'get_character_timeline'));
        return toolReply([
          { name: 'read_scene', args: { node_ids: ['s0', 's1', 's11'] } },
        ]);
      }
      if (user.turn === 3) {
        // s11 is blocked by maxOrder=10, s5 was never read -> both must be rejected by update_canon_draft
        return toolReply([{
          name: 'update_canon_draft',
          args: {
            operations: [
              { action: 'add', section: '身份与来历', text: '小岚是常驻旧港的船员。', node_id: 's0', quote: '小岚记得第0次返航时港口的钟声。' },
              { action: 'add', section: '原初记忆', text: '第1次返航时听到港口钟声。', node_id: 's1', quote: '小岚记得第1次返航时港口的钟声。' },
              { action: 'add', section: '原初记忆', text: '未读幕应被拒', node_id: 's5', quote: '小岚记得第5次返航时港口的钟声。' },
              { action: 'add', section: '原初记忆', text: '超进度幕应被拒', node_id: 's11', quote: '小岚记得第11次返航时港口的钟声。' },
              { action: 'add', section: '原初记忆', text: '伪造引文应被拒', node_id: 's0', quote: '不存在的伪造引文' },
            ],
            card: fabricated,
          },
        }]);
      }
      assert.fail('expected revision or independent audit after draft');
    };

    for (const agent of agents) {
      const cfg = { chatKey: 'mock-only', chatBase: 'http://example.invalid', llmStream: false };
      const request = async (state, signal) => (await agent.search({
        query: '小岚', maxTurns: 2, maxOrder: state.maxOrder, canonResearch: state, recentChat: [{ text: '隐藏聊天' }],
      }, cfg, { signal })).canon_progress;
      const records = new Map();
      const open = (maxOrder = 10) => openResearchJob({
        key: 'job', maxOrder, request,
        load: async (k, fb) => records.get(k) || fb,
        save: async (k, v, opts) => {
          assert.equal(opts.expectedRevision, records.get(k)?.revision || 0);
          records.set(k, structuredClone(v));
          return true;
        },
      });
      const job = await open(10);
      let paused = false;
      const off = job.subscribe((s, running) => {
        if (running && s.turn === 2 && !paused) { paused = true; job.pause(); }
      });
      const options = { mode: 'create', turns: 8 };
      calls = 0; mode = 'normal';
      await job.start('小岚', options);
      off();
      const stored = () => records.get('job').job;
      assert.equal(calls, 2);
      assert(!JSON.stringify(stored()).includes('mock-only'));
      const wrong = await open(1);
      assert.throws(() => wrong.resume(options), /进度/);
      const restored = await open(10);
      await restored.resume(options);
      assert.equal(calls, 7);
      assert.equal(stored().reason, '模型完成核查与事实审校');
      assert.equal(stored().audit.status, 'passed');
      assert.equal(stored().auditRounds, 1);
      assert.equal(stored().audit.checkedQuotes, 1);
      assert(stored().audit.checkedAt > 0);
      assert.equal(stored().facts.length, 2, 'only verified read scenes accepted');
      assert(!stored().readIds.includes('s11'), 'spoiler-gated scene must not enter readIds');
      assert.deepEqual(stored().inbox, [], 'completed job clears transient inbox');

      const prior = verifyCanonProfile(stored(), id => agent.getSceneText(id, { maxOrder: 10 }));
      assert.equal(prior.facts.length, 2);
      assert.equal(canonPage(prior).body, revised);
      assert.deepEqual(prior.audit, stored().audit);
      const tampered = verifyCanonProfile({ ...prior, card: fabricated }, id => agent.getSceneText(id, { maxOrder: 10 }));
      assert.equal(tampered.audit.status, 'issues');
      assert(createWikiReader({ pages: [], canon: [prior] }, 10).directory.length === 1);
      const early = createWikiReader({ pages: [], canon: [prior] }, 1);
      const preview = early.open([canonPage(prior).id]).text;
      assert(preview.includes('常驻旧港的船员') && !preview.includes('第1次返航'));

      // Incremental update with replace-merge & rejected fake replacement preserving old fact
      mode = 'update';
      const locked = verifyCanonProfile({ ...prior, audit: { status: 'unchecked' }, lockedSections: [' 性格与底色 ', '性格与底色', '不存在'] },
        id => agent.getSceneText(id, { maxOrder: 10 }));
      assert.deepEqual(locked.lockedSections, ['性格与底色']);
      await restored.start('小岚', { mode: 'update', turns: 6, focus: ' <返航>\n{经历} ' }, locked);
      assert.equal(stored().priorCard, revised);
      assert.equal(stored().card, updated);
      assert.equal(stored().focus, '返航经历');
      assert.deepEqual(stored().lockedSections, locked.lockedSections);
      assert.equal(stored().facts.length, 2, 'replace should not inflate fact count');
      assert.match(stored().facts[0].text, /更新合并/);
      assert.equal(stored().facts[1].text, '第1次返航时听到港口钟声。', 'failed replacement must preserve prior fact');
      assert.equal(stored().audit.status, 'passed');
      assert.equal(stored().turn, 4);

      mode = 'fail';
      await restored.start('小岚', options);
      assert.equal(stored().auditRounds, 2);
      assert.equal(stored().audit.status, 'issues');
      assert.match(stored().reason, /人工核准/);
      const archive = { revision: 0, profiles: [], drafts: [] };
      const write = draftWriter(archive, 'canon', async (key, value, opts) => {
        assert.equal(opts.expectedRevision, archive.revision);
        records.set(key, structuredClone(value));
        return true;
      });
      await write(stored(), 1, true);
      const draft = archive.drafts[0];
      assert.equal(draft.checkpoint.turn, stored().turn);
      assert.throws(() => restored.continueAudit({ auditLimit: 2 }, draft), /提高/);
      await restored.continueAudit({ auditLimit: 3, turns: 32 }, draft);
      assert.equal(stored().auditRounds, 3);
      await write(stored(), 2);
      assert.equal(archive.drafts.length, 1);
      assert.equal(archive.profiles.length, 0);
      assert.ok(archive.drafts[0].previousIssues.length);
      archive.drafts = [];
      await write(stored(), 2, true);
      assert.equal(archive.drafts.length, 0, 'do not restore a resolved draft');
      for (const turns of [4, 5]) {
        await restored.start('小岚', { mode: 'create', turns });
        assert.equal(stored().audit.status, turns === 4 ? 'unchecked' : 'issues');
        assert.match(stored().reason, /轮数/);
      }

      // Budget preflight guards
      mode = 'normal';
      const before = calls;
      await restored.start('小岚', { mode: 'create', tokens: 80 });
      assert.match(stored().reason, /Token/);
      await restored.start('小岚', { mode: 'create', input: 5, output: 10, cost: 0.000001 });
      assert.match(stored().reason, /费用/);
      assert.equal(before, calls);

      // 3 stale no-tool turns stop gracefully
      mode = 'idle';
      await restored.start('小岚', { mode: 'create', turns: 6 });
      assert.equal(stored().turn, 3);
      assert.match(stored().reason, /无新增/);

      // Changed maxOrder invalidating prior evidence rejects
      const changed = newResearch('小岚', { mode: 'update' }, prior, 1);
      await assert.rejects(request(changed), /证据/);
    }

    // Alias-only scene via native grep_scenes -> read_scene -> update_canon_draft
    const aliasIdx = { arcs: [{ arc_id: 'a1', title: '档案', scenes: [
      { node_id: 'm1', title: '旧称幕', order: 1, summary: '95式抚琴' },
      { node_id: 'm2', title: '无关数字幕', order: 2, summary: '列车晚点' },
    ] }] };
    const aliasTxt = {
      m1: { arc_id: 'a1', text: '95式在雨夜轻抚古筝，回忆起最初的巡演。' },
      m2: { arc_id: 'a1', text: '列车晚点了45分钟，站台上空无一人。' },
    };
    const aliasAgent = createBrowserTreeAgent({ id: 'alias-demo', indexData: aliasIdx, textsData: aliasTxt, config: { name: '别名', aliases: [['黛烟', '95式', '45']] } });
    let aStep = 0;
    globalThis.fetch = async (_url, init) => {
      aStep++;
      const u = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
      assert(Array.isArray(u.aliases) && u.aliases.includes('95式') && !u.aliases.includes('45'));
      if (aStep === 1) return toolReply([{ name: 'read_scene', args: { node_ids: ['m1'] } }]);
      return toolReply([{
        name: 'update_canon_draft',
        args: {
          operations: [
            { action: 'add', section: '身份与来历', text: '旧称95式，擅抚古筝。', node_id: 'm1', quote: '95式在雨夜轻抚古筝，回忆起最初的巡演。' },
            { action: 'add', section: '原初记忆', text: '雨夜轻抚古筝回忆最初巡演。', node_id: 'm1', quote: '95式在雨夜轻抚古筝，回忆起最初的巡演。' },
          ],
        },
      }]);
    };
    let aState = newResearch('黛烟', { mode: 'create', turns: 4 }, null, null);
    const a1 = (await aliasAgent.search({ query: '黛烟', canonResearch: aState }, { chatKey: 'mock-only', chatBase: 'http://example.invalid', llmStream: false })).canon_progress;
    aState = { ...aState, ...a1 };
    const a2 = (await aliasAgent.search({ query: '黛烟', canonResearch: aState }, { chatKey: 'mock-only', chatBase: 'http://example.invalid', llmStream: false })).canon_progress;
    assert.equal(a2.facts.length, 2);
    assert(verifyCanonProfile({ name: '黛烟', facts: a2.facts }, id => aliasAgent.getSceneText(id), aliasAgent.getAliases('黛烟')));

    // No model tool call: the current name must still be checked in both runtimes.
    const api = { chatKey: 'mock-only', chatBase: 'http://example.invalid', llmStream: false };
    let prompt;
    globalThis.fetch = async (_, init) => {
      prompt = JSON.parse(init.body).messages.at(-1).content;
      return toolReply([], '{"skip":true}');
    };
    const missing = { query: '小岚是谁？', roleWiki: { pages: [], canon: [] }, maxOrder: 2 };
    for (const agent of agents) {
      const roster = await agent.getCharacterIndex({ maxOrder: 2 });
      assert.deepEqual(roster.people.map(p => p.name), ['小岚']);
      assert.equal(roster.people[0].sceneCount, 2);
      const refs = await agent.getCharacterIndex({ maxOrder: 2, name: '小岚' });
      assert.deepEqual(refs.scenes.map(s => s.node_id), ['s0', 's1']);
      const first = await agent.search(missing, api);
      assert(prompt.includes(textsData.s0.text));
      assert.equal(first.skip, false);
      assert.equal(first.scenes[0].node_id, 's0');
      assert.equal(first.traversal.character_lookups[0].node_id, 's0');
      assert(!first.canon_draft);
      const manual = { name: '小岚', facts: [], card: mixed.card };
      const handwritten = await agent.search({ ...missing, roleWiki: { pages: [], canon: [manual] } }, api);
      assert.deepEqual(handwritten.traversal.character_lookups[0].page_ids, [canonPage(manual).id]);
      const unknown = await agent.search({ ...missing, query: '原创路人是谁？' }, api);
      assert(unknown.skip && !unknown.traversal.character_lookups);
      const off = await agent.search({ query: missing.query }, api);
      assert(off.skip && !off.traversal.character_lookups);
    }
    const gated = createBrowserTreeAgent({ id: 'cast', config: { aliases: [['黛烟', '95式']] },
      indexData: { arcs: [{ ...aliasIdx.arcs[0], characters: ['黛烟','未来人'], scenes: [
        { ...aliasIdx.arcs[0].scenes[0], characters: ['黛烟'] },
        { ...aliasIdx.arcs[0].scenes[1], characters: ['未来人'] },
      ] }] }, textsData: aliasTxt });
    assert.equal(gated.getCharacterIndex().people.length, 2);
    assert.deepEqual(gated.getCharacterIndex({ maxOrder: 1 }).people.map(p => p.name), ['黛烟']);
    const aliasQuery = { ...missing, query: '95式是谁？', maxOrder: 1,
      roleWiki: { pages: [{ id: 'voice', title: '黛烟的口吻', body: '本卡私有内容', order: null }], canon: [] } };
    const lookup = await gated.search(aliasQuery, api);
    assert.equal(lookup.traversal.character_lookups[0].name, '黛烟');
    assert.equal(lookup.scenes[0].node_id, 'm1');
    assert.deepEqual(lookup.traversal.character_lookups[0].card_page_ids, ['voice']);
    assert(!prompt.includes('本卡私有内容'));
    assert(!lookup.wiki_pages);
    const normal = await gated.search({ ...aliasQuery, query: '95式推开房门走进来。' }, api);
    assert(normal.skip && prompt.includes(aliasTxt.m1.text), 'a mention triggers lookup without forcing an injection');
    assert(!normal.canon_draft);
    const numeric = await gated.search({ ...aliasQuery, query: '列车晚点了45分钟。' }, api);
    assert(!numeric.traversal.character_lookups);
    const known = await gated.search({ ...aliasQuery, roleWiki: { pages: [], canon: [
      { name: '黛烟', facts: a2.facts, card: '## 身份与来历\n演奏者\n## 秘密\n不应读取' },
    ] } }, api);
    assert.deepEqual(known.scenes, []);
    assert.equal(known.wiki_pages[0].body, '## 身份与来历\n演奏者');
    assert(!prompt.includes('不应读取'));
    assert((await gated.search({ ...aliasQuery, query: '未来人是谁？' }, api)).skip);

    // Explicit read budgets still apply. A short entrance has no implicit Wiki budget.
    const limited = createWikiReader({ pages: [{ id: 'rules', title: '边界', order: null,
      body: '## 边界\n本局优先\n## 过长\n' + '略'.repeat(300) }] });
    limited.open(['rules'], ['边界', '过长'], 30);
    assert.deepEqual(limited.grants.get('rules'), ['边界']);
    const quoted = { name: '小岚', facts: [
      { section: '身份与来历', text: '领航员', node_id: 'a', quote: '小岚是旧港领航员' },
      { section: '原初记忆', text: '亲历返航', node_id: 'a', quote: '小岚记得首次返航' },
      { section: '口吻与称呼', text: '她教我', node_id: 'a', quote: '这是小岚教我的' },
    ] };
    const checked = verifyCanonProfile(quoted, () => ({ text: quoted.facts.map(x => x.quote).join('\n') }));
    assert.equal(checked.facts.length, 2);
    // No hard-coded single-character entrance regex: Tree Agent keeps full tools and decides Wiki/canon reads itself.
    let rounds = 0;
    const brief = { ...aliasQuery, query: '95式来了', roleWiki: { pages: [
      { id: 'start', title: '设定', order: null, body: '## 记忆边界\n' + '字'.repeat(13000) + '本局初遇\n## 秘密\n不要交给模型' },
    ], canon: [] } };
    globalThis.fetch = async (_, init) => {
      const body = JSON.parse(init.body);
      rounds++;
      assert(!body.messages[1].content.includes('不要交给模型'));
      assert(body.tools.some(t => t.function.name === 'read_wiki'), 'read_wiki must be available');
      assert(body.tools.some(t => t.function.name === 'read_scene'), 'canon tools must not be locked out by entrance regex');
      if (rounds === 1) return toolReply([{ name: 'read_wiki', args: { page_ids: ['start'], sections: ['记忆边界'] } }]);
      return toolReply([], JSON.stringify({ skip: false, selected_nodes: ['m1'], selected_wiki: ['start'],
        guide: '参考人物口吻。', canon_draft: { name: '黛烟', facts: a2.facts } }));
    };
    const unified = await gated.search(brief, api);
    assert(unified.wiki_pages[0].body.length > 13000);
    assert(!unified.traversal.character_entrance, 'legacy entrance special-case flag must be gone');
    assert.equal(unified.guide, '参考人物口吻。');
    assert.deepEqual(unified.scenes.map(s => s.node_id), ['m1']);
    assert(!unified.canon_draft, 'in-chat retrieval must not auto-create canon_draft profiles');
    const savedProfile = { name: '黛烟', facts: a2.facts };
    globalThis.fetch = async (_, init) => {
      const id = canonPage(savedProfile).id;
      const body = JSON.parse(init.body);
      if (body.messages.length === 2) {
        return toolReply([{ name: 'read_wiki', args: { page_ids: [id] } }]);
      }
      return toolReply([], JSON.stringify({ skip: false, selected_nodes: [], selected_wiki: [id] }));
    };
    const reuse = await gated.search({ ...brief, roleWiki: { pages: [], canon: [savedProfile] } }, api);
    assert(reuse.wiki_pages.length === 1 && !reuse.scenes.length && !reuse.canon_draft);
    assert.deepEqual(reuse.traversal.read_scenes, []);
    const partial = { ...savedProfile, facts: [a2.facts[0], mixed.facts[1]], card: mixed.card };
    const staged = await gated.search({ ...brief, maxOrder: 1, roleWiki: { pages: [], canon: [partial] } }, api);
    assert.deepEqual(staged.wiki_pages, [canonPage(partial, { maxOrder: 1 })]);

    console.log('  PASS: browser and Node canon research (local checks, independent audit, revisions, pause/resume, budgets, spoiler gate, replace-merge & aliases)');
  } finally {
    globalThis.fetch = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
