'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createCorpusManager } = require('./corpus_manager');
const { normalizeCorpusConfig } = require('./prompt_builder');
const { filterLibrarianNotesByOrder } = require('./librarian_memory');
const { normalizeCustomHeaders, mergeRequestHeaders, resolveMaskedCustomHeaders } = require('./llm_stream');
const { detectPythonBin, writeJsonAtomic } = require('./utils');
const { loadSharedEngine } = require('./engine_bridge');

const ROOT_DIR = path.resolve(__dirname, '..');
const UI_DIR = path.resolve(ROOT_DIR, 'ui');
const UI_FILE = path.join(UI_DIR, 'index.html');
const CFG_FILE = path.join(ROOT_DIR, 'config.json');
const TMP_UPLOADS_DIR = path.join(ROOT_DIR, '.tmp-uploads');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tree-only') continue;
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a === '--host' && argv[i + 1]) out.host = String(argv[++i]);
    else if (a === '--corpora-dir' && argv[i + 1]) out.corporaDir = path.resolve(argv[++i]);
    else if (a === '--corpus' && argv[i + 1]) out.defaultCorpus = String(argv[++i]);
    else if (a === '--token' && argv[i + 1]) out.apiToken = String(argv[++i]);
  }
  return out;
}

const cli = parseArgs(process.argv);
const CORPORA_DIR = cli.corporaDir || path.resolve(process.env.CORPORA_DIR || path.join(ROOT_DIR, 'corpora'));

function parseOptionalMaxTokens(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function parseOptionalTemperature(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : null;
}

function parseOptionalReasoningEffort(val) {
  const s = String(val || '').trim().toLowerCase();
  return s || null;
}

function normalizeRetrievalMode(val) {
  return String(val || '').trim().toLowerCase() === 'low-cost' ? 'low-cost' : 'agent';
}

const defaultCfg = {
  port: 5240,
  defaultCorpus: 'demo-chronicles',
  retrievalMode: 'agent',
  chatBase: 'https://api.openai.com/v1',
  chatKey: '',
  chatModel: 'deepseek-chat',
  rerankBase: '',
  rerankKey: '',
  rerankModel: '',
  decisionKeys: '',
  decisionBase: '',
  decisionModel: 'gemini-decision-1',
  fastEngine: 'auto',
  customRetrievalPrompt: '',
  retrievalLimits: {},
  maxTokens: null,
  temperature: null,
  reasoningEffort: null,
  llmStream: true,
  customHeaders: {},
};

let runtimeCfg = { ...defaultCfg };
if (fs.existsSync(CFG_FILE)) {
  try {
    runtimeCfg = { ...defaultCfg, ...JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) };
  } catch (err) {
    console.warn('[server] failed to parse config.json:', err.message);
  }
}
runtimeCfg.retrievalMode = normalizeRetrievalMode(runtimeCfg.retrievalMode);
runtimeCfg.maxTokens = parseOptionalMaxTokens(runtimeCfg.maxTokens ?? runtimeCfg.max_tokens);
runtimeCfg.temperature = parseOptionalTemperature(runtimeCfg.temperature);
runtimeCfg.reasoningEffort = parseOptionalReasoningEffort(runtimeCfg.reasoningEffort ?? runtimeCfg.reasoning_effort);
runtimeCfg.llmStream = runtimeCfg.llmStream !== false;
runtimeCfg.customHeaders = normalizeCustomHeaders(runtimeCfg.customHeaders);

if (process.env.PORT) runtimeCfg.port = Number(process.env.PORT) || runtimeCfg.port;
if (process.env.RETRIEVAL_MODE) runtimeCfg.retrievalMode = normalizeRetrievalMode(process.env.RETRIEVAL_MODE);
if (process.env.CHAT_BASE) runtimeCfg.chatBase = process.env.CHAT_BASE;
if (process.env.CHAT_KEY) runtimeCfg.chatKey = process.env.CHAT_KEY;
if (process.env.CHAT_MODEL) runtimeCfg.chatModel = process.env.CHAT_MODEL;
if (process.env.RERANK_BASE) runtimeCfg.rerankBase = cleanApiBaseUrl(process.env.RERANK_BASE);
if (process.env.RERANK_KEY) runtimeCfg.rerankKey = process.env.RERANK_KEY.trim();
if (process.env.RERANK_MODEL) runtimeCfg.rerankModel = process.env.RERANK_MODEL.trim();
if (process.env.DECISION_KEYS) runtimeCfg.decisionKeys = process.env.DECISION_KEYS.trim();
if (process.env.DECISION_BASE) runtimeCfg.decisionBase = process.env.DECISION_BASE.trim();
if (process.env.DECISION_MODEL) runtimeCfg.decisionModel = process.env.DECISION_MODEL.trim();
if (process.env.FAST_ENGINE) runtimeCfg.fastEngine = process.env.FAST_ENGINE.trim().toLowerCase();
if (process.env.CHAT_MAX_TOKENS !== undefined) runtimeCfg.maxTokens = parseOptionalMaxTokens(process.env.CHAT_MAX_TOKENS);
if (process.env.CHAT_TEMPERATURE !== undefined) runtimeCfg.temperature = parseOptionalTemperature(process.env.CHAT_TEMPERATURE);
if (process.env.CHAT_REASONING_EFFORT !== undefined) runtimeCfg.reasoningEffort = parseOptionalReasoningEffort(process.env.CHAT_REASONING_EFFORT);
if (process.env.CHAT_STREAM !== undefined) runtimeCfg.llmStream = !/^(0|false|no|off)$/i.test(String(process.env.CHAT_STREAM).trim());
if (process.env.CHAT_HEADERS !== undefined) runtimeCfg.customHeaders = normalizeCustomHeaders(process.env.CHAT_HEADERS);
if (process.env.DEFAULT_CORPUS) runtimeCfg.defaultCorpus = process.env.DEFAULT_CORPUS;
if (cli.port && Number.isFinite(cli.port)) runtimeCfg.port = cli.port;
if (cli.defaultCorpus) runtimeCfg.defaultCorpus = cli.defaultCorpus;

const PORT = Number(runtimeCfg.port) || 5240;
const HOST = String(cli.host || process.env.HOST || runtimeCfg.host || '127.0.0.1').trim() || '127.0.0.1';
const API_TOKEN = String(cli.apiToken || process.env.API_TOKEN || '').trim();

function isLoopbackHost(host) {
  const h = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function isAuthorized(req) {
  if (!API_TOKEN) return true;
  const auth = String(req.headers.authorization || '').trim();
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const provided = Buffer.from(m[1].trim(), 'utf8');
  const expected = Buffer.from(API_TOKEN, 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function cleanApiBaseUrl(u) {
  return String(u || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|models)$/i, '')
    .replace(/\/+$/, '');
}

function normalizeBaseUrl(u) {
  return cleanApiBaseUrl(u).toLowerCase();
}

function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '::1') return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h)) return true;
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(h)) return true;
  if (/^(?:fc|fd|fe80)[0-9a-f]*:/i.test(h)) return true;
  return false;
}

