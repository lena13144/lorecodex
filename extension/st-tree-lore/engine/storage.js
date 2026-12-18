import { normalizeCorpusConfig, fnv1aHex } from './core_utils.js';
import { normalizeLibrarianMemoryInBrowser, applyLibrarianMemoryActionInBrowser } from './librarian_memory.js';

const IDB_NAME = 'lorecodex_browser_store_v2';
const IDB_VERSION = 4;
const IDB_LEGACY_STORE = 'corpora';
const IDB_CORPUS_META_STORE = 'corpora_meta';
const IDB_CORPUS_TEXTS_STORE = 'corpora_texts';
const IDB_META_STORE = 'runtime_meta';
const IDB_ST_CACHE_STORE = 'st_files_cache';

const ST_FILES_PREFIX = 'lorecodex__';
const ST_MANIFEST_NAME = `${ST_FILES_PREFIX}manifest.json`;
const ST_CORPUS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const ST_RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const ST_SAFE_FILENAME_RE = /^lorecodex__[a-z0-9_.-]+\.json$/i;
const ST_USER_FILE_PATH_RE = /^\/?user\/files\/(lorecodex__[a-z0-9_.-]+\.json)$/i;
const ST_HOT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const ST_HOT_CACHE_TRIM_THROTTLE_MS = 5000;
const ST_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ST_ROLLING_BACKUP_KEEP = 3;
const ST_MANIFEST_MAX_RETRIES = 3;
const ST_MANIFEST_VERIFY_DELAY_MS = 120;

let browserStorageMode = 'idb'; // 'idb' | 'st-files'
let stStorageConfig = { baseUrl: '', getHeaders: null, verifyDelayMs: ST_MANIFEST_VERIFY_DELAY_MS };
let cachedCsrfToken = null;
let cachedCsrfPreferred = false;
let stManifestLock = Promise.resolve();
let stPreferredDeleteFormat = null;
let stLastCacheTrimAt = 0;
const stSavedTextsRefMap = new Map();
const stHotCacheMem = new Map();

function computeJsonHash(value) {
    try {
        return fnv1aHex(JSON.stringify(value ?? null));
    } catch (_) {
        return '';
    }
}

function extractMemTombstones(raw, nowMs = Date.now()) {
    const map = new Map();
    const list = Array.isArray(raw?.tombstones)
        ? raw.tombstones
        : Array.isArray(raw)
            ? raw.filter((item) => item && typeof item === 'object' && item.deleted)
            : [];
    for (const item of list) {
        const id = String(item?.id || '').trim();
        if (!id || !item?.deleted) continue;
        const deletedAt = String(item.deleted_at || item.deletedAt || item.updated_at || '').trim();
        if (!deletedAt) continue;
        const age = nowMs - Date.parse(deletedAt);
        if (Number.isFinite(age) && age > ST_TOMBSTONE_TTL_MS) continue;
        const prev = map.get(id);
        if (!prev || deletedAt > prev.deleted_at) {
            map.set(id, { id, deleted: true, deleted_at: deletedAt });
        }
    }
    return map;
}

function mergeLibrarianMemoryPayload(remoteRaw, localNotes, { extraTombstones = [], reviveIds = [] } = {}) {
    const nowMs = Date.now();
    const tombMap = extractMemTombstones(remoteRaw, nowMs);
    for (const item of Array.isArray(extraTombstones) ? extraTombstones : []) {
        const id = String(item?.id || '').trim();
        const deletedAt = String(item?.deleted_at || '').trim();
        if (!id || !deletedAt) continue;
        const prev = tombMap.get(id);
        if (!prev || deletedAt >= prev.deleted_at) {
            tombMap.set(id, { id, deleted: true, deleted_at: deletedAt });
        }
    }
    for (const rid of Array.isArray(reviveIds) ? reviveIds : []) {
        if (rid) tombMap.delete(String(rid).trim());
    }

    const byId = new Map();
    for (const n of normalizeLibrarianMemoryInBrowser(remoteRaw)) {
        byId.set(n.id, n);
    }
    for (const n of normalizeLibrarianMemoryInBrowser(localNotes)) {
        const prev = byId.get(n.id);
        if (!prev || String(n.updated_at || '') >= String(prev.updated_at || '')) {
            byId.set(n.id, n);
        }
    }

    // Tombstones win over union merges so deleted notes never resurrect from stale devices.
    const liveNotes = [];
    for (const n of byId.values()) {
        const tomb = tombMap.get(n.id);
        if (tomb) {
            if (String(n.updated_at || '') > tomb.deleted_at) {
                tombMap.delete(n.id);
                liveNotes.push(n);
            }
            continue;
        }
        liveNotes.push(n);
    }

    return {
        notes: normalizeLibrarianMemoryInBrowser(liveNotes),
        tombstones: Array.from(tombMap.values()),
    };
}

function computeTextsFingerprint(textsData) {
    if (!textsData || typeof textsData !== 'object') return '0:0:0';
    const keys = Object.keys(textsData);
    let totalChars = 0;
    let hash = 2166136261;
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = textsData[k];
        const txt = typeof v === 'string' ? v : (typeof v?.text === 'string' ? v.text : '');
        totalChars += txt.length;
        // Sample head/mid/tail so in-place edits of equal length still invalidate the fingerprint.
        const sample = `${k}:${txt.length}:${txt.slice(0, 24)}:${txt.slice(Math.floor(txt.length / 2), Math.floor(txt.length / 2) + 24)}:${txt.slice(-24)}`;
        for (let j = 0; j < sample.length; j++) {
            hash ^= sample.charCodeAt(j);
            hash = Math.imul(hash, 16777619);
        }
    }
    return `${keys.length}:${totalChars}:${(hash >>> 0).toString(16)}`;
}

export function normalizeBrowserStorageMode(mode) {
    return String(mode || '').trim().toLowerCase() === 'st-files' ? 'st-files' : 'idb';
}

export function getBrowserStorageMode() {
    return browserStorageMode;
}

export function setBrowserStorageMode(mode, opts = {}) {
    const next = normalizeBrowserStorageMode(mode);
    if (next !== browserStorageMode) {
        stSavedTextsRefMap.clear();
        stHotCacheMem.clear();
        cachedCsrfToken = null;
        cachedCsrfPreferred = false;
        stPreferredDeleteFormat = null;
    }
    browserStorageMode = next;
    if (opts && typeof opts === 'object') {
        if (typeof opts.baseUrl === 'string') {
            stStorageConfig.baseUrl = opts.baseUrl.trim().replace(/\/+$/, '');
        }
        if (typeof opts.getHeaders === 'function' || opts.getHeaders === null) {
            stStorageConfig.getHeaders = opts.getHeaders;
        }
        if (typeof opts.verifyDelayMs === 'number' && Number.isFinite(opts.verifyDelayMs) && opts.verifyDelayMs >= 0) {
            stStorageConfig.verifyDelayMs = Math.min(2000, Math.floor(opts.verifyDelayMs));
        }
    }
    return browserStorageMode;
}

function isValidStCorpusId(id) {
    const cid = String(id || '').trim();
    return ST_CORPUS_ID_RE.test(cid) && !ST_RESERVED_IDS.has(cid.toLowerCase());
}

function assertValidStCorpusId(id) {
    const cid = String(id || '').trim();
    if (!isValidStCorpusId(cid)) {
        throw new Error(`书库 ID 不合法（仅支持字母、数字、下划线与连字符）: ${cid || '(空)'}`);
    }
    return cid;
}

