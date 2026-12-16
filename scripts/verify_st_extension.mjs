// Offline harness for extension/st-tree-lore/index.js.
// Builds a throwaway fake SillyTavern tree (stub script.js / extensions.js / slash-commands) plus a stub
// browser_engine.js whose tree agent records every search payload, then drives the real index.js through
// its generate_interceptor the same way SillyTavern's runGenerationInterceptors does.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_SRC = path.join(ROOT, 'extension', 'st-tree-lore');

const STUB_SCRIPT = `
export const extension_prompt_types = { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
export const extension_prompt_roles = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
export const event_types = new Proxy({}, { get: (_t, k) => String(k) });
export const eventSource = { on: (ev, fn) => { (globalThis.__lc.listeners[ev] ||= []).push(fn); } };
export function saveSettingsDebounced() {}
export function getRequestHeaders() {
  return { 'X-CSRF-Token': 'stub-csrf' };
}
export function setExtensionPrompt(tag, text, pos, depth, scan, role) {
  globalThis.__lc.prompts.push({ tag, text, pos, depth, scan, role });
}
`;
const STUB_EXTENSIONS = `
export const extension_settings = globalThis.__lc.extension_settings;
export function getContext() { return globalThis.__lc.context; }
`;
const STUB_WORLD_INFO = `
export const selected_world_info = ['demo_wb'];
export async function loadWorldInfo(name) {
  return globalThis.__lc.worldbooks?.[name] || null;
}
`;
const STUB_SLASH = 'export class SlashCommand { static fromProps(p) { return p; } }';
const STUB_PARSER = 'export class SlashCommandParser { static addCommandObject() {} }';
const STUB_ENGINE = `
const noop = () => {};
export const idbListCorpora = async () => globalThis.__lc.packs;
export const idbGetCorpus = async (id) => globalThis.__lc.packs.find((p) => p.id === id) || null;
export const idbSaveCorpus = async () => {};
export const idbDeleteCorpus = async () => {};
export const idbGetMeta = async (_k, fb = null) => fb;
export const idbSetMeta = async () => {};
export const idbRecordRun = async () => ({ id: 'run_test' });
export const decodeTextBufferAuto = noop;
export const extractEpubTextInBrowser = noop;
export const buildNovelCorpusInBrowser = noop;
export const buildLoreCorpusInBrowser = noop;
export const isArcLlmDone = () => true;
export const upgradeBrowserCorpusWithLLM = noop;
export const estimateBrowserLlmUpgradePlan = noop;
export const inspectCorpusStructure = () => ({});
export const acquireCorpusBuildLock = () => ({ ok: true, release: noop });
export const formatDurationZh = (ms) => ms + 'ms';
export const normalizeBrowserStorageMode = (m) => (String(m || '').trim().toLowerCase() === 'st-files' ? 'st-files' : 'idb');
export const setBrowserStorageMode = (m, opts = {}) => { globalThis.__lc.storageMode = normalizeBrowserStorageMode(m); globalThis.__lc.storageOpts = opts; return globalThis.__lc.storageMode; };
export const normalizeCustomHeaders = (h) => (h && typeof h === 'object' && !Array.isArray(h) ? h : {});
export { parseWorldbookJson as parseLoreSenseWorldbook } from './engine/loresense/worldbook_adapter.js';
export { runSemanticWorldbookSearch, clearSwipeCache as clearLoreSenseSwipeCache } from './engine/loresense/retrieval_engine.js';
export { packWorldbookEntries, formatPromptPayload as formatLoreSensePayload } from './engine/loresense/injector.js';
export { mergeCachedSkillMeta, generateWorldbookSkillMeta } from './engine/loresense/skill_builder.js';
export function createBrowserTreeAgent(pack) {
  return {
    id: pack.id,
    async search(payload, _cfg, opts = {}) {
      globalThis.__lc.payloads.push(payload);
      if (globalThis.__lc.onSearch) globalThis.__lc.onSearch(opts);
      if (globalThis.__lc.searchGate) await globalThis.__lc.searchGate;
      return globalThis.__lc.searchResult(payload);
    },
  };
}
`;