function isLocalOrAllowedOrigin(origin) {
  if (!origin) return true;
  const o = String(origin).trim();
  if (!o || o === 'null') return false;
  const extra = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes('*') || extra.includes(o)) return true;
  if (/^(?:tauri|capacitor|app):\/\/localhost(?::\d+)?$/i.test(o)) return true;
  try {
    const u = new URL(o);
    if (!/^(?:https?|tauri|capacitor|app):$/i.test(u.protocol)) return false;
    // Never trust req.headers.host (DNS rebinding) or wildcard *.ts.net/*.local/*.lan suffixes.
    return isPrivateOrLocalHostname(u.hostname);
  } catch (_) {
    return false;
  }
}

function isAllowedHostHeader(req) {
  const rawHost = String(req?.headers?.host || '').trim();
  if (!rawHost) return false;
  const extraHosts = String(process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (extraHosts.includes('*') || extraHosts.includes(rawHost.toLowerCase())) return true;
  let hostname = '';
  try {
    hostname = new URL(`http://${rawHost}`).hostname.toLowerCase();
  } catch (_) {
    return false;
  }
  if (!hostname) return false;
  if (extraHosts.includes(hostname)) return true;
  if (isPrivateOrLocalHostname(hostname)) return true;
  const extraOrigins = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extraOrigins.includes('*')) return true;
  for (const eo of extraOrigins) {
    try {
      if (new URL(eo).hostname.toLowerCase() === hostname) return true;
    } catch (_) {}
  }
  return false;
}

function getCorsHeaders(req) {
  const origin = req?.headers?.origin;
  if (origin && isLocalOrAllowedOrigin(origin, req)) {
    return {
      'Access-Control-Allow-Origin': String(origin).trim(),
      Vary: 'Origin',
    };
  }
  return {};
}

const ENDPOINT_KEY_PAIRS = [
  { baseField: 'chatBase', keyField: 'chatKey', allowClearBase: false },
  { baseField: 'rerankBase', keyField: 'rerankKey', allowClearBase: true },
  { baseField: 'decisionBase', keyField: 'decisionKeys', allowClearBase: true },
];

function applyCfgPatch(target, patch) {
  if (!patch || typeof patch !== 'object') return;
  const prevChatBase = normalizeBaseUrl(target.chatBase);
  for (const { baseField, keyField, allowClearBase } of ENDPOINT_KEY_PAIRS) {
    const prevBase = normalizeBaseUrl(target[baseField]);
    const rawKey = typeof patch[keyField] === 'string' ? patch[keyField].trim() : '';
    const hasNewKey = Boolean(rawKey) && !/^\*+$/.test(rawKey);
    if (typeof patch[baseField] === 'string') {
      const cleaned = cleanApiBaseUrl(patch[baseField]);
      if (cleaned) {
        target[baseField] = cleaned;
      } else if (allowClearBase) {
        target[baseField] = '';
      }
    }
    if (hasNewKey) {
      target[keyField] = rawKey;
    }
    if (typeof patch[baseField] === 'string' && normalizeBaseUrl(target[baseField]) !== prevBase && !hasNewKey) {
      target[keyField] = '';
    }
  }
  for (const k of ['chatModel', 'defaultCorpus']) {
    if (typeof patch[k] === 'string') {
      const v = patch[k].trim();
      if (v && !/^\*+$/.test(v)) target[k] = v;
    }
  }
  for (const k of ['rerankModel', 'decisionModel', 'fastEngine', 'customRetrievalPrompt']) {
    if (typeof patch[k] === 'string') {
      target[k] = patch[k].trim();
    }
  }
  if (patch.retrievalLimits && typeof patch.retrievalLimits === 'object' && !Array.isArray(patch.retrievalLimits)) {
    const prev = target.retrievalLimits && typeof target.retrievalLimits === 'object' ? { ...target.retrievalLimits } : {};
    for (const k of ['decisionBatchSize', 'shot2Budget', 'maxPerArc', 'maxReadScenes', 'maxExpandArcs', 'timelineMaxChars', 'rerankDocMaxChars']) {
      if (k in patch.retrievalLimits) {
        if (patch.retrievalLimits[k] === '' || patch.retrievalLimits[k] === null || patch.retrievalLimits[k] === undefined) {
          delete prev[k];
        } else {
          const n = Number(patch.retrievalLimits[k]);
          if (Number.isFinite(n) && n >= 0) prev[k] = Math.floor(n);
        }
      }
    }
    if ('lowCostFullText' in patch.retrievalLimits) {
      if (patch.retrievalLimits.lowCostFullText) prev.lowCostFullText = true;
      else delete prev.lowCostFullText;
    }
    target.retrievalLimits = prev;
  }
  if (typeof patch.decisionKeys === 'string') {
    const dk = patch.decisionKeys.trim();
    if (!dk) target.decisionKeys = '';
    else if (!/^\*+$/.test(dk)) target.decisionKeys = dk;
  }
  if (typeof patch.retrievalMode === 'string') {
    target.retrievalMode = normalizeRetrievalMode(patch.retrievalMode);
  }
  if ('maxTokens' in patch || 'max_tokens' in patch) {
    target.maxTokens = parseOptionalMaxTokens(patch.maxTokens ?? patch.max_tokens);
  }
  if ('temperature' in patch) {
    target.temperature = parseOptionalTemperature(patch.temperature);
  }
  if ('reasoningEffort' in patch || 'reasoning_effort' in patch) {
    target.reasoningEffort = parseOptionalReasoningEffort(patch.reasoningEffort ?? patch.reasoning_effort);
  }
  if ('llmStream' in patch) {
    target.llmStream = patch.llmStream !== false;
  }
  const sameChatBase = normalizeBaseUrl(target.chatBase) === prevChatBase;
  if ('customHeaders' in patch) {
    target.customHeaders = resolveMaskedCustomHeaders(patch.customHeaders, target.customHeaders, sameChatBase);
  } else if (!sameChatBase) {
    target.customHeaders = {};
  }
}

function saveCfg(patch) {
  if (!patch || typeof patch !== 'object') return;
  applyCfgPatch(runtimeCfg, patch);
  delete runtimeCfg.disableThinking;
  delete runtimeCfg.max_tokens;
  delete runtimeCfg.reasoning_effort;
  delete runtimeCfg.embedBase;
  delete runtimeCfg.embedKey;
  delete runtimeCfg.embedModel;
  try {
    writeJsonAtomic(CFG_FILE, runtimeCfg);
  } catch (err) {
    console.warn('[server] failed to write config.json:', err.message);
  }
}

function mergeCfg(patch) {
  const out = { ...runtimeCfg };
  applyCfgPatch(out, patch);
  return out;
}

function safeCfg() {
  const out = { ...runtimeCfg };
  delete out.embedBase;
  delete out.embedKey;
  delete out.embedModel;
  if (out.chatKey) out.chatKey = '***';
  if (out.rerankKey) out.rerankKey = '***';
  if (out.decisionKeys) out.decisionKeys = '***';
  if (out.customHeaders && typeof out.customHeaders === 'object') {
    const masked = {};
    for (const k of Object.keys(out.customHeaders)) masked[k] = '***';
    out.customHeaders = masked;
  }
  return out;
}

const tBoot = Date.now();
const corpusManager = createCorpusManager(CORPORA_DIR);

