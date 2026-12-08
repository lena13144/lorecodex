import { $, esc, showToast, state, actions } from './state.js';
import {
  importCorpus,
  upgradeCorpus,
  previewLocalImportFile,
  fetchCorpora,
} from './api.js';
import {
  getModalSeq,
  formatDurationZh,
  renderJobProgressMarkup,
  startModalJobPoll,
  closeModal,
  openDialog,
} from './modal_core.js';

function renderSplitPreviewHtml(report, estimate, { autoUncheckedLlm = false } = {}) {
  if (!report) return '';
  const badgeCls = report.severity === 'error' ? 'err' : report.severity === 'warn' ? 'warn' : 'ok';
  const badgeText = report.severity === 'error' ? '高危异常' : report.severity === 'warn' ? '建议检查' : '切分正常';
  const volLabel = report.hasNamedSeries ? `${Number(report.seriesCount) || 0} 卷` : (report.isLorePack ? '设定集' : '未分卷');
  const statsText = `${volLabel} · ${Number(report.arcCount) || 0} 章 · ${Number(report.sceneCount) || 0} 幕 · ${(Number(report.totalChars) || 0).toLocaleString()} 字 · 均章 ${(Number(report.avgArcChars) || 0).toLocaleString()} 字`;

  const estHtml = estimate && estimate.totalArcs > 0
    ? `<div class="pane-sub" style="margin:0;">若勾选下方 LLM 构建：预计 ${Number(estimate.totalCalls) || 0} 次请求（并发 ${Number(estimate.effectiveWorkers) || 1}）· 参考耗时约 ${formatDurationZh(estimate.estMinMs)} ~ ${formatDurationZh(estimate.estMaxMs)}</div>`
    : '';

  const blockNotice = autoUncheckedLlm
    ? `<div class="split-warn-item err"><b>防误烧护栏已拦截</b>：已自动取消勾选「启用 LLM 智能目录构建」，避免按异常切分白白调用 API。如确认无误仍要构建，可手动重新勾选后再导入。</div>`
    : '';

  const warnsHtml = report.warnings.length
    ? `<div class="split-warns">${report.warnings
        .map((w) => `<div class="split-warn-item ${w.level === 'error' ? 'err' : 'warn'}">${esc(w.message)}</div>`)
        .join('')}</div>`
    : '';

  const cs = report.cleanedSummary;
  const cleanedHtml = cs && cs.items.length
    ? `<details class="split-clean">
        <summary>清洗删除：${cs.items.map((it) => `${esc(it.label)} ${(Number(it.count) || 0).toLocaleString()} ${esc(it.unit)}`).join(' · ')}</summary>
        ${cs.samples.length ? `<div class="split-clean-samples">${cs.samples.map((x) => `<div class="split-clean-row"><span class="split-chip">${esc(x.kind)}</span><code>${esc(x.text)}</code></div>`).join('')}</div>` : ''}
      </details>`
    : '';

  const seriesHtml = report.seriesBreakdown.length
    ? `<div class="split-series-row">${report.seriesBreakdown
        .slice(0, 16)
        .map((s) => `<span class="split-chip">${esc(s.name)} (${Number(s.arcs) || 0}章/${Number(s.scenes) || 0}幕)</span>`)
        .join('')}${report.seriesBreakdown.length > 16 ? `<span class="split-chip">…共 ${report.seriesBreakdown.length} 卷</span>` : ''}</div>`
    : '';

  const samplesHtml = report.sampleArcs.length
    ? `<div class="split-samples">${report.sampleArcs
        .map((item) => {
          if (item.separator) {
            return `<div class="split-sep">··· 省略中间 ${Number(item.omittedCount) || 0} 章 ···</div>`;
          }
          const meta = `${item.series ? esc(item.series) + ' · ' : ''}${Number(item.sceneCount) || 0}幕 / ${(Number(item.chars) || 0).toLocaleString()}字`;
          return `<div class="split-sample-row">
            <div class="split-sample-head">
              <span>[${esc(item.arc_id)}] ${esc(item.title)}</span>
              <span style="font-weight:400;color:var(--ink-muted);">${meta}</span>
            </div>
            ${item.snippet ? `<div class="split-snippet">${esc(item.snippet)}</div>` : ''}
          </div>`;
        })
        .join('')}</div>`
    : '';

  const shouldOpen = report.severity !== 'ok';
  return `
    <div class="split-preview-head">
      <span>切分结构预检（构建前预览）</span>
      <span class="split-badge ${badgeCls}">${badgeText}</span>
    </div>
    <div class="split-stats">${statsText}</div>
    ${estHtml}
    ${blockNotice}
    ${cleanedHtml}
    ${warnsHtml}
    <details ${shouldOpen ? 'open' : ''} style="margin-top:2px;">
      <summary style="cursor:pointer;font-size:11.5px;color:var(--ink-soft);user-select:none;">查看分卷分布与章节抽样（前 5 章 + 尾 2 章）</summary>
      <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
        ${!report.hasNamedSeries && !report.isLorePack ? '<div class="pane-sub" style="margin:0;">提示：未匹配到“第X卷/部/篇”标记，所有章节暂归入同一卷。</div>' : ''}
        ${seriesHtml}
        ${samplesHtml}
      </div>
    </details>
  `;
}

