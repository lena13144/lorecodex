'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { writeTextAtomic } = require('./utils');

const hash = text => createHash('sha256').update(text).digest('hex');
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function checkId(id) {
  if (typeof id !== 'string' || !idPattern.test(id) || /^(con|prn|aux|nul|com\d|lpt\d)$/.test(id)) {
    throw new Error('Invalid Wiki ID. Use 1-64 lowercase letters, digits, _ or - starting with a letter or digit.');
  }
  return id;
}

function readCard(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.(json|png)$/i.test(file)) {
    throw new Error('Expected an absolute path to a card PNG or JSON file.');
  }
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('Expected a file up to 64 MiB.');
  const buf = fs.readFileSync(file);
  let json = buf;
  if (/\.png$/i.test(file)) {
    if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Invalid PNG signature.');
    let encoded;
    for (let pos = 8; pos + 12 <= buf.length;) {
      const end = pos + 8 + buf.readUInt32BE(pos);
      if (end + 4 > buf.length) throw new Error('Truncated PNG chunk.');
      const type = buf.toString('latin1', pos + 4, pos + 8);
      if (type === 'IEND') break;
      if (type === 'tEXt') {
        const data = buf.subarray(pos + 8, end);
        const split = data.indexOf(0);
        const key = data.toString('latin1', 0, split);
        if (key === 'ccv3' || key === 'chara') {
          encoded = data.subarray(split + 1).toString('latin1');
          if (key === 'ccv3') break;
        }
      }
      pos = end + 4;
    }
    if (!encoded) throw new Error('No chara/ccv3 card in PNG.');
    json = Buffer.from(encoded, 'base64');
  }
  try {
    return JSON.parse(json.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Invalid character card JSON.');
  }
}

function extractSources(card, sourceId) {
  if (!isObject(card) && !Array.isArray(card)) throw new Error('Invalid character card or worldbook.');
  const data = isObject(card.data) ? card.data : card;
  const rows = new Map();
  function add(key, title, content, raw, disabled = false, optIn = false) {
    if (typeof content !== 'string' || !content.trim()) return;
    const ref = sourceId + ':' + key;
    if (rows.has(ref)) throw new Error('Ambiguous source ID: ' + ref);
    rows.set(ref, { ref, title: String(title), content, raw, disabled, optIn });
  }
  for (const field of ['description', 'personality', 'scenario', 'mes_example', 'first_mes',
    'system_prompt', 'post_history_instructions']) {
    add(field, field, data[field], undefined, false, ['system_prompt', 'post_history_instructions'].includes(field));
  }
  const depth = data.extensions?.depth_prompt?.prompt;
  add('depth_prompt', 'depth_prompt', depth, undefined, false, true);
  if (Array.isArray(data.alternate_greetings)) {
    for (const text of new Set(data.alternate_greetings)) {
      if (typeof text === 'string') add('greeting:' + hash(text), 'alternate_greetings', text);
    }
  }

  const entries = Array.isArray(card) ? card : data.character_book?.entries ?? card.character_book?.entries ?? card.entries;
  if (entries !== undefined) {
    if (!Array.isArray(entries) && !isObject(entries)) throw new Error('Invalid worldbook entries.');
    for (const [key, item] of Object.entries(entries)) {
      if (!isObject(item)) throw new Error('Invalid worldbook entry: ' + key);
      const uid = item.uid ?? item.id ?? (Array.isArray(entries) ? null : key);
      if (uid !== null && !['string', 'number'].includes(typeof uid)) throw new Error('Invalid worldbook UID.');
      const content = item.content || item.text;
      if (typeof content !== 'string' || !content.trim()) continue;
      // Array positions change on reorder. Unidentified edits must leave the old reference stale.
      const id = uid === null ? 'anonymous:' + hash(content) : 'entry:' + uid;
      const title = item.comment || item.title || item.name || id;
      const disabled = item.disable === true || item.disabled === true || item.enabled === false;
      const optIn = /^(TavernDB-|ACU-CustomExport)/i.test(title) || /\{\{\s*(setvar|addvar|run)\b|<script\b/i.test(content);
      add(id, title, content, item, disabled, optIn);
    }
  }
  if (!rows.size && entries === undefined) throw new Error('No roleplay fields or worldbook entries found.');
  return rows;
}

function importSnapshot(args, state) {
  const sourceId = checkId(args.source_id ?? 'card');
  const rows = extractSources(readCard(args.input_path), sourceId);
  const old = state.books.get(sourceId) || [];
  const selected = args.selected_refs;
  if (selected !== undefined && (!Array.isArray(selected) || !selected.length ||
      selected.some(ref => !rows.has(ref) || rows.get(ref).disabled))) {
    throw new Error('Select valid, enabled source references from the preview.');
  }
  const before = new Map(old.map(row => [row.ref, row]));
  const next = selected ? new Map(before) : new Map();
  const preview = [];
  for (const { ref, title, content, raw, disabled, optIn } of rows.values()) {
    const include = !disabled && (selected ? selected.includes(ref) : !optIn);
    if (disabled) next.delete(ref);
    if (include) next.set(ref, { ref, title, content, raw });
    preview.push({ ref, title, chars: content.length, disabled, optIn, include });
  }
  const snapshot = [...next.values()].sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
  const changes = {
    added: snapshot.filter(r => !before.has(r.ref)).map(r => r.ref),
    changed: snapshot.filter(r => before.has(r.ref) && digest(r) !== digest(before.get(r.ref))).map(r => r.ref),
    removed: old.filter(r => !next.has(r.ref)).map(r => r.ref),
  };
  const token = hash(JSON.stringify([args.wiki_id, state.revision, sourceId, snapshot]));
  if (args.import_token === undefined) return { preview, changes, import_token: token };
  if (args.import_token !== token) throw new Error('Import conflict. Preview the selected sources again.');
  if (Object.values(changes).some(list => list.length)) {
    saveVersion(state, 'sources', sourceId, JSON.stringify(snapshot, null, 2) + '\n');
  }
  return { changes };
}

const digest = row => hash(JSON.stringify(row));

function parsePage(text, id) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!header) throw new Error('Missing Wiki page header: ' + id);
  const meta = Object.create(null);
  for (const line of header[1].split(/\r?\n/)) {
    const split = line.indexOf(':');
    const key = line.slice(0, split);
    if (split < 1 || key in meta) throw new Error('Invalid page header: ' + id);
    meta[key] = JSON.parse(line.slice(split + 1));
  }
  if (typeof meta.title !== 'string' || typeof meta.locked !== 'boolean' || !isObject(meta.sources)) {
    throw new Error('Invalid page metadata: ' + id);
  }
  return { ...meta, id, body: text.slice(header[0].length), version: hash(text) };
}