function resolveDefaultCorpusId() {
  if (corpusManager.hasCorpus(runtimeCfg.defaultCorpus)) return runtimeCfg.defaultCorpus;
  const list = corpusManager.listCorpora();
  if (list.length) return list[0].id;
  return runtimeCfg.defaultCorpus;
}

function pickCorpusId(reqCorpus) {
  const requested = String(reqCorpus || '').trim();
  if (requested) return requested;
  return resolveDefaultCorpusId();
}

const bootCorpus = resolveDefaultCorpusId();
const bootAgent = corpusManager.hasCorpus(bootCorpus) ? corpusManager.getAgent(bootCorpus) : null;
const bootMs = Date.now() - tBoot;
console.log(
  `[lorecodex] booted in ${bootMs}ms (mode=tree-only, corpora=${corpusManager.listCorpora().length}, active=${bootCorpus})`
);

const recentTreeRuns = [];
function recordTreeRun(payload, out) {
  const entry = {
    id: 'run_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    at: new Date().toISOString(),
    corpus_id: out.corpus_id || '',
    corpus_name: out.corpus_name || '',
    max_order: out.max_order ?? null,
    input: {
      corpus: out.corpus_id || '',
      query: String(payload?.query || '').slice(0, 500),
      onDemand: String(payload?.onDemand || '').slice(0, 300),
      sceneAnchor: payload?.sceneAnchor || {},
      maxOrder: payload?.maxOrder ?? null,
      recentCount: Array.isArray(payload?.recentChat) ? payload.recentChat.length : 0,
      recentChat: Array.isArray(payload?.recentChat) ? payload.recentChat.slice(-6) : [],
      sessionRecall: Array.isArray(payload?.sessionRecall) ? payload.sessionRecall.slice(0, 30) : [],
      maxScenes: payload?.maxScenes ?? 0,
    },
    output: out,
  };
  recentTreeRuns.unshift(entry);
  if (recentTreeRuns.length > 40) recentTreeRuns.length = 40;
  return entry;
}

const importJobs = [];
const importJobMap = new Map();
const activeCorpusJobs = new Map();

function recordImportJob(job) {
  importJobs.unshift(job);
  while (importJobs.length > 20) {
    const removed = importJobs.pop();
    if (removed) importJobMap.delete(removed.id);
  }
  importJobMap.set(job.id, job);
}

