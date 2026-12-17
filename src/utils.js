'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

let cachedPythonBin = null;

function detectPythonBin() {
  if (cachedPythonBin) return cachedPythonBin;
  const envBin = String(process.env.PYTHON_BIN || '').trim();
  if (envBin) {
    cachedPythonBin = envBin;
    return cachedPythonBin;
  }
  const candidates = process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const res = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
      });
      if (res.status === 0 && String(res.stdout || '').trim() === '3') {
        cachedPythonBin = cmd;
        return cachedPythonBin;
      }
    } catch (_) {}
  }
  cachedPythonBin = process.platform === 'win32' ? 'python' : 'python3';
  return cachedPythonBin;
}

function stripMarkup(text) {
  return String(text || '')
    .replace(/<\/?(?:color|size|b|i|u|s|ruby|rt)(?:=[^>]*)?>/gi, '')
    .replace(/\r\n/g, '\n');
}

function normalizeGuideValue(val) {
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) {
    return val.map((item) => normalizeGuideValue(item)).filter(Boolean).join('\n').trim();
  }
  if (val && typeof val === 'object') {
    const lines = [];
    for (const [k, v] of Object.entries(val)) {
      const body = normalizeGuideValue(v);
      if (body) lines.push(`【${k}】\n${body}`);
    }
    return lines.join('\n\n').trim();
  }
  return '';
}

