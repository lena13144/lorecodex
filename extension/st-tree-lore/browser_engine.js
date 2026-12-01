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

const DEFAULT_STAGE_PATTERNS = [
    '(?:世界|城市|模拟器|舞台|总览|合集|世界书|沙盒|sandbox|world|city|simulator)',
];

function stripMarkup(text) {
    return String(text || '')
        .replace(/<\/?(?:color|size|b|i|u|s|ruby|rt)(?:=[^>]*)?>/gi, '')
        .replace(/\r\n/g, '\n');
}

function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatCharCount(n) {
    const num = Number(n) || 0;
    return num >= 10000 ? `${(num / 10000).toFixed(1)} 万字` : `${num.toLocaleString()} 字`;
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

function extractJsonObject(text) {
    const s = String(text || '').trim();
    if (!s) return null;
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : s;
    try {
        return JSON.parse(candidate);
    } catch (_) {}
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first >= 0 && last > first) {
        const slice = candidate.slice(first, last + 1);
        try {
            return JSON.parse(slice);
        } catch (_) {}
        // Repair unescaped raw newlines inside JSON string literals (common when LLMs write long multi-paragraph guides)
        try {
            let inStr = false;
            let esc = false;
            let fixed = '';
            for (let i = 0; i < slice.length; i++) {
                const ch = slice[i];
                if (esc) { fixed += ch; esc = false; continue; }
                if (ch === '\\') { fixed += ch; esc = true; continue; }
                if (ch === '"') { inStr = !inStr; fixed += ch; continue; }
                if (inStr && ch === '\n') { fixed += '\\n'; continue; }
                if (inStr && ch === '\r') { continue; }
                if (inStr && ch === '\t') { fixed += '\\t'; continue; }
                fixed += ch;
            }
            return JSON.parse(fixed);
        } catch (_) {}
    }
    return null;
}

export function normalizeCorpusConfig(raw, corpusId) {
    const cfg = raw && typeof raw === 'object' ? raw : {};
    const name = String(cfg.name || corpusId || 'LoreCodex').trim();
    const pf = cfg.prompt_framing && typeof cfg.prompt_framing === 'object' ? cfg.prompt_framing : {};
    const sg = cfg.spoiler_gate && typeof cfg.spoiler_gate === 'object' ? cfg.spoiler_gate : {};
    const ug = cfg.user_identity_guard && typeof cfg.user_identity_guard === 'object' ? cfg.user_identity_guard : {};
    const hier = cfg.hierarchy && typeof cfg.hierarchy === 'object' ? cfg.hierarchy : {};
    const grep = cfg.grep && typeof cfg.grep === 'object' ? cfg.grep : {};

    return {
        id: String(cfg.id || corpusId || 'default').trim(),
        name,
        description: String(cfg.description || '').trim(),
        language: String(cfg.language || 'zh-CN').trim(),
        world_premise:
            String(cfg.world_premise || '').trim() ||
            `当前语料库收录了《${name}》的完整故事章节与设定档案。你负责消解对话中的模糊指代，从目录树中定位并核实原始文本片段，供正文模型直接衔接。`,
        active_recall_triggers:
            String(cfg.active_recall_triggers || '').trim() ||
            '追忆往昔、今昔对比、角色心结暗涌、提及人物过往相处与旧事、或询问/涉及世界观设定、组织机构、器物装备与特定台词细节',
        skip_criteria:
            String(cfg.skip_criteria || '').trim() ||
            '完全属于与原著过往/世界观设定无关的纯日常琐事、普通闲聊且没有任何怀旧或设定查阅需求',
        aliases: Array.isArray(cfg.aliases) ? cfg.aliases : [],
        glossary: Array.isArray(cfg.glossary) ? cfg.glossary.map(String).filter(Boolean) : [],
        locked_aliases: Array.isArray(cfg.locked_aliases) ? cfg.locked_aliases.map(String).filter(Boolean) : [],
        locked_glossary: Array.isArray(cfg.locked_glossary) ? cfg.locked_glossary.map(String).filter(Boolean) : [],
        stage_card_patterns:
            Array.isArray(cfg.stage_card_patterns) && cfg.stage_card_patterns.length
                ? cfg.stage_card_patterns
                : DEFAULT_STAGE_PATTERNS,
        user_identity_guard: {
            enabled: ug.enabled !== false,
            note: String(ug.note || '用户身份（玩家本尊，严禁将其误判为同名或谐音角色去检索）').trim(),
        },
        oc_examples: Array.isArray(cfg.oc_examples) ? cfg.oc_examples.map(String).filter(Boolean) : [],
        tone_routing_hints: String(cfg.tone_routing_hints || '').trim(),
        spoiler_gate: {
            enabled: Boolean(sg.enabled),
            order_label: String(sg.order_label || '章节进度').trim(),
            default_max_order: normalizeOrder(sg.default_max_order),
        },
        hierarchy: {
            auto_series_threshold: Math.max(20, Number(hier.auto_series_threshold) || 250),
        },
        grep: {
            english_exclude_terms: Array.isArray(grep.english_exclude_terms)
                ? grep.english_exclude_terms.map(String).filter(Boolean)
                : [],
        },
        prompt_framing: {
            xml_tag: String(pf.xml_tag || 'lore_source_reference').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'lore_source_reference',
            header:
                String(pf.header || '').trim() ||
                `以下为《${name}》典籍中检索并核实的过往剧情原文与设定片段。请将其作为角色回忆、既有经历或背景常识自然融入扮演，不要机械复读旁白。`,
            priority_rule:
                String(pf.priority_rule || '').trim() ||
                '【事实优先级】若原作片段细节与当前世界书/角色卡设定或本局对话已确认的新发展存在冲突，一律以本局当前时间线为准。',
        },
    };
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

const MAX_LIBRARIAN_NOTES = 200;
const LINK_DECAY_GAMMA = 0.95;
const LINK_PRUNE_THRESHOLD = 0.05;
const LINK_STEP = 0.8;

function cleanMemStr(val, maxLen = 200) {
    return String(val || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function normalizeMemTriggers(raw) {
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、;\n]+/) : [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
        const s = cleanMemStr(item, 40);
        if (!s || s.length < 2) continue;
        const low = s.toLowerCase();
        if (seen.has(low)) continue;
        seen.add(low);
        out.push(s);
        if (out.length >= 12) break;
    }
    return out;
}

function normalizeMemRefs(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        if (!item) continue;
        const nodeId = typeof item === 'string' ? cleanMemStr(item, 40) : cleanMemStr(item.node_id, 40);
        if (!nodeId || seen.has(nodeId)) continue;
        seen.add(nodeId);
        out.push({
            node_id: nodeId,
            arc_id: typeof item === 'object' ? cleanMemStr(item.arc_id, 40) : '',
            title: typeof item === 'object' ? cleanMemStr(item.title, 80) : '',
            order: typeof item === 'object' ? normalizeOrder(item.order) : null,
        });
        if (out.length >= 10) break;
    }
    return out;
}

function normalizeMemArcRefs(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        if (!item) continue;
        const arcId = typeof item === 'string' ? cleanMemStr(item, 40) : cleanMemStr(item.arc_id, 40);
        if (!arcId || seen.has(arcId)) continue;
        seen.add(arcId);
        out.push({
            arc_id: arcId,
            title: typeof item === 'object' ? cleanMemStr(item.title, 80) : '',
            order: typeof item === 'object' ? normalizeOrder(item.order) : null,
        });
        if (out.length >= 5) break;
    }
    return out;
}

function normalizeMemLinks(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(
        Object.entries(raw)
            .map(([k, v]) => [cleanMemStr(k, 64), Number((Number(v) || 0).toFixed(4))])
            .filter(([k, v]) => k && Number.isFinite(v) && v >= LINK_PRUNE_THRESHOLD)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
    );
}

function normalizeMemNote(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const topic = cleanMemStr(raw.topic, 60);
    const refs = normalizeMemRefs(raw.refs);
    if (!topic || !refs.length) return null;
    const now = new Date().toISOString();
    const triggers = normalizeMemTriggers(raw.triggers);
    return {
        id: cleanMemStr(raw.id, 64) || `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        topic,
        triggers: triggers.length ? triggers : [topic],
        summary: cleanMemStr(raw.summary, 180),
        refs,
        arc_refs: normalizeMemArcRefs(raw.arc_refs),
        links: normalizeMemLinks(raw.links),
        hits: Math.max(1, Math.floor(Number(raw.hits) || 1)),
        locked: Boolean(raw.locked),
        created_at: cleanMemStr(raw.created_at, 40) || now,
        updated_at: cleanMemStr(raw.updated_at, 40) || now,
    };
}

function pruneMemNotes(notes, maxNotes = MAX_LIBRARIAN_NOTES) {
    if (notes.length <= maxNotes) return notes;
    const locked = notes.filter((n) => n.locked);
    const unlocked = notes
        .filter((n) => !n.locked)
        .sort((a, b) => (b.hits !== a.hits ? b.hits - a.hits : String(b.updated_at || '').localeCompare(String(a.updated_at || ''))));
    return [...locked, ...unlocked.slice(0, Math.max(0, maxNotes - locked.length))];
}

export function normalizeLibrarianMemoryInBrowser(raw) {
    const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.notes) ? raw.notes : [];
    const seen = new Set();
    const out = [];
    for (const item of arr) {
        const n = normalizeMemNote(item);
        if (!n || seen.has(n.id)) continue;
        seen.add(n.id);
        out.push(n);
    }
    return pruneMemNotes(out, MAX_LIBRARIAN_NOTES);
}

function extractMemTokens(text) {
    const s = String(text || '').toLowerCase();
    const tokens = new Set();
    for (const w of s.match(/[a-z0-9_-]{2,}/g) || []) tokens.add(w);
    for (const run of s.match(/[\u4e00-\u9fff]{2,}/g) || []) {
        if (run.length <= 4) tokens.add(run);
        for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
    }
    return tokens;
}

export function matchLibrarianNotesInBrowser(notes, queryText, { expandAliases = null, maxOrder = null, limit = 5 } = {}) {
    const list = Array.isArray(notes) ? notes : [];
    const rawQuery = String(queryText || '').trim();
    if (!list.length || !rawQuery) return [];
    const lowQuery = rawQuery.toLowerCase();
    const expandedTerms = new Set();
    if (typeof expandAliases === 'function') {
        for (const piece of rawQuery.split(/[\s,，、。？！?!:：;；()（）《》「」【】"'`]+/)) {
            const p = piece.trim();
            if (p.length < 2 || p.length > 24) continue;
            for (const alias of expandAliases(p) || []) {
                const a = String(alias || '').trim().toLowerCase();
                if (a.length >= 2) expandedTerms.add(a);
            }
        }
    }
    const expandedHay = expandedTerms.size ? `${lowQuery} ${[...expandedTerms].join(' ')}` : lowQuery;
    const queryTokens = extractMemTokens(expandedHay);
    const scored = [];
    for (const note of list) {
        const visibleRefs = maxOrder === null || maxOrder === undefined
            ? note.refs || []
            : (note.refs || []).filter((r) => isOrderAllowed(r.order, maxOrder));
        if (!visibleRefs.length) continue;
        let score = 0;
        const topicLow = String(note.topic || '').toLowerCase();
        if (topicLow.length >= 2 && (expandedHay.includes(topicLow) || expandedTerms.has(topicLow))) score += 8;
        let triggerHits = 0;
        for (const trig of note.triggers || []) {
            const tLow = String(trig || '').toLowerCase();
            if (tLow.length < 2) continue;
            if (expandedHay.includes(tLow) || expandedTerms.has(tLow)) {
                score += 5;
                triggerHits += 1;
            }
        }
        const noteTokens = extractMemTokens(`${note.topic} ${(note.triggers || []).join(' ')} ${note.summary || ''}`);
        let overlap = 0;
        for (const tok of noteTokens) if (queryTokens.has(tok)) overlap += 1;
        if (overlap >= 2) score += Math.min(6, overlap * 1.2);
        if (score < 4.5 && triggerHits === 0) continue;
        score += Math.min(2.5, Math.log2(1 + (Number(note.hits) || 1)) * 0.8);
        const visibleArcRefs = maxOrder === null || maxOrder === undefined
            ? note.arc_refs || []
            : (note.arc_refs || []).filter((a) => isOrderAllowed(a.order, maxOrder));
        scored.push({ note, visibleRefs, visibleArcRefs, score: Number(score.toFixed(2)) });
    }
    scored.sort((a, b) => b.score - a.score || (b.note.hits || 1) - (a.note.hits || 1));
    const maxOut = Math.max(1, limit);
    const hasGate = maxOrder !== null && maxOrder !== undefined;
    const direct = scored.slice(0, maxOut).map((x) => {
        const trimmed =
            hasGate &&
            (x.visibleRefs.length < (x.note.refs || []).length || x.visibleArcRefs.length < (x.note.arc_refs || []).length);
        return {
            ...x.note,
            topic: trimmed ? (x.visibleRefs[0]?.title || '已解锁相关线索') : x.note.topic,
            summary: trimmed ? '' : x.note.summary,
            refs: x.visibleRefs,
            arc_refs: x.visibleArcRefs,
            _score: x.score,
        };
    });
    if (direct.length > 0 && direct.length < maxOut) {
        const pickedIds = new Set(direct.map((n) => n.id));
        const byId = new Map(list.map((n) => [n.id, n]));
        const linkedCandidates = [];
        for (const src of direct) {
            for (const [targetId, weight] of Object.entries(src.links || {})) {
                if (pickedIds.has(targetId) || !(weight > 0)) continue;
                const target = byId.get(targetId);
                if (!target) continue;
                const visibleRefs = !hasGate
                    ? target.refs || []
                    : (target.refs || []).filter((r) => isOrderAllowed(r.order, maxOrder));
                if (!visibleRefs.length) continue;
                const visibleArcRefs = !hasGate
                    ? target.arc_refs || []
                    : (target.arc_refs || []).filter((a) => isOrderAllowed(a.order, maxOrder));
                const linkedTrimmed =
                    hasGate &&
                    (visibleRefs.length < (target.refs || []).length || visibleArcRefs.length < (target.arc_refs || []).length);
                linkedCandidates.push({
                    note: linkedTrimmed ? { ...target, topic: visibleRefs[0]?.title || '已解锁相关线索', summary: '' } : target,
                    visibleRefs,
                    visibleArcRefs,
                    weight,
                    fromTopic: src.topic,
                });
                pickedIds.add(targetId);
            }
        }
        linkedCandidates.sort((a, b) => b.weight - a.weight || (b.note.hits || 1) - (a.note.hits || 1));
        for (const lc of linkedCandidates.slice(0, Math.min(2, maxOut - direct.length))) {
            const trimmed = hasGate && (lc.visibleRefs.length < (lc.note.refs || []).length || lc.visibleArcRefs.length < (lc.note.arc_refs || []).length);
            direct.push({
                ...lc.note,
                summary: trimmed ? '' : lc.note.summary,
                refs: lc.visibleRefs,
                arc_refs: lc.visibleArcRefs,
                _score: Number((1 + Math.min(2, lc.weight * 0.5)).toFixed(2)),
                _linked_from: lc.fromTopic,
            });
        }
    }
    return direct;
}

function formatLibrarianHintsInBrowser(matchedNotes) {
    if (!Array.isArray(matchedNotes) || !matchedNotes.length) return '';
    const lines = matchedNotes.map((n) => {
        const refText = (n.refs || [])
            .slice(0, 6)
            .map((r) => `${r.node_id}${r.order !== null && r.order !== undefined ? `(序${r.order})` : ''}`)
            .join(', ');
        const sum = n.summary ? `：${n.summary}` : '';
        const linkTag = n._linked_from ? `|关联←《${n._linked_from}》` : '';
        const arcText = (n.arc_refs || []).length
            ? ` | 宏观卷: ${(n.arc_refs || []).slice(0, 5).map((a) => a.arc_id).join(', ')}`
            : '';
        return `- 《${n.topic}》[命中${n.hits || 1}次${linkTag}]${sum} -> 原文节点: ${refText}${arcText}`;
    });
    return `【图书馆管理员笔记（过往查证过的直达索引；若与当前问题相关，首轮可直接对所列节点调 read_scene 核实原文，切勿不读原文直接照搬）】\n${lines.join('\n')}`;
}

function deriveLibrarianNoteInBrowser({ parsedMemoryNote, guide, scenes, outlines = [], forcedFinal = false }) {
    if (forcedFinal || !Array.isArray(scenes) || !scenes.length) return null;
    const refs = scenes.slice(0, 10).map((s) => ({
        node_id: String(s.node_id || ''),
        arc_id: String(s.arc_id || ''),
        title: cleanMemStr(s.title || s.arc_title || '', 80),
        order: normalizeOrder(s.order),
    })).filter((r) => r.node_id);
    if (!refs.length) return null;
    const mn = parsedMemoryNote && typeof parsedMemoryNote === 'object' ? parsedMemoryNote : null;
    const topic = mn ? cleanMemStr(mn.topic, 60) : '';
    if (topic.length < 2) return null;
    const arcRefs = normalizeMemArcRefs(
        (Array.isArray(outlines) ? outlines : []).map((o) => ({
            arc_id: o?.arc_id,
            title: o?.title,
            order: o?.order,
        }))
    );
    return {
        topic,
        triggers: normalizeMemTriggers(mn.triggers),
        summary: cleanMemStr(mn.summary || guide, 180),
        refs,
        arc_refs: arcRefs,
    };
}

function recordLibrarianNoteInBrowser(notes, candidate, { matchedIds = [], maxNotes = MAX_LIBRARIAN_NOTES } = {}) {
    const list = normalizeLibrarianMemoryInBrowser(notes);
    const now = new Date().toISOString();
    const cand = normalizeMemNote(candidate);
    if (!cand) return { notes: list, saved: null };
    const matchedSet = new Set(Array.isArray(matchedIds) ? matchedIds : []);
    const overlapRatio = (aRefs, bRefs) => {
        const aSet = new Set((aRefs || []).map((r) => r.node_id));
        const bSet = new Set((bRefs || []).map((r) => r.node_id));
        if (!aSet.size || !bSet.size) return 0;
        let inter = 0;
        for (const id of aSet) if (bSet.has(id)) inter += 1;
        const union = aSet.size + bSet.size - inter;
        return union > 0 ? inter / union : 0;
    };
    let targetIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < list.length; i++) {
        const existing = list[i];
        const sameTopic = existing.topic.toLowerCase() === cand.topic.toLowerCase();
        const overlap = overlapRatio(existing.refs, cand.refs);
        const wasMatched = matchedSet.has(existing.id);
        let score = 0;
        if (sameTopic) score += 10;
        if (overlap >= 0.6) score += 6 + overlap;
        else if (wasMatched && overlap >= 0.4) score += 5 + overlap;
        if (score > bestScore) {
            bestScore = score;
            targetIdx = i;
        }
    }
    const reinforceLinks = (arr, savedId) => {
        const peerIds = [...new Set((matchedIds || []).filter((id) => id && id !== savedId))];
        if (!peerIds.length) return arr;
        const peerSet = new Set(peerIds);
        const delta = LINK_STEP / peerIds.length;
        const decayAll = (linksObj) => {
            const out = {};
            for (const [k, v] of Object.entries(linksObj || {})) {
                const decayed = Number(v) * LINK_DECAY_GAMMA;
                if (decayed >= LINK_PRUNE_THRESHOLD) out[k] = decayed;
            }
            return out;
        };
        return arr.map((n) => {
            if (n.id === savedId) {
                const nl = decayAll(n.links);
                for (const pid of peerIds) nl[pid] = (nl[pid] || 0) + delta;
                return { ...n, links: normalizeMemLinks(nl) };
            }
            if (peerSet.has(n.id)) {
                const nl = decayAll(n.links);
                nl[savedId] = (nl[savedId] || 0) + delta;
                return { ...n, links: normalizeMemLinks(nl) };
            }
            return n;
        });
    };
    if (targetIdx >= 0) {
        const cur = list[targetIdx];
        const next = cur.locked
            ? { ...cur, hits: (cur.hits || 1) + 1, updated_at: now }
            : {
                ...cur,
                triggers: normalizeMemTriggers([...(cur.triggers || []), ...(cand.triggers || [])]),
                summary: cand.summary && cand.summary.length >= cur.summary.length ? cand.summary : cur.summary,
                refs: normalizeMemRefs([...(cur.refs || []), ...(cand.refs || [])]),
                arc_refs: normalizeMemArcRefs([...(cur.arc_refs || []), ...(cand.arc_refs || [])]),
                hits: (cur.hits || 1) + 1,
                updated_at: now,
            };
        const updated = [...list];
        updated[targetIdx] = next;
        return {
            notes: pruneMemNotes(reinforceLinks(updated, next.id), maxNotes),
            saved: { id: next.id, topic: next.topic, hits: next.hits, action: cur.locked ? 'hit' : 'merged' },
        };
    }
    const created = { ...cand, hits: 1, created_at: now, updated_at: now };
    return {
        notes: pruneMemNotes(reinforceLinks([created, ...list], created.id), maxNotes),
        saved: { id: created.id, topic: created.topic, hits: 1, action: 'created' },
    };
}

export function applyLibrarianMemoryActionInBrowser(notes, payload = {}) {
    const body = payload && typeof payload === 'object' ? payload : {};
    const list = normalizeLibrarianMemoryInBrowser(notes);
    const action = String(body.action || '').trim().toLowerCase();
    const id = cleanMemStr(body.id, 64);
    if (action === 'clear') {
        const keep = body.includeLocked ? [] : list.filter((n) => n.locked);
        return { notes: keep, changed: list.length - keep.length };
    }
    if (action === 'delete' && id) {
        const next = list.filter((n) => n.id !== id);
        return { notes: next, changed: list.length - next.length };
    }
    if (action === 'toggle_lock' && id) {
        let changed = 0;
        const next = list.map((n) => {
            if (n.id !== id) return n;
            changed = 1;
            return { ...n, locked: body.locked !== undefined ? Boolean(body.locked) : !n.locked };
        });
        return { notes: next, changed };
    }
    if (action === 'upsert') {
        const rawNote = body.note && typeof body.note === 'object' ? body.note : body;
        const incoming = normalizeMemNote({ ...rawNote, id: id || rawNote.id });
        if (!incoming) throw new Error('笔记至少需要主题与 1 个原文节点引用');
        const idx = list.findIndex((n) => n.id === incoming.id);
        const next = [...list];
        if (idx >= 0) {
            const existing = list[idx];
            next[idx] = {
                ...existing,
                ...incoming,
                hits: rawNote.hits !== undefined ? incoming.hits : existing.hits,
                locked: rawNote.locked !== undefined ? incoming.locked : existing.locked,
                updated_at: new Date().toISOString(),
            };
        } else {
            next.unshift(incoming);
        }
        return { notes: pruneMemNotes(next, MAX_LIBRARIAN_NOTES), changed: 1, note: idx >= 0 ? next[idx] : incoming };
    }
    throw new Error(`不支持的操作: ${action || 'empty'}`);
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

async function persistLibrarianMemory(corpusId, notes) {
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

// ---- Directory-level Obi Vector Index (zero-chunking) + CJK BM25 + RRF ----

function fnv1aHex(str) {
    let h = 0x811c9dc5;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

export function buildSceneObiText(arc, scene) {
    const parts = [];
    const series = String(arc?.series || arc?.category || '').trim();
    const arcTitle = String(arc?.title || '').trim();
    const scTitle = String(scene?.title || scene?.group_title || '').trim();
    const head = [series ? `[${series}]` : '', arcTitle, scTitle && scTitle !== arcTitle ? `/ ${scTitle}` : '']
        .filter(Boolean)
        .join(' ');
    if (head) parts.push(head);
    const chars = Array.isArray(scene?.characters) && scene.characters.length
        ? scene.characters
        : (Array.isArray(arc?.characters) ? arc.characters : []);
    if (chars.length) parts.push(`人物:${chars.slice(0, 12).join('、')}`);
    const tones = Array.isArray(scene?.tone_tags) && scene.tone_tags.length
        ? scene.tone_tags
        : (Array.isArray(arc?.tone_tags) ? arc.tone_tags : []);
    if (tones.length) parts.push(`基调:${tones.slice(0, 6).join('、')}`);
    const summary = String(scene?.summary || arc?.summary || '').trim();
    if (summary) parts.push(summary);
    return parts.join(' | ').slice(0, 600);
}

function l2NormalizeVector(vec) {
    if (!Array.isArray(vec) || !vec.length) return null;
    let sumSq = 0;
    const out = new Float32Array(vec.length);
    for (let i = 0; i < vec.length; i++) {
        const v = Number(vec[i]);
        if (!Number.isFinite(v)) return null;
        out[i] = v;
        sumSq += v * v;
    }
    const norm = Math.sqrt(sumSq);
    if (!(norm > 0)) return null;
    for (let i = 0; i < out.length; i++) out[i] /= norm;
    return out;
}

function quantizeUnitVectorToBase64(unitVec) {
    const u8 = new Uint8Array(unitVec.length);
    for (let i = 0; i < unitVec.length; i++) {
        const q = Math.max(-127, Math.min(127, Math.round(unitVec[i] * 127)));
        u8[i] = q & 0xff;
    }
    const CHUNK = 0x6000;
    const parts = [];
    for (let i = 0; i < u8.length; i += CHUNK) {
        const sub = u8.subarray(i, i + CHUNK);
        let bin = '';
        for (let j = 0; j < sub.length; j++) bin += String.fromCharCode(sub[j]);
        parts.push(btoa(bin));
    }
    return parts.join('');
}

const tocVecDecodeCache = new WeakMap();

function getDecodedInt8Vector(item) {
    let q8 = tocVecDecodeCache.get(item);
    if (!q8) {
        q8 = decodeBase64ToInt8(item.q8);
        tocVecDecodeCache.set(item, q8);
    }
    return q8;
}

function decodeBase64ToInt8(b64) {
    const bin = atob(String(b64 || ''));
    const out = new Int8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        const b = bin.charCodeAt(i);
        out[i] = b > 127 ? b - 256 : b;
    }
    return out;
}

function dotQueryUnitWithInt8(qUnit, q8) {
    const len = Math.min(qUnit.length, q8.length);
    if (!len) return 0;
    let sum = 0;
    for (let i = 0; i < len; i++) {
        sum += qUnit[i] * q8[i];
    }
    return sum / 127;
}

const BM25F_STOP_CHARS = new Set([
    '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '有', '和', '与', '就',
    '都', '也', '很', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '着', '过', '把', '被', '从', '到',
    '对', '为', '不', '没', '说', '道', '看', '去', '来', '要', '会', '能', '可', '以', '个', '一',
]);

const LOWCOST_NOISE_PHRASES = [
    /(?:^|[，。！？\s])(?:我|你|他|她)?(?:靠着|倚着|轻轻|慢慢|忽然|突然|刚才|刚刚|先不说|别转移|说起来|对了|顺便|其实|好像|大概|应该|记得|印象|之前|以前|那天|当时|后来|到底|具体|什么情况|怎么回事|还有印象吗|忘了问你|叹了口气|晃了晃|敲着桌面|抬眼看向|喝茶的时候)/g,
];

const COREF_HINT_RE = /(?:他|她|它|他们|她们|那个|那件|那把|那次|那天|当时|后来|刚才|这事|那事|这件事|那件事|对方|那人)/;

const BM25F_FIELDS = [
    { key: 'characters', weight: 3.0, b: 0.2 },
    { key: 'title', weight: 2.8, b: 0.35 },
    { key: 'arc_title', weight: 1.8, b: 0.4 },
    { key: 'summary', weight: 1.0, b: 0.75 },
    { key: 'series', weight: 0.4, b: 0.5 },
];

function extractGlossaryTerms(glossary) {
    const out = [];
    if (!glossary) return out;
    if (Array.isArray(glossary)) {
        for (const entry of glossary) {
            const raw = String(entry || '').replace(/^[\s\-•*·]+/, '').trim();
            if (!raw) continue;
            const head = raw.split(/[:：]/)[0].trim();
            if (!head) continue;
            // Extract outer term and parenthetical aliases (e.g. "闪电小队（艾莫号主力）")
            const base = head.replace(/[（(][^）)]*[）)]/g, ' ').trim();
            for (const part of base.split(/[\/、，,\s]+/)) {
                const s = part.trim().toLowerCase();
                if (s.length >= 2 && s.length <= 16) out.push(s);
            }
            const parenRe = /[（(]([^）)]{2,18})[）)]/g;
            let pm;
            while ((pm = parenRe.exec(head)) !== null) {
                for (const part of pm[1].split(/[\/、，,\s]+/)) {
                    const s = part.trim().toLowerCase();
                    if (s.length >= 2 && s.length <= 16) out.push(s);
                }
            }
        }
    } else if (typeof glossary === 'object') {
        for (const k of Object.keys(glossary)) {
            const s = String(k || '').trim().toLowerCase();
            if (s.length >= 2 && s.length <= 16) out.push(s);
        }
    }
    return out;
}

function buildDomainTrie(corpusConfig, arcs) {
    const terms = new Set();
    for (const grp of corpusConfig?.aliases || []) {
        if (!Array.isArray(grp)) continue;
        for (const w of grp) {
            const s = String(w || '').trim().toLowerCase();
            if (s.length >= 2) terms.add(s);
        }
    }
    for (const gt of extractGlossaryTerms(corpusConfig?.glossary)) {
        terms.add(gt);
    }
    const entityFreq = new Map();
    const bump = (raw, maxLen = 10) => {
        const s = String(raw || '').trim().toLowerCase();
        if (s.length >= 2 && s.length <= maxLen) entityFreq.set(s, (entityFreq.get(s) || 0) + 1);
    };
    for (const a of arcs || []) {
        for (const c of a.characters || []) {
            const s = String(c || '').trim().toLowerCase();
            if (s.length >= 2 && s.length <= 12) terms.add(s);
        }
        for (const it of a.key_items || []) bump(it, 8);
        for (const sc of a.scenes || []) {
            for (const c of sc.characters || []) {
                const s = String(c || '').trim().toLowerCase();
                if (s.length >= 2 && s.length <= 12) terms.add(s);
            }
        }
    }
    for (const [term, cnt] of entityFreq.entries()) {
        if (cnt >= 2) terms.add(term);
    }
    const root = Object.create(null);
    for (const term of terms) {
        let node = root;
        for (let i = 0; i < term.length; i++) {
            const ch = term[i];
            node = node[ch] || (node[ch] = Object.create(null));
        }
        node.$ = true;
    }
    return { root, terms };
}

function createDomainTokenizer(trieRoot) {
    return function tokenizeDomain(text) {
        const s = String(text || '').toLowerCase();
        const tokens = [];
        const len = s.length;
        let i = 0;
        let cjkBuf = '';
        const flushCjk = () => {
            if (!cjkBuf) return;
            if (cjkBuf.length === 1) {
                if (!BM25F_STOP_CHARS.has(cjkBuf)) tokens.push(cjkBuf);
            } else {
                for (let k = 0; k < cjkBuf.length - 1; k++) {
                    const a = cjkBuf[k];
                    const b = cjkBuf[k + 1];
                    if (BM25F_STOP_CHARS.has(a) && BM25F_STOP_CHARS.has(b)) continue;
                    tokens.push(a + b);
                }
            }
            cjkBuf = '';
        };
        while (i < len) {
            let node = trieRoot;
            let matchEnd = -1;
            for (let j = i; j < len; j++) {
                const next = node[s[j]];
                if (!next) break;
                node = next;
                if (node.$) matchEnd = j + 1;
            }
            if (matchEnd > i) {
                flushCjk();
                const matched = s.slice(i, matchEnd);
                tokens.push(matched);
                // Keep embedded alphanumeric code (e.g. "404" in "404小队") so partial queries still match.
                const alnum = matched.match(/[a-z0-9_]{2,}/g);
                if (alnum) {
                    for (const sub of alnum) {
                        if (sub !== matched) tokens.push(sub);
                    }
                }
                i = matchEnd;
                continue;
            }
            const ch = s[i];
            if (/[\u3400-\u9fff]/.test(ch)) {
                cjkBuf += ch;
                i += 1;
            } else if (/[a-z0-9_]/.test(ch)) {
                flushCjk();
                let j = i + 1;
                while (j < len && /[a-z0-9_-]/.test(s[j])) j++;
                tokens.push(s.slice(i, j));
                i = j;
            } else {
                flushCjk();
                i += 1;
            }
        }
        flushCjk();
        return tokens;
    };
}

