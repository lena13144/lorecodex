import { $ } from './state.js';
import { cancelJob, fetchJob } from './api.js';

let activeModalPoll = null;
let modalSeq = 0;

export function getModalSeq() {
  return modalSeq;
}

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

export function renderJobProgressMarkup(prefix) {
  return `
    <div id="${prefix}ProgWrap" class="job-prog-wrap">
      <div class="job-prog-head">
        <span id="${prefix}ProgTitle" class="job-prog-title">准备构建...</span>
        <span id="${prefix}ProgTime" class="job-prog-time">已用 0秒</span>
      </div>
      <div class="job-prog-track">
        <div id="${prefix}ProgFill" class="job-prog-fill running indeterminate"></div>
      </div>
      <div class="job-prog-sub">
        <span id="${prefix}ProgCur" class="job-prog-cur">等待开始...</span>
        <span id="${prefix}ProgMeta"></span>
      </div>
    </div>
  `;
}

export function renderJobProgressUi(prefix, job, fallbackStartMs) {
  const wrap = $(`#${prefix}ProgWrap`);
  if (!wrap) return;
  const fill = $(`#${prefix}ProgFill`);
  const titleEl = $(`#${prefix}ProgTitle`);
  const timeEl = $(`#${prefix}ProgTime`);
  const curEl = $(`#${prefix}ProgCur`);
  const metaEl = $(`#${prefix}ProgMeta`);

  const now = Date.now();
  const startedAtMs = job?.progress?.startedAtMs || (job?.startedAt ? Date.parse(job.startedAt) : fallbackStartMs) || now;
  const status = job?.status || 'running';

  let prog = job?.progress || null;
  if (!prog) {
    // Fallback for external Node server jobs that only emit logs like "[12/100] ..."
    const logs = Array.isArray(job?.logs) ? job.logs : [];
    let parsedDone = 0;
    let parsedTotal = 0;
    let lastLine = logs[logs.length - 1] || '';
    for (let i = logs.length - 1; i >= 0; i--) {
      const m = String(logs[i] || '').match(/\[(\d+)\/(\d+)\]/);
      if (m) {
        parsedDone = Number(m[1]);
        parsedTotal = Number(m[2]);
        lastLine = logs[i];
        break;
      }
    }
    const elapsed = Math.max(0, now - startedAtMs);
    const pct = status === 'done'
      ? 100
      : (parsedTotal > 0 ? Math.min(99.9, Number(((parsedDone / parsedTotal) * 100).toFixed(1))) : null);
    const etaMs = status === 'done'
      ? 0
      : (parsedDone > 0 && parsedTotal > parsedDone ? Math.round((elapsed / parsedDone) * (parsedTotal - parsedDone)) : null);
    prog = {
      phase: status === 'done' ? 'done' : 'arcs',
      percent: pct,
      doneArcs: parsedDone,
      totalArcs: parsedTotal,
      doneCalls: parsedDone,
      totalCalls: parsedTotal,
      elapsedMs: elapsed,
      etaMs,
      startedAtMs,
      currentLabel: lastLine || '服务端处理中...',
    };
  }

  const modeClass = status === 'done'
    ? 'done'
    : status === 'aborted'
      ? 'paused'
      : status === 'error'
        ? 'err'
        : 'running';
  fill.classList.remove('running', 'indeterminate', 'done', 'paused', 'err');
  fill.classList.add(modeClass);

  const hasPct = prog.percent !== null && prog.percent !== undefined && Number.isFinite(Number(prog.percent));
  if (!hasPct && status === 'running') {
    fill.classList.add('indeterminate');
  } else {
    const pct = status === 'done' ? 100 : Math.min(100, Math.max(0, Number(prog.percent) || 0));
    fill.style.width = `${pct.toFixed(1)}%`;
  }

  const elapsedMs = status === 'running'
    ? Math.max(0, now - startedAtMs)
    : Math.max(0, Number(prog.elapsedMs ?? (now - startedAtMs)));

  let etaPart = '';
  if (status === 'done') {
    etaPart = '已完成';
  } else if (status === 'aborted') {
    etaPart = '已暂停';
  } else if (status === 'error') {
    etaPart = '已中断';
  } else if (prog.etaMs !== null && prog.etaMs !== undefined) {
    const sinceUpd = prog.updatedAtMs ? Math.max(0, now - prog.updatedAtMs) : 0;
    const liveEta = Math.max(0, Number(prog.etaMs) - sinceUpd);
    etaPart = `剩余约 ${formatDurationZh(liveEta)}`;
  } else if (prog.estMaxMs > 0) {
    etaPart = `参考 ${formatDurationZh(prog.estMinMs)}~${formatDurationZh(prog.estMaxMs)}`;
  } else {
    etaPart = '测速中...';
  }

  const pctStr = hasPct ? `${(status === 'done' ? 100 : Number(prog.percent)).toFixed(1)}%` : '进行中';
  const arcSpan = Number(prog.totalArcs) > 0 ? ` (${prog.doneArcs || 0}/${prog.totalArcs} 章)` : '';
  if (status === 'done') {
    titleEl.textContent = `构建完成 · 100.0%${arcSpan}`;
  } else if (status === 'aborted') {
    titleEl.textContent = `已暂停并保存断点 · ${pctStr}${arcSpan}`;
  } else if (status === 'error') {
    titleEl.textContent = `构建中断（断点已保存）· ${pctStr}${arcSpan}`;
  } else if (prog.phase === 'series_meta') {
    titleEl.textContent = `提炼全卷总览 · ${pctStr} (${prog.doneSeries || 0}/${prog.totalSeries || 0} 卷)`;
  } else if (prog.phase === 'init') {
    titleEl.textContent = `准备构建 · ${prog.currentLabel || '解析文本中...'}`;
  } else {
    titleEl.textContent = `正在构建 LLM 目录 · ${pctStr}${arcSpan}`;
  }

  timeEl.textContent = `已用 ${formatDurationZh(elapsedMs)} · ${etaPart}`;
  curEl.textContent = prog.currentLabel || '处理中...';

  const reqPart = Number(prog.totalCalls) > 0 ? `请求 ${prog.doneCalls || 0}/${prog.totalCalls}` : '';
  const avgPart = prog.avgCallMs ? ` · 均速 ${(prog.avgCallMs / 1000).toFixed(1)}s/次` : '';
  metaEl.textContent = `${reqPart}${avgPart}`;
}

