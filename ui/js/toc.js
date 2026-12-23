import {
  $,
  esc,
  fmtChars,
  state,
  actions,
  corpusName,
  getMarks,
  showToast,
  expandSearchAliases,
  expandGrepQueryTerms,
  highlightEscapedText,
} from './state.js';
import { fetchGrep, loadCharacters, editCharacters } from './api.js';
import { openDialog, closeModal } from './modal_core.js';

let grepTimer = null;
let grepSeq = 0;
let tocListWired = false;
let toneExpanded = false;
let castManageMode = false;
let lastPeopleList = [];
const castSelected = new Set();
const TONE_COLLAPSE_LIMIT = 12;

export function resetToneExpanded() {
  toneExpanded = false;
}

export function resetCastManage() {
  castManageMode = false;
  castSelected.clear();
  updateCastControls();
}

function updateCastControls() {
  const isChars = state.searchMode === 'chars';
  const btn = $('#castManageBtn');
  const bar = $('#castBulkBar');
  if (btn) {
    btn.style.display = isChars ? '' : 'none';
    btn.textContent = castManageMode ? '完成' : '整理';
    btn.classList.toggle('active-toggle', castManageMode);
  }
  if (bar) {
    bar.style.display = isChars && castManageMode ? 'flex' : 'none';
  }
  const info = $('#castBulkInfo');
  if (info) info.textContent = `已选 ${castSelected.size} 人`;
  const mergeBtn = $('#castBulkMergeBtn');
  const delBtn = $('#castBulkDeleteBtn');
  if (mergeBtn) mergeBtn.disabled = castSelected.size < 1;
  if (delBtn) delBtn.disabled = castSelected.size < 1;
}

async function applyCharacterMutationAndRefresh(payload, { deletedNames = [] } = {}) {
  const cid = state.corpusId;
  if (!cid) return;
  const res = await editCharacters(cid, payload);
  for (const n of deletedNames) castSelected.delete(n);
  if (payload.action === 'merge') {
    for (const n of payload.sources || []) castSelected.delete(n);
  }
  if (payload.action === 'rename') {
    castSelected.delete(payload.from);
  }
  if (actions.loadCorpusIndex) {
    await actions.loadCorpusIndex(cid);
  }
  if (payload.action === 'rename' || payload.action === 'merge') {
    const target = res.targetName;
    if (target) actions.openCharacter?.(target);
    showToast(
      payload.action === 'rename'
        ? `已改名为「${target}」`
        : `已合并 ${res.mergedCount || 1} 个人名到「${target}」`,
      'ok'
    );
  } else if (payload.action === 'split') {
    const target = res.targetName;
    const moved = res.movedScenes || 0;
    const shared = res.sharedScenes || 0;
    if (moved + shared > 0 && target) {
      actions.openCharacter?.(target);
      showToast(`已拆出「${target}」（独立 ${moved} 幕，同场 ${shared} 幕）`, 'ok');
    } else {
      if (state.view.type === 'character' && state.view.name) {
        actions.openCharacter?.(state.view.name);
      } else {
        renderToc();
      }
      showToast(`已从「${payload.from}」解绑「${target}」（原文未命中独立出场）`, 'ok');
    }
  } else if (payload.action === 'delete') {
    const delSet = new Set(deletedNames.map((x) => x.toLowerCase()));
    if (state.view.type === 'character' && delSet.has(String(state.view.name || '').toLowerCase())) {
      actions.openCover?.();
    } else {
      renderToc();
    }
    showToast(`已删除 ${res.deletedCount || deletedNames.length} 个人名`, 'ok');
  }
}