export function createBm25fIndex(arcs, corpusConfig) {
    const { root: trieRoot, terms: domainTerms } = buildDomainTrie(corpusConfig, arcs);
    const tokenize = createDomainTokenizer(trieRoot);
    const docs = [];
    for (const arc of arcs || []) {
        for (const sc of arc.scenes || []) {
            const nid = String(sc.node_id || '').trim();
            if (!nid) continue;
            const chars = Array.isArray(sc.characters) && sc.characters.length ? sc.characters : (arc.characters || []);
            docs.push({
                node_id: nid,
                fields: {
                    characters: chars.join(' '),
                    title: String(sc.title || sc.group_title || ''),
                    arc_title: String(arc.title || ''),
                    summary: String(sc.summary || ''),
                    series: String(arc.series || arc.category || ''),
                },
            });
        }
    }
    const N = docs.length;
    const k1 = 1.5;
    const maxIdf = Math.log(1 + (N + 0.5) / 0.5);
    const fieldAvg = {};
    const fieldTokenized = Object.fromEntries(BM25F_FIELDS.map((f) => [f.key, new Array(N)]));
    for (const f of BM25F_FIELDS) {
        let sum = 0;
        for (let i = 0; i < N; i++) {
            const toks = tokenize(docs[i].fields[f.key]);
            fieldTokenized[f.key][i] = toks;
            sum += toks.length;
        }
        fieldAvg[f.key] = sum / Math.max(1, N);
    }
    const postings = new Map();
    for (let i = 0; i < N; i++) {
        const ptfMap = new Map();
        for (const f of BM25F_FIELDS) {
            const toks = fieldTokenized[f.key][i];
            if (!toks.length) continue;
            const tf = new Map();
            for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
            const avgL = fieldAvg[f.key];
            const norm = avgL > 0 ? 1 - f.b + f.b * (toks.length / avgL) : 1;
            const factor = f.weight / Math.max(0.1, norm);
            for (const [t, c] of tf.entries()) {
                ptfMap.set(t, (ptfMap.get(t) || 0) + c * factor);
            }
        }
        for (const [t, ptf] of ptfMap.entries()) {
            let arr = postings.get(t);
            if (!arr) {
                arr = [];
                postings.set(t, arr);
            }
            arr.push({ docIdx: i, ptf });
        }
    }

    function idfOf(token) {
        const key = String(token || '').toLowerCase();
        const list = postings.get(key);
        if (!list) return maxIdf;
        return Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
    }

    function isDomainTerm(token) {
        return domainTerms.has(String(token || '').toLowerCase());
    }

    // Alias-group deduplicated BM25F: each equivalence group contributes at most its best matching alias per doc.
    function searchGroups(weightedGroups, { allowedIds = null, limit = 60 } = {}) {
        if (!Array.isArray(weightedGroups) || !weightedGroups.length || !N) return [];
        const scores = new Map();
        for (const grp of weightedGroups) {
            const weight = Number(grp?.weight) || 1;
            const rawTerms = Array.isArray(grp?.terms) ? grp.terms : [];
            const uniqTerms = [...new Set(rawTerms.map((t) => String(t || '').toLowerCase()).filter(Boolean))];
            if (!uniqTerms.length) continue;
            if (uniqTerms.length === 1) {
                const list = postings.get(uniqTerms[0]);
                if (!list) continue;
                const idf = Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
                for (let j = 0; j < list.length; j++) {
                    const { docIdx, ptf } = list[j];
                    if (allowedIds && !allowedIds.has(docs[docIdx].node_id)) continue;
                    const add = weight * idf * ((ptf * (k1 + 1)) / (ptf + k1));
                    scores.set(docIdx, (scores.get(docIdx) || 0) + add);
                }
            } else {
                // Take max contribution across aliases in the same equivalence group so multi-alias entities don't distort score.
                const groupBest = new Map();
                for (const qt of uniqTerms) {
                    const list = postings.get(qt);
                    if (!list) continue;
                    const idf = Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
                    for (let j = 0; j < list.length; j++) {
                        const { docIdx, ptf } = list[j];
                        if (allowedIds && !allowedIds.has(docs[docIdx].node_id)) continue;
                        const add = weight * idf * ((ptf * (k1 + 1)) / (ptf + k1));
                        const prev = groupBest.get(docIdx) || 0;
                        if (add > prev) groupBest.set(docIdx, add);
                    }
                }
                for (const [docIdx, add] of groupBest.entries()) {
                    scores.set(docIdx, (scores.get(docIdx) || 0) + add);
                }
            }
        }
        return [...scores.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([docIdx, score]) => ({ node_id: docs[docIdx].node_id, score }));
    }

    function search(queryText, { allowedIds = null, limit = 60 } = {}) {
        const qTokens = [...new Set(tokenize(queryText))];
        if (!qTokens.length || !N) return [];
        return searchGroups(qTokens.map((t) => ({ terms: [t], weight: 1 })), { allowedIds, limit });
    }

    function extractQuerySignals(primaryText, recentText = '', { expandAliases = null } = {}) {
        const primary = String(primaryText || '').trim();
        const recent = String(recentText || '').trim();
        const expFn = typeof expandAliases === 'function' ? expandAliases : (t) => [t];

        // 1. Extract quoted / emphasized phrases (high-value RP event or dialogue clues)
        const quotedPhrases = [];
        const quoteRe = /[「《“"]([^」》”"\n]{2,18})[」》”"]/g;
        let qm;
        while ((qm = quoteRe.exec(primary)) !== null) {
            const p = qm[1].trim();
            if (p.length >= 2 && !quotedPhrases.includes(p)) quotedPhrases.push(p);
        }

        // 2. Tokenize primary query & classify domain entities vs high-IDF content terms
        const primaryToks = tokenize(primary);
        const primaryEntities = [];
        const seenPrimaryEnt = new Set();
        const canonicalEntities = [];
        const seenCanon = new Set();
        const contentToks = [];
        const seenContent = new Set();

        for (const tk of primaryToks) {
            const aliases = expFn(tk);
            if (isDomainTerm(tk) || aliases.length > 1) {
                const canon = String(aliases[0] || tk).trim();
                const canonLow = canon.toLowerCase();
                if (!seenPrimaryEnt.has(tk)) {
                    seenPrimaryEnt.add(tk);
                    primaryEntities.push({ raw: tk, canon, aliases: [...new Set(aliases.map((a) => String(a || '').trim()).filter(Boolean))] });
                }
                if (canon && !seenCanon.has(canonLow)) {
                    seenCanon.add(canonLow);
                    canonicalEntities.push(canon);
                }
            } else if (!seenContent.has(tk)) {
                seenContent.add(tk);
                contentToks.push(tk);
            }
        }

        // 3. Context entities from recentChat (weighted down to prevent topic-shift hijacking, boosted on coreference)
        const needsCoref = !primaryEntities.length || (COREF_HINT_RE.test(primary) && primaryEntities.length <= 1);
        const recentEntities = [];
        const seenRecentEnt = new Set();
        if (recent) {
            const recentToks = tokenize(recent);
            for (const tk of recentToks) {
                const aliases = expFn(tk);
                if (isDomainTerm(tk) || aliases.length > 1) {
                    const canon = String(aliases[0] || tk).trim();
                    const canonLow = canon.toLowerCase();
                    if (!seenCanon.has(canonLow) && !seenRecentEnt.has(canonLow)) {
                        seenRecentEnt.add(canonLow);
                        recentEntities.push({ raw: tk, canon, aliases: [...new Set(aliases.map((a) => String(a || '').trim()).filter(Boolean))] });
                    }
                }
            }
        }

        // 4. Build deduplicated weighted BM25F equivalence groups
        const bm25Groups = [];
        const seenGroupKey = new Set();
        const addGroup = (terms, weight) => {
            const clean = [...new Set(terms.map((t) => String(t || '').toLowerCase()).filter(Boolean))];
            if (!clean.length) return;
            const key = [...clean].sort().join('|');
            if (seenGroupKey.has(key)) return;
            seenGroupKey.add(key);
            bm25Groups.push({ terms: clean, weight });
        };

        for (const ent of primaryEntities.slice(0, 10)) {
            const expanded = [];
            for (const a of ent.aliases) {
                expanded.push(a.toLowerCase());
                for (const sub of tokenize(a)) expanded.push(sub);
            }
            addGroup(expanded, 1.15);
        }
        for (const qp of quotedPhrases.slice(0, 4)) {
            for (const tk of tokenize(qp)) {
                if (!seenPrimaryEnt.has(tk)) addGroup([tk], 1.25);
            }
        }
        const sortedContent = [...contentToks].sort((a, b) => idfOf(b) - idfOf(a));
        for (const tk of sortedContent.slice(0, 22)) {
            addGroup([tk], 1.0);
        }
        // Only add recent entities with controlled weight: 0.55 when coref needed, 0.10 on explicit topic shift
        const recentWeight = !primaryEntities.length ? 0.65 : (needsCoref ? 0.35 : 0.10);
        if (recentEntities.length && recentWeight > 0.08) {
            for (const ent of recentEntities.slice(0, 4)) {
                const expanded = [];
                for (const a of ent.aliases) {
                    expanded.push(a.toLowerCase());
                    for (const sub of tokenize(a)) expanded.push(sub);
                }
                addGroup(expanded, recentWeight);
            }
        }

        // 5. Build clean, high-precision Grep queries (fixing full-sentence RP noise bug)
        const grepQueries = [];
        const primaryAnchorEntity = primaryEntities[0]?.canon || (!primaryEntities.length ? recentEntities[0]?.canon : '') || '';
        // Prefer quoted phrases or highest-IDF content tokens as clue terms
        const clueTerms = [];
        for (const qp of quotedPhrases) {
            const cleanQp = qp.replace(/[\s,，。？！?!、:：;；]+/g, '').trim();
            if (cleanQp.length >= 2 && cleanQp.length <= 12 && !clueTerms.includes(cleanQp)) {
                clueTerms.push(cleanQp);
            }
        }
        if (!clueTerms.length) {
            // Also scan primary text for non-stop CJK runs (2-6 chars) with high IDF
            for (const tk of sortedContent) {
                if (tk.length >= 2 && !seenPrimaryEnt.has(tk) && !clueTerms.includes(tk)) {
                    clueTerms.push(tk);
                    if (clueTerms.length >= 2) break;
                }
            }
        }
        if (primaryAnchorEntity && clueTerms.length) {
            grepQueries.push({ query: `${primaryAnchorEntity} ${clueTerms[0]}`, kind: 'cooccur', limit: 16, sort_by: 'relevance' });
        } else if (primaryEntities.length >= 2) {
            grepQueries.push({ query: `${primaryEntities[0].canon} ${primaryEntities[1].canon}`, kind: 'cooccur', limit: 16, sort_by: 'relevance' });
        } else if (clueTerms.length) {
            grepQueries.push({ query: clueTerms.slice(0, 2).join(' '), kind: 'clue', limit: 14, sort_by: 'rarity' });
        } else if (primaryAnchorEntity) {
            grepQueries.push({ query: primaryAnchorEntity, kind: 'entity', limit: 12, sort_by: 'diversity' });
        }
        // Secondary rare-clue grep so dialogue-only details (not in summary) always surface even if entity wasn't on the same line
        if (clueTerms.length && primaryAnchorEntity) {
            grepQueries.push({ query: clueTerms[0], kind: 'rare_clue', limit: 12, sort_by: 'rarity' });
        }

        // 6. Build multi-probe vector crossfire queries (1 batched /embeddings call = 0 extra RPM)
        let cleanedFocus = primary;
        for (const re of LOWCOST_NOISE_PHRASES) cleanedFocus = cleanedFocus.replace(re, ' ');
        cleanedFocus = cleanedFocus.replace(/\s+/g, ' ').trim();
        if (cleanedFocus.length < 6) cleanedFocus = primary;

        const vectorProbes = [];
        const addProbe = (name, text, weight) => {
            const t = String(text || '').trim().slice(0, 320);
            if (t.length < 2) return;
            if (vectorProbes.some((p) => p.text === t)) return;
            vectorProbes.push({ name, text: t, weight });
        };
        addProbe('focus', cleanedFocus, 1.0);
        // Domain-aligned probe matching buildSceneObiText format ("人物:xxx | 关键词") with canonical aliases!
        const allCanonEnts = [...canonicalEntities, ...(needsCoref ? recentEntities.slice(0, 2).map((e) => e.canon) : [])];
        const topClues = [...quotedPhrases.slice(0, 3), ...sortedContent.slice(0, 8)];
        if (allCanonEnts.length || topClues.length) {
            const aligned = [
                allCanonEnts.length ? `人物:${allCanonEnts.slice(0, 6).join('、')}` : '',
                topClues.slice(0, 10).join(' '),
            ].filter(Boolean).join(' | ');
            addProbe('entity_aligned', aligned, 1.05);
        }
        if (needsCoref && recentEntities.length) {
            addProbe('coref', `${recentEntities.slice(0, 3).map((e) => e.canon).join('、')} ${cleanedFocus.slice(0, 160)}`, 0.85);
        }

        return {
            bm25Groups,
            grepQueries,
            quotedPhrases,
            primaryEntities,
            recentEntities,
            canonicalEntities,
            needsCoref,
            vectorProbes,
        };
    }

    return { tokenize, search, searchGroups, idfOf, isDomainTerm, extractQuerySignals };
}

function scoreVectorCrossFire(probes, qVecs, vecItems, allowedIds, { limit = 80 } = {}) {
    if (!Array.isArray(qVecs) || !qVecs.length || !Array.isArray(vecItems) || !vecItems.length) {
        return { hits: [], confidence: 0, vectorWeight: 0, probeHitCounts: [] };
    }
    const probeCount = Math.min(probes.length, qVecs.length);
    // Score every visible item against each probe
    const perProbeTop = Array.from({ length: probeCount }, () => []);
    const itemScores = new Map(); // node_id -> { best, weightedSum, weightTotal, scores: [] }
    for (const it of vecItems) {
        if (!it?.node_id || !it.q8 || (allowedIds && !allowedIds.has(it.node_id))) continue;
        const q8 = getDecodedInt8Vector(it);
        let best = -Infinity;
        let wSum = 0;
        let wTot = 0;
        const pScores = new Array(probeCount);
        for (let p = 0; p < probeCount; p++) {
            const s = dotQueryUnitWithInt8(qVecs[p], q8);
            pScores[p] = s;
            const w = Number(probes[p]?.weight) || 1;
            if (s > best) best = s;
            wSum += s * w;
            wTot += w;
            perProbeTop[p].push({ node_id: it.node_id, score: s });
        }
        itemScores.set(it.node_id, { best, mean: wTot > 0 ? wSum / wTot : best, pScores });
    }
    if (!itemScores.size) return { hits: [], confidence: 0, vectorWeight: 0, probeHitCounts: [] };

    // Identify Top-40 per probe to measure multi-probe cross-fire consensus
    const topSets = perProbeTop.map((arr) => {
        arr.sort((a, b) => b.score - a.score);
        const set = new Set();
        const cap = Math.min(40, arr.length);
        for (let i = 0; i < cap; i++) set.add(arr[i].node_id);
        return set;
    });

    const combined = [];
    for (const [nid, info] of itemScores.entries()) {
        let hitProbes = 0;
        for (let p = 0; p < probeCount; p++) {
            if (topSets[p].has(nid)) hitProbes += 1;
        }
        // Cross-fire score: emphasize best probe + weighted mean + multi-probe consensus boost
        const crossBonus = probeCount > 1 && hitProbes >= 2 ? 0.06 * (hitProbes - 1) : 0;
        const score = 0.65 * info.best + 0.35 * info.mean + crossBonus;
        combined.push({ node_id: nid, score, hitProbes, rawBest: info.best });
    }
    combined.sort((a, b) => b.score - a.score);

    // Adaptive SNR / margin gate: distinguish sharp semantic focus from flat noisy vector drift
    const topSlice = combined.slice(0, Math.min(5, combined.length));
    const tailStart = Math.min(40, Math.floor(combined.length * 0.2));
    const tailEnd = Math.min(240, combined.length);
    const tailSlice = combined.slice(tailStart, Math.max(tailStart + 1, tailEnd));
    const top5Mean = topSlice.reduce((s, x) => s + x.rawBest, 0) / Math.max(1, topSlice.length);
    const tailMean = tailSlice.reduce((s, x) => s + x.rawBest, 0) / Math.max(1, tailSlice.length);
    const tailVar = tailSlice.reduce((s, x) => s + (x.rawBest - tailMean) ** 2, 0) / Math.max(1, tailSlice.length);
    const tailStd = Math.sqrt(tailVar) + 1e-4;
    const top1 = combined[0]?.rawBest || 0;
    const top10 = combined[Math.min(9, combined.length - 1)]?.rawBest || tailMean;
    const zScore = (top1 - tailMean) / tailStd;
    const margin = top5Mean - tailMean;
    const peakGap = top1 - top10;
    // Confidence in [0, 1]: high when top1 stands out sharply above both top10 and background tail
    const zConf = Math.max(0, Math.min(1, (zScore - 2.2) / 3.2));
    const mConf = Math.max(0, Math.min(1, (margin - 0.04) / 0.12));
    const pConf = Math.max(0, Math.min(1, (peakGap - 0.02) / 0.10));
    const confidence = Number((0.45 * zConf + 0.30 * mConf + 0.25 * pConf).toFixed(3));
    const vectorWeight = Number((0.20 + 1.05 * confidence).toFixed(3));

    return {
        hits: combined.slice(0, limit),
        confidence,
        vectorWeight,
        zScore: Number(zScore.toFixed(2)),
        margin: Number(margin.toFixed(4)),
    };
}

function rrfFuseLists(lists, { rrfK = 60, limit = 12, pureTop = 0, maxPerArc = 0, arcOfId = null, maxPerSeries = 0, seriesOfId = null, crossFire = false } = {}) {
    const byId = new Map();
    const arcSources = new Map(); // arc_id -> Set<source> (only cross-modal distinct sources count for resonance!)
    for (const { source, items, weight = 1 } of lists) {
        if (!Array.isArray(items) || !items.length || !(weight > 0)) continue;
        const topScore = typeof items[0]?.score === 'number' && items[0].score > 0 ? items[0].score : 0;
        items.forEach((item, idx) => {
            const id = String(item?.node_id || '').trim();
            if (!id) return;
            const prev = byId.get(id) || { node_id: id, rrfScore: 0, sources: [], strongSources: [], denseScore: null, bm25Score: null };
            const itemBoost = Number(item?.boost) || 1;
            // Score-aware peak preservation: sharp Top-1/Top-3 dominance in BM25F or Vector stays protected against mediocre rank-15 overlaps
            const relScore = topScore > 0 && typeof item.score === 'number' ? Math.max(0, Math.min(1, item.score / topScore)) : 0;
            const peakFactor = crossFire && topScore > 0 ? (0.72 + 0.45 * relScore) : 1;
            prev.rrfScore += (weight * itemBoost * peakFactor) / (rrfK + idx + 1);
            if (!prev.sources.includes(source)) prev.sources.push(source);
            if (idx < 20 && !prev.strongSources.includes(source)) prev.strongSources.push(source);
            if (source === 'vector' && typeof item.score === 'number') prev.denseScore = item.score;
            if (source === 'bm25' && typeof item.score === 'number') prev.bm25Score = item.score;
            byId.set(id, prev);
            if (crossFire && idx < 15 && typeof arcOfId === 'function') {
                const aid = String(arcOfId(id) || '');
                if (aid) {
                    let s = arcSources.get(aid);
                    if (!s) {
                        s = new Set();
                        arcSources.set(aid, s);
                    }
                    s.add(source);
                }
            }
        });
    }
    if (crossFire) {
        for (const entry of byId.values()) {
            // Cross-modal consensus boost only when corroborated in Top-20 of >=2 distinct modalities
            const nStrong = entry.strongSources.length;
            if (nStrong === 2) entry.rrfScore *= 1.18;
            else if (nStrong === 3) entry.rrfScore *= 1.35;
            else if (nStrong >= 4) entry.rrfScore *= 1.50;
            // Arc-level cross-modal resonance: only when >=2 DIFFERENT modalities hit the same arc
            if (typeof arcOfId === 'function') {
                const aid = String(arcOfId(entry.node_id) || '');
                const srcCnt = aid ? (arcSources.get(aid)?.size || 0) : 0;
                if (srcCnt >= 2) {
                    entry.rrfScore *= 1 + Math.min(0.08, (srcCnt - 1) * 0.04);
                }
            }
        }
    }
    const sorted = [...byId.values()].sort((a, b) => b.rrfScore - a.rrfScore);
    const useArcCap = maxPerArc > 0 && typeof arcOfId === 'function';
    const useSeriesCap = maxPerSeries > 0 && typeof seriesOfId === 'function';
    if (!useArcCap && !useSeriesCap) {
        return sorted.slice(0, limit);
    }
    const arcCounts = new Map();
    const seriesCounts = new Map();
    const picked = [];
    const pickedIds = new Set();
    // Phase 1: Pure relevance fast-lane so focused single-arc queries (e.g. a specific battle) keep all top scenes.
    const directCount = Math.min(Math.max(0, Math.floor(Number(pureTop) || 0)), limit, sorted.length);
    for (let i = 0; i < directCount; i++) {
        const item = sorted[i];
        picked.push(item);
        pickedIds.add(item.node_id);
        const aid = useArcCap ? String(arcOfId(item.node_id) || '') : '';
        const sid = useSeriesCap ? String(seriesOfId(item.node_id) || '') : '';
        if (aid) arcCounts.set(aid, (arcCounts.get(aid) || 0) + 1);
        if (sid) seriesCounts.set(sid, (seriesCounts.get(sid) || 0) + 1);
    }
    // Phase 2: Diversity-balanced slots to surface cross-series / late-story arcs for broad queries.
    const overflow = [];
    for (const item of sorted) {
        if (picked.length >= limit) break;
        if (pickedIds.has(item.node_id)) continue;
        const aid = useArcCap ? String(arcOfId(item.node_id) || '') : '';
        const sid = useSeriesCap ? String(seriesOfId(item.node_id) || '') : '';
        if ((aid && (arcCounts.get(aid) || 0) >= maxPerArc) || (sid && (seriesCounts.get(sid) || 0) >= maxPerSeries)) {
            overflow.push(item);
            continue;
        }
        if (aid) arcCounts.set(aid, (arcCounts.get(aid) || 0) + 1);
        if (sid) seriesCounts.set(sid, (seriesCounts.get(sid) || 0) + 1);
        picked.push(item);
        pickedIds.add(item.node_id);
    }
    for (const item of overflow) {
        if (picked.length >= limit) break;
        picked.push(item);
    }
    return picked;
}

function resolveEmbedEndpoint(rawBase) {
    const clean = String(rawBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|models)$/i, '')
        .replace(/\/+$/, '');
    if (!clean) return '';
    return /\/embeddings$/i.test(clean) ? clean : `${clean}/embeddings`;
}

function resolveRerankEndpoint(rawBase) {
    const clean = String(rawBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|embeddings|models)$/i, '')
        .replace(/\/+$/, '');
    if (!clean) return '';
    return /\/rerank$/i.test(clean) ? clean : `${clean}/rerank`;
}

// Cross-Encoder Rerank gateway (zero host/CSRF headers, same-origin key isolation, abortable 30s timeout)
export async function requestSceneRerank(query, documents, rerankCfg = {}, { signal = null, timeoutMs = 30000 } = {}) {
    const q = String(query || '').trim();
    const docs = Array.isArray(documents) ? documents.map((d) => String(d ?? '').trim().slice(0, 2000)) : [];
    if (!q || !docs.length) return [];
    const rawRerankBase = String(rerankCfg.rerankBase || '').trim();
    const rawEmbedBase = String(rerankCfg.embedBase || '').trim();
    const rawChatBase = String(rerankCfg.chatBase || '').trim();
    const fallbackBase = rawEmbedBase || rawChatBase;
    const endpoint = resolveRerankEndpoint(rawRerankBase || fallbackBase);
    const hasExplicitKey = Boolean(String(rerankCfg.rerankKey || '').trim());
    const isSameOrigin = (a, b) => {
        if (!a || !b) return false;
        try { return new URL(resolveRerankEndpoint(a)).origin === new URL(resolveRerankEndpoint(b)).origin; }
        catch (_) { return false; }
    };
    const sameAsEmbed = !rawRerankBase ? Boolean(rawEmbedBase) : isSameOrigin(rawRerankBase, rawEmbedBase);
    const sameAsChat = !rawRerankBase ? (!rawEmbedBase && Boolean(rawChatBase)) : isSameOrigin(rawRerankBase, rawChatBase);
    if (rawRerankBase && !hasExplicitKey && !sameAsEmbed && !sameAsChat) {
        throw new Error('自定义不同域名的 Rerank API Base 时请同时填写对应的 Rerank API Key（防止其他 API Key 发送至第三方地址）');
    }
    const apiKey = String(
        rerankCfg.rerankKey
        || (sameAsEmbed ? rerankCfg.embedKey : '')
        || (sameAsChat ? rerankCfg.chatKey : '')
        || ''
    ).trim();
    const model = String(rerankCfg.rerankModel || '').trim();
    if (!endpoint || !apiKey || !model) {
        throw new Error('请先配置 Rerank 模型（rerankModel）及 API Base / Key');
    }
    let parsedUrl;
    try { parsedUrl = new URL(endpoint); }
    catch (_) { throw new Error('Rerank API Base URL 格式不合法'); }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Rerank API Base URL 仅支持 http/https');
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal?.aborted) throw new Error('检索请求已中止');
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(5000, Number(timeoutMs) || 30000));
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({ model, query: q, documents: docs, return_documents: false }),
            signal: controller.signal,
        });
        const rawText = await res.text();
        if (!res.ok) {
            throw new Error(`Rerank API ${res.status}: ${rawText.slice(0, 180)}`);
        }
        const payload = JSON.parse(rawText);
        const rawList = Array.isArray(payload?.results)
            ? payload.results
            : Array.isArray(payload?.data?.results)
                ? payload.data.results
                : Array.isArray(payload?.data)
                    ? payload.data
                    : [];
        const out = [];
        for (let i = 0; i < rawList.length; i++) {
            const it = rawList[i];
            if (!it || typeof it !== 'object') continue;
            const idx = Number.isFinite(Number(it.index ?? it.document_index ?? it.documentIndex))
                ? Math.floor(Number(it.index ?? it.document_index ?? it.documentIndex))
                : i;
            const score = Number(it.relevance_score ?? it.relevanceScore ?? it.score ?? it.rerank_score);
            if (idx >= 0 && idx < docs.length && Number.isFinite(score)) {
                out.push({ index: idx, relevanceScore: score });
            }
        }
        return out;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
    }
}

export async function requestTocEmbeddings(texts, embedCfg = {}, { signal = null } = {}) {
    const list = Array.isArray(texts) ? texts.map((t) => String(t || '').trim()).filter(Boolean) : [];
    if (!list.length) return [];
    const rawEmbedBase = String(embedCfg.embedBase || '').trim();
    const rawChatBase = String(embedCfg.chatBase || '').trim();
    const endpoint = resolveEmbedEndpoint(rawEmbedBase || rawChatBase);
    const hasExplicitEmbedKey = Boolean(String(embedCfg.embedKey || '').trim());
    let sameOriginAsChat = !rawEmbedBase || !rawChatBase;
    if (!sameOriginAsChat) {
        try {
            sameOriginAsChat = new URL(resolveEmbedEndpoint(rawEmbedBase)).origin === new URL(resolveEmbedEndpoint(rawChatBase)).origin;
        } catch (_) {
            sameOriginAsChat = false;
        }
    }
    if (rawEmbedBase && !sameOriginAsChat && !hasExplicitEmbedKey) {
        throw new Error('自定义不同域名的 Embedding API Base 时请同时填写对应的 Embedding API Key（防止 Chat API Key 发送至第三方地址）');
    }
    const apiKey = String(embedCfg.embedKey || (sameOriginAsChat ? embedCfg.chatKey : '') || '').trim();
    const model = String(embedCfg.embedModel || '').trim();
    if (!endpoint || !apiKey || !model) {
        throw new Error('请先配置 Embedding 模型（embedModel）及 API Base / Key');
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(endpoint);
    } catch (_) {
        throw new Error('Embedding API Base URL 格式不合法');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Embedding API Base URL 仅支持 http/https');
    }
    const maxAttempts = 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({ model, input: list }),
            signal: signal || undefined,
        });
        if (!res.ok) {
            const rawErr = await res.text().catch(() => '');
            const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
            if (retryable && attempt + 1 < maxAttempts && !signal?.aborted) {
                const ra = Number(res.headers?.get?.('retry-after'));
                const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(5000, ra * 1000) : 1200;
                await new Promise((resolve, reject) => {
                    if (signal?.aborted) {
                        reject(new Error('Embedding 请求已中止'));
                        return;
                    }
                    const onAbort = () => {
                        clearTimeout(timer);
                        reject(new Error('Embedding 请求已中止'));
                    };
                    const timer = setTimeout(() => {
                        signal?.removeEventListener?.('abort', onAbort);
                        resolve();
                    }, waitMs);
                    signal?.addEventListener?.('abort', onAbort, { once: true });
                });
                continue;
            }
            throw new Error(`Embedding HTTP ${res.status}${rawErr ? ': ' + rawErr.slice(0, 140) : ''}`);
        }
        const j = await res.json();
        const rawArr = Array.isArray(j?.data) ? j.data : Array.isArray(j?.embeddings) ? j.embeddings : [];
        const sorted = rawArr
            .map((it, idx) => ({
                index: Number.isInteger(it?.index) ? it.index : idx,
                vec: l2NormalizeVector(it?.embedding ?? it),
            }))
            .filter((x) => x.vec !== null)
            .sort((a, b) => a.index - b.index);
        if (sorted.length !== list.length) {
            throw new Error(`Embedding 返回条数不匹配（预期 ${list.length}，实际 ${sorted.length}）`);
        }
        return sorted.map((x) => x.vec);
    }
    return [];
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

/**
 * Auto-detect UTF-8 / UTF-16LE / UTF-16BE / GB18030 (GBK) from raw Uint8Array / ArrayBuffer in browser.
 */
export function decodeTextBufferAuto(inputBuffer) {
    const bytes = inputBuffer instanceof Uint8Array ? inputBuffer : new Uint8Array(inputBuffer);
    if (!bytes.length) return '';
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return new TextDecoder('utf-8').decode(bytes.subarray(3));
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_) {
        try {
            return new TextDecoder('gb18030').decode(bytes);
        } catch (_) {
            return new TextDecoder('utf-8').decode(bytes);
        }
    }
}

async function inflateRawBytes(compressedBytes) {
    if (typeof DecompressionStream !== 'undefined') {
        const ds = new DecompressionStream('deflate-raw');
        const writer = ds.writable.getWriter();
        writer.write(compressedBytes).catch(() => {});
        writer.close().catch(() => {});
        const ab = await new Response(ds.readable).arrayBuffer();
        return new Uint8Array(ab);
    }
    throw new Error('当前环境不支持 DecompressionStream 解压 EPUB');
}

function parseZipEntries(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocdOffset = -1;
    const minEocd = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minEocd; i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset < 0) throw new Error('无效的 EPUB/ZIP 文件结构');
    const cdCount = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    const entries = new Map();
    let ptr = cdOffset;
    const utf8 = new TextDecoder('utf-8');

    for (let i = 0; i < cdCount && ptr + 46 <= bytes.length; i++) {
        if (view.getUint32(ptr, true) !== 0x02014b50) break;
        const method = view.getUint16(ptr + 10, true);
        const compSize = view.getUint32(ptr + 20, true);
        const uncompSize = view.getUint32(ptr + 24, true);
        const nameLen = view.getUint16(ptr + 28, true);
        const extraLen = view.getUint16(ptr + 30, true);
        const commentLen = view.getUint16(ptr + 32, true);
        const localHeaderOffset = view.getUint32(ptr + 42, true);
        const name = utf8.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen)).replace(/\\/g, '/');
        entries.set(name, { name, method, compSize, uncompSize, localHeaderOffset });
        ptr += 46 + nameLen + extraLen + commentLen;
    }

    const MAX_ENTRY_UNCOMP_BYTES = 20 * 1024 * 1024;
    const MAX_TOTAL_UNCOMP_BYTES = 200 * 1024 * 1024;
    let totalReadUncompBytes = 0;

    const readEntryBytes = async (entry) => {
        if (entry.uncompSize > MAX_ENTRY_UNCOMP_BYTES) {
            throw new Error(`EPUB 条目过大（>${Math.round(MAX_ENTRY_UNCOMP_BYTES / 1048576)}MB），已拒绝解压: ${entry.name}`);
        }
        const lh = entry.localHeaderOffset;
        if (view.getUint32(lh, true) !== 0x04034b50) throw new Error(`损坏的 ZIP 条目: ${entry.name}`);
        const lNameLen = view.getUint16(lh + 26, true);
        const lExtraLen = view.getUint16(lh + 28, true);
        const dataStart = lh + 30 + lNameLen + lExtraLen;
        const rawSlice = bytes.subarray(dataStart, dataStart + entry.compSize);
        let out;
        if (entry.method === 0) out = rawSlice;
        else if (entry.method === 8) out = await inflateRawBytes(rawSlice);
        else throw new Error(`不支持的 EPUB 压缩算法 method=${entry.method}`);
        if (out.byteLength > MAX_ENTRY_UNCOMP_BYTES) {
            throw new Error(`EPUB 条目解压后超出大小限制（>${Math.round(MAX_ENTRY_UNCOMP_BYTES / 1048576)}MB）: ${entry.name}`);
        }
        totalReadUncompBytes += out.byteLength;
        if (totalReadUncompBytes > MAX_TOTAL_UNCOMP_BYTES) {
            throw new Error(`EPUB 总解压体积超出安全上限（>${Math.round(MAX_TOTAL_UNCOMP_BYTES / 1048576)}MB）`);
        }
        return out;
    };

    return { entries, readEntryBytes };
}

