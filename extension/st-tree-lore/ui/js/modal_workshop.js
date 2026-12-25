import { $, esc, prefs, savePrefs, applyPrefs, showToast, state, actions } from './state.js';
import {
  fetchJob,
  fetchCorpora,
  getWorkshopUrl,
  setWorkshopUrl,
  getWorkshopToken,
  setWorkshopToken,
  fetchWorkshopRegistry,
  installWorkshopFullPack,
  installWorkshopPackWithLocalSource,
} from './api.js';
import { getModalSeq, bindCloseButtons, closeModal, openDialog } from './modal_core.js';
import { openSettingsModal, openCorpusModal } from './modal_config.js';
import { suggestCorpusId, openImportModal } from './modal_import.js';

export function openCommandPalette() {
  const items = [
    { kind: '操作', label: '导入小说 / 世界书建树', run: () => openImportModal() },
    { kind: '操作', label: '编辑当前书库配置与别名', run: () => openCorpusModal() },
    { kind: '操作', label: '打开服务与模型配置', run: () => openSettingsModal() },
    { kind: '主题', label: '切换主题：书卷 · 素笺', run: () => setTheme('paper') },
    { kind: '主题', label: '切换主题：书卷 · 墨灯', run: () => setTheme('lamp') },
    { kind: '主题', label: '切换主题：工作台 · 净台', run: () => setTheme('studio-light') },
    { kind: '主题', label: '切换主题：工作台 · 曜夜', run: () => setTheme('studio-dark') },
  ];

  for (const c of state.corpora) {
    items.push({
      kind: '书库',
      label: `切换到书库：${c.name} (${Number(c.stats?.arcs) || 0}卷)`,
      run: () => actions.switchCorpus?.(c.id, { notifyParent: true }),
    });
  }
  for (const a of state.index?.arcs || []) {
    items.push({
      kind: '篇章',
      label: `[${a.arc_id}] ${a.title}`,
      sub: a.category,
      run: () => actions.openArc?.(a.arc_id),
    });
    for (const s of a.scenes || []) {
      items.push({
        kind: '场景',
        label: `${s.node_id} · ${s.title || s.group_title}`,
        sub: a.title,
        run: () => actions.openScene?.(s.node_id, a.arc_id),
      });
    }
  }

  function setTheme(t) {
    prefs.theme = t;
    savePrefs();
    applyPrefs();
    closeModal();
  }

  openDialog(
    `<input id="cmdSearchInput" class="cmd-input" type="text" placeholder="搜索卷名、场景节点、操作或书库..." autofocus />
     <div id="cmdList" class="cmd-list"></div>`,
    'cmd-dialog'
  );

  let activeIdx = 0;
  let filtered = items.slice(0, 40);

  const renderList = () => {
    const q = $('#cmdSearchInput').value.trim().toLowerCase();
    filtered = (q
      ? items.filter((it) => it.label.toLowerCase().includes(q) || (it.sub || '').toLowerCase().includes(q))
      : items
    ).slice(0, 40);
    if (activeIdx >= filtered.length) activeIdx = 0;
    $('#cmdList').innerHTML = filtered.length
      ? filtered
          .map(
            (it, idx) => `<div class="cmd-item ${idx === activeIdx ? 'active' : ''}" data-cidx="${idx}">
          <span>${esc(it.label)}${it.sub ? ` <span class="pane-sub">· ${esc(it.sub)}</span>` : ''}</span>
          <span class="cmd-kind">${esc(it.kind)}</span>
        </div>`
          )
          .join('')
      : `<div style="padding:18px;text-align:center;color:var(--ink-muted);">无匹配条目</div>`;

    $('#cmdList')
      .querySelectorAll('.cmd-item')
      .forEach((el) => {
        el.addEventListener('click', () => {
          const item = filtered[Number(el.dataset.cidx)];
          closeModal();
          item?.run();
        });
      });
  };

  renderList();
  const inp = $('#cmdSearchInput');
  inp.focus();
  inp.addEventListener('input', () => {
    activeIdx = 0;
    renderList();
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIdx = Math.min(filtered.length - 1, activeIdx + 1);
      renderList();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIdx = Math.max(0, activeIdx - 1);
      renderList();
    } else if (e.key === 'Enter' && filtered[activeIdx]) {
      e.preventDefault();
      const item = filtered[activeIdx];
      closeModal();
      item.run();
    }
  });
}