function buildFakeSt() {
  const stRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-st-'));
  const extDir = path.join(stRoot, 'scripts', 'extensions', 'third-party', 'st-tree-lore');
  fs.mkdirSync(path.join(stRoot, 'scripts', 'slash-commands'), { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(stRoot, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(stRoot, 'script.js'), STUB_SCRIPT);
  fs.writeFileSync(path.join(stRoot, 'scripts', 'extensions.js'), STUB_EXTENSIONS);
  fs.writeFileSync(path.join(stRoot, 'scripts', 'world-info.js'), STUB_WORLD_INFO);
  fs.writeFileSync(path.join(stRoot, 'scripts', 'slash-commands', 'SlashCommand.js'), STUB_SLASH);
  fs.writeFileSync(path.join(stRoot, 'scripts', 'slash-commands', 'SlashCommandParser.js'), STUB_PARSER);
  fs.copyFileSync(path.join(EXT_SRC, 'index.js'), path.join(extDir, 'index.js'));
  fs.cpSync(path.join(EXT_SRC, 'engine', 'loresense'), path.join(extDir, 'engine', 'loresense'), { recursive: true });
  fs.writeFileSync(path.join(extDir, 'browser_engine.js'), STUB_ENGINE);
  return { stRoot, extIndex: path.join(extDir, 'index.js') };
}

function installGlobals() {
  const lc = {
    listeners: {},
    prompts: [],
    payloads: [],
    extension_settings: {},
    context: { chat: [], name1: 'lena', name2: '特市' },
    packs: [{ id: 'demo', config: { name: 'Demo', prompt_framing: {} }, indexData: { arcs: [] }, textsData: {} }],
    searchGate: null,
    onSearch: null,
    searchResult: () => ({
      corpus_id: 'demo',
      scenes: [{ node_id: '0001', arc_title: '第一章', title: '雷达室', text: '苏璃：信号又来了。' }],
      guide: '导读 [0001]',
      took_ms: 1,
      turns: 2,
    }),
  };
  globalThis.__lc = lc;
  // Minimal jQuery stand-in: the interceptor path must work without the settings panel mounted.
  const empty = {
    length: 0,
    html() { return this; },
    on() { return this; },
    val() { return ''; },
    prop() { return this; },
    toggle() { return this; },
    show() { return this; },
    hide() { return this; },
    find() { return this; },
  };
  globalThis.$ = () => empty;
  globalThis.jQuery = () => {}; // never run the UI bootstrap
  globalThis.toastr = { warning() {}, info() {}, success() {}, error() {} };
  return lc;
}

const userMsg = (mes) => ({ is_user: true, is_system: false, name: 'lena', mes });
const aiMsg = (mes) => ({ is_user: false, is_system: false, name: '特市', mes });

export async function testStExtension() {
  console.log('\n[7.6/9] Testing SillyTavern extension trigger (generate_interceptor, literal-only retrieval input)...');

  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_SRC, 'manifest.json'), 'utf8'));
  const rootManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.strictEqual(manifest.generate_interceptor, 'loreCodexGenerateInterceptor', 'extension manifest must declare generate_interceptor');
  assert.strictEqual(rootManifest.generate_interceptor, manifest.generate_interceptor, 'root manifest must declare the same interceptor');

  const lc = installGlobals();
  const { stRoot, extIndex } = buildFakeSt();
  try {
    await import(pathToFileURL(extIndex).href);
    const interceptor = globalThis[manifest.generate_interceptor];
    assert.strictEqual(typeof interceptor, 'function', 'index.js must register the interceptor on globalThis');
    assert(!lc.listeners.WORLDINFO_ENTRIES_LOADED, 'retrieval must not listen to WORLDINFO_ENTRIES_LOADED');
    assert(!lc.listeners.GENERATION_STARTED, 'retrieval must not hook GENERATION_STARTED');

    const run = async (chat, type = 'normal') => {
      lc.prompts.length = 0;
      lc.payloads.length = 0;
      lc.context.chat = chat;
      await interceptor(chat, 8192, () => {}, type);
    };

    // Before any corpus is loaded the interceptor must fail soft and clear.
    await run([userMsg('你好')]);
    const settings = lc.extension_settings.st_tree_lore;
    assert(settings && settings.enabled === true, 'getSettings must seed defaults');
    for (const gone of ['customFollowUpHint', 'customBoilerplateRegex', 'customSummaryPriorityRegex']) {
      assert(!(gone in settings), `removed setting ${gone} must not be seeded`);
    }
    assert(lc.prompts.length >= 1 && lc.prompts.every((p) => p.text === ''), 'missing corpus must clear the injection');

    settings.localMode = true;
    settings.corpus = 'demo';
    assert.strictEqual(settings.storageMode, 'idb', 'storageMode must default to idb');
    assert.strictEqual(typeof globalThis.__loreCodexTestHooks?.refreshCorpora, 'function', 'index.js must expose refreshCorpora test hook');
    await globalThis.__loreCodexTestHooks.refreshCorpora();
    assert.strictEqual(lc.storageMode, 'idb', 'refreshCorpora applies idb storageMode');
    settings.storageMode = 'st-files';
    await globalThis.__loreCodexTestHooks.refreshCorpora();
    assert.strictEqual(lc.storageMode, 'st-files', 'refreshCorpora applies st-files storageMode');
    assert.strictEqual(typeof lc.storageOpts?.getHeaders, 'function', 'setBrowserStorageMode receives ST getRequestHeaders callback');
    assert.strictEqual(lc.storageOpts.getHeaders()['X-CSRF-Token'], 'stub-csrf', 'getHeaders callback returns ST CSRF header');
    settings.storageMode = 'idb';
    await globalThis.__loreCodexTestHooks.refreshCorpora();

    // 1) Literal input only: AI-side markers and memory-recall blocks are ignored, no state hints.
    await run([
      aiMsg('上次的事我还记得。【查原文：M4 塔顶原话】'),
      userMsg('<details>思考</details>我们晚上吃什么？\n# 记忆召回\nAM0012 莱娅曾经说过……'),
    ]);
    assert.strictEqual(lc.payloads.length, 1, 'exactly one search per generation');
    let p = lc.payloads[0];
    assert.strictEqual(p.query, '我们晚上吃什么？', 'query is the cleaned literal user text');
    assert.strictEqual(p.onDemand, '', 'an AI-side 【查原文】 marker must not trigger on-demand retrieval');
    assert(!('activeStateHints' in p), 'payload must not carry world-info state hints');
    assert(Array.isArray(p.recentChat) && p.recentChat.length === 2, 'recent turns are still passed');
    assert.strictEqual(p.sceneAnchor.charName, '特市');
    const injected = lc.prompts.filter((x) => x.text).pop();
    assert(injected, 'a hit must be injected');
    assert(injected.text.includes('苏璃：信号又来了。'), 'scene text injected');
    assert(!/查原文|追查/.test(injected.text), 'injection must not carry the follow-up marker hint');
    assert.strictEqual(injected.depth, 1);
    assert.strictEqual(p.sessionRecall, undefined, 'bare AM ids (content lives in world info) must not be forwarded');
    assert.strictEqual(p.maxTurns, 8, 'retrieval turn limit defaults to 8');
    settings.maxTurns = 20;
    await run([userMsg('轮数上限测试')]);
    assert.strictEqual(lc.payloads[0].maxTurns, 12, 'maxTurns is clamped to 12');
    settings.maxTurns = 8;

    // 1b) Database recall in the real wrapper format: keep only "id(summary)" items, drop bare ids and <supplement>.
    await run([
      userMsg(
        '以下是用户的本轮输入：\n<本轮用户输入>\n看向两份报告所代表的异常，随后开始思考\n</本轮用户输入>\n\n' +
          '以下输入的代码为接下来剧情相关记忆条目的对应的索引编码。\n<recall>\n# 记忆召回\n## 从总结大纲索引\n' +
          'AM0022(芙拉米尔最初交代异常物收容委托规则及追查蓝蝶线索的背景), AM0057, AM0092（Lena拍板主动出击并先赴老钟表行走手续）\n\n' +
          '---\n合计：3条（全部来自总结大纲）\n</recall>\n\n<supplement>\n# 补充信息（6-8条）\n- [背景设定] 特市物价锚点(1公斤原型食物2大洋国元)\n</supplement>'
      ),
    ]);
    p = lc.payloads[0];
    assert.strictEqual(p.query, '看向两份报告所代表的异常，随后开始思考', 'wrapper and recall block stripped from query');
    assert.deepStrictEqual(
      p.sessionRecall,
      ['AM0022 芙拉米尔最初交代异常物收容委托规则及追查蓝蝶线索的背景', 'AM0092 Lena拍板主动出击并先赴老钟表行走手续'],
      'session recall keeps id(summary) items only'
    );

    // 2) The user literally asks for the original line → onDemand = the query.
    await run([userMsg('M4 当时在塔顶说的原话是什么？')]);
    p = lc.payloads[0];
    assert.strictEqual(p.onDemand, p.query, "the user's explicit quote request drives onDemand");

    // 3) quiet generations are ignored entirely.
    await run([userMsg('M4 原话')], 'quiet');
    assert.strictEqual(lc.payloads.length, 0, 'quiet generations must not search');
    assert.strictEqual(lc.prompts.length, 0, 'quiet generations must not touch the injection');

    // 4) Disabled → clear stale injection, no search.
    settings.enabled = false;
    await run([userMsg('还记得吗')]);
    assert.strictEqual(lc.payloads.length, 0);
    assert(lc.prompts.length === 1 && lc.prompts[0].text === '', 'disabling must clear the previous injection');
    settings.enabled = true;

    // 5) No user text → clear.
    await run([aiMsg('只有角色在说话')]);
    assert.strictEqual(lc.payloads.length, 0);
    assert(lc.prompts.length === 1 && lc.prompts[0].text === '', 'no user input must clear the injection');

    // 6) A stopped request may settle after its replacement, even when the same turn is retried.
    for (const retry of [false, true]) {
      let release;
      lc.searchGate = new Promise((r) => { release = r; });
      let signal;
      lc.onSearch = (opts) => { signal = opts.signal; };
      const old = userMsg(retry ? '停止后原样重试' : '第一次的问题');
      const next = retry ? old : userMsg('第二次的问题');
      const first = run([old]);
      await new Promise((resolve) => setImmediate(resolve));
      assert(signal && !signal.aborted, 'first generation must have started');
      lc.onSearch = null;
      lc.searchGate = null;
      await run([next]);
      assert(signal.aborted, 'new generation must cancel old retrieval');
      assert.deepStrictEqual(lc.payloads.map((p) => p.query), [next.mes], 'latest generation must search');
      assert(lc.prompts.at(-1)?.text, 'replacement must inject');
      const afterReplacement = [...lc.prompts];
      release();
      await first;
      assert.deepStrictEqual(lc.prompts, afterReplacement, 'late completion must not touch the newer prompt');
      await run([next], 'swipe');
      assert.strictEqual(lc.payloads.length, 0, 'late completion must not overwrite the newer cache');
    }

    // 6b) The interceptor's chat is ST's coreChat (prompt-only regex applied, attachments appended); retrieval
    //     must read the raw chat from getContext() instead.
    lc.prompts.length = 0;
    lc.payloads.length = 0;
    lc.context.chat = [userMsg('雷达室那晚说了什么')];
    await interceptor([{ ...userMsg('<被正则改写的提示词版本>') }], 8192, () => {}, 'normal');
    assert.strictEqual(lc.payloads[0]?.query, '雷达室那晚说了什么', 'retrieval reads the raw chat, not the regexed coreChat');

    // 7) depth 0 is honoured (used to be coerced to 1).
    settings.depth = 0;
    await run([userMsg('雷达室那晚')]);
    assert.strictEqual(lc.prompts.filter((x) => x.text).pop()?.depth, 0, 'depth 0 must be preserved');
    settings.depth = 1;

    // 8) Progress chip above the chat input: shown during the search, updated from onProgress, removed afterwards.
    {
      const mkEl = (tag) => ({
        tag,
        className: '',
        textContent: '',
        attrs: {},
        children: [],
        parentNode: null,
        setAttribute(k, v) { this.attrs[k] = v; },
        set innerHTML(html) {
          this.children = [...html.matchAll(/class="([^"]+)"/g)].map((m) => Object.assign(mkEl('span'), { className: m[1] }));
        },
        querySelector(sel) { return this.children.find((c) => '.' + c.className === sel) || null; },
      });
      const formSheld = {
        id: 'form_sheld',
        kids: [],
        cls: new Set(),
        classList: { add(c) { formSheld.cls.add(c); }, remove(c) { formSheld.cls.delete(c); } },
        appendChild(el) { el.parentNode = this; this.kids.push(el); },
        removeChild(el) { this.kids = this.kids.filter((k) => k !== el); el.parentNode = null; },
      };
      globalThis.document = { getElementById: (id) => (id === 'form_sheld' ? formSheld : null), createElement: mkEl };
      let seenDuring = null;
      lc.onSearch = (opts) => {
        const chip = formSheld.kids.find((k) => k.className === 'lorecodex-progress');
        assert(chip, 'progress chip must be mounted inside #form_sheld while searching');
        assert.strictEqual(typeof opts.onProgress, 'function', 'local search must receive onProgress');
        opts.onProgress({ turn: 2, kind: 'tool', toolNames: ['read_scene'] });
        seenDuring = chip.querySelector('.lorecodex-progress-text').textContent;
      };
      try {
        await run([userMsg('雷达室那晚的信号')]);
      } finally {
        lc.onSearch = null;
        delete globalThis.document;
      }
      assert.strictEqual(seenDuring, 'LoreCodex 翻书中 · 第 2 轮 · 精读原文', 'progress text reflects streamed tool calls');
      assert(!formSheld.kids.length && !formSheld.cls.size, 'progress chip and host class must be removed after the search');
    }

    // 9) Reroll / continue with the same user message reuses the last injection instead of searching again.
    {
      const u = userMsg('塔顶那一夜发生了什么');
      await run([u, aiMsg('第一次回复')]);
      assert.strictEqual(lc.payloads.length, 1, 'first generation searches');
      const firstText = lc.prompts.filter((x) => x.text).pop()?.text;
      await run([u]); // swipe: ST pops the old reply, same user message
      assert.strictEqual(lc.payloads.length, 0, 'reroll with the same user message must not search again');
      assert.strictEqual(lc.prompts.filter((x) => x.text).pop()?.text, firstText, 'reroll re-injects the same block');
      await run([u, aiMsg('第二次回复')], 'continue');
      assert.strictEqual(lc.payloads.length, 0, 'continue reuses too');
      await run([aiMsg('她在巴黎'), u]);
      await run([aiMsg('她在东京'), u], 'regenerate');
      assert.strictEqual(lc.payloads[0]?.recentChat[0].text, '她在东京', 'editing prior dialogue invalidates the cached retrieval');
      await run([aiMsg('她在东京'), u, aiMsg('待替换的回复')], 'swipe');
      assert.strictEqual(lc.payloads.length, 0, 'only the trailing reply changed');
      await run([{ ...u, mes: '塔顶那一夜发生了什么？说详细点' }]);
      assert.strictEqual(lc.payloads.length, 1, 'an edited user message searches again');
      settings.maxOrder = 3;
      await run([{ ...u, mes: '塔顶那一夜发生了什么？说详细点' }]);
      assert.strictEqual(lc.payloads.length, 1, 'changing retrieval settings searches again');
      settings.maxOrder = 0;
      settings.reuseOnReroll = false;
      await run([u]);
      await run([u]);
      assert.strictEqual(lc.payloads.length, 1, 'reuseOnReroll=false searches every time');
      settings.reuseOnReroll = true;
      // A skipped (no-hit) retrieval should also be reused on reroll instead of searching again.
      const okResult = lc.searchResult;
      lc.searchResult = () => ({ skip: true, reason: '无相关条目', took_ms: 1, turns: 1, scenes: [], chunks: [], outlines: [] });
      const s = userMsg('今天天气真不错');
      await run([s]);
      assert.strictEqual(lc.payloads.length, 1, 'initial skip searches once');
      await run([s, aiMsg('是啊')], 'swipe');
      assert.strictEqual(lc.payloads.length, 0, 'reroll after a skipped retrieval must reuse the skip instead of searching again');
      assert(lc.prompts.some((p) => p.tag === 'lorecodex_context' && p.text === ''), 'reused skip keeps injection cleared');
      lc.searchResult = okResult;
      // A failed search leaves nothing to reuse.
      lc.searchResult = () => { throw new Error('boom'); };
      const v = userMsg('失败之后再重roll');
      await run([v]);
      lc.searchResult = okResult;
      await run([v]);
      assert.strictEqual(lc.payloads.length, 1, 'a failed retrieval must not be cached');
    }

    // 10) Parallel LoreSense semantic worldbook pipeline injects <loresense_worldbook> at Depth 3 and clears when disabled.
    {
      lc.worldbooks = {
        demo_wb: {
          entries: {
            '0': { uid: 0, comment: '霜鸣刃', key: ['霜鸣刃'], content: '寒铁锻造的长剑，能斩断以太屏障。', constant: false, disable: false, order: 100 },
          },
        },
      };
      settings.loreSenseEnabled = true;
      settings.loreSenseMode = 'local';
      await run([userMsg('拔出霜鸣刃迎战！')]);
      const lsPrompt = lc.prompts.find((p) => p.tag === 'loresense_worldbook');
      assert(lsPrompt && lsPrompt.text.includes('霜鸣刃') && lsPrompt.depth === 3, 'LoreSense must inject matched worldbook entry at depth 3');
      const lsSnap = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnap && lsSnap.selected.length === 1 && lsSnap.selected[0].title === '霜鸣刃', 'LoreSense snapshot must expose selected entries');
      assert(lsSnap.selected[0].sources.includes('keyword') && lsSnap.selected[0].reason.includes('霜鸣刃'), 'LoreSense snapshot must expose why each entry was selected');

      // A superseded worldbook load must not clear the later injection when it resolves empty.
      {
        const currentBook = lc.worldbooks.demo_wb;
        let finishOldLoad;
        lc.worldbooks.demo_wb = new Promise((resolve) => { finishOldLoad = resolve; });
        const oldTurn = run([userMsg('旧请求')]);
        await new Promise((resolve) => setImmediate(resolve));
        lc.worldbooks.demo_wb = currentBook;
        await run([userMsg('新的霜鸣刃请求')]);
        const latest = lc.prompts.find((p) => p.tag === 'loresense_worldbook');
        assert(latest?.text.includes('霜鸣刃'), 'newer worldbook must inject');
        finishOldLoad(null);
        await oldTurn;
        assert.deepStrictEqual(lc.prompts.filter((p) => p.tag === 'loresense_worldbook'), [latest]);
      }

      // 10a) LoreSense swipe cache must hit even when ctx.chat still holds the AI reply being swiped AND entry has sticky/cooldown.
      lc.worldbooks = {
        demo_wb: {
          entries: {
            '0': { uid: 0, comment: '霜鸣刃', key: ['霜鸣刃'], content: '寒铁锻造的长剑，能斩断以太屏障。', constant: false, disable: false, order: 100, sticky: 2, cooldown: 2 },
          },
        },
      };
      const lsUser = userMsg('再试一次拔出霜鸣刃！');
      await run([lsUser], 'normal');
      const lsSnapFirst = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnapFirst && !lsSnapFirst.reused && lsSnapFirst.selected.length === 1, 'first LoreSense turn must not be marked reused');
      // Simulate real ST swipe: ctx.chat still has the old AI reply at tail while interceptor `chat` has popped it.
      lc.prompts.length = 0;
      lc.payloads.length = 0;
      lc.context.chat = [lsUser, aiMsg('第一次生成的回复，准备向右滑重roll')];
      await interceptor([lsUser], 8192, () => {}, 'swipe');
      const lsSnapSwipe = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnapSwipe && lsSnapSwipe.reused === true && lsSnapSwipe.selected.length === 1, 'LoreSense swipe with trailing AI reply in ctx.chat and sticky/cooldown must reuse cache');
      // Also verify reuseOnReroll=false bypasses LoreSense swipe cache.
      settings.reuseOnReroll = false;
      lc.prompts.length = 0;
      lc.payloads.length = 0;
      lc.context.chat = [lsUser, aiMsg('第二次生成的回复')];
      await interceptor([lsUser], 8192, () => {}, 'swipe');
      const lsSnapNoReuse = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnapNoReuse && lsSnapNoReuse.reused === false, 'reuseOnReroll=false must bypass LoreSense swipe cache');
      settings.reuseOnReroll = true;

      // 10a-2) Hidden leading system messages (e.g. summarized/hidden floors in long chats) must NOT cause
      // resolveRawMessagesForTurn to slice the leading hidden floors and return "无有效对话内容".
      const hiddenPrefix = Array.from({ length: 20 }, (_, i) => ({ is_user: i % 2 === 0, is_system: true, name: '旧楼层', mes: `已隐藏历史 ${i}` }));
      const visibleTail = [aiMsg('前文可见回复'), userMsg('我再次握紧了霜鸣刃。')];
      lc.context.chat = [...hiddenPrefix, ...visibleTail];
      settings.reuseOnReroll = true;
      await interceptor(visibleTail, 4096, () => {}, 'normal');
      const lsSnapHidden = globalThis.__loreCodexTestHooks.getLastLoreSenseSnapshot();
      assert(lsSnapHidden && !lsSnapHidden.skipped && lsSnapHidden.selected.length === 1 && lsSnapHidden.selected[0].title === '霜鸣刃', 'LoreSense must read visible tail when leading chat floors are hidden (is_system=true)');

      // 10b) ACU_SKILL_META comment parsing: clean title, skill card for scoring, lossless export, compact rerank query.
      const { parseWorldbookJson, buildScanCardText, exportWorldbookJson } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'loresense', 'worldbook_adapter.js')).href);
      const { runSemanticWorldbookSearch } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'loresense', 'retrieval_engine.js')).href);
      {
        const entries = [
          { id: 'a', title: 'First', keys: ['entrypoint'], content: 'Visit MUSEUM and blocked.' },
          { id: 'b', title: 'Museum', content: 'Follow the trail.' },
          { id: 'c', title: 'Archive', keys: ['Trail'], content: 'Return to First.' },
          { id: 'd', title: 'Blocked', excludeRecursion: true, content: 'Hidden.' },
        ];
        const expand = () => runSemanticWorldbookSearch({
          entries, chatMessages: [userMsg('entrypoint')], config: { mode: 'local', bypassCache: true },
        });
        const linked = await expand();
        assert.deepStrictEqual(linked.selected.map((c) => c.id), ['a', 'b', 'c'], 'follow two hops, exclude blocked targets');
        assert(linked.selected[2].provenance.includes('Trail'), 'keep original keyword casing in provenance');
        entries[1].preventRecursion = true;
        assert.deepStrictEqual((await expand()).selected.map((c) => c.id), ['a', 'b'], 'stop at preventRecursion');
        entries[0].content = 'Nothing nearby.';
        assert.deepStrictEqual((await expand()).selected.map((c) => c.id), ['a'], 'edits must change outgoing links immediately');
      }
      const rawSkillComment = '可露凯装备\n\n<!-- ACU_SKILL_META_START\n{"version":1,"description":"记录可露凯随身战术装具。","triggerWhen":"当剧情涉及可露凯拔枪或战斗时触发。"}\nACU_SKILL_META_END -->\n\n<!-- ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\n{"version":1}\nACU_AGENT_WORLDBOOK_TAKEOVER_META_END -->';
      const parsedSkillBook = parseWorldbookJson({
        entries: {
          '0': { uid: 0, comment: rawSkillComment, key: ['可露凯'], content: '超长正文'.repeat(400), constant: false, disable: false },
        },
      }, { bookId: 'skill_test', bookName: 'SkillTest' });
      const skillEntry = parsedSkillBook.entries[0];
      assert.strictEqual(skillEntry.title, '可露凯装备', 'ACU_SKILL_META comments must be stripped from entry title');
      assert.strictEqual(skillEntry.skillMeta?.triggerWhen, '当剧情涉及可露凯拔枪或战斗时触发。', 'ACU_SKILL_META triggerWhen must be parsed');
      const skillCard = buildScanCardText(skillEntry);
      assert(skillCard.includes('摘要:记录可露凯随身战术装具。') && skillCard.includes('触发时机:当剧情涉及可露凯拔枪或战斗时触发。') && !skillCard.includes('超长正文'), 'buildScanCardText must use concise skillMeta instead of raw long body');
      const reExported = exportWorldbookJson(parsedSkillBook);
      assert.strictEqual(reExported.entries['0'].comment, rawSkillComment, 'exportWorldbookJson must preserve original ACU_SKILL_META comment losslessly');

      let capturedDecisionBody = null;
      const decRes = await runSemanticWorldbookSearch({
        entries: parsedSkillBook.entries,
        chatMessages: [
          aiMsg('前文长描写'.repeat(400)),
          userMsg('可露凯立刻拔枪掩护！'),
        ],
        config: {
          mode: 'decision',
          decisionBase: 'https://api.subq.ai/v1/systemone',
          decisionKey: 'sk-test',
          decisionModel: 'subq-snap-1.3',
          bypassCache: true,
        },
        fetchImpl: async (_url, init) => {
          capturedDecisionBody = JSON.parse(init.body);
          // Conservative need=0.18 with relevant score=2 must still pass
          return { ok: true, json: async () => ({ answers: { r_0: { score: 2 }, v_0: { noul: 0.75 }, n_0: { noul: 0.18 } } }) };
        },
      });
      const decState = String(capturedDecisionBody?.state || capturedDecisionBody?.input || '');
      assert(decState.includes('可露凯立刻拔枪掩护'), 'Decision input must keep latest user turn');
      assert(decState.includes('触发时机:') && !decState.includes('超长正文'), 'Decision scan card must use skillMeta instead of raw long body');
      assert.strictEqual(decRes.selected.length, 1, 'Relevant entry with conservative need must not be choked');
      assert.strictEqual(decRes.trace.skillMetaCount, 1, 'trace must report skillMetaCount');

      // 10c) Incremental LLM Skill metadata builder & cache merger.
      const { generateWorldbookSkillMeta, mergeCachedSkillMeta } = await import(pathToFileURL(path.join(EXT_SRC, 'engine', 'loresense', 'skill_builder.js')).href);
      const plainBook = parseWorldbookJson({
        entries: {
          '0': { uid: 0, comment: rawSkillComment, key: ['可露凯'], content: '已有原生 skillMeta', constant: false, disable: false },
          '1': { uid: 1, comment: '艾莫号', key: ['艾莫号'], content: '指挥官的移动基地车，停泊在污染区边缘。', constant: false, disable: false },
        },
      }, { bookId: 'plain_test', bookName: 'PlainTest' });
      let skillLlmCalls = 0;
      const buildRes = await generateWorldbookSkillMeta({
        entries: plainBook.entries,
        existingCache: {},
        llmCfg: { chatBase: 'https://mock.llm/v1', chatKey: 'sk-test', chatModel: 'mock-model' },
        fetchImpl: async () => {
          skillLlmCalls++;
          return {
            ok: true,
            json: async () => ({
              choices: [{
                message: {
                  content: JSON.stringify({
                    items: [{
                      uid: '1',
                      description: '指挥官的移动基地车艾莫号。',
                      triggerWhen: '当剧情涉及返回基地、整备或艾莫号停泊时触发。',
                    }],
                  }),
                },
              }],
            }),
          };
        },
      });
      assert.strictEqual(skillLlmCalls, 1, 'must call LLM only for entries without native ACU_SKILL_META');
      assert.strictEqual(buildRes.nativeCount, 1, 'native ACU_SKILL_META entry must be skipped');
      assert.strictEqual(buildRes.built, 1, 'missing entry must be built');
      const rebuildRes = await generateWorldbookSkillMeta({
        entries: plainBook.entries,
        existingCache: buildRes.cache,
        llmCfg: { chatBase: 'https://mock.llm/v1', chatKey: 'sk-test', chatModel: 'mock-model' },
        fetchImpl: async () => { throw new Error('should not call LLM when cache hits'); },
      });
      assert.strictEqual(rebuildRes.cachedCount, 1, 'second run must hit cache with 0 LLM calls');
      const mergedEntries = mergeCachedSkillMeta(plainBook.entries, buildRes.cache);
      assert.strictEqual(mergedEntries[1].skillMeta?.triggerWhen, '当剧情涉及返回基地、整备或艾莫号停泊时触发。', 'merged entry must expose cached triggerWhen');
      assert(buildScanCardText(mergedEntries[1]).includes('触发时机:当剧情涉及返回基地'), 'scan card must use cached skillMeta');

      // 10d) External DB/machine-ID entries (e.g. TavernDB-ACU summaries / AM0001 keys) must be skipped by LoreSense & Skill builder, and <本轮用户输入> unwrapped.
      const mixedBook = parseWorldbookJson({
        entries: {
          '0': { uid: 0, comment: 'TavernDB-ACU-CustomExport-纪要-1', key: ['AM0001'], content: '历史纪要正文', constant: false, disable: false },
          '1': { uid: 1, comment: '普通记忆条目', key: ['MEM_02'], content: '纯机器编号触发条目', constant: false, disable: false },
          '2': { uid: 2, comment: '霜鸣刃', key: ['霜鸣刃'], content: '寒铁长剑', constant: false, disable: false },
        },
      }, { bookId: 'mixed_test', bookName: 'MixedTest' });
      const extRes = await runSemanticWorldbookSearch({
        entries: mixedBook.entries,
        chatMessages: [
          userMsg('以下是用户的本轮输入：<本轮用户输入>拔出霜鸣刃</本轮用户输入>\n以下输入的代码为相关记忆：\n<recall># 记忆召回\nAM0001</recall>'),
        ],
        config: { mode: 'local', bypassCache: true },
      });
      assert.strictEqual(extRes.trace.activeGreenEntries, 1, 'external DB/machine-ID entries must not enter semantic scan pool');
      assert.strictEqual(extRes.trace.skippedExternalCount, 2, 'skippedExternalCount must track excluded external entries');
      assert.strictEqual(extRes.trace.query.latestUserText, '拔出霜鸣刃', '<本轮用户输入> must be extracted cleanly');
      assert.strictEqual(extRes.selected.length, 1 && extRes.selected[0].title === '霜鸣刃' ? 1 : 0, 'only real worldbook entry should be selected');
      const lcPrompt = lc.prompts.find((p) => p.tag === 'lorecodex_context' && p.text);
      assert(lcPrompt, 'LoreCodex tree retrieval must still run in parallel');
      settings.loreSenseEnabled = false;
      await run([userMsg('关掉世界书语义接管')]);
      const clearedLs = lc.prompts.find((p) => p.tag === 'loresense_worldbook' && p.text === '');
      assert(clearedLs, 'disabling loreSenseEnabled must clear previous <loresense_worldbook> injection');

      // Error in LoreSense must clear previous injection rather than leaving stale entries behind.
      settings.loreSenseEnabled = true;
      await run([userMsg('再次拔出霜鸣刃！')]);
      assert(lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text.includes('霜鸣刃')));
      const savedWb = lc.worldbooks;
      lc.worldbooks = new Proxy({}, { get() { throw new Error('wb-read-fail'); } });
      await run([userMsg('触发世界书读取异常')]);
      lc.worldbooks = savedWb;
      assert(lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text === ''), 'error in LoreSense must clear stale injection');

      // 11) Zero-config auto-cleaning (ST reasoning delimiters + keyword CoT/status tags) + custom stripTags override.
      lc.context.powerUserSettings = { reasoning: { prefix: '【思考】', suffix: '【/思考】' } };
      settings.stripTags = '';
      await run([
        aiMsg('【思考】酒馆原生定界符里提到霜鸣刃【/思考】<antThinking>Claude思考</antThinking><seed:think>Seed思考</seed:think><剧情推演>推演霜鸣刃</剧情推演><status_bar>HP:100</status_bar><正文>她轻轻点了点头。</正文>'),
        userMsg('<思考过程>用户侧思考</思考过程>我们出发吧'),
      ]);
      assert.strictEqual(lc.payloads.length, 1, 'auto-clean search runs');
      let sp = lc.payloads[0];
      assert.strictEqual(sp.query, '我们出发吧', 'auto-clean strips CoT tag from user query');
      assert.strictEqual(sp.recentChat[0].text, '她轻轻点了点头。', 'auto-clean strips ST reasoning delimiters and arbitrary CoT/status tags while preserving <正文>');
      assert(!lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text.includes('霜鸣刃')), 'auto-clean prevents LoreSense from matching keywords inside stripped CoT');

      // Custom stripTags still strips uncommon tags that do not contain CoT keywords.
      settings.stripTags = '<xyz>, 秘档';
      await run([
        aiMsg('<xyz>冷门隐藏块提到霜鸣刃</xyz><秘档>隐藏档案</秘档>窗外下起了雨。'),
        userMsg('<xyz>隐藏</xyz>明天见'),
      ]);
      assert.strictEqual(lc.payloads.length, 1, 'custom stripTags search runs');
      sp = lc.payloads[0];
      assert.strictEqual(sp.query, '明天见', 'custom tag stripped from user query');
      assert.strictEqual(sp.recentChat[0].text, '窗外下起了雨。', 'custom tags stripped from AI recentChat');
      assert(!lc.prompts.some((p) => p.tag === 'loresense_worldbook' && p.text.includes('霜鸣刃')), 'custom stripTags prevents LoreSense from matching keywords inside custom stripped tags');
      delete lc.context.powerUserSettings;
      settings.stripTags = '';

      // 12) Configurable LoreSense maxEntries and maxTotalChars (including 0 = unlimited).
      const prevDemoWb = lc.worldbooks.demo_wb;
      lc.worldbooks.demo_wb = {
        entries: {
          0: { uid: 0, comment: '霜鸣刃', key: ['霜鸣刃'], content: '霜鸣刃是一柄极寒长刀，共二十五字测试正文内容啊啊啊。', constant: false, disable: false, order: 100 },
          1: { uid: 1, comment: '霜鸣剑鞘', key: ['霜鸣刃'], content: '霜鸣剑鞘能封印寒气，同样是一段用于上限验证的正文内容。', constant: false, disable: false, order: 101 },
        },
      };
      settings.loreSenseMaxEntries = 1;
      settings.loreSenseMaxChars = 0;
      await run([userMsg('同时提起霜鸣刃和剑鞘')]);
      const cappedByEntries = lc.prompts.find((p) => p.tag === 'loresense_worldbook');
      assert(cappedByEntries && cappedByEntries.text, 'maxEntries=1 must still inject top entry');
      assert.strictEqual((cappedByEntries.text.match(/^### /gm) || []).length, 1, 'loreSenseMaxEntries=1 must cap injected entries to 1');

      settings.loreSenseMaxEntries = 0;
      settings.loreSenseMaxChars = 0;
      await run([userMsg('不限上限查看霜鸣刃')]);
      const uncapped = lc.prompts.find((p) => p.tag === 'loresense_worldbook');
      assert(uncapped && (uncapped.text.match(/^### /gm) || []).length === 2, 'loreSenseMaxEntries=0 & loreSenseMaxChars=0 must allow both entries');

      settings.loreSenseMaxChars = 10;
      await run([userMsg('极小字数上限查看霜鸣刃')]);
      const tinyCap = lc.prompts.find((p) => p.tag === 'loresense_worldbook');
      assert(!tinyCap || tinyCap.text === '', 'tiny loreSenseMaxChars must skip entries exceeding char ceiling without truncating');
      lc.worldbooks.demo_wb = prevDemoWb;
      settings.loreSenseMaxChars = 16000;
      settings.loreSenseMaxEntries = 0;
      settings.loreSenseEnabled = false;

      // 13) Spoiler-gate tri-state handoff: null -> undefined (follow corpus default), 0 -> 0 (explicit off), positive -> number.
      settings.maxOrder = null;
      await run([userMsg('验证默认跟随书库防剧透')]);
      assert.strictEqual(lc.payloads.length, 1);
      assert.strictEqual(lc.payloads[0].maxOrder, undefined, 'maxOrder=null must send undefined so corpus spoiler_gate.default_max_order applies');
      settings.maxOrder = 0;
      await run([userMsg('验证显式关闭防剧透')]);
      assert.strictEqual(lc.payloads.length, 1);
      assert.strictEqual(lc.payloads[0].maxOrder, 0, 'maxOrder=0 must send 0 so /loreorder off overrides corpus default_max_order');
      settings.maxOrder = 5;
      await run([userMsg('验证显式防剧透上限')]);
      assert.strictEqual(lc.payloads.length, 1);
      assert.strictEqual(lc.payloads[0].maxOrder, 5, 'positive maxOrder must pass through intact');
      settings.maxOrder = null;
    }

    console.log('  PASS: interceptor retrieval uses literal user text only; stale injections cleared; quiet/depth handled; progress chip shown/removed; reroll reuses the last retrieval; LoreSense parallel worldbook pipeline verified');
  } finally {
    fs.rmSync(stRoot, { recursive: true, force: true });
    delete globalThis.__lc;
    delete globalThis.__loreCodexTestHooks;
    delete globalThis.loreCodexGenerateInterceptor;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  testStExtension().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