function readState(dir) {
  const books = new Map(), sources = new Map(), pages = new Map(), versions = [];
  for (const [folder, ext] of [['sources', '.json'], ['pages', '.md']]) {
    const base = path.join(dir, folder);
    if (!fs.existsSync(base)) continue;
    for (const file of fs.readdirSync(base).sort()) {
      if (!file.endsWith(ext)) continue;
      const id = checkId(file.slice(0, -ext.length));
      const text = fs.readFileSync(path.join(base, file), 'utf8');
      versions.push([folder, id, hash(text)]);
      if (folder === 'sources') {
        const rows = JSON.parse(text);
        books.set(id, rows);
        for (const row of rows) {
          if (!row.ref.startsWith(id + ':') || sources.has(row.ref)) throw new Error('Invalid source: ' + row.ref);
          sources.set(row.ref, row);
        }
      } else {
        pages.set(id, parsePage(text, id));
      }
    }
  }
  return { dir, books, sources, pages, revision: digest(versions) };
}

function saveVersion(state, folder, id, text) {
  const ext = folder === 'pages' ? '.md' : '.json';
  const file = path.join(state.dir, folder, id + ext);
  if (readState(state.dir).revision !== state.revision) throw new Error('Wiki changed during edit. Read again.');
  if (fs.existsSync(file)) {
    const old = fs.readFileSync(file, 'utf8');
    if (old === text) return;
    writeTextAtomic(path.join(state.dir, 'history', folder, id, hash(old) + ext), old);
  }
  writeTextAtomic(file, text);
}

function writePage(args, state) {
  const id = checkId(args.page_id);
  if (args.base_revision !== state.revision) throw new Error('Wiki revision conflict. Read again before editing.');
  if (state.pages.get(id)?.locked) throw new Error('Wiki page is locked: ' + id);
  const { title, body, reason, source_refs: refs } = args;
  if (![title, body, reason].every(v => typeof v === 'string' && v.trim()) || /[\r\n]/.test(title)) {
    throw new Error('Expected title, non-empty Markdown body and reason.');
  }
  if (!Array.isArray(refs) || refs.some(ref => !state.sources.has(ref))) throw new Error('Invalid Wiki source reference.');
  const sources = Object.fromEntries(refs.map(ref => [ref, digest(state.sources.get(ref))]));
  const header = Object.entries({ title, locked: false, sources, reason })
    .map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n');
  saveVersion(state, 'pages', id, '---\n' + header + '\n---\n' + body);
  return { page_id: id };
}

