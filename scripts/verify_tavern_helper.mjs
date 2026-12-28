import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';

const {version} = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url)));
const data = JSON.parse(readFileSync(new URL('../dist/LoreCodex-v' + version + '-酒馆助手.json', import.meta.url)));
let moduleBlob, unload;
const ctx = {chatId:'test', chat:[]};
const events = new EventEmitter();
const types = new Proxy({}, {get: (_, key) => key});
const element = {remove(){}, closest(){return this}, off(){}, val(){return 'hello'}};
const host = {
    document:{createElement:()=>({...element}), head:{append(){}}},
    URL:{createObjectURL(blob){moduleBlob = blob; return 'blob:test'}, revokeObjectURL(){}},
    AbortController, Blob,
};
runInNewContext(data.content, {window:{parent:host, addEventListener(name,fn){if(name==='pagehide') unload=fn}}});
Object.assign(globalThis, {
    window:globalThis, document:host.document, location:new URL('https://test.invalid/'),
    __lcHelper:host.__lcHelper, jQuery(){}, $:()=>element,
    mockST:{eventSource:events, event_types:types, getContext:()=>ctx, extension_settings:{},
        extension_prompt_types:{IN_CHAT:1}, extension_prompt_roles:{SYSTEM:0}, setExtensionPrompt(){}},
});
const code = (await moduleBlob.text()).replaceAll('import(new URL(', 'globalThis.mockImport(new URL(');
globalThis.mockImport = async () => mockST;
try {
    await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
} catch (e) { console.error(e.message); process.exit(1); }
assert.equal(typeof window.loreCodexGenerateInterceptor, 'function');
const calls = [];
window.loreCodexGenerateInterceptor = async (chat, size, abort, type) => calls.push([type, chat.length]);
const emit = async (name,...args) => { for (const fn of events.listeners(name)) await fn(...args); };
await emit('GENERATION_AFTER_COMMANDS','normal',{},true);
await emit('GENERATION_AFTER_COMMANDS','normal',{});
assert.equal(calls.length,0);
ctx.chat.push({is_user:true,mes:'hello'});
await emit('MESSAGE_SENT');
await emit('MESSAGE_SENT');
await emit('GENERATION_AFTER_COMMANDS','swipe',{});
assert.deepEqual(calls,[['normal',1],['swipe',1]]);
unload();
assert.equal(events.listenerCount('GENERATION_AFTER_COMMANDS'),0);
assert.equal(window.loreCodexGenerateInterceptor,undefined);
console.log('PASS helper import, message timing, swipe, unload');