export function getExpectedParentOrigin() {
  try {
    if (document.referrer) {
      const origin = new URL(document.referrer).origin;
      if (origin && origin !== 'null') return origin;
    }
  } catch (_) {}
  return window.location.origin;
}

export function requestStParent(type, extra = {}, expectedReplyType = '', timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    if (window.parent === window) {
      reject(new Error('当前未在酒馆内嵌模式下运行'));
      return;
    }
    const expectedOrigin = getExpectedParentOrigin();
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMsg);
      reject(new Error('与酒馆扩展通信超时'));
    }, timeoutMs);
    const onMsg = (ev) => {
      if (ev.source !== window.parent || ev.origin !== expectedOrigin) return;
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      if (expectedReplyType && d.type !== expectedReplyType) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMsg);
      resolve(d);
    };
    window.addEventListener('message', onMsg);
    window.parent.postMessage({ type, ...extra }, expectedOrigin);
  });
}

export function clearModalPoll() {
  if (activeModalPoll) {
    clearInterval(activeModalPoll);
    activeModalPoll = null;
  }
}

export function startModalJobPoll({
  jobId,
  initialJob,
  progPrefix,
  logsEl,
  statusEl,
  stopBtnEl,
  runningText,
  onDone,
  onAborted,
  onError,
}) {
  clearModalPoll();
  const pollSeq = modalSeq;
  const fallbackStartMs = Date.now();
  if (progPrefix && initialJob) {
    renderJobProgressUi(progPrefix, initialJob, fallbackStartMs);
  }
  if (stopBtnEl) {
    stopBtnEl.style.display = initialJob?.canCancel ? 'inline-flex' : 'none';
    stopBtnEl.disabled = false;
    stopBtnEl.onclick = () => {
      stopBtnEl.disabled = true;
      cancelJob(jobId);
      if (statusEl) statusEl.textContent = '正在暂停并写入断点，请稍候...';
    };
  }

  let consecutiveErrors = 0;
  let inFlight = false;
  activeModalPoll = setInterval(async () => {
    if (pollSeq !== modalSeq) {
      clearModalPoll();
      return;
    }
    if (inFlight) return;
    inFlight = true;
    try {
      const jr = await fetchJob(jobId);
      if (pollSeq !== modalSeq) {
        clearModalPoll();
        return;
      }
      consecutiveErrors = 0;
      const job = jr.job;
      if (progPrefix) {
        renderJobProgressUi(progPrefix, job, fallbackStartMs);
      }
      if (logsEl) {
        logsEl.textContent = (job.logs || []).join('\n');
        logsEl.scrollTop = logsEl.scrollHeight;
      }
      if (job.status === 'done') {
        clearModalPoll();
        if (stopBtnEl) stopBtnEl.style.display = 'none';
        if (onDone) await onDone(job);
      } else if (job.status === 'aborted') {
        clearModalPoll();
        if (stopBtnEl) stopBtnEl.style.display = 'none';
        if (statusEl) statusEl.textContent = '已暂停并保存断点（已完成章节已入库，可随时继续）';
        if (onAborted) await onAborted(job);
      } else if (job.status === 'error') {
        clearModalPoll();
        if (stopBtnEl) stopBtnEl.style.display = 'none';
        if (statusEl) statusEl.textContent = `任务失败: ${job.error}`;
        if (onError) await onError(job);
      } else if (statusEl) {
        statusEl.textContent = runningText ? runningText(job) : `正在运行 (${job.kind})...`;
      }
    } catch (e) {
      if (pollSeq !== modalSeq) {
        clearModalPoll();
        return;
      }
      consecutiveErrors += 1;
      const msg = e?.message || String(e || '轮询任务状态失败');
      const isNotFound = /404|not found/i.test(msg);
      if (isNotFound || consecutiveErrors >= 5) {
        clearModalPoll();
        if (stopBtnEl) stopBtnEl.style.display = 'none';
        if (statusEl) statusEl.textContent = `任务轮询失败: ${msg}`;
        if (onError) await onError({ id: jobId, status: 'error', error: msg });
      }
    } finally {
      inFlight = false;
    }
  }, 500);
}

export function bindCloseButtons(root = $('#modalDialog')) {
  root?.querySelectorAll('[data-close-modal]').forEach((b) => b.addEventListener('click', closeModal));
}

export function closeModal() {
  ++modalSeq;
  clearModalPoll();
  $('#modalBackdrop').classList.remove('open');
  $('#modalDialog').className = 'modal-dialog';
  $('#modalDialog').innerHTML = '';
}

export function openDialog(html, extraClass = '') {
  clearModalPoll();
  const seq = ++modalSeq;
  const dlg = $('#modalDialog');
  dlg.className = `modal-dialog ${extraClass}`.trim();
  dlg.innerHTML = html;
  $('#modalBackdrop').classList.add('open');
  bindCloseButtons(dlg);
  return seq;
}
