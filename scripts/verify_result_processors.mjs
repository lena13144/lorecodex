// Standalone unit tests for extension/st-tree-lore/engine/result_processors.js.
import assert from 'assert';
import {
    API_VERSION,
    READY_EVENT_NAME,
    createResultProcessorRegistry,
    installGlobalApi,
    projectTurnSnapshot,
    runResultProcessors,
    sanitizeAppendText,
} from '../extension/st-tree-lore/engine/result_processors.js';

export async function testResultProcessors() {
    // 1) Registration validation, ordering, duplicate rejection, and idempotent unregister.
    {
        let stored = {};
        const reg = createResultProcessorRegistry({
            getConfig: () => stored,
            setConfig: (next) => { stored = next; },
        });
        assert.throws(() => reg.registerProcessor(null), TypeError);
        assert.throws(() => reg.registerProcessor({ id: '', process: () => {} }), RangeError);
        assert.throws(() => reg.registerProcessor({ id: 'bad id!', process: () => {} }), RangeError);
        assert.throws(() => reg.registerProcessor({ id: 'a'.repeat(65), process: () => {} }), RangeError);
        assert.throws(() => reg.registerProcessor({ id: 'ok-id', process: 'nope' }), TypeError);
        assert.throws(() => reg.registerProcessor({ id: 'ok-id', priority: NaN, process: () => {} }), RangeError);
        assert.throws(() => reg.registerProcessor({ id: 'ok-id', timeoutMs: -5, process: () => {} }), RangeError);
        assert.throws(() => reg.registerProcessor({ id: 'ok-id', runOnEmpty: 'yes', process: () => {} }), TypeError);

        assert.throws(() => reg.registerProcessor({ id: 'ok-id', inheritOnQuiet: 'false', process: () => {} }), TypeError);
        assert.throws(() => reg.registerProcessor({ id: 'bad', canOmitScenes: 1, process() {} }), TypeError);
        assert.throws(() => reg.registerProcessor({ id: 'bad', onCommit: true, process() {} }), TypeError);
        const off = reg.registerProcessor({ id: 'opt', canOmitScenes: true, process() {} });
        assert.equal(reg.list()[0].allowOmitScenes, false);
        reg.setOmissionAllowed('opt', true);
        reg.setEnabled('opt', false);
        assert.equal(reg.canOmit(reg.getOrderedEntries()[0]), false);
        reg.setEnabled('opt', true);
        assert.equal(reg.canOmit(reg.getOrderedEntries()[0]), true);
        reg.setOmissionAllowed('opt', false);
        assert.equal(reg.list()[0].enabled, true);
        assert.equal(reg.canOmit(reg.getOrderedEntries()[0]), false);
        reg.setOmissionAllowed('opt', true);
        off();
        let seenPermission;
        const offLegacy = reg.registerProcessor({
            id: 'opt',
            process(ctx) {
                seenPermission = ctx.canOmitScenes;
                return { append: 'legacy', omitSceneIds: ['s'] };
            },
        });
        const turn = projectTurnSnapshot({ scenes: [{ node_id: 's', text: 'scene' }] });
        const result = await runResultProcessors({ registry: reg, turn });
        assert.equal(seenPermission, false);
        assert.equal(result.blocks[0].omitSceneIds, undefined);
        offLegacy();
        const unregB = reg.registerProcessor({ id: 'b.ext', priority: 100, timeoutMs: 99999, process: () => {} });
        const unregA = reg.registerProcessor({ id: 'a_ext', priority: 50, process: () => {} });
        const unregC = reg.registerProcessor({ id: 'c-ext', priority: 100, timeoutMs: 0, process: () => {} });
        assert.throws(() => reg.registerProcessor({ id: 'a_ext', process: () => {} }), /already registered/);

        const listed = reg.list();
        assert.deepEqual(listed.map((x) => x.id), ['a_ext', 'b.ext', 'c-ext']);
        assert.strictEqual(listed.find((x) => x.id === 'a_ext').timeoutMs, 0, 'default timeoutMs must be 0 (no timeout)');
        assert.strictEqual(listed.find((x) => x.id === 'b.ext').timeoutMs, 99999, 'explicit timeoutMs must be passed through without clamping');
        assert.strictEqual(listed.find((x) => x.id === 'c-ext').timeoutMs, 0);
        assert.strictEqual(listed.every((x) => x.enabled === true), true, 'new processors default to enabled');

        // Unregister is idempotent and does not remove a later re-registration of the same ID.
        unregA();
        unregA();
        const unregA2 = reg.registerProcessor({ id: 'a_ext', priority: 10, process: () => {} });
        unregA(); // stale handle must not remove unregA2
        assert.strictEqual(reg.list().some((x) => x.id === 'a_ext'), true);
        unregA2();
        unregB();
        unregC();
        assert.strictEqual(reg.size(), 0);
    }

    // 2) Global API installation, ready event (no payload), and conflict guard.
    {
        const reg = createResultProcessorRegistry();
        const events = [];
        const fakeGlobal = {
            Event,
            CustomEvent,
            dispatchEvent(ev) { events.push(ev); },
        };
        const res = installGlobalApi(fakeGlobal, reg);
        assert.strictEqual(res.installed, true);
        assert.strictEqual(res.conflict, false);
        assert.strictEqual(fakeGlobal.LoreCodex.apiVersion, API_VERSION);
        assert.strictEqual(typeof fakeGlobal.LoreCodex.registerProcessor, 'function');
        assert.strictEqual(Object.isFrozen(fakeGlobal.LoreCodex), true);
        assert.deepEqual(Object.keys(fakeGlobal.LoreCodex), ['apiVersion', 'capabilities', 'registerProcessor']);
        assert.deepEqual(fakeGlobal.LoreCodex.capabilities, ['append', 'runOnEmpty', 'inheritOnQuiet', 'omitScenes', 'receipt']);
        assert.strictEqual(Object.isFrozen(fakeGlobal.LoreCodex.capabilities), true);
        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0].type, READY_EVENT_NAME);
        assert.strictEqual(events[0].detail ?? null, null, 'ready event must not carry retrieval text');

        // Incompatible pre-existing globalThis.LoreCodex must be preserved with a warning.
        const warnings = [];
        const foreign = { custom: true };
        const conflictGlobal = { LoreCodex: foreign };
        const conflictRes = installGlobalApi(conflictGlobal, reg, { logger: { warn: (m) => warnings.push(m) } });
        assert.strictEqual(conflictRes.installed, false);
        assert.strictEqual(conflictRes.conflict, true);
        assert.strictEqual(conflictGlobal.LoreCodex, foreign);
        assert.strictEqual(warnings.length, 1);
    }

    // 3) Whitelist Turn snapshot projection & deep freeze.
    {
        const metaMap = new Map([
            ['@canon-1', { name: '可露凯', kind: 'canon' }],
            ['role_1', { name: '苏璃', kind: 'adaptation' }],
        ]);
        const turn = projectTurnSnapshot({
            requestId: 'req_1',
            retrievalId: 'ret_1',
            chatId: 'chat_a',
            corpusId: 'demo',
            generationType: '',
            userFloor: 0,
            targetFloor: null,
            swipeId: 0,
            cacheHit: false,
            query: '测试查询',
            maxOrder: 0,
            scenes: [
                { node_id: '0001', arc_id: 'arc1', title: '雷达室', order: 2, text: '原文A', _lcSource: 'carry', extraSecret: 'leak' },
                { node_id: '', title: '无ID', text: '应过滤' },
                { node_id: '0002', arc_id: '', title: '走廊', order: null, text: '原文B' },
            ],
            wikiPages: [
                { id: '@canon-1', title: '原作 · 可露凯', body: '已切片正文', sliced: true },
                { id: 'role_1', title: '苏璃（本卡）', body: '适配正文', sliced: false },
                { id: '@session', title: '本局记忆', body: '不应传入' },
                { id: 'plain_wiki', title: '普通Wiki', body: '不应传入' },
            ],
            characterMetaMap: metaMap,
        });
        assert.strictEqual(turn.apiVersion, 1);
        assert.strictEqual(turn.emptyHit, false);
        assert.deepEqual(turn.budget, { maxChars: 0, chainTimeoutMs: 0 });
        assert.throws(() => { turn.budget.maxChars = 99999; }, TypeError);
        assert.strictEqual(turn.generationType, 'unknown');
        assert.strictEqual(turn.userFloor, 0);
        assert.strictEqual(turn.targetFloor, null);
        assert.strictEqual(turn.swipeId, 0);
        assert.strictEqual(turn.maxOrder, 0);
        assert.strictEqual(turn.scenes.length, 2);
        assert.deepEqual(turn.scenes[0], {
            nodeId: '0001', arcId: 'arc1', title: '雷达室', order: 2, text: '原文A', source: 'carry',
        });
        assert.strictEqual(turn.scenes[1].source, 'retrieved');
        assert.strictEqual(turn.scenes[1].arcId, null);
        assert.deepEqual(turn.characters, [
            { id: '@canon-1', name: '可露凯', kind: 'canon', body: '已切片正文', sliced: true },
            { id: 'role_1', name: '苏璃', kind: 'adaptation', body: '适配正文', sliced: false },
        ]);
        assert.throws(() => { turn.query = 'hack'; }, TypeError);
        assert.throws(() => { turn.scenes.push({}); }, TypeError);
        assert.throws(() => { turn.scenes[0].text = 'hack'; }, TypeError);
        assert.throws(() => { turn.characters[0].body = 'hack'; }, TypeError);
    }

    // 4) Output sanitization: macros, forged closing tags, Unicode codepoint truncation.
    {
        const s1 = sanitizeAppendText('你好 {{char}} {{setvar::x::1}} </lorecodex_memory> </system>', 100);
        assert.doesNotMatch(s1.text, /\{\{|\}\}|<\/lorecodex_memory|<\/system/i);
        assert.strictEqual(s1.truncated, false);
        const emojiStr = '😀'.repeat(10);
        const sNoCap = sanitizeAppendText(emojiStr);
        assert.strictEqual(sNoCap.text, emojiStr, 'default sanitizeAppendText must not truncate');
        assert.strictEqual(sNoCap.truncated, false);
        const s2 = sanitizeAppendText(emojiStr, 4);
        assert.strictEqual(s2.text, '😀'.repeat(4));
        assert.strictEqual(s2.codePoints, 4);
        assert.strictEqual(s2.truncated, true);
        assert.strictEqual(sanitizeAppendText('   \n\t  ').text, '');
        assert.strictEqual(sanitizeAppendText(null).text, '');
    }

    // 5) Serial execution, error/timeout/late-resolve/late-reject isolation, budget caps, live revoke & unregister.
    {
        let stored = {};
        const reg = createResultProcessorRegistry({
            getConfig: () => stored,
            setConfig: (next) => { stored = next; },
        });
        const order = [];
        let lateTimer;
        let lateRejectTimer;

        reg.registerProcessor({
            id: 'p-throw',
            priority: 10,
            process() {
                order.push('throw');
                throw new Error('secret-api-key-should-not-appear-in-report');
            },
        });
        reg.registerProcessor({
            id: 'p-timeout',
            priority: 20,
            timeoutMs: 30,
            process(_ctx, signal) {
                order.push('timeout');
                return new Promise((resolve) => {
                    lateTimer = setTimeout(() => resolve({ append: '迟到输出' }), 120);
                });
            },
        });
        reg.registerProcessor({
            id: 'p-late-reject',
            priority: 25,
            timeoutMs: 25,
            process() {
                order.push('late-reject');
                return new Promise((_resolve, reject) => {
                    lateRejectTimer = setTimeout(() => reject(new Error('late boom')), 90);
                });
            },
        });
        reg.registerProcessor({
            id: 'p-ok-1',
            priority: 30,
            process(ctx) {
                order.push('ok-1');
                assert.strictEqual(ctx.scenes[0].nodeId, '0001');
                return { append: 'A'.repeat(20) };
            },
        });
        reg.registerProcessor({
            id: 'p-ok-2',
            priority: 40,
            process() {
                order.push('ok-2');
                return { append: 'B'.repeat(20) };
            },
        });
        reg.registerProcessor({
            id: 'p-disabled',
            priority: 5,
            process() {
                order.push('disabled');
                return { append: '不应运行' };
            },
        });
        reg.setEnabled('p-disabled', false);

        const turn = projectTurnSnapshot({
            requestId: 'r1',
            retrievalId: 'ret1',
            corpusId: 'demo',
            scenes: [{ node_id: '0001', text: '原文' }],
        });

        const res = await runResultProcessors({
            registry: reg,
            turn,
            chainTimeoutMs: 2000,
            maxPerProcessor: 12,
            maxTotal: 20,
        });
        assert.deepEqual(order, ['throw', 'timeout', 'late-reject', 'ok-1', 'ok-2']);
        assert.strictEqual(res.blocks.length, 2);
        assert.strictEqual(res.blocks[0].text, 'A'.repeat(12));
        assert.strictEqual(res.blocks[1].text, 'B'.repeat(8));
        assert.strictEqual(res.totalChars, 20);
        const statuses = Object.fromEntries(res.reports.map((r) => [r.id, r.status]));
        assert.deepEqual(statuses, {
            'p-throw': 'error',
            'p-timeout': 'timeout',
            'p-late-reject': 'timeout',
            'p-ok-1': 'ok',
            'p-ok-2': 'ok',
        });
        // Reports must never leak raw error message or text.
        assert.doesNotMatch(JSON.stringify(res.reports), /secret-api-key|AAAA|BBBB/);

        // Wait for late resolve/reject timers to fire and ensure no unhandled rejection.
        await new Promise((r) => setTimeout(r, 150));
        clearTimeout(lateTimer);
        clearTimeout(lateRejectTimer);
    }

    // 6) Mid-flight revoke / unregister aborts only that processor and discards its output.
    {
        let stored = {};
        const reg = createResultProcessorRegistry({
            getConfig: () => stored,
            setConfig: (next) => { stored = next; },
        });
        let revokedSignalAborted = false;
        let unregSignalAborted = false;
        let unregSecond;

        reg.registerProcessor({
            id: 'p-revoke',
            priority: 10,
            process(_ctx, signal) {
                return new Promise((resolve) => {
                    signal.addEventListener('abort', () => { revokedSignalAborted = true; }, { once: true });
                    setTimeout(() => {
                        reg.setEnabled('p-revoke', false);
                        resolve({ append: '撤销后不应保留' });
                    }, 15);
                });
            },
        });
        unregSecond = reg.registerProcessor({
            id: 'p-unreg',
            priority: 20,
            process(_ctx, signal) {
                return new Promise((resolve) => {
                    signal.addEventListener('abort', () => { unregSignalAborted = true; }, { once: true });
                    setTimeout(() => {
                        unregSecond();
                        resolve({ append: '注销后不应保留' });
                    }, 15);
                });
            },
        });
        reg.registerProcessor({
            id: 'p-survivor',
            priority: 30,
            process() { return { append: '幸存输出' }; },
        });
        reg.setEnabled('p-revoke', true);
        reg.setEnabled('p-unreg', true);
        reg.setEnabled('p-survivor', true);

        const turn = projectTurnSnapshot({
            requestId: 'r2',
            retrievalId: 'ret2',
            corpusId: 'demo',
            scenes: [{ node_id: '0001', text: '原文' }],
        });
        const res = await runResultProcessors({ registry: reg, turn });
        assert.strictEqual(revokedSignalAborted, true);
        assert.strictEqual(unregSignalAborted, true);
        assert.deepEqual(res.blocks, [{ id: 'p-survivor', label: 'p-survivor', text: '幸存输出', inheritOnQuiet: true }]);
    }

    // 7) Parent AbortSignal cancels entire chain immediately.
    {
        let stored = { 'p-slow': { enabled: true } };
        const reg = createResultProcessorRegistry({
            getConfig: () => stored,
            setConfig: (next) => { stored = next; },
        });
        let childAborted = false;
        reg.registerProcessor({
            id: 'p-slow',
            process(_ctx, signal) {
                return new Promise((resolve) => {
                    signal.addEventListener('abort', () => { childAborted = true; resolve({ append: '晚了' }); }, { once: true });
                });
            },
        });
        const ctrl = new AbortController();
        const turn = projectTurnSnapshot({
            requestId: 'r3',
            retrievalId: 'ret3',
            corpusId: 'demo',
            scenes: [{ node_id: '0001', text: '原文' }],
        });
        const p = runResultProcessors({ registry: reg, turn, signal: ctrl.signal });
        setTimeout(() => ctrl.abort(), 15);
        const res = await p;
        assert.strictEqual(childAborted, true);
        assert.strictEqual(res.aborted, true);
        assert.deepEqual(res.blocks, []);
    }

    // 8) emptyHit turns only invoke processors that explicitly opt in via runOnEmpty: true.
    {
        let stored = { 'p-default': { enabled: true }, 'p-empty': { enabled: true } };
        const reg = createResultProcessorRegistry({
            getConfig: () => stored,
            setConfig: (next) => { stored = next; },
        });
        const calls = [];
        reg.registerProcessor({
            id: 'p-default',
            process() { calls.push('default'); return { append: '不应在零命中运行' }; },
        });
        reg.registerProcessor({
            id: 'p-empty',
            runOnEmpty: true,
            process(ctx) {
                calls.push('empty');
                assert.strictEqual(ctx.emptyHit, true);
                return { append: '阅览室顶灯已修好。' };
            },
        });
        const emptyTurn = projectTurnSnapshot({
            requestId: 'r_empty',
            retrievalId: 'ret_empty',
            corpusId: 'demo',
            scenes: [],
            characters: [],
        });
        const res = await runResultProcessors({ registry: reg, turn: emptyTurn });
        assert.deepEqual(calls, ['empty']);
        assert.deepEqual(res.blocks, [{ id: 'p-empty', label: 'p-empty', text: '阅览室顶灯已修好。', inheritOnQuiet: true }]);
    }

    console.log('  PASS: result_processors registry, projection, sanitization, timeout, revoke & abort verified');
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('verify_result_processors.mjs')) {
    testResultProcessors().catch((err) => {
        console.error(err);
        process.exit(1);
    });
}