export function openCharacterRenameModal(name) {
  const oldName = String(name || '').trim();
  if (!oldName || !state.corpusId) return;
  openDialog(`
    <div class="modal-head">
      <h3>修改人名</h3>
      <button type="button" class="btn-sm" data-close-modal>关闭</button>
    </div>
    <div class="modal-body">
      <div class="pane-sub">当前人名：<strong>${esc(oldName)}</strong></div>
      <label class="fld">改为新名称</label>
      <input type="text" id="charRenameInput" value="${esc(oldName)}" maxlength="48" placeholder="输入正确的人名…" />
      <label style="display:flex;align-items:center;gap:6px;font-size:var(--text-meta);color:var(--ink-soft);cursor:pointer;">
        <input type="checkbox" id="charRenameKeepAlias" />
        将原名「${esc(oldName)}」保留为别名（用于全文检索与别名展开）
      </label>
      <div id="charEditErr" class="pane-sub" style="color:var(--seal);display:none;"></div>
    </div>
    <div class="modal-foot">
      <button type="button" data-close-modal>取消</button>
      <button type="button" id="charRenameSubmit" class="btn-seal">保存修改</button>
    </div>
  `);
  const input = $('#charRenameInput');
  const errEl = $('#charEditErr');
  const submitBtn = $('#charRenameSubmit');
  input?.focus();
  input?.select();
  const submit = async () => {
    const to = String(input?.value || '').trim();
    if (!to) {
      errEl.textContent = '请输入新人名';
      errEl.style.display = 'block';
      return;
    }
    if (to === oldName) {
      closeModal();
      return;
    }
    submitBtn.disabled = true;
    errEl.style.display = 'none';
    try {
      const keepAsAlias = Boolean($('#charRenameKeepAlias')?.checked);
      await applyCharacterMutationAndRefresh({ action: 'rename', from: oldName, to, keepAsAlias });
      closeModal();
    } catch (e) {
      errEl.textContent = e.message || '修改失败';
      errEl.style.display = 'block';
      submitBtn.disabled = false;
    }
  };
  submitBtn?.addEventListener('click', submit);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
}

export function openCharacterMergeModal(sources, peopleList = lastPeopleList) {
  const cleanSources = [...new Set((Array.isArray(sources) ? sources : [sources]).map((s) => String(s || '').trim()).filter(Boolean))];
  if (!cleanSources.length || !state.corpusId) return;
  const allNames = (Array.isArray(peopleList) ? peopleList : []).map((p) => p.name).filter(Boolean);
  const defaultTarget = cleanSources.length >= 2 ? cleanSources[0] : '';
  const chipsHtml = cleanSources.length >= 2
    ? `<div class="cast-pick-chips"><span class="pane-sub">快速选用：</span>${cleanSources
        .map((n) => `<button type="button" class="btn-sm" data-pick-target="${esc(n)}">${esc(n)}</button>`)
        .join('')}</div>`
    : '';
  openDialog(`
    <div class="modal-head">
      <h3>合并人名</h3>
      <button type="button" class="btn-sm" data-close-modal>关闭</button>
    </div>
    <div class="modal-body">
      <div class="pane-sub">待合并人名（${cleanSources.length} 个）：<strong>${esc(cleanSources.join('、'))}</strong></div>
      ${chipsHtml}
      <label class="fld">合并到目标人名（可选已有角色或输入新主名）</label>
      <input type="text" id="charMergeTarget" list="charMergeDatalist" value="${esc(defaultTarget)}" maxlength="48" placeholder="输入或选择目标人名…" />
      <datalist id="charMergeDatalist">
        ${allNames.map((n) => `<option value="${esc(n)}"></option>`).join('')}
      </datalist>
      <label style="display:flex;align-items:center;gap:6px;font-size:var(--text-meta);color:var(--ink-soft);cursor:pointer;">
        <input type="checkbox" id="charMergeKeepAlias" checked />
        将原名保留为别名（保留全文检索与别名展开）
      </label>
      <div id="charEditErr" class="pane-sub" style="color:var(--seal);display:none;"></div>
    </div>
    <div class="modal-foot">
      <button type="button" data-close-modal>取消</button>
      <button type="button" id="charMergeSubmit" class="btn-seal">确认合并</button>
    </div>
  `);
  const input = $('#charMergeTarget');
  const errEl = $('#charEditErr');
  const submitBtn = $('#charMergeSubmit');
  document.querySelectorAll('[data-pick-target]').forEach((b) =>
    b.addEventListener('click', () => {
      if (input) {
        input.value = b.dataset.pickTarget;
        input.focus();
      }
    })
  );
  input?.focus();
  if (defaultTarget) input?.select();
  const submit = async () => {
    const target = String(input?.value || '').trim();
    if (!target) {
      errEl.textContent = '请输入或选择目标人名';
      errEl.style.display = 'block';
      return;
    }
    const effectiveSources = cleanSources.filter((s) => s.toLowerCase() !== target.toLowerCase());
    if (!effectiveSources.length) {
      errEl.textContent = '目标人名与待合并人名完全相同，请选择其他目标';
      errEl.style.display = 'block';
      return;
    }
    submitBtn.disabled = true;
    errEl.style.display = 'none';
    try {
      const keepAsAlias = Boolean($('#charMergeKeepAlias')?.checked);
      await applyCharacterMutationAndRefresh({ action: 'merge', sources: effectiveSources, target, keepAsAlias });
      closeModal();
    } catch (e) {
      errEl.textContent = e.message || '合并失败';
      errEl.style.display = 'block';
      submitBtn.disabled = false;
    }
  };
  submitBtn?.addEventListener('click', submit);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
}