function decodeHtmlEntities(str) {
    return String(str || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&amp;/gi, '&');
}

function htmlToPlainLines(xhtml) {
    let s = String(xhtml || '')
        .replace(/<head[\s\S]*?<\/head>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '');
    let headingTitle = '';
    const hm = s.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
    if (hm) {
        headingTitle = decodeHtmlEntities(hm[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    }
    s = decodeHtmlEntities(
        s
            .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|section|article)>/gi, '\n')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '')
    );
    const lines = s
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    return { headingTitle, lines };
}

/**
 * Pure-browser zero-dependency EPUB parser using native DecompressionStream('deflate-raw').
 * Extracts chapters in OPF spine order (or sorted XHTML fallback) and converts to novel text lines.
 */
export async function extractEpubTextInBrowser(inputBuffer) {
    const bytes = inputBuffer instanceof Uint8Array ? inputBuffer : new Uint8Array(inputBuffer);
    const { entries, readEntryBytes } = parseZipEntries(bytes);

    let opfPath = '';
    if (entries.has('META-INF/container.xml')) {
        const cTxt = decodeTextBufferAuto(await readEntryBytes(entries.get('META-INF/container.xml')));
        const m = cTxt.match(/full-path=["']([^"']+\.opf)["']/i);
        if (m) opfPath = m[1];
    }
    if (!opfPath) {
        for (const k of entries.keys()) {
            if (k.toLowerCase().endsWith('.opf')) {
                opfPath = k;
                break;
            }
        }
    }

    let orderedHtmlPaths = [];
    if (opfPath && entries.has(opfPath)) {
        const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
        const opfTxt = decodeTextBufferAuto(await readEntryBytes(entries.get(opfPath)));
        const manifest = new Map();
        const itemRe = /<item\b([^>]+?)\/?>/gi;
        let im;
        while ((im = itemRe.exec(opfTxt)) !== null) {
            const attrs = im[1];
            const idM = attrs.match(/\bid=["']([^"']+)["']/i);
            const hrefM = attrs.match(/\bhref=["']([^"']+)["']/i);
            const typeM = attrs.match(/\bmedia-type=["']([^"']+)["']/i);
            if (idM && hrefM) {
                const rawHref = hrefM[1].split('#')[0];
                let hrefClean = rawHref;
                try {
                    hrefClean = decodeURIComponent(rawHref);
                } catch (_) {
                    hrefClean = rawHref;
                }
                const mediaType = typeM ? typeM[1].toLowerCase() : '';
                if (mediaType.includes('html') || /\.(?:xhtml|html|htm)$/i.test(hrefClean)) {
                    const combined = hrefClean.startsWith('/') ? hrefClean : `${opfDir}${hrefClean}`;
                    const parts = [];
                    for (const seg of combined.replace(/\\/g, '/').split('/')) {
                        if (!seg || seg === '.') continue;
                        if (seg === '..') {
                            if (parts.length) parts.pop();
                        } else {
                            parts.push(seg);
                        }
                    }
                    const resolved = parts.join('/');
                    manifest.set(idM[1], resolved);
                }
            }
        }
        const itemrefRe = /<itemref\b[^>]*?\bidref=["']([^"']+)["']/gi;
        let rm;
        while ((rm = itemrefRe.exec(opfTxt)) !== null) {
            const p = manifest.get(rm[1]);
            if (p && entries.has(p)) orderedHtmlPaths.push(p);
        }
    }

    if (!orderedHtmlPaths.length) {
        orderedHtmlPaths = [...entries.keys()]
            .filter((k) => /\.(?:xhtml|html|htm)$/i.test(k) && !/(?:nav|toc|cover)\.(?:xhtml|html|htm)$/i.test(k))
            .sort();
    }

    const outLines = [];
    const isEpubChapHeading = (raw) => {
        const s = String(raw || '').trim();
        if (!s || s.length > 65 || /[“”]/.test(s) || s.endsWith('。')) return false;
        return /^(?:##+\s*)?(?:第[零〇一二三四五六七八九十百千万两0-9]+(?:章|节|回|幕|话)|(?:Chapter|Episode)\s+\d+|(?:序章|楔子|引子|尾声|终章|后记|番外|外传|间章|幕间)(?:[零〇一二三四五六七八九十两0-9]*)(?:$|[\s　：:·•、\-—]))/i.test(s);
    };
    let chapCounter = 1;
    for (const p of orderedHtmlPaths) {
        const ent = entries.get(p);
        if (!ent) continue;
        const rawHtml = decodeTextBufferAuto(await readEntryBytes(ent));
        const { headingTitle, lines } = htmlToPlainLines(rawHtml);
        if (!lines.length || lines.join('').length < 15) continue;
        const hasChapHeader = lines.slice(0, 5).some((l) => isEpubChapHeading(l));
        if (!hasChapHeader) {
            if (headingTitle && isEpubChapHeading(headingTitle)) {
                outLines.push(`## ${headingTitle}`);
            } else if (headingTitle) {
                outLines.push(`## 第${chapCounter}章 ${headingTitle}`);
            } else {
                outLines.push(`## 第${chapCounter}章`);
            }
        }
        chapCounter += 1;
        outLines.push(...lines);
    }
    return outLines.join('\n');
}

// Pure-JS Heuristic Novel Builder (.txt / .md) for In-Browser Serverless Mode
const CN_NUM_MAP = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 百: 100, 千: 1000 };
function parseChineseOrArabicInt(raw) {
    const s = String(raw || '').trim();
    if (/^\d+$/.test(s)) return Number(s);
    let total = 0;
    let cur = 0;
    for (const ch of s) {
        const v = CN_NUM_MAP[ch];
        if (v === undefined) return null;
        if (v >= 10) {
            total += (cur || 1) * v;
            cur = 0;
        } else {
            cur = cur * 10 + v;
        }
    }
    return total + cur || null;
}

const ALLOWED_TONE_TAGS = ['战斗/危机', '温情/日常', '心理/独白', '权谋/悬疑', '设定/档案', '叙事/剧情'];
const TONE_TAG_KEYWORDS = [
    ['战斗/危机', ['战斗', '危机', '打斗', '交锋', '激战', '追杀', '遇袭', '生死', '斗法']],
    ['温情/日常', ['温情', '日常', '温馨', '休闲', '治愈', '相处', '轻松', '欢快']],
    ['心理/独白', ['心理', '独白', '内心', '回忆', '情感', '情绪', '纠葛', '纠结', '迷惘', '感伤', '暧昧']],
    ['权谋/悬疑', ['权谋', '悬疑', '阴谋', '暗流', '谜团', '揭秘', '推理', '秘密', '密谋', '侦查', '诡秘']],
    ['设定/档案', ['设定', '档案', '世界观', '背景', '资料', '科普', '说明', '介绍']],
    ['叙事/剧情', ['叙事', '剧情', '主线', '推进', '过渡', '转折', '发展']],
];

function normalizeToneTags(raw, fallback = null, limit = 2) {
    const rawItems = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
    const items = [];
    for (const entry of rawItems) {
        const str = String(entry || '').trim();
        if (!str) continue;
        for (const part of str.split(/[,，、;；|]+/)) {
            const p = part.trim();
            if (p) items.push(p);
        }
    }
    const out = [];
    for (const s of items) {
        let matched = null;
        if (ALLOWED_TONE_TAGS.includes(s)) {
            matched = s;
        } else {
            for (const [canon, kws] of TONE_TAG_KEYWORDS) {
                if (kws.some((k) => s.includes(k))) {
                    matched = canon;
                    break;
                }
            }
        }
        if (matched && !out.includes(matched)) {
            out.push(matched);
            if (out.length >= limit) break;
        }
    }
    if (!out.length) {
        const fb = fallback ? normalizeToneTags(fallback, null, limit) : [];
        return fb.length ? fb : ['叙事/剧情'];
    }
    return out.slice(0, limit);
}

function inferToneTags(text) {
    const s = String(text || '');
    const tags = [];
    if (/(?:战斗|攻击|爆炸|剑|枪|火光|杀|血|死|危机|轰鸣|交锋|突袭)/.test(s)) tags.push('战斗/危机');
    if (/(?:微笑|温柔|茶|午后|阳光|日常|轻声|拥抱|晚安|散步|厨房)/.test(s)) tags.push('温情/日常');
    if (/(?:历史|纪元|档案|设定|法则|原理|组织|编年|体系|阶级)/.test(s)) tags.push('设定/档案');
    if (/(?:心想|沉默|回忆|孤独|梦境|怀疑|愧疚|秘密|凝视)/.test(s)) tags.push('心理/独白');
    if (!tags.length) tags.push('叙事/剧情');
    return tags.slice(0, 2);
}

function extractDialogueCast(text) {
    const counts = new Map();
    const stop = new Set(['自己', '他们', '她们', '我们', '你们', '大家', '众人', '有人', '男人', '女人', '少年', '少女', '声音', '系统']);
    const re = /([\u4e00-\u9fff]{2,4})(?:说道|问道|笑道|低声道|冷笑道|回答|开口|叹道|喊道|看着|转身)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const name = m[1];
        if (!stop.has(name)) counts.set(name, (counts.get(name) || 0) + 1);
    }
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map((x) => x[0]);
}

function makeHeuristicSummary(text) {
    const lines = String(text || '')
        .split(/\n+/)
        .map((l) => l.trim())
        .filter((l) => l.length > 6);
    if (!lines.length) return '';
    if (lines.length === 1) return lines[0].slice(0, 140);
    const first = lines[0].slice(0, 75);
    const last = lines[lines.length - 1].slice(0, 65);
    return first === last ? first : `${first} … ${last}`;
}

// ── 正文清洗（与 builders/build_novel.py 对齐） ─────────────────────────────
// 原则：只删高置信度的噪声（网页代码、站点广告、水印），宁可漏删也不误伤原文；
// 每一类删除都计数并抽样，供导入预检展示。

// 盗版站页脚/提示语：这类句子本身就是广告，整行删除。
const AD_FOOTER_RE = /网页版章节内容慢|请退出转码页面|为你提供最快的.{0,40}更新|更多电子书请访问|请记住本[书站].{0,4}域名|手机版网址|免费阅读[。.]?\s*https?:\/\/|^[-=]{3,}\s*章节内容开始\s*[-=]{3,}$|^『还在连载中/i;
// 站名：常被粘在正文句尾当水印。只有带网址的行、或不含对白也不成句的短行（≤40 字）才整行删除；其余先去掉句尾/行内水印再保留原句。
const AD_SITE_RE = /爱下电子书|ixdzs|笔趣阁|妙笔坊|爱阅小说|恋上你看书|起点中文网|晋江文学城|飞卢小说|全本小说网/i;
// 行内水印：「巘戅站名巘戅」「攫欝」、连续 HTML 实体、粘在句末的站名。
const INLINE_WATERMARK_RES = [
    /巘戅[^巘戅\n]{0,40}?(?:巘戅|戅)[。.]?/g,
    /攫欝/g,
    /^攫(?=[。.\s“「])[。.]?|攫$/g, // 「攫欝」被截断后残留的单字
    /(?:&#\d{2,5};?){3,}/g,
    /(?<=[。！？!?…”」』）)\]])\s*(?:新笔趣阁|笔趣阁|妙笔坊|爱下电子书|恋上你看书网?)$/,
];
const URL_RE = /https?:\/\/\S+|www\.[a-z0-9-]+\.[a-z]{2,}\S*/gi;