function salvageTruncatedJson(str) {
  const out = {};
  const skipM = str.match(/"skip"\s*:\s*(true|false)/i);
  if (skipM) out.skip = skipM[1].toLowerCase() === 'true';
  for (const key of ['selected_nodes', 'scene_node_ids', 'selected_arcs', 'outline_node_ids']) {
    const arrM = str.match(new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)\\]`));
    if (arrM) {
      const items = [...arrM[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      if (items.length) out[key] = items;
    }
  }
  const tlM = str.match(/"timeline_note"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (tlM) {
    try { out.timeline_note = JSON.parse(`"${tlM[1]}"`); } catch (_) { out.timeline_note = tlM[1]; }
  }
  const gStart = str.match(/"guide"\s*:\s*"/);
  if (gStart) {
    const after = str.slice(gStart.index + gStart[0].length);
    const nextField = after.search(/"\s*,\s*"(?:memory_note|timeline_note|selected_|scene_|outline_|reason|skip)"\s*:/);
    let rawGuide = nextField >= 0 ? after.slice(0, nextField) : after.replace(/"\s*}?\s*$/, '');
    rawGuide = rawGuide.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').trim();
    if (rawGuide) out.guide = rawGuide;
  }
  return Object.keys(out).length ? out : null;
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  // 1) Extract out-of-band <guide>...</guide> (tolerates truncated closing tag) so prose never breaks JSON
  let tagGuide = '';
  let jsonSource = raw;
  const guideMatch = raw.match(/<guide>([\s\S]*?)(?:<\/guide>|$)/i);
  if (guideMatch) {
    tagGuide = guideMatch[1].trim();
    jsonSource = raw.slice(0, guideMatch.index) + raw.slice(guideMatch.index + guideMatch[0].length);
  }

  const finalize = (obj) => {
    if (!obj || typeof obj !== 'object') {
      return tagGuide ? { skip: false, guide: tagGuide } : null;
    }
    if (tagGuide) {
      obj.guide = tagGuide;
    } else if (obj.guide !== undefined && typeof obj.guide !== 'string') {
      obj.guide = normalizeGuideValue(obj.guide);
    }
    return obj;
  };

  const s = jsonSource.trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  if (candidate) {
    try {
      return finalize(JSON.parse(candidate));
    } catch (_) {}
  }
  const first = candidate.indexOf('{');
  const last = candidate.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const slice = candidate.slice(first, last + 1);
    try {
      return finalize(JSON.parse(slice));
    } catch (_) {}
    // Repair unescaped raw newlines / tabs inside JSON string literals (common when LLMs write long multi-paragraph guides)
    const repairStringLiterals = (input, fixInnerQuotes) => {
      const isClosingQuote = (str, pos) => {
        let j = pos + 1;
        while (j < str.length && (str[j] === ' ' || str[j] === '\t' || str[j] === '\n' || str[j] === '\r')) j++;
        if (j >= str.length) return true;
        const next = str[j];
        if (next === ':') {
          let k = j + 1;
          while (k < str.length && (str[k] === ' ' || str[k] === '\t' || str[k] === '\n' || str[k] === '\r')) k++;
          const v = str[k];
          return v === '"' || v === '{' || v === '[' || v === '-' || v === 't' || v === 'f' || v === 'n' || (v >= '0' && v <= '9');
        }
        if (next === '}' || next === ']') {
          let k = j + 1;
          while (k < str.length && (str[k] === ' ' || str[k] === '\t' || str[k] === '\n' || str[k] === '\r')) k++;
          return k >= str.length || str[k] === ',' || str[k] === '}' || str[k] === ']';
        }
        if (next === ',') {
          let k = j + 1;
          while (k < str.length && (str[k] === ' ' || str[k] === '\t' || str[k] === '\n' || str[k] === '\r')) k++;
          const v = str[k];
          if (v === '{' || v === '[' || v === '-' || (v >= '0' && v <= '9')) return true;
          if (str.startsWith('true', k) || str.startsWith('false', k) || str.startsWith('null', k)) return true;
          if (v === '"') return /^"[^"\r\n]*"\s*(?:[:,\]}])/.test(str.slice(k));
          return false;
        }
        return false;
      };
      let inStr = false;
      let esc = false;
      let fixed = '';
      for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (esc) { fixed += ch; esc = false; continue; }
        if (ch === '\\') { fixed += ch; esc = true; continue; }
        if (ch === '"') {
          if (inStr && fixInnerQuotes && !isClosingQuote(input, i)) {
            fixed += '\\"';
            continue;
          }
          inStr = !inStr;
          fixed += ch;
          continue;
        }
        if (inStr && ch === '\n') { fixed += '\\n'; continue; }
        if (inStr && ch === '\r') { continue; }
        if (inStr && ch === '\t') { fixed += '\\t'; continue; }
        fixed += ch;
      }
      return fixed;
    };
    try {
      return finalize(JSON.parse(repairStringLiterals(slice, false)));
    } catch (_) {}
    // Fallback: also escape unescaped ASCII double quotes inside JSON string values (e.g. quoted dialogue in guide)
    try {
      return finalize(JSON.parse(repairStringLiterals(slice, true)));
    } catch (_) {}
  }
  if (first >= 0) {
    const salvaged = salvageTruncatedJson(candidate.slice(first));
    if (salvaged) return finalize(salvaged);
  }
  return finalize(null);
}

function compilePatterns(patterns, fallback = []) {
  const source = Array.isArray(patterns) && patterns.length ? patterns : fallback;
  const out = [];
  for (const item of source) {
    if (!item) continue;
    try {
      if (item instanceof RegExp) {
        out.push(item);
      } else if (typeof item === 'object' && item.pattern) {
        out.push(new RegExp(String(item.pattern), String(item.flags || 'i')));
      } else {
        out.push(new RegExp(String(item), 'i'));
      }
    } catch (err) {
      console.warn('[utils] invalid regex pattern skipped:', item, err.message);
    }
  }
  return out;
}

function normalizeOrder(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

function isOrderAllowed(order, maxOrder) {
  const limit = normalizeOrder(maxOrder);
  if (limit === null) return true;
  // Null/undefined explicitly marks timeless worldbook/lore entries without a chapter order.
  if (order === null || order === undefined) return true;
  if (order === '') return false;
  const n = Number(order);
  if (!Number.isFinite(n) || n <= 0) return false;
  return n <= limit;
}

function formatCharCount(n) {
  const num = Number(n) || 0;
  if (num >= 10000) {
    return `${(num / 10000).toFixed(1)} 万字`;
  }
  return `${num.toLocaleString()} 字`;
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function writeJsonAtomic(filePath, data) {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, text, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw err;
  }
}

module.exports = {
  detectPythonBin,
  stripMarkup,
  extractJsonObject,
  compilePatterns,
  normalizeOrder,
  isOrderAllowed,
  formatCharCount,
  escapeRegExp,
  writeJsonAtomic,
  writeTextAtomic,
};
