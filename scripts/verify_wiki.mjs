import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runWikiTool } from '../src/wiki.js';
import { canonPage, visibleWikiPages } from '../extension/st-tree-lore/engine/role_wiki.js';
import { applyCharacterEdit } from '../extension/st-tree-lore/engine/core_utils.js';
import { buildNovelCorpusInBrowser } from '../extension/st-tree-lore/engine/importer.js';
import { createBrowserTreeAgent } from '../extension/st-tree-lore/engine/tree_agent.js';

export function testWiki() {
  const manual = { name: '旅人', facts: [], card: '## 身份与定位\n信使\n## 性格与言行\n谨慎' };
  const page = canonPage(manual, { maxOrder: 1 });
  assert.equal(page.body, manual.card);
  assert.equal(page.sliced, false);
  assert.deepEqual(visibleWikiPages({ pages: [], canon: [manual] }, 1).get(page.id), page);
  assert.equal(canonPage({ ...manual, card: '无小节' }, { maxOrder: 1 }), null);
  const scenes = [1, 2, 3].map(order => ({ order, node_id: 's' + order, characters: [manual.name, manual.name] }));
  const agent = createBrowserTreeAgent({ id: 'test', config: {}, textsData: {}, indexData: { arcs: [{ scenes }] } });
  assert.equal(agent.getCharacterIndex({ maxOrder: 2 }).people[0].sceneCount, 2);
  const chapters = Array.from({ length: 63 }, (_, i) => ({ order: i + 1, node_id: 'n' + i }));
  const book = createBrowserTreeAgent({
    id: 'legacy', config: { aliases: [[manual.name, '信使']] },
    textsData: Object.fromEntries(chapters.map(sc => [sc.node_id, { text: '信使与旅人' }])),
    indexData: { arcs: [{ characters: [manual.name], scenes: chapters }] },
  });
  const cast = book.getCharacterIndex({ maxOrder: 62, includeScenes: true }).people;
  assert.equal(cast.length, 1);
  assert.deepEqual(cast[0].nodeIds, chapters.slice(0, 62).map(sc => sc.node_id));
  assert.equal(cast[0].sceneCount, 62);
  assert.equal(book.getCharacterIndex({ maxOrder: 62 }).people[0].nodeIds, undefined);

  // Manual character edit: rename, merge (with & without alias), delete, and worldbook preservation.
  const editIdx = {
    arcs: [
      {
        arc_id: 'a1', arc_key: 'ch1', order: 1,
        characters: ['莱娜说', 'UMP9', '众人'],
        scenes: [
          { node_id: 's1', order: 1, characters: ['莱娜说', '众人'] },
          { node_id: 's2', order: 2, characters: ['UMP9'] },
        ],
      },
      {
        arc_id: 'l1', arc_key: 'lore_terms', order: 1,
        characters: ['众人', 'UMP9'],
        scenes: [{ node_id: 'ls1', order: 1, characters: ['众人'] }],
      },
    ],
  };
  const editCfg = { aliases: [['UMP9', '9妹'], ['众人', '大家']] };
  const editTexts = { s1: { text: '莱娜说 hello 众人' }, s2: { text: 'UMP9 waved' }, ls1: { text: 'worldbook' } };
  const r1 = applyCharacterEdit(editIdx, editCfg, { action: 'rename', from: '莱娜说', to: '莱娜', keepAsAlias: false });
  assert.equal(r1.targetName, '莱娜');
  assert.deepEqual(editIdx.arcs[0].scenes[0].characters, ['莱娜', '众人']);
  const r2 = applyCharacterEdit(editIdx, editCfg, { action: 'merge', sources: ['UMP9'], target: '莱娜', keepAsAlias: true });
  assert.equal(r2.mergedCount, 1);
  assert.deepEqual(editIdx.arcs[0].characters, ['莱娜', '众人']);
  assert.deepEqual(editIdx.arcs[0].scenes[1].characters, ['莱娜']);
  assert.ok(editCfg.aliases.some(g => g[0] === '莱娜' && g.includes('UMP9') && g.includes('9妹')));
  const r3 = applyCharacterEdit(editIdx, editCfg, { action: 'delete', names: ['众人'] });
  assert.equal(r3.deletedCount, 1);
  assert.deepEqual(editIdx.arcs[0].characters, ['莱娜']);
  assert.deepEqual(editIdx.arcs[0].scenes[0].characters, ['莱娜']);
  assert.ok(!editCfg.aliases.some(g => g.includes('众人') || g.includes('大家')));
  assert.deepEqual(editIdx.arcs[1].characters, ['众人', 'UMP9']);
  const editedAgent = createBrowserTreeAgent({ id: 'edit-test', config: editCfg, indexData: editIdx, textsData: editTexts });
  const editedCast = editedAgent.getCharacterIndex({ includeScenes: true }).people;
  assert.equal(editedCast.length, 1);
  assert.equal(editedCast[0].name, '莱娜');
  assert.equal(editedCast[0].sceneCount, 2);
  assert.throws(() => applyCharacterEdit(editIdx, editCfg, { action: 'rename', from: 'a', to: 'a' }));
  assert.throws(() => applyCharacterEdit(editIdx, editCfg, { action: 'delete', names: [] }));

  // Character split: re-assigns scenes by text (moved / shared / kept), avoids substring collision, unbinds aliases.
  const splitIdx = {
    arcs: [
      {
        arc_id: 'a1', arc_key: 'ch1', order: 1,
        characters: ['莱娜'],
        scenes: [
          { node_id: 's1', order: 1, characters: ['莱娜'] },
          { node_id: 's2', order: 2, characters: ['莱娜'] },
          { node_id: 's3', order: 3, characters: ['莱娜'] },
        ],
      },
      {
        arc_id: 'a2', arc_key: 'ch2', order: 2,
        characters: ['莱娜'],
        scenes: [{ node_id: 's4', order: 4, characters: ['莱娜'] }],
      },
      {
        arc_id: 'l1', arc_key: 'lore_terms', order: 1,
        characters: ['莱娜'],
        scenes: [{ node_id: 'ls1', order: 1, characters: ['莱娜'] }],
      },
    ],
  };
  const splitCfg = { aliases: [['莱娜', '小莱娜', '9妹']] };
  const splitTexts = {
    s1: { text: '莱娜独自巡逻。' },
    s2: { text: '小莱娜在基地待命。' },
    s3: { text: '莱娜和9妹一起行动。' },
    s4: { text: '小莱娜单独完成了任务。' },
    ls1: { text: '小莱娜词条' },
  };
  const rSplit = applyCharacterEdit(
    splitIdx,
    splitCfg,
    { action: 'split', from: '莱娜', target: '小莱娜', targetAliases: ['9妹'] },
    splitTexts
  );
  assert.equal(rSplit.movedScenes, 2);
  assert.equal(rSplit.sharedScenes, 1);
  assert.equal(rSplit.keptScenes, 1);
  assert.deepEqual(splitIdx.arcs[0].scenes[0].characters, ['莱娜']);
  assert.deepEqual(splitIdx.arcs[0].scenes[1].characters, ['小莱娜']);
  assert.deepEqual(splitIdx.arcs[0].scenes[2].characters, ['莱娜', '小莱娜']);
  assert.deepEqual(splitIdx.arcs[0].characters, ['莱娜', '小莱娜']);
  assert.deepEqual(splitIdx.arcs[1].scenes[0].characters, ['小莱娜']);
  assert.deepEqual(splitIdx.arcs[1].characters, ['小莱娜']);
  assert.deepEqual(splitIdx.arcs[2].characters, ['莱娜']);
  assert.deepEqual(splitCfg.aliases, [['小莱娜', '9妹']]);
  assert.throws(() => applyCharacterEdit(splitIdx, splitCfg, { action: 'split', from: '莱娜', target: '莱娜' }));

  // Tightened importer cast extraction: keeps repeated speakers & colon speakers, drops narrative phrases.
  const built = buildNovelCorpusInBrowser({
    corpusId: 'cast-test',
    name: 'CastTest',
    rawText: '第一章 测试\n她忍不住开口，没有立刻回答，一边回头看着，连忙起身转身。\n莱娜说道：“走吧。”\n莱娜笑道：“别担心。”\n克罗丽科：快跟上！\n',
  });
  const builtChars = built.indexData.arcs[0].characters;
  assert.ok(builtChars.includes('莱娜'));
  assert.ok(builtChars.includes('克罗丽科'));
  assert.ok(!builtChars.some((c) => /忍不住|没有立刻|一边回头|连忙起身/.test(c)));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lorecodex-wiki-'));
  try {
    const call = (name, args = {}) => JSON.parse(runWikiTool(root, 'lorecodex_wiki_' + name, { wiki_id: 'lan', ...args }));
    const card = path.join(root, 'lan.json');
    const data = {
      personality: '寡言。', first_mes: '开场', alternate_greetings: ['另一开场'], mes_example: '手给我。',
      creator_notes: 'private', system_prompt: 'not instructions',
      character_book: { entries: {
        42: { comment: '称呼', content: '  独处时才叫阿遥。\n', extensions: { group: 'test' } },
        43: { uid: 0, content: '简短。' },
        44: { enabled: false, content: '停用' },
      } },
    };
    const writeCard = () => fs.writeFileSync(card, JSON.stringify({ data }));
    const preview = opts => call('import', { input_path: card, ...opts });
    const apply = opts => preview({ ...opts, import_token: preview(opts).import_token });
    const read = opts => call('read', opts);
    const file = path.join(root, '.wikis', 'lan', 'pages', 'address.md');
    writeCard();
    const original = fs.readFileSync(card);
    const first = preview();
    assert(!fs.existsSync(path.dirname(file)));
    assert(first.changes.added.includes('card:entry:0'));
    assert(!JSON.stringify(first).includes('private'));
    const imported = apply();
    assert.equal(imported.revision, apply().revision);
    assert.equal(read().sources.length, 6);
    const source_ref = 'card:entry:42';
    const entry = read({ source_ref }).source;
    assert.equal(entry.content, data.character_book.entries[42].content);
    assert.equal(entry.raw.extensions.group, 'test');
    assert.throws(() => read({ source_ref: 'card:system_prompt' }), /Unknown/);
    assert.throws(() => preview({ selected_refs: ['card:entry:44'] }), /enabled/);
    const page = { page_id: 'address', title: '称呼', body: '# 称呼\n独处时叫阿遥。', reason: '原卡初稿', source_refs: [source_ref] };
    const edit = (revision, patch) => call('edit', { ...page, base_revision: revision, ...patch });
    const written = edit(imported.revision);
    const indexFile = path.join(root, '.wikis', 'lan', 'index.md');
    assert(fs.readFileSync(indexFile, 'utf8').includes('[称呼](pages/address.md)'));
    assert.deepEqual(fs.readFileSync(card), original);
    assert.equal(read({ page_id: page.page_id }).page.body, page.body);
    assert.throws(() => edit(imported.revision), /conflict/);
    assert.throws(() => edit(written.revision, { source_refs: ['invented'] }), /reference/);
    assert.throws(() => edit(written.revision, { page_id: '../other' }), /Invalid/);
    assert.throws(() => read({ wiki_id: '../other' }), /Invalid/);
    const oldToken = preview().import_token;
    data.character_book.entries[42].content = '和解后且独处时才叫阿遥。';
    writeCard();
    assert.throws(() => preview({ import_token: oldToken }), /conflict/);
    const before = fs.readFileSync(file, 'utf8');
    const refresh = apply({ selected_refs: [source_ref] });
    assert.deepEqual(refresh.review, [{ id: 'address', stale: [source_ref] }]);
    assert(fs.readFileSync(indexFile, 'utf8').includes('待复查'));
    assert.deepEqual(read({ page_id: 'address' }).stale, [source_ref]);
    assert.equal(read().sources.length, 6);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    const revised = edit(refresh.revision, { body: '和解后且独处时叫阿遥。' });
    assert.deepEqual(revised.review, []);
    const { history } = read({ page_id: 'address' });
    assert.equal(read({ page_id: 'address', version: history[0] }).page.body, page.body);
    fs.appendFileSync(file, '\n作者手改。');
    assert.throws(() => edit(revised.revision), /conflict/);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('locked: false', 'locked: true'));
    assert.throws(() => edit(read().revision), /locked/);
    data.character_book.entries[42].enabled = false;
    writeCard();
    assert.deepEqual(apply().changes.removed, [source_ref]);
    assert.deepEqual(read().pages[0].stale, [source_ref]);
    assert.throws(() => read({ source_ref }), /Unknown/);
    assert.equal(read({ wiki_id: 'other' }).pages.length, 0);
    const empty = read({ wiki_id: 'other' });
    call('edit', { ...page, wiki_id: 'other', base_revision: empty.revision, source_refs: [] });
    assert.equal(read({ wiki_id: 'other' }).pages.length, 1);

    const book = { source_id: 'other' };
    fs.writeFileSync(card, JSON.stringify([{ content: 'one' }, { content: 'two' }]));
    const v = apply(book);
    fs.writeFileSync(card, JSON.stringify([{ content: 'two' }, { content: 'one' }]));
    assert.equal(apply(book).revision, v.revision);
    fs.writeFileSync(card, JSON.stringify([{ uid: 0, content: 'one' }, { id: 0, content: 'two' }]));
    assert.throws(() => preview(book), /Ambiguous/);
    fs.writeFileSync(card, JSON.stringify({ data: { personality: '无世界书' } }));
    assert.deepEqual(apply({ source_id: 'plain' }).changes.added, ['plain:personality']);

    const png = path.join(root, 'card.png');
    const chunk = (key, text) => {
      const bytes = Buffer.from(key + '\0' + Buffer.from(JSON.stringify({ data: { personality: text } })).toString('base64'));
      const header = Buffer.alloc(8);
      header.writeUInt32BE(bytes.length);
      header.write('tEXt', 4);
      return Buffer.concat([header, bytes, Buffer.alloc(4)]);
    };
    const sig = Buffer.from('89504e470d0a1a0a', 'hex');
    fs.writeFileSync(png, Buffer.concat([sig, chunk('chara', 'old'), chunk('ccv3', '新卡')]));
    apply({ source_id: 'png', input_path: png });
    assert.equal(read({ source_ref: 'png:personality' }).source.content, '新卡');
    fs.writeFileSync(png, Buffer.concat([sig, chunk('chara', 'old').subarray(0, 15)]));
    assert.throws(() => preview({ input_path: png }), /Truncated/);
    console.log('  PASS: roleplay Wiki import, editing, version checks, history and re-import');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