function sanitizeStFilePath(rawPath, fallbackName = '') {
    const candidate = String(rawPath || '').trim() || (fallbackName ? `/user/files/${fallbackName}` : '');
    const m = candidate.match(ST_USER_FILE_PATH_RE);
    if (!m) {
        throw new Error(`非法的酒馆文件路径: ${candidate}`);
    }
    return `/user/files/${m[1]}`;
}

function stUrl(relPath) {
    const base = stStorageConfig.baseUrl || '';
    const p = relPath.startsWith('/') ? relPath : `/${relPath}`;
    return `${base}${p}`;
}

function utf8ToBase64(text) {
    const bytes = new TextEncoder().encode(String(text || ''));
    // Chunk size divisible by 3 avoids intermediate '=' padding and prevents call-stack overflow on large books.
    const CHUNK = 0x6000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
        const sub = bytes.subarray(i, i + CHUNK);
        let bin = '';
        for (let j = 0; j < sub.length; j++) bin += String.fromCharCode(sub[j]);
        parts.push(btoa(bin));
    }
    return parts.join('');
}

async function resolveStRequestHeaders({ forceRefreshCsrf = false } = {}) {
    let baseHeaders = {};
    try {
        if (typeof stStorageConfig.getHeaders === 'function') {
            const h = stStorageConfig.getHeaders();
            if (h && typeof h === 'object') baseHeaders = { ...h };
        }
    } catch (_) {}
    if (!Object.keys(baseHeaders).length) {
        try {
            const ownHeaders = globalThis?.SillyTavern?.getContext?.()?.getRequestHeaders?.();
            if (ownHeaders && typeof ownHeaders === 'object') baseHeaders = { ...ownHeaders };
        } catch (_) {}
    }
    if (!Object.keys(baseHeaders).length) {
        try {
            if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
                const parentHeaders = window.parent.SillyTavern?.getContext?.()?.getRequestHeaders?.();
                if (parentHeaders && typeof parentHeaders === 'object') baseHeaders = { ...parentHeaders };
            }
        } catch (_) {}
    }
    const hasCsrf = Boolean(baseHeaders['X-CSRF-Token'] || baseHeaders['x-csrf-token']);
    if (forceRefreshCsrf) {
        cachedCsrfToken = null;
        cachedCsrfPreferred = false;
        delete baseHeaders['X-CSRF-Token'];
        delete baseHeaders['x-csrf-token'];
    }
    if (forceRefreshCsrf || (!hasCsrf && !cachedCsrfToken)) {
        try {
            const r = await fetch(stUrl('/csrf-token'), { cache: 'no-store' });
            if (r.ok) {
                const j = await r.json().catch(() => null);
                if (j && typeof j.token === 'string' && j.token) {
                    cachedCsrfToken = j.token;
                    if (forceRefreshCsrf) cachedCsrfPreferred = true;
                }
            }
        } catch (_) {}
    }
    const headers = { ...baseHeaders, 'Content-Type': 'application/json' };
    if (cachedCsrfToken && (forceRefreshCsrf || cachedCsrfPreferred || !hasCsrf)) {
        delete headers['x-csrf-token'];
        headers['X-CSRF-Token'] = cachedCsrfToken;
    }
    return headers;
}

async function stPostJson(endpoint, bodyObj, retried = false) {
    const headers = await resolveStRequestHeaders({ forceRefreshCsrf: retried });
    const res = await fetch(stUrl(endpoint), {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
    });
    if (res.status === 403 && !retried) {
        return stPostJson(endpoint, bodyObj, true);
    }
    if (res.status === 413) {
        throw new Error('SillyTavern 后端拒绝了该文件（HTTP 413 体积超限），请调大服务器请求体上限或切回浏览器 IndexedDB');
    }
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`SillyTavern 后端存储请求失败 (${endpoint} HTTP ${res.status})${errText ? ': ' + errText.slice(0, 120) : ''}`);
    }
    const ct = res.headers?.get?.('content-type') || '';
    if (ct.includes('application/json')) {
        return res.json().catch(() => ({}));
    }
    return {};
}

async function stUploadJsonFile(fileName, dataObj) {
    if (!ST_SAFE_FILENAME_RE.test(fileName)) {
        throw new Error(`非法的酒馆存储文件名: ${fileName}`);
    }
    const base64 = utf8ToBase64(JSON.stringify(dataObj));
    const result = await stPostJson('/api/files/upload', { name: fileName, data: base64 });
    return sanitizeStFilePath(result?.path, fileName);
}

function stFileNameFromSafePath(safePath) {
    const m = String(safePath || '').match(ST_USER_FILE_PATH_RE);
    if (!m) throw new Error(`非法的酒馆文件路径: ${safePath}`);
    return m[1];
}

function stCacheBustUrl(safePath) {
    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return `${stUrl(safePath)}?v=${nonce}`;
}

async function stReadHeaders() {
    const h = await resolveStRequestHeaders();
    delete h['Content-Type'];
    return {
        ...h,
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
    };
}

async function stFileExists(safePath) {
    try {
        const res = await fetch(stCacheBustUrl(safePath), {
            method: 'GET',
            headers: await stReadHeaders(),
            cache: 'no-store',
        });
        if (res.status === 404) return false;
        return res.ok;
    } catch (_) {
        return false;
    }
}

function buildStDeleteCandidates(fileName) {
    // Different SillyTavern builds accept different relative roots for /api/files/delete.
    const all = [
        { label: 'user-files', path: `user/files/${fileName}` },
        { label: 'abs-user-files', path: `/user/files/${fileName}` },
        { label: 'files', path: `files/${fileName}` },
        { label: 'filename', path: fileName },
    ];
    if (!stPreferredDeleteFormat) return all;
    const pref = all.find((c) => c.label === stPreferredDeleteFormat);
    return pref ? [pref, ...all.filter((c) => c.label !== stPreferredDeleteFormat)] : all;
}

async function stDeleteJsonFile(filePath) {
    if (!filePath) return;
    const safePath = sanitizeStFilePath(filePath);
    const fileName = stFileNameFromSafePath(safePath);
    let notFoundSeen = false;
    let lastStatus = 0;
    let lastErr = null;
    for (const candidate of buildStDeleteCandidates(fileName)) {
        try {
            const headers = await resolveStRequestHeaders();
            let res = await fetch(stUrl('/api/files/delete'), {
                method: 'POST',
                headers,
                body: JSON.stringify({ path: candidate.path }),
            });
            if (res.status === 403) {
                res = await fetch(stUrl('/api/files/delete'), {
                    method: 'POST',
                    headers: await resolveStRequestHeaders({ forceRefreshCsrf: true }),
                    body: JSON.stringify({ path: candidate.path }),
                });
            }
            if (res.ok) {
                stPreferredDeleteFormat = candidate.label;
                return;
            }
            lastStatus = res.status;
            if (res.status === 404) {
                notFoundSeen = true;
            }
        } catch (e) {
            lastErr = e;
        }
    }
    if (notFoundSeen && !(await stFileExists(safePath))) {
        return;
    }
    throw new Error(
        `删除酒馆后端文件失败 (${safePath}${lastStatus ? ` HTTP ${lastStatus}` : lastErr ? `: ${lastErr.message || lastErr}` : ''})`
    );
}