function pushJobLogs(job, chunk) {
  const lines = String(chunk || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  for (const l of lines) {
    job.logs.push(l);
    if (job.logs.length > 200) job.logs.shift();
  }
}

function runBuilderJob({ kind, corpusId, filename, bytes = 0, initLog, scriptArgs, cleanupFn = null }) {
  const jobId = 'job_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const job = {
    id: jobId,
    status: 'running',
    kind,
    corpusId,
    filename,
    bytes,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    logs: [initLog],
    error: '',
  };

  recordImportJob(job);
  activeCorpusJobs.set(corpusId, job);

  const doCleanup = () => {
    if (typeof cleanupFn === 'function') {
      try {
        cleanupFn();
      } catch (_) {}
    }
  };

  const clearActive = () => {
    if (activeCorpusJobs.get(corpusId) === job) {
      activeCorpusJobs.delete(corpusId);
    }
  };

  let child;
  try {
    child = spawn(detectPythonBin(), scriptArgs, {
      cwd: ROOT_DIR,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
  } catch (err) {
    clearActive();
    doCleanup();
    job.status = 'error';
    job.error = err.message;
    job.finishedAt = new Date().toISOString();
    pushJobLogs(job, `[error] spawn failed: ${err.message}`);
    return job;
  }

  child.stdout.on('data', (d) => pushJobLogs(job, d.toString('utf8')));
  child.stderr.on('data', (d) => pushJobLogs(job, d.toString('utf8')));

  child.on('error', (err) => {
    clearActive();
    doCleanup();
    job.status = 'error';
    job.error = err.message;
    job.finishedAt = new Date().toISOString();
    pushJobLogs(job, `[error] spawn failed: ${err.message}`);
  });

  child.on('close', (code) => {
    clearActive();
    doCleanup();
    job.finishedAt = new Date().toISOString();
    if (code === 0) {
      try {
        corpusManager.reload();
        job.status = 'done';
        pushJobLogs(job, `[${kind}] completed and reloaded corpora (${corpusManager.listCorpora().length} packs)`);
      } catch (err) {
        job.status = 'error';
        job.error = err.message;
        pushJobLogs(job, `[error] reload failed: ${err.message}`);
      }
    } else {
      job.status = 'error';
      job.error = `builder exited with code ${code}`;
      pushJobLogs(job, `[error] ${job.error}`);
    }
  });

  return job;
}

function startImportJob({
  kind,
  corpusId,
  name,
  filename,
  fileBuffer,
  category,
  series,
  mergeInto,
  appendTo = '',
  useLlm,
  filterGameStats,
  overwriteConfig,
  cleanAds = true,
  stripBlocks = [],
  selectedUids = null,
}) {
  const prepId = 'prep_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const safeName = path.basename(String(filename || 'upload.txt')).replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]/g, '_') || 'upload.txt';
  const jobTmpDir = path.join(TMP_UPLOADS_DIR, prepId);
  fs.mkdirSync(jobTmpDir, { recursive: true });
  const uploadPath = path.join(jobTmpDir, safeName);
  fs.writeFileSync(uploadPath, fileBuffer);

  const targetCorpusId = kind === 'lore' && mergeInto ? mergeInto : kind === 'novel' && appendTo ? appendTo : corpusId;
  let args = [];
  if (kind === 'novel') {
    const scriptPath = path.join(ROOT_DIR, 'builders', 'build_novel.py');
    args = [
      scriptPath,
      '--input',
      uploadPath,
      '--corpus-id',
      targetCorpusId,
      '--name',
      name || targetCorpusId,
      '--out-dir',
      CORPORA_DIR,
      '--config',
      CFG_FILE,
    ];
    if (appendTo) args.push('--append');
    if (category) args.push('--category', category);
    if (!useLlm) args.push('--no-llm');
    if (overwriteConfig) args.push('--overwrite-config');
    if (!cleanAds) args.push('--no-clean-ads');
    for (const spec of stripBlocks) args.push('--strip-block', spec);
  } else {
    const scriptPath = path.join(ROOT_DIR, 'builders', 'build_lore.py');
    args = [
      scriptPath,
      '--input',
      uploadPath,
      '--corpus-id',
      corpusId,
      '--out-dir',
      CORPORA_DIR,
    ];
    if (name) args.push('--name', name);
    if (category) args.push('--category', category);
    if (series) args.push('--series', series);
    if (mergeInto) args.push('--merge-into', path.join(CORPORA_DIR, mergeInto));
    if (filterGameStats) args.push('--filter-game-stats');
    if (Array.isArray(selectedUids)) {
      // 用户在导入界面逐条勾选：以勾选为准，包括未启用条目。
      const uidsPath = path.join(jobTmpDir, 'selected_uids.json');
      fs.writeFileSync(uidsPath, JSON.stringify(selectedUids.map(String)));
      args.push('--uids-file', uidsPath);
    }
    if (!useLlm) args.push('--no-llm');
  }

  return runBuilderJob({
    kind,
    corpusId: targetCorpusId,
    filename: safeName,
    bytes: fileBuffer.length,
    initLog: `[import] queued ${kind} build for "${targetCorpusId}" (${safeName}, ${fileBuffer.length} bytes)`,
    scriptArgs: args,
    cleanupFn: () => fs.rmSync(jobTmpDir, { recursive: true, force: true }),
  });
}

function startUpgradeJob({ corpusId, series = '', limitArcs = 0, startArc = 1, workers = 10, skipMeta = false, force = false }) {
  const scriptPath = path.join(ROOT_DIR, 'builders', 'build_novel.py');
  const args = [
    scriptPath,
    '--upgrade',
    '--corpus-id',
    corpusId,
    '--out-dir',
    CORPORA_DIR,
    '--config',
    CFG_FILE,
  ];
  const ser = String(series || '').trim();
  if (ser) args.push('--series', ser);
  const w = Math.min(Math.max(Number(workers) || 10, 1), 24);
  args.push('--workers', String(w));
  const sa = Math.max(1, Number(startArc) || 1);
  if (sa > 1) args.push('--start-arc', String(sa));
  const la = Math.max(0, Number(limitArcs) || 0);
  if (la > 0) args.push('--limit-arcs', String(la));
  if (skipMeta) args.push('--skip-meta');
  if (force) args.push('--force');

  return runBuilderJob({
    kind: 'upgrade',
    corpusId,
    filename: ser ? `upgrade:${ser}` : 'upgrade:all',
    bytes: 0,
    initLog: `[upgrade] queued in-place LLM summary upgrade for "${corpusId}"${ser ? ` (series=${ser})` : ''}${la > 0 ? ` limit=${la}` : ''}`,
    scriptArgs: args,
  });
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error(`payload exceeds limit (${maxBytes} bytes)`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch (e) {
    const err = new Error(`Invalid JSON body: ${e.message}`);
    err.statusCode = 400;
    throw err;
  }
}

const server = http.createServer(async (req, res) => {
  const send = (obj, code = 200) => {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      ...getCorsHeaders(req),
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    });
    res.end(JSON.stringify(obj));
  };

  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...getCorsHeaders(req),
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      });
      return res.end();
    }

    if (!isAllowedHostHeader(req)) {
      return send({ error: 'forbidden host' }, 403);
    }

    const parsedUrl = new URL(req.url, 'http://localhost');
    const pathname = parsedUrl.pathname;

    const isPublicGet =
      req.method === 'GET' &&
      (pathname === '/' ||
        pathname === '/ui' ||
        pathname.startsWith('/ui/') ||
        pathname === '/styles.css' ||
        pathname.startsWith('/js/') ||
        pathname.startsWith('/favicon') ||
        pathname === '/health');

    if (API_TOKEN && !isPublicGet) {
      if (!isAuthorized(req)) {
        return send({ error: 'unauthorized' }, 401);
      }
    }

  if (req.method === 'GET' && (pathname === '/ui' || pathname === '/ui/')) {
    res.writeHead(302, { Location: '/' + parsedUrl.search });
    return res.end();
  }

  if (req.method === 'GET' && pathname === '/') {
    try {
      const html = fs.readFileSync(UI_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    } catch (e) {
      return send({ error: 'ui/index.html not found: ' + e.message }, 404);
    }
  }

  if (req.method === 'GET' && (pathname.startsWith('/ui/') || pathname === '/styles.css' || pathname.startsWith('/js/'))) {
    const rawRel = pathname.startsWith('/ui/') ? pathname.slice('/ui/'.length) : pathname.slice(1);
    let rel = '';
    try {
      rel = decodeURIComponent(rawRel);
    } catch (_) {
      return send({ error: 'invalid path encoding' }, 400);
    }
    if (!rel || rel.includes('\0') || rel.startsWith('/') || rel.startsWith('\\')) {
      return send({ error: 'forbidden' }, 403);
    }
    const resolved = path.resolve(UI_DIR, rel);
    const uiPrefix = UI_DIR.endsWith(path.sep) ? UI_DIR : UI_DIR + path.sep;
    if (!resolved.startsWith(uiPrefix)) {
      return send({ error: 'forbidden' }, 403);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return send({ error: 'asset not found' }, 404);
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(resolved));
  }

  if (req.method === 'GET' && pathname === '/health') {
    if (API_TOKEN && !isAuthorized(req)) {
      return send({
        ok: true,
        engine: 'lorecodex',
        version: require('../package.json').version || '3.0.0',
        mode: 'tree-only',
        authRequired: true,
      });
    }
    const activeId = resolveDefaultCorpusId();
    const activeMeta = corpusManager.getCorpusMeta(activeId);
    const activeAgent = corpusManager.hasCorpus(activeId) ? corpusManager.getAgent(activeId) : null;
    return send({
      ok: true,
      engine: 'lorecodex',
      version: require('../package.json').version || '3.0.0',
      mode: 'tree-only',
      boot_ms: bootMs,
      defaultCorpus: activeId,
      corpora: corpusManager.listCorpora().map((c) => ({
        id: c.id,
        name: c.name,
        arcs: c.stats.arcs,
        scenes: c.stats.scenes,
        total_chars: c.stats.total_chars,
        max_order: c.stats.max_order,
      })),
      treeLoaded: Boolean(activeAgent?.loaded),
      treeArcs: activeMeta?.stats?.arcs || 0,
      treeScenes: activeMeta?.stats?.scenes || 0,
      config: safeCfg(),
    });
  }

  if (req.method === 'GET' && pathname === '/corpora') {
    return send({
      defaultCorpus: resolveDefaultCorpusId(),
      corpora: corpusManager.listCorpora(),
    });
  }

  if (req.method === 'POST' && pathname === '/corpora/reload') {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    const list = corpusManager.reload();
    return send({ ok: true, defaultCorpus: resolveDefaultCorpusId(), corpora: list });
  }

  if (req.method === 'POST' && pathname === '/corpora/import') {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    try {
      const payload = await readJsonBody(req, 40 * 1024 * 1024);
      const kind = payload.kind === 'lore' ? 'lore' : 'novel';
      const appendTo = String(payload.appendTo || '').trim();
      const corpusId = String(payload.corpusId || appendTo || '').trim();
      const mergeInto = String(payload.mergeInto || '').trim();
      const idRe = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
      if (!idRe.test(corpusId)) {
        return send({ error: 'corpusId 仅允许字母、数字、下划线或连字符（1~48位）' }, 400);
      }
      if (mergeInto && !idRe.test(mergeInto)) {
        return send({ error: 'mergeInto ID 格式不合法' }, 400);
      }
      if (appendTo && !idRe.test(appendTo)) {
        return send({ error: 'appendTo ID 格式不合法' }, 400);
      }
      if (kind === 'lore' && mergeInto && !corpusManager.hasCorpus(mergeInto)) {
        return send({ error: `目标合并书库 "${mergeInto}" 不存在` }, 404);
      }
      if (kind === 'novel' && appendTo && !corpusManager.hasCorpus(appendTo)) {
        return send({ error: `目标追加书库 "${appendTo}" 不存在` }, 404);
      }
      const targetId = kind === 'lore' && mergeInto ? mergeInto : kind === 'novel' && appendTo ? appendTo : corpusId;
      if (activeCorpusJobs.has(targetId)) {
        return send({ error: `书库 "${targetId}" 已有运行中的导入/升级任务，请等待完成后再试` }, 409);
      }
      const rawB64 = String(payload.contentBase64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
      if (!rawB64) {
        return send({ error: '上传文件内容为空' }, 400);
      }
      const fileBuffer = Buffer.from(rawB64, 'base64');
      if (!fileBuffer.length) {
        return send({ error: '文件解码为空' }, 400);
      }

      // Direct hydration path for index-only `.loreindex.json` paired with a local source novel.
      // Matches duplicate-download suffixes (e.g. `book.loreindex (1).json`), explicit flag, or top-level format marker.
      const fnameLower = String(payload.filename || '').toLowerCase();
      const LOREINDEX_NAME_RE = /\.loreindex(?:\s*\(\d+\)|[-_]\d+)?\.json$/i;
      const LOREPACK_NAME_RE = /\.lorepack(?:\s*\(\d+\)|[-_]\d+)?\.json$/i;
      const headSample = fileBuffer.subarray(0, Math.min(fileBuffer.length, 8192)).toString('utf8');
      const tailSample = fileBuffer.length > 8192 ? fileBuffer.subarray(Math.max(8192, fileBuffer.length - 4096)).toString('utf8') : '';
      const hasIndexFormat = /"format"\s*:\s*"lorecodex-index-v\d+"/.test(headSample) || /"format"\s*:\s*"lorecodex-index-v\d+"/.test(tailSample);
      const hasPackFormat = /"format"\s*:\s*"lorecodex-pack-v\d+"/.test(headSample) || /"format"\s*:\s*"lorecodex-pack-v\d+"/.test(tailSample);
      if (Boolean(payload.isLoreIndex) || LOREINDEX_NAME_RE.test(fnameLower) || Boolean(payload.sourceContentBase64) || hasIndexFormat) {
        if (appendTo || mergeInto) {
          return send({ error: '导入 .loreindex.json 整库包时不支持追加或合并到已有书库，请作为独立书库导入' }, 400);
        }
        const srcB64 = String(payload.sourceContentBase64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
        if (!srcB64) {
          return send({ error: '导入 .loreindex.json 仅索引包时必须同时提供本地原著文件 (.txt / .md / .epub)' }, 400);
        }
        const jobId = `job_hydrate_${Date.now()}`;
        const activeLock = { id: jobId, kind: 'loreindex', corpusId: targetId };
        activeCorpusJobs.set(targetId, activeLock);
        try {
          const srcBuf = Buffer.from(srcB64, 'base64');
          const srcName = String(payload.sourceFilename || 'novel.txt');
          const { pathToFileURL } = require('url');
          const importerMod = await import(pathToFileURL(path.join(ROOT_DIR, 'extension', 'st-tree-lore', 'engine', 'importer.js')).href);
          const indexJson = JSON.parse(fileBuffer.toString('utf8'));
          const rawText = srcName.toLowerCase().endsWith('.epub')
            ? await importerMod.extractEpubTextInBrowser(new Uint8Array(srcBuf))
            : importerMod.decodeTextBufferAuto(new Uint8Array(srcBuf));
          const hydrated = importerMod.hydrateLoreIndexWithNovel({
            indexPack: indexJson,
            rawText,
            corpusId: targetId,
            name: String(payload.name || '').trim() || targetId,
            cleanAds: payload.cleanAds !== false,
            stripBlocks: String(payload.stripBlocks || ''),
          });
          const outDir = path.join(CORPORA_DIR, targetId);
          fs.mkdirSync(outDir, { recursive: true });
          writeJsonAtomic(path.join(outDir, 'corpus.json'), hydrated.config);
          writeJsonAtomic(path.join(outDir, 'tree_index.json'), hydrated.indexData);
          writeJsonAtomic(path.join(outDir, 'tree_texts.json'), hydrated.textsData);
          writeJsonAtomic(path.join(outDir, 'graph.json'), hydrated.graphData || []);
          corpusManager.reload();
          const hr = hydrated.hydrationReport;
          const job = {
            id: jobId,
            status: 'done',
            kind: 'loreindex',
            corpusId: targetId,
            filename: payload.filename || `${targetId}.loreindex.json`,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            hydrationReport: hr,
            logs: [
              `[loreindex] 锚点缝合完成：对齐 ${hr.matchedArcs}/${hr.totalArcs} 章，${hr.matchedScenes}/${hr.totalScenes} 幕 (${hr.matchRate}%)，锚点精确命中 ${hr.anchorHits} 幕`,
              ...(hr.missingArcsCount ? [`[loreindex] 未匹配 ${hr.missingArcsCount} 章：${hr.missingArcsSample.join('、')}`] : []),
            ],
            error: '',
          };
          recordImportJob(job);
          return send({ ok: true, job }, 200);
        } finally {
          if (activeCorpusJobs.get(targetId)?.id === jobId) {
            activeCorpusJobs.delete(targetId);
          }
        }
      }

      if (LOREPACK_NAME_RE.test(fnameLower) || hasPackFormat) {
        if (appendTo || mergeInto) {
          return send({ error: '导入 .lorepack.json 整库包时不支持追加或合并到已有书库，请作为独立书库导入' }, 400);
        }
        const jobId = `job_lorepack_${Date.now()}`;
        const activeLock = { id: jobId, kind: 'lorepack', corpusId: targetId };
        activeCorpusJobs.set(targetId, activeLock);
        try {
          const pack = JSON.parse(fileBuffer.toString('utf8'));
          const indexData = pack.indexData || pack.tree_index;
          const textsData = pack.textsData || pack.tree_texts;
          if (!indexData || typeof indexData !== 'object' || !Array.isArray(indexData.arcs) || !textsData || typeof textsData !== 'object') {
            return send({ error: '无效的 .lorepack.json：缺少合法的 indexData.arcs 或 textsData' }, 400);
          }
          const packCfg = normalizeCorpusConfig(
            {
              ...(pack.config && typeof pack.config === 'object' ? pack.config : {}),
              id: targetId,
              name: String(payload.name || '').trim() || pack.config?.name || pack.corpus_name || targetId,
            },
            targetId
          );
          const outDir = path.join(CORPORA_DIR, targetId);
          fs.mkdirSync(outDir, { recursive: true });
          writeJsonAtomic(path.join(outDir, 'corpus.json'), packCfg);
          writeJsonAtomic(path.join(outDir, 'tree_index.json'), indexData);
          writeJsonAtomic(path.join(outDir, 'tree_texts.json'), textsData);
          if (pack.graphData || pack.graph) {
            writeJsonAtomic(path.join(outDir, 'graph.json'), pack.graphData || pack.graph);
          }
          if (Array.isArray(pack.librarianMemory)) {
            writeJsonAtomic(path.join(outDir, 'librarian_memory.json'), pack.librarianMemory);
          }
          corpusManager.reload();
          const arcsCount = Array.isArray(indexData.arcs) ? indexData.arcs.length : 0;
          const scenesCount = Object.keys(textsData).length;
          const job = {
            id: jobId,
            status: 'done',
            kind: 'lorepack',
            corpusId: targetId,
            filename: payload.filename || `${targetId}.lorepack.json`,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            logs: [`[lorepack] 完整书库包导入完成：${arcsCount} 篇章，${scenesCount} 幕 -> ${targetId}`],
            error: '',
          };
          recordImportJob(job);
          return send({ ok: true, job }, 200);
        } finally {
          if (activeCorpusJobs.get(targetId)?.id === jobId) {
            activeCorpusJobs.delete(targetId);
          }
        }
      }

      const job = startImportJob({
        kind,
        corpusId,
        name: String(payload.name || '').trim(),
        filename: payload.filename || (kind === 'lore' ? 'worldbook.json' : 'novel.txt'),
        fileBuffer,
        category: String(payload.category || '').trim(),
        series: String(payload.series || '').trim(),
        mergeInto,
        appendTo,
        useLlm: Boolean(payload.useLlm),
        filterGameStats: Boolean(payload.filterGameStats),
        overwriteConfig: Boolean(payload.overwriteConfig),
        cleanAds: payload.cleanAds !== false,
        stripBlocks: String(payload.stripBlocks || '')
          .split(/\r?\n/)
          .map((x) => x.trim())
          .filter((x) => x && !x.startsWith('#'))
          .slice(0, 50),
        selectedUids: Array.isArray(payload.selectedUids) ? payload.selectedUids.slice(0, 20000) : null,
      });
      return send({ ok: true, job }, 202);
    } catch (e) {
      return send({ error: e.message }, e.statusCode || 400);
    }
  }

  const corpusCfgMatch = pathname.match(/^\/corpora\/([^/]+)\/config$/);
  if (req.method === 'POST' && corpusCfgMatch) {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    try {
      const cid = decodeURIComponent(corpusCfgMatch[1]);
      const patch = await readJsonBody(req);
      const updated = corpusManager.updateCorpusConfig(cid, patch);
      return send({ ok: true, corpus: updated });
    } catch (e) {
      return send({ error: e.message }, e.statusCode || 400);
    }
  }

  const corpusUpgradeMatch = pathname.match(/^\/corpora\/([^/]+)\/upgrade$/);
  if (req.method === 'POST' && corpusUpgradeMatch) {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    try {
      const cid = decodeURIComponent(corpusUpgradeMatch[1]).trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(cid)) {
        return send({ error: 'invalid corpus id' }, 400);
      }
      if (!corpusManager.hasCorpus(cid)) {
        return send({ error: `corpus "${cid}" not found` }, 404);
      }
      if (!runtimeCfg.chatBase || !runtimeCfg.chatKey) {
        return send({ error: '请先在服务配置中填好 chatBase 与 chatKey 后再执行 LLM 目录补全' }, 400);
      }
      const payload = await readJsonBody(req);
      if (activeCorpusJobs.has(cid)) {
        return send({ error: `书库 "${cid}" 已有运行中的导入/升级任务，请等待完成后再试` }, 409);
      }
      const job = startUpgradeJob({
        corpusId: cid,
        series: payload.series || '',
        limitArcs: payload.limitArcs || 0,
        startArc: payload.startArc || 1,
        workers: payload.workers || 10,
        skipMeta: Boolean(payload.skipMeta),
        force: Boolean(payload.force),
      });
      return send({ ok: true, job }, 202);
    } catch (e) {
      return send({ error: e.message }, e.statusCode || 400);
    }
  }

  const corpusMemMatch = pathname.match(/^\/corpora\/([^/]+)\/memory$/);
  if (corpusMemMatch && (req.method === 'GET' || req.method === 'POST')) {
    const cid = decodeURIComponent(corpusMemMatch[1]).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(cid) || !corpusManager.hasCorpus(cid)) {
      return send({ error: `corpus "${cid}" not found` }, 404);
    }
    const agent = corpusManager.getAgent(cid);
    if (!agent?.loaded) {
      return send({ error: `corpus "${cid}" not loaded` }, 503);
    }
    if (req.method === 'GET') {
      const rawMaxOrder = parsedUrl.searchParams.get('maxOrder');
      const effectiveMaxOrder = agent.resolveMaxOrder ? agent.resolveMaxOrder(rawMaxOrder) : null;
      const allNotes = typeof agent.getLibrarianMemory === 'function' ? agent.getLibrarianMemory() : [];
      const notes = filterLibrarianNotesByOrder(allNotes, effectiveMaxOrder);
      return send({ ok: true, corpus_id: cid, max_order: effectiveMaxOrder, count: notes.length, notes });
    }
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    try {
      const payload = await readJsonBody(req);
      const rawMaxOrder = parsedUrl.searchParams.get('maxOrder') ?? payload?.maxOrder ?? null;
      const effectiveMaxOrder = agent.resolveMaxOrder ? agent.resolveMaxOrder(rawMaxOrder) : null;
      const res = agent.updateLibrarianMemory(payload);
      const visibleNotes = filterLibrarianNotesByOrder(res.notes, effectiveMaxOrder);
      return send({ ok: true, corpus_id: cid, max_order: effectiveMaxOrder, count: visibleNotes.length, changed: res.changed, notes: visibleNotes });
    } catch (e) {
      return send({ error: e.message }, e.statusCode || 400);
    }
  }

  const corpusCharsMatch = pathname.match(/^\/corpora\/([^/]+)\/characters$/);
  if (req.method === 'POST' && corpusCharsMatch) {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    const cid = decodeURIComponent(corpusCharsMatch[1]).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(cid) || !corpusManager.hasCorpus(cid)) {
      return send({ error: `corpus "${cid}" not found` }, 404);
    }
    const activeJob = activeCorpusJobs.get(cid);
    if (activeJob) {
      return send({ error: `书库 "${cid}" 正在执行任务 (${activeJob.id})，请等待完成后再编辑人名` }, 409);
    }
    try {
      const payload = await readJsonBody(req);
      const corpusDir = path.join(CORPORA_DIR, cid);
      const idxFile = ['tree_index.json', 'full_tree_index.json']
        .map((f) => path.join(corpusDir, f))
        .find((p) => fs.existsSync(p));
      if (!idxFile) return send({ error: 'corpus index missing' }, 404);
      const indexData = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
      const meta = corpusManager.getCorpusMeta(cid);
      const cfgCopy = { ...(meta?.config || {}) };
      let textsData = null;
      if (String(payload?.action || '').trim().toLowerCase() === 'split') {
        const txtFile = ['tree_texts.json', 'full_tree_texts.json']
          .map((f) => path.join(corpusDir, f))
          .find((p) => fs.existsSync(p));
        if (txtFile) textsData = JSON.parse(fs.readFileSync(txtFile, 'utf8'));
      }
      const { coreUtils } = await loadSharedEngine();
      const result = coreUtils.applyCharacterEdit(indexData, cfgCopy, payload, textsData);
      writeJsonAtomic(idxFile, indexData);
      corpusManager.updateCorpusConfig(cid, { aliases: result.aliases });
      return send({ ok: true, ...result });
    } catch (e) {
      return send({ error: e.message }, e.statusCode || 400);
    }
  }

  const corpusExportMatch = pathname.match(/^\/corpora\/([^/]+)\/export$/);
  if (req.method === 'GET' && corpusExportMatch) {
    const cid = decodeURIComponent(corpusExportMatch[1]).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(cid) || !corpusManager.hasCorpus(cid)) {
      return send({ error: `corpus "${cid}" not found` }, 404);
    }
    const meta = corpusManager.getCorpusMeta(cid);
    const corpusDir = path.join(CORPORA_DIR, cid);
    const idxFile = ['tree_index.json', 'full_tree_index.json'].map((f) => path.join(corpusDir, f)).find((p) => fs.existsSync(p));
    const txtFile = ['tree_texts.json', 'full_tree_texts.json'].map((f) => path.join(corpusDir, f)).find((p) => fs.existsSync(p));
    const graphFile = ['graph.json', 'graph-compact.json'].map((f) => path.join(corpusDir, f)).find((p) => fs.existsSync(p));
    if (!idxFile || !txtFile) return send({ error: 'corpus index/texts missing' }, 404);
    let graphData = [];
    if (graphFile) {
      try {
        const loadedGraph = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
        if (Array.isArray(loadedGraph)) graphData = loadedGraph;
      } catch (_) {}
    }
    const indexData = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
    const textsData = JSON.parse(fs.readFileSync(txtFile, 'utf8'));
    const isIndexOnly = parsedUrl.searchParams.get('mode') === 'index';
    let pack;
    let downloadName;
    if (isIndexOnly) {
      const { pathToFileURL } = require('url');
      const importerMod = await import(pathToFileURL(path.join(ROOT_DIR, 'extension', 'st-tree-lore', 'engine', 'importer.js')).href);
      pack = importerMod.buildLoreIndexPack({
        id: cid,
        config: meta?.config || {},
        indexData,
        textsData,
        graphData,
      });
      downloadName = `${cid}.loreindex.json`;
    } else {
      pack = {
        format: 'lorecodex-pack-v2',
        id: cid,
        config: meta?.config || {},
        indexData,
        textsData,
        graphData,
        exportedAt: new Date().toISOString(),
      };
      downloadName = `${cid}.lorepack.json`;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${downloadName}"`,
      ...getCorsHeaders(req),
    });
    return res.end(JSON.stringify(pack));
  }

  if (req.method === 'DELETE' && pathname.startsWith('/corpora/') && !pathname.slice('/corpora/'.length).includes('/')) {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    const cid = decodeURIComponent(pathname.slice('/corpora/'.length)).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(cid)) {
      return send({ error: 'invalid corpus id' }, 400);
    }
    if (!corpusManager.hasCorpus(cid)) {
      return send({ error: `corpus "${cid}" not found` }, 404);
    }
    const activeJob = activeCorpusJobs.get(cid);
    if (activeJob) {
      return send({ error: `书库 "${cid}" 正在执行任务 (${activeJob.id})，请先暂停或等待完成后再删除` }, 409);
    }
    const targetDir = path.resolve(CORPORA_DIR, cid);
    const corporaPrefix = CORPORA_DIR.endsWith(path.sep) ? CORPORA_DIR : CORPORA_DIR + path.sep;
    if (!targetDir.startsWith(corporaPrefix) || targetDir === CORPORA_DIR) {
      return send({ error: 'forbidden' }, 403);
    }
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      const list = corpusManager.reload();
      return send({ ok: true, deleted: cid, defaultCorpus: resolveDefaultCorpusId(), corpora: list });
    } catch (e) {
      return send({ error: e.message }, 500);
    }
  }

  if (req.method === 'GET' && pathname.startsWith('/corpora/')) {
    const id = decodeURIComponent(pathname.slice('/corpora/'.length));
    const meta = corpusManager.getCorpusMeta(id);
    if (!meta) return send({ error: `corpus "${id}" not found` }, 404);
    return send(meta);
  }

  if (req.method === 'GET' && pathname === '/jobs') {
    return send({
      jobs: importJobs.map((j) => ({
        id: j.id,
        status: j.status,
        kind: j.kind,
        corpusId: j.corpusId,
        filename: j.filename,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        error: j.error,
        logCount: j.logs.length,
      })),
    });
  }

  if (req.method === 'GET' && pathname.startsWith('/jobs/')) {
    const jid = decodeURIComponent(pathname.slice('/jobs/'.length));
    const job = importJobMap.get(jid);
    if (!job) return send({ error: 'job not found' }, 404);
    return send({ ok: true, job });
  }

  if (req.method === 'GET' && pathname === '/tree-characters') {
    const agent = corpusManager.getAgent(pickCorpusId(parsedUrl.searchParams.get('corpus')));
    if (!agent?.loaded) return send({ error: 'corpus not loaded' }, 404);
    return send(await agent.getCharacterIndex({
      maxOrder: parsedUrl.searchParams.get('maxOrder'), name: parsedUrl.searchParams.get('name'),
      includeScenes: parsedUrl.searchParams.get('includeScenes') === '1',
    }));
  }

  if (req.method === 'GET' && pathname === '/tree-index') {
    const cid = pickCorpusId(parsedUrl.searchParams.get('corpus'));
    const agent = corpusManager.getAgent(cid);
    if (!agent || !agent.loaded) return send({ error: `corpus "${cid}" not found or not loaded` }, 404);
    const maxOrder = parsedUrl.searchParams.get('maxOrder');
    return send(agent.getTreeIndex({ maxOrder }));
  }

  if (req.method === 'GET' && pathname === '/tree-scene') {
    const cid = pickCorpusId(parsedUrl.searchParams.get('corpus'));
    const agent = corpusManager.getAgent(cid);
    if (!agent || !agent.loaded) return send({ error: `corpus "${cid}" not found or not loaded` }, 404);
    const sid = parsedUrl.searchParams.get('id');
    const maxOrder = parsedUrl.searchParams.get('maxOrder');
    const sc = agent.getSceneText(sid, { maxOrder });
    if (!sc) return send({ error: 'scene not found' }, 404);
    if (sc.blocked) {
      return send(
        { error: `blocked by spoiler gate (order=${sc.order} > maxOrder=${sc.max_order})`, blocked: true },
        403
      );
    }
    return send(sc);
  }

  if (req.method === 'GET' && pathname === '/tree-grep') {
    const cid = pickCorpusId(parsedUrl.searchParams.get('corpus'));
    const agent = corpusManager.getAgent(cid);
    if (!agent || !agent.loaded) return send({ error: `corpus "${cid}" not found or not loaded` }, 404);
    const q = parsedUrl.searchParams.get('q') || '';
    const limit = Math.min(Math.max(Number(parsedUrl.searchParams.get('limit')) || 30, 1), 60);
    const category = parsedUrl.searchParams.get('category') || '';
    const tone = parsedUrl.searchParams.get('tone') || '';
    const maxOrder = parsedUrl.searchParams.get('maxOrder');
    return send(agent.grepScenes(q, { limit, category, tone, maxOrder,
      match_mode: parsedUrl.searchParams.get('match_mode'),
      offset: parsedUrl.searchParams.get('offset'), sort_by: parsedUrl.searchParams.get('sort_by'),
    }));
  }

  if (req.method === 'GET' && pathname === '/tree-runs') {
    const cid = String(parsedUrl.searchParams.get('corpus') || '').trim();
    const runs = cid ? recentTreeRuns.filter((r) => r.corpus_id === cid) : recentTreeRuns;
    return send({ runs });
  }

  if (req.method === 'POST' && pathname === '/tree-search') {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    try {
      const payload = await readJsonBody(req);
      const cid = pickCorpusId(payload.corpus);
      const agent = corpusManager.getAgent(cid);
      if (!agent || !agent.loaded) {
        return send({ error: `corpus "${cid}" not found or not loaded` }, 404);
      }
      const effCfg = mergeCfg(payload.apiConfig || {});
      const stream = req.headers.accept === 'application/x-ndjson' && !payload.canonResearch;
      const controller = stream || payload.canonResearch ? new AbortController() : null;
      if (controller) res.once('close', () => { if (!res.writableEnded) controller.abort(); });
      const onProgress = stream ? step => {
        if (!res.headersSent) res.writeHead(200, { ...getCorsHeaders(req), 'Content-Type': 'application/x-ndjson; charset=utf-8' });
        res.write(JSON.stringify({ step }) + '\n');
      } : null;
      const out = await agent.search(payload, effCfg, { signal: controller?.signal, onProgress });
      const run = payload.canonResearch || payload.roleWiki?.session ? null : recordTreeRun(payload, out);
      console.log(
        `[${new Date().toISOString()}] /tree-search corpus=${cid} maxOrder=${out.max_order ?? '-'} skip=${out.skip} turns=${out.turns} scenes=${out.scenes.length} took=${out.took_ms}ms tokens=${out.usage?.prompt || 0}+${out.usage?.completion || 0}`
      );
      const result = { ...out, run_id: run?.id || '' };
      if (res.headersSent) return res.end(JSON.stringify({ result }) + '\n');
      return send(result);
    } catch (e) {
      if (res.destroyed) return;
      if (res.headersSent) return res.end(JSON.stringify({ error: e.message }) + '\n');
      console.error('[tree-search error]', e);
      return send({ error: e.message }, e.statusCode || 500);
    }
  }

  if (req.method === 'GET' && pathname === '/config') {
    return send(safeCfg());
  }

  if (req.method === 'POST' && pathname === '/config') {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    try {
      const patch = await readJsonBody(req);
      saveCfg(patch);
      return send({ ok: true, config: safeCfg() });
    } catch (e) {
      return send({ error: e.message }, e.statusCode || 400);
    }
  }

  if (req.method === 'POST' && pathname === '/purge-vectors') {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ error: 'origin not allowed' }, 403);
    }
    try {
      let removedFiles = 0;
      let freedBytes = 0;
      if (fs.existsSync(CORPORA_DIR)) {
        for (const ent of fs.readdirSync(CORPORA_DIR, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const dir = path.join(CORPORA_DIR, ent.name);
          for (const f of fs.readdirSync(dir)) {
            if (f === 'toc_vectors.json' || /^toc_vectors\..+\.json$/i.test(f) || /\.vectors\.json$/i.test(f)) {
              const full = path.join(dir, f);
              try {
                const st = fs.statSync(full);
                fs.unlinkSync(full);
                removedFiles += 1;
                freedBytes += st.size || 0;
              } catch (_) {}
            }
          }
        }
      }
      const hadLegacyCfg = Boolean(runtimeCfg.embedBase || runtimeCfg.embedKey || runtimeCfg.embedModel);
      delete runtimeCfg.embedBase;
      delete runtimeCfg.embedKey;
      delete runtimeCfg.embedModel;
      if (hadLegacyCfg && fs.existsSync(CFG_FILE)) {
        try {
          writeJsonAtomic(CFG_FILE, runtimeCfg);
        } catch (_) {}
      }
      return send({ ok: true, removedFiles, freedBytes, clearedConfig: hadLegacyCfg });
    } catch (e) {
      return send({ error: e.message }, 500);
    }
  }

  if (req.method === 'POST' && pathname === '/models') {
    if (!isLocalOrAllowedOrigin(req.headers.origin, req)) {
      return send({ ok: false, error: 'origin not allowed' }, 403);
    }
    try {
      const { baseUrl, apiKey, customHeaders } = await readJsonBody(req);
      const b = cleanApiBaseUrl(baseUrl || runtimeCfg.chatBase || '');
      const hasExplicitKey =
        typeof apiKey === 'string' && Boolean(apiKey.trim()) && !/^\*+$/.test(apiKey.trim());
      const reqBase = normalizeBaseUrl(baseUrl);
      const curBase = normalizeBaseUrl(runtimeCfg.chatBase);
      if (reqBase && reqBase !== curBase && !hasExplicitKey) {
        return send({ ok: false, error: '修改 API Base URL 时请同时输入对应的 API Key（防止旧密钥发送至新地址）' }, 400);
      }
      const k = hasExplicitKey ? apiKey.trim() : runtimeCfg.chatKey;
      const sameBase = !reqBase || reqBase === curBase;
      const effHeaders =
        customHeaders !== undefined
          ? resolveMaskedCustomHeaders(customHeaders, runtimeCfg.customHeaders, sameBase)
          : sameBase
            ? runtimeCfg.customHeaders
            : {};
      if (!b || !k) return send({ ok: false, error: '请先填写 API Base URL 与 API Key' }, 400);
      let parsedBase;
      try {
        parsedBase = new URL(b);
      } catch (_) {
        return send({ ok: false, error: 'API Base URL 格式不合法' }, 400);
      }
      if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
        return send({ ok: false, error: 'API Base URL 仅支持 http: 或 https: 协议' }, 400);
      }
      const r = await fetch(b + '/models', {
        headers: mergeRequestHeaders({ Authorization: 'Bearer ' + k }, effHeaders),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        throw new Error(`HTTP ${r.status}${errTxt ? ': ' + errTxt.slice(0, 120) : ''}`);
      }
      const j = await r.json();
      const rawList = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
      const models = [
        ...new Set(
          rawList
            .map((x) => (typeof x === 'string' ? x : x?.id || String(x?.name || '').replace(/^models\//, '')))
            .map((s) => String(s || '').trim())
            .filter(Boolean)
        ),
      ];
      return send({ ok: true, models });
    } catch (e) {
      return send({ ok: false, error: e.message }, e.statusCode || 400);
    }
  }

  send({ error: 'not found' }, 404);
  } catch (e) {
    if (!res.headersSent) {
      send({ error: e?.message || String(e) }, e instanceof URIError ? 400 : (e?.statusCode || 500));
    }
  }
});

if (!isLoopbackHost(HOST) && !API_TOKEN) {
  console.error(
    `[lorecodex] REFUSING TO START: binding to non-loopback host "${HOST}" without API_TOKEN (--token / API_TOKEN env) would expose all corpora, chat runs, and API keys without authentication.`
  );
  process.exit(1);
}

server.listen(PORT, HOST, () => {
  console.log(`[lorecodex] listening on http://${HOST}:${PORT} (active=${bootAgent ? bootCorpus : 'none'})`);
});