export function openCharacterSplitModal(name, aliases = []) {
  const from = String(name || '').trim();
  if (!from || !state.corpusId) return;
  const cleanAliases = [...new Set((Array.isArray(aliases) ? aliases : []).map((a) => String(a || '').trim()).filter((a) => a && a.toLowerCase() !== from.toLowerCase()))];
  const defaultTarget = cleanAliases[0] || '';
  const chipsHtml = cleanAliases.length
    ? `<div class="cast-pick-chips"><span class="pane-sub">已有别名：</span>${cleanAliases
        .map((a) => `<button type="button" class="btn-sm" data-pick-split="${esc(a)}">${esc(a)}</button>`)
        .join('')}</div>`
    : '';
  const extraAliasChecksHtml = cleanAliases.length >= 2
    ? `<div class="fld-group" style="margin-top:6px;">
        <label class="fld">一并带走的别名（可选，用于归入拆出角色并参与原文重分）</label>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          ${cleanAliases
            .map(
              (a) => `<label style="display:inline-flex;align-items:center;gap:4px;font-size:var(--text-meta);color:var(--ink-soft);cursor:pointer;">
                <input type="checkbox" data-split-alias="${esc(a)}" ${a === defaultTarget ? 'checked' : ''} />
                ${esc(a)}
              </label>`
            )
            .join('')}
        </div>
      </div>`
    : '';
  openDialog(`
    <div class="modal-head">
      <h3>拆分人名</h3>
      <button type="button" class="btn-sm" data-close-modal>关闭</button>
    </div>
    <div class="modal-body">
      <div class="pane-sub">当前人物：<strong>${esc(from)}</strong></div>
      ${chipsHtml}
      <label class="fld">要拆出的独立人名（将按各幕原文重新划分出场归属）</label>
      <input type="text" id="charSplitTarget" value="${esc(defaultTarget)}" maxlength="48" placeholder="输入误合并的人名…" />
      ${extraAliasChecksHtml}
      <div class="pane-sub" style="margin-top:4px;">仅含拆出人名的幕将移交新人物；两人同时提及的幕将两边保留；同时从别名表中解绑。</div>
      <div id="charEditErr" class="pane-sub" style="color:var(--seal);display:none;"></div>
    </div>
    <div class="modal-foot">
      <button type="button" data-close-modal>取消</button>
      <button type="button" id="charSplitSubmit" class="btn-seal">确认拆分</button>
    </div>
  `);
  const input = $('#charSplitTarget');
  const errEl = $('#charEditErr');
  const submitBtn = $('#charSplitSubmit');
  document.querySelectorAll('[data-pick-split]').forEach((b) =>
    b.addEventListener('click', () => {
      if (input) {
        input.value = b.dataset.pickSplit;
        input.focus();
      }
      const box = document.querySelector(`[data-split-alias="${CSS.escape(b.dataset.pickSplit)}"]`);
      if (box) box.checked = true;
    })
  );
  input?.focus();
  if (defaultTarget) input?.select();
  const submit = async () => {
    const target = String(input?.value || '').trim();
    if (!target) {
      errEl.textContent = '请输入要拆出的人名';
      errEl.style.display = 'block';
      return;
    }
    if (target.toLowerCase() === from.toLowerCase()) {
      errEl.textContent = '要拆出的人名不能与当前人名相同';
      errEl.style.display = 'block';
      return;
    }
    const targetAliases = [...document.querySelectorAll('[data-split-alias]:checked')]
      .map((el) => el.dataset.splitAlias)
      .filter((a) => a && a.toLowerCase() !== target.toLowerCase());
    submitBtn.disabled = true;
    errEl.style.display = 'none';
    try {
      await applyCharacterMutationAndRefresh({ action: 'split', from, target, targetAliases });
      closeModal();
    } catch (e) {
      errEl.textContent = e.message || '拆分失败';
      errEl.style.display = 'block';
      submitBtn.disabled = false;
    }
  };
  submitBtn?.addEventListener('click', submit);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
}

