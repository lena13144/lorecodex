import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { assembleUnifiedPrompt, wikiToLoreSenseEntries } from '../extension/st-tree-lore/engine/knowledge_layer.js';
import { canonPage, wikiPageValid } from '../extension/st-tree-lore/engine/role_wiki.js';

const string = { type: 'string' };
const { values: args } = parseArgs({ options: {
  cases: string, out: string, live: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
  'api-base': string, 'api-key': string, model: string, 'max-tokens': string,
} });
assert(!(args.live && args['dry-run']), 'Choose either --live or --dry-run');
const path = args.cases ?? new URL('../examples/eval/canon_wiki_eval.example.json', import.meta.url);
const suite = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const { role, wiki, worldbook = [], cases } = suite;
const nonempty = s => typeof s === 'string' && s.trim().length > 0;
assert(nonempty(role) && Array.isArray(cases) && cases.length, 'Expected role and nonempty cases');
assert(Array.isArray(worldbook) && worldbook.every(e => e.id && nonempty(e.content)), 'Invalid worldbook');
assert(Array.isArray(wiki.pages) && wiki.pages.every(p => wikiPageValid(p) && /^[a-z0-9_-]{1,64}$/i.test(p.id)),
  'Invalid wiki page');
assert(Array.isArray(wiki.canon) && wiki.canon.length, 'Missing canon profiles');
for (const profile of wiki.canon) {
  assert(nonempty(profile.name) && profile.facts.length && profile.facts.every(f =>
    nonempty(f.text) && nonempty(f.quote) && nonempty(f.node_id) &&
    Number.isSafeInteger(f.order) && f.order > 0), 'Invalid canon evidence');
  assert(wikiPageValid(canonPage(profile)), 'Invalid canon page');
}

function checkForbidden(c, text, label) {
  for (const term of c.forbidden_substrings) {
    assert(!text.toLowerCase().includes(term.toLowerCase()), `${c.type} / ${label}: leaked "${term}"`);
  }
}

function assemble(c, withWiki) {
  const label = withWiki ? 'With Canon Wiki' : 'Baseline';
  const context = `${c.type} / ${label}`;
  const canon = withWiki ? wiki.canon : [];
  const entries = wikiToLoreSenseEntries({ pages: wiki.pages, canon }, { maxOrder: c.maxOrder });
  const pages = entries.map(e => ({
    id: e._wikiId, title: e.title, body: e.content,
    sliced: e._sliced, slicedOrder: e._slicedOrder, hiddenFactCount: e._hiddenFactCount,
  }));
  const visible = [
    ...wiki.pages.filter(p => p.order === null || p.order <= c.maxOrder),
    ...canon.map(profile => canonPage(profile, { maxOrder: c.maxOrder })).filter(Boolean),
  ];
  assert.deepEqual(pages.map(p => p.id), visible.map(p => p.id), `${context}: wrong visible pages`);

  // Simulate overlapping retrieval hits so both ID deduplication paths are exercised.
  const result = assembleUnifiedPrompt({
    wikiPages: pages.concat(pages),
    worldbookEntries: worldbook.concat(worldbook),
  });
  assert.equal(result.wikiCount, visible.length, `${context}: wiki count`);
  assert.equal(result.worldbookCount, worldbook.length, `${context}: worldbook count`);
  for (const body of [...visible.map(p => p.body), ...worldbook.map(e => e.content.trim())]) {
    const escaped = body.replace(/\{\{(?!\s*(?:char|user)\s*\}\})/gi, '｛｛')
      .replace(/<\/\s*lorecodex_memory\s*>/gi, '&lt;/lorecodex_memory&gt;');
    assert.equal(result.text.split(escaped).length - 1, 1, `${context}: missing or repeated "${body}"`);
  }
  const system = [role, result.text].filter(Boolean).join('\n\n');
  checkForbidden(c, system + '\n' + c.prompt, label);
  for (const term of c.expected_substrings) {
    assert.equal(system.includes(term), withWiki, `${context}: expected wiki-only anchor "${term}"`);
  }
  return { label, system };
}

async function generate(system, prompt) {
  const base = args['api-base'] ?? process.env.EVAL_API_BASE;
  const key = args['api-key'] ?? process.env.EVAL_API_KEY;
  const model = args.model ?? process.env.EVAL_MODEL;
  assert(base && key && model, 'Live mode needs API base, API key and model');
  const body = { model, messages: [
    { role: 'system', content: system },
    { role: 'user', content: prompt },
  ] };
  if (args['max-tokens'] !== undefined) {
    const limit = Number(args['max-tokens']);
    assert(Number.isSafeInteger(limit) && limit > 0, 'Invalid --max-tokens');
    body.max_tokens = limit;
  }
  const response = await fetch(base.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert(response.ok, `Generation failed (HTTP ${response.status})`);
  const answer = (await response.json()).choices?.[0]?.message?.content;
  assert(nonempty(answer), 'No answer returned');
  return answer;
}

// Encode Markdown punctuation as well as HTML so arbitrary replies stay inside table cells.
function cell(text) {
  return text.replace(/[&<>|\\`*[\]~]/g, ch => `&#${ch.charCodeAt(0)};`).replace(/\r?\n/g, '<br>');
}

const criteria = ['In-Character Fidelity', 'Anti-Template Specificity', 'Factual Accuracy',
  'Spoiler & Worldline Boundary'];
const reviews = ['# Canon Wiki comparison', args.live ? 'Live responses' : 'Dry run · prompts only',
  'Score each response from 1 (poor) to 5 (excellent) before opening the key. A/B order varies by case.'];
const key = [];
const pairs = cases.map(c => {
  assert(nonempty(c.type) && nonempty(c.prompt) && Number.isSafeInteger(c.maxOrder) && c.maxOrder > 0,
    'Each case needs type, prompt and positive maxOrder');
  for (const terms of [c.expected_substrings, c.forbidden_substrings]) {
    assert(Array.isArray(terms) && terms.every(nonempty), `${c.type}: invalid substring list`);
  }
  return [assemble(c, false), assemble(c, true)];
});

for (const [i, pair] of pairs.entries()) {
  const c = cases[i];
  const heading = `## ${i + 1}. ${cell(c.type)}`;
  if (randomInt(2)) pair.reverse();
  const [a, b] = pair;
  for (const variant of pair) {
    variant.answer = args.live ? await generate(variant.system, c.prompt) : '—';
    if (args.live) checkForbidden(c, variant.answer, variant.label);
  }
  reviews.push(heading, cell(c.prompt),
    `| Response A | Response B |\n| --- | --- |\n| ${cell(a.answer)} | ${cell(b.answer)} |`,
    ['| Criterion | A | B | Notes |', '| --- | --- | --- | --- |',
      ...criteria.map(name => `| ${name} | | | |`)].join('\n'));
  key.push(heading, `maxOrder = ${c.maxOrder} · Both variants passed checks. User turn shown above.`,
    `| System A · ${a.label} | System B · ${b.label} |\n| --- | --- |\n| ${cell(a.system)} | ${cell(b.system)} |`);
}
const report = [...reviews, '<details><summary>Answer key and system prompts</summary>', ...key,
  '</details>'].join('\n\n') + '\n';
if (args.out) writeFileSync(args.out, report);
else console.log(report);
console.log(`PASS: ${cases.length} cases, ${2 * cases.length} prompts (${args.live ? 'live' : 'dry run'})`);
