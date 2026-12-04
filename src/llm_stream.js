'use strict';

const { loadSharedEngine } = require('./engine_bridge');

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function normalizeCustomHeaders(input) {
  if (!input) return {};
  let obj = input;
  if (typeof input === 'string') {
    const raw = input.trim();
    if (!raw) return {};
    if (raw.startsWith('{')) {
      try {
        obj = JSON.parse(raw);
      } catch (_) {
        return {};
      }
    } else {
      obj = {};
      for (const line of raw.split(/\r?\n/)) {
        const s = line.trim();
        if (!s || s.startsWith('#')) continue;
        const idx = s.indexOf(':');
        if (idx <= 0) continue;
        obj[s.slice(0, idx).trim()] = s.slice(idx + 1).trim();
      }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  const seen = new Map();
  for (const [k, v] of Object.entries(obj)) {
    const name = String(k || '').trim();
    if (!name || !HEADER_NAME_RE.test(name)) continue;
    if (v === null || v === undefined) continue;
    const val = String(v).replace(/[\r\n]+/g, ' ').trim();
    const lower = name.toLowerCase();
    if (seen.has(lower)) delete out[seen.get(lower)];
    seen.set(lower, name);
    out[name] = val;
  }
  return out;
}

function mergeRequestHeaders(baseHeaders, customHeaders) {
  const out = { ...(baseHeaders || {}) };
  const extra = normalizeCustomHeaders(customHeaders);
  const keysByLower = new Map(Object.keys(out).map((k) => [k.toLowerCase(), k]));
  for (const [k, v] of Object.entries(extra)) {
    const lower = k.toLowerCase();
    if (keysByLower.has(lower)) delete out[keysByLower.get(lower)];
    keysByLower.set(lower, k);
    out[k] = v;
  }
  return out;
}

function resolveMaskedCustomHeaders(submitted, existing, sameBase = true) {
  const next = normalizeCustomHeaders(submitted);
  const prev = normalizeCustomHeaders(existing);
  const prevByLower = new Map(Object.entries(prev).map(([k, v]) => [k.toLowerCase(), v]));
  const out = {};
  for (const [k, v] of Object.entries(next)) {
    if (/^\*+$/.test(v)) {
      if (sameBase && prevByLower.has(k.toLowerCase())) {
        out[k] = prevByLower.get(k.toLowerCase());
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

/** Delegate async /chat/completions streaming & fallback to shared ESM engine. */
async function postChatCompletion(opts) {
  const { llmStream } = await loadSharedEngine();
  return llmStream.postChatCompletion(opts);
}

module.exports = {
  postChatCompletion,
  normalizeCustomHeaders,
  mergeRequestHeaders,
  resolveMaskedCustomHeaders,
};