export async function openWorkshopModal() {
  const seq = openDialog(`
    <div class="modal-head">
      <span class="modal-title">LoreCodex 创意工坊（在线索引库）</span>
      <button class="btn-ghost" data-close-modal>✕</button>
    </div>
    <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <input id="wsUrlInput" type="url" value="${esc(getWorkshopUrl())}" placeholder="https://workshop.lena114.cc.cd" style="flex:1;min-width:200px;" />
        <input id="wsTokenInput" type="password" value="${esc(getWorkshopToken())}" placeholder="Discord 个人插件令牌 (lcws_...)" style="flex:1;min-width:190px;" />
        <button id="wsRefreshBtn" type="button" class="btn-sm btn-seal">刷新工坊</button>
        <a id="wsOpenWebBtn" class="btn-sm" href="${esc(getWorkshopUrl())}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">打开工坊网页 / 登录 ↗</a>
      </div>
      <div style="padding:10px 12px;border:1px solid var(--rule);border-radius:var(--radius-sm);background:var(--surface-soft, rgba(128,128,128,0.05));font-size:12.5px;line-height:1.65;">
        <div style="font-weight:600;margin-bottom:4px;">如何使用创意工坊</div>
        <div>① <b>验证登录</b>：点右上角「打开工坊网页 / 登录」通过 Discord 服务器成员验证，点击右上角头像复制个人令牌填入上方输入框；</div>
        <div>② <b>一键安装</b>：完整包 <code>.lorepack.json</code> 直接点「一键安装」即可开玩；旧版 <code>.loreindex.json</code> 可点「搭配原著安装」。</div>
      </div>
      <input id="wsSearchInput" type="search" placeholder="筛选书名、作者或标签..." />
      <div id="wsListWrap" style="display:flex;flex-direction:column;gap:10px;max-height:54vh;overflow-y:auto;">
        <div class="pane-sub">正在连接创意工坊...</div>
      </div>
      <input id="wsLocalSourceInput" type="file" accept=".txt,.md,.epub" style="display:none;" />
    </div>
    <div class="modal-foot">
      <button data-close-modal>关闭</button>
    </div>
  `);

  bindCloseButtons();

  let allPacks = [];
  let pendingPack = null;
  const srcInput = $('#wsLocalSourceInput');

  const renderPacks = () => {
    const wrap = $('#wsListWrap');
    if (!wrap || seq !== getModalSeq()) return;
    const kw = ($('#wsSearchInput')?.value || '').trim().toLowerCase();
    const list = kw
      ? allPacks.filter((p) =>
          `${p.title || ''} ${p.author || ''} ${(p.tags || []).join(' ')} ${p.category || ''}`.toLowerCase().includes(kw)
        )
      : allPacks;

    if (!list.length) {
      wrap.innerHTML = `<div class="pane-sub" style="padding:20px;text-align:center;border:1px dashed var(--rule);border-radius:var(--radius-sm);">当前工坊还没有匹配的索引典籍；可点击右上角「打开工坊网页 / 上传」捐赠第一部 <code>.loreindex.json</code>！</div>`;
      return;
    }

    wrap.innerHTML = list.map((p) => {
      const cov = Number(p.llm_coverage) || 0;
      const charsStr = (Number(p.total_chars) || 0) >= 10000
        ? `${((Number(p.total_chars) || 0) / 10000).toFixed(1)} 万字`
        : `${Number(p.total_chars) || 0} 字`;
      const gzKb = Math.max(1, Math.round((Number(p.gzip_size) || 0) / 1024));
      const coverHtml = p.has_cover && p.cover_url
        ? `<img src="${esc(p.cover_url)}" alt="" style="width:50px;height:74px;object-fit:cover;border-radius:4px;flex-shrink:0;border:1px solid var(--rule);" />`
        : `<div style="width:50px;height:74px;border-radius:4px;flex-shrink:0;background:var(--accent-soft, rgba(160,120,60,0.14));display:flex;align-items:center;justify-content:center;font-weight:700;font-size:18px;color:var(--seal);">${esc(String(p.title || '典').slice(0, 1))}</div>`;
      const isFull = Boolean(p.has_texts) || p.pack_format === 'lorecodex-pack-v1';
      return `
        <div class="lib-card" style="display:flex;gap:12px;align-items:center;padding:10px 12px;border:1px solid var(--rule);border-radius:var(--radius-sm);">
          ${coverHtml}
          <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <b style="font-size:13.5px;">${esc(p.title)}</b>
              <span class="pane-sub" style="margin:0;">${esc(p.author || '佚名')} · ${esc(p.category || '典籍')}</span>
              <span class="lib-badge" style="font-size:11px;">${isFull ? '完整包' : '仅索引'}</span>
              <span class="lib-badge" style="font-size:11px;">LLM ${cov}%</span>
            </div>
            <div class="pane-sub" style="margin:0;">
              ${Number(p.arcs_count) || 0} 章 / ${Number(p.scenes_count) || 0} 幕 · ${charsStr} · ${gzKb} KB · ${Number(p.downloads) || 0} 下载
            </div>
            ${p.source_hint ? `<div class="pane-sub" style="margin:0;color:var(--ink-soft);">备注：${esc(p.source_hint)}</div>` : ''}
          </div>
          <button type="button" class="btn-sm btn-seal" data-ws-install="${esc(p.id)}" data-ws-full="${isFull ? '1' : '0'}" style="flex-shrink:0;">${isFull ? '一键安装' : '搭配原著安装'}</button>
        </div>`;
    }).join('');

    wrap.querySelectorAll('[data-ws-install]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const target = allPacks.find((x) => x.id === btn.dataset.wsInstall);
        if (!target) return;
        if (btn.dataset.wsFull === '1') {
          const cid = suggestCorpusId(target.slug || target.id, state.corpora.map((c) => c.id));
          const tok = ($('#wsTokenInput')?.value || '').trim();
          btn.disabled = true;
          btn.textContent = '安装中...';
          showToast(`正在从工坊一键下载并导入《${target.title}》...`, 'ok');
          try {
            const res = await installWorkshopFullPack({ packMeta: target, corpusId: cid, name: target.title, token: tok });
            const jobId = res?.job?.id;
            let finalJob = res?.job;
            if (jobId && finalJob?.status === 'running') {
              for (let i = 0; i < 60; i++) {
                await new Promise((r) => setTimeout(r, 300));
                try { const poll = await fetchJob(jobId); finalJob = poll?.job || finalJob; } catch (_) {}
                if (finalJob.status === 'done' || finalJob.status === 'error') break;
              }
            }
            if (finalJob?.status === 'error') throw new Error(finalJob.error || '导入失败');
            if (finalJob && finalJob.status !== 'done') {
              throw new Error('安装任务仍在后台运行（轮询超时），请稍后刷新书库列表查看');
            }
            showToast(`《${target.title}》一键安装入库成功！`, 'ok');
            const listRes = await fetchCorpora();
            state.corpora = listRes.corpora || [];
            await actions.switchCorpus?.(cid, { notifyParent: true });
            if (seq === getModalSeq()) closeModal();
          } catch (err) {
            showToast('一键安装失败: ' + err.message, 'err');
            btn.disabled = false;
            btn.textContent = '一键安装';
          }
          return;
        }
        if (!srcInput) return;
        pendingPack = target;
        srcInput.value = '';
        srcInput.click();
      });
    });
  };

  srcInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file || !pendingPack) return;
    const packMeta = pendingPack;
    pendingPack = null;
    const cid = suggestCorpusId(packMeta.slug || packMeta.id, state.corpora.map((c) => c.id));
    showToast(`正在从工坊拉取《${packMeta.title}》索引并与本地原著缝合...`, 'ok');
    try {
      const res = await installWorkshopPackWithLocalSource({
        packMeta,
        sourceFile: file,
        corpusId: cid,
        name: packMeta.title,
      });
      const jobId = res?.job?.id;
      let finalJob = res?.job;
      if (jobId && finalJob?.status === 'running') {
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 300));
          try {
            const poll = await fetchJob(jobId);
            finalJob = poll?.job || finalJob;
          } catch (_) {}
          if (finalJob.status === 'done' || finalJob.status === 'error') break;
        }
      }
      if (finalJob?.status === 'error') {
        throw new Error(finalJob.error || '缝合失败');
      }
      if (finalJob && finalJob.status !== 'done') {
        throw new Error('缝合任务仍在后台运行（轮询超时），请稍后刷新书库列表查看');
      }
      const hr = finalJob?.hydrationReport;
      const rateStr = hr ? `（对齐 ${hr.matchedArcs}/${hr.totalArcs} 章，${hr.matchRate}%）` : '';
      showToast(`《${packMeta.title}》缝合入库成功！${rateStr}`, 'ok');
      const listRes = await fetchCorpora();
      state.corpora = listRes.corpora || [];
      await actions.switchCorpus?.(cid, { notifyParent: true });
      if (seq === getModalSeq()) closeModal();
    } catch (err) {
      showToast('工坊安装失败: ' + err.message, 'err');
    }
  });

  const loadRegistry = async () => {
    const wrap = $('#wsListWrap');
    const urlVal = ($('#wsUrlInput')?.value || '').trim();
    const tokVal = ($('#wsTokenInput')?.value || '').trim();
    const saved = setWorkshopUrl(urlVal);
    setWorkshopToken(tokVal);
    const openWeb = $('#wsOpenWebBtn');
    if (openWeb) openWeb.href = saved;
    if (wrap) wrap.innerHTML = '<div class="pane-sub">正在拉取创意工坊目录...</div>';
    try {
      const reg = await fetchWorkshopRegistry(saved, tokVal);
      if (seq !== getModalSeq()) return;
      allPacks = reg.packs || [];
      renderPacks();
    } catch (e) {
      if (seq !== getModalSeq()) return;
      if (wrap) {
        wrap.innerHTML = `<div class="pane-sub" style="color:var(--seal);padding:12px;border:1px dashed var(--seal);border-radius:var(--radius-sm);">连接工坊失败：${esc(e.message)}</div>`;
      }
    }
  };

  $('#wsRefreshBtn')?.addEventListener('click', loadRegistry);
  $('#wsSearchInput')?.addEventListener('input', renderPacks);
  loadRegistry();
}