async function stReadJsonFile(filePath) {
    const safePath = sanitizeStFilePath(filePath);
    const res = await fetch(stCacheBustUrl(safePath), {
        method: 'GET',
        headers: await stReadHeaders(),
        cache: 'no-store',
    });
    if (res.status === 404) return null;
    if (!res.ok) {
        throw new Error(`读取酒馆后端文件失败 (${safePath} HTTP ${res.status})`);
    }
    return res.json();
}

function estimateStCacheEntryBytes(entry) {
    try {
        let bytes = 0;
        if (entry?.meta) bytes += JSON.stringify(entry.meta).length * 2;
        if (entry?.textsData && typeof entry.textsData === 'object') {
            for (const v of Object.values(entry.textsData)) {
                if (typeof v === 'string') bytes += v.length * 2;
                else if (v && typeof v === 'object') {
                    if (typeof v.text === 'string') bytes += v.text.length * 2 + 128;
                    else bytes += JSON.stringify(v).length * 2;
                }
            }
        }
        return bytes;
    } catch (_) {
        return 0;
    }
}

async function stHotCacheGet(cid, retain = true) {
    const mem = stHotCacheMem.get(cid);
    if (mem) {
        mem.lastAccessAt = Date.now();
        return mem;
    }
    if (typeof indexedDB === 'undefined') return null;
    try {
        const db = await openIdb();
        if (!db.objectStoreNames.contains(IDB_ST_CACHE_STORE)) return null;
        const row = await new Promise((resolve) => {
            const tx = db.transaction(IDB_ST_CACHE_STORE, 'readonly');
            const req = tx.objectStore(IDB_ST_CACHE_STORE).get(cid);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
        if (row) {
            row.lastAccessAt = Date.now();
            if (retain) stHotCacheMem.set(cid, row);
        }
        return row;
    } catch (_) {
        return null;
    }
}

async function stHotCacheTrimIdb() {
    const now = Date.now();
    if (now - stLastCacheTrimAt < ST_HOT_CACHE_TRIM_THROTTLE_MS) return;
    stLastCacheTrimAt = now;
    if (typeof indexedDB === 'undefined') return;
    try {
        const db = await openIdb();
        if (!db.objectStoreNames.contains(IDB_ST_CACHE_STORE)) return;
        const rows = await new Promise((resolve) => {
            const tx = db.transaction(IDB_ST_CACHE_STORE, 'readonly');
            const req = tx.objectStore(IDB_ST_CACHE_STORE).getAll();
            req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
            req.onerror = () => resolve([]);
        });
        let totalBytes = 0;
        for (const r of rows) totalBytes += Math.max(0, Number(r?.byteSize) || 0);
        if (totalBytes <= ST_HOT_CACHE_MAX_BYTES) return;
        rows.sort((a, b) => (Number(a?.lastAccessAt) || 0) - (Number(b?.lastAccessAt) || 0));
        let toFree = totalBytes - ST_HOT_CACHE_MAX_BYTES;
        const evictIds = [];
        for (const r of rows) {
            if (toFree <= 0) break;
            evictIds.push(r.id);
            toFree -= Math.max(0, Number(r?.byteSize) || 0);
        }
        if (!evictIds.length) return;
        await new Promise((resolve) => {
            const tx = db.transaction(IDB_ST_CACHE_STORE, 'readwrite');
            const st = tx.objectStore(IDB_ST_CACHE_STORE);
            for (const eid of evictIds) {
                st.delete(eid);
                stHotCacheMem.delete(eid);
            }
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
        });
    } catch (_) {}
}

async function stHotCachePut(cid, patch) {
    const prev = (await stHotCacheGet(cid)) || { id: cid };
    const next = {
        ...prev,
        ...patch,
        id: cid,
        lastAccessAt: Date.now(),
    };
    next.byteSize = estimateStCacheEntryBytes(next);
    stHotCacheMem.set(cid, next);
    if (typeof indexedDB === 'undefined') return;
    try {
        const db = await openIdb();
        if (!db.objectStoreNames.contains(IDB_ST_CACHE_STORE)) return;
        await new Promise((resolve) => {
            const tx = db.transaction(IDB_ST_CACHE_STORE, 'readwrite');
            tx.objectStore(IDB_ST_CACHE_STORE).put(next);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
        });
        stHotCacheTrimIdb().catch(() => {});
    } catch (_) {}
}

async function stHotCacheDelete(cid) {
    stHotCacheMem.delete(cid);
    if (typeof indexedDB === 'undefined') return;
    try {
        const db = await openIdb();
        if (!db.objectStoreNames.contains(IDB_ST_CACHE_STORE)) return;
        await new Promise((resolve) => {
            const tx = db.transaction(IDB_ST_CACHE_STORE, 'readwrite');
            tx.objectStore(IDB_ST_CACHE_STORE).delete(cid);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
        });
    } catch (_) {}
}

function withStManifestLock(fn) {
    const runLocal = () => {
        const run = stManifestLock.then(fn, fn);
        stManifestLock = run.then(() => undefined, () => undefined);
        return run;
    };
    if (typeof navigator !== 'undefined' && navigator?.locks && typeof navigator.locks.request === 'function') {
        return navigator.locks.request('lorecodex_st_manifest_lock', runLocal);
    }
    return runLocal();
}

async function stReadManifest() {
    const raw = await stReadJsonFile(`/user/files/${ST_MANIFEST_NAME}`).catch((e) => {
        if (String(e?.message || '').includes('404')) return null;
        throw e;
    });
    const safeCorpora = Object.create(null);
    if (raw && typeof raw === 'object' && raw.corpora && typeof raw.corpora === 'object') {
        for (const [k, v] of Object.entries(raw.corpora)) {
            if (isValidStCorpusId(k) && v && typeof v === 'object') {
                safeCorpora[k] = v;
            }
        }
    }
    return {
        version: Number(raw?.version) || 1,
        updatedAt: String(raw?.updatedAt || ''),
        corpora: safeCorpora,
    };
}

async function stWriteManifest(manifest, manifestNonce = '') {
    const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        ...(manifestNonce ? { manifestNonce } : {}),
        corpora: manifest.corpora || {},
    };
    await stUploadJsonFile(ST_MANIFEST_NAME, payload);
    return payload;
}

// Re-reads latest manifest, applies only `cid`'s mutation, writes back, and verifies via read-back
// so cross-device concurrent writes converge instead of silently dropping other corpora's entries.
async function stCommitManifestEntry(cid, mutator) {
    const writeNonce = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const verifyDelayMs = Number.isFinite(stStorageConfig.verifyDelayMs)
        ? stStorageConfig.verifyDelayMs
        : ST_MANIFEST_VERIFY_DELAY_MS;
    for (let attempt = 0; attempt < ST_MANIFEST_MAX_RETRIES; attempt++) {
        const manifest = await stReadManifest();
        const nowMs = Date.now();
        for (const [k, v] of Object.entries(manifest.corpora)) {
            if (k !== cid && v?.deleted && v.deletedAt) {
                const age = nowMs - Date.parse(v.deletedAt);
                if (Number.isFinite(age) && age > ST_TOMBSTONE_TTL_MS) {
                    delete manifest.corpora[k];
                }
            }
        }
        const otherSnapshot = new Map();
        for (const [k, v] of Object.entries(manifest.corpora)) {
            if (k !== cid) otherSnapshot.set(k, JSON.stringify(v));
        }
        const prev = manifest.corpora[cid] || null;
        const next = mutator(prev, manifest);
        if (next === null) return { manifest, entry: prev, written: false };
        const nextEntry = { ...next, writeNonce };
        manifest.corpora[cid] = nextEntry;
        await stWriteManifest(manifest, writeNonce);

        if (verifyDelayMs > 0) {
            await new Promise((r) => setTimeout(r, verifyDelayMs));
        }
        const verifiedManifest = await stReadManifest().catch(() => null);
        if (verifiedManifest) {
            const verified = verifiedManifest.corpora?.[cid];
            const ownOk = verified?.writeNonce === writeNonce;
            const otherKeys = Object.keys(verifiedManifest.corpora || {}).filter((k) => k !== cid);
            const othersMatch =
                otherKeys.length === otherSnapshot.size &&
                otherKeys.every((k) => otherSnapshot.get(k) === JSON.stringify(verifiedManifest.corpora[k]));
            if (ownOk && othersMatch) {
                return { manifest: verifiedManifest, entry: nextEntry, written: true };
            }
        }
        // Another device concurrently updated this or another corpus (or read-back failed); jitter before retrying merge on latest state.
        const backoff = verifyDelayMs > 0 ? 60 + Math.floor(Math.random() * 120) : 0;
        if (backoff > 0) await new Promise((r) => setTimeout(r, backoff));
    }
    const err = new Error(`酒馆后端索引并发写入冲突，重试 ${ST_MANIFEST_MAX_RETRIES} 次仍被其他设备覆盖，请稍后重试`);
    err.code = 'ST_MANIFEST_CONFLICT';
    throw err;
}

export async function probeStFilesStorage() {
    try {
        const res = await fetch(stCacheBustUrl(`/user/files/${ST_MANIFEST_NAME}`), {
            headers: await stReadHeaders(),
            cache: 'no-store',
        });
        if (res.ok || res.status === 404) {
            return { ok: true, hasManifest: res.ok };
        }
        return { ok: false, error: `HTTP ${res.status}` };
    } catch (e) {
        return { ok: false, error: e?.message || String(e) };
    }
}

async function stFilesListCorpora(metadataOnly) {
    const manifest = await stReadManifest();
    const entries = Object.entries(manifest.corpora);
    if (!entries.length) return [];
    const rows = await Promise.all(
        entries.map(async ([cid, info]) => {
            if (!isValidStCorpusId(cid) || !info || typeof info !== 'object' || info.deleted) return null;
            try {
                const metaPath = sanitizeStFilePath(info.metaPath, `${ST_FILES_PREFIX}meta__${cid}.json`);
                const remoteUpdatedAt = String(info.updatedAt || '');
                const cached = await stHotCacheGet(cid, !metadataOnly);
                if (cached?.meta && remoteUpdatedAt && cached.updatedAt === remoteUpdatedAt && cached.metaPath === metaPath) {
                    return cached.meta;
                }
                const meta = await stReadJsonFile(metaPath);
                if (!meta || !meta.id) return null;
                await stHotCachePut(cid, {
                    meta,
                    metaPath,
                    updatedAt: remoteUpdatedAt || String(meta.updatedAt || ''),
                });
                return meta;
            } catch (_) {
                return null;
            }
        })
    );
    return rows.filter(Boolean);
}

async function stFilesGetCorpus(id) {
    const cid = String(id || '').trim();
    if (!isValidStCorpusId(cid)) return null;
    const manifest = await stReadManifest();
    const info = manifest.corpora[cid];
    if (!info || typeof info !== 'object' || info.deleted) return null;
    const metaPath = sanitizeStFilePath(info.metaPath, `${ST_FILES_PREFIX}meta__${cid}.json`);
    const textsPath = sanitizeStFilePath(info.textsPath, `${ST_FILES_PREFIX}texts__${cid}.json`);
    const remoteUpdatedAt = String(info.updatedAt || '');
    const remoteTextsUpdatedAt = String(info.textsUpdatedAt || remoteUpdatedAt);

    const cached = await stHotCacheGet(cid);
    const metaHit = Boolean(cached?.meta && remoteUpdatedAt && cached.updatedAt === remoteUpdatedAt && cached.metaPath === metaPath);
    const textsHit = Boolean(
        cached?.textsData &&
        remoteTextsUpdatedAt &&
        cached.textsUpdatedAt === remoteTextsUpdatedAt &&
        cached.textsPath === textsPath
    );

    const [meta, texts] = await Promise.all([
        metaHit ? Promise.resolve(cached.meta) : stReadJsonFile(metaPath),
        textsHit ? Promise.resolve({ textsData: cached.textsData }) : stReadJsonFile(textsPath),
    ]);
    if (!meta) return null;
    const hasTextsObj = Boolean(texts && typeof texts === 'object');
    if (!hasTextsObj && info.textsPath) {
        const err = new Error(`书库「${cid}」正文文件丢失（${textsPath} 返回 404），已阻止加载以免覆盖原正文`);
        err.code = 'ST_FILES_TEXTS_MISSING';
        err.corpusId = cid;
        err.textsPath = textsPath;
        throw err;
    }
    const textsData = hasTextsObj ? (texts.textsData || {}) : {};
    if (hasTextsObj && (!metaHit || !textsHit)) {
        await stHotCachePut(cid, {
            meta,
            metaPath,
            textsData,
            textsPath,
            updatedAt: remoteUpdatedAt || String(meta.updatedAt || ''),
            textsUpdatedAt: remoteTextsUpdatedAt,
        });
    }
    if (hasTextsObj) {
        stSavedTextsRefMap.set(cid, { ref: textsData, fp: computeTextsFingerprint(textsData), path: textsPath });
    }
    const baseRev = Math.max(Number(meta.rev) || 0, Number(info.rev) || 0);
    const graphData = Array.isArray(meta.graphData) ? meta.graphData : [];
    return {
        ...meta,
        rev: baseRev,
        _baseRev: baseRev,
        _baseConfigHash: computeJsonHash(meta.config),
        _baseIndexHash: computeJsonHash({ indexData: meta.indexData, graphData }),
        textsData,
    };
}

async function stFilesSaveCorpus(pack) {
    const cid = assertValidStCorpusId(pack?.id);
    const updatedAt = new Date().toISOString();
    let nextConfig = normalizeCorpusConfig(pack.config, cid);
    let nextIndexData = pack.indexData;
    let nextGraphData = Array.isArray(pack.graphData) ? pack.graphData : [];
    const textsData = pack.textsData || {};
    const textsFp = computeTextsFingerprint(textsData);
    const defaultMetaFileName = `${ST_FILES_PREFIX}meta__${cid}.json`;

    return withStManifestLock(async () => {
        // Phase 1: pre-check remote revision & texts reuse before uploading large payloads.
        const preManifest = await stReadManifest();
        const rawPreInfo = preManifest.corpora[cid] || null;
        const hasBaseRev = typeof pack?._baseRev === 'number' && Number.isFinite(pack._baseRev);
        if (rawPreInfo?.deleted && hasBaseRev && !pack._forceOverwrite) {
            const err = new Error(`书库「${cid}」已被其他设备删除（r${Number(rawPreInfo.rev) || 0}），已中止保存以免覆盖墓碑复活`);
            err.code = 'ST_FILES_CONFLICT';
            err.corpusId = cid;
            err.baseRev = pack._baseRev;
            err.remoteRev = Number(rawPreInfo.rev) || 0;
            err.deletedRemote = true;
            throw err;
        }
        const preInfo = rawPreInfo && !rawPreInfo.deleted ? rawPreInfo : {};
        const preRawRev = Number(rawPreInfo?.rev) || 0;
        const remoteRev = Number(preInfo.rev) || 0;
        let remoteMetaCache = null;

        if (hasBaseRev && remoteRev > pack._baseRev && !pack._forceOverwrite) {
            const remoteMetaPath = sanitizeStFilePath(preInfo.metaPath, defaultMetaFileName);
            const remoteMeta = await stReadJsonFile(remoteMetaPath).catch(() => null);
            remoteMetaCache = remoteMeta;
            if (remoteMeta && typeof remoteMeta === 'object') {
                const remoteGraph = Array.isArray(remoteMeta.graphData) ? remoteMeta.graphData : [];
                const baseCfgHash = String(pack._baseConfigHash || '');
                const baseIdxHash = String(pack._baseIndexHash || '');
                const localCfgChanged = baseCfgHash ? computeJsonHash(nextConfig) !== baseCfgHash : true;
                const localIdxChanged = baseIdxHash
                    ? computeJsonHash({ indexData: nextIndexData, graphData: nextGraphData }) !== baseIdxHash
                    : true;
                const remoteIdxChanged = baseIdxHash
                    ? computeJsonHash({ indexData: remoteMeta.indexData, graphData: remoteGraph }) !== baseIdxHash
                    : true;

                if (!localIdxChanged && remoteMeta.indexData) {
                    // Local only modified config; preserve remote paid directory/graph.
                    nextIndexData = remoteMeta.indexData;
                    nextGraphData = remoteGraph;
                    if (nextConfig.name && nextIndexData && typeof nextIndexData === 'object') {
                        nextIndexData = { ...nextIndexData, corpus_name: nextConfig.name };
                    }
                } else if (!localCfgChanged && !remoteIdxChanged && remoteMeta.config) {
                    // Local only modified directory/graph; preserve remote config edits.
                    nextConfig = normalizeCorpusConfig(remoteMeta.config, cid);
                } else {
                    // Both sides modified directory/indexData: back up local copy and abort overwrite.
                    const backupName = `${ST_FILES_PREFIX}conflict__${cid}__${Date.now().toString(36)}.json`;
                    const backupRecord = {
                        id: cid,
                        baseRev: pack._baseRev,
                        remoteRev,
                        savedAt: updatedAt,
                        config: nextConfig,
                        indexData: nextIndexData,
                        graphData: nextGraphData,
                    };
                    const backupPath = await stUploadJsonFile(backupName, backupRecord).catch(() => '');
                    const err = new Error(
                        `书库「${cid}」已被其他设备更新（远端版本 r${remoteRev} > 本地基线 r${pack._baseRev}），已中止覆盖以保护目录` +
                        (backupPath ? `，本地修改已备份至 ${backupPath}` : '') +
                        '，请刷新后重试'
                    );
                    err.code = 'ST_FILES_CONFLICT';
                    err.corpusId = cid;
                    err.baseRev = pack._baseRev;
                    err.remoteRev = remoteRev;
                    err.conflictBackupPath = backupPath;
                    throw err;
                }
            }
        }

        const nextRev = Math.max(remoteRev, Number(rawPreInfo?.rev) || 0) + 1;
        const uploadTag = `r${nextRev}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const metaFileName = `${ST_FILES_PREFIX}meta__${cid}__${uploadTag}.json`;
        const textsFileName = `${ST_FILES_PREFIX}texts__${cid}__${uploadTag}.json`;
        const metaRecord = {
            id: cid,
            rev: nextRev,
            config: nextConfig,
            indexData: nextIndexData,
            graphData: nextGraphData,
            updatedAt,
        };

        const cached = stSavedTextsRefMap.get(cid);
        const reuseTexts = Boolean(
            cached &&
            cached.ref === textsData &&
            cached.fp === textsFp &&
            preInfo.textsPath &&
            cached.path === preInfo.textsPath
        );

        let uploadedTextsPath = null;
        let uploadedMetaPath = null;
        let rollingBackupPath = null;
        let rollingTextsBackupPath = null;
        try {
            // Rolling pre-overwrite backup (keep last 3): snapshot remote meta & texts before overwriting changed payloads.
            const nextIdxHash = computeJsonHash({ indexData: nextIndexData, graphData: nextGraphData });
            const indexMayChange = !pack?._baseIndexHash || nextIdxHash !== String(pack._baseIndexHash);
            if (preInfo.metaPath && indexMayChange) {
                const prevMeta = remoteMetaCache || await stReadJsonFile(sanitizeStFilePath(preInfo.metaPath, defaultMetaFileName)).catch(() => null);
                if (prevMeta && typeof prevMeta === 'object') {
                    const prevIdxHash = computeJsonHash({
                        indexData: prevMeta.indexData,
                        graphData: Array.isArray(prevMeta.graphData) ? prevMeta.graphData : [],
                    });
                    if (prevIdxHash !== nextIdxHash) {
                        const bakName = `${ST_FILES_PREFIX}bak__${cid}__${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.json`;
                        rollingBackupPath = await stUploadJsonFile(bakName, prevMeta).catch(() => null);
                    }
                }
            }
            if (!reuseTexts && preInfo.textsPath) {
                const prevTexts = await stReadJsonFile(sanitizeStFilePath(preInfo.textsPath, `${ST_FILES_PREFIX}texts__${cid}.json`)).catch(() => null);
                if (prevTexts && typeof prevTexts === 'object') {
                    const prevTextsFp = computeTextsFingerprint(prevTexts.textsData || {});
                    if (prevTextsFp !== textsFp) {
                        const tBakName = `${ST_FILES_PREFIX}bak_texts__${cid}__${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.json`;
                        rollingTextsBackupPath = await stUploadJsonFile(tBakName, prevTexts).catch(() => null);
                    }
                }
            }

            // Phase 2: upload payloads BEFORE committing manifest so manifest critical section stays tiny.
            const nextTextsPath = reuseTexts
                ? preInfo.textsPath
                : await stUploadJsonFile(textsFileName, { id: cid, textsData });
            if (!reuseTexts) uploadedTextsPath = nextTextsPath;
            const nextMetaPath = await stUploadJsonFile(metaFileName, metaRecord);
            uploadedMetaPath = nextMetaPath;
            const nextTextsUpdatedAt = reuseTexts ? String(preInfo.textsUpdatedAt || preInfo.updatedAt || updatedAt) : updatedAt;

            // Phase 3: re-read latest manifest, merge only this corpus entry, write & verify via read-back.
            let prevCommitted = preInfo;
            let evictedBackups = [];
            let evictedTextsBackups = [];
            await stCommitManifestEntry(cid, (latestPrev) => {
                const latestRev = Number(latestPrev?.rev) || 0;
                if (!pack._forceOverwrite) {
                    // Fresh re-import (!hasBaseRev) onto an already-tombstoned ID (rawPreInfo.deleted && latestRev === preRawRev)
                    // is an intentional user recreate; only abort if stale (_baseRev) or deleted mid-upload by another device.
                    const deletedDuringUpload = Boolean(latestPrev?.deleted) && (hasBaseRev || !rawPreInfo?.deleted || latestRev > preRawRev);
                    if (deletedDuringUpload) {
                        const err = new Error(`书库「${cid}」在上传期间已被其他设备删除（r${latestRev}），已中止提交以保护墓碑`);
                        err.code = 'ST_FILES_CONFLICT';
                        err.corpusId = cid;
                        err.baseRev = hasBaseRev ? pack._baseRev : preRawRev;
                        err.remoteRev = latestRev;
                        err.deletedRemote = true;
                        throw err;
                    }
                    if (latestRev > preRawRev) {
                        const err = new Error(`书库「${cid}」在上传期间已被其他设备更新（r${latestRev} > 预检 r${preRawRev}），已中止覆盖，请刷新后重试`);
                        err.code = 'ST_FILES_CONFLICT';
                        err.corpusId = cid;
                        err.baseRev = hasBaseRev ? pack._baseRev : preRawRev;
                        err.remoteRev = latestRev;
                        throw err;
                    }
                }
                prevCommitted = latestPrev && !latestPrev.deleted ? latestPrev : preInfo;
                const finalRev = Math.max(nextRev, latestRev + 1);
                metaRecord.rev = finalRev;
                const existingBaks = Array.isArray(prevCommitted.backupPaths) ? prevCommitted.backupPaths : [];
                const mergedBaks = rollingBackupPath
                    ? [...existingBaks.filter((p) => p && p !== rollingBackupPath), rollingBackupPath]
                    : existingBaks;
                evictedBackups = mergedBaks.length > ST_ROLLING_BACKUP_KEEP
                    ? mergedBaks.slice(0, mergedBaks.length - ST_ROLLING_BACKUP_KEEP)
                    : [];
                const keptBaks = mergedBaks.slice(-ST_ROLLING_BACKUP_KEEP);
                const existingTextsBaks = Array.isArray(prevCommitted.textsBackupPaths) ? prevCommitted.textsBackupPaths : [];
                const mergedTextsBaks = rollingTextsBackupPath
                    ? [...existingTextsBaks.filter((p) => p && p !== rollingTextsBackupPath), rollingTextsBackupPath]
                    : existingTextsBaks;
                evictedTextsBackups = mergedTextsBaks.length > ST_ROLLING_BACKUP_KEEP
                    ? mergedTextsBaks.slice(0, mergedTextsBaks.length - ST_ROLLING_BACKUP_KEEP)
                    : [];
                const keptTextsBaks = mergedTextsBaks.slice(-ST_ROLLING_BACKUP_KEEP);
                return {
                    ...prevCommitted,
                    deleted: false,
                    rev: finalRev,
                    metaPath: nextMetaPath,
                    textsPath: nextTextsPath,
                    memoryPath: prevCommitted.memoryPath || `/user/files/${ST_FILES_PREFIX}mem__${cid}.json`,
                    backupPaths: keptBaks,
                    textsBackupPaths: keptTextsBaks,
                    updatedAt,
                    textsUpdatedAt: nextTextsUpdatedAt,
                };
            });

            // Sync new baseline back onto caller's pack so subsequent checkpoints stay conflict-free.
            pack.rev = metaRecord.rev;
            pack._baseRev = metaRecord.rev;
            pack.config = nextConfig;
            pack.indexData = nextIndexData;
            pack.graphData = nextGraphData;
            pack._baseConfigHash = computeJsonHash(nextConfig);
            pack._baseIndexHash = nextIdxHash;

            stSavedTextsRefMap.set(cid, { ref: textsData, fp: textsFp, path: nextTextsPath });
            await stHotCachePut(cid, {
                meta: metaRecord,
                metaPath: nextMetaPath,
                textsData,
                textsPath: nextTextsPath,
                updatedAt,
                textsUpdatedAt: nextTextsUpdatedAt,
            });

            if (prevCommitted.metaPath && prevCommitted.metaPath !== nextMetaPath) await stDeleteJsonFile(prevCommitted.metaPath).catch(() => {});
            if (prevCommitted.textsPath && prevCommitted.textsPath !== nextTextsPath) await stDeleteJsonFile(prevCommitted.textsPath).catch(() => {});
            for (const oldBak of [...evictedBackups, ...evictedTextsBackups]) {
                await stDeleteJsonFile(oldBak).catch(() => {});
            }
            return true;
        } catch (err) {
            if (uploadedMetaPath && uploadedMetaPath !== preInfo.metaPath) await stDeleteJsonFile(uploadedMetaPath).catch(() => {});
            if (uploadedTextsPath && uploadedTextsPath !== preInfo.textsPath) await stDeleteJsonFile(uploadedTextsPath).catch(() => {});
            if (rollingBackupPath) await stDeleteJsonFile(rollingBackupPath).catch(() => {});
            if (rollingTextsBackupPath) await stDeleteJsonFile(rollingTextsBackupPath).catch(() => {});
            stSavedTextsRefMap.delete(cid);
            throw err;
        }
    });
}

async function stFilesDeleteCorpus(id) {
    const cid = assertValidStCorpusId(id);
    return withStManifestLock(async () => {
        let prev = null;
        await stCommitManifestEntry(cid, (latestPrev) => {
            prev = latestPrev && !latestPrev.deleted ? latestPrev : null;
            const nextRev = (Number(latestPrev?.rev) || 0) + 1;
            return {
                deleted: true,
                rev: nextRev,
                deletedAt: new Date().toISOString(),
            };
        });
        stSavedTextsRefMap.delete(cid);
        await stHotCacheDelete(cid);
        let firstErr = null;
        if (prev && typeof prev === 'object') {
            const bakPaths = Array.isArray(prev.backupPaths) ? prev.backupPaths : [];
            const textsBakPaths = Array.isArray(prev.textsBackupPaths) ? prev.textsBackupPaths : [];
            for (const p of [prev.metaPath, prev.textsPath, prev.memoryPath, prev.vectorPath, ...bakPaths, ...textsBakPaths]) {
                if (!p) continue;
                try {
                    await stDeleteJsonFile(p);
                } catch (e) {
                    if (!firstErr) firstErr = e;
                }
            }
        }
        if (firstErr) throw firstErr;
        return true;
    });
}

async function stFilesGetLibrarianMemory(corpusId) {
    const cid = String(corpusId || '').trim();
    if (!isValidStCorpusId(cid)) return [];
    const manifest = await stReadManifest();
    const info = manifest.corpora?.[cid];
    if (info?.deleted) return [];
    const memPath = sanitizeStFilePath(info?.memoryPath, `${ST_FILES_PREFIX}mem__${cid}.json`);
    const raw = await stReadJsonFile(memPath);
    return normalizeLibrarianMemoryInBrowser(raw);
}

async function stFilesUpdateLibrarianMemory(corpusId, payload = {}) {
    const cid = assertValidStCorpusId(corpusId);
    return withStManifestLock(async () => {
        const preManifest = await stReadManifest();
        const preInfo = preManifest.corpora?.[cid] || {};
        const prevMemPath = preInfo.memoryPath || `/user/files/${ST_FILES_PREFIX}mem__${cid}.json`;
        const currentRaw = await stReadJsonFile(prevMemPath);
        const current = normalizeLibrarianMemoryInBrowser(currentRaw);
        const res = applyLibrarianMemoryActionInBrowser(current, payload);

        const action = String(payload?.action || '').trim().toLowerCase();
        const nowIso = new Date().toISOString();
        const extraTombstones = [];
        const reviveIds = [];
        if (action === 'delete' && payload?.id) {
            extraTombstones.push({ id: String(payload.id).trim(), deleted: true, deleted_at: nowIso });
        } else if (action === 'clear') {
            const keptIds = new Set(res.notes.map((n) => n.id));
            for (const n of current) {
                if (!keptIds.has(n.id)) extraTombstones.push({ id: n.id, deleted: true, deleted_at: nowIso });
            }
        } else if (action === 'upsert' && res.note?.id) {
            reviveIds.push(res.note.id);
        }

        const merged = mergeLibrarianMemoryPayload(currentRaw, res.notes, { extraTombstones, reviveIds });
        const memFileName = `${ST_FILES_PREFIX}mem__${cid}.json`;
        const nextMemPath = await stUploadJsonFile(memFileName, merged);
        if (preInfo && !preInfo.deleted && preInfo.memoryPath !== nextMemPath) {
            await stCommitManifestEntry(cid, (latestPrev) => {
                if (!latestPrev || latestPrev.deleted || latestPrev.memoryPath === nextMemPath) return null;
                return { ...latestPrev, memoryPath: nextMemPath };
            });
            if (prevMemPath && prevMemPath !== nextMemPath) await stDeleteJsonFile(prevMemPath).catch(() => {});
        }
        return { ok: true, corpus_id: cid, count: merged.notes.length, changed: res.changed, notes: merged.notes };
    });
}

// IndexedDB wrapper for local serverless corpora & runtime trace runs
let cachedIdbPromise = null;

function openIdb() {
    if (cachedIdbPromise) return cachedIdbPromise;
    cachedIdbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            cachedIdbPromise = null;
            return reject(new Error('当前环境不支持 IndexedDB'));
        }
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            const tx = req.transaction;
            if (!db.objectStoreNames.contains(IDB_CORPUS_META_STORE)) {
                db.createObjectStore(IDB_CORPUS_META_STORE, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(IDB_CORPUS_TEXTS_STORE)) {
                db.createObjectStore(IDB_CORPUS_TEXTS_STORE, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(IDB_META_STORE)) {
                db.createObjectStore(IDB_META_STORE, { keyPath: 'key' });
            }
            if (!db.objectStoreNames.contains(IDB_ST_CACHE_STORE)) {
                const stCache = db.createObjectStore(IDB_ST_CACHE_STORE, { keyPath: 'id' });
                stCache.createIndex('lastAccessAt', 'lastAccessAt', { unique: false });
            }
            if (db.objectStoreNames.contains(IDB_LEGACY_STORE) && tx) {
                const legacyStore = tx.objectStore(IDB_LEGACY_STORE);
                const metaStore = tx.objectStore(IDB_CORPUS_META_STORE);
                const textsStore = tx.objectStore(IDB_CORPUS_TEXTS_STORE);
                const cursorReq = legacyStore.openCursor();
                cursorReq.onsuccess = (ev) => {
                    const cursor = ev.target.result;
                    if (!cursor) return;
                    const row = cursor.value;
                    if (row && row.id) {
                        metaStore.put({
                            id: row.id,
                            config: row.config,
                            indexData: row.indexData,
                            graphData: Array.isArray(row.graphData) ? row.graphData : [],
                            updatedAt: row.updatedAt || new Date().toISOString(),
                        });
                        textsStore.put({
                            id: row.id,
                            textsData: row.textsData || {},
                        });
                    }
                    cursor.delete();
                    cursor.continue();
                };
            }
        };
        req.onsuccess = () => {
            const db = req.result;
            const reset = () => {
                cachedIdbPromise = null;
            };
            db.onclose = reset;
            db.onversionchange = () => {
                reset();
                try { db.close(); } catch (_) {}
            };
            resolve(db);
        };
        req.onerror = () => {
            cachedIdbPromise = null;
            reject(req.error || new Error('IndexedDB 打开失败'));
        };
        req.onblocked = () => {
            cachedIdbPromise = null;
            reject(new Error('IndexedDB 被其他连接阻塞'));
        };
    });
    return cachedIdbPromise;
}

export async function idbGetMeta(key, fallback = null) {
    try {
        const db = await openIdb();
        return await new Promise((resolve) => {
            const tx = db.transaction(IDB_META_STORE, 'readonly');
            const st = tx.objectStore(IDB_META_STORE);
            const req = st.get(key);
            req.onsuccess = () => resolve(req.result ? req.result.value : fallback);
            req.onerror = () => resolve(fallback);
        });
    } catch (_) {
        return fallback;
    }
}

export async function idbSetMeta(key, value, { expectedRevision, onlyIfMissing = false } = {}) {
    try {
        const db = await openIdb();
        return await new Promise((resolve) => {
            const tx = db.transaction(IDB_META_STORE, 'readwrite');
            const st = tx.objectStore(IDB_META_STORE);
            const put = () => st.put({ key, value, updatedAt: new Date().toISOString() });
            if (expectedRevision === undefined && !onlyIfMissing) put();
            else {
                const req = st.get(key);
                req.onsuccess = () => {
                    if (onlyIfMissing && req.result) return;
                    if (expectedRevision === undefined || (req.result?.value?.revision ?? 0) === expectedRevision) put();
                    else tx.abort();
                };
            }
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
        });
    } catch (_) {
        return false;
    }
}

export async function idbRecordRun(inputPayload, outputData) {
    const { apiConfig: _omit, roleWiki: _privateWiki, ...safeInput } = inputPayload || {};
    const run = {
        id: 'run_local_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        ts: new Date().toISOString(),
        corpus_id: outputData.corpus_id || safeInput.corpus || '',
        max_order: outputData.max_order ?? null,
        input: safeInput,
        output: outputData,
    };
    const runs = (await idbGetMeta('recent_runs', [])) || [];
    runs.unshift(run);
    if (runs.length > 40) runs.length = 40;
    await idbSetMeta('recent_runs', runs);
    return run;
}

export async function idbListRuns(corpusId = '') {
    const runs = (await idbGetMeta('recent_runs', [])) || [];
    return corpusId ? runs.filter((r) => r.corpus_id === corpusId) : runs;
}

export async function idbListCorpora({ metadataOnly = false } = {}) {
    if (browserStorageMode === 'st-files') {
        return stFilesListCorpora(metadataOnly);
    }
    const db = await openIdb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_CORPUS_META_STORE, 'readonly');
        const st = tx.objectStore(IDB_CORPUS_META_STORE);
        const req = st.getAll();
        req.onsuccess = () => {
            const rows = Array.isArray(req.result) ? req.result : [];
            resolve(rows);
        };
        req.onerror = () => reject(req.error);
    });
}

export async function idbGetCorpus(id) {
    if (browserStorageMode === 'st-files') {
        return stFilesGetCorpus(id);
    }
    const cid = String(id || '').trim();
    if (!cid) return null;
    const db = await openIdb();
    const hasLegacy = db.objectStoreNames.contains(IDB_LEGACY_STORE);
    const stores = hasLegacy
        ? [IDB_CORPUS_META_STORE, IDB_CORPUS_TEXTS_STORE, IDB_LEGACY_STORE]
        : [IDB_CORPUS_META_STORE, IDB_CORPUS_TEXTS_STORE];
    return new Promise((resolve, reject) => {
        const tx = db.transaction(stores, 'readonly');
        const metaReq = tx.objectStore(IDB_CORPUS_META_STORE).get(cid);
        const textsReq = tx.objectStore(IDB_CORPUS_TEXTS_STORE).get(cid);
        const legacyReq = hasLegacy ? tx.objectStore(IDB_LEGACY_STORE).get(cid) : null;
        tx.oncomplete = () => {
            const meta = metaReq.result;
            const texts = textsReq.result;
            if (meta) {
                resolve({
                    ...meta,
                    textsData: texts ? (texts.textsData || {}) : {},
                });
                return;
            }
            const legacy = legacyReq?.result;
            if (legacy) {
                resolve({
                    id: legacy.id,
                    config: legacy.config,
                    indexData: legacy.indexData,
                    graphData: Array.isArray(legacy.graphData) ? legacy.graphData : [],
                    updatedAt: legacy.updatedAt || '',
                    textsData: legacy.textsData || {},
                });
                return;
            }
            resolve(null);
        };
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
    });
}

export async function idbSaveCorpus(pack) {
    if (browserStorageMode === 'st-files') {
        return stFilesSaveCorpus(pack);
    }
    const db = await openIdb();
    const hasLegacy = db.objectStoreNames.contains(IDB_LEGACY_STORE);
    const stores = hasLegacy
        ? [IDB_CORPUS_META_STORE, IDB_CORPUS_TEXTS_STORE, IDB_LEGACY_STORE]
        : [IDB_CORPUS_META_STORE, IDB_CORPUS_TEXTS_STORE];
    const updatedAt = new Date().toISOString();
    const metaRecord = {
        id: pack.id,
        config: normalizeCorpusConfig(pack.config, pack.id),
        indexData: pack.indexData,
        graphData: Array.isArray(pack.graphData) ? pack.graphData : [],
        updatedAt,
    };
    const textsRecord = {
        id: pack.id,
        textsData: pack.textsData || {},
    };
    return new Promise((resolve, reject) => {
        const tx = db.transaction(stores, 'readwrite');
        tx.objectStore(IDB_CORPUS_META_STORE).put(metaRecord);
        tx.objectStore(IDB_CORPUS_TEXTS_STORE).put(textsRecord);
        if (hasLegacy) {
            tx.objectStore(IDB_LEGACY_STORE).delete(pack.id);
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
    });
}

export async function idbGetLibrarianMemory(corpusId) {
    if (!corpusId) return [];
    if (browserStorageMode === 'st-files') {
        return stFilesGetLibrarianMemory(corpusId);
    }
    if (typeof indexedDB === 'undefined') return [];
    try {
        const raw = await idbGetMeta(`librarian_memory:${corpusId}`);
        return normalizeLibrarianMemoryInBrowser(raw);
    } catch (_) {
        return [];
    }
}

export async function persistLibrarianMemory(corpusId, notes) {
    if (!corpusId) return;
    if (browserStorageMode === 'st-files') {
        const cid = assertValidStCorpusId(corpusId);
        await withStManifestLock(async () => {
            const preManifest = await stReadManifest();
            const preInfo = preManifest.corpora?.[cid] || {};
            const prevMemPath = preInfo.memoryPath || `/user/files/${ST_FILES_PREFIX}mem__${cid}.json`;
            const remoteRaw = await stReadJsonFile(prevMemPath).catch(() => null);
            const mergedPayload = mergeLibrarianMemoryPayload(remoteRaw, notes);
            const memFileName = `${ST_FILES_PREFIX}mem__${cid}.json`;
            const nextMemPath = await stUploadJsonFile(memFileName, mergedPayload);
            if (preInfo && !preInfo.deleted && preInfo.memoryPath !== nextMemPath) {
                await stCommitManifestEntry(cid, (latestPrev) => {
                    if (!latestPrev || latestPrev.deleted || latestPrev.memoryPath === nextMemPath) return null;
                    return { ...latestPrev, memoryPath: nextMemPath };
                });
                if (prevMemPath && prevMemPath !== nextMemPath) await stDeleteJsonFile(prevMemPath).catch(() => {});
            }
        });
        return;
    }
    if (typeof indexedDB !== 'undefined') {
        await idbSetMeta(`librarian_memory:${corpusId}`, notes);
    }
}

export async function idbUpdateLibrarianMemory(corpusId, payload = {}) {
    if (browserStorageMode === 'st-files') {
        return stFilesUpdateLibrarianMemory(corpusId, payload);
    }
    const current = await idbGetLibrarianMemory(corpusId);
    const res = applyLibrarianMemoryActionInBrowser(current, payload);
    if (typeof indexedDB !== 'undefined') {
        await idbSetMeta(`librarian_memory:${corpusId}`, res.notes);
    }
    return { ok: true, corpus_id: corpusId, count: res.notes.length, changed: res.changed, notes: res.notes };
}

export async function idbDeleteCorpus(id) {
    if (browserStorageMode === 'st-files') {
        return stFilesDeleteCorpus(id);
    }
    const db = await openIdb();
    const hasLegacy = db.objectStoreNames.contains(IDB_LEGACY_STORE);
    const hasMeta = db.objectStoreNames.contains(IDB_META_STORE);
    const stores = [IDB_CORPUS_META_STORE, IDB_CORPUS_TEXTS_STORE];
    if (hasLegacy) stores.push(IDB_LEGACY_STORE);
    if (hasMeta) stores.push(IDB_META_STORE);
    return new Promise((resolve, reject) => {
        const tx = db.transaction(stores, 'readwrite');
        tx.objectStore(IDB_CORPUS_META_STORE).delete(id);
        tx.objectStore(IDB_CORPUS_TEXTS_STORE).delete(id);
        if (hasLegacy) {
            tx.objectStore(IDB_LEGACY_STORE).delete(id);
        }
        if (hasMeta) {
            tx.objectStore(IDB_META_STORE).delete(`librarian_memory:${id}`);
            tx.objectStore(IDB_META_STORE).delete(`toc_vectors:${id}`);
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
    });
}

export async function idbPurgeAllTocVectors() {
    let removedStFiles = 0;
    let removedIdb = 0;
    if (browserStorageMode === 'st-files') {
        await withStManifestLock(async () => {
            const manifest = await stReadManifest();
            for (const [cid, info] of Object.entries(manifest.corpora || {})) {
                const candidates = new Set();
                if (info?.vectorPath) candidates.add(sanitizeStFilePath(info.vectorPath, `${ST_FILES_PREFIX}vec__${cid}.json`));
                candidates.add(`/user/files/${ST_FILES_PREFIX}vec__${cid}.json`);
                for (const p of candidates) {
                    const exists = await stReadJsonFile(p).catch(() => null);
                    if (exists !== null) {
                        await stDeleteJsonFile(p).catch(() => {});
                        removedStFiles += 1;
                    }
                }
                if (info?.vectorPath) {
                    await stCommitManifestEntry(cid, (latestPrev) => {
                        if (!latestPrev || !latestPrev.vectorPath) return null;
                        const next = { ...latestPrev };
                        delete next.vectorPath;
                        return next;
                    }).catch(() => {});
                }
            }
        });
    }
    if (typeof indexedDB !== 'undefined') {
        try {
            const db = await openIdb();
            if (db.objectStoreNames.contains(IDB_META_STORE)) {
                const keys = await new Promise((resolve) => {
                    const tx = db.transaction(IDB_META_STORE, 'readonly');
                    const req = tx.objectStore(IDB_META_STORE).getAllKeys();
                    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
                    req.onerror = () => resolve([]);
                });
                const vecKeys = keys.filter((k) => typeof k === 'string' && k.startsWith('toc_vectors:'));
                if (vecKeys.length) {
                    await new Promise((resolve) => {
                        const tx = db.transaction(IDB_META_STORE, 'readwrite');
                        const st = tx.objectStore(IDB_META_STORE);
                        for (const k of vecKeys) st.delete(k);
                        tx.oncomplete = () => {
                            removedIdb = vecKeys.length;
                            resolve(true);
                        };
                        tx.onerror = () => resolve(false);
                        tx.onabort = () => resolve(false);
                    });
                }
            }
        } catch (_) {}
    }
    return {
        ok: true,
        removedIdb,
        removedStFiles,
        totalRemoved: removedIdb + removedStFiles,
    };
}
