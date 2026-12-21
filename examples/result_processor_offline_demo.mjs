// Offline runnable demo for LoreCodex Third-Party Result Processors v1.
// Uses a deterministic static suggestion instead of an external LLM API (no API keys required).
import {
    createResultProcessorRegistry,
    installGlobalApi,
    projectTurnSnapshot,
    runResultProcessors,
} from '../extension/st-tree-lore/engine/result_processors.js';
import { assembleUnifiedPrompt } from '../extension/st-tree-lore/engine/knowledge_layer.js';

// 1) Simulate LoreCodex installing globalThis.LoreCodex v1.
let savedConfig = {};
const registry = createResultProcessorRegistry({
    getConfig: () => savedConfig,
    setConfig: (next) => { savedConfig = next; },
});
const fakeWindow = new EventTarget();
const fakeGlobal = { Event, CustomEvent };

// 2) Companion extension connects (works regardless of load order).
let unregister;
function connect() {
    const lc = fakeGlobal.LoreCodex;
    if (unregister || lc?.apiVersion !== 1) return;
    unregister = lc.registerProcessor({
        id: 'lc-plus-offline-demo',
        label: 'LC Plus (Offline Demo)',
        priority: 100,
        async process(ctx, signal) {
            if (signal.aborted || (!ctx.characters.length && !ctx.scenes.length)) return;
            const names = ctx.characters.map((c) => `${c.name}(${c.kind})`).join('、') || '无指定人物';
            const nodes = ctx.scenes.map((s) => s.nodeId).join(', ') || '无原幕';
            return {
                append: `演出提示：本轮涉及人物【${names}】，参考原幕 [${nodes}]，对话保持克制与当下视角。`,
            };
        },
    });
}

fakeWindow.addEventListener('lorecodex:ready', connect);
installGlobalApi(fakeGlobal, registry, { targetWindow: fakeWindow });
connect();

// 3) User enables authorization in LoreCodex -> 第三方处理器 settings.
registry.setEnabled('lc-plus-offline-demo', true);

// 4) Run one synthetic turn and assemble the final prompt inside LoreCodex's XML wrapper.
const turn = projectTurnSnapshot({
    requestId: 'lc_req_demo_1',
    retrievalId: 'lc_ret_demo_1',
    chatId: 'demo-chat',
    corpusId: 'demo-chronicles',
    generationType: 'normal',
    userFloor: 0,
    targetFloor: null,
    swipeId: null,
    cacheHit: false,
    query: '苏璃在观测塔提过什么？',
    maxOrder: 3,
    scenes: [
        { node_id: '0001', arc_id: 'arc_1', title: '观测塔', order: 2, text: '苏璃望向星港灯火，没有回头。' },
    ],
    characters: [
        { id: '@canon-demo', name: '苏璃', kind: 'canon', body: '## 性格\n冷静克制。', sliced: true },
    ],
});

const result = await runResultProcessors({ registry, turn });
const assembled = assembleUnifiedPrompt({
    framing: { xmlTag: 'lore_source_reference', header: '【原作参考】', priorityRule: '【本局优先】' },
    data: {
        max_order: 3,
        scenes: [{ node_id: '0001', arc_title: '第一章', title: '观测塔', order: 2, text: '苏璃望向星港灯火，没有回头。' }],
    },
    processorSections: result.blocks,
});

console.log('=== Processor Reports ===');
console.log(JSON.stringify(result.reports, null, 2));
console.log('\n=== Final Unified Prompt ===');
console.log(assembled.text);

// 5) Clean disconnect.
fakeWindow.removeEventListener('lorecodex:ready', connect);
unregister?.();