const NOVEL_VOL_RE = /^\s*(?:#\s*)?(第[零〇一二三四五六七八九十百千0-9]+(?:卷|部|篇|集)|Volume\s+\d+|Book\s+\d+)(?:[\s：:·、，,-]+(.{0,36}))?\s*$/i;
const NOVEL_CHAP_RE = /^\s*(?:##+\s*)?(?:第([零〇一二三四五六七八九十百千万两0-9]+)(?:章|节|回|幕|话)(?:[\s　：:·•、，,-]*([^\n]{0,45}))?|(?:Chapter|Episode)\s+(\d+)(?:[\s：:·、，,-]+([^\n]{0,45}))?|(?:序章|楔子|引子|尾声|终章|后记|番外|外传|间章|幕间)[零〇一二三四五六七八九十两0-9]*(?:$|[\s　：:·•、\-—]+[^\n]{0,45}))\s*$/i;
const VOL_TEASER_RE = /敬请期待|求月票|求收藏|求订阅|求推荐|完结感言|新书/;

const WEB_TAG_START_RE = /^<(script|style)(?:\s[^>]*)?>/i;
const WEB_CODE_START_RE = /^(?:\(\s*window\.[A-Za-z_$][\w$]*\s*(?:\|\|=|\|\|)\s*\[\s*\]\s*\)\.push\s*\(|window\.[A-Za-z_$][\w$]*\s*=\s*window\.[A-Za-z_$][\w$]*|mw\.(?:hook|loader|config)\s*\(|RLQ\.push\s*\(|@(?:keyframes|media|supports|import|charset)\b|html\s*>\s*body\s*>|\.mw-[a-zA-Z0-9_-]+|\$\(\s*(?:function\b|document\b|\(\s*\)\s*=>)|document\.(?:addEventListener|querySelector|getElementById)\s*\()/;
const GENERIC_CODE_LINE_RE = /^\s*(?:const|let|var|function|async\s+function|return|import|export)\s+[A-Za-z_$]|^\s*(?:if|else\s+if|for|while|switch|catch)\s*\([^)]*\)\s*\{|^\s*[}\])]+;?\s*$|^\s*[.#][A-Za-z_-][\w-]*(?:[\s>+~.:#[\]=*"'\w-])*\{\s*$|^\s*[a-z-]{2,24}\s*:\s*[^:\n]{1,120};\s*$|=>\s*\{|\.\w+\([^)]*\);\s*$/;
const CJK_RE_G = /[一-鿿]/g;

function countCjk(s) {
    const m = String(s || '').match(CJK_RE_G);
    return m ? m.length : 0;
}

function isNovelHeadingLine(s) {
    if (!s) return false;
    if (/^#{1,6}\s+\S/.test(s)) return true;
    if (s.length <= 42 && NOVEL_VOL_RE.test(s) && !VOL_TEASER_RE.test(s)) return true;
    const isProse = /[“”]/.test(s) || s.endsWith('。');
    return !isProse && s.length <= 55 && NOVEL_CHAP_RE.test(s);
}

function braceDelta(line) {
    let delta = 0;
    let quote = null;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) { escaped = false; continue; }
        if (quote) {
            if (ch === '\\') escaped = true;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '/' && line[i + 1] === '/' && (i === 0 || line[i - 1] !== ':')) break;
        if (ch === "'" || ch === '"' || ch === '`') quote = ch;
        else if ('{[('.includes(ch)) delta += 1;
        else if ('}])'.includes(ch)) delta -= 1;
    }
    return delta;
}

function looksLikeChineseProse(s) {
    if (!s || s.length < 15) return false;
    const cjk = countCjk(s);
    if (cjk < 12) return false;
    const nonWs = s.replace(/\s+/g, '').length;
    if (!nonWs || cjk / nonWs < 0.45) return false;
    return !/[{};]|=>|function\s*\(|const\s+\w+|var\s+\w+|let\s+\w+/.test(s);
}

/** 解析自定义剥离规则：每条为 `start=<正则>||end=<正则>`、`start=<正则>,end=<正则>` 或单个 `<正则>`；`#` 开头为注释。 */
export function parseStripBlockSpecs(specs) {
    const list = Array.isArray(specs) ? specs : String(specs || '').split('\n');
    const out = [];
    for (const raw of list) {
        const spec = String(raw || '').trim();
        if (!spec || spec.startsWith('#')) continue;
        let startPat = spec;
        let endPat = '';
        const sep = spec.indexOf('||end=');
        if (sep >= 0) {
            startPat = spec.slice(0, sep);
            endPat = spec.slice(sep + 6);
        } else {
            const m = spec.match(/[,，]\s*end=/);
            if (m) {
                startPat = spec.slice(0, m.index);
                endPat = spec.slice(m.index + m[0].length);
            }
        }
        if (startPat.startsWith('start=')) startPat = startPat.slice(6);
        startPat = startPat.trim();
        endPat = endPat.trim();
        if (!startPat) throw new Error(`自定义剥离规则缺少起始正则：${spec}`);
        try {
            out.push({ startRe: new RegExp(startPat), endRe: endPat ? new RegExp(endPat) : null });
        } catch (e) {
            throw new Error(`自定义剥离规则正则无效：${spec}（${e.message}）`);
        }
    }
    return out;
}

function isUrlOnlyLine(s) {
    if (!/https?:\/\/|www\./i.test(s)) return false;
    URL_RE.lastIndex = 0;
    const rest = s.replace(URL_RE, '').replace(/[\s:：,，。.、|·\-—_()（）【】[\]<>《》]/g, '');
    // 去掉网址后只剩“下载/阅读/地址”这类引导词，才算网址行；正文里提到网址的句子保留原样。
    return rest.length <= 12;
}

/**
 * 在切章之前清洗正文行。返回清洗后的行与统计（含抽样），不修改入参。
 * cleanAds=false 时只执行自定义剥离规则。
 */
export function cleanNovelLinesInBrowser(lines, { bookName = '', cleanAds = true, stripBlocks = [] } = {}) {
    const custom = parseStripBlockSpecs(stripBlocks);
    const stats = {
        web_blocks: 0, web_lines: 0,
        custom_blocks: 0, custom_lines: 0,
        ad_lines: 0, banner_lines: 0, book_name_lines: 0,
        inline_fixes: 0, front_matter_lines: 0, glued_prefixes: 0,
        samples: [],
    };
    const sample = (kind, text) => {
        if (stats.samples.length < 12) stats.samples.push({ kind, text: String(text || '').trim().slice(0, 80) });
    };
    if (!cleanAds && !custom.length) return { lines: lines.slice(), stats };

    // 1) 网页 script/style 块、带明确起始特征的 JS/CSS 块、自定义区块。遇到章节标题立刻停止，防止吞章。
    const pass1 = [];
    let mode = null;
    let endRe = null;
    let depth = 0;
    let opened = false;
    let codeLines = 0;
    let sawBlank = false;
    let customLines = 0;
    for (const raw of lines) {
        const s = String(raw || '').trim();
        if (mode) {
            if (isNovelHeadingLine(s)) {
                mode = null;
            } else if (mode === 'custom') {
                stats.custom_lines += 1;
                customLines += 1;
                if ((endRe && endRe.test(s)) || customLines >= 2000) mode = null;
                continue;
            } else if (mode === 'tag') {
                stats.web_lines += 1;
                if (endRe.test(s)) mode = null;
                continue;
            } else if (!s) {
                sawBlank = true;
                stats.web_lines += 1;
                codeLines += 1;
                if (codeLines >= 400) mode = null;
                continue;
            } else if (sawBlank && looksLikeChineseProse(s)) {
                mode = null;
            } else {
                stats.web_lines += 1;
                codeLines += 1;
                sawBlank = false;
                depth += braceDelta(s);
                if (depth > 0) opened = true;
                if ((opened && depth <= 0) || codeLines >= 400) mode = null;
                continue;
            }
        }

        const hit = custom.find((r) => r.startRe.test(s));
        if (hit) {
            stats.custom_blocks += 1;
            stats.custom_lines += 1;
            sample('自定义规则', s);
            if (!(hit.endRe && hit.endRe.test(s))) {
                mode = 'custom';
                endRe = hit.endRe;
                customLines = 1;
            }
            continue;
        }

        if (cleanAds && s) {
            const tm = s.match(WEB_TAG_START_RE);
            if (tm) {
                stats.web_blocks += 1;
                stats.web_lines += 1;
                sample('网页代码', s);
                const tagEnd = new RegExp(`</${tm[1]}\\s*>`, 'i');
                if (!tagEnd.test(s)) {
                    mode = 'tag';
                    endRe = tagEnd;
                }
                continue;
            }
            if (countCjk(s) <= 4 && WEB_CODE_START_RE.test(s)) {
                stats.web_blocks += 1;
                stats.web_lines += 1;
                sample('网页代码', s);
                const d = braceDelta(s);
                if (d > 0 || /(?:[{([,]|=>|\/\*)$/.test(s)) {
                    mode = 'code';
                    depth = Math.max(d, 0);
                    opened = d > 0;
                    codeLines = 1;
                    sawBlank = false;
                }
                continue;
            }
        }
        pass1.push(raw);
    }
    if (!cleanAds) return { lines: pass1, stats };

    // 2) 没有起始特征的连续 JS/CSS（≥3 行代码语法、中文占比 <25%）。
    const pass2 = [];
    let run = [];
    const flushRun = () => {
        if (!run.length) return;
        const nonEmpty = run.map((r) => String(r).trim()).filter(Boolean);
        const joined = nonEmpty.join('');
        const nonWs = joined.replace(/\s+/g, '').length;
        if (nonEmpty.length >= 3 && (nonWs ? countCjk(joined) / nonWs : 0) < 0.25) {
            stats.web_blocks += 1;
            stats.web_lines += run.length;
            sample('网页代码', nonEmpty[0]);
        } else {
            pass2.push(...run);
        }
        run = [];
    };
    for (const raw of pass1) {
        const s = String(raw || '').trim();
        if (s && !isNovelHeadingLine(s) && s.length <= 300 && GENERIC_CODE_LINE_RE.test(s)) {
            run.push(raw);
            continue;
        }
        flushRun();
        pass2.push(raw);
    }
    flushRun();

    // 3) 文件头横幅、广告/网址行、单独的书名行、行内水印乱码。
    const out = [];
    const book = String(bookName || '').trim();
    const bookRe = book.length >= 2
        ? new RegExp(`^[，,、\\s]*《?${escapeRegExp(book)}》?[，,。:：\\s]*$`)
        : null;
    let inBanner = false;
    let passedContent = false;
    for (const raw of pass2) {
        const s = String(raw || '').trim();
        if (!passedContent) {
            if (inBanner) {
                stats.banner_lines += 1;
                if (s.endsWith('』')) inBanner = false;
                continue;
            }
            if (s.startsWith('『') && !s.endsWith('』')) {
                inBanner = true;
                stats.banner_lines += 1;
                sample('文件头', s);
                continue;
            }
            if (s.startsWith('『') && s.endsWith('』') && /作者[:：]|状态[:：]|内容简介|连载中/.test(s)) {
                stats.banner_lines += 1;
                sample('文件头', s);
                continue;
            }
        }
        let cleaned = s;
        for (const re of INLINE_WATERMARK_RES) cleaned = cleaned.replace(re, '');
        cleaned = cleaned.trim();
        if (cleaned && (AD_FOOTER_RE.test(cleaned) || isUrlOnlyLine(cleaned) || (AD_SITE_RE.test(cleaned) && (/https?:\/\//i.test(cleaned) || (cleaned.length <= 40 && !/[“”「」。！？]/.test(cleaned)))))) {
            stats.ad_lines += 1;
            sample('广告/网址', s);
            continue;
        }
        if (cleaned && bookRe && bookRe.test(cleaned)) {
            stats.book_name_lines += 1;
            sample('书名行', s);
            continue;
        }
        if (cleaned !== s) {
            stats.inline_fixes += 1;
            sample('水印乱码', s);
        }
        if (cleaned) {
            passedContent = true;
            out.push(cleaned);
        } else if (!s) {
            out.push('');
        }
    }
    return { lines: out, stats };
}

/** 章标题被粘在正文首行（如「书名正文卷第1章启程清晨……」）时，切掉重复的前缀。 */
function stripGluedChapterPrefix(bodyLines, bookName, title) {
    if (!bodyLines.length) return false;
    const normTitle = String(title || '').replace(/\s+/g, '');
    if (!normTitle) return false;
    const first = bodyLines[0];
    const book = String(bookName || '').trim();
    const m = first.match(new RegExp(`^(?:${book ? escapeRegExp(book) : '(?!)'})?(?:正文卷|正文|VIP卷)?\\s*`));
    const rest = m ? first.slice(m[0].length) : first;
    if (!rest.slice(0, normTitle.length + 8).replace(/\s+/g, '').startsWith(normTitle)) return false;
    let idx = 0;
    let matched = 0;
    while (idx < rest.length && matched < normTitle.length) {
        if (!/\s/.test(rest[idx])) matched += 1;
        idx += 1;
    }
    const trimmed = rest.slice(idx).replace(/^[\s：:.\-—]+/, '');
    if (trimmed) bodyLines[0] = trimmed;
    else bodyLines.shift();
    return true;
}

export function buildNovelCorpusInBrowser({ rawText, corpusId, name, category = '正文', cleanAds = true, stripBlocks = [], existingPack = null, virtualSeriesSize = 80 }) {
    const rawLines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
    const cleanedRes = cleanNovelLinesInBrowser(rawLines, { bookName: name, cleanAds, stripBlocks });
    const cleanStats = cleanedRes.stats;
    const lines = cleanedRes.lines;
    const volRe = NOVEL_VOL_RE;
    const chapRe = NOVEL_CHAP_RE;

    let currentSeries = '';
    let autoVolIdx = 1;
    let lastChapNum = 0;
    const rawChapters = [];
    let curChap = null;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        const vm = line.match(volRe);
        if (vm && line.length <= 42 && !VOL_TEASER_RE.test(line)) {
            currentSeries = `${vm[1]}${vm[2] ? ' ' + vm[2].trim() : ''}`.trim();
            continue;
        }

        const isProseSentence = /[“”]/.test(line) || line.endsWith('。');
        const cm = !isProseSentence && line.length <= 55 ? line.match(chapRe) : null;
        if (cm) {
            const numPart = cm[1] || cm[3] || '';
            const chapNum = numPart ? parseChineseOrArabicInt(numPart) : null;
            if (chapNum === 1 && lastChapNum >= 5 && !vm) {
                if (!currentSeries) {
                    for (const prev of rawChapters) {
                        if (!prev.series) prev.series = `第${autoVolIdx}卷`;
                    }
                }
                autoVolIdx += 1;
                currentSeries = `第${autoVolIdx}卷`;
            }
            if (chapNum !== null) lastChapNum = chapNum;
            const title = line.replace(/^##+\s*/, '').trim();
            curChap = {
                title,
                series: currentSeries,
                lines: [],
            };
            rawChapters.push(curChap);
            continue;
        }

        if (!curChap) {
            curChap = { title: '序幕', series: currentSeries, lines: [] };
            rawChapters.push(curChap);
        }
        curChap.lines.push(line);
    }

    // 第一个章标题之前的「作者/简介」页或极短文本属于书籍信息，不当作序幕入库。比 build_novel.py（<400 字）保守，避免误删无标题的短开篇。
    if (cleanAds && rawChapters.length > 1 && rawChapters[0].title === '序幕') {
        const head = rawChapters[0].lines.join('\n');
        if (head.length < 80 || /推荐一本书|作者[:：]|状态[:：]|内容简介/.test(head.slice(0, 300))) {
            cleanStats.front_matter_lines += rawChapters[0].lines.length;
            if (head.trim() && cleanStats.samples.length < 12) cleanStats.samples.push({ kind: '书前信息', text: head.replace(/\s+/g, ' ').trim().slice(0, 80) });
            rawChapters.shift();
        }
    }
    if (cleanAds) {
        for (const c of rawChapters) {
            if (c.title !== '序幕' && stripGluedChapterPrefix(c.lines, name, c.title)) cleanStats.glued_prefixes += 1;
        }
    }
    const validChaps = rawChapters.filter((c) => c.lines.join('\n').trim().length > 0);
    const existingArcs = existingPack ? preserveExistingArcLlmFlags(existingPack) : [];
    const existingTexts = existingPack?.textsData && typeof existingPack.textsData === 'object' ? existingPack.textsData : {};
    const maxExistingOrder = existingArcs.reduce((m, a) => Math.max(m, Number(a?.order) || 0), 0);
    const maxExistingArcNum = existingArcs.reduce((m, a) => {
        const n = parseInt(String(a?.arc_id || ''), 10);
        return Number.isFinite(n) ? Math.max(m, n) : m;
    }, 0);
    let maxExistingNodeNum = 0;
    for (const k of Object.keys(existingTexts)) {
        const n = parseInt(String(k), 10);
        if (Number.isFinite(n)) maxExistingNodeNum = Math.max(maxExistingNodeNum, n);
    }
    for (const a of existingArcs) {
        for (const s of a?.scenes || []) {
            const n = parseInt(String(s?.node_id || ''), 10);
            if (Number.isFinite(n)) maxExistingNodeNum = Math.max(maxExistingNodeNum, n);
        }
    }

    const newArcs = [];
    const newTextsData = {};
    let arcSeq = maxExistingArcNum + 1;
    let orderSeq = maxExistingOrder + 1;
    let nodeSeq = maxExistingNodeNum + 1;
    let newChars = 0;

    for (const ch of validChaps) {
        const arcId = String(arcSeq).padStart(4, '0');
        const fullText = ch.lines.join('\n');
        const singleChapterCap = 6500;
        const minSize = 1800;
        const targetSize = 3600;
        const maxSize = 4800;
        const chunks = [];
        let buf = [];
        let bufLen = 0;

        if (fullText.length <= singleChapterCap) {
            chunks.push(fullText);
        } else {
            for (const p of ch.lines) {
                if (p.length > maxSize) {
                    if (buf.length > 0) {
                        chunks.push(buf.join('\n'));
                        buf = [];
                        bufLen = 0;
                    }
                    const sentences = p.split(/(?<=[。！？!?\.])\s*/).filter(Boolean);
                    if (sentences.length <= 1) {
                        for (let k = 0; k < p.length; k += targetSize) {
                            chunks.push(p.slice(k, k + targetSize));
                        }
                    } else {
                        let sbuf = [];
                        let slen = 0;
                        for (const sent of sentences) {
                            if (slen > 0 && slen + sent.length > maxSize) {
                                chunks.push(sbuf.join(''));
                                sbuf = [sent];
                                slen = sent.length;
                            } else {
                                sbuf.push(sent);
                                slen += sent.length;
                                if (slen >= targetSize) {
                                    chunks.push(sbuf.join(''));
                                    sbuf = [];
                                    slen = 0;
                                }
                            }
                        }
                        if (sbuf.length > 0) chunks.push(sbuf.join(''));
                    }
                    continue;
                }
                if (buf.length > 0 && (bufLen + p.length + 1 > maxSize || bufLen >= targetSize)) {
                    chunks.push(buf.join('\n'));
                    buf = [p];
                    bufLen = p.length;
                } else {
                    buf.push(p);
                    bufLen += p.length + (buf.length > 1 ? 1 : 0);
                    if (bufLen >= targetSize) {
                        chunks.push(buf.join('\n'));
                        buf = [];
                        bufLen = 0;
                    }
                }
            }
            if (buf.length > 0) {
                const tailTxt = buf.join('\n');
                if (
                    chunks.length > 0 &&
                    tailTxt.length < Math.max(900, Math.floor(minSize / 2)) &&
                    chunks[chunks.length - 1].length + tailTxt.length + 1 <= maxSize + 1200
                ) {
                    chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n${tailTxt}`;
                } else {
                    chunks.push(tailTxt);
                }
            }
        }

        const scenes = [];
        for (let i = 0; i < chunks.length; i++) {
            const scText = chunks[i];
            const nodeId = String(nodeSeq++).padStart(4, '0');
            const scTitle = chunks.length === 1 ? ch.title : `${ch.title}（${i + 1}）`;
            const scSummary = makeHeuristicSummary(scText);
            const scTones = inferToneTags(scText);
            scenes.push({
                node_id: nodeId,
                group: `${arcId}-${i + 1}`,
                group_title: scTitle,
                title: scTitle,
                order: orderSeq,
                chars: scText.length,
                tone_tags: scTones,
                summary: scSummary,
                _llm_done: false,
            });
            newTextsData[nodeId] = {
                arc_id: arcId,
                arc_title: ch.title,
                group: `${arcId}-${i + 1}`,
                group_title: scTitle,
                text: scText,
            };
        }

        const cast = extractDialogueCast(fullText);
        const arcChars = fullText.length;
        newChars += arcChars;
        newArcs.push({
            arc_id: arcId,
            arc_key: `${corpusId}-${arcId}`,
            title: ch.title,
            series: ch.series || '',
            category: category || '正文',
            order: orderSeq,
            total_chars: arcChars,
            description: scenes[0]?.summary || ch.title,
            characters: cast,
            key_items: [],
            tone_tags: scenes[0]?.tone_tags || ['叙事/剧情'],
            _llm_done: false,
            scenes,
        });
        arcSeq += 1;
        orderSeq += 1;
    }

    const bucketThreshold = Math.max(10, Number(virtualSeriesSize) || 80);
    const seriesBuckets = new Map();
    for (const a of newArcs) {
        const key = String(a.series || '');
        if (!seriesBuckets.has(key)) seriesBuckets.set(key, []);
        seriesBuckets.get(key).push(a);
    }
    for (const [serKey, list] of seriesBuckets.entries()) {
        const baseName = serKey || '正文卷';
        let offset = 0;
        let plainCount = 0;
        let hasExistingBuckets = false;
        for (const ea of existingArcs) {
            const eaSer = String(ea?.series || '').trim() || '正文卷';
            if (eaSer === baseName) {
                plainCount += 1;
            } else if (eaSer.startsWith(`${baseName} (`) && eaSer.endsWith(')')) {
                const rangeStr = eaSer.slice(baseName.length + 2, -1);
                const m = /^\d+-(\d+)$/.exec(rangeStr);
                if (m) {
                    hasExistingBuckets = true;
                    offset = Math.max(offset, parseInt(m[1], 10));
                }
            }
        }
        if (!hasExistingBuckets && list.length <= bucketThreshold) continue;
        offset = Math.max(offset, plainCount);
        for (let i = 0; i < list.length; i += bucketThreshold) {
            const chunkEnd = Math.min(i + bucketThreshold, list.length);
            const start = offset + i + 1;
            const end = offset + chunkEnd;
            const label = `${baseName} (${start}-${end})`;
            for (let j = i; j < chunkEnd; j++) {
                list[j].series = label;
            }
        }
    }

    const arcs = [...existingArcs, ...newArcs];
    const textsData = { ...existingTexts, ...newTextsData };
    const existingStats = existingPack?.indexData?.stats || {};
    const totalChars = (Number(existingStats.total_chars) || 0) + newChars;

    const existingLlmScenes = typeof existingStats.llm_scenes === 'number'
        ? existingStats.llm_scenes
        : existingArcs.reduce((sum, a) => sum + (a.scenes || []).filter((s) => s._llm_done === true).length, 0);
    const existingLlmArcs = typeof existingStats.llm_arcs === 'number'
        ? existingStats.llm_arcs
        : existingArcs.filter((a) => a._llm_done === true).length;

    const indexData = {
        version: 2,
        corpus_id: corpusId,
        corpus_name: existingPack?.indexData?.corpus_name || name || corpusId,
        built_at: new Date().toISOString(),
        stats: {
            arcs: arcs.length,
            scenes: Object.keys(textsData).length,
            total_chars: totalChars,
            max_order: arcs.reduce((m, a) => Math.max(m, Number(a?.order) || 0), 0),
            llm_scenes: existingLlmScenes,
            llm_arcs: existingLlmArcs,
        },
        series_summaries: { ...(existingPack?.indexData?.series_summaries || {}) },
        arcs,
    };

    const config = existingPack?.config
        ? normalizeCorpusConfig(existingPack.config, corpusId)
        : normalizeCorpusConfig({ id: corpusId, name: name || corpusId }, corpusId);
    const graphData = Array.isArray(existingPack?.graphData) ? existingPack.graphData : [];
    return { id: corpusId, config, indexData, textsData, graphData, cleanStats };
}

// ── 世界书条目解析 ───────────────────────────────────────────────────────────
// LoreCodex 不替作者决定哪些设定该常驻：导入时列出全部条目及其在酒馆里的状态，
// 由用户勾选要交给按需检索的部分（例如把大块参考设定从常驻改为检索后，在酒馆里关掉）。

const GAME_STAT_NOISE_RE = /伤害提高|暴击率|稳态伤害|导染指数|不可叠加|回合最多触发|造成.{0,12}伤害|防御提高|攻击力提高|生命上限|暴击伤害|技能冷却|精准伤害|范围伤害|掩体|格挡|破稳|活动期间|累计登录|活动奖励|充值|礼包|掉落率|穿甲等级|穿透等级|抽奖券|每周一重置|是否确认选择序列|是否确认重置序列|敬请期待|版本更新|维护|可获赠|用于.{0,16}兑换/g;
const MARKUP_MACRO_RE = /<style[\s\S]*?<\/style>|<!--[\s\S]*?-->|<[^>]+>|\{\{[^}]*\}\}/gi;

/** 与 builders/build_lore.py 的 is_noise_entry 一致：极短、几乎全是样式/变量宏、或游戏数值/运营文案。 */
function loreNoiseReason(text) {
    const clean = String(text || '').trim();
    if (clean.length < 20) return '内容过短';
    const stripped = clean.replace(MARKUP_MACRO_RE, ' ').replace(/\s+/g, ' ').trim();
    if (/<style\b|\{\{\s*(?:setvar|getvar|addvar)/i.test(clean) && stripped.length < 40) return '样式/变量脚本';
    const hits = (clean.match(GAME_STAT_NOISE_RE) || []).length;
    if (hits >= 2 || (hits >= 1 && clean.length < 160)) return '游戏数值/运营文案';
    return '';
}

function extractWorldbookRawEntries(parsed) {
    const pick = (e) => (Array.isArray(e) ? e : Object.values(e || {}));
    if (parsed?.data?.character_book?.entries) return pick(parsed.data.character_book.entries);
    if (parsed?.character_book?.entries) return pick(parsed.character_book.entries);
    if (parsed?.entries) return pick(parsed.entries);
    if (Array.isArray(parsed)) return parsed;
    return [];
}

function worldbookEntryState(ent) {
    if (ent.disable === true || ent.disabled === true || ent.enabled === false) return 'disabled';
    if (ent.constant === true || ent.extensions?.constant === true) return 'constant';
    return 'keyword';
}

/**
 * 列出世界书 / V2 角色卡里的全部条目及状态，供导入前勾选。
 * state: constant（常驻/绿灯）| keyword（关键词触发/蓝灯）| disabled（未启用）。
 * noise 非空表示疑似脚本或数值文案，默认不勾选。
 */
export function listWorldbookEntriesInBrowser(rawJson) {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    if (parsed && parsed.indexData && parsed.textsData) return [];
    const out = [];
    extractWorldbookRawEntries(parsed).forEach((ent, idx) => {
        if (!ent || typeof ent !== 'object') return;
        const content = String(ent.content || ent.text || '').trim();
        if (!content) return;
        const keys = [
            ...(Array.isArray(ent.key) ? ent.key : []),
            ...(Array.isArray(ent.keys) ? ent.keys : []),
            ...(Array.isArray(ent.keysecondary) ? ent.keysecondary : []),
        ]
            .map((k) => String(k || '').trim())
            .filter(Boolean);
        out.push({
            uid: String(ent.uid ?? ent.id ?? idx),
            title: String(ent.comment || ent.title || ent.name || keys[0] || `条目 ${idx + 1}`).trim(),
            state: worldbookEntryState(ent),
            chars: content.length,
            keys: keys.slice(0, 6),
            noise: loreNoiseReason(content),
        });
    });
    return out;
}

// Pure-JS Worldbook / Character Card V2 Builder (.json) for In-Browser Mode
// selectedUids：只导入这些条目（来自 listWorldbookEntriesInBrowser）；省略时沿用旧行为——导入已启用条目。
export function buildLoreCorpusInBrowser({ rawJson, corpusId, name, category = '档案设定', existingPack = null, selectedUids = null, filterGameStats = false }) {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;

    // Also support full .lorepack.json export bundle
    if (parsed && parsed.indexData && parsed.textsData) {
        if (existingPack) {
            throw new Error('不能将完整 .lorepack.json 书库包直接追加到现有书库，请作为新书库导入');
        }
        const packId = String(corpusId || parsed.id || parsed.indexData.corpus_id || 'imported-pack').trim();
        // Validate order fields on imported lorepacks so malformed non-numeric values cannot bypass spoiler gating.
        for (const a of parsed.indexData.arcs || []) {
            if (a && a.order !== null && a.order !== undefined) {
                const n = Number(a.order);
                if (a.order === '' || !Number.isFinite(n) || n <= 0) {
                    throw new Error(`导入失败：篇章「${a.title || a.arc_id || '?'}」包含非法章节序 order=${JSON.stringify(a.order)}`);
                }
            }
            for (const s of a?.scenes || []) {
                if (s && s.order !== null && s.order !== undefined) {
                    const n = Number(s.order);
                    if (s.order === '' || !Number.isFinite(n) || n <= 0) {
                        throw new Error(`导入失败：场景「${s.title || s.node_id || '?'}」包含非法章节序 order=${JSON.stringify(s.order)}`);
                    }
                }
            }
        }
        return {
            id: packId,
            config: normalizeCorpusConfig(parsed.config || { id: packId, name: name || parsed.indexData.corpus_name || packId }, packId),
            indexData: { ...parsed.indexData, corpus_id: packId },
            textsData: parsed.textsData,
            graphData: Array.isArray(parsed.graphData) ? parsed.graphData : [],
        };
    }

    const entriesRaw = extractWorldbookRawEntries(parsed);
    const selected = Array.isArray(selectedUids) ? new Set(selectedUids.map(String)) : null;

    const targetId = existingPack ? existingPack.id : corpusId;
    const targetName = existingPack ? existingPack.config.name : name || corpusId;

    const baseArcs = existingPack ? preserveExistingArcLlmFlags(existingPack) : [];
    const textsData = existingPack ? { ...(existingPack.textsData || {}) } : {};

    const existingArcIds = new Set();
    let maxLoreArcNum = 0;
    for (const a of baseArcs) {
        const aid = String(a?.arc_id || '');
        if (aid) existingArcIds.add(aid);
        const m = /^L(\d+)$/.exec(aid);
        if (m) maxLoreArcNum = Math.max(maxLoreArcNum, parseInt(m[1], 10));
    }

    const existingNodeIds = new Set(Object.keys(textsData));
    let maxLoreNodeNum = 0;
    for (const k of existingNodeIds) {
        const m = /^L(\d+)$/.exec(k);
        if (m) maxLoreNodeNum = Math.max(maxLoreNodeNum, parseInt(m[1], 10));
    }
    for (const a of baseArcs) {
        for (const s of a?.scenes || []) {
            const nid = String(s?.node_id || '');
            if (nid) {
                existingNodeIds.add(nid);
                const m = /^L(\d+)$/.exec(nid);
                if (m) maxLoreNodeNum = Math.max(maxLoreNodeNum, parseInt(m[1], 10));
            }
        }
    }

    let arcSeq = maxLoreArcNum + 1;
    let nodeSeq = maxLoreNodeNum + 1;

    const cleanEntries = [];
    entriesRaw.forEach((ent, idx) => {
        if (!ent || typeof ent !== 'object') return;
        if (selected) {
            if (!selected.has(String(ent.uid ?? ent.id ?? idx))) return;
        } else if (worldbookEntryState(ent) === 'disabled') {
            return;
        }
        const content = String(ent.content || ent.text || '').trim();
        if (!content || content.length < 10) return;
        // 用户逐条勾选时以勾选为准；未传勾选时才按开关过滤疑似脚本/数值条目。
        if (!selected && filterGameStats && loreNoiseReason(content)) return;
        if (/<style[\s>]|{{setvar::|{{getvar::/i.test(content) && content.replace(/<style[\s\S]*?<\/style>/gi, '').trim().length < 20) {
            return;
        }
        const title = String(ent.comment || ent.title || ent.name || (Array.isArray(ent.key) ? ent.key[0] : '') || `设定条目 ${cleanEntries.length + 1}`).trim();
        const keys = [
            ...(Array.isArray(ent.key) ? ent.key : []),
            ...(Array.isArray(ent.keys) ? ent.keys : []),
            ...(Array.isArray(ent.keysecondary) ? ent.keysecondary : []),
        ]
            .map((k) => String(k || '').trim())
            .filter(Boolean);
        cleanEntries.push({ title, content, keys });
    });

    let arcId = 'L' + String(arcSeq).padStart(3, '0');
    while (existingArcIds.has(arcId)) {
        arcSeq += 1;
        arcId = 'L' + String(arcSeq).padStart(3, '0');
    }
    existingArcIds.add(arcId);
    const scenes = [];
    const allKeys = new Set();
    let arcChars = 0;

    for (let i = 0; i < cleanEntries.length; i++) {
        const item = cleanEntries[i];
        let nodeId = 'L' + String(nodeSeq++).padStart(4, '0');
        while (existingNodeIds.has(nodeId)) {
            nodeId = 'L' + String(nodeSeq++).padStart(4, '0');
        }
        existingNodeIds.add(nodeId);
        item.keys.forEach((k) => allKeys.add(k));
        arcChars += item.content.length;
        scenes.push({
            node_id: nodeId,
            group: `${arcId}-${i + 1}`,
            group_title: item.title,
            title: item.title,
            order: null,
            chars: item.content.length,
            tone_tags: ['设定/档案'],
            summary: makeHeuristicSummary(item.content),
            _llm_done: false,
        });
        textsData[nodeId] = {
            arc_id: arcId,
            arc_title: name || '世界书设定集',
            group: `${arcId}-${i + 1}`,
            group_title: item.title,
            text: item.content,
        };
    }

    if (scenes.length) {
        baseArcs.push({
            arc_id: arcId,
            arc_key: `${targetId}-${arcId}`,
            title: name || '世界书设定档案',
            series: category || '档案设定',
            category: category || '档案设定',
            order: null,
            total_chars: arcChars,
            description: `收录 ${scenes.length} 条世界书与角色设定档案`,
            characters: [...allKeys].slice(0, 20),
            key_items: [...allKeys].slice(0, 20),
            tone_tags: ['设定/档案'],
            _llm_done: false,
            scenes,
        });
    }

    const totalScenes = baseArcs.reduce((a, x) => a + (x.scenes || []).length, 0);
    const totalChars = baseArcs.reduce((a, x) => a + (Number(x.total_chars) || 0), 0);
    const maxOrder = baseArcs.reduce((m, x) => (x.order != null && x.order > m ? x.order : m), 0);

    const existingLoreStats = existingPack?.indexData?.stats || {};
    const existingLoreLlmScenes = !existingPack
        ? 0
        : (typeof existingLoreStats.llm_scenes === 'number'
            ? existingLoreStats.llm_scenes
            : baseArcs.reduce((sum, a) => sum + (a.scenes || []).filter((s) => s._llm_done === true).length, 0));
    const existingLoreLlmArcs = !existingPack
        ? 0
        : (typeof existingLoreStats.llm_arcs === 'number'
            ? existingLoreStats.llm_arcs
            : baseArcs.filter((a) => a._llm_done === true).length);

    const indexData = {
        version: 2,
        corpus_id: targetId,
        corpus_name: targetName,
        built_at: new Date().toISOString(),
        stats: {
            arcs: baseArcs.length,
            scenes: totalScenes,
            total_chars: totalChars,
            max_order: maxOrder,
            llm_scenes: existingLoreLlmScenes,
            llm_arcs: existingLoreLlmArcs,
        },
        series_summaries: existingPack?.indexData?.series_summaries || {},
        arcs: baseArcs,
    };
    const config = existingPack ? existingPack.config : normalizeCorpusConfig({ id: targetId, name: targetName }, targetId);
    const graphData = Array.isArray(existingPack?.graphData) ? existingPack.graphData : [];
    return { id: targetId, config, indexData, textsData, graphData };
}

/**
 * Inspect corpus split structure, extract series/chapter samples, and flag anomalies.
 */
/** 把清洗统计整理成预检用的条目列表（只列非零项）与抽样。 */
export function summarizeCleanStats(stats) {
    if (!stats) return null;
    const items = [];
    if (stats.web_lines) items.push({ label: '网页代码', count: stats.web_lines, unit: '行' });
    if (stats.custom_lines) items.push({ label: '自定义规则', count: stats.custom_lines, unit: '行' });
    if (stats.ad_lines) items.push({ label: '广告/网址', count: stats.ad_lines, unit: '行' });
    if (stats.banner_lines) items.push({ label: '文件头', count: stats.banner_lines, unit: '行' });
    if (stats.front_matter_lines) items.push({ label: '书前信息', count: stats.front_matter_lines, unit: '行' });
    if (stats.book_name_lines) items.push({ label: '书名行', count: stats.book_name_lines, unit: '行' });
    if (stats.inline_fixes) items.push({ label: '水印乱码', count: stats.inline_fixes, unit: '处' });
    if (stats.glued_prefixes) items.push({ label: '粘连标题', count: stats.glued_prefixes, unit: '处' });
    const totalLines = (stats.web_lines || 0) + (stats.custom_lines || 0) + (stats.ad_lines || 0) + (stats.banner_lines || 0) + (stats.front_matter_lines || 0) + (stats.book_name_lines || 0);
    return { items, totalLines, samples: Array.isArray(stats.samples) ? stats.samples.slice(0, 12) : [] };
}

export function inspectCorpusStructure(pack) {
    const arcs = Array.isArray(pack?.indexData?.arcs) ? pack.indexData.arcs : [];
    const textsData = pack?.textsData || {};
    const arcCount = arcs.length;
    const isLorePack = arcCount > 0 && arcs.every((a) => a?.order === null || a?.order === undefined);

    let sceneCount = 0;
    let totalChars = 0;
    let minArcChars = arcCount > 0 ? Infinity : 0;
    let maxArcChars = 0;
    let maxArcTitle = '';
    let maxScenesInArc = 0;
    let maxScenesArcTitle = '';
    let over25SceneArcs = 0;
    let tinyArcCount = 0;
    let replacementCharCount = 0;
    // 残留噪声：中文语料里中文占比 <20% 的幕、纯 ASCII 行占比（与 build_novel.py 预检一致）。
    let corpusNonWs = 0;
    let corpusCjk = 0;
    let asciiLines = 0;
    let totalLines = 0;
    const sceneCjkRatios = [];
    let hasNamedSeries = false;

    const seriesMap = new Map();

    const getArcTextSample = (arc) => {
        const firstSc = (arc?.scenes || [])[0];
        if (!firstSc) return '';
        const raw = String(textsData[firstSc.node_id]?.text || '');
        return raw.replace(/\s+/g, ' ').trim().slice(0, 60);
    };

    for (const a of arcs) {
        const scList = Array.isArray(a.scenes) ? a.scenes : [];
        const scLen = scList.length;
        sceneCount += scLen;
        let chChars = Number(a.total_chars);
        if (!Number.isFinite(chChars) || chChars <= 0) {
            chChars = scList.reduce((acc, s) => acc + (Number(s.chars) || String(textsData[s.node_id]?.text || '').length), 0);
        }
        totalChars += chChars;
        if (chChars < minArcChars) minArcChars = chChars;
        if (chChars >= maxArcChars) {
            maxArcChars = chChars;
            maxArcTitle = String(a.title || a.arc_id || '');
        }
        if (scLen > maxScenesInArc) {
            maxScenesInArc = scLen;
            maxScenesArcTitle = String(a.title || a.arc_id || '');
        }
        if (scLen > 25) over25SceneArcs += 1;
        if (chChars < 150) tinyArcCount += 1;

        for (const sc of scList) {
            const rawTxt = String(textsData[sc.node_id]?.text || '');
            for (let i = 0; i < rawTxt.length; i++) {
                if (rawTxt.charCodeAt(i) === 0xfffd) replacementCharCount += 1;
            }
            if (!isLorePack) {
                const nonWs = rawTxt.replace(/\s+/g, '').length;
                const cjk = countCjk(rawTxt);
                corpusNonWs += nonWs;
                corpusCjk += cjk;
                if (nonWs > 0) sceneCjkRatios.push(cjk / nonWs);
                for (const ln of rawTxt.split('\n')) {
                    const t = ln.trim();
                    if (!t) continue;
                    totalLines += 1;
                    if (/^[\x00-\x7f]+$/.test(t)) asciiLines += 1;
                }
            }
        }

        const rawSeries = String(a.series || '').trim();
        if (rawSeries) hasNamedSeries = true;
        const serKey = rawSeries || (isLorePack ? String(a.category || '设定档案').trim() : '未分卷正文');
        if (!seriesMap.has(serKey)) {
            seriesMap.set(serKey, { name: serKey, arcs: 0, scenes: 0, chars: 0 });
        }
        const sr = seriesMap.get(serKey);
        sr.arcs += 1;
        sr.scenes += scLen;
        sr.chars += chChars;
    }

    if (arcCount === 0) minArcChars = 0;
    const avgArcChars = arcCount > 0 ? Math.round(totalChars / arcCount) : 0;
    const seriesBreakdown = [...seriesMap.values()];
    const seriesCount = seriesBreakdown.length;

    const toSample = (a) => {
        const scList = Array.isArray(a.scenes) ? a.scenes : [];
        let chChars = Number(a.total_chars);
        if (!Number.isFinite(chChars) || chChars <= 0) {
            chChars = scList.reduce((acc, s) => acc + (Number(s.chars) || 0), 0);
        }
        return {
            separator: false,
            arc_id: a.arc_id || '',
            order: a.order ?? null,
            series: String(a.series || '').trim(),
            title: String(a.title || a.arc_id || ''),
            sceneCount: scList.length,
            chars: chChars,
            snippet: getArcTextSample(a),
        };
    };

    const sampleArcs = [];
    if (arcCount <= 7) {
        for (const a of arcs) sampleArcs.push(toSample(a));
    } else {
        for (let i = 0; i < 5; i++) sampleArcs.push(toSample(arcs[i]));
        sampleArcs.push({ separator: true, omittedCount: arcCount - 7 });
        sampleArcs.push(toSample(arcs[arcCount - 2]));
        sampleArcs.push(toSample(arcs[arcCount - 1]));
    }

    const warnings = [];
    if (isLorePack) {
        if (arcCount === 0 || sceneCount === 0) {
            warnings.push({
                level: 'error',
                code: 'empty_text',
                message: '未提取到有效的设定条目（0 章 / 0 幕），请检查文件格式或启用状态。',
            });
        }
    } else {
        if (arcCount === 0 || sceneCount === 0 || totalChars === 0) {
            warnings.push({
                level: 'error',
                code: 'empty_text',
                message: '未提取到任何正文内容（0 章 / 0 幕），请检查文件编码、文件格式或 EPUB 目录结构。',
            });
        } else {
            if (arcCount <= 2 && totalChars >= 30000) {
                warnings.push({
                    level: 'error',
                    code: 'collapsed_chapters',
                    message: `全文共 ${formatCharCount(totalChars)} 却只切出 ${arcCount} 章（疑似未识别“第X章 / Chapter X”章节标题导致整书塌缩，单章 ${sceneCount} 幕），建议先整理章标题再跑 LLM 构建。`,
                });
            }
            if (replacementCharCount >= 15) {
                warnings.push({
                    level: 'error',
                    code: 'garbled_encoding',
                    message: `检测到 ${replacementCharCount} 个乱码替换符（\uFFFD），疑似文件编码识别异常，请先转存为 UTF-8 后再构建。`,
                });
            }
            if (arcCount >= 20 && tinyArcCount / arcCount >= 0.4) {
                warnings.push({
                    level: 'error',
                    code: 'severe_fragmentation',
                    message: `共 ${arcCount} 章中有 ${tinyArcCount} 章不足 150 字（占比 ${Math.round((tinyArcCount / arcCount) * 100)}%），疑似误把目录页或正文片段当成章节标题切碎。`,
                });
            }
            if (over25SceneArcs > 0) {
                warnings.push({
                    level: 'warn',
                    code: 'oversized_arc_scenes',
                    message: `有 ${over25SceneArcs} 章超过 25 幕（最多「${maxScenesArcTitle}」含 ${maxScenesInArc} 幕），单章体积较大，建议确认是否存在未识别的章节分隔。`,
                });
            }
            if (!hasNamedSeries && arcCount >= 150) {
                warnings.push({
                    level: 'warn',
                    code: 'missing_volumes',
                    message: `共 ${arcCount} 章未识别到“第X卷/部/篇”分卷结构，所有章节均归入同一卷，大规模检索时命中粒度会偏粗。`,
                });
            }
            if (arcCount >= 6 && tinyArcCount >= 3 && !(arcCount >= 20 && tinyArcCount / arcCount >= 0.4)) {
                warnings.push({
                    level: 'warn',
                    code: 'some_tiny_arcs',
                    message: `存在 ${tinyArcCount} 个不足 150 字的极短章节，建议抽查是否为误切的目录页或过短过渡段。`,
                });
            }
            if (arcCount > 2 && maxArcChars >= 45000) {
                warnings.push({
                    level: 'warn',
                    code: 'single_huge_arc',
                    message: `单章「${maxArcTitle}」多达 ${formatCharCount(maxArcChars)}，疑似其中包含未识别的章节分隔。`,
                });
            }
        }
    }

    const isCjkCorpus = !isLorePack && ((corpusNonWs ? corpusCjk / corpusNonWs : 0) >= 0.3 || sceneCjkRatios.some((r) => r >= 0.3));
    const lowCjkScenes = isCjkCorpus ? sceneCjkRatios.filter((r) => r < 0.2).length : 0;
    const asciiLinePct = totalLines ? Math.round((asciiLines * 1000) / totalLines) / 10 : 0;
    if (isCjkCorpus && (lowCjkScenes > 0 || asciiLinePct >= 15)) {
        warnings.push({
            level: lowCjkScenes > 0 || asciiLinePct >= 20 ? 'error' : 'warn',
            code: 'residual_noise',
            message: `清洗后仍疑似残留网页代码或非正文内容（${lowCjkScenes} 幕中文占比低于 20%，纯英文/符号行占 ${asciiLinePct}%），建议在「自定义剥离规则」里补充起止正则后重新预检。`,
        });
    }
    const cleanStats = pack?.cleanStats || null;
    const cleanedSummary = cleanStats ? summarizeCleanStats(cleanStats) : null;

    const hasError = warnings.some((w) => w.level === 'error');
    const hasWarn = warnings.some((w) => w.level === 'warn');
    const severity = hasError ? 'error' : hasWarn ? 'warn' : 'ok';

    return {
        isLorePack,
        seriesCount,
        hasNamedSeries,
        arcCount,
        sceneCount,
        totalChars,
        avgArcChars,
        minArcChars,
        maxArcChars,
        maxArcTitle,
        maxScenesInArc,
        maxScenesArcTitle,
        over25SceneArcs,
        tinyArcCount,
        replacementCharCount,
        lowCjkScenes,
        asciiLinePct,
        cleanedSummary,
        seriesBreakdown,
        sampleArcs,
        warnings,
        severity,
        shouldBlockAutoLlm: severity === 'error',
    };
}

// In-Browser Tree Agent & Grep Runtime
/** 本局记忆召回：数据库插件附在用户消息里的「编号(摘要)」条目，由扩展端提取后传入。 */
export function normalizeSessionRecall(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const out = [];
    let total = 0;
    for (const item of list) {
        const line = String(item || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        if (!line) continue;
        if (total + line.length > 1200 || out.length >= 30) break;
        out.push(line);
        total += line.length;
    }
    return out;
}

function cleanRecentMessageText(raw) {
    let s = String(raw || '');
    const taggedUser = s.match(/<本轮用户输入\b[^>]*>([\s\S]*?)<\/本轮用户输入>/i);
    if (taggedUser) s = taggedUser[1];
    return s
        .replace(/<(thinking|think|thought|inner_thought|inner_voice|心里话|内心独白|内心|details|recall|supplement|bbi_image|tableEdit)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<([a-z0-9_]+_source_reference)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/```html[\s\S]*?```/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function createBrowserTreeAgent(pack) {
    const corpusId = pack.id;
    const corpusConfig = normalizeCorpusConfig(pack.config, corpusId);
    const indexData = pack.indexData || { arcs: [] };
    const textsData = pack.textsData || {};
    const seriesSummaries = indexData.series_summaries || {};
    let librarianNotes = normalizeLibrarianMemoryInBrowser(pack.librarianMemory || []);

    const arcMap = new Map();
    const sceneMetaMap = new Map();
    const arcBaseHayMap = new Map();
    const arcFullHayMap = new Map();
    const sceneSearchHayMap = new Map();
    const searchableScenes = [];
    const categorySet = new Set();
    const toneCounts = new Map();
    const bumpTone = (t) => {
        if (!t) return;
        toneCounts.set(t, (toneCounts.get(t) || 0) + 1);
    };
    const seriesStatsMap = new Map();
    let maxOrderAvailable = 0;

    const aliasMap = new Map();
    for (const grp of corpusConfig.aliases || []) {
        if (!Array.isArray(grp)) continue;
        const clean = grp.map((x) => String(x || '').trim()).filter(Boolean);
        for (const item of clean) {
            const low = item.toLowerCase();
            aliasMap.set(low, [...new Set([...(aliasMap.get(low) || []), ...clean])]);
        }
    }
    const expandAliases = (term) => {
        const t = String(term || '').trim();
        if (!t) return [];
        return aliasMap.get(t.toLowerCase()) || [t];
    };

    const effectiveSceneOrder = (sc, arc) => {
        if (sc && sc.order !== undefined && sc.order !== null && sc.order !== '') return Number(sc.order);
        if (arc && arc.order !== undefined && arc.order !== null && arc.order !== '') return Number(arc.order);
        return null;
    };

    let summarizedScenes = 0;
    let summarizedArcs = 0;

    for (const arc of indexData.arcs || []) {
        arcMap.set(arc.arc_id, arc);
        const arcSeries = String(arc.series || '').trim();
        const arcCat = String(arc.category || '').trim();
        if (arcCat) categorySet.add(arcCat);
        const arcTones = Array.isArray(arc.tone_tags) ? arc.tone_tags.map(String).filter(Boolean) : [];
        arcTones.forEach(bumpTone);
        if (arc.order != null && Number.isFinite(Number(arc.order))) {
            maxOrderAvailable = Math.max(maxOrderAvailable, Number(arc.order));
        }

        const serKey = arcSeries || arcCat || '默认分卷';
        if (!seriesStatsMap.has(serKey)) {
            seriesStatsMap.set(serKey, {
                series: serKey,
                arcs: 0,
                scenes: 0,
                total_chars: 0,
                min_order: null,
                max_order: null,
                categories: new Set(),
            });
        }
        const ss = seriesStatsMap.get(serKey);
        ss.arcs += 1;
        ss.scenes += (arc.scenes || []).length;
        ss.total_chars += Number(arc.total_chars) || 0;
        if (arcCat) ss.categories.add(arcCat);
        if (arc.order != null && Number.isFinite(Number(arc.order))) {
            const ord = Number(arc.order);
            ss.min_order = ss.min_order === null ? ord : Math.min(ss.min_order, ord);
            ss.max_order = ss.max_order === null ? ord : Math.max(ss.max_order, ord);
        }

        const arcMetaHay = [arc.title, arc.description, arcSeries, ...(arc.characters || []), ...(arc.key_items || [])]
            .join(' ')
            .toLowerCase();
        const arcBaseHay = [arc.title, arc.description, ...(arc.characters || [])].join(' ').toLowerCase();
        arcBaseHayMap.set(arc.arc_id, arcBaseHay);
        const arcSceneHays = [];

        const arcScenes = arc.scenes || [];
        let arcAllScenesDone = arcScenes.length > 0;
        for (const sc of arcScenes) {
            const scDone = sc._llm_done === true || (sc._llm_done !== false && Boolean(String(sc.summary || '').trim()));
            if (scDone) summarizedScenes += 1;
            else arcAllScenesDone = false;
            const scOrder = effectiveSceneOrder(sc, arc);
            if (scOrder !== null && Number.isFinite(scOrder)) {
                maxOrderAvailable = Math.max(maxOrderAvailable, scOrder);
            }
            const scTones = Array.isArray(sc.tone_tags) && sc.tone_tags.length ? sc.tone_tags : arcTones;
            scTones.forEach(bumpTone);
            const scHay = `${sc.title || ''} ${sc.summary || ''}`.toLowerCase();
            sceneSearchHayMap.set(sc.node_id, scHay);
            arcSceneHays.push(scHay);
            sceneMetaMap.set(sc.node_id, {
                ...sc,
                arc_id: arc.arc_id,
                arc_title: arc.title,
                arc_series: arcSeries,
                arc_category: arcCat,
                arc_characters: arc.characters || [],
                effective_order: scOrder,
                effective_tones: scTones,
            });
            const rawItem = textsData[sc.node_id];
            if (rawItem && rawItem.text) {
                const cleanText = stripMarkup(rawItem.text);
                const lines = cleanText
                    .split(/\n+/)
                    .map((l) => l.trim())
                    .filter(Boolean);
                searchableScenes.push({
                    node_id: sc.node_id,
                    arc_id: arc.arc_id,
                    arc_title: arc.title,
                    series: arcSeries,
                    category: arcCat,
                    title: sc.title || sc.group_title || '',
                    order: scOrder,
                    tone_tags: scTones,
                    chars: sc.chars || cleanText.length,
                    metaHay: `${arcMetaHay} ${sc.title || ''} ${sc.summary || ''}`.toLowerCase(),
                    lowerTitle: `${arc.title || ''} ${sc.title || ''}`.toLowerCase(),
                    cleanText,
                    lowerText: cleanText.toLowerCase(),
                    lines,
                });
            }
        }
        if (arc._llm_done === true || (arc._llm_done !== false && arcAllScenesDone && arcScenes.length > 0)) {
            summarizedArcs += 1;
        }
        arcFullHayMap.set(arc.arc_id, `${arcBaseHay} ${arcSceneHays.join(' ')}`);
    }

    const explicitLlmScenes = typeof indexData.stats?.llm_scenes === 'number' ? indexData.stats.llm_scenes : null;
    const explicitLlmArcs = typeof indexData.stats?.llm_arcs === 'number' ? indexData.stats.llm_arcs : null;
    const resolvedLlmScenes = explicitLlmScenes !== null
        ? explicitLlmScenes
        : (explicitLlmArcs === 0 ? 0 : summarizedScenes);
    const resolvedLlmArcs = explicitLlmArcs !== null
        ? explicitLlmArcs
        : (explicitLlmScenes === 0 ? 0 : summarizedArcs);

    const stats = {
        arcs: indexData.stats?.arcs || (indexData.arcs || []).length,
        scenes: indexData.stats?.scenes || sceneMetaMap.size,
        total_chars: indexData.stats?.total_chars || searchableScenes.reduce((a, s) => a + s.chars, 0),
        max_order: maxOrderAvailable,
        llm_scenes: resolvedLlmScenes,
        llm_arcs: resolvedLlmArcs,
    };
    const categories = [...categorySet];
    const seriesList = [...seriesStatsMap.values()].map((s) => ({
        ...s,
        categories: [...s.categories],
        summary: String(seriesSummaries[s.series] || '').trim(),
    }));
    // Cap to top 12 by frequency so legacy corpora with unconstrained tags do not bloat agent prompts.
    const toneTags = [...toneCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([t]) => t);

    let cachedBm25fIndex = null;
    function getBm25fIndex() {
        if (!cachedBm25fIndex) {
            cachedBm25fIndex = createBm25fIndex(indexData.arcs || [], corpusConfig);
        }
        return cachedBm25fIndex;
    }

    function resolveMaxOrder(rawMaxOrder) {
        if (rawMaxOrder === undefined || rawMaxOrder === null || rawMaxOrder === '') {
            return corpusConfig.spoiler_gate?.enabled
                ? normalizeOrder(corpusConfig.spoiler_gate.default_max_order)
                : null;
        }
        return normalizeOrder(rawMaxOrder);
    }

    function seriesHasHiddenArcs(serKey, maxOrder) {
        if (maxOrder === null || maxOrder === undefined) return false;
        for (const arc of indexData.arcs || []) {
            const k = String(arc.series || arc.category || '默认分卷').trim();
            if (k !== serKey) continue;
            if (!isOrderAllowed(arc.order, maxOrder)) return true;
            if ((arc.scenes || []).some((s) => !isOrderAllowed(effectiveSceneOrder(s, arc), maxOrder))) return true;
        }
        return false;
    }

    function buildSeriesListFromVisible(visibleEntries, maxOrder) {
        if (maxOrder === null || maxOrder === undefined) return seriesList;
        const map = new Map();
        for (const entry of visibleEntries) {
            const arc = entry.arc || entry;
            const scenes = entry.scenes || [];
            const serKey = String(arc.series || arc.category || '默认分卷').trim();
            if (!map.has(serKey)) {
                map.set(serKey, {
                    series: serKey,
                    arcs: 0,
                    scenes: 0,
                    total_chars: 0,
                    min_order: null,
                    max_order: null,
                    categories: new Set(),
                });
            }
            const ss = map.get(serKey);
            ss.arcs += 1;
            ss.scenes += scenes.length;
            ss.total_chars += scenes.reduce((acc, s) => acc + (Number(s.chars) || 0), 0) || Number(arc.total_chars) || 0;
            if (arc.category) ss.categories.add(arc.category);
            if (arc.order != null && Number.isFinite(Number(arc.order))) {
                const ord = Number(arc.order);
                ss.min_order = ss.min_order === null ? ord : Math.min(ss.min_order, ord);
                ss.max_order = ss.max_order === null ? ord : Math.max(ss.max_order, ord);
            }
        }
        return [...map.values()].map((s) => ({
            ...s,
            categories: [...s.categories],
            summary: seriesHasHiddenArcs(s.series, maxOrder) ? '' : String(seriesSummaries[s.series] || '').trim(),
        }));
    }

    function getTreeIndex({ maxOrder: rawMaxOrder } = {}) {
        const maxOrder = resolveMaxOrder(rawMaxOrder);
        const visible = [];
        for (const arc of indexData.arcs || []) {
            if (!isOrderAllowed(arc.order, maxOrder)) continue;
            const rawScenes = arc.scenes || [];
            const visScenes = rawScenes.filter((s) => isOrderAllowed(effectiveSceneOrder(s, arc), maxOrder));
            if (rawScenes.length > 0 && visScenes.length === 0) continue;
            visible.push({ ...arc, scenes: visScenes });
        }
        const visScenesCount = visible.reduce((acc, a) => acc + (a.scenes || []).length, 0);
        const visChars = visible.reduce(
            (acc, a) => acc + (a.scenes || []).reduce((sAcc, s) => sAcc + (Number(s.chars) || 0), 0),
            0
        );
        const visSeries = buildSeriesListFromVisible(visible, maxOrder);
        const visSeriesSummaries =
            maxOrder !== null
                ? Object.fromEntries(visSeries.filter((s) => s.summary).map((s) => [s.series, s.summary]))
                : seriesSummaries;
        return {
            corpus_id: corpusId,
            corpus_name: corpusConfig.name,
            version: indexData.version || 2,
            source: indexData.source || '',
            built_at: indexData.built_at || '',
            max_order: maxOrder,
            stats:
                maxOrder !== null
                    ? {
                          arcs: visible.length,
                          scenes: visScenesCount,
                          total_chars: visChars,
                          max_order: stats.max_order,
                          llm_scenes: stats.llm_scenes,
                          llm_arcs: stats.llm_arcs,
                      }
                    : stats,
            categories,
            series: visSeries,
            series_summaries: visSeriesSummaries,
            tone_tags: toneTags,
            arcs: visible,
            aliases: corpusConfig.aliases || [],
            corpus: {
                id: corpusId,
                name: corpusConfig.name,
                description: corpusConfig.description,
                spoiler_gate: corpusConfig.spoiler_gate,
                ui: corpusConfig.ui,
            },
        };
    }

    function getSceneText(nodeId, { maxOrder: rawMaxOrder } = {}) {
        const id = String(nodeId || '').trim();
        const item = textsData[id];
        if (!item) return null;
        const hasMeta = sceneMetaMap.has(id);
        const sm = hasMeta ? sceneMetaMap.get(id) : {};
        const arc = arcMap.get(item.arc_id) || {};
        const scOrder = sm.effective_order ?? null;
        const maxOrder = resolveMaxOrder(rawMaxOrder);
        if ((maxOrder !== null && !hasMeta) || !isOrderAllowed(scOrder, maxOrder)) {
            return { blocked: true, order: scOrder, max_order: maxOrder };
        }
        const clean = stripMarkup(item.text);
        return {
            node_id: id,
            arc_id: item.arc_id,
            arc_title: item.arc_title || arc.title || '',
            series: sm.arc_series || arc.series || '',
            category: sm.arc_category || arc.category || '',
            group: item.group,
            group_title: item.group_title || sm.group_title || '',
            title: sm.title || item.group_title || '',
            order: scOrder,
            tone_tags: sm.effective_tones || [],
            summary: sm.summary || '',
            chars: clean.length,
            characters: sm.arc_characters || arc.characters || [],
            text: clean,
        };
    }

    function grepScenes(rawQuery, opts = {}) {
        const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 60);
        const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
        const rawSortBy = String(opts.sort_by || opts.sortBy || 'relevance').trim().toLowerCase();
        const sortBy = rawSortBy === 'diversity' || rawSortBy === 'rarity' ? rawSortBy : 'relevance';
        const maxOrder = opts.maxOrder ?? null;
        const catFilter = String(opts.category || '').trim();
        const toneFilter = String(opts.tone || '').trim().toLowerCase();
        const t0 = performance.now();
        const q = String(rawQuery || '').trim();
        if (!q) {
            return { took_ms: 0, total: 0, cameo_count: 0, all_matched: false, sort_by: sortBy, offset, has_more: false, next_offset: null, buckets: [], hits: [] };
        }

        const tokens = q.split(/[\s,，、]+/).map((x) => x.trim()).filter(Boolean);
        const groups = tokens.map((tk) => expandAliases(tk).map((a) => a.toLowerCase()));
        const flatAliases = [...new Set(groups.flat())];

        const eligible = searchableScenes.filter((sc) => {
            if (!isOrderAllowed(sc.order, maxOrder)) return false;
            if (catFilter && sc.category !== catFilter) return false;
            if (toneFilter && !(sc.tone_tags || []).some((t) => String(t).toLowerCase().includes(toneFilter))) return false;
            return true;
        });

        const collect = (requireAll) => {
            const matched = [];
            for (const sc of eligible) {
                let groupsHit = 0;
                let totalOccurrences = 0;
                for (const grp of groups) {
                    let grpCount = 0;
                    for (const term of grp) {
                        let idx = sc.lowerText.indexOf(term);
                        if (idx >= 0) {
                            while (idx >= 0) {
                                grpCount += 1;
                                idx = sc.lowerText.indexOf(term, idx + term.length);
                            }
                        } else if (sc.lowerTitle.includes(term)) {
                            grpCount += 1;
                        }
                    }
                    if (grpCount > 0) {
                        groupsHit += 1;
                        totalOccurrences += grpCount;
                    }
                }
                if (requireAll ? groupsHit < groups.length : groupsHit === 0) continue;
                const cameo = !flatAliases.some((a) => sc.metaHay.includes(a));
                const snippets = [];
                for (let i = 0; i < sc.lines.length; i++) {
                    const low = sc.lines[i].toLowerCase();
                    if (flatAliases.some((a) => low.includes(a))) {
                        const win = sc.lines.slice(Math.max(0, i - 1), Math.min(sc.lines.length, i + 2));
                        snippets.push(win.join(' / '));
                        if (snippets.length >= 2) break;
                    }
                }
                matched.push({
                    node_id: sc.node_id,
                    arc_id: sc.arc_id,
                    arc_title: sc.arc_title,
                    series: sc.series,
                    category: sc.category,
                    title: sc.title,
                    order: sc.order,
                    tone_tags: sc.tone_tags,
                    chars: sc.chars,
                    groups_hit: groupsHit,
                    match_count: totalOccurrences,
                    cameo,
                    snippet: snippets.join(' … ').slice(0, 260),
                });
            }
            return matched;
        };

        let allMatched = true;
        let pool = collect(true);
        if (!pool.length && groups.length > 1) {
            allMatched = false;
            pool = collect(false);
        }
        pool.sort((a, b) => Number(b.cameo) - Number(a.cameo) || b.groups_hit - a.groups_hit || b.match_count - a.match_count);
        const numeric = pool.filter((h) => h.order !== null && h.order !== undefined && Number.isFinite(Number(h.order)));
        const nonNumeric = pool.filter((h) => !(h.order !== null && h.order !== undefined && Number.isFinite(Number(h.order))));
        const rawBuckets = [];
        if (numeric.length) {
            let minOrd = Infinity;
            let maxOrd = -Infinity;
            for (const h of numeric) {
                const o = Number(h.order);
                if (o < minOrd) minOrd = o;
                if (o > maxOrd) maxOrd = o;
            }
            const bucketCount = maxOrd > minOrd && numeric.length >= 5 ? Math.min(8, Math.max(5, Math.ceil(numeric.length / 4))) : 1;
            const span = Math.max(1, maxOrd - minOrd + 1);
            for (let idx = 0; idx < bucketCount; idx++) {
                const bMin = minOrd + Math.floor((idx * span) / bucketCount);
                const bMax = idx === bucketCount - 1 ? maxOrd : Math.max(bMin, minOrd + Math.floor(((idx + 1) * span) / bucketCount) - 1);
                rawBuckets.push({ min_order: bMin, max_order: bMax, items: [] });
            }
            for (const h of numeric) {
                const o = Number(h.order);
                const idx = bucketCount === 1 ? 0 : Math.min(bucketCount - 1, Math.floor(((o - minOrd) * bucketCount) / span));
                rawBuckets[idx].items.push(h);
            }
        }
        let ordered = pool;
        if (sortBy === 'diversity' && rawBuckets.length > 1) {
            ordered = [];
            const cursors = rawBuckets.map(() => 0);
            let added = true;
            while (added) {
                added = false;
                for (let i = 0; i < rawBuckets.length; i++) {
                    if (cursors[i] < rawBuckets[i].items.length) {
                        ordered.push(rawBuckets[i].items[cursors[i]++]);
                        added = true;
                    }
                }
            }
            ordered.push(...nonNumeric);
        } else if (sortBy === 'rarity') {
            const arcFreq = new Map();
            for (const h of pool) arcFreq.set(h.arc_id, (arcFreq.get(h.arc_id) || 0) + 1);
            ordered = [...pool].sort((a, b) => (arcFreq.get(a.arc_id) || 0) - (arcFreq.get(b.arc_id) || 0) || a.match_count - b.match_count || b.groups_hit - a.groups_hit);
        }
        const hits = ordered.slice(offset, offset + limit);
        const hasMore = offset + hits.length < ordered.length;
        const nextOffset = hasMore ? offset + hits.length : null;
        const buckets = rawBuckets.filter((b) => b.items.length > 0).map((b) => ({ min_order: b.min_order, max_order: b.max_order, count: b.items.length }));
        const cameos = pool.filter((x) => x.cameo);
        return {
            took_ms: Number((performance.now() - t0).toFixed(2)),
            total: pool.length,
            cameo_count: cameos.length,
            all_matched: allMatched,
            sort_by: sortBy,
            offset,
            has_more: hasMore,
            next_offset: nextOffset,
            buckets,
            hits,
        };
    }

    async function callChat({ base, key, model, messages, tools, maxTokens, temperature, reasoningEffort, stream = true, onDelta = null, signal = null }) {
        const cleanBase = String(base || '')
            .trim()
            .replace(/\/+$/, '')
            .replace(/\/(?:chat\/completions|models)$/i, '')
            .replace(/\/+$/, '');
        const body = { model, messages };
        if (temperature !== undefined && temperature !== null && temperature !== '' && Number.isFinite(Number(temperature))) {
            body.temperature = Number(temperature);
        }
        const re = String(reasoningEffort || '').trim().toLowerCase();
        if (re) body.reasoning_effort = re;
        const mt = Number(maxTokens);
        if (Number.isFinite(mt) && mt > 0) body.max_tokens = Math.floor(mt);
        if (tools && tools.length) {
            body.tools = tools;
            body.tool_choice = 'auto';
        }
        // stream=true: SSE assembled back into one message, idle timeout instead of a total timeout.
        const maxAttempts = 2;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (signal?.aborted) throw new Error('检索请求已中止');
            try {
                return await postChatCompletion({ url: `${cleanBase}/chat/completions`, key, body, stream: stream !== false, idleMs: 90000, signal, onDelta });
            } catch (err) {
                if (signal?.aborted) throw err;
                const status = Number(err?.status) || 0;
                const isTransient = [429, 502, 503, 504].includes(status);
                if (isTransient && attempt + 1 < maxAttempts) {
                    const waitMs = err.retryAfterMs ? Math.min(5000, Math.max(500, err.retryAfterMs)) : 1500;
                    await new Promise((resolve, reject) => {
                        if (signal?.aborted) { reject(new Error('检索请求已中止')); return; }
                        const onAbort = () => { clearTimeout(tm); reject(new Error('检索请求已中止')); };
                        const tm = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, waitMs);
                        signal?.addEventListener?.('abort', onAbort, { once: true });
                    });
                    continue;
                }
                throw err && err.status ? new Error(`LLM ${err.message.slice(0, 170)}`) : err;
            }
        }
    }

    async function searchLowCost(payload, apiCfg, { onProgress = null, signal = null, t0, maxOrder, maxScenes, pov, visibleArcs }) {
        const query = String(payload.query || '').trim();
        const recentChat = Array.isArray(payload.recentChat) ? payload.recentChat : [];
        const sessionRecall = Array.isArray(payload.sessionRecall) ? payload.sessionRecall : [];
        const onDemand = String(payload.onDemand || '').trim();
        const trace = [];
        const steps = [];

        // Build visible obi pool (strictly filtered by maxOrder spoiler gate) + neighbor map for ±1 continuity
        const obiPool = [];
        const obiById = new Map();
        const visibleArcScenes = new Map();
        for (const { arc, scenes } of visibleArcs) {
            const arcIds = [];
            for (const sc of scenes) {
                const nid = String(sc.node_id || '').trim();
                if (!nid) continue;
                const scOrder = effectiveSceneOrder(sc, arc);
                const obi = buildSceneObiText(arc, sc);
                const rec = {
                    node_id: nid,
                    arc_id: arc.arc_id,
                    arc_title: arc.title || '',
                    series: arc.series || arc.category || '',
                    title: sc.title || sc.group_title || '',
                    summary: sc.summary || '',
                    characters: Array.isArray(sc.characters) && sc.characters.length ? sc.characters : (arc.characters || []),
                    order: scOrder,
                    text: obi,
                    idxInArc: arcIds.length,
                };
                arcIds.push(nid);
                obiPool.push(rec);
                obiById.set(nid, rec);
            }
            if (arcIds.length) visibleArcScenes.set(arc.arc_id, arcIds);
        }

        // Load librarian memory & match hints (update outer closure variable, never shadow)
        try {
            librarianNotes = await idbGetLibrarianMemory(corpusId);
            pack.librarianMemory = librarianNotes;
        } catch (_) {
            librarianNotes = Array.isArray(pack.librarianMemory) ? pack.librarianMemory : librarianNotes;
        }
        const primaryQuery = onDemand || query;
        const recentSnippet = recentChat
            .slice(-3)
            .map((m) => cleanRecentMessageText(m?.text || m?.mes || m?.content || ''))
            .filter(Boolean)
            .join('\n');
        const queryContext = [primaryQuery, recentSnippet.slice(0, 300)].filter(Boolean).join('\n');
        const matchedNotes = matchLibrarianNotesInBrowser(librarianNotes, queryContext, { expandAliases, maxOrder });

        // Query Dissection: separate primary focus, quoted clues, domain entities & coref context
        const bm25fIdx = getBm25fIndex();
        const signals = bm25fIdx.extractQuerySignals(primaryQuery, recentSnippet.slice(0, 360), { expandAliases });

        // Route 1: Multi-Probe Vector Cross-Fire (1 batched /embeddings call = 0 extra RPM, graceful fallback)
        let vectorHits = [];
        let vectorStatus = 'skipped';
        let vectorWeight = 0;
        let vectorMeta = null;
        const vecIdx = pack.tocVectors || (await idbGetTocVectors(corpusId));
        if (vecIdx && Array.isArray(vecIdx.items) && vecIdx.items.length) {
            pack.tocVectors = vecIdx;
            const embedModel = String(apiCfg.embedModel || vecIdx.model || '').trim();
            const hasEmbedEndpoint = Boolean(String(apiCfg.embedBase || apiCfg.chatBase || '').trim());
            const hasAnyKey = Boolean(String(apiCfg.embedKey || apiCfg.chatKey || '').trim());
            if (embedModel && hasEmbedEndpoint && hasAnyKey && vecIdx.model === embedModel) {
                try {
                    const probes = signals.vectorProbes.length
                        ? signals.vectorProbes
                        : [{ name: 'focus', text: primaryQuery.slice(0, 320), weight: 1.0 }];
                    // Pass embedBase/chatBase and embedKey/chatKey separately so requestTocEmbeddings enforces same-origin key isolation.
                    const qVecs = await requestTocEmbeddings(probes.map((p) => p.text), {
                        embedBase: apiCfg.embedBase || '',
                        chatBase: apiCfg.chatBase || '',
                        embedKey: apiCfg.embedKey || '',
                        chatKey: apiCfg.chatKey || '',
                        embedModel,
                    }, { signal });
                    const validPairs = Array.isArray(qVecs)
                        ? probes.map((p, i) => ({ probe: p, vec: qVecs[i] })).filter((x) => x.vec && (!vecIdx.dims || x.vec.length === vecIdx.dims))
                        : [];
                    if (validPairs.length) {
                        const cf = scoreVectorCrossFire(validPairs.map((x) => x.probe), validPairs.map((x) => x.vec), vecIdx.items, obiById, { limit: 80 });
                        vectorHits = cf.hits;
                        vectorWeight = cf.vectorWeight;
                        vectorMeta = { probes: validPairs.length, confidence: cf.confidence, weight: cf.vectorWeight, z: cf.zScore };
                        vectorStatus = `ok:${vectorHits.length}(p=${validPairs.length},c=${cf.confidence})`;
                    }
                } catch (e) {
                    vectorStatus = `fallback:${e?.message || 'embed_err'}`;
                }
            }
        }

        // Route 2: Alias-Group Deduplicated Domain-Trie BM25F (primary/context weighted separately)
        const bm25Hits = signals.bm25Groups.length
            ? bm25fIdx.searchGroups(signals.bm25Groups, { allowedIds: obiById, limit: 60 })
            : bm25fIdx.search(primaryQuery, { allowedIds: obiById, limit: 60 });

        // Route 3: Dual-Stage Full-Text Grep Cross-Fire (only high-SNR exact co-occurrence or rare clues enter RRF!)
        const grepHitMap = new Map(); // node_id -> { node_id, boost, snippet, cameo, allMatched, groupsHit }
        const ranGrepQueries = [];
        for (const gq of signals.grepQueries) {
            if (!gq?.query) continue;
            ranGrepQueries.push(gq.query);
            const grepRes = grepScenes(gq.query, { limit: gq.limit || 14, sort_by: gq.sort_by || 'relevance', maxOrder });
            const totalHits = Number(grepRes.total) || 0;
            // Reject noisy fallback hits (e.g. co-occurrence fell back to single ubiquitous protagonist name across 200+ scenes)
            if (gq.kind === 'cooccur' && !grepRes.all_matched) continue;
            if ((gq.kind === 'rare_clue' || gq.kind === 'clue') && totalHits > 35) continue;
            if (gq.kind === 'entity' && totalHits > 25) continue;
            for (const h of grepRes.hits || []) {
                if (!obiById.has(h.node_id)) continue;
                const isExactCooccur = gq.kind === 'cooccur' && grepRes.all_matched && h.groups_hit >= 2;
                const isRareExact = (gq.kind === 'rare_clue' || gq.kind === 'clue') && totalHits <= 20;
                const boost = isExactCooccur ? 2.1 : (isRareExact ? 1.55 : (h.cameo ? 1.25 : 1.0));
                const prev = grepHitMap.get(h.node_id);
                if (!prev || boost > prev.boost) {
                    grepHitMap.set(h.node_id, {
                        node_id: h.node_id,
                        boost,
                        snippet: String(h.snippet || '').trim(),
                        cameo: Boolean(h.cameo),
                        allMatched: Boolean(isExactCooccur),
                        groupsHit: Number(h.groups_hit) || 1,
                    });
                }
            }
            // If primary co-occurrence grep already returned strong exact hits, skip redundant rare-clue fallback
            if (gq.kind === 'cooccur' && grepRes.all_matched && (grepRes.hits || []).length >= 3) break;
        }
        const grepHits = [...grepHitMap.values()].sort((a, b) => b.boost - a.boost || b.groupsHit - a.groupsHit);
        const grepQueryTerms = ranGrepQueries.join(' | ');

        // Route 4: Librarian Memory refs + 1-hop link expansion (strictly spoiler-gated via obiById)
        const memHits = [];
        const seenMem = new Set();
        const noteById = new Map((librarianNotes || []).map((n) => [n.id, n]));
        for (const n of matchedNotes) {
            for (const r of n.refs || []) {
                if (r?.node_id && obiById.has(r.node_id) && !seenMem.has(r.node_id)) {
                    seenMem.add(r.node_id);
                    memHits.push({ node_id: r.node_id, boost: 1.15 });
                }
            }
            for (const linkedId of Object.keys(n.links || {}).slice(0, 3)) {
                const ln = noteById.get(linkedId);
                if (!ln) continue;
                for (const r of ln.refs || []) {
                    if (r?.node_id && obiById.has(r.node_id) && !seenMem.has(r.node_id)) {
                        seenMem.add(r.node_id);
                        memHits.push({ node_id: r.node_id, boost: 0.75 });
                    }
                }
            }
        }

        const hasLexicalAnchor = signals.primaryEntities.length > 0 || signals.quotedPhrases.length > 0 || signals.recentEntities.length > 0;
        const bm25Weight = hasLexicalAnchor ? 1.2 : (vectorHits.length && (vectorMeta?.confidence || 0) >= 0.45 ? 0.65 : 1.0);
        const effVectorWeight = vectorHits.length
            ? (hasLexicalAnchor ? vectorWeight : Number(Math.min(1.45, vectorWeight * 1.25).toFixed(3)))
            : 0;

        const rerankModel = String(apiCfg.rerankModel || '').trim();
        const hasRerankCfg = Boolean(
            rerankModel
            && String(apiCfg.rerankBase || apiCfg.embedBase || apiCfg.chatBase || '').trim()
            && String(apiCfg.rerankKey || apiCfg.embedKey || apiCfg.chatKey || '').trim()
        );

        const distinctSeriesCount = new Set(obiPool.map((x) => x.series).filter(Boolean)).size;
        const fused = rrfFuseLists(
            [
                { source: 'vector', items: vectorHits, weight: effVectorWeight },
                { source: 'bm25', items: bm25Hits, weight: bm25Weight },
                { source: 'grep', items: grepHits, weight: 1.2 },
                { source: 'memory', items: memHits, weight: 1.1 },
            ],
            {
                rrfK: 50,
                limit: hasRerankCfg ? 36 : 22,
                pureTop: hasRerankCfg ? 18 : 12,
                maxPerArc: hasRerankCfg ? 3 : 2,
                arcOfId: (id) => obiById.get(id)?.arc_id,
                maxPerSeries: distinctSeriesCount >= 4 ? (hasRerankCfg ? 8 : 5) : 0,
                seriesOfId: (id) => obiById.get(id)?.series,
                crossFire: true,
            }
        );

        // Optional Stage-2 Cross-Encoder Rerank on full scene body text (obi + first 1800 chars of visible scene text)
        let rerankStatus = hasRerankCfg ? 'skipped' : 'off';
        let rankedFused = fused;
        if (hasRerankCfg && fused.length > 4) {
            try {
                const rerankEntities = [
                    ...signals.canonicalEntities,
                    ...(signals.needsCoref ? signals.recentEntities.map((e) => e.canon) : []),
                ];
                const rerankQuery = [
                    signals.vectorProbes[0]?.text || primaryQuery,
                    rerankEntities.length ? `相关人物:${[...new Set(rerankEntities)].slice(0, 6).join('、')}` : '',
                ].filter(Boolean).join('\n').slice(0, 500);
                const rerankDocs = fused.map((f) => {
                    const rec = obiById.get(f.node_id);
                    const rawEntry = textsData[f.node_id];
                    const body = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '');
                    return [rec?.text || '', body.slice(0, 1800)].filter(Boolean).join('\n');
                });
                const rrRes = await requestSceneRerank(rerankQuery, rerankDocs, {
                    rerankBase: apiCfg.rerankBase || '',
                    rerankKey: apiCfg.rerankKey || '',
                    rerankModel,
                    embedBase: apiCfg.embedBase || '',
                    embedKey: apiCfg.embedKey || '',
                    chatBase: apiCfg.chatBase || '',
                    chatKey: apiCfg.chatKey || '',
                }, { signal });
                if (rrRes.length) {
                    const rrMap = new Map(rrRes.map((r) => [r.index, r.relevanceScore]));
                    rankedFused = fused
                        .map((f, idx) => ({
                            ...f,
                            rerankScore: rrMap.has(idx) ? rrMap.get(idx) : null,
                            sources: rrMap.has(idx) && !f.sources.includes('rerank') ? [...f.sources, 'rerank'] : f.sources,
                        }))
                        .sort((a, b) => {
                            const ra = a.rerankScore ?? -Infinity;
                            const rb = b.rerankScore ?? -Infinity;
                            return rb !== ra ? rb - ra : b.rrfScore - a.rrfScore;
                        })
                        .slice(0, 22);
                    rerankStatus = `ok:${rrRes.length}/${fused.length}`;
                } else {
                    rankedFused = fused.slice(0, 22);
                    rerankStatus = 'fallback:empty';
                }
            } catch (e) {
                if (signal?.aborted) throw e;
                rankedFused = fused.slice(0, 22);
                rerankStatus = `fallback:${String(e?.message || 'rerank_err').slice(0, 60)}`;
            }
        } else {
            rankedFused = fused.slice(0, 22);
        }

        // Continuity Expansion: attach up to 2 immediate ±1 neighbor scenes of Top-2 core hits (mimics agent's get_arc_scenes)
        const candidates = rankedFused.map((f) => ({ ...obiById.get(f.node_id), _rrf: f, _grep: grepHitMap.get(f.node_id) || null })).filter((x) => x && x.node_id);
        const candIds = new Set(candidates.map((c) => c.node_id));
        let neighborsAdded = 0;
        for (const anchor of candidates.slice(0, 2)) {
            if (neighborsAdded >= 2 || candidates.length >= 24) break;
            const arcList = visibleArcScenes.get(anchor.arc_id);
            if (!arcList || arcList.length < 2) continue;
            const idx = anchor.idxInArc;
            for (const nIdx of [idx + 1, idx - 1]) {
                if (nIdx < 0 || nIdx >= arcList.length) continue;
                const nid = arcList[nIdx];
                if (candIds.has(nid) || !obiById.has(nid)) continue;
                const nRec = obiById.get(nid);
                candIds.add(nid);
                candidates.push({
                    ...nRec,
                    _rrf: { node_id: nid, rrfScore: 0, sources: ['neighbor'], denseScore: null, bm25Score: null },
                    _grep: grepHitMap.get(nid) || null,
                });
                neighborsAdded += 1;
                if (neighborsAdded >= 2 || candidates.length >= 24) break;
            }
        }

        const prefilterPreview = `候选书腰 ${candidates.length} 条（向量 ${vectorStatus} / BM25F ${bm25Hits.length} / 正文grep ${grepHits.length} / Rerank ${rerankStatus} / 手账 ${memHits.length}${neighborsAdded ? ` / 邻幕 +${neighborsAdded}` : ''}）:\n` +
            candidates.slice(0, 8).map((c) => `- [${c.node_id}] ${c.arc_title} · ${c.title}`).join('\n');
        trace.push({
            turn: 0,
            tool: 'low_cost_prefilter',
            args: { vectorStatus, vectorMeta, rerankStatus, vectorHits: vectorHits.length, bm25Hits: bm25Hits.length, grepHits: grepHits.length, memHits: memHits.length, neighborsAdded, grepQueries: ranGrepQueries },
            result_preview: prefilterPreview,
        });
        steps.push({
            turn: 0,
            kind: 'tools',
            llm_ms: 0,
            tool_ms: Date.now() - t0,
            reasoning: '',
            calls: [{
                name: 'low_cost_prefilter',
                args: { vectorStatus, vectorMeta, rerankStatus, vectorHits: vectorHits.length, bm25Hits: bm25Hits.length, grepHits: grepHits.length, memHits: memHits.length, neighborsAdded },
                summary: `交火预筛：向量(${vectorStatus}) + BM25F(${bm25Hits.length}) + 正文(${grepHits.length})${rerankStatus !== 'off' ? ` + Rerank(${rerankStatus})` : ''} → ${candidates.length}条书腰`,
                result_preview: prefilterPreview,
                meta: {},
            }],
        });

        if (!candidates.length) {
            return {
                ok: true,
                corpus_id: corpusId,
                corpus_name: corpusConfig.name,
                retrieval_mode: 'low-cost',
                max_order: maxOrder,
                skip: true,
                reason: '无匹配候选目录',
                took_ms: Date.now() - t0,
                turns: 0,
                trace,
                steps,
                traversal: { series_listed: false, listed_arcs: [], expanded_arcs: [], read_scenes: [], selected_nodes: [], greps: [] },
                prompts: { system: '', user: '' },
                raw_answer: '',
                usage: { prompt: 0, completion: 0 },
                timeline_note: '',
                guide: '',
                scenes: [],
                outlines: [],
                relations: [],
                librarian_memory: { matched: matchedNotes.map((n) => ({ id: n.id, topic: n.topic, hits: n.hits })), saved: null },
            };
        }

        // Single-round lightweight LLM final decision (NO tools -> guaranteed 1 turn)
        if (typeof onProgress === 'function') {
            onProgress({ turn: 1, kind: 'content', toolNames: [] });
        }
        const sourceLabelMap = { vector: '向量', bm25: '词法', grep: '正文', memory: '手账', neighbor: '邻幕脉络', rerank: '精排' };
        const candBlock = candidates
            .map((c, idx) => {
                const tags = (c._rrf?.sources || []).map((s) => (s === 'rerank' && typeof c._rrf?.rerankScore === 'number' ? `精排${c._rrf.rerankScore.toFixed(2)}` : (sourceLabelMap[s] || s)));
                if (c._grep?.cameo) tags.push('客串');
                const tagStr = tags.length ? `[${tags.join('+')}]` : '';
                const head = `${idx + 1}. [${c.node_id}]${c.order ? `(序${c.order})` : ''}${tagStr} ${c.text}`;
                const snip = c._grep?.snippet ? `\n   ↳ 正文线索: ${c._grep.snippet.slice(0, 120)}` : '';
                return head + snip;
            })
            .join('\n');
        const recentBlock = recentChat
            .slice(-5)
            .map((m) => {
                const txt = cleanRecentMessageText(m?.text || m?.mes || m?.content || '').slice(0, 240);
                return txt ? `${m.role === 'user' ? '用户' : (m.name || '角色')}: ${txt}` : '';
            })
            .filter(Boolean)
            .join('\n');
        const glossaryList = Array.isArray(corpusConfig.glossary) ? corpusConfig.glossary : [];
        const queryLow = queryContext.toLowerCase();
        const filteredGlossary = glossaryList.length <= 8
            ? glossaryList
            : glossaryList.filter((entry) => {
                const head = String(entry || '').replace(/^[\s\-•*·]+/, '').split(/[:：]/)[0].trim().toLowerCase();
                return head && (queryLow.includes(head) || signals.canonicalEntities.some((e) => head.includes(e.toLowerCase())));
            }).slice(0, 8);
        const glossaryBlock = filteredGlossary.length ? `\n【相关设定术语】\n${filteredGlossary.join('\n')}\n` : '';
        const premiseBlock = corpusConfig.world_premise ? `\n【世界观前提】\n${String(corpusConfig.world_premise).slice(0, 260)}\n` : '';
        const librarianHints = formatLibrarianHintsInBrowser(matchedNotes);
        const normRecall = normalizeSessionRecall(sessionRecall);
        const repLimit = Math.min(maxScenes, 3);
        const sysPrompt =
            `你是《${corpusConfig.name}》的低成本典籍终审员。下面已由「多探针向量交火 + 领域词法 BM25F + 正文精确扫描 + 邻幕脉络」为你初筛出最多 24 条跨卷候选书腰（部分附带正文命中线索）。${premiseBlock}${glossaryBlock}` +
            `请先通览全部候选书腰与正文线索把握完整脉络，结合最近对话消解指代，只做一次判断并严格输出 JSON（不要 Markdown 多余废话）：\n` +
            `{"skip":boolean,"reason":"简短理由","scene_node_ids":["最核心的代表性原文node_id"],"outline_node_ids":["其余关键阶段仅作脉络大纲的node_id"],"guide":"完整脉络导读（跨章节大题可写3~5句覆盖全阶段，skip时为空）"}\n` +
            `规则：\n` +
            `1) 若当前消息只是纯日常闲聊或原作未载的同人/原创设定，务必设 skip=true、scene_node_ids=[]、outline_node_ids=[]。\n` +
            `2) 优先采信多路交叉命中（如[向量+词法+正文]）或附带精确「正文线索」的幕；scene_node_ids 精选最具代表性的 1~${repLimit} 幕（将注入完整原文）；若是跨章节/全景问题，把其他重要阶段放入 outline_node_ids（最多 8 条，只注入精炼脉络大纲不塞原文）。\n` +
            `3) 所有 node_id 必须来自下方候选列表，严禁编造。\n` +
            (pov ? `4) 当前检索视角角色：${pov}。\n` : '');
        const userPrompt =
            (normRecall.length ? `【本局记忆召回】（本局已发生的事，不是原作内容；只用于理解指代）\n${normRecall.join('\n')}\n\n` : '') +
            (librarianHints ? `${librarianHints}\n\n` : '') +
            (recentBlock ? `【近期对话】（仅用于理解上下文指代，不要把前几轮旧话题当成检索目标）\n${recentBlock}\n\n` : '') +
            `【本轮用户输入】\n${query || onDemand}\n\n` +
            `【候选目录书腰（仅可从中挑选 node_id）】\n${candBlock}`;

        const res = await callChat({
            base: apiCfg.chatBase,
            key: apiCfg.chatKey,
            model: apiCfg.chatModel || 'deepseek-chat',
            messages: [
                { role: 'system', content: sysPrompt },
                { role: 'user', content: userPrompt },
            ],
            tools: null,
            maxTokens: apiCfg.maxTokens,
            temperature: apiCfg.temperature,
            reasoningEffort: apiCfg.reasoningEffort,
            stream: apiCfg.llmStream !== false,
            onDelta: typeof onProgress === 'function' ? (d) => onProgress({ turn: 1, ...d }) : null,
            signal,
        });

        const rawAnswer = String(res?.choices?.[0]?.message?.content || res?.message?.content || '').trim();
        const promptTokens = Number(res?.usage?.prompt_tokens) || 0;
        const completionTokens = Number(res?.usage?.completion_tokens) || 0;
        const parsed = extractJsonObject(rawAnswer) || {};
        const allowedIds = new Set(candidates.map((c) => c.node_id));
        const pickedIds = Array.isArray(parsed.scene_node_ids)
            ? [...new Set(parsed.scene_node_ids.map((x) => String(x || '').trim()).filter((id) => allowedIds.has(id)))].slice(0, maxScenes)
            : [];
        const pickedSet = new Set(pickedIds);
        const outlineIds = Array.isArray(parsed.outline_node_ids)
            ? [...new Set(parsed.outline_node_ids.map((x) => String(x || '').trim()).filter((id) => allowedIds.has(id) && !pickedSet.has(id)))].slice(0, 8)
            : [];
        const shouldSkip = Boolean(parsed.skip) || (pickedIds.length === 0 && outlineIds.length === 0);
        const finalScenes = [];
        const finalOutlines = [];
        if (!shouldSkip) {
            for (const nid of pickedIds) {
                const sc = getSceneText(nid, { maxOrder });
                if (sc && !sc.blocked) finalScenes.push(sc);
            }
            // Preserve chronological story order for injected scenes (prevents inverted causality in downstream RP)
            finalScenes.sort((a, b) => {
                const oa = obiById.get(a.node_id)?.order ?? Infinity;
                const ob = obiById.get(b.node_id)?.order ?? Infinity;
                if (oa !== ob) return oa - ob;
                return (obiById.get(a.node_id)?.idxInArc ?? 0) - (obiById.get(b.node_id)?.idxInArc ?? 0);
            });
            const byArc = new Map();
            for (const nid of outlineIds) {
                const rec = obiById.get(nid);
                if (!rec) continue;
                const key = String(rec.arc_id || nid);
                if (!byArc.has(key)) {
                    const arcObj = arcMap.get(rec.arc_id) || {};
                    byArc.set(key, {
                        arc_id: rec.arc_id || key,
                        title: rec.arc_title || arcObj.title || rec.title,
                        category: rec.series || arcObj.series || arcObj.category || '',
                        description: String(arcObj.description || arcObj.summary || '').slice(0, 140),
                        lines: [],
                    });
                }
                byArc.get(key).lines.push(`- [${rec.node_id}] ${rec.title}${rec.summary ? '：' + rec.summary : ''}`);
            }
            for (const o of byArc.values()) {
                finalOutlines.push({
                    arc_id: o.arc_id,
                    title: o.title,
                    category: o.category,
                    scene_count: o.lines.length,
                    description: o.description,
                    outline_text: o.lines.join('\n'),
                });
            }
        }
        const guide = shouldSkip ? '' : String(parsed.guide || '').trim();
        const reason = shouldSkip ? String(parsed.reason || '本轮无需翻查原著').trim() : '';

        let savedMemory = null;
        if (finalScenes.length > 0) {
            try {
                const candidate = deriveLibrarianNoteInBrowser(
                    { query: onDemand || query, sceneAnchor: payload.sceneAnchor },
                    { guide, scenes: finalScenes },
                    corpusConfig
                );
                if (candidate) {
                    const readSet = new Set(finalScenes.map((s) => s.node_id));
                    const usedMatchedIds = matchedNotes
                        .filter((n) => (n.refs || []).some((r) => readSet.has(r.node_id)))
                        .map((n) => n.id);
                    const memRes = recordLibrarianNoteInBrowser(librarianNotes, candidate, { matchedIds: usedMatchedIds });
                    librarianNotes = memRes.notes;
                    pack.librarianMemory = librarianNotes;
                    savedMemory = memRes.saved;
                    persistLibrarianMemory(corpusId, librarianNotes).catch(() => {});
                }
            } catch (_) {}
        }

        return {
            ok: true,
            corpus_id: corpusId,
            corpus_name: corpusConfig.name,
            retrieval_mode: 'low-cost',
            max_order: maxOrder,
            skip: !finalScenes.length && !finalOutlines.length && !guide,
            reason: !finalScenes.length && !finalOutlines.length && !guide ? (reason || '无命中片段') : '',
            took_ms: Date.now() - t0,
            turns: 1,
            trace,
            steps,
            traversal: {
                series_listed: false,
                listed_arcs: [...new Set(candidates.map((c) => c.arc_id).filter(Boolean))],
                expanded_arcs: [...new Set([...finalScenes, ...finalOutlines].map((s) => s.arc_id).filter(Boolean))],
                read_scenes: finalScenes.map((s) => s.node_id),
                selected_nodes: [...new Set([...finalScenes.map((s) => s.node_id), ...finalOutlines.map((o) => o.node_id)])],
                greps: grepQueryTerms ? [grepQueryTerms] : [],
            },
            prompts: { system: sysPrompt, user: userPrompt },
            raw_answer: rawAnswer,
            usage: { prompt: promptTokens, completion: completionTokens },
            timeline_note: '',
            guide,
            scenes: finalScenes,
            outlines: finalOutlines,
            relations: [],
            librarian_memory: {
                matched: matchedNotes.map((n) => ({ id: n.id, topic: n.topic, hits: n.hits })),
                saved: savedMemory,
            },
        };
    }

    // Shared on-demand Cross-Fire search helper for Deep Agent tool (zero Turn-0 anchoring bias, strictly spoiler-gated)
    async function runAgentCrossFireTool(rawQuery, apiCfg, { visibleArcs, maxOrder, limit = 10, signal = null } = {}) {
        const t0 = performance.now();
        const q = String(rawQuery || '').trim();
        const cap = Math.min(Math.max(Math.floor(Number(limit) || 10), 3), 16);
        if (!q) return { took_ms: 0, candidates: [], vectorStatus: 'skipped', rerankStatus: 'off', bm25Hits: 0, grepHits: 0 };

        const obiPool = [];
        const obiById = new Map();
        for (const { arc, scenes } of visibleArcs) {
            for (const sc of scenes) {
                const nid = String(sc.node_id || '').trim();
                if (!nid) continue;
                const rec = {
                    node_id: nid,
                    arc_id: arc.arc_id,
                    arc_title: arc.title || '',
                    series: arc.series || arc.category || '',
                    title: sc.title || sc.group_title || '',
                    summary: sc.summary || '',
                    order: effectiveSceneOrder(sc, arc),
                    text: buildSceneObiText(arc, sc),
                };
                obiPool.push(rec);
                obiById.set(nid, rec);
            }
        }
        const bm25fIdx = getBm25fIndex();
        const signals = bm25fIdx.extractQuerySignals(q, '', { expandAliases });

        // Route 1: Optional multi-probe vector cross-fire (only when user built vectors & configured embed)
        let vectorHits = [];
        let vectorStatus = 'skipped';
        let vectorWeight = 0;
        let vectorConf = 0;
        const vecIdx = pack.tocVectors || (typeof indexedDB !== 'undefined' ? await idbGetTocVectors(corpusId).catch(() => null) : null);
        if (vecIdx && Array.isArray(vecIdx.items) && vecIdx.items.length) {
            pack.tocVectors = vecIdx;
            const embedModel = String(apiCfg.embedModel || vecIdx.model || '').trim();
            const hasEmbedEndpoint = Boolean(String(apiCfg.embedBase || apiCfg.chatBase || '').trim());
            const hasAnyKey = Boolean(String(apiCfg.embedKey || apiCfg.chatKey || '').trim());
            if (embedModel && hasEmbedEndpoint && hasAnyKey && vecIdx.model === embedModel) {
                try {
                    const probes = signals.vectorProbes.length ? signals.vectorProbes : [{ name: 'focus', text: q.slice(0, 320), weight: 1.0 }];
                    const qVecs = await requestTocEmbeddings(probes.map((p) => p.text), {
                        embedBase: apiCfg.embedBase || '',
                        chatBase: apiCfg.chatBase || '',
                        embedKey: apiCfg.embedKey || '',
                        chatKey: apiCfg.chatKey || '',
                        embedModel,
                    }, { signal });
                    const validPairs = Array.isArray(qVecs)
                        ? probes.map((p, i) => ({ probe: p, vec: qVecs[i] })).filter((x) => x.vec && (!vecIdx.dims || x.vec.length === vecIdx.dims))
                        : [];
                    if (validPairs.length) {
                        const cf = scoreVectorCrossFire(validPairs.map((x) => x.probe), validPairs.map((x) => x.vec), vecIdx.items, obiById, { limit: 60 });
                        vectorHits = cf.hits;
                        vectorWeight = cf.vectorWeight;
                        vectorConf = cf.confidence;
                        vectorStatus = `ok:${vectorHits.length}(p=${validPairs.length},c=${cf.confidence})`;
                    }
                } catch (e) {
                    if (signal?.aborted) throw e;
                    vectorStatus = `fallback:${String(e?.message || 'embed_err').slice(0, 40)}`;
                }
            }
        }

        // Route 2: Domain-Trie BM25F
        const bm25Hits = signals.bm25Groups.length
            ? bm25fIdx.searchGroups(signals.bm25Groups, { allowedIds: obiById, limit: 50 })
            : bm25fIdx.search(q, { allowedIds: obiById, limit: 50 });

        // Route 3: High-SNR Full-Text Grep
        const grepHitMap = new Map();
        for (const gq of signals.grepQueries) {
            if (!gq?.query) continue;
            const grepRes = grepScenes(gq.query, { limit: 12, sort_by: gq.sort_by || 'relevance', maxOrder });
            const totalHits = Number(grepRes.total) || 0;
            if (gq.kind === 'cooccur' && !grepRes.all_matched) continue;
            if ((gq.kind === 'rare_clue' || gq.kind === 'clue') && totalHits > 35) continue;
            if (gq.kind === 'entity' && totalHits > 25) continue;
            for (const h of grepRes.hits || []) {
                if (!obiById.has(h.node_id)) continue;
                const boost = (gq.kind === 'cooccur' && grepRes.all_matched && h.groups_hit >= 2) ? 2.1 : (totalHits <= 20 ? 1.55 : 1.0);
                const prev = grepHitMap.get(h.node_id);
                if (!prev || boost > prev.boost) {
                    grepHitMap.set(h.node_id, { node_id: h.node_id, boost, snippet: String(h.snippet || '').trim(), cameo: Boolean(h.cameo) });
                }
            }
            if (gq.kind === 'cooccur' && grepRes.all_matched && (grepRes.hits || []).length >= 3) break;
        }
        const grepHits = [...grepHitMap.values()].sort((a, b) => b.boost - a.boost);

        const rerankModel = String(apiCfg.rerankModel || '').trim();
        const hasRerankCfg = Boolean(
            rerankModel
            && String(apiCfg.rerankBase || apiCfg.embedBase || apiCfg.chatBase || '').trim()
            && String(apiCfg.rerankKey || apiCfg.embedKey || apiCfg.chatKey || '').trim()
        );
        const hasLexicalAnchor = signals.primaryEntities.length > 0 || signals.quotedPhrases.length > 0;
        const bm25Weight = hasLexicalAnchor ? 1.2 : (vectorHits.length && vectorConf >= 0.45 ? 0.65 : 1.0);
        const effVectorWeight = vectorHits.length ? (hasLexicalAnchor ? vectorWeight : Number(Math.min(1.45, vectorWeight * 1.25).toFixed(3))) : 0;

        const fused = rrfFuseLists(
            [
                { source: 'vector', items: vectorHits, weight: effVectorWeight },
                { source: 'bm25', items: bm25Hits, weight: bm25Weight },
                { source: 'grep', items: grepHits, weight: 1.2 },
            ],
            {
                rrfK: 50,
                limit: hasRerankCfg ? Math.max(24, cap * 2) : cap,
                pureTop: Math.min(12, cap),
                maxPerArc: 2,
                arcOfId: (id) => obiById.get(id)?.arc_id,
                crossFire: true,
            }
        );

        let rerankStatus = hasRerankCfg ? 'skipped' : 'off';
        let ranked = fused;
        if (hasRerankCfg && fused.length > 3) {
            try {
                const docs = fused.map((f) => {
                    const rec = obiById.get(f.node_id);
                    const rawEntry = textsData[f.node_id];
                    const body = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.text || '');
                    return [rec?.text || '', body.slice(0, 1800)].filter(Boolean).join('\n');
                });
                const rrRes = await requestSceneRerank(q.slice(0, 500), docs, {
                    rerankBase: apiCfg.rerankBase || '',
                    rerankKey: apiCfg.rerankKey || '',
                    rerankModel,
                    embedBase: apiCfg.embedBase || '',
                    embedKey: apiCfg.embedKey || '',
                    chatBase: apiCfg.chatBase || '',
                    chatKey: apiCfg.chatKey || '',
                }, { signal });
                if (rrRes.length) {
                    const rrMap = new Map(rrRes.map((r) => [r.index, r.relevanceScore]));
                    ranked = fused
                        .map((f, idx) => ({
                            ...f,
                            rerankScore: rrMap.has(idx) ? rrMap.get(idx) : null,
                            sources: rrMap.has(idx) && !f.sources.includes('rerank') ? [...f.sources, 'rerank'] : f.sources,
                        }))
                        .sort((a, b) => ((b.rerankScore ?? -Infinity) !== (a.rerankScore ?? -Infinity) ? (b.rerankScore ?? -Infinity) - (a.rerankScore ?? -Infinity) : b.rrfScore - a.rrfScore))
                        .slice(0, cap);
                    rerankStatus = `ok:${rrRes.length}/${fused.length}`;
                } else {
                    ranked = fused.slice(0, cap);
                    rerankStatus = 'fallback:empty';
                }
            } catch (e) {
                if (signal?.aborted) throw e;
                ranked = fused.slice(0, cap);
                rerankStatus = `fallback:${String(e?.message || 'rerank_err').slice(0, 40)}`;
            }
        } else {
            ranked = fused.slice(0, cap);
        }

        const candidates = ranked
            .map((f) => ({ ...obiById.get(f.node_id), _rrf: f, _grep: grepHitMap.get(f.node_id) || null }))
            .filter((x) => x && x.node_id);
        return {
            took_ms: Number((performance.now() - t0).toFixed(1)),
            candidates,
            vectorStatus,
            rerankStatus,
            bm25Hits: bm25Hits.length,
            grepHits: grepHits.length,
        };
    }

    async function search(payload, apiCfg, { onProgress = null, signal = null } = {}) {
        const t0 = Date.now();
        const maxOrder = resolveMaxOrder(payload.maxOrder);
        const maxTurns = Math.min(Math.max(Number(payload.maxTurns) || 8, 2), 12);
        const rawMaxScenes = Number(payload.maxScenes);
        const maxScenes = rawMaxScenes > 0 ? Math.min(rawMaxScenes, 12) : 10;
        const pov = String(payload.sceneAnchor?.pov || payload.pov || '').trim();

        if (!apiCfg?.chatBase || !apiCfg?.chatKey) {
            throw new Error('内置免服务端模式需要先在下方「旁路推理 Agent 模型配置」填写 API Base URL 与 API Key');
        }

        const visibleArcs = (indexData.arcs || [])
            .filter((a) => isOrderAllowed(a.order, maxOrder))
            .map((a) => ({
                arc: a,
                scenes: (a.scenes || []).filter((s) => isOrderAllowed(effectiveSceneOrder(s, a), maxOrder)),
            }))
            .filter((x) => x.scenes.length > 0);

        const retrievalMode = String(payload.retrievalMode || apiCfg?.retrievalMode || 'agent').trim().toLowerCase();
        if (retrievalMode === 'low-cost') {
            return searchLowCost(payload, apiCfg, { onProgress, signal, t0, maxOrder, maxScenes, pov, visibleArcs });
        }
        const visibleSeriesList = buildSeriesListFromVisible(visibleArcs, maxOrder);

        const hasSeriesTool = visibleSeriesList.length >= 2;
        const tools = [];
        if (hasSeriesTool) {
            tools.push({
                type: 'function',
                function: {
                    name: 'list_series',
                    description: `列出《${corpusConfig.name}》Level-0 分卷总览`,
                    parameters: { type: 'object', properties: { keyword: { type: 'string' } }, required: [] },
                },
            });
        }
        tools.push(
            {
                type: 'function',
                function: {
                    name: 'list_story_arcs',
                    description: `列出《${corpusConfig.name}》篇章目录（支持 series, category, character, keyword, tone 过滤）`,
                    parameters: {
                        type: 'object',
                        properties: {
                            series: { type: 'string' },
                            category: { type: 'string' },
                            character: { type: 'string' },
                            keyword: { type: 'string' },
                            tone: { type: 'string' },
                        },
                        required: [],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'get_arc_scenes',
                    description: '展开 1~5 个篇章下的分幕摘要目录',
                    parameters: {
                        type: 'object',
                        properties: { arc_ids: { type: 'array', items: { type: 'string' } } },
                        required: ['arc_ids'],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'read_scene',
                    description: '批量读取 1~10 个场景节点的完整无损原文（可选 focus_query 仅提取命中行上下文窗口）',
                    parameters: {
                        type: 'object',
                        properties: {
                            scene_node_ids: { type: 'array', items: { type: 'string' } },
                            focus_query: { type: 'string', description: '可选：只提取包含该关键词（自动展开别名）的上下文窗口，节省 token' },
                        },
                        required: ['scene_node_ids'],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'grep_scenes',
                    description: '全库正文毫秒级精确扫描（自动展开人物别名与客串发现）',
                    parameters: {
                        type: 'object',
                        properties: {
                            query: { type: 'string' },
                            category: { type: 'string' },
                            tone: { type: 'string' },
                            sort_by: { type: 'string', enum: ['relevance', 'diversity', 'rarity'], description: 'relevance(默认) | diversity(按order分段均衡采样防高频刷屏) | rarity(低频稀有线索优先)' },
                            offset: { type: 'integer', description: '分页偏移量，默认 0' },
                        },
                        required: ['query'],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'crossfire_search',
                    description: '按需跨卷交火检索（融合书腰向量/领域BM25F/正文线索与可选正文Rerank精排）。适合模糊语义、跨卷事件定位或 grep_scenes 无结果时使用，请传入你提炼后的干净查询意图。',
                    parameters: {
                        type: 'object',
                        properties: {
                            query: { type: 'string', description: '提炼后的干净查询意图（消解代词、带上角色名或核心事件）' },
                            limit: { type: 'integer', description: '返回候选条数（3~16，默认 10）' },
                        },
                        required: ['query'],
                    },
                },
            }
        );

        const glossaryList = corpusConfig.glossary || [];
        const queryCtx = [
            payload.query,
            payload.onDemand,
            ...(Array.isArray(payload.recentChat) ? payload.recentChat.map((m) => m?.text) : []),
            ...(Array.isArray(payload.messages) ? payload.messages.map((m) => m?.content) : []),
        ].filter(Boolean).join('\n').toLowerCase();
        const filteredGlossary = glossaryList.length <= 15
            ? glossaryList
            : glossaryList.filter((entry) => {
                const term = String(entry || '').split(/[:：]/)[0].trim().toLowerCase();
                return term && queryCtx.includes(term);
            }).slice(0, 15);
        const glossaryBlock = filteredGlossary.length
            ? `\n【核心世界观与设定术语】\n` + filteredGlossary.join('\n')
            : '';

        const sysPrompt = `你是《${corpusConfig.name}》树形记忆检索 Agent（${stats.arcs} 卷 / ${stats.scenes} 幕 / ${formatCharCount(stats.total_chars)}）。${maxOrder ? `防剧透锁定：order <= ${maxOrder}，严禁泄露后续内容。` : ''}
${corpusConfig.world_premise || ''}${glossaryBlock}
【规则】
1. 跳过判定：纯无关闲聊或未收录原创设定直接输出 {"skip":true,"reason":"..."}；涉及过往经历、设定或台词细节时主动检索。
2. 寻路：若【图书馆管理员笔记】与当前问题相关，首轮直接 read_scene 核实所列节点；精确台词/人名优先 grep_scenes（自动展开别名）；模糊语义、跨卷事件或 grep_scenes 未命中时，用提炼后的干净意图调用 crossfire_search（自动融合向量/BM25F/正文精排），再批量 read_scene（1~10 个纯编号）核实。selected_nodes 须经 read_scene 核实，严禁编造。
3. 选幕：定点查证 1~3 幕；宏观/群像/势力过往 4~10 幕并跨阶段全分支覆盖，宏观脉络可填 selected_arcs。
4. 原作未载：对话往事可能来自同人、角色卡或本局经历。grep_scenes 未命中先翻相关人物目录（list_story_arcs + get_arc_scenes）一轮；仍找不到即停搜，最多再 read_scene 一次补原作背景后输出（无背景则 skip）。guide 只写“此事原作未载”及原作能对上的部分，不否定或纠正用户。
5. 停止调工具后仅输出单个严格 JSON：
{"skip":false,"selected_nodes":["经read_scene核实的node_id"],"selected_arcs":["可选宏观arc_id"],"timeline_note":"时间线阶段","guide":"结构化导读并标注[node_id]","memory_note":{"topic":"可选：8~24字主题","triggers":["3~6个角色+场景线索词"],"summary":"1句话路标"}}`;

        if (typeof indexedDB !== 'undefined') {
            librarianNotes = await idbGetLibrarianMemory(corpusId);
        }
        const memoryQueryCtx = [
            payload.query,
            payload.onDemand,
            ...(Array.isArray(payload.recentChat) ? payload.recentChat.slice(-2).map((m) => m?.text) : []),
        ].filter(Boolean).join('\n');
        const matchedNotes = matchLibrarianNotesInBrowser(librarianNotes, memoryQueryCtx, {
            expandAliases,
            maxOrder,
            limit: 5,
        });
        const librarianHints = formatLibrarianHintsInBrowser(matchedNotes);

        const userParts = [];
        const anchorBits = [];
        if (payload.sceneAnchor?.charName) anchorBits.push(`当前角色：${payload.sceneAnchor.charName} | 用户：${payload.sceneAnchor.userName || '旅人'}`);
        if (pov) anchorBits.push(`检索视角(POV)：${pov}`);
        if (anchorBits.length) userParts.push(anchorBits.join(' | '));
        const sessionRecall = normalizeSessionRecall(payload.sessionRecall);
        if (sessionRecall.length) userParts.push(`【本局记忆召回】（本局已发生的事，不是原作内容；只用于理解对话里的指代，不要据此去原作里找本局独有的事件）\n${sessionRecall.join('\n')}`);
        if (librarianHints) userParts.push(librarianHints);
        if (Array.isArray(payload.recentChat) && payload.recentChat.length) {
            const cleanLines = payload.recentChat
                .map((m) => {
                    const txt = cleanRecentMessageText(m?.text || m?.mes || m?.content || '');
                    return txt ? `[${m.name || m.role}]: ${txt}` : '';
                })
                .filter(Boolean);
            if (cleanLines.length) {
                userParts.push(`【最近对话】（仅用于理解上下文指代，不要把前几轮旧话题当成检索目标）\n` + cleanLines.join('\n'));
            }
        }
        if (payload.onDemand) userParts.push(`【显式检索】\n${payload.onDemand}`);
        if (payload.query) userParts.push(`【当前输入】\n${payload.query}`);

        const userPromptText = userParts.join('\n\n');
        const messages = [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: userPromptText },
        ];

        const readScenesMap = new Map();
        const trace = [];
        const steps = [];
        const listedArcsSet = new Set();
        const expandedArcsSet = new Set();
        const readNodesSet = new Set();
        let promptTokens = 0;
        let completionTokens = 0;

        const execTool = async (fnName, args) => {
            if (fnName === 'list_series') {
                const kw = String(args?.keyword || '').toLowerCase();
                const rows = visibleSeriesList
                    .filter((s) => !kw || s.series.toLowerCase().includes(kw) || s.summary.toLowerCase().includes(kw))
                    .map((s) => `[${s.series}] ${s.arcs}卷 ${s.scenes}幕 (${formatCharCount(s.total_chars)})${s.summary ? ' | ' + s.summary : ''}`);
                return {
                    text: rows.join('\n') || '无匹配分部',
                    summary: `列出 ${rows.length} 个分部`,
                    meta: {},
                };
            }
            if (fnName === 'list_story_arcs') {
                const ser = String(args?.series || '').toLowerCase();
                const cat = String(args?.category || '').toLowerCase();
                const ch = String(args?.character || '').toLowerCase();
                const kw = String(args?.keyword || '').toLowerCase();
                const tone = String(args?.tone || '').trim().toLowerCase();
                const chTerms = ch ? expandAliases(ch).map((x) => x.toLowerCase()) : [];
                const kwTerms = kw ? expandAliases(kw).map((x) => x.toLowerCase()) : [];
                const arcMatchesTerms = (arc, scenes, terms) => {
                    if (maxOrder === null || scenes.length === (arc.scenes || []).length) {
                        const fullHay = arcFullHayMap.get(arc.arc_id) || '';
                        return terms.some((t) => fullHay.includes(t));
                    }
                    const baseHay = arcBaseHayMap.get(arc.arc_id) || '';
                    return terms.some(
                        (t) => baseHay.includes(t) || scenes.some((s) => (sceneSearchHayMap.get(s.node_id) || '').includes(t))
                    );
                };
                const matched = visibleArcs.filter(({ arc, scenes }) => {
                    if (ser && !String(arc.series || arc.category || '').toLowerCase().includes(ser)) return false;
                    if (cat && !String(arc.category || '').toLowerCase().includes(cat)) return false;
                    if (tone) {
                        const arcToneHit = (arc.tone_tags || []).some((t) => String(t).toLowerCase().includes(tone));
                        const scToneHit = scenes.some((s) => (s.tone_tags || []).some((t) => String(t).toLowerCase().includes(tone)));
                        if (!arcToneHit && !scToneHit) return false;
                    }
                    if (chTerms.length && !arcMatchesTerms(arc, scenes, chTerms)) return false;
                    if (kwTerms.length && !arcMatchesTerms(arc, scenes, kwTerms)) return false;
                    return true;
                });
                const shown = matched.slice(0, 60);
                const arcIds = shown.map((x) => x.arc.arc_id);
                arcIds.forEach((id) => listedArcsSet.add(id));
                return {
                    text:
                        shown
                            .map(({ arc, scenes }) => {
                                const castStr = (arc.characters || []).length ? ` | 人物:${arc.characters.slice(0, 8).join('、')}` : '';
                                return `- [${arc.arc_id}] (${arc.series || arc.category}${arc.order != null ? '·序' + arc.order : ''}) 《${arc.title}》 (${scenes.length}幕${castStr}): ${arc.description || ''}`;
                            })
                            .join('\n') || '无匹配篇章',
                    summary: `匹配 ${matched.length} 卷篇章`,
                    meta: { arc_ids: arcIds },
                };
            }
            if (fnName === 'get_arc_scenes') {
                const ids = (Array.isArray(args?.arc_ids) ? args.arc_ids : []).map(String).slice(0, 5);
                const hitArcs = [];
                const hitNodes = [];
                const text = ids
                    .map((aid) => {
                        const found = visibleArcs.find((x) => x.arc.arc_id === aid);
                        if (!found) return `[${aid}] 未找到`;
                        hitArcs.push(aid);
                        expandedArcsSet.add(aid);
                        for (const s of found.scenes) hitNodes.push(s.node_id);
                        const castStr = (found.arc.characters || []).length ? ` | 人物: ${found.arc.characters.join('、')}` : '';
                        const descStr = found.arc.description ? `\n  简介: ${found.arc.description}` : '';
                        return `[${aid}] 《${found.arc.title}》(${found.scenes.length}幕${castStr}):${descStr}\n` + found.scenes.map((s) => `  * [${s.node_id}] 《${s.title}》(${s.chars}字): ${s.summary}`).join('\n');
                    })
                    .join('\n\n');
                return {
                    text,
                    summary: `展开 ${hitArcs.length} 卷共 ${hitNodes.length} 幕`,
                    meta: { arc_ids: hitArcs, node_ids: hitNodes },
                };
            }
            if (fnName === 'read_scene') {
                const ids = (Array.isArray(args?.scene_node_ids) ? args.scene_node_ids : [])
                    .map((rawId) => String(rawId || '').replace(/^node:/i, '').split('|')[0].trim())
                    .filter(Boolean)
                    .slice(0, 10);
                const focusQuery = String(args?.focus_query || '').trim();
                const focusTerms = focusQuery
                    ? [...new Set(focusQuery.split(/[\s,，、]+/).filter(Boolean).flatMap((t) => expandAliases(t)).map((t) => t.toLowerCase()))]
                    : [];
                const extractFocus = (fullText) => {
                    if (!focusTerms.length) return { text: fullText, focused: false };
                    const lines = fullText.split('\n');
                    const ranges = [];
                    for (let i = 0; i < lines.length; i++) {
                        const low = lines[i].toLowerCase();
                        if (focusTerms.some((t) => low.includes(t))) {
                            const s = Math.max(0, i - 3);
                            const e = Math.min(lines.length - 1, i + 3);
                            if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) {
                                ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
                            } else {
                                ranges.push([s, e]);
                            }
                        }
                    }
                    if (!ranges.length) {
                        return { text: `[未直接命中 focus_query="${focusQuery}"，以下为开头节选]\n` + fullText.slice(0, 800), focused: true };
                    }
                    const chunks = [];
                    let used = 0;
                    for (const [s, e] of ranges) {
                        const seg = lines.slice(s, e + 1).join('\n');
                        if (used > 0 && used + seg.length > 2500) break;
                        chunks.push(`[L${s + 1}-L${e + 1}]\n${seg}`);
                        used += seg.length;
                    }
                    return { text: chunks.join('\n...\n'), focused: true };
                };
                const out = [];
                const nodeIds = [];
                const arcIds = [];
                for (const sid of ids) {
                    const sm = sceneMetaMap.get(sid);
                    const raw = textsData[sid];
                    if (!sm || !raw || !isOrderAllowed(sm.effective_order, maxOrder)) continue;
                    const cleanText = stripMarkup(raw.text);
                    const { text: bodyText, focused } = extractFocus(cleanText);
                    const rec = {
                        node_id: sid,
                        arc_id: sm.arc_id,
                        arc_title: sm.arc_title,
                        category: sm.arc_category,
                        title: sm.title || sm.group_title,
                        order: sm.effective_order,
                        chars: cleanText.length,
                        ...(focused ? { focused: true } : {}),
                        text: bodyText,
                    };
                    readScenesMap.set(sid, rec);
                    readNodesSet.add(sid);
                    nodeIds.push(sid);
                    if (sm.arc_id && !arcIds.includes(sm.arc_id)) arcIds.push(sm.arc_id);
                    out.push(rec);
                }
                return {
                    text: JSON.stringify(out),
                    summary: `精读 ${out.length} 幕原文`,
                    meta: { arc_ids: arcIds, node_ids: nodeIds },
                };
            }
            if (fnName === 'grep_scenes') {
                const sortBy = String(args?.sort_by || 'relevance').trim().toLowerCase();
                const offset = Math.max(0, Math.floor(Number(args?.offset) || 0));
                const res = grepScenes(args?.query || '', { limit: 20, offset, sort_by: sortBy, maxOrder, category: args?.category, tone: args?.tone });
                const nodeIds = res.hits.map((h) => h.node_id);
                const arcIds = [...new Set(res.hits.map((h) => h.arc_id))];
                arcIds.forEach((id) => listedArcsSet.add(id));
                let text;
                if (!res.total) {
                    text = `[全文扫描 ${res.took_ms}ms] 零命中`;
                } else if (!res.hits.length) {
                    text = `[全文扫描 ${res.took_ms}ms] 共命中 ${res.total} 幕，但 offset=${offset} 已超出范围。`;
                } else {
                    const sortTag = res.sort_by !== 'relevance' ? ` | sort=${res.sort_by}` : '';
                    const pageTag = offset > 0 || res.has_more ? ` | 展示 ${offset + 1}~${offset + res.hits.length}/${res.total}` : '';
                    const radar = [];
                    if ((res.buckets && res.buckets.length > 1) || res.total > res.hits.length) {
                        if (res.buckets && res.buckets.length > 0) {
                            radar.push(`范围分布: ${res.buckets.map((b) => `${b.min_order}~${b.max_order}(${b.count})`).join(' · ')}`);
                        }
                        if (res.has_more && res.next_offset !== null) {
                            radar.push(`翻页提示: 可传 offset=${res.next_offset} 查看后续命中`);
                        }
                    }
                    text = `[全文扫描 ${res.took_ms}ms | 命中 ${res.total} 幕${sortTag}${pageTag}]\n` +
                        (radar.length ? radar.join(' | ') + '\n' : '') +
                        res.hits.map((h) => `- [node_id=${h.node_id} | arc_id=${h.arc_id} | order=${h.order ?? '?'}] ${h.arc_title} · ${h.title}${h.cameo ? '[客串]' : ''} (${h.match_count}处): ${h.snippet}`).join('\n');
                }
                return {
                    text,
                    summary: `Grep "${args?.query || ''}" -> ${res.total} 幕 (${res.took_ms}ms)`,
                    meta: { arc_ids: arcIds, node_ids: nodeIds },
                };
            }
            if (fnName === 'crossfire_search') {
                const cf = await runAgentCrossFireTool(args?.query || '', apiCfg, { visibleArcs, maxOrder, limit: args?.limit, signal });
                const nodeIds = cf.candidates.map((c) => c.node_id);
                const arcIds = [...new Set(cf.candidates.map((c) => c.arc_id).filter(Boolean))];
                arcIds.forEach((id) => listedArcsSet.add(id));
                const srcMap = { vector: '向量', bm25: '词法', grep: '正文', rerank: '精排' };
                const text = cf.candidates.length
                    ? `[交火检索 ${cf.took_ms}ms | 向量:${cf.vectorStatus} | BM25F:${cf.bm25Hits} | 正文:${cf.grepHits}${cf.rerankStatus !== 'off' ? ` | Rerank:${cf.rerankStatus}` : ''}]\n` +
                      cf.candidates.map((c, idx) => {
                          const tags = (c._rrf?.sources || []).map((s) => (s === 'rerank' && typeof c._rrf?.rerankScore === 'number' ? `精排${c._rrf.rerankScore.toFixed(2)}` : (srcMap[s] || s)));
                          if (c._grep?.cameo) tags.push('客串');
                          const head = `${idx + 1}. [node_id=${c.node_id} | arc_id=${c.arc_id} | order=${c.order ?? '?'}][${tags.join('+')}] ${c.text}`;
                          const snip = c._grep?.snippet ? `\n   ↳ 正文线索: ${c._grep.snippet.slice(0, 120)}` : '';
                          return head + snip;
                      }).join('\n')
                    : `[交火检索 ${cf.took_ms}ms] 零命中`;
                return {
                    text,
                    summary: `交火 "${String(args?.query || '').slice(0, 24)}" -> ${cf.candidates.length} 幕 (${cf.took_ms}ms)`,
                    meta: { arc_ids: arcIds, node_ids: nodeIds },
                };
            }
            return { text: '[]', summary: '无输出', meta: {} };
        };

        let rawAnswer = '';
        let finalTurn = 1;
        for (let turn = 1; turn <= maxTurns; turn++) {
            finalTurn = turn;
            if (turn === maxTurns && turn > 1) {
                messages.push({
                    role: 'user',
                    content: '已到达最后一轮，请立即停止调用工具，基于已读原文直接输出单个严格 JSON 对象（包含 selected_nodes 与完整 guide，字符串内换行请用 \\n 转义）。',
                });
            }
            const tReq = Date.now();
            const resp = await callChat({
                base: apiCfg.chatBase,
                key: apiCfg.chatKey,
                model: apiCfg.chatModel || 'deepseek-chat',
                messages,
                tools: turn < maxTurns ? tools : undefined,
                maxTokens: apiCfg.maxTokens,
                temperature: apiCfg.temperature,
                reasoningEffort: apiCfg.reasoningEffort ?? apiCfg.reasoning_effort,
                stream: apiCfg.llmStream !== false,
                onDelta: onProgress ? (d) => onProgress({ turn, ...d }) : null,
                signal,
            });
            const reqMs = Date.now() - tReq;
            if (resp?.usage) {
                promptTokens += Number(resp.usage.prompt_tokens) || 0;
                completionTokens += Number(resp.usage.completion_tokens) || 0;
            }
            const msg = resp?.choices?.[0]?.message;
            if (!msg) throw new Error('模型返回为空');
            const reasoning = String(msg.reasoning_content || msg.reasoning || '').trim();
            messages.push(msg);
            const tcs = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
            if (!tcs.length) {
                rawAnswer = msg.content || '';
                steps.push({
                    turn,
                    kind: 'final',
                    llm_ms: reqMs,
                    tool_ms: 0,
                    reasoning,
                    calls: [],
                });
                break;
            }
            const tTool = Date.now();
            const callLogs = [];
            const stepCalls = [];
            for (const tc of tcs) {
                const fnName = tc?.function?.name || '';
                let fArgs = {};
                try {
                    fArgs = JSON.parse(tc?.function?.arguments || '{}');
                } catch (_) {}
                callLogs.push(`${fnName}(${JSON.stringify(fArgs)})`);
                const toolOut = await execTool(fnName, fArgs);
                messages.push({ role: 'tool', tool_call_id: tc.id, content: toolOut.text });
                stepCalls.push({
                    name: fnName,
                    args: fArgs,
                    summary: toolOut.summary,
                    result_chars: toolOut.text.length,
                    result_preview: toolOut.text.slice(0, 1200),
                    meta: toolOut.meta || {},
                });
            }
            const toolMs = Date.now() - tTool;
            steps.push({
                turn,
                kind: 'tools',
                llm_ms: reqMs,
                tool_ms: toolMs,
                reasoning,
                calls: stepCalls,
            });
            trace.push(`T${turn}(${reqMs}ms): ${callLogs.join(' ; ')}`);
        }

        if (!rawAnswer) {
            messages.push({
                role: 'user',
                content:
                    '已达到最大工具轮次，请立即停止调用工具，直接输出最终严格 JSON 对象（若未查到匹配原文请输出 {"skip":true,"reason":"..."}）。',
            });
            const tFinal = Date.now();
            const finalResp = await callChat({
                base: apiCfg.chatBase,
                key: apiCfg.chatKey,
                model: apiCfg.chatModel || 'deepseek-chat',
                messages,
                tools: undefined,
                maxTokens: apiCfg.maxTokens,
                temperature: apiCfg.temperature,
                reasoningEffort: apiCfg.reasoningEffort ?? apiCfg.reasoning_effort,
                stream: apiCfg.llmStream !== false,
                onDelta: onProgress ? (d) => onProgress({ turn: maxTurns + 1, ...d }) : null,
                signal,
            });
            const finalMs = Date.now() - tFinal;
            if (finalResp?.usage) {
                promptTokens += Number(finalResp.usage.prompt_tokens) || 0;
                completionTokens += Number(finalResp.usage.completion_tokens) || 0;
            }
            const fMsg = finalResp?.choices?.[0]?.message;
            const fReasoning = String(fMsg?.reasoning_content || fMsg?.reasoning || '').trim();
            rawAnswer = fMsg?.content || '';
            finalTurn = maxTurns + 1;
            steps.push({
                turn: finalTurn,
                kind: 'final_forced',
                llm_ms: finalMs,
                tool_ms: 0,
                reasoning: fReasoning,
                calls: [],
            });
        }

        const parsed = extractJsonObject(rawAnswer);
        const took_ms = Date.now() - t0;
        const baseTraversal = {
            listed_arcs: [...listedArcsSet],
            expanded_arcs: [...expandedArcsSet],
            read_scenes: [...readNodesSet],
            selected_nodes: [],
        };
        const basePrompts = {
            system: sysPrompt,
            user: userPromptText,
        };
        if (parsed?.skip === true) {
            return {
                ok: true,
                corpus_id: corpusId,
                corpus_name: corpusConfig.name,
                max_order: maxOrder,
                skip: true,
                reason: parsed.reason || '无需检索',
                took_ms,
                turns: finalTurn,
                trace,
                steps,
                traversal: baseTraversal,
                prompts: basePrompts,
                raw_answer: rawAnswer,
                usage: { prompt: promptTokens, completion: completionTokens },
                guide: '',
                scenes: [],
                outlines: [],
                relations: [],
            };
        }

        const wantedIds = Array.isArray(parsed?.selected_nodes)
            ? parsed.selected_nodes.map((rawId) => String(rawId || '').replace(/^(?:node_id=|node:)/i, '').split('|')[0].trim()).filter(Boolean)
            : [];
        const finalScenes = [];
        const pickedIds = new Set();
        const povTerms = pov ? expandAliases(pov) : [];
        const withPresent = (sc) => {
            const chars = sc.characters || sceneMetaMap.get(sc.node_id)?.arc_characters || [];
            const textLow = String(sc.text || '').toLowerCase();
            const charsLow = chars.map((c) => String(c || '').toLowerCase());
            const present = povTerms.length
                ? povTerms.some((term) => {
                    const low = term.toLowerCase();
                    return textLow.includes(low) || charsLow.some((c) => c.includes(low));
                })
                : null;
            return { ...sc, present };
        };
        for (const id of wantedIds) {
            if (pickedIds.has(id)) continue;
            if (readScenesMap.has(id) && finalScenes.length < maxScenes) {
                finalScenes.push(withPresent(readScenesMap.get(id)));
                pickedIds.add(id);
            }
        }
        if (!finalScenes.length && readScenesMap.size > 0) {
            for (const [id, sc] of readScenesMap.entries()) {
                if (finalScenes.length >= Math.min(3, maxScenes)) break;
                if (pickedIds.has(id)) continue;
                finalScenes.push(withPresent(sc));
                pickedIds.add(id);
            }
        }
        baseTraversal.selected_nodes = finalScenes.map((s) => s.node_id);

        const wantedArcIds = [...new Set(
            (Array.isArray(parsed?.selected_arcs) ? parsed.selected_arcs : [])
                .map((x) => String(x).trim())
                .filter(Boolean)
        )].slice(0, 10);
        const allowedOutlineArcs = wantedArcIds
            .map((aid) => visibleArcs.find((x) => x.arc.arc_id === aid))
            .filter(Boolean);
        const finalOutlines = [];
        if (allowedOutlineArcs.length) {
            const perArcBudget = Math.max(800, Math.floor(10000 / allowedOutlineArcs.length));
            for (const found of allowedOutlineArcs) {
                const scenes = found.scenes;
                const lines = [];
                let used = 0;
                const sumCap = scenes.length > 18 ? 70 : 120;
                for (let i = 0; i < scenes.length; i++) {
                    const s = scenes[i];
                    const sum = String(s.summary || '').replace(/\s+/g, ' ').trim();
                    const shortSum = sum.length > sumCap ? sum.slice(0, sumCap) + '…' : sum;
                    const line = `  - [${s.node_id}] 《${s.title}》${shortSum ? `: ${shortSum}` : ''}`;
                    if (used + line.length > perArcBudget && lines.length >= 3) {
                        lines.push(`  …（本卷共 ${scenes.length} 幕，后续 ${scenes.length - i} 幕从略）`);
                        break;
                    }
                    lines.push(line);
                    used += line.length + 1;
                }
                finalOutlines.push({
                    arc_id: found.arc.arc_id,
                    title: found.arc.title,
                    category: found.arc.category || '',
                    description: found.arc.description || '',
                    scene_count: scenes.length,
                    outline_text: lines.join('\n'),
                });
            }
        }

        // Do not inject unparsed raw LLM prose as a verified guide when JSON parsing fails.
        const guide = parsed && typeof parsed.guide === 'string' ? parsed.guide.trim() : '';
        let savedMemory = null;
        const forcedFinal = steps.some((s) => s.kind === 'final_forced');
        if (finalScenes.length > 0 && payload.disableMemoryWrite !== true) {
            try {
                const candidate = deriveLibrarianNoteInBrowser({
                    parsedMemoryNote: parsed?.memory_note,
                    guide,
                    scenes: finalScenes,
                    outlines: finalOutlines.map((o) => ({ ...o, order: arcMap.get(o.arc_id)?.order ?? null })),
                    forcedFinal,
                });
                if (candidate) {
                    const usedMatchedIds = matchedNotes
                        .filter((n) => (n.refs || []).some((r) => readNodesSet.has(r.node_id)))
                        .map((n) => n.id);
                    const memRes = recordLibrarianNoteInBrowser(librarianNotes, candidate, {
                        matchedIds: usedMatchedIds,
                    });
                    librarianNotes = memRes.notes;
                    pack.librarianMemory = librarianNotes;
                    savedMemory = memRes.saved;
                    persistLibrarianMemory(corpusId, librarianNotes).catch(() => {});
                }
            } catch (_) {}
        }
        return {
            ok: true,
            corpus_id: corpusId,
            corpus_name: corpusConfig.name,
            max_order: maxOrder,
            skip: !finalScenes.length && !finalOutlines.length && !guide,
            reason: !finalScenes.length && !finalOutlines.length && !guide ? '无命中片段' : '',
            took_ms,
            turns: finalTurn,
            trace,
            steps,
            traversal: baseTraversal,
            prompts: basePrompts,
            raw_answer: rawAnswer,
            usage: { prompt: promptTokens, completion: completionTokens },
            timeline_note: parsed?.timeline_note || '',
            guide,
            scenes: finalScenes,
            outlines: finalOutlines,
            relations: [],
            librarian_memory: {
                matched: matchedNotes.map((n) => ({ id: n.id, topic: n.topic, hits: n.hits, score: n._score })),
                saved: savedMemory,
            },
        };
    }

    return {
        id: corpusId,
        name: corpusConfig.name,
        config: corpusConfig,
        stats,
        categories,
        seriesList,
        toneTags,
        getTreeIndex,
        getSceneText,
        grepScenes,
        getLibrarianMemory: () => librarianNotes,
        updateLibrarianMemory: async (actionPayload) => {
            const res = applyLibrarianMemoryActionInBrowser(librarianNotes, actionPayload);
            librarianNotes = res.notes;
            pack.librarianMemory = librarianNotes;
            await persistLibrarianMemory(corpusId, librarianNotes).catch(() => {});
            return { ok: true, corpus_id: corpusId, count: librarianNotes.length, changed: res.changed, notes: librarianNotes };
        },
        search,
    };
}

function mergeAliasGroupsInBrowser(existingGroups = [], newGroups = [], maxGroups = 60, lockedAliases = []) {
    const existingTermsLower = new Set();
    const lockedTokens = new Set();
    for (const raw of lockedAliases || []) {
        const s = String(raw || '').trim().toLowerCase();
        if (!s) continue;
        lockedTokens.add(s);
        for (const part of s.split(/[,，=]+/)) {
            const p = part.trim();
            if (p) lockedTokens.add(p);
        }
    }
    const isGroupLocked = (grp) => {
        if (!lockedTokens.size || !Array.isArray(grp)) return false;
        const joined = grp.map((t) => String(t || '').trim()).filter(Boolean).join(', ').toLowerCase();
        if (joined && lockedTokens.has(joined)) return true;
        return grp.some((t) => lockedTokens.has(String(t || '').trim().toLowerCase()));
    };
    const lockedMerged = [];
    const lockedTermsLower = new Set();
    const merged = [];

    const absorb = (group, isNew = false) => {
        if (!Array.isArray(group)) return;
        const seenLocal = new Set();
        const clean = [];
        for (const raw of group) {
            const term = String(raw || '').trim();
            if (!term) continue;
            const low = term.toLowerCase();
            if (isNew && term.length < 2 && !existingTermsLower.has(low)) continue;
            if (seenLocal.has(low)) continue;
            seenLocal.add(low);
            clean.push(term);
        }
        if (clean.length < 2) return;
        if (!isNew && isGroupLocked(clean)) {
            lockedMerged.push(clean);
            for (const t of clean) {
                existingTermsLower.add(t.toLowerCase());
                lockedTermsLower.add(t.toLowerCase());
            }
            return;
        }
        if (isNew && clean.some((t) => lockedTermsLower.has(t.toLowerCase()))) return;
        if (!isNew) {
            for (const t of clean) existingTermsLower.add(t.toLowerCase());
        }
        const cleanLower = new Set(clean.map((t) => t.toLowerCase()));
        const hitIndices = [];
        for (let idx = 0; idx < merged.length; idx++) {
            if (merged[idx].some((t) => cleanLower.has(t.toLowerCase()))) {
                hitIndices.push(idx);
            }
        }
        if (!hitIndices.length) {
            merged.push(clean);
            return;
        }
        const primary = hitIndices[0];
        const combined = [];
        const combinedLower = new Set();
        for (const idx of hitIndices) {
            for (const t of merged[idx]) {
                if (!combinedLower.has(t.toLowerCase())) {
                    combinedLower.add(t.toLowerCase());
                    combined.push(t);
                }
            }
        }
        for (const t of clean) {
            if (!combinedLower.has(t.toLowerCase())) {
                combinedLower.add(t.toLowerCase());
                combined.push(t);
            }
        }
        merged[primary] = combined;
        for (let i = hitIndices.length - 1; i >= 1; i--) {
            merged.splice(hitIndices[i], 1);
        }
    };

    for (const g of existingGroups) absorb(g, false);
    for (const g of newGroups) absorb(g, true);
    return [...lockedMerged, ...merged].slice(0, Math.max(maxGroups, lockedMerged.length));
}

function mergeGlossaryInBrowser(existingList = [], newList = [], maxItems = 40, lockedGlossary = []) {
    const headOf = (item) => {
        for (const sep of ['：', ':']) {
            const pos = item.indexOf(sep);
            if (pos > 0) {
                const h = item.slice(0, pos).trim().replace(/^-+\s*/, '').toLowerCase();
                if (h) return h;
            }
        }
        return item.trim().replace(/^-+\s*/, '').toLowerCase();
    };
    const lockedSet = new Set();
    for (const raw of lockedGlossary || []) {
        const s = String(raw || '').trim();
        if (!s) continue;
        lockedSet.add(s.toLowerCase());
        lockedSet.add(headOf(s));
    }
    const isLocked = (item) => lockedSet.has(item.toLowerCase()) || lockedSet.has(headOf(item));
    const out = [];
    const headToIdx = new Map();
    const seenFull = new Set();
    const lockedHeads = new Set();
    for (const raw of existingList || []) {
        const item = String(raw || '').trim();
        if (!item) continue;
        const h = headOf(item);
        const full = item.toLowerCase();
        if (seenFull.has(full)) continue;
        const itemLocked = isLocked(item);
        if (itemLocked) lockedHeads.add(h);
        if (headToIdx.has(h)) {
            const idx = headToIdx.get(h);
            if (!lockedHeads.has(h) && item.length > out[idx].length && item.length <= 240) {
                out[idx] = item;
                seenFull.add(full);
            }
            continue;
        }
        headToIdx.set(h, out.length);
        seenFull.add(full);
        out.push(item);
    }
    for (const raw of newList || []) {
        const item = String(raw || '').trim();
        if (!item || item.length > 240) continue;
        const h = headOf(item);
        const full = item.toLowerCase();
        if (seenFull.has(full) || lockedHeads.has(h) || lockedSet.has(full)) continue;
        if (headToIdx.has(h)) {
            const idx = headToIdx.get(h);
            if (item.length > out[idx].length) {
                out[idx] = item;
                seenFull.add(full);
            }
            continue;
        }
        if (out.length >= maxItems) break;
        headToIdx.set(h, out.length);
        seenFull.add(full);
        out.push(item);
    }
    return out.slice(0, Math.max(maxItems, lockedHeads.size));
}

function buildSeriesDigestInBrowser(serArcs, maxSamples = 80, maxChars = 6500) {
    let sampled = serArcs;
    if (serArcs.length > maxSamples) {
        const idxs = new Set();
        for (let i = 0; i < maxSamples; i++) {
            idxs.add(Math.floor((i * (serArcs.length - 1)) / (maxSamples - 1)));
        }
        sampled = [...idxs].map((i) => serArcs[i]);
    }
    const lines = [];
    let used = 0;
    for (const a of sampled) {
        const ordTag = a.order != null ? `第${a.order}章 ` : '';
        const desc = String(a.description || '').replace(/\s+/g, ' ').trim().slice(0, 65);
        const line = `- ${ordTag}${a.title || ''}: ${desc}`;
        if (used + line.length + 1 > maxChars && lines.length) break;
        lines.push(line);
        used += line.length + 1;
    }
    const freq = new Map();
    for (const a of serArcs) {
        for (const ch of a.characters || []) {
            const cs = String(ch || '').trim();
            if (cs) freq.set(cs, (freq.get(cs) || 0) + 1);
        }
    }
    const topChars = [...freq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map((x) => x[0]);
    return { digestText: lines.join('\n'), topChars };
}

function sleepWithSignal(ms, signal) {
    if (signal?.aborted) {
        return Promise.reject(new Error('用户已暂停/终止 LLM 建库'));
    }
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            if (signal) signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            clearTimeout(timer);
            cleanup();
            reject(new Error('用户已暂停/终止 LLM 建库'));
        };
        const timer = setTimeout(() => {
            cleanup();
            resolve();
        }, Math.max(0, ms));
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

// ---- Streaming chat-completions client (kept in sync with src/llm_stream.js) ----
/**
 * POST an OpenAI-compatible /chat/completions request and always return the
 * non-stream response shape `{ choices: [{ message, finish_reason }], usage }`.
 *
 * stream=true (default): sends `stream: true` and assembles SSE deltas (content,
 * reasoning_content, tool_calls whose arguments arrive in fragments) back into one
 * message, so callers never see the difference. The timeout is an idle timeout
 * (no bytes for idleMs), so long reasoning is never cut off mid-thought.
 * If the endpoint ignores `stream` and answers with plain JSON, that is accepted.
 * If it rejects streaming (HTTP 400/404/415/422), the call is retried once without it.
 *
 * Errors carry `.status` (HTTP code) and `.retryAfterMs` when the server sent Retry-After.
 */
async function postChatCompletion({ url, key, body, stream = true, idleMs = 90000, totalMs = 60000, signal = null, onDelta = null }) {
    const effectiveTotalMs = Number(totalMs) > 0 ? Number(totalMs) : 60000;
    const attemptOnce = async (useStream) => {
        const ctrl = new AbortController();
        let timedOut = '';
        let timer = null;
        const arm = (ms, why) => {
            if (timer) clearTimeout(timer);
            if (ms > 0) {
                timer = setTimeout(() => {
                    timedOut = why;
                    ctrl.abort();
                }, ms);
            }
        };
        const onOuterAbort = () => ctrl.abort();
        if (signal) {
            if (signal.aborted) ctrl.abort();
            else signal.addEventListener('abort', onOuterAbort, { once: true });
        }
        const reqBody = { ...body };
        if (useStream) {
            reqBody.stream = true;
            reqBody.stream_options = { include_usage: true };
        }
        const idleWhy = `流式响应超过 ${Math.round(idleMs / 1000)} 秒没有收到数据`;
        if (useStream) arm(idleMs, idleWhy);
        else arm(effectiveTotalMs, `请求超过 ${Math.round(effectiveTotalMs / 1000)} 秒未完成`);
        let reader = null;
        let streamDone = false;
        try {
            const resp = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: useStream ? 'text/event-stream, application/json' : 'application/json',
                    Authorization: `Bearer ${key}`,
                },
                body: JSON.stringify(reqBody),
                signal: ctrl.signal,
            });
            if (!resp.ok) {
                const errTxt = await resp.text().catch(() => '');
                const err = new Error(`HTTP ${resp.status}: ${errTxt.slice(0, 200)}`);
                err.status = resp.status;
                const ra = resp.headers && resp.headers.get ? resp.headers.get('retry-after') : null;
                if (ra) {
                    const sec = Number(ra);
                    const ts = Date.parse(ra);
                    if (Number.isFinite(sec) && sec > 0) err.retryAfterMs = Math.round(sec * 1000);
                    else if (Number.isFinite(ts)) err.retryAfterMs = Math.max(0, ts - Date.now());
                }
                throw err;
            }
            const ct = String((resp.headers && resp.headers.get && resp.headers.get('content-type')) || '');
            const plainJson = /json/i.test(ct) && !/event-stream/i.test(ct);
            if (!useStream || plainJson || !resp.body || typeof resp.body.getReader !== 'function') {
                // Endpoint ignored `stream` and answered with a normal JSON body: accept it as-is.
                return parseChatPayloadText(await resp.text());
            }
            const acc = createChatStreamAccumulator(onDelta);
            reader = resp.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let buf = '';
            for (;;) {
                const { value, done } = await reader.read();
                if (done) {
                    streamDone = true;
                    break;
                }
                arm(idleMs, idleWhy);
                buf += decoder.decode(value, { stream: true });
                let nl;
                while ((nl = buf.indexOf('\n')) >= 0) {
                    acc.feedLine(buf.slice(0, nl));
                    buf = buf.slice(nl + 1);
                }
            }
            buf += decoder.decode();
            if (buf) buf.split(/\r?\n/).forEach((l) => acc.feedLine(l));
            return acc.finish();
        } catch (err) {
            if (timedOut && !(signal && signal.aborted)) {
                const e = new Error(`LLM ${timedOut}`);
                e.name = 'TimeoutError';
                throw e;
            }
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onOuterAbort);
            if (reader) {
                if (!streamDone) {
                    try {
                        if (!ctrl.signal.aborted) ctrl.abort();
                    } catch (_) {}
                    try {
                        await reader.cancel();
                    } catch (_) {}
                }
                try {
                    reader.releaseLock();
                } catch (_) {}
            }
        }
    };
    if (!stream) return attemptOnce(false);
    try {
        return await attemptOnce(true);
    } catch (err) {
        if (err && [400, 404, 415, 422].includes(err.status)) {
            // Some relays reject `stream` / `stream_options`; fall back to a plain request once.
            return attemptOnce(false);
        }
        throw err;
    }
}

/** Parse a response body that should be JSON, tolerating an SSE body sent without the SSE content-type. */
function parseChatPayloadText(txt) {
    const s = String(txt || '');
    try {
        return JSON.parse(s);
    } catch (_) {
        if (/^\s*data:/m.test(s)) {
            const acc = createChatStreamAccumulator(null);
            s.split(/\r?\n/).forEach((l) => acc.feedLine(l));
            return acc.finish();
        }
        throw new Error(`LLM 返回无法解析：${s.slice(0, 160)}`);
    }
}

/** Accumulate OpenAI-style SSE chunks into a single non-stream chat completion. */
function createChatStreamAccumulator(onDelta) {
    let content = '';
    let reasoning = '';
    let finishReason = null;
    let usage = null;
    let role = 'assistant';
    let sawChoice = false;
    let plain = '';
    const tools = [];
    const emit = (kind, text) => {
        if (typeof onDelta !== 'function') return;
        try {
            onDelta({
                kind,
                text,
                contentChars: content.length,
                reasoningChars: reasoning.length,
                toolNames: tools.filter(Boolean).map((t) => t.function.name),
            });
        } catch (_) {}
    };
    return {
        feedLine(rawLine) {
            const line = String(rawLine || '').replace(/\r$/, '');
            if (!line.startsWith('data:')) {
                // Not SSE: keep it, in case the whole body is a plain JSON object.
                if (line.trim() && !line.startsWith(':') && !/^(event|id|retry):/.test(line)) plain += line + '\n';
                return;
            }
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') return;
            let j;
            try {
                j = JSON.parse(data);
            } catch (_) {
                return;
            }
            if (j && j.error) {
                const m = typeof j.error === 'string' ? j.error : j.error.message || JSON.stringify(j.error);
                throw new Error(`LLM 流式错误：${String(m).slice(0, 200)}`);
            }
            if (j && j.usage) usage = j.usage;
            const ch = j && Array.isArray(j.choices) ? j.choices[0] : null;
            if (!ch) return;
            sawChoice = true;
            if (ch.finish_reason) finishReason = ch.finish_reason;
            const d = ch.delta || ch.message || {};
            if (d.role) role = d.role;
            if (typeof d.content === 'string' && d.content) {
                content += d.content;
                emit('content', d.content);
            }
            const r =
                typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
            if (r) {
                reasoning += r;
                emit('reasoning', r);
            }
            if (Array.isArray(d.tool_calls)) {
                for (const tc of d.tool_calls) {
                    if (!tc) continue;
                    let idx = Number.isInteger(tc.index) ? tc.index : -1;
                    if (idx < 0) {
                        // Some relays omit `index`: a new id or new function name starts a new call, otherwise append to the last one.
                        const last = tools.length - 1;
                        const newId = tc.id && tools[last]?.id && tools[last].id !== tc.id;
                        const newFn = !tc.id && tc.function?.name && tools[last]?.function?.name;
                        idx = last < 0 || newId || newFn ? tools.length : last;
                    }
                    const slot = tools[idx] || (tools[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } });
                    if (tc.id) slot.id = tc.id;
                    if (tc.type) slot.type = tc.type;
                    const fn = tc.function || {};
                    if (fn.name && !slot.function.name) {
                        slot.function.name = fn.name;
                        emit('tool', fn.name);
                    }
                    if (typeof fn.arguments === 'string') slot.function.arguments += fn.arguments;
                    else if (fn.arguments && typeof fn.arguments === 'object') slot.function.arguments = JSON.stringify(fn.arguments);
                }
            }
        },
        finish() {
            if (!sawChoice && plain.trim()) return parseChatPayloadText(plain);
            if (!sawChoice) throw new Error('LLM 流式响应为空');
            const calls = tools.filter(Boolean).map((t, i) => ({ ...t, id: t.id || `call_${i}` }));
            const message = { role, content: content || (calls.length ? null : '') };
            if (reasoning) message.reasoning_content = reasoning;
            if (calls.length) message.tool_calls = calls;
            return { choices: [{ index: 0, message, finish_reason: finishReason }], usage };
        },
    };
}

const BUILD_LOCK_PREFIX = 'lorecodex_build_lock_';
const BUILD_LOCK_TTL_MS = 25000;
const BUILD_LOCK_HEARTBEAT_MS = 5000;

export function getCorpusBuildLock(corpusId) {
    const cid = String(corpusId || '').trim();
    if (!cid) return null;
    try {
        const ls = globalThis?.localStorage;
        if (!ls) return null;
        const raw = ls.getItem(`${BUILD_LOCK_PREFIX}${cid}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !parsed.token) return null;
        if (Date.now() - Number(parsed.heartbeatAt || 0) > BUILD_LOCK_TTL_MS) {
            ls.removeItem(`${BUILD_LOCK_PREFIX}${cid}`);
            return null;
        }
        return parsed;
    } catch (_) {
        return null;
    }
}

export function acquireCorpusBuildLock(corpusId, ownerLabel = '当前窗口') {
    const cid = String(corpusId || '').trim() || 'default';
    const token = `lock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let ls = null;
    try {
        ls = globalThis?.localStorage || null;
    } catch (_) {
        ls = null;
    }
    if (!ls) {
        return { ok: true, token, release() {} };
    }
    const key = `${BUILD_LOCK_PREFIX}${cid}`;
    const existing = getCorpusBuildLock(cid);
    if (existing && existing.token !== token) {
        return { ok: false, holder: existing };
    }
    const writeLock = () => {
        try {
            ls.setItem(key, JSON.stringify({
                token,
                owner: String(ownerLabel || '当前窗口'),
                heartbeatAt: Date.now(),
            }));
        } catch (_) {}
    };
    writeLock();
    const hbTimer = setInterval(() => {
        try {
            const curRaw = ls.getItem(key);
            if (curRaw) {
                const cur = JSON.parse(curRaw);
                if (cur?.token && cur.token !== token) return;
            }
            writeLock();
        } catch (_) {}
    }, BUILD_LOCK_HEARTBEAT_MS);
    if (typeof hbTimer?.unref === 'function') {
        hbTimer.unref();
    }
    let released = false;
    return {
        ok: true,
        token,
        release() {
            if (released) return;
            released = true;
            clearInterval(hbTimer);
            try {
                const curRaw = ls.getItem(key);
                if (curRaw) {
                    const cur = JSON.parse(curRaw);
                    if (cur?.token === token) {
                        ls.removeItem(key);
                    }
                }
            } catch (_) {}
        },
    };
}

async function callLlmJsonInBrowser(apiCfg, prompt, signal, retries = 3, rateGate = null) {
    const cleanBase = String(apiCfg.chatBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|models)$/i, '')
        .replace(/\/+$/, '');
    const model = String(apiCfg.chatModel || 'deepseek-chat').trim();
    const mt = Number(apiCfg.maxTokens);
    const rawTemp = apiCfg.temperature;
    const hasTemp = rawTemp !== undefined && rawTemp !== null && rawTemp !== '' && Number.isFinite(Number(rawTemp));
    const re = String(apiCfg.reasoningEffort || apiCfg.reasoning_effort || '').trim().toLowerCase();
    let lastErr = null;
    let maxAttempts = Math.max(1, Number(retries) || 3);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted) throw new Error('用户已暂停/终止 LLM 建库');
        if (rateGate) {
            const coolMs = rateGate.untilMs - Date.now();
            if (coolMs > 0) await sleepWithSignal(coolMs, signal);
            if (rateGate.gapMs > 0) await sleepWithSignal(rateGate.gapMs, signal);
        }
        const body = {
            model,
            messages: [{ role: 'user', content: prompt }],
        };
        if (hasTemp) body.temperature = Number(rawTemp);
        if (re) body.reasoning_effort = re;
        if (Number.isFinite(mt) && mt > 0) body.max_tokens = Math.floor(mt);
        let suggestedWaitMs = 0;
        try {
            let data;
            try {
                data = await postChatCompletion({
                    url: `${cleanBase}/chat/completions`,
                    key: apiCfg.chatKey,
                    body,
                    stream: apiCfg.llmStream !== false,
                    idleMs: 90000,
                    signal,
                });
            } catch (httpErr) {
                if (httpErr && httpErr.status === 429) {
                    maxAttempts = Math.max(maxAttempts, 5);
                    const ra = httpErr.retryAfterMs ? Math.min(30000, Math.max(1000, httpErr.retryAfterMs)) : 0;
                    suggestedWaitMs = ra || Math.min(30000, 2000 * (2 ** attempt) + Math.floor(Math.random() * 500));
                    if (rateGate) {
                        rateGate.untilMs = Math.max(rateGate.untilMs, Date.now() + suggestedWaitMs);
                        rateGate.gapMs = Math.min(2000, Math.max(250, (rateGate.gapMs || 150) * 2));
                    }
                }
                throw httpErr && httpErr.status ? new Error(httpErr.message.slice(0, 146)) : httpErr;
            }
            if (rateGate && rateGate.gapMs > 0) {
                rateGate.gapMs = Math.floor(rateGate.gapMs * 0.5);
            }
            const txt = data?.choices?.[0]?.message?.content || '';
            const parsed = extractJsonObject(txt);
            if (!parsed || typeof parsed !== 'object') {
                throw new Error('LLM 未返回有效 JSON');
            }
            return parsed;
        } catch (err) {
            if (signal?.aborted) throw new Error('用户已暂停/终止 LLM 建库');
            lastErr = err;
            if (attempt + 1 < maxAttempts) {
                const waitMs = suggestedWaitMs || 1000 * (attempt + 1);
                await sleepWithSignal(waitMs, signal);
            }
        }
    }
    throw lastErr || new Error('LLM 请求失败');
}

function preserveExistingArcLlmFlags(existingPack) {
    const oldIndex = existingPack?.indexData;
    const oldArcs = Array.isArray(oldIndex?.arcs) ? oldIndex.arcs : [];
    if (!oldArcs.length) return [];
    return oldArcs.map((arc) => {
        if (!arc || typeof arc !== 'object') return arc;
        if (!isArcLlmDone(arc, oldIndex)) return arc;
        const scenes = Array.isArray(arc.scenes)
            ? arc.scenes.map((sc) => (sc && typeof sc === 'object' && sc._llm_done === undefined ? { ...sc, _llm_done: true } : sc))
            : arc.scenes;
        return { ...arc, _llm_done: true, scenes };
    });
}

export function isArcLlmDone(arc, indexData) {
    if (!arc) return false;
    if (arc._llm_done === true) return true;
    if (arc._llm_done === false) return false;
    const stats = indexData?.stats || {};
    if (stats.llm_arcs === 0 && stats.llm_scenes === 0) return false;
    if (typeof stats.llm_arcs === 'number' && stats.llm_arcs < (indexData?.arcs?.length || 0)) {
        return false;
    }
    return Boolean(String(arc.description || '').trim());
}

/**
 * Format duration in milliseconds to compact human-readable Chinese text.
 */
export function formatDurationZh(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) < 0) {
        return '计算中...';
    }
    const n = Number(ms);
    if (n <= 0) return '0秒';
    if (n < 1000) return '<1秒';
    const totalSec = Math.round(n / 1000);
    if (totalSec < 60) return `${totalSec}秒`;
    const totalMin = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    if (totalMin < 60) {
        return sec === 0 ? `${totalMin}分钟` : `${totalMin}分${String(sec).padStart(2, '0')}秒`;
    }
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins === 0 ? `${hours}小时` : `${hours}小时${String(mins).padStart(2, '0')}分`;
}

/**
 * Compute exact pending LLM call workload and pre-run estimated duration range for a pack.
 */
export function estimateBrowserLlmUpgradePlan(pack, opts = {}) {
    if (!pack || !pack.indexData) {
        return {
            targetArcs: [],
            totalArcs: 0,
            totalScenes: 0,
            arcSummaryCalls: 0,
            phase1Calls: 0,
            totalSeriesMeta: 0,
            totalCalls: 0,
            workers: 8,
            effectiveWorkers: 1,
            estMinMs: 0,
            estMaxMs: 0,
        };
    }
    const seriesFilter = String(opts.series || '').trim();
    const limitArcs = Number(opts.limitArcs) > 0 ? Math.floor(Number(opts.limitArcs)) : 0;
    const workers = Math.min(Math.max(Number(opts.workers) || 8, 1), 24);
    const force = Boolean(opts.force);
    const skipMeta = Boolean(opts.skipMeta);

    const allArcs = pack.indexData.arcs || [];
    const textsData = pack.textsData || {};
    let targetArcs = allArcs.filter((a) => !seriesFilter || String(a.series || a.category || '').trim() === seriesFilter);
    if (!force) {
        targetArcs = targetArcs.filter((a) => !isArcLlmDone(a, pack.indexData));
    }
    if (limitArcs > 0) {
        targetArcs = targetArcs.slice(0, limitArcs);
    }

    let totalScenes = 0;
    let arcSummaryCalls = 0;
    const touchedSeries = new Set();

    for (const arc of targetArcs) {
        const scenes = arc.scenes || [];
        const arcAlreadyDone = isArcLlmDone(arc, pack.indexData);
        for (const sc of scenes) {
            if (!force && (sc._llm_done || arcAlreadyDone) && sc.summary) continue;
            const rawText = String(textsData[sc.node_id]?.text || '');
            if (!rawText.trim()) continue;
            totalScenes += 1;
        }
        if (scenes.length > 1) {
            arcSummaryCalls += 1;
        }
        touchedSeries.add(String(arc.series || arc.category || '正文卷').trim());
    }

    const totalSeriesMeta = skipMeta ? 0 : touchedSeries.size;
    const phase1Calls = totalScenes + arcSummaryCalls;
    const totalCalls = phase1Calls + totalSeriesMeta;
    const effectiveWorkers = Math.min(workers, Math.max(1, phase1Calls || targetArcs.length));
    const estMinMs = totalCalls > 0 ? Math.round((phase1Calls / effectiveWorkers + totalSeriesMeta) * 2500) : 0;
    const estMaxMs = totalCalls > 0 ? Math.round((phase1Calls / effectiveWorkers + totalSeriesMeta) * 8000) : 0;

    return {
        targetArcs,
        totalArcs: targetArcs.length,
        totalScenes,
        arcSummaryCalls,
        phase1Calls,
        totalSeriesMeta,
        totalCalls,
        workers,
        effectiveWorkers,
        estMinMs,
        estMaxMs,
    };
}

/**
 * In-Browser LLM Corpus Directory Builder & In-Place Upgrader (100% parity with build_novel.py --upgrade)
 * Uses global scene-level pool (Phase 1A) + multi-scene arc summary pool (Phase 1B) + series synthesis (Phase 2).
 */
export async function upgradeBrowserCorpusWithLLM(pack, apiCfg, opts = {}) {
    if (!apiCfg?.chatBase || !apiCfg?.chatKey) {
        throw new Error('请先在下方「旁路推理 Agent 模型配置」填写 API Base URL 与 API Key');
    }
    const bookName = pack.config?.name || pack.indexData?.corpus_name || pack.id;
    const workers = Math.min(Math.max(Number(opts.workers) || 8, 1), 24);
    const force = Boolean(opts.force);
    const skipMeta = Boolean(opts.skipMeta);
    const signal = opts.signal || null;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
    const onSave = typeof opts.onSave === 'function' ? opts.onSave : null;

    const allArcs = pack.indexData?.arcs || [];
    const textsData = pack.textsData || {};
    const plan = estimateBrowserLlmUpgradePlan(pack, {
        series: opts.series || '',
        limitArcs: opts.limitArcs || 0,
        workers,
        force,
        skipMeta,
    });
    const targetArcs = plan.targetArcs;
    const totalTargetArcs = plan.totalArcs;

    if (!totalTargetArcs) {
        return {
            upgradedArcs: 0,
            upgradedScenes: 0,
            synthesizedSeries: 0,
            relationsCount: (pack.graphData || []).length,
            elapsedMs: 0,
            message: '所选范围内的章节均已完成 LLM 目录构建（如需重跑请勾选强制重跑）',
        };
    }

    const startedAtMs = Date.now();
    let phase2StartedAtMs = null;
    let completedArcs = 0;
    let upgradedScenes = 0;
    let doneCalls = 0;
    let donePhase1Calls = 0;
    let doneScenes = 0;
    let doneSeries = 0;
    let totalCallMs = 0;
    let phase1CallMs = 0;
    let phase2CallMs = 0;
    let phase2DoneCalls = 0;
    let unsavedCounter = 0;

    const runAbortCtrl = new AbortController();
    const runSignal = runAbortCtrl.signal;
    const onExternalAbort = () => runAbortCtrl.abort();
    if (signal) {
        if (signal.aborted) {
            runAbortCtrl.abort();
        } else {
            signal.addEventListener('abort', onExternalAbort, { once: true });
        }
    }
    let firstFatalErr = null;
    let saveInFlight = null;
    let savePending = false;

    const buildProgressPayload = (extra = {}) => {
        const now = Date.now();
        const elapsedMs = Math.max(0, now - startedAtMs);
        const phase = extra.phase || 'arcs';
        const event = extra.event || 'arc';
        const isDone = event === 'done' || phase === 'done';
        const totalCallsSafe = Math.max(1, plan.totalCalls);
        const rawPct = (doneCalls / totalCallsSafe) * 100;
        const percent = isDone
            ? 100
            : Number(Math.min(99.9, Math.max(0, rawPct)).toFixed(1));
        const avgCallMs = doneCalls > 0 ? Math.round(totalCallMs / doneCalls) : null;

        let etaMs = null;
        if (isDone) {
            etaMs = 0;
        } else if (doneCalls > 0) {
            const remPhase1 = Math.max(0, plan.phase1Calls - donePhase1Calls);
            const remPhase2 = Math.max(0, plan.totalSeriesMeta - doneSeries);
            const curWorkers = Math.max(1, Math.min(plan.effectiveWorkers, Math.max(1, remPhase1)));

            let remP1Ms = 0;
            if (remPhase1 > 0) {
                const p1Avg = donePhase1Calls > 0 ? phase1CallMs / donePhase1Calls : (avgCallMs || 5000);
                if (donePhase1Calls < plan.effectiveWorkers) {
                    remP1Ms = remPhase1 * (p1Avg / curWorkers);
                } else {
                    const wallEnd = phase2StartedAtMs ?? now;
                    const wallP1Ms = Math.max(1, wallEnd - startedAtMs);
                    const wallPerCall = wallP1Ms / donePhase1Calls;
                    const tailFactor = Math.min(plan.effectiveWorkers / curWorkers, 2.5);
                    remP1Ms = remPhase1 * wallPerCall * tailFactor;
                }
            }

            let remP2Ms = 0;
            if (remPhase2 > 0) {
                const p2Avg = phase2DoneCalls > 0 ? phase2CallMs / phase2DoneCalls : (avgCallMs || 5000);
                remP2Ms = remPhase2 * p2Avg;
            }
            etaMs = Math.max(0, Math.round(remP1Ms + remP2Ms));
        }

        const total = phase === 'series_meta' ? plan.totalSeriesMeta : totalTargetArcs;
        const done = phase === 'series_meta' ? doneSeries : completedArcs;

        return {
            phase,
            event,
            done,
            total,
            arcTitle: extra.arcTitle || '',
            series: extra.series || '',
            arcCompleted: Boolean(extra.arcCompleted),
            doneArcs: completedArcs,
            totalArcs: totalTargetArcs,
            doneScenes,
            totalScenes: plan.totalScenes,
            doneCalls,
            totalCalls: plan.totalCalls,
            doneSeries,
            totalSeries: plan.totalSeriesMeta,
            workers: plan.effectiveWorkers,
            percent,
            elapsedMs,
            etaMs,
            avgCallMs,
            estMinMs: plan.estMinMs,
            estMaxMs: plan.estMaxMs,
            startedAtMs,
            sceneTitle: extra.sceneTitle || '',
            sceneIdx: extra.sceneIdx || 0,
            sceneCount: extra.sceneCount || 0,
        };
    };

    const recomputeStats = () => {
        let llmScenesCount = 0;
        let llmArcsCount = 0;
        for (const a of allArcs) {
            const arcDone = isArcLlmDone(a, pack.indexData);
            if (arcDone) llmArcsCount += 1;
            for (const sc of a.scenes || []) {
                if (sc._llm_done || arcDone) llmScenesCount += 1;
            }
        }
        pack.indexData.stats = {
            ...(pack.indexData.stats || {}),
            arcs: allArcs.length,
            scenes: allArcs.reduce((acc, x) => acc + (x.scenes || []).length, 0),
            llm_arcs: llmArcsCount,
            llm_scenes: llmScenesCount,
        };
    };

    const persistStatsAndCheckpoint = async (forceSave = false) => {
        if (!forceSave && unsavedCounter < Math.max(4, workers)) {
            return;
        }
        if (!onSave) {
            recomputeStats();
            unsavedCounter = 0;
            return;
        }
        if (saveInFlight) {
            savePending = true;
            if (forceSave) {
                await saveInFlight;
            }
            return;
        }
        saveInFlight = (async () => {
            try {
                do {
                    savePending = false;
                    unsavedCounter = 0;
                    recomputeStats();
                    await onSave(pack);
                } while (savePending);
            } finally {
                saveInFlight = null;
            }
        })();
        await saveInFlight;
    };

    const finalizeSingleSceneArc = (arc) => {
        const scenes = arc.scenes || [];
        if (scenes.length !== 1 || scenes[0]._llm_done !== true) return false;
        const sc = scenes[0];
        arc.description = sc.summary || arc.description;
        if (sc._chars?.length) arc.characters = sc._chars.slice(0, 8);
        arc.tone_tags = normalizeToneTags(sc.tone_tags, arc.tone_tags);
        arc.key_items = sc.title ? [sc.title] : [];
        arc._llm_done = true;
        delete sc._chars;
        completedArcs += 1;
        return true;
    };

    // Pre-collect global scene tasks & pre-ready arcs (supports resume where leaves finished earlier)
    const sceneTasks = [];
    const arcPendingScenes = new Map();
    const readyMultiArcs = [];
    let preReadyFinalized = 0;

    for (const arc of targetArcs) {
        const scenes = arc.scenes || [];
        const arcAlreadyDone = isArcLlmDone(arc, pack.indexData);
        let pendingForArc = 0;
        for (let i = 0; i < scenes.length; i++) {
            const sc = scenes[i];
            if (!force && (sc._llm_done || arcAlreadyDone) && sc.summary) continue;
            const rawText = String(textsData[sc.node_id]?.text || '');
            if (!rawText.trim()) continue;
            pendingForArc += 1;
            sceneTasks.push({ arc, sc, scIdx: i, sceneCount: scenes.length });
        }
        arcPendingScenes.set(arc.arc_id, pendingForArc);
        if (pendingForArc === 0) {
            if (scenes.length === 1) {
                if (finalizeSingleSceneArc(arc)) preReadyFinalized += 1;
            } else if (scenes.length > 1 && scenes.every((s) => s._llm_done === true)) {
                readyMultiArcs.push(arc);
            }
        }
    }

    onProgress(
        buildProgressPayload({
            phase: 'arcs',
            event: 'start',
            arcTitle: targetArcs[0]?.title || '',
            series: targetArcs[0]?.series || '',
        })
    );

    let synthesizedSeries = 0;
    const rateGate = { untilMs: 0, gapMs: 0 };

    try {
        // Phase 1A: Global concurrent scene indexing pool across all chapters & scenes
        if (sceneTasks.length > 0) {
            let sCursor = 0;
            const leafWorkerCount = Math.min(workers, sceneTasks.length);
            const leafLoops = Array.from({ length: leafWorkerCount }, async () => {
                try {
                    while (sCursor < sceneTasks.length) {
                        if (runSignal.aborted) break;
                        const taskIdx = sCursor++;
                        const { arc, sc, scIdx, sceneCount } = sceneTasks[taskIdx];
                        const rawText = String(textsData[sc.node_id]?.text || '').slice(0, 7000);
                        const leafPrompt =
                            `你是《${bookName}》文本目录索引员。请为下面这段完整场景生成检索索引（注意把人称代词消解为具体人名）：\n` +
                            `1. title: 6-14字场景标题，概括地点/人物或核心事件；\n` +
                            `2. summary: 2句话（70-140字），保留人名、化名/外号、专有名词、重要物品、数字和事件转折；若角色在对话中回忆或提及往事、身世、救援、小队组建等过往经历，必须明确记录“回忆当年/提及某人某事”等线索；\n` +
                            `3. characters: 本幕直接出场或对话中明确提及的关键/过往人物数组（最多6人）；\n` +
                            `4. tone_tags: 仅能从 [${ALLOWED_TONE_TAGS.join(', ')}] 中严格挑选 1-2 个，严禁自造、改写或拆分标签。\n` +
                            `只输出严格 JSON：{"title":"...","summary":"...","characters":[],"tone_tags":[]}\n\n` +
                            `所属篇章：${arc.series || ''} / ${arc.title}\n正文：\n${rawText}`;
                        const tCall = Date.now();
                        const parsed = await callLlmJsonInBrowser(apiCfg, leafPrompt, runSignal, 3, rateGate);
                        if (runSignal.aborted) break;
                        const dt = Math.max(1, Date.now() - tCall);
                        sc.title = String(parsed.title || '').trim() || sc.title || `${arc.title}·片段`;
                        sc.summary = String(parsed.summary || '').trim() || sc.summary;
                        sc.tone_tags = normalizeToneTags(parsed.tone_tags, sc.tone_tags);
                        sc._chars = Array.isArray(parsed.characters)
                            ? parsed.characters.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
                            : [];
                        sc._llm_done = true;
                        upgradedScenes += 1;
                        doneScenes += 1;
                        doneCalls += 1;
                        donePhase1Calls += 1;
                        unsavedCounter += 1;
                        totalCallMs += dt;
                        phase1CallMs += dt;

                        const remForArc = (arcPendingScenes.get(arc.arc_id) || 1) - 1;
                        arcPendingScenes.set(arc.arc_id, remForArc);

                        if (remForArc === 0) {
                            if ((arc.scenes || []).length <= 1) {
                                finalizeSingleSceneArc(arc);
                                void persistStatsAndCheckpoint(false).catch(() => {});
                                onProgress(
                                    buildProgressPayload({
                                        phase: 'arcs',
                                        event: 'arc',
                                        arcCompleted: true,
                                        arcTitle: arc.title,
                                        series: arc.series || '',
                                        sceneTitle: sc.title,
                                        sceneIdx: scIdx + 1,
                                        sceneCount,
                                    })
                                );
                                continue;
                            }
                            readyMultiArcs.push(arc);
                        }

                        if (unsavedCounter >= Math.max(8, workers)) {
                            await persistStatsAndCheckpoint(true);
                        }
                        onProgress(
                            buildProgressPayload({
                                phase: 'arcs',
                                event: 'scene',
                                arcTitle: arc.title,
                                series: arc.series || '',
                                sceneTitle: sc.title,
                                sceneIdx: scIdx + 1,
                                sceneCount,
                            })
                        );
                    }
                } catch (err) {
                    if (!firstFatalErr && !signal?.aborted) {
                        firstFatalErr = err;
                    }
                    runAbortCtrl.abort();
                }
            });
            await Promise.allSettled(leafLoops);
            if (signal?.aborted) throw new Error('用户已暂停/终止 LLM 建库');
            if (firstFatalErr) throw firstFatalErr;
            await persistStatsAndCheckpoint(true);
        }

        if (runSignal.aborted) {
            throw new Error(signal?.aborted ? '用户已暂停/终止 LLM 建库' : (firstFatalErr?.message || 'LLM 构建已中断'));
        }

        // Phase 1B: Concurrent multi-scene arc summary synthesis (all scenes fed, no 25-scene cap)
        if (readyMultiArcs.length > 0) {
            let aCursor = 0;
            const arcWorkerCount = Math.min(workers, readyMultiArcs.length);
            const arcLoops = Array.from({ length: arcWorkerCount }, async () => {
                try {
                    while (aCursor < readyMultiArcs.length) {
                        if (runSignal.aborted) break;
                        const idx = aCursor++;
                        const arc = readyMultiArcs[idx];
                        const scenes = arc.scenes || [];
                        const scLines = scenes
                            .map((s) => `- [${s.node_id}] ${s.title}: ${s.summary}`)
                            .join('\n');
                        const arcPrompt =
                            `根据《${bookName}》篇章的子场景摘要提炼篇章总目信息：\n` +
                            `1. description: 1-2句话（60-120字）概括全章核心人物与事件，必须保留团队/势力/身份变动（如队长交接、更名、分队重组、吸纳新成员）与重要往事揭秘；\n` +
                            `2. characters: 核心出场及关键提及人物数组（最多8人）；\n` +
                            `3. tone_tags: 仅能从 [${ALLOWED_TONE_TAGS.join(', ')}] 中严格挑选 1-2 个，严禁自造、改写或拆分标签。\n` +
                            `只输出 JSON：{"description":"...","characters":[],"tone_tags":[]}\n\n` +
                            `篇章：${arc.series || ''} / ${arc.title}\n子场景：\n${scLines}`;
                        const tArc = Date.now();
                        const parsedArc = await callLlmJsonInBrowser(apiCfg, arcPrompt, runSignal, 3, rateGate);
                        if (runSignal.aborted) break;
                        const dtArc = Math.max(1, Date.now() - tArc);
                        arc.description = String(parsedArc.description || '').trim() || arc.description;
                        const chars = Array.isArray(parsedArc.characters)
                            ? parsedArc.characters.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
                            : [];
                        if (chars.length) arc.characters = chars;
                        const scToneCounts = new Map();
                        for (const sc of scenes) {
                            for (const t of normalizeToneTags(sc.tone_tags)) {
                                scToneCounts.set(t, (scToneCounts.get(t) || 0) + 1);
                            }
                        }
                        const scTopTones = [...scToneCounts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
                        arc.tone_tags = normalizeToneTags(parsedArc.tone_tags, scTopTones.length ? scTopTones : arc.tone_tags);
                        arc.key_items = scenes
                            .slice(0, 8)
                            .map((s) => s.title)
                            .filter(Boolean);
                        arc._llm_done = true;
                        for (const sc of scenes) delete sc._chars;
                        completedArcs += 1;
                        doneCalls += 1;
                        donePhase1Calls += 1;
                        unsavedCounter += 1;
                        totalCallMs += dtArc;
                        phase1CallMs += dtArc;
                        if (unsavedCounter >= Math.max(4, Math.ceil(workers / 2))) {
                            await persistStatsAndCheckpoint(true);
                        }
                        onProgress(
                            buildProgressPayload({
                                phase: 'arcs',
                                event: 'arc',
                                arcCompleted: true,
                                arcTitle: arc.title,
                                series: arc.series || '',
                            })
                        );
                    }
                } catch (err) {
                    if (!firstFatalErr && !signal?.aborted) {
                        firstFatalErr = err;
                    }
                    runAbortCtrl.abort();
                }
            });
            await Promise.allSettled(arcLoops);
            if (signal?.aborted) throw new Error('用户已暂停/终止 LLM 建库');
            if (firstFatalErr) throw firstFatalErr;
            await persistStatsAndCheckpoint(true);
        }

        if (runSignal.aborted) {
            throw new Error(signal?.aborted ? '用户已暂停/终止 LLM 建库' : (firstFatalErr?.message || 'LLM 构建已中断'));
        }

        // Phase 2: Series summary + character aliases + glossary synthesis per touched series
        if (!skipMeta) {
            phase2StartedAtMs = Date.now();
            const groupedSeries = new Map();
            for (const a of targetArcs) {
                if (!isArcLlmDone(a, pack.indexData)) continue;
                const serName = String(a.series || a.category || '正文卷').trim();
                if (!groupedSeries.has(serName)) groupedSeries.set(serName, []);
                groupedSeries.get(serName).push(a);
            }

            pack.indexData.series_summaries = pack.indexData.series_summaries || {};

            for (const [serName] of groupedSeries.entries()) {
                if (runSignal.aborted) throw new Error('用户已暂停/终止 LLM 建库');
                const fullSerArcs = allArcs.filter((a) => String(a.series || a.category || '正文卷').trim() === serName);
                const { digestText, topChars } = buildSeriesDigestInBrowser(fullSerArcs);
                onProgress(
                    buildProgressPayload({
                        phase: 'series_meta',
                        event: 'series_meta_start',
                        series: serName,
                    })
                );
                const metaPrompt =
                    `你是《${bookName}》文本资料库总编。请根据以下「${serName}」的章节脉络与高频人物表，提炼全卷级检索元数据与知识图谱：\n` +
                    `1. series_summary: 60-120字精炼概括本卷主线剧情、核心舞台与关键转折；\n` +
                    `2. aliases: 同一人物/实体的本名、化名、外号、简称对照二维数组（每组至少2项，严禁把不同人混为一组，最多25组）；\n` +
                    `3. glossary: 本卷重要势力、组织、小队编制、能力体系、核心地点或器物速查数组（每条“名称：一句话说明”，对核心小队/组织务必写全各分队或各期成员名单与更迭，如一队/二队/新老成员，最多20条）。\n` +
                    `只输出严格 JSON：{"series_summary":"60-120字概括本卷主线、核心舞台与转折","aliases":[["正式名","化名/外号/简称"]],"glossary":["重要势力/小队/组织/地点：一句话说明（写明成员或分支）"]}\n\n` +
                    `高频人物：${topChars.length ? topChars.join(', ') : '（暂无）'}\n` +
                    `章节脉络（共 ${fullSerArcs.length} 章）：\n${digestText}`;
                const tMeta = Date.now();
                try {
                    const parsedMeta = await callLlmJsonInBrowser(apiCfg, metaPrompt, runSignal, 3, rateGate);
                    const serSum = String(parsedMeta.series_summary || '').trim();
                    let seriesUpdated = false;
                    if (serSum) {
                        pack.indexData.series_summaries[serName] = serSum;
                        synthesizedSeries += 1;
                        seriesUpdated = true;
                    }
                    if (Array.isArray(parsedMeta.aliases) && parsedMeta.aliases.length) {
                        pack.config.aliases = mergeAliasGroupsInBrowser(pack.config.aliases || [], parsedMeta.aliases, 60, pack.config.locked_aliases || []);
                        seriesUpdated = true;
                    }
                    if (Array.isArray(parsedMeta.glossary) && parsedMeta.glossary.length) {
                        pack.config.glossary = mergeGlossaryInBrowser(pack.config.glossary || [], parsedMeta.glossary, 40, pack.config.locked_glossary || []);
                        seriesUpdated = true;
                    }
                    if (seriesUpdated) {
                        await persistStatsAndCheckpoint(true);
                    }
                } catch (err) {
                    if (signal?.aborted || runSignal.aborted) throw err;
                    // Non-fatal if series meta synthesis fails on a single volume
                } finally {
                    const dtMeta = Math.max(1, Date.now() - tMeta);
                    doneCalls += 1;
                    doneSeries += 1;
                    phase2DoneCalls += 1;
                    totalCallMs += dtMeta;
                    phase2CallMs += dtMeta;
                }
                onProgress(
                    buildProgressPayload({
                        phase: 'series_meta',
                        event: 'series_meta_done',
                        series: serName,
                    })
                );
            }

            await persistStatsAndCheckpoint(true);
        } else if (preReadyFinalized > 0 || completedArcs > 0 || upgradedScenes > 0) {
            await persistStatsAndCheckpoint(true);
        }
    } catch (err) {
        if (completedArcs > 0 || upgradedScenes > 0 || synthesizedSeries > 0) {
            await persistStatsAndCheckpoint(true).catch(() => {});
        }
        throw err;
    } finally {
        if (signal) {
            signal.removeEventListener('abort', onExternalAbort);
        }
    }

    onProgress(
        buildProgressPayload({
            phase: 'done',
            event: 'done',
        })
    );

    return {
        upgradedArcs: completedArcs,
        upgradedScenes,
        synthesizedSeries,
        aliasesCount: (pack.config.aliases || []).length,
        glossaryCount: (pack.config.glossary || []).length,
        relationsCount: (pack.graphData || []).length,
        elapsedMs: Math.max(0, Date.now() - startedAtMs),
    };
}