function catalog(state) {
  const used = new Set();
  const pages = [...state.pages.values()].map(({ id, title, locked, sources, version, reason }) => {
    const stale = Object.keys(sources).filter(ref => {
      used.add(ref);
      const row = state.sources.get(ref);
      return !row || digest(row) !== sources[ref];
    });
    return { id, title, locked, version, reason, source_refs: Object.keys(sources), stale };
  });
  const sources = [...state.sources.values()].map(({ ref, title, content }) =>
    ({ ref, title, chars: content.length, used: used.has(ref) }));
  return { pages, sources };
}

function writeIndex(state, index) {
  const lines = ['# ' + path.basename(state.dir), '', '<!-- Generated by LoreCodex. Edit pages/*.md instead. -->', ''];
  for (const page of index.pages) {
    const title = page.title.replace(/[\\[\]<>`*_]/g, '\\$&').replace(/[\r\n]/g, ' ');
    const status = [page.stale.length ? '待复查' : '', page.locked ? '已锁定' : ''].filter(Boolean);
    lines.push('- [' + title + '](pages/' + page.id + '.md)' + (status.length ? ' · ' + status.join(' · ') : ''));
  }
  lines.push('', '## 来源', '');
  for (const [id, rows] of state.books) lines.push('- [' + id + '](sources/' + id + '.json) · ' + rows.length + ' 条');
  const file = path.join(state.dir, 'index.md');
  const text = lines.join('\n') + '\n';
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) writeTextAtomic(file, text);
}

function readWiki(args, state) {
  if (args.source_ref !== undefined && args.page_id !== undefined) throw new Error('Specify one page or one source.');
  if (args.source_ref !== undefined) {
    const source = state.sources.get(args.source_ref);
    if (!source) throw new Error('Unknown Wiki source reference.');
    return { source };
  }
  if (args.page_id === undefined) return catalog(state);
  const id = checkId(args.page_id);
  const page = state.pages.get(id);
  if (!page) throw new Error('Unknown Wiki page: ' + id);
  const historyDir = path.join(state.dir, 'history', 'pages', id);
  const history = fs.existsSync(historyDir) ? fs.readdirSync(historyDir).filter(n => /^[a-f0-9]{64}\.md$/.test(n)).map(n => n.slice(0, -3)) : [];
  if (args.version !== undefined && args.version !== page.version) {
    if (!history.includes(args.version)) throw new Error('Unknown page version.');
    return { page: parsePage(fs.readFileSync(path.join(historyDir, args.version + '.md'), 'utf8'), id), history };
  }
  const stale = catalog(state).pages.find(p => p.id === id).stale;
  return { page, history, stale };
}

const STALE_LOCK_MS = 60_000;

function acquireWikiLock(lockPath) {
  try {
    fs.mkdirSync(lockPath);
    return;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  let stale = false;
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) stale = true;
  } catch (statErr) {
    if (statErr.code === 'ENOENT') stale = true;
    else throw statErr;
  }
  if (stale) {
    try {
      fs.rmdirSync(lockPath);
    } catch (rmErr) {
      if (rmErr.code !== 'ENOENT') throw rmErr;
    }
    fs.mkdirSync(lockPath);
    return;
  }
  const busyErr = new Error('Wiki is locked by another write operation.');
  busyErr.code = 'EEXIST';
  throw busyErr;
}

function runWikiTool(root, name, args) {
  const dir = path.join(root, '.wikis', checkId(args.wiki_id));
  const writing = name === 'lorecodex_wiki_edit' || (name === 'lorecodex_wiki_import' && args.import_token !== undefined);
  const lock = path.join(dir, '.lock');
  if (writing) {
    fs.mkdirSync(dir, { recursive: true });
    acquireWikiLock(lock);
  }
  try {
    let state = readState(dir);
    let result;
    if (name === 'lorecodex_wiki_import') result = importSnapshot(args, state);
    else if (name === 'lorecodex_wiki_edit') result = writePage(args, state);
    else if (name === 'lorecodex_wiki_read') result = readWiki(args, state);
    else throw new Error('Unknown Wiki tool.');
    if (writing) {
      state = readState(dir);
      const index = catalog(state);
      result.review = index.pages.filter(p => p.stale.length).map(p => ({ id: p.id, stale: p.stale }));
      try {
        writeIndex(state, index);
      } catch (e) {
        result.warning = 'Saved, but index.md refresh failed: ' + e.message;
      }
    }
    return JSON.stringify({ wiki_id: args.wiki_id, revision: state.revision, ...result });
  } finally {
    if (writing) {
      try { fs.rmdirSync(lock); } catch (_) {}
    }
  }
}

module.exports = { runWikiTool };
