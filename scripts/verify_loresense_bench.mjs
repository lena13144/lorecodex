// No network or credentials required. Exercise the packaged CLI as well as the repo.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loresense-bench-'));
const out = path.join(dir, 'report.json');
const suite = JSON.parse(fs.readFileSync(new URL('../benchmarks/loresense_public_sample.json', import.meta.url)));
let a = 0, d = 0;
globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/chat/completions')) {
        const c = suite.cases[a++];
        const input = body.messages[1].content;
        assert(c.messages.every(m => input.includes(m.mes)));
        assert(!input.includes('expectedIds'));
        const cards = JSON.parse(input.split('候选世界书条目 JSON：\n').at(-1));
        assert.equal(cards.length, 12);
        const index = cards.find(x => String(x.uid) === '1').index;
        const entries = a === 2 ? [1000] : [index, index];
        const content = JSON.stringify({fallbackMode:false, finalGenerationGreenlights:[{entries}]});
        return Response.json({choices:[{message:{content}}]});
    }
    d++;
    const keys = Object.keys(body.questions);
    assert.equal(keys.length,12);
    if (d === 3) return new Response('invalid key',{status:401});
    return Response.json({answers:Object.fromEntries(keys.map(k => [k,{score:0}]))});
};
process.argv = ['node','bench','--compare','--agent-base','https://agent.invalid/v1','--agent-model','mock',
    '--agent-key','mock','--decision-base','https://decision.invalid/v1/systemone','--decision-model','mock',
    '--decision-key','mock','--out',out];
await import('./bench_loresense.mjs');
const {summary,report} = JSON.parse(fs.readFileSync(out));
assert.equal(a,9);
assert.equal(d,9);
assert.equal(process.exitCode,2);
assert.equal(report[1].agentic.valid,false);
assert.equal(report[2].semantic.valid,false);
assert.deepEqual(report[0].agentic.ids,['1']);
assert.equal(report[0].semantic.count,0);
assert.equal(Object.keys(summary).length,3);
for (const item of Object.values(summary)) assert.equal(item.rounds,7);
assert.equal(report.reduce((n,r)=>n+r.expectedIds.length-r.lexical.missed.length,0),16);
fs.unlinkSync(out);
fs.rmdirSync(dir);
process.exitCode = 0;
console.log('PASS: same 9 cases, 7 comparable, 2 excluded');
