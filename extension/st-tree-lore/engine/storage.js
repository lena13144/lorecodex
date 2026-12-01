import { normalizeCorpusConfig, fnv1aHex } from './core_utils.js';
import { normalizeLibrarianMemoryInBrowser, applyLibrarianMemoryActionInBrowser } from './librarian_memory.js';
import { buildSceneObiText, quantizeUnitVectorToBase64, requestTocEmbeddings } from './retrieval.js';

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

let browserStorageMode = 'idb'; // 'idb' | 'st-files'
let stStorageConfig = { baseUrl: '', getHeaders: null };
let cachedCsrfToken = null;
let cachedCsrfPreferred = false;
let stManifestLock = Promise.resolve();
let stPreferredDeleteFormat = null;
let stLastCacheTrimAt = 0;
const stSavedTextsRefMap = new Map();
const stHotCacheMem = new Map();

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

async function stHotCacheGet(cid) {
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
            stHotCacheMem.set(cid, row);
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

async function stWriteManifest(manifest) {
    const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        corpora: manifest.corpora || {},
    };
    await stUploadJsonFile(ST_MANIFEST_NAME, payload);
    return payload;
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

async function stFilesListCorpora() {
    const manifest = await stReadManifest();
    const entries = Object.entries(manifest.corpora);
    if (!entries.length) return [];
    const rows = await Promise.all(
        entries.map(async ([cid, info]) => {
            if (!isValidStCorpusId(cid) || !info || typeof info !== 'object') return null;
            try {
                const metaPath = sanitizeStFilePath(info.metaPath, `${ST_FILES_PREFIX}meta__${cid}.json`);
                const remoteUpdatedAt = String(info.updatedAt || '');
                const cached = await stHotCacheGet(cid);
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
    if (!info || typeof info !== 'object') return null;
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
    return {
        ...meta,
        textsData,
    };
}

async function stFilesSaveCorpus(pack) {
    const cid = assertValidStCorpusId(pack?.id);
    const updatedAt = new Date().toISOString();
    const metaRecord = {
        id: cid,
        config: normalizeCorpusConfig(pack.config, cid),
        indexData: pack.indexData,
        graphData: Array.isArray(pack.graphData) ? pack.graphData : [],
        updatedAt,
    };
    const textsData = pack.textsData || {};
    const textsFp = computeTextsFingerprint(textsData);
    const metaFileName = `${ST_FILES_PREFIX}meta__${cid}.json`;
    const textsFileName = `${ST_FILES_PREFIX}texts__${cid}.json`;

    return withStManifestLock(async () => {
        const manifest = await stReadManifest();
        const prev = manifest.corpora[cid] || {};
        const cached = stSavedTextsRefMap.get(cid);
        const reuseTexts = Boolean(
            cached &&
            cached.ref === textsData &&
            cached.fp === textsFp &&
            prev.textsPath &&
            cached.path === prev.textsPath
        );

        let uploadedTextsPath = null;
        let uploadedMetaPath = null;
        try {
            // Upload larger texts file first so HTTP 413 fails before overwriting metadata.
            const nextTextsPath = reuseTexts
                ? prev.textsPath
                : await stUploadJsonFile(textsFileName, { id: cid, textsData });
            if (!reuseTexts) uploadedTextsPath = nextTextsPath;
            const nextMetaPath = await stUploadJsonFile(metaFileName, metaRecord);
            uploadedMetaPath = nextMetaPath;
            const nextTextsUpdatedAt = reuseTexts ? String(prev.textsUpdatedAt || prev.updatedAt || updatedAt) : updatedAt;

            manifest.corpora[cid] = {
                ...prev,
                metaPath: nextMetaPath,
                textsPath: nextTextsPath,
                memoryPath: prev.memoryPath || `/user/files/${ST_FILES_PREFIX}mem__${cid}.json`,
                updatedAt,
                textsUpdatedAt: nextTextsUpdatedAt,
            };
            await stWriteManifest(manifest);
            stSavedTextsRefMap.set(cid, { ref: textsData, fp: textsFp, path: nextTextsPath });
            await stHotCachePut(cid, {
                meta: metaRecord,
                metaPath: nextMetaPath,
                textsData,
                textsPath: nextTextsPath,
                updatedAt,
                textsUpdatedAt: nextTextsUpdatedAt,
            });

            if (prev.metaPath && prev.metaPath !== nextMetaPath) await stDeleteJsonFile(prev.metaPath).catch(() => {});
            if (prev.textsPath && prev.textsPath !== nextTextsPath) await stDeleteJsonFile(prev.textsPath).catch(() => {});
            return true;
        } catch (err) {
            if (uploadedMetaPath && uploadedMetaPath !== prev.metaPath) await stDeleteJsonFile(uploadedMetaPath).catch(() => {});
            if (uploadedTextsPath && uploadedTextsPath !== prev.textsPath) await stDeleteJsonFile(uploadedTextsPath).catch(() => {});
            stSavedTextsRefMap.delete(cid);
            throw err;
        }
    });
}

async function stFilesDeleteCorpus(id) {
    const cid = assertValidStCorpusId(id);
    return withStManifestLock(async () => {
        const manifest = await stReadManifest();
        const prev = manifest.corpora[cid];
        delete manifest.corpora[cid];
        await stWriteManifest(manifest);
        stSavedTextsRefMap.delete(cid);
        await stHotCacheDelete(cid);
        let firstErr = null;
        if (prev && typeof prev === 'object') {
            for (const p of [prev.metaPath, prev.textsPath, prev.memoryPath, prev.vectorPath]) {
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
    const memPath = sanitizeStFilePath(info?.memoryPath, `${ST_FILES_PREFIX}mem__${cid}.json`);
    const raw = await stReadJsonFile(memPath);
    return normalizeLibrarianMemoryInBrowser(raw);
}

async function stFilesUpdateLibrarianMemory(corpusId, payload = {}) {
    const cid = assertValidStCorpusId(corpusId);
    return withStManifestLock(async () => {
        const manifest = await stReadManifest();
        const info = manifest.corpora?.[cid] || {};
        const prevMemPath = info.memoryPath || `/user/files/${ST_FILES_PREFIX}mem__${cid}.json`;
        const currentRaw = await stReadJsonFile(prevMemPath);
        const current = normalizeLibrarianMemoryInBrowser(currentRaw);
        const res = applyLibrarianMemoryActionInBrowser(current, payload);
        const memFileName = `${ST_FILES_PREFIX}mem__${cid}.json`;
        const nextMemPath = await stUploadJsonFile(memFileName, res.notes);
        if (manifest.corpora[cid] && manifest.corpora[cid].memoryPath !== nextMemPath) {
            manifest.corpora[cid] = { ...manifest.corpora[cid], memoryPath: nextMemPath };
            await stWriteManifest(manifest);
            if (prevMemPath && prevMemPath !== nextMemPath) await stDeleteJsonFile(prevMemPath).catch(() => {});
        }
        return { ok: true, corpus_id: cid, count: res.notes.length, changed: res.changed, notes: res.notes };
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

export async function idbSetMeta(key, value) {
    try {
        const db = await openIdb();
        return await new Promise((resolve) => {
            const tx = db.transaction(IDB_META_STORE, 'readwrite');
            const st = tx.objectStore(IDB_META_STORE);
            st.put({ key, value, updatedAt: new Date().toISOString() });
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
        });
    } catch (_) {
        return false;
    }
}

export async function idbRecordRun(inputPayload, outputData) {
    const { apiConfig: _omit, ...safeInput } = inputPayload || {};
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

export async function idbListCorpora() {
    if (browserStorageMode === 'st-files') {
        return stFilesListCorpora();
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
            const manifest = await stReadManifest();
            const info = manifest.corpora?.[cid] || {};
            const prevMemPath = info.memoryPath || `/user/files/${ST_FILES_PREFIX}mem__${cid}.json`;
            const memFileName = `${ST_FILES_PREFIX}mem__${cid}.json`;
            const nextMemPath = await stUploadJsonFile(memFileName, notes);
            if (manifest.corpora[cid] && manifest.corpora[cid].memoryPath !== nextMemPath) {
                manifest.corpora[cid] = { ...manifest.corpora[cid], memoryPath: nextMemPath };
                await stWriteManifest(manifest);
                if (prevMemPath && prevMemPath !== nextMemPath) await stDeleteJsonFile(prevMemPath);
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

export async function idbGetTocVectors(corpusId) {
    const cid = String(corpusId || '').trim();
    if (!cid) return null;
    if (browserStorageMode === 'st-files') {
        if (!isValidStCorpusId(cid)) return null;
        try {
            const manifest = await stReadManifest();
            const info = manifest.corpora?.[cid];
            const vecPath = sanitizeStFilePath(info?.vectorPath, `${ST_FILES_PREFIX}vec__${cid}.json`);
            const raw = await stReadJsonFile(vecPath);
            return raw && typeof raw === 'object' && Array.isArray(raw.items) ? raw : null;
        } catch (_) {
            return null;
        }
    }
    if (typeof indexedDB === 'undefined') return null;
    const raw = await idbGetMeta(`toc_vectors:${cid}`, null);
    return raw && typeof raw === 'object' && Array.isArray(raw.items) ? raw : null;
}

export async function idbSaveTocVectors(corpusId, vectorIndex) {
    const cid = String(corpusId || '').trim();
    if (!cid || !vectorIndex || typeof vectorIndex !== 'object') return false;
    if (browserStorageMode === 'st-files') {
        const validCid = assertValidStCorpusId(cid);
        return withStManifestLock(async () => {
            const manifest = await stReadManifest();
            const info = manifest.corpora[validCid];
            const prevVecPath = info?.vectorPath || '';
            const vecFileName = `${ST_FILES_PREFIX}vec__${validCid}.json`;
            const nextVecPath = await stUploadJsonFile(vecFileName, vectorIndex);
            if (info && info.vectorPath !== nextVecPath) {
                manifest.corpora[validCid] = { ...info, vectorPath: nextVecPath };
                await stWriteManifest(manifest);
                if (prevVecPath && prevVecPath !== nextVecPath) await stDeleteJsonFile(prevVecPath).catch(() => {});
            }
            return true;
        });
    }
    if (typeof indexedDB === 'undefined') return false;
    return idbSetMeta(`toc_vectors:${cid}`, vectorIndex);
}

export async function buildBrowserTocVectorIndex(pack, embedCfg = {}, { batchSize = 32, force = false, signal = null, onProgress = null } = {}) {
    const t0 = Date.now();
    const cid = String(pack?.id || pack?.config?.id || '').trim();
    if (!cid) throw new Error('书库 ID 为空');
    const model = String(embedCfg?.embedModel || '').trim();
    if (!model) throw new Error('请先填写 Embedding 模型名称（如 BAAI/bge-m3、text-embedding-3-small）');

    const arcs = pack?.indexData?.arcs || [];
    const entries = [];
    for (const arc of arcs) {
        for (const sc of arc.scenes || []) {
            const nid = String(sc.node_id || '').trim();
            if (!nid) continue;
            const obi = buildSceneObiText(arc, sc);
            if (!obi) continue;
            entries.push({ node_id: nid, obi, hash: fnv1aHex(obi) });
        }
    }

    const existing = force ? null : (pack.tocVectors || (await idbGetTocVectors(cid)));
    const prevById = new Map();
    if (existing && existing.model === model && Array.isArray(existing.items)) {
        for (const it of existing.items) {
            if (it?.node_id && it?.hash && it?.q8) prevById.set(it.node_id, it);
        }
    }

    const todo = [];
    const kept = [];
    for (const e of entries) {
        const prev = prevById.get(e.node_id);
        if (prev && prev.hash === e.hash) kept.push({ node_id: prev.node_id, hash: prev.hash, q8: prev.q8 });
        else todo.push(e);
    }

    const size = Math.min(Math.max(Number(batchSize) || 32, 1), 64);
    let dims = existing && existing.model === model && kept.length > 0 ? Number(existing.dims) || 0 : 0;
    const newlyBuilt = [];
    let batchesSinceSave = 0;
    for (let i = 0; i < todo.length; i += size) {
        if (signal?.aborted) break;
        const batch = todo.slice(i, i + size);
        const vecs = await requestTocEmbeddings(batch.map((x) => x.obi), embedCfg, { signal });
        for (let j = 0; j < batch.length; j++) {
            const v = vecs[j];
            if (!dims) dims = v.length;
            else if (v.length !== dims) {
                throw new Error(`Embedding 维度不一致（预期 ${dims}，实际 ${v.length}），请勾选强制重建`);
            }
            newlyBuilt.push({
                node_id: batch[j].node_id,
                hash: batch[j].hash,
                q8: quantizeUnitVectorToBase64(v),
            });
        }
        batchesSinceSave += 1;
        if (batchesSinceSave >= 2 && i + size < todo.length) {
            // Checkpoint progress incrementally so a crash/abort does not lose paid embeddings.
            const partialIdx = {
                version: 1,
                model,
                dims,
                updatedAt: new Date().toISOString(),
                items: [...kept, ...newlyBuilt],
            };
            pack.tocVectors = partialIdx;
            await idbSaveTocVectors(cid, partialIdx).catch(() => {});
            batchesSinceSave = 0;
        }
        if (typeof onProgress === 'function') {
            onProgress({
                done: kept.length + newlyBuilt.length,
                total: entries.length,
                embedded: newlyBuilt.length,
                skipped: kept.length,
                percent: entries.length ? Math.round(((kept.length + newlyBuilt.length) / entries.length) * 100) : 100,
            });
        }
    }

    const vectorIndex = {
        version: 1,
        model,
        dims,
        updatedAt: new Date().toISOString(),
        items: [...kept, ...newlyBuilt],
    };
    pack.tocVectors = vectorIndex;
    await idbSaveTocVectors(cid, vectorIndex);
    return {
        ok: true,
        corpus_id: cid,
        model,
        dims,
        total: entries.length,
        embedded: newlyBuilt.length,
        skipped: kept.length,
        aborted: Boolean(signal?.aborted),
        elapsedMs: Date.now() - t0,
        vectorIndex,
    };
}