export function suggestCorpusId(stem, existingIds = []) {
  const raw = String(stem || '').trim();
  const ascii = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  let base = ascii;
  if (!base || /[^\x00-\x7f]/.test(raw)) {
    let h = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const suffix = (h >>> 0).toString(36).slice(0, 7);
    base = base ? `${base.slice(0, 32).replace(/-+$/, '')}-${suffix}` : `book-${suffix}`;
  }
  base = base.slice(0, 40).replace(/-+$/, '') || 'custom-book';
  const taken = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 10000; n++) {
    const cand = `${base}-${n}`;
    if (!taken.has(cand)) return cand;
  }
  return `${base}-${Date.now().toString(36).slice(-4)}`;
}

export function openImportModal() {
  let selectedFile = null;

  const mergeOptions = [
    '<option value="">（新建独立设定书库）</option>',
    ...state.corpora.map((c) => `<option value="${esc(c.id)}">并入已有书库：${esc(c.name)} (${esc(c.id)})</option>`),
  ].join('');
  const appendOptions = [
    '<option value="">新建书库</option>',
    ...state.corpora.map((c) => `<option value="${esc(c.id)}">追加到已有书库：${esc(c.name)} (${esc(c.id)})</option>`),
  ].join('');

  const seq = openDialog(`
    <div class="modal-head">
      <span class="modal-title">网页导入建树（小说 / 世界书 / 设定档案）</span>
      <button class="btn-ghost" data-close-modal>✕</button>
    </div>
    <div class="modal-body">
      <div id="impDropzone" class="dropzone">
        <div style="font-weight:600;margin-bottom:4px;">点击选择或拖拽文件到此处</div>
        <div class="pane-sub">支持单文件典籍包 (.lorepack.json)、仅索引分享包 (.loreindex.json)、小说 (.txt / .md / .epub) 或世界书 / 角色卡 (.json)</div>
        <div id="impFileInfo" style="margin-top:8px;font-family:var(--mono);font-size:11.5px;color:var(--seal);"></div>
      </div>
      <input id="impFileInput" type="file" accept=".txt,.md,.epub,.json,.jsonl" style="display:none;" />

      <div id="impIndexSourceWrap" style="display:none;flex-direction:column;gap:6px;padding:10px 12px;border:1px dashed var(--seal);border-radius:var(--radius-sm);background:var(--paper-soft, rgba(160,120,60,0.06));">
        <div style="font-size:12.5px;font-weight:600;">配套本地原著文件（用于与 .loreindex.json 锚点缝合）</div>
        <div class="pane-sub" style="margin:0;">仅索引包不含原著正文；请选择本地自备的 .txt / .md / .epub 原著，系统将按章节名与首句锚点自动对齐并保留全部 LLM 摘要与别名表。</div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button id="impIndexSourceBtn" type="button" class="btn-sm btn-seal">选择本地原著 (.txt / .md / .epub)</button>
          <span id="impIndexSourceInfo" style="font-family:var(--mono);font-size:11.5px;color:var(--ink-soft);">尚未选择原著文件</span>
        </div>
        <input id="impIndexSourceInput" type="file" accept=".txt,.md,.epub" style="display:none;" />
      </div>

      <div class="fld-row-2">
        <div class="fld-group">
          <label class="fld">建树模式</label>
          <select id="impKind" class="fld-sel">
            <option value="novel">长篇小说三级树 (build_novel.py)</option>
            <option value="lore">世界书 / 离散设定 (build_lore.py)</option>
          </select>
        </div>
        <div class="fld-group">
          <label class="fld">目标书库 ID（英文/数字/短横线）</label>
          <input id="impCorpusId" type="text" placeholder="my-novel" />
        </div>
      </div>

      <div class="fld-row-2">
        <div class="fld-group">
          <label class="fld">作品显示名称</label>
          <input id="impName" type="text" placeholder="例如：诡秘之主" />
        </div>
        <div class="fld-group">
          <label class="fld">默认分类标签</label>
          <input id="impCategory" type="text" value="正文" />
        </div>
      </div>

      <div id="impLoreOpts" class="fld-row-2" style="display:none;">
        <div class="fld-group">
          <label class="fld">合并目标（可选单树共生）</label>
          <select id="impMergeInto" class="fld-sel">${mergeOptions}</select>
        </div>
        <div class="fld-group" style="justify-content:flex-end;">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;">
            <input id="impFilterStats" type="checkbox" checked />
            <span>自动过滤游戏战斗数值/广告噪点</span>
          </label>
        </div>
      </div>

      <div id="impLoreEntriesWrap" class="lore-pick" style="display:none;"></div>

      <div id="impNovelOpts" style="display:flex;flex-direction:column;gap:6px;">
        <div class="fld-group">
          <label class="fld">追更 / 追加到已有书库（可选）</label>
          <select id="impAppendTo" class="fld-sel">${appendOptions}</select>
        </div>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;">
          <input id="impCleanAds" type="checkbox" checked />
          <span>清洗网页残留：脚本/样式代码、盗版站广告与网址行、文件头横幅、水印乱码（只删整行噪声，正文句子不动）</span>
        </label>
        <details id="impStripDetails">
          <summary style="cursor:pointer;font-size:12px;color:var(--ink-soft);user-select:none;">自定义剥离规则（可选）</summary>
          <textarea id="impStripBlocks" rows="3" spellcheck="false" style="width:100%;margin-top:6px;font-family:var(--font-mono, monospace);font-size:12px;" placeholder="每行一条：start=起始正则||end=结束正则；只写一个正则则只删匹配的那一行。# 开头为注释。&#10;例：start=^【作者有话说】||end=^【完】"></textarea>
          <div class="pane-sub" style="margin:0;">区块遇到章节标题会自动停止，不会吞掉下一章；修改后会重新预检。</div>
        </details>
      </div>

      <div id="impSplitPreviewWrap" class="split-preview-wrap" style="display:none;"></div>

      <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;justify-content:space-between;font-size:12px;">
        <div style="flex:1;min-width:220px;line-height:1.5;color:var(--ink-soft);">
          <b>两步建库</b>：点击「开始导入」先做免费、秒级离线切分入库；核对结构无误后，再手动点击「开始 LLM 建立目录」（也可稍后在「语料配置 → LLM 目录补全」按卷升级）。
        </div>
        <div class="fld-group" style="width:130px;flex-shrink:0;">
          <label class="fld">LLM 建库并发数</label>
          <input id="impWorkers" type="number" min="1" max="24" value="8" />
        </div>
      </div>

      <div id="impJobWrap" style="display:none;flex-direction:column;gap:6px;">
        ${renderJobProgressMarkup('imp')}
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <div id="impJobStatus" style="font-size:12px;font-weight:600;">准备构建...</div>
          <button id="impStopBtn" type="button" class="btn-sm" style="display:none;">暂停并保存断点</button>
        </div>
        <div id="impJobLogs" class="job-logs"></div>
      </div>
    </div>
    <div class="modal-foot">
      <button id="impStartLlmBtn" class="btn-seal" style="display:none;">开始 LLM 建立目录</button>
      <button id="impDoneSwitchBtn" class="btn-seal" style="display:none;">立即打开新书库</button>
      <button data-close-modal>关闭</button>
      <button id="impStartBtn" class="btn-seal">开始导入</button>
    </div>
  `);

  const updateModeUi = () => {
    const isLore = $('#impKind').value === 'lore';
    $('#impLoreOpts').style.display = isLore ? 'grid' : 'none';
    const novelOpts = $('#impNovelOpts');
    if (novelOpts) novelOpts.style.display = isLore ? 'none' : 'flex';
    const pick = $('#impLoreEntriesWrap');
    if (pick && !isLore) { pick.style.display = 'none'; pick.innerHTML = ''; loreEntries = null; }
    if (isLore && $('#impCategory').value === '正文') $('#impCategory').value = '档案设定';
    if (!isLore && $('#impCategory').value === '档案设定') $('#impCategory').value = '正文';
  };

  const LOREINDEX_NAME_RE = /\.loreindex(?:\s*\(\d+\)|[-_]\d+)?\.json$/i;
  const LOREPACK_NAME_RE = /\.lorepack(?:\s*\(\d+\)|[-_]\d+)?\.json$/i;
  const BUNDLE_SUFFIX_RE = /\.(?:lorepack|loreindex)(?:\s*\(\d+\)|[-_]\d+)?\.json$/i;
  const LOREINDEX_FORMAT_RE = /"format"\s*:\s*"lorecodex-index-v\d+"/;

  const detectJsonBundleKind = async (file) => {
    if (!file) return null;
    const name = String(file.name || '');
    if (LOREINDEX_NAME_RE.test(name)) return 'loreindex';
    if (LOREPACK_NAME_RE.test(name)) return 'lorepack';
    if (!name.toLowerCase().endsWith('.json')) return null;
    try {
      const head = await file.slice(0, 8192).text();
      const tail = file.size > 8192 ? await file.slice(Math.max(8192, file.size - 4096)).text() : '';
      if (LOREINDEX_FORMAT_RE.test(head) || LOREINDEX_FORMAT_RE.test(tail)) return 'loreindex';
      if (/"indexData"\s*:/.test(head)) {
        if (file.size > 32 * 1024 * 1024) return 'lorepack';
        const full = await file.text();
        return /"textsData"\s*:/.test(full) ? 'lorepack' : 'loreindex';
      }
    } catch (_) {
      // Ignore read errors and fall through to normal handling
    }
    return null;
  };

  let previewSeq = 0;
  let fileSelectSeq = 0;
  let selectedBundleKind = null;
  // 世界书条目勾选：null 表示未解析（非世界书或解析失败），此时按旧行为导入已启用条目。
  let loreEntries = null;
  let loreChecked = new Set();
  const LORE_STATE_LABEL = { constant: '常驻（绿灯）', keyword: '关键词（蓝灯）', disabled: '未启用' };
  const selectedLoreUids = () => (loreEntries ? [...loreChecked] : null);
  const renderLorePicker = () => {
    const wrap = $('#impLoreEntriesWrap');
    if (!wrap) return;
    if (!loreEntries || !loreEntries.length) { wrap.style.display = 'none'; wrap.innerHTML = ''; return; }
    const count = (st) => loreEntries.filter((e) => e.state === st).length;
    const picked = (st) => loreEntries.filter((e) => e.state === st && loreChecked.has(e.uid)).length;
    const groups = ['constant', 'keyword', 'disabled'].filter((st) => count(st) > 0);
    wrap.innerHTML = `
      <div class="lore-pick-head">
        <span>选择要交给 LoreCodex 检索的条目（已选 ${loreChecked.size} / ${loreEntries.length}）</span>
        <span class="lore-pick-actions">
          ${groups.map((st) => `<button type="button" class="btn-sm" data-lore-toggle="${st}">${picked(st) === count(st) ? '取消' : '全选'}${LORE_STATE_LABEL[st]}</button>`).join('')}
        </span>
      </div>
      <div class="pane-sub" style="margin:0;">只读取文件，不会改动酒馆里的世界书。已启用的条目导入后酒馆仍会照常注入；若想改为按需检索，请导入后在世界书里关闭它们。人设、写作规则这类每轮都要遵守的内容建议继续留在世界书。</div>
      <div class="lore-pick-list">
        ${loreEntries.map((e) => `<label class="lore-pick-row${e.noise ? ' is-noise' : ''}">
            <input type="checkbox" data-lore-uid="${esc(e.uid)}" ${loreChecked.has(e.uid) ? 'checked' : ''} />
            <span class="lore-state lore-state-${e.state}">${LORE_STATE_LABEL[e.state]}</span>
            <span class="lore-title">${esc(e.title)}</span>
            <span class="lore-meta">${e.noise ? esc(e.noise) + ' · ' : ''}${(Number(e.chars) || 0).toLocaleString()} 字</span>
          </label>`).join('')}
      </div>`;
    wrap.style.display = 'flex';
    wrap.querySelectorAll('[data-lore-uid]').forEach((cb) => cb.addEventListener('change', () => {
      if (cb.checked) loreChecked.add(cb.dataset.loreUid); else loreChecked.delete(cb.dataset.loreUid);
      renderLorePicker();
      if (selectedFile) runFileSplitPreview(selectedFile, { keepLoreSelection: true });
    }));
    wrap.querySelectorAll('[data-lore-toggle]').forEach((btn) => btn.addEventListener('click', () => {
      const st = btn.dataset.loreToggle;
      const all = loreEntries.filter((e) => e.state === st);
      const on = all.some((e) => !loreChecked.has(e.uid));
      all.forEach((e) => (on ? loreChecked.add(e.uid) : loreChecked.delete(e.uid)));
      renderLorePicker();
      if (selectedFile) runFileSplitPreview(selectedFile, { keepLoreSelection: true });
    }));
  };

  const runFileSplitPreview = async (file, { keepLoreSelection = false } = {}) => {
    const wrap = $('#impSplitPreviewWrap');
    if (!wrap) return;
    if (!file || selectedBundleKind === 'lorepack' || selectedBundleKind === 'loreindex' || LOREPACK_NAME_RE.test(file.name) || LOREINDEX_NAME_RE.test(file.name)) {
      wrap.style.display = 'none';
      wrap.innerHTML = '';
      return;
    }
    const pSeq = ++previewSeq;
    wrap.style.display = 'flex';
    wrap.innerHTML = '<div class="pane-sub" style="margin:0;">正在解析并预检切分结构...</div>';
    try {
      const ab = await file.arrayBuffer();
      if (pSeq !== previewSeq) return;
      const res = await previewLocalImportFile({
        filename: file.name,
        buffer: ab,
        kind: $('#impKind').value,
        corpusId: $('#impCorpusId').value.trim() || 'preview',
        name: $('#impName').value.trim() || file.name,
        category: $('#impCategory').value.trim(),
        workers: Math.min(Math.max(Number($('#impWorkers')?.value) || 8, 1), 24),
        cleanAds: $('#impCleanAds')?.checked !== false,
        stripBlocks: $('#impStripBlocks')?.value || '',
        selectedUids: keepLoreSelection ? selectedLoreUids() : null,
        filterGameStats: $('#impKind').value === 'lore' ? $('#impFilterStats').checked : false,
      });
      if (pSeq !== previewSeq) return;
      if (!keepLoreSelection) {
        loreEntries = Array.isArray(res?.loreEntries) && res.loreEntries.length ? res.loreEntries : null;
        // 默认全选。只有「样式/变量脚本」「内容过短」默认不勾；「游戏数值/运营文案」是关键词启发式，
        // 剧情原文也可能命中（如“维护”“掩体”），只在勾选「过滤数值/噪点」时才取消。
        const filterOn = $('#impFilterStats')?.checked;
        loreChecked = new Set((loreEntries || []).filter((e) => !e.noise || (e.noise === '游戏数值/运营文案' && !filterOn)).map((e) => e.uid));
        renderLorePicker();
        if (loreEntries) {
          // 首次预检按旧规则跑；勾选集合确定后再按勾选重跑一次，保证统计和导入一致。
          return runFileSplitPreview(file, { keepLoreSelection: true });
        }
      }
      if (!res?.ok || !res.report) {
        if (res?.error) {
          wrap.innerHTML = `<div class="split-warn-item err">${esc(res.error)}</div>`;
          wrap.style.display = 'flex';
          return;
        }
        wrap.style.display = 'none';
        wrap.innerHTML = '';
        return;
      }
      wrap.innerHTML = renderSplitPreviewHtml(res.report, res.estimate, { autoUncheckedLlm: false });
      wrap.style.display = 'flex';
    } catch (_) {
      if (pSeq === previewSeq) {
        wrap.style.display = 'none';
        wrap.innerHTML = '';
      }
    }
  };

  $('#impKind').addEventListener('change', () => {
    updateModeUi();
    if (selectedFile) runFileSplitPreview(selectedFile);
  });
  $('#impWorkers')?.addEventListener('input', () => {
    if (selectedFile) runFileSplitPreview(selectedFile);
  });
  $('#impFilterStats')?.addEventListener('change', () => {
    if (!loreEntries) return;
    // 勾选「过滤数值/噪点」时同步取消疑似噪声条目，取消勾选时恢复。
    const on = $('#impFilterStats').checked;
    loreEntries.filter((e) => e.noise === '游戏数值/运营文案').forEach((e) => (on ? loreChecked.delete(e.uid) : loreChecked.add(e.uid)));
    renderLorePicker();
    if (selectedFile) runFileSplitPreview(selectedFile, { keepLoreSelection: true });
  });
  $('#impCleanAds')?.addEventListener('change', () => {
    if (selectedFile) runFileSplitPreview(selectedFile);
  });
  let stripPreviewTimer = null;
  $('#impStripBlocks')?.addEventListener('input', () => {
    clearTimeout(stripPreviewTimer);
    stripPreviewTimer = setTimeout(() => { if (selectedFile) runFileSplitPreview(selectedFile); }, 500);
  });

  let lastAutoSlug = '';
  let lastAutoName = '';

  const handleFile = async (file) => {
    if (!file) return;
    const fSeq = ++fileSelectSeq;
    selectedFile = file;
    const bundleKind = await detectJsonBundleKind(file);
    if (fSeq !== fileSelectSeq || seq !== getModalSeq()) return;
    selectedBundleKind = bundleKind;
    const startLlmBtn = $('#impStartLlmBtn');
    if (startLlmBtn) {
      startLlmBtn.style.display = 'none';
      startLlmBtn.disabled = false;
      startLlmBtn.textContent = '开始 LLM 建立目录';
    }
    const lower = file.name.toLowerCase();
    const isLorepack = bundleKind === 'lorepack';
    const isLoreIndex = bundleKind === 'loreindex';
    const idxSrcWrap = $('#impIndexSourceWrap');
    if (idxSrcWrap) idxSrcWrap.style.display = isLoreIndex ? 'flex' : 'none';
    if (!isLoreIndex) {
      selectedIndexSourceFile = null;
      const srcInfo = $('#impIndexSourceInfo');
      if (srcInfo) srcInfo.textContent = '尚未选择原著文件';
    }
    if (isLoreIndex) {
      $('#impFileInfo').textContent = `已选择仅索引包: ${file.name} (${(file.size / 1024).toFixed(1)} KB)，请在下方选择配套本地原著后点击「开始导入」`;
    } else if (isLorepack) {
      $('#impFileInfo').textContent = `已选择典籍包: ${file.name} (${(file.size / 1024 / 1024).toFixed(2)} MB)，点击下方「开始导入」即可直接入库`;
    } else {
      $('#impFileInfo').textContent = `已选择: ${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
    }
    const startBtn = $('#impStartBtn');
    if (startBtn) startBtn.disabled = false;
    const stem = file.name.replace(BUNDLE_SUFFIX_RE, '').replace(/\.[^.]+$/, '');
    const slug = suggestCorpusId(stem, state.corpora.map((c) => c.id));
    const curId = $('#impCorpusId').value.trim();
    const curName = $('#impName').value.trim();
    if (!curId || curId === lastAutoSlug) {
      $('#impCorpusId').value = slug;
      lastAutoSlug = slug;
    }
    if (!curName || curName === lastAutoName) {
      $('#impName').value = stem;
      lastAutoName = stem;
    }
    if (isLoreIndex) $('#impKind').value = 'novel';
    else if (isLorepack || lower.endsWith('.json') || lower.endsWith('.jsonl')) $('#impKind').value = 'lore';
    else $('#impKind').value = 'novel';
    updateModeUi();
    runFileSplitPreview(file);
  };

  let selectedIndexSourceFile = null;
  const idxSrcInput = $('#impIndexSourceInput');
  $('#impIndexSourceBtn')?.addEventListener('click', () => {
    if (!idxSrcInput) return;
    idxSrcInput.value = '';
    idxSrcInput.click();
  });
  idxSrcInput?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    selectedIndexSourceFile = f;
    const srcInfo = $('#impIndexSourceInfo');
    if (srcInfo) srcInfo.textContent = `${f.name} (${(f.size / 1024).toFixed(1)} KB)`;
  });

  const dz = $('#impDropzone');
  const fi = $('#impFileInput');
  dz.addEventListener('click', () => {
    fi.value = '';
    fi.click();
  });
  fi.addEventListener('change', (e) => handleFile(e.target.files?.[0]));
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    handleFile(e.dataTransfer?.files?.[0]);
  });

  const readBase64 = (file) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf('base64,');
        resolve(idx >= 0 ? res.slice(idx + 7) : res);
      };
      reader.onerror = () => reject(new Error('文件读取失败'));
      reader.readAsDataURL(file);
    });

  $('#impStartBtn').addEventListener('click', async () => {
    if (!selectedFile) {
      fi.value = '';
      fi.click();
      return;
    }
    const kind = $('#impKind').value;
    const appendTo = kind === 'novel' ? ($('#impAppendTo')?.value || '') : '';
    const mergeInto = kind === 'lore' ? $('#impMergeInto').value : '';
    const corpusId = (appendTo || mergeInto || $('#impCorpusId').value).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(corpusId)) {
      return showToast('书库 ID 仅支持英文/数字/连字符', 'err');
    }
    if (!mergeInto && !appendTo) {
      const dup = state.corpora.find((c) => c.id === corpusId);
      if (dup && !window.confirm(`书库「${dup.name || dup.id}」(${corpusId}) 已存在，继续导入将覆盖原有内容。\n如需保留两本书，请点取消并修改「目标书库 ID」。确定覆盖吗？`)) {
        return;
      }
    }
    const startBtn = $('#impStartBtn');
    startBtn.disabled = true;
    $('#impJobWrap').style.display = 'flex';
    $('#impJobStatus').textContent = '正在读取文件并启动导入...';

    try {
      const detectedKind = selectedBundleKind || (await detectJsonBundleKind(selectedFile));
      const isLoreIndex = detectedKind === 'loreindex' || LOREINDEX_NAME_RE.test(selectedFile.name);
      if (isLoreIndex && !selectedIndexSourceFile) {
        startBtn.disabled = false;
        $('#impJobWrap').style.display = 'none';
        return showToast('请先选择配套的本地原著文件 (.txt / .md / .epub)', 'err');
      }
      const contentBase64 = await readBase64(selectedFile);
      const sourceContentBase64 = isLoreIndex && selectedIndexSourceFile ? await readBase64(selectedIndexSourceFile) : '';
      if (seq !== getModalSeq()) return;
      const isLorepack = detectedKind === 'lorepack' || LOREPACK_NAME_RE.test(selectedFile.name);
      const res = await importCorpus({
        kind,
        corpusId,
        name: $('#impName').value.trim() || corpusId,
        filename: selectedFile.name,
        isLoreIndex,
        contentBase64,
        sourceFilename: isLoreIndex && selectedIndexSourceFile ? selectedIndexSourceFile.name : '',
        sourceContentBase64,
        category: $('#impCategory').value.trim(),
        mergeInto,
        appendTo,
        useLlm: false,
        workers: Math.min(Math.max(Number($('#impWorkers')?.value) || 8, 1), 24),
        allowLlmOnAnomaly: false,
        filterGameStats: $('#impFilterStats').checked,
        cleanAds: $('#impCleanAds')?.checked !== false,
        stripBlocks: $('#impStripBlocks')?.value || '',
        selectedUids: kind === 'lore' && !isLorepack && !isLoreIndex ? selectedLoreUids() : null,
      });
      if (seq !== getModalSeq()) return;

      const jobId = res.job.id;
      const targetId = res.job.corpusId;
      const startLlmBtn = $('#impStartLlmBtn');
      const switchBtn = $('#impDoneSwitchBtn');

      const attachManualLlmUpgrade = (upgJob) => {
        startModalJobPoll({
          jobId: upgJob.id,
          initialJob: upgJob,
          progPrefix: 'imp',
          logsEl: $('#impJobLogs'),
          statusEl: $('#impJobStatus'),
          stopBtnEl: $('#impStopBtn'),
          runningText: (j) => {
            const p = j?.progress;
            if (p && p.totalCalls > 0) {
              const etaStr = p.etaMs !== null && p.etaMs !== undefined ? ` · 剩余约 ${formatDurationZh(p.etaMs)}` : '';
              return `正在执行 LLM 建立目录 (${p.percent}%${etaStr})...`;
            }
            return `正在执行 LLM 建立目录 (${j.kind})...`;
          },
          onDone: async (j) => {
            state.sceneCache.clear();
            const listRes = await fetchCorpora();
            state.corpora = listRes.corpora || [];
            showToast(`书库「${targetId}」LLM 智能目录构建完成！`, 'ok');
            if (seq !== getModalSeq()) return;
            $('#impJobStatus').textContent = `LLM 目录构建完成（耗时 ${formatDurationZh(j?.progress?.elapsedMs)}）！书库 "${targetId}" 已就绪`;
            if (startLlmBtn) startLlmBtn.style.display = 'none';
            switchBtn.style.display = 'inline-flex';
          },
          onAborted: async () => {
            state.sceneCache.clear();
            const listRes = await fetchCorpora();
            state.corpora = listRes.corpora || [];
            showToast(`书库「${targetId}」已保存断点，可随时继续`, 'ok');
            if (seq !== getModalSeq()) return;
            $('#impJobStatus').textContent = `已暂停 LLM 建立目录并保存断点，可随时点击「继续 LLM 建立目录」续传`;
            if (startLlmBtn) {
              startLlmBtn.disabled = false;
              startLlmBtn.textContent = '继续 LLM 建立目录';
              startLlmBtn.style.display = 'inline-flex';
            }
          },
          onError: (j) => {
            if (seq !== getModalSeq()) return;
            $('#impJobStatus').textContent = `LLM 目录构建失败: ${j.error}`;
            if (startLlmBtn) startLlmBtn.disabled = false;
          },
        });
      };

      startModalJobPoll({
        jobId,
        initialJob: res.job,
        progPrefix: 'imp',
        logsEl: $('#impJobLogs'),
        statusEl: $('#impJobStatus'),
        stopBtnEl: $('#impStopBtn'),
        runningText: (job) => `正在离线切分入库 (${job.kind})...`,
        onDone: async (job) => {
          state.sceneCache.clear();
          const listRes = await fetchCorpora();
          state.corpora = listRes.corpora || [];
          const canManualLlm = kind === 'novel' && !isLorepack;
          showToast(
            canManualLlm ? `书库「${targetId}」已离线入库，确认无误后可手动启动 LLM 建目录` : `书库「${targetId}」导入成功！`,
            'ok'
          );
          if (seq !== getModalSeq()) return;
          const wrap = $('#impSplitPreviewWrap');
          if (wrap && !wrap.innerHTML.trim() && job?.structureReport) {
            wrap.innerHTML = renderSplitPreviewHtml(job.structureReport, null);
            wrap.style.display = 'flex';
          }
          $('#impJobStatus').textContent = canManualLlm
            ? `离线切分完成（耗时 ${formatDurationZh(job?.progress?.elapsedMs)}）！书库 "${targetId}" 已入库，请确认结构无误后点击「开始 LLM 建立目录」`
            : `导入完成（耗时 ${formatDurationZh(job?.progress?.elapsedMs)}）！书库 "${targetId}" 已入库`;
          if (kind === 'lore' && loreEntries) {
            const activeImported = loreEntries.filter((e) => e.state !== 'disabled' && loreChecked.has(e.uid)).length;
            if (activeImported > 0) {
              $('#impJobStatus').textContent += `。其中 ${activeImported} 条在酒馆世界书里仍是启用状态，会继续常驻或按关键词注入；如需改由 LoreCodex 按需检索，请在世界书里关闭它们`;
            }
          }
          startBtn.disabled = false;
          switchBtn.style.display = 'inline-flex';
          switchBtn.onclick = async () => {
            await actions.switchCorpus?.(targetId);
            closeModal();
          };
          if (startLlmBtn && canManualLlm) {
            startLlmBtn.style.display = 'inline-flex';
            startLlmBtn.disabled = false;
            startLlmBtn.textContent = '开始 LLM 建立目录';
            startLlmBtn.onclick = async () => {
              startLlmBtn.disabled = true;
              $('#impJobStatus').textContent = '正在提交 LLM 目录构建任务...';
              try {
                const upgRes = await upgradeCorpus(targetId, {
                  workers: Math.min(Math.max(Number($('#impWorkers')?.value) || 8, 1), 24),
                  skipMeta: false,
                  force: false,
                });
                if (seq !== getModalSeq()) return;
                attachManualLlmUpgrade(upgRes.job);
              } catch (e) {
                if (seq !== getModalSeq()) return;
                $('#impJobStatus').textContent = '提交 LLM 任务失败: ' + e.message;
                startLlmBtn.disabled = false;
              }
            };
          }
        },
        onAborted: async () => {
          state.sceneCache.clear();
          const listRes = await fetchCorpora();
          state.corpora = listRes.corpora || [];
          showToast(`书库「${targetId}」已保存断点，打开后可在语料配置继续补全`, 'ok');
          if (seq !== getModalSeq()) return;
          const swBtn = $('#impDoneSwitchBtn');
          swBtn.style.display = 'inline-flex';
          swBtn.onclick = async () => {
            await actions.switchCorpus?.(targetId);
            closeModal();
          };
          startBtn.disabled = false;
        },
        onError: (job) => {
          if (seq !== getModalSeq()) return;
          $('#impJobStatus').textContent = `构建失败: ${job.error}`;
          startBtn.disabled = false;
        },
      });
    } catch (e) {
      if (seq !== getModalSeq()) return;
      $('#impJobStatus').textContent = '提交失败: ' + e.message;
      startBtn.disabled = false;
    }
  });

  fi.click();
}