export function confirmDeleteCharacters(names) {
  const cleanNames = [...new Set((Array.isArray(names) ? names : [names]).map((s) => String(s || '').trim()).filter(Boolean))];
  if (!cleanNames.length || !state.corpusId) return;
  const preview = cleanNames.length > 12
    ? `${cleanNames.slice(0, 12).join('、')} 等共 ${cleanNames.length} 个`
    : cleanNames.join('、');
  openDialog(`
    <div class="modal-head">
      <h3>删除人名</h3>
      <button type="button" class="btn-sm" data-close-modal>关闭</button>
    </div>
    <div class="modal-body">
      <p style="margin:0;font-size:var(--text-ui);">确定要从人物目录与章节出场标签中删除以下 ${cleanNames.length} 个人名吗？</p>
      <div style="padding:10px 12px;background:var(--paper-hover);border-radius:var(--radius);font-size:var(--text-meta);word-break:break-all;">${esc(preview)}</div>
      <div class="pane-sub">仅清理人物索引与别名表，不会修改任何故事原文。</div>
      <div id="charEditErr" class="pane-sub" style="color:var(--seal);display:none;"></div>
    </div>
    <div class="modal-foot">
      <button type="button" data-close-modal>取消</button>
      <button type="button" id="charDeleteSubmit" class="btn-danger">确认删除</button>
    </div>
  `);
  const submitBtn = $('#charDeleteSubmit');
  const errEl = $('#charEditErr');
  submitBtn?.addEventListener('click', async () => {
    submitBtn.disabled = true;
    errEl.style.display = 'none';
    try {
      await applyCharacterMutationAndRefresh({ action: 'delete', names: cleanNames }, { deletedNames: cleanNames });
      closeModal();
    } catch (e) {
      errEl.textContent = e.message || '删除失败';
      errEl.style.display = 'block';
      submitBtn.disabled = false;
    }
  });
}

function ensureTocDelegation() {
  if (tocListWired) return;
  const listEl = $('#tocList');
  if (!listEl) return;
  tocListWired = true;
  $('#castManageBtn')?.addEventListener('click', () => {
    castManageMode = !castManageMode;
    if (!castManageMode) castSelected.clear();
    updateCastControls();
    renderCharacters();
  });
  $('#castBulkMergeBtn')?.addEventListener('click', () => {
    if (!castSelected.size) return;
    openCharacterMergeModal([...castSelected], lastPeopleList);
  });
  $('#castBulkDeleteBtn')?.addEventListener('click', () => {
    if (!castSelected.size) return;
    confirmDeleteCharacters([...castSelected]);
  });
  listEl.addEventListener('click', (e) => {
    const person = e.target.closest('[data-person]');
    if (person) {
      if (castManageMode && state.searchMode === 'chars') {
        const name = person.dataset.person;
        if (castSelected.has(name)) castSelected.delete(name);
        else castSelected.add(name);
        updateCastControls();
        const cb = person.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = castSelected.has(name);
        person.setAttribute('aria-selected', String(castSelected.has(name)));
        return;
      }
      return actions.openCharacter(person.dataset.person);
    }
    const sceneEl = e.target.closest('.toc-scene');
    if (sceneEl && listEl.contains(sceneEl)) {
      e.stopPropagation();
      actions.openScene?.(sceneEl.dataset.nid, sceneEl.dataset.aid);
      return;
    }
    const seriesHead = e.target.closest('.series-head');
    if (seriesHead && listEl.contains(seriesHead)) {
      const grp = seriesHead.closest('.series-group');
      const ser = grp?.dataset.series;
      if (ser !== undefined) {
        if (state.collapsedSeries.has(ser)) state.collapsedSeries.delete(ser);
        else state.collapsedSeries.add(ser);
        renderToc();
      }
      return;
    }
    if (state.searchMode === 'grep') {
      const entry = e.target.closest('.arc-entry');
      if (entry && listEl.contains(entry) && entry.dataset.nid) {
        const q = state.searchTerm.trim();
        const terms = state.grepTerms.length ? state.grepTerms : expandGrepQueryTerms(q);
        actions.openScene?.(entry.dataset.nid, entry.dataset.aid, { highlightTerms: terms });
      }
      return;
    }
    const arcRow = e.target.closest('.arc-row');
    if (arcRow && listEl.contains(arcRow)) {
      const aid = arcRow.closest('.arc-entry')?.dataset.aid;
      if (aid) actions.openArc?.(aid);
    }
  });
}

export function renderFilters() {
  const arcs = state.index?.arcs || [];
  const cats = ['全部', ...new Set(arcs.map((a) => a.category).filter(Boolean))];
  if (!cats.includes(state.category)) state.category = '全部';

  $('#catBar').innerHTML = cats
    .map((c) => {
      const cnt = c === '全部' ? arcs.length : arcs.filter((a) => a.category === c).length;
      return `<span class="cat-chip ${state.category === c ? 'active' : ''}" data-cat="${esc(c)}">${esc(c)} ${cnt}</span>`;
    })
    .join('');

  $('#catBar')
    .querySelectorAll('.cat-chip')
    .forEach((el) => {
      el.addEventListener('click', () => {
        state.category = el.dataset.cat;
        renderFilters();
        if (state.searchMode === 'grep') triggerGrep();
        else renderToc();
      });
    });

  const toneCounts = new Map();
  for (const a of arcs) {
    for (const t of a.tone_tags || []) if (t) toneCounts.set(t, (toneCounts.get(t) || 0) + 1);
    for (const s of a.scenes || []) for (const t of s.tone_tags || []) if (t) toneCounts.set(t, (toneCounts.get(t) || 0) + 1);
  }
  const sortedTones = [...toneCounts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  const tones = ['全部', ...sortedTones];
  if (!tones.includes(state.tone)) state.tone = '全部';

  if (tones.length > 1) {
    $('#toneBar').style.display = 'flex';
    const hasOverflow = sortedTones.length > TONE_COLLAPSE_LIMIT;
    let visibleTones = tones;
    if (hasOverflow && !toneExpanded) {
      const top = sortedTones.slice(0, TONE_COLLAPSE_LIMIT);
      if (state.tone !== '全部' && !top.includes(state.tone)) top.push(state.tone);
      visibleTones = ['全部', ...top];
    }
    const hiddenCount = Math.max(0, sortedTones.length - (visibleTones.length - 1));
    const chipsHtml = visibleTones
      .map((t) => `<span class="tone-chip ${state.tone === t ? 'active' : ''}" data-tone="${esc(t)}">${esc(t)}</span>`)
      .join('');
    const showToggle = hasOverflow && (toneExpanded || hiddenCount > 0);
    const toggleHtml = showToggle
      ? `<span class="tone-chip" data-tone-toggle="1">${toneExpanded ? '收起' : `+${hiddenCount} 更多`}</span>`
      : '';
    $('#toneBar').innerHTML = chipsHtml + toggleHtml;
    $('#toneBar')
      .querySelectorAll('.tone-chip[data-tone]')
      .forEach((el) => {
        el.addEventListener('click', () => {
          state.tone = el.dataset.tone;
          renderFilters();
          if (state.searchMode === 'grep') triggerGrep();
          else renderToc();
        });
      });
    const toggleEl = $('#toneBar').querySelector('.tone-chip[data-tone-toggle]');
    if (toggleEl) {
      toggleEl.addEventListener('click', () => {
        toneExpanded = !toneExpanded;
        renderFilters();
      });
    }
  } else {
    $('#toneBar').style.display = 'none';
    $('#toneBar').innerHTML = '';
  }
}

function renderArcCard(a, { listed, expanded, read, selected, selectedArcs, readArcs }) {
  const isSel = selectedArcs.has(a.arc_id);
  const isRead = readArcs.has(a.arc_id);
  const isExp = expanded.has(a.arc_id);
  const isList = listed.has(a.arc_id);
  const markCls = isSel ? 'mark-selected' : isRead ? 'mark-read' : isExp ? 'mark-expanded' : isList ? 'mark-listed' : '';
  const isViewing = state.view.arcId === a.arc_id;
  const open = isViewing || isSel || isRead || isExp;

  let stamp = '';
  if (isSel) stamp = '<span class="stamp sel">入选</span>';
  else if (isRead) stamp = '<span class="stamp read">已阅</span>';
  else if (isExp) stamp = '<span class="stamp exp">翻幕</span>';
  else if (isList) stamp = '<span class="stamp list">候补</span>';

  const ordText = a.order !== null && a.order !== undefined ? `序 ${esc(a.order)}` : '';
  const tones = (a.tone_tags || [])
    .slice(0, 2)
    .map((t) => `<span class="tone-pill">${esc(t)}</span>`)
    .join('');

  const scenesList = a.scenes || [];
  const scenesBlock = open
    ? `<div class="toc-scenes">${scenesList
        .map((s) => {
          const sSel = selected.has(s.node_id);
          const sRead = read.has(s.node_id);
          const scCls = sSel ? 'mark-selected' : sRead ? 'mark-read' : '';
          return `<div class="toc-scene ${scCls} ${state.view.nodeId === s.node_id ? 'viewing' : ''}" data-nid="${esc(s.node_id)}" data-aid="${esc(a.arc_id)}">
        <span class="toc-scene-t" title="${esc(s.title)}">${esc(s.node_id)} · ${esc(s.title || s.group_title)}</span>
        <span class="toc-scene-c">${Number(s.chars) || 0}</span>
      </div>`;
        })
        .join('')}</div>`
    : '';

  return `<div class="arc-entry ${markCls} ${open ? 'open' : ''} ${isViewing ? 'viewing' : ''}" data-aid="${esc(a.arc_id)}">
    <div class="arc-row">
      <div class="arc-line1">
        <span class="arc-name">${esc(a.title)}</span>
        <span class="arc-no">${esc(a.arc_id)}</span>
      </div>
      <div class="arc-line2">
        <span>${ordText ? `${ordText} · ` : ''}${esc(a.category)} · ${scenesList.length} 幕 · ${(Number(a.total_chars) || 0).toLocaleString()} 字</span>
        <span style="display:flex;gap:5px;align-items:center;">${tones}${stamp}</span>
      </div>
    </div>
    ${scenesBlock}
  </div>`;
}

async function renderCharacters() {
  const { index, corpusId, maxOrder } = state;
  const list = $('#tocList');
  $('#seriesExpandBtns').style.display = 'none';
  $('#aliasNote').style.display = 'none';
  updateCastControls();
  if (!index.charactersPromise) {
    $('#tocCount').textContent = '正在查找人物…';
    list.replaceChildren();
  }
  try {
    const people = await loadCharacters(index, corpusId, maxOrder);
    if (state.index !== index || state.corpusId !== corpusId || state.maxOrder !== maxOrder || state.searchMode !== 'chars') return;
    lastPeopleList = people;
    const validNames = new Set(people.map((p) => p.name));
    for (const s of [...castSelected]) {
      if (!validNames.has(s)) castSelected.delete(s);
    }
    updateCastControls();
    const term = state.searchTerm.trim().toLowerCase();
    const matches = people.filter(p => p.aliases.some(a => a.toLowerCase().includes(term)));
    $('#tocCount').textContent = term ? `找到 ${matches.length} 人` : `共 ${people.length} 人 · 按出场幕数排列`;
    list.innerHTML = matches.map(p => {
      const aliases = p.aliases.filter(a => a !== p.name).join('、');
      if (castManageMode) {
        const checked = castSelected.has(p.name);
        return `<button type="button" class="cast-row cast-selectable" data-person="${esc(p.name)}" aria-selected="${checked}">
          <span class="cast-row-main"><input type="checkbox" tabindex="-1" ${checked ? 'checked' : ''} /><strong>${esc(p.name)}</strong></span><span>${p.sceneCount} 幕</span>
          ${aliases ? `<small title="${esc(aliases)}">又名 ${esc(aliases)}</small>` : ''}
        </button>`;
      }
      return `<button type="button" class="cast-row" data-person="${esc(p.name)}" aria-current="${state.view.name === p.name}">
        <strong>${esc(p.name)}</strong><span>${p.sceneCount} 幕</span>
        ${aliases ? `<small title="${esc(aliases)}">又名 ${esc(aliases)}</small>` : ''}
      </button>`;
    }).join('') || (term ? '没有匹配的人物' : '当前进度下暂无人物');
  } catch (error) {
    if (state.index !== index || state.corpusId !== corpusId || state.maxOrder !== maxOrder || state.searchMode !== 'chars') return;
    $('#tocCount').textContent = '人物加载失败';
    list.textContent = error.message;
  }
}

export function renderToc() {
  if (!state.index) return;
  ensureTocDelegation();
  $('#tocPane').classList.toggle('show-characters', state.searchMode === 'chars');
  if (state.searchMode === 'chars') return renderCharacters();
  updateCastControls();
  const traceLegend = $('#tocTraceLegend');
  if (traceLegend) {
    traceLegend.style.display = state.activeRunData ? 'flex' : 'none';
  }
  if (state.searchMode === 'grep') {
    renderGrepToc();
    return;
  }

  const marks = getMarks();
  const { listed, expanded, read, selected } = marks;
  const terms = expandSearchAliases(state.searchTerm);
  const aliasBox = $('#aliasNote');
  if (terms.length > 1) {
    aliasBox.style.display = 'block';
    aliasBox.textContent = `同义别名展开：${terms.join(' / ')}`;
  } else {
    aliasBox.style.display = 'none';
  }

  const selectedArcs = new Set([...selected].map((nid) => state.sceneMap.get(nid)?.arc_id).filter(Boolean));
  const readArcs = new Set([...read].map((nid) => state.sceneMap.get(nid)?.arc_id).filter(Boolean));

  const arcs = (state.index.arcs || []).filter((a) => {
    if (state.category !== '全部' && a.category !== state.category) return false;
    if (state.tone !== '全部') {
      const arcHit = (a.tone_tags || []).includes(state.tone);
      const scHit = (a.scenes || []).some((s) => (s.tone_tags || []).includes(state.tone));
      if (!arcHit && !scHit) return false;
    }
    const touched =
      selectedArcs.has(a.arc_id) || readArcs.has(a.arc_id) || expanded.has(a.arc_id) || listed.has(a.arc_id);
    if (state.onlyPath && !touched) return false;
    if (!terms.length) return true;
    const hay = [
      a.arc_id,
      a.arc_key,
      a.series,
      a.title,
      a.description,
      ...(a.characters || []),
      ...(a.key_items || []),
      ...(a.tone_tags || []),
      ...(a.scenes || []).flatMap((s) => [s.node_id, s.group, s.group_title, s.title, s.summary]),
    ]
      .join(' ')
      .toLowerCase();
    return terms.some((t) => hay.includes(t));
  });

  $('#tocCount').textContent = `${arcs.length} / ${state.index.arcs.length} 卷${state.maxOrder > 0 ? `（序 <= ${state.maxOrder}）` : ''}`;

  if (!arcs.length) {
    $('#seriesExpandBtns').style.display = 'none';
    $('#tocList').innerHTML = `<div style="padding:28px 12px;text-align:center;color:var(--ink-muted);font-size:12px;">目录中暂无匹配篇章</div>`;
    return;
  }

  const seriesBuckets = new Map();
  for (const a of arcs) {
    const sk = String(a.series || a.category || '默认分卷').trim();
    if (!seriesBuckets.has(sk)) seriesBuckets.set(sk, []);
    seriesBuckets.get(sk).push(a);
  }

  const showSeriesTree = seriesBuckets.size >= 2;
  $('#seriesExpandBtns').style.display = showSeriesTree ? 'flex' : 'none';

  const cardCtx = { listed, expanded, read, selected, selectedArcs, readArcs };

  if (!showSeriesTree) {
    $('#tocList').innerHTML = arcs.map((a) => renderArcCard(a, cardCtx)).join('');
  } else {
    const forceExpand = Boolean(terms.length || state.onlyPath);
    $('#tocList').innerHTML = [...seriesBuckets.entries()]
      .map(([serName, serArcs]) => {
        const hasViewing = serArcs.some((a) => a.arc_id === state.view.arcId);
        const isCollapsed = !forceExpand && !hasViewing && state.collapsedSeries.has(serName);
        const totalSc = serArcs.reduce((acc, x) => acc + (x.scenes || []).length, 0);
        return `<div class="series-group ${isCollapsed ? 'collapsed' : ''}" data-series="${esc(serName)}">
          <div class="series-head">
            <span>${isCollapsed ? '▸' : '▾'} ${esc(serName)}</span>
            <span class="series-meta">${serArcs.length}卷 · ${totalSc}幕</span>
          </div>
          <div class="series-body">
            ${isCollapsed ? '' : serArcs.map((a) => renderArcCard(a, cardCtx)).join('')}
          </div>
        </div>`;
      })
      .join('');
  }
}

export function renderGrepToc() {
  ensureTocDelegation();
  const q = state.searchTerm.trim();
  const st = state.index?.stats || {};
  $('#seriesExpandBtns').style.display = 'none';
  $('#aliasNote').style.display = 'none';

  if (!q) {
    $('#tocCount').textContent = `全文检索就绪（${fmtChars(st.total_chars || 0)}）`;
    $('#tocList').innerHTML = `<div style="padding:26px 12px;text-align:center;color:var(--ink-muted);font-size:12px;line-height:1.7;">
      输入人物名、别称或任意一句原著台词，将在毫秒内扫描《${esc(corpusName())}》当前可见 ${Number(st.scenes) || 0} 幕正文（支持上方分类/氛围筛选与客串发现）。
    </div>`;
    return;
  }

  const d = state.grepData;
  if (!d) {
    $('#tocCount').textContent = '正在扫描全本正文...';
    return;
  }

  const terms = state.grepTerms.length ? state.grepTerms : expandGrepQueryTerms(q);
  if (terms.length > 1) {
    $('#aliasNote').style.display = 'block';
    $('#aliasNote').textContent = `扫描词：${terms.slice(0, 8).join(' / ')}`;
  }

  $('#tocCount').textContent = `${d.fallback ? '无全词同幕，仅部分匹配 ' : '命中 '}${Number(d.total) || 0} 幕（${Number(d.took_ms) || 0}ms）`;
  const hits = d.hits || [];
  if (!hits.length) {
    $('#tocList').innerHTML = `<div style="padding:26px 12px;text-align:center;color:var(--ink-muted);font-size:12px;">当前筛选范围内未找到「${esc(q)}」</div>`;
    return;
  }

  $('#tocList').innerHTML = hits
    .map(
      (h) => `
    <div class="arc-entry ${h.cameo ? 'mark-expanded' : 'mark-read'} ${state.view.nodeId === h.node_id ? 'viewing' : ''}" data-nid="${esc(h.node_id)}" data-aid="${esc(h.arc_id)}">
      <div class="arc-row">
        <div class="arc-line1">
          <span class="arc-name">${highlightEscapedText(h.title, terms)}</span>
          <span class="arc-no">${esc(h.node_id)}</span>
        </div>
        <div class="arc-line2">
          <span>${esc(h.arc_title)}</span>
          <span>${Number(h.match_count) || 0}处</span>
        </div>
        ${d.fallback ? `<div>命中 ${esc(h.matched_groups.join('、'))} · 缺 ${esc(h.missing_groups.join('、'))}</div>` : ''}
        <div style="font-size:11.5px;color:var(--ink-soft);line-height:1.55;margin-top:3px;">${highlightEscapedText(h.snippet, terms)}</div>
      </div>
    </div>
  `
    )
    .join('');
}

export async function triggerGrep() {
  const q = state.searchTerm.trim();
  if (!q) {
    ++grepSeq;
    state.grepData = null;
    state.grepTerms = [];
    renderToc();
    return;
  }
  const seq = ++grepSeq;
  const reqCorpusId = state.corpusId;
  const match_mode = $('#grepMode').value;
  state.grepTerms = match_mode === 'literal' ? [q] : match_mode === 'strict' ? q.split(/[\s,，、]+/).filter(Boolean) : expandGrepQueryTerms(q);
  try {
    const data = await fetchGrep(reqCorpusId, {
      match_mode,
      q,
      limit: 40,
      category: state.category,
      tone: state.tone,
      maxOrder: state.maxOrder,
    });
    if (seq !== grepSeq || state.corpusId !== reqCorpusId) return;
    if (match_mode !== 'discover' && data.match_mode !== match_mode) throw new Error('当前服务端不支持所选查证方式');
    state.grepData = data;
    if (state.searchMode === 'grep') renderToc();
  } catch (e) {
    if (seq !== grepSeq || state.corpusId !== reqCorpusId) return;
    state.grepData = null;
    if (state.searchMode === 'grep') {
      $('#seriesExpandBtns').style.display = 'none';
      $('#aliasNote').style.display = 'none';
      $('#tocCount').textContent = '全文检索失败';
      $('#tocList').innerHTML = `<div style="padding:26px 12px;text-align:center;color:var(--seal);font-size:12px;">全文扫描失败：${esc(e?.message || String(e))}</div>`;
    }
  }
}

export function scheduleGrep() {
  clearTimeout(grepTimer);
  grepTimer = setTimeout(triggerGrep, 180);
}
