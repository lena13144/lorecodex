import { $, esc, fmtChars, showToast, state, actions } from './state.js';
import {
  fetchConfig,
  saveConfig,
  fetchModels,
  fetchCorpusDetail,
  saveCorpusConfig,
  fetchLibrarianMemory,
  updateLibrarianMemory,
  deleteCorpus,
  reloadCorpora,
  upgradeCorpus,
  findRunningJobForCorpus,
  fetchCorpora,
  exportCorpusLorepack,
  exportCorpusLoreIndex,
  setLocalStorageMode,
  purgeLegacyVectors,
} from './api.js';
import {
  getModalSeq,
  formatDurationZh,
  renderJobProgressMarkup,
  requestStParent,
  startModalJobPoll,
  bindCloseButtons,
  closeModal,
  openDialog,
} from './modal_core.js';
import { openImportModal } from './modal_import.js';

function isArcDoneInIndex(arc, indexData) {
  if (!arc) return false;
  if (arc._llm_done === true) return true;
  if (arc._llm_done === false) return false;
  const stats = indexData?.stats || {};
  if (stats.llm_arcs === 0 && stats.llm_scenes === 0) return false;
  if (typeof stats.llm_arcs === 'number' && stats.llm_arcs < (indexData?.arcs?.length || 0)) {
    return false;
  }
  return Boolean(
    String(arc.description || '').trim() ||
    (Array.isArray(arc.scenes) && arc.scenes.length > 0 && arc.scenes.every((s) => s._llm_done))
  );
}

function estimateIndexUpgradePlan(indexData, { series = '', limitArcs = 0, workers = 8, force = false, skipMeta = false } = {}) {
  const allArcs = indexData?.arcs || [];
  const serFilter = String(series || '').trim();
  const scopedArcs = allArcs.filter((a) => !serFilter || String(a.series || a.category || '').trim() === serFilter);
  let targetArcs = force ? [...scopedArcs] : scopedArcs.filter((a) => !isArcDoneInIndex(a, indexData));
  const lim = Number(limitArcs) > 0 ? Math.floor(Number(limitArcs)) : 0;
  if (lim > 0) targetArcs = targetArcs.slice(0, lim);

  let totalScenes = 0;
  const touchedSeries = new Set();
  for (const arc of targetArcs) {
    const scenes = arc.scenes || [];
    const arcDone = isArcDoneInIndex(arc, indexData);
    for (const sc of scenes) {
      if (!force && (sc._llm_done || arcDone) && sc.summary) continue;
      totalScenes += 1;
    }
    touchedSeries.add(String(arc.series || arc.category || '正文卷').trim());
  }
  const existingSeriesSummaries = indexData?.series_summaries || {};
  const targetSeries = new Set();
  if (!skipMeta) {
    for (const s of touchedSeries) targetSeries.add(s);
    for (const arc of scopedArcs) {
      if (!isArcDoneInIndex(arc, indexData)) continue;
      const serName = String(arc.series || arc.category || '正文卷').trim();
      if (force || !String(existingSeriesSummaries[serName] || '').trim()) {
        targetSeries.add(serName);
      }
    }
  }
  const totalSeriesMeta = targetSeries.size;
  const phase1Calls = totalScenes;
  const totalCalls = phase1Calls + totalSeriesMeta;
  const parsedWorkers = Math.min(Math.max(Number(workers) || 8, 1), 24);
  const effectiveWorkers = Math.min(parsedWorkers, Math.max(1, phase1Calls || targetArcs.length));
  const estMinMs = totalCalls > 0 ? Math.round((phase1Calls / effectiveWorkers + totalSeriesMeta) * 2500) : 0;
  const estMaxMs = totalCalls > 0 ? Math.round((phase1Calls / effectiveWorkers + totalSeriesMeta) * 8000) : 0;
  return {
    totalArcs: targetArcs.length,
    totalScenes,
    totalSeriesMeta,
    totalCalls,
    effectiveWorkers,
    estMinMs,
    estMaxMs,
  };
}

export async function openSettingsModal() {
  const seq = openDialog(`
    <div class="modal-head">
      <span class="modal-title">服务与旁路模型配置 (config.json)</span>
      <button class="btn-ghost" data-close-modal>✕</button>
    </div>
    <div class="modal-body" id="settingsBody"><div style="color:var(--ink-muted);">正在读取服务端配置...</div></div>
  `);

  try {
    const cfg = await fetchConfig();
    if (seq !== getModalSeq()) return;
    const vecOpen = Boolean(cfg.rerankModel || cfg.rerankBase || cfg.decisionKeys || (cfg.fastEngine && cfg.fastEngine !== 'auto') || cfg.retrievalMode === 'low-cost' || cfg.customRetrievalPrompt);
    const corpusOptions = state.corpora
      .map((c) => `<option value="${esc(c.id)}" ${c.id === cfg.defaultCorpus ? 'selected' : ''}>${esc(c.name)} (${esc(c.id)})</option>`)
      .join('');
    const initialCustomHeadersRaw =
      cfg.customHeaders && typeof cfg.customHeaders === 'object' && Object.keys(cfg.customHeaders).length
        ? JSON.stringify(cfg.customHeaders, null, 2)
        : '';

    $('#modalDialog').innerHTML = `
      <div class="modal-head">
        <span class="modal-title">服务与旁路模型配置 (config.json)</span>
        <button class="btn-ghost" data-close-modal>✕</button>
      </div>
      <div class="modal-body">
        <div class="fld-group">
          <label class="fld">OpenAI 兼容 API Base URL</label>
          <input id="cfgBase" type="text" value="${esc(cfg.chatBase || '')}" />
        </div>
        ${cfg.stProxyMode ? `
          <div class="fld-group">
            <label class="fld" for="cfgStProxy">跨域请求（CORS）</label>
            <select id="cfgStProxy" class="fld-sel">
              <option value="auto">自动回退 · 直连遇到网络错误时通过酒馆转发</option>
              <option value="proxy">始终通过酒馆转发</option>
              <option value="direct">仅浏览器直连</option>
            </select>
            <small style="color:var(--ink-muted)">转发会将 API Key 和请求内容交给酒馆服务器，需开启 enableCorsProxy。此选项仅保存在当前浏览器。</small>
          </div>` : ''}
        <div class="fld-group">
          <label class="fld">API Key（当前为 *** 时留空则保留现有密钥）</label>
          <div style="display:flex;gap:6px;">
            <input id="cfgKey" type="password" value="" placeholder="${cfg.chatKey ? '已配置密钥（留空不变，输入新值则覆盖）' : 'sk-...'}" />
            <button id="toggleCfgKey" type="button" class="btn-sm">显隐</button>
          </div>
        </div>
        <div class="fld-group">
          <label class="fld">模型名称</label>
          <div style="display:flex;gap:6px;">
            <input id="cfgModel" type="text" value="${esc(cfg.chatModel || '')}" placeholder="手动输入或点击右侧拉取后在下拉框选择" />
            <button id="cfgFetchModels" type="button" class="btn-sm" style="white-space:nowrap;">拉取模型</button>
          </div>
          <select id="cfgModelSelect" class="fld-sel" style="display:none;margin-top:6px;"></select>
        </div>
        <div class="fld-row-2">
          <div class="fld-group">
            <label class="fld">默认启动书库</label>
            <select id="cfgDefaultCorpus" class="fld-sel">${corpusOptions}</select>
          </div>
          <div class="fld-group">
            <label class="fld">思考强度 Reasoning Effort（默认不传）</label>
            <select id="cfgReasoningEffort" class="fld-sel">
              <option value="" ${!cfg.reasoningEffort ? 'selected' : ''}>沿用模型默认（不传）</option>
              ${['minimal', 'low', 'medium', 'high'].map((v) => `<option value="${v}" ${cfg.reasoningEffort === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="fld-row-2">
          <div class="fld-group">
            <label class="fld">单次输出 Max Tokens（留空/0 = 不限制）</label>
            <input id="cfgMaxTokens" type="number" min="0" step="256" value="${Number(cfg.maxTokens) > 0 ? Number(cfg.maxTokens) : ''}" placeholder="沿用模型默认" />
          </div>
          <div class="fld-group">
            <label class="fld">采样温度 Temperature（留空 = 不传）</label>
            <input id="cfgTemperature" type="number" min="0" max="2" step="0.1" value="${cfg.temperature !== null && cfg.temperature !== undefined && cfg.temperature !== '' && Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : ''}" placeholder="沿用模型默认（留空不传）" />
          </div>
        </div>
        <label class="fld-check" style="display:flex;align-items:center;gap:8px;margin-top:8px;">
          <input id="cfgStream" type="checkbox" ${cfg.llmStream !== false ? 'checked' : ''} />
          <span>流式请求（推荐）：长时间思考不会被超时或中转站掐断。若接口不支持流式，关掉即可。</span>
        </label>
        <div class="fld-group" style="margin-top:8px;">
          <label class="fld">自定义请求头 Custom Headers（可选 · 值已脱敏为 ***，未改动则保留原值；支持 JSON 或每行 Header-Name: Value）</label>
          <textarea id="cfgCustomHeaders" rows="3" placeholder='如：{"HTTP-Referer":"https://example.com","X-Title":"LoreCodex"} 或每行一条 X-Custom: value'>${esc(initialCustomHeadersRaw)}</textarea>
        </div>
        <details style="margin-top:10px;border:1px solid var(--rule);border-radius:8px;padding:8px 10px;" ${vecOpen ? 'open' : ''}>
          <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--ink);">检索模式与零向量高速引擎（Decision / Rerank，可选）</summary>
          <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px;">
            <div class="fld-row-2">
              <div class="fld-group">
                <label class="fld">默认检索模式</label>
                <select id="cfgRetrievalMode" class="fld-sel">
                  <option value="agent" ${cfg.retrievalMode !== 'low-cost' ? 'selected' : ''}>多轮深挖 Agent（默认）</option>
                  <option value="low-cost" ${cfg.retrievalMode === 'low-cost' ? 'selected' : ''}>低成本决策二跳（目录筛选 → 幕次决策）</option>
                </select>
              </div>
              <div class="fld-group">
                <label class="fld">零向量高速检索内核</label>
                <select id="cfgFastEngine" class="fld-sel">
                  <option value="auto" ${(cfg.fastEngine || 'auto') === 'auto' || cfg.fastEngine === 'hybrid' ? 'selected' : ''}>自动选择（推荐 · 有 Decision 时优先纯决策语义精筛，仅配 Rerank 时走分块 Rerank）</option>
                  <option value="decision" ${cfg.fastEngine === 'decision' ? 'selected' : ''}>Decision 动态分池并行（全局语义精筛）</option>
                  <option value="chunked-rerank" ${cfg.fastEngine === 'chunked-rerank' ? 'selected' : ''}>小分块高并发 Rerank（兼容各类 /rerank 端点）</option>
                  <option value="legacy" ${cfg.fastEngine === 'legacy' ? 'selected' : ''}>纯本地词法 + grep（离线）</option>
                </select>
              </div>
            </div>
            <div class="fld-row-2">
              <div class="fld-group">
                <label class="fld">Rerank 模型名称（可选 · 小分块高并发精排）</label>
                <input id="cfgRerankModel" type="text" value="${esc(cfg.rerankModel || '')}" placeholder="如 BAAI/bge-reranker-v2-m3 或 Qwen3-Reranker" />
              </div>
              <div class="fld-group">
                <label class="fld">Rerank Base URL（留空复用上方 Base）</label>
                <input id="cfgRerankBase" type="text" value="${esc(cfg.rerankBase || '')}" placeholder="如 https://api.siliconflow.cn/v1" />
              </div>
            </div>
            <div class="fld-group">
              <label class="fld">Rerank API Key（同域名可留空）</label>
              <input id="cfgRerankKey" type="password" value="" placeholder="${cfg.rerankKey ? '已配置密钥（留空不变）' : '留空复用同域名 Chat Key'}" />
            </div>
            <div class="fld-group" style="margin-top:6px;padding-top:8px;border-top:1px dashed var(--rule);">
              <label class="fld">Decision API Keys（可选 · 支持任意多个 Key 换行或逗号分隔自动分池与轮转）</label>
              <textarea id="cfgDecisionKeys" rows="3" placeholder="${cfg.decisionKeys ? '已配置 Decision Key（留空不变）' : '每行一个 Decision Key（兼容 SystemOne / Gemini Decisions），多 Key 自动轮询与 429 切换'}"></textarea>
            </div>
            <div class="fld-row-2">
              <div class="fld-group">
                <label class="fld">Decision 模型名（支持任意决策模型，如 gemini-decision-1 / subq-snap-1.3）</label>
                <input id="cfgDecisionModel" type="text" value="${esc(cfg.decisionModel || 'gemini-decision-1')}" placeholder="gemini-decision-1" />
              </div>
              <div class="fld-group">
                <label class="fld">Decision Endpoint（支持任意兼容端点/中转，留空走默认）</label>
                <input id="cfgDecisionBase" type="text" value="${esc(cfg.decisionBase || '')}" placeholder="https://api.subq.ai/v1/systemone 或自定义端点" />
              </div>
            </div>
            <div class="fld-group" style="margin-top:6px;padding-top:8px;border-top:1px dashed var(--rule);">
              <label class="fld" style="display:flex;justify-content:space-between;align-items:center;">
                <span>自定义检索补充提示词（可选 · 同时生效于 Agent 与单轮模式）</span>
                <button type="button" id="cfgClearRetrievalPromptBtn" class="btn-mini" style="font-size:11px;padding:1px 6px;">清空恢复默认</button>
              </label>
              <textarea id="cfgCustomRetrievalPrompt" rows="3" placeholder="留空即使用内置默认。附加在检索系统提示词末尾（不会破坏底层工具与 JSON 输出协议），例如：导读控制在 150 字以内；优先关注角色间的台词原话与情感细节；纯日常对话不要轻易跳过。">${esc(cfg.customRetrievalPrompt || '')}</textarea>
              <details style="margin-top:6px;">
                <summary style="cursor:pointer;font-size:11px;color:var(--ink-2);">查看内置默认检索提示词（只读参考）</summary>
                <pre style="margin:6px 0 0;padding:8px;max-height:220px;overflow:auto;font-size:11px;line-height:1.45;white-space:pre-wrap;background:var(--bg-2,rgba(128,128,128,.08));border:1px solid var(--rule);border-radius:6px;color:var(--ink-2);">${esc(`【多轮深挖 Agent 默认规则（按运行态动态生成）】
1. 跳过与隐式承接：纯日常闲聊或未收录原创设定直接 skip；若本轮输入极短（如“继续”）但近期对话正涉及原作剧情或伏笔，自动以近期对话焦点检索。
2. 寻路策略（按意图选工具，可并发）：
   - 司书手账命中且相关：首轮直接 read_scene 核实；
   - 人物全书/跨卷弧光：优先 get_character_timeline 拿全量出场脉络；
   - 指定卷/章全貌，或命中某卷后补全同卷前后因果：用 list_series / list_story_arcs → get_arc_scenes 展开整卷；
   - 跨卷事件 / 模糊情景 / 原句台词：启用 Decision/Rerank 时优先 crossfire_search + grep_scenes 并行；纯本地模式以翻树 + grep_scenes 为主；
   - 精读与导读：同卷多幕合并批量 read_scene，避免逐幕串行或重复读；可多读核查，最终精选最核心幕进 selected_nodes，已读但未入选原文的相关幕同样在 guide 中概括并标 [node_id]。
3. 选幕与原作未载：紧扣焦点够答即停；找不到即停搜，guide 如实标注“此事原作未载”，不编造不纠正用户。
4. 停止调工具后仅输出单个严格 JSON。

【单轮终审 (low-cost) 默认规则】
1) 仅纯日常闲聊或原作未载设定设 skip=true；短输入（如“继续”）结合近期对话焦点判断。
2) 优先采信多路交叉命中或附带「正文线索」的幕；scene_node_ids 按你设定的最大幕数精选注入完整原文，跨章节其余阶段放 outline_node_ids。
3) 所有 node_id 必须来自候选列表，严禁编造。

（你上方填写的自定义指令将附加在末尾，并在不破坏上述工具核实与 JSON 协议的前提下优先遵循）`)}</pre>
              </details>
            </div>
            <details style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--rule);">
              <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--ink);">高级限制选项（默认留空沿用默认值 · 填 0 表示不限制，按所填原样生效）</summary>
              <div style="font-size:11px;color:var(--ink-2);margin:6px 0 8px;line-height:1.5;">
                展开此区默认你清楚所选模型与接口的上下文/协议边界；系统不会在后台静默改写或强行压低你填的值。
              </div>
              <div class="fld-row-2">
                <div class="fld-group">
                  <label class="fld">Decision 单批最大问题数（留空/0=不分批，超上限自动二分拆批）</label>
                  <input id="cfgLimDecisionBatch" type="number" min="0" step="1" value="${esc(cfg.retrievalLimits?.decisionBatchSize ?? '')}" placeholder="留空不限制（遇接口上限自动二分并发重试；填值原样透传）" />
                </div>
                <div class="fld-group">
                  <label class="fld">Shot 2 候选幕预算（留空/0=不限制，超上限自动二分拆批）</label>
                  <input id="cfgLimShot2Budget" type="number" min="0" step="1" value="${esc(cfg.retrievalLimits?.shot2Budget ?? '')}" placeholder="留空不限制（可按需手动限定候选幕数）" />
                </div>
              </div>
              <div class="fld-row-2">
                <div class="fld-group">
                  <label class="fld">单卷最多入选幕数（默认 4 · 0=不限制单卷上限）</label>
                  <input id="cfgLimMaxPerArc" type="number" min="0" step="1" value="${esc(cfg.retrievalLimits?.maxPerArc ?? '')}" placeholder="留空默认 4（填 0 纯按相关度排序）" />
                </div>
                <div class="fld-group">
                  <label class="fld">Agent 单次 read_scene 幕数（默认 10 · 0=不限制）</label>
                  <input id="cfgLimMaxReadScenes" type="number" min="0" step="1" value="${esc(cfg.retrievalLimits?.maxReadScenes ?? '')}" placeholder="留空默认 10（大上下文模型可调高）" />
                </div>
              </div>
              <div class="fld-row-2">
                <div class="fld-group">
                  <label class="fld">Agent 单次展开卷数（默认 12 · 0=不限制）</label>
                  <input id="cfgLimMaxExpandArcs" type="number" min="0" step="1" value="${esc(cfg.retrievalLimits?.maxExpandArcs ?? '')}" placeholder="留空默认 12" />
                </div>
                <div class="fld-group">
                  <label class="fld">角色时间线字符上限（默认 32000 · 0=不截断全量）</label>
                  <input id="cfgLimTimelineChars" type="number" min="0" step="1000" value="${esc(cfg.retrievalLimits?.timelineMaxChars ?? '')}" placeholder="留空默认 32000" />
                </div>
              </div>
              <div class="fld-group">
                <label class="fld">Rerank 单文档字符上限（默认 2000 · 0=不截断）</label>
                <input id="cfgLimRerankDocChars" type="number" min="0" step="500" value="${esc(cfg.retrievalLimits?.rerankDocMaxChars ?? '')}" placeholder="留空默认 2000（适配小窗口如 BGE-M3；长窗口可调高或填 0）" />
              </div>
              <label style="display:flex;align-items:flex-start;gap:6px;font-size:12px;margin-top:6px;cursor:pointer;line-height:1.45;">
                <input id="cfgLimLowCostFullText" type="checkbox" ${cfg.retrievalLimits?.lowCostFullText ? 'checked' : ''} style="margin-top:2px;" />
                <span><strong>单轮模式（low-cost）直喂候选幕完整原文</strong>（约 5 万～12 万字 · 适合按次计费、严限 RPM 或不支持工具调用的 128K+ 大上下文渠道；单枪即可读到摘要未载的原句与暗语）</span>
              </label>
            </details>
          </div>
        </details>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border:1px dashed var(--line);border-radius:6px;margin-top:4px;">
          <span style="font-size:12px;color:var(--ink-muted);">旧版遗留的目录向量缓存（<code>toc_vectors.json</code> / 本地向量存储）已停用，可一键清理释放空间。</span>
          <button id="cfgPurgeVectorsBtn" type="button" class="btn-sm btn-danger" style="white-space:nowrap;">清除已有向量数据</button>
        </div>
        <div id="cfgStatus" class="pane-sub"></div>
      </div>
      <div class="modal-foot">
        <button data-close-modal>取消</button>
        <button id="cfgSaveBtn" class="btn-seal">保存到服务端</button>
      </div>
    `;
    bindCloseButtons();
    $('#cfgClearRetrievalPromptBtn')?.addEventListener('click', () => {
      const el = $('#cfgCustomRetrievalPrompt');
      if (el) el.value = '';
    });

    if (cfg.stProxyMode) $('#cfgStProxy').value = cfg.stProxyMode;
    $('#toggleCfgKey').addEventListener('click', () => {
      const inp = $('#cfgKey');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    });

    $('#cfgModelSelect').addEventListener('change', (e) => {
      const picked = e.target.value.trim();
      if (picked) {
        $('#cfgModel').value = picked;
        $('#cfgStatus').textContent = `已选择模型：${picked}（点击下方「保存到服务端」生效）`;
      }
    });

    $('#cfgModel').addEventListener('input', (e) => {
      const val = e.target.value.trim();
      const sel = $('#cfgModelSelect');
      if (sel && sel.style.display !== 'none') {
        const hasOpt = [...sel.options].some((o) => o.value === val);
        sel.value = hasOpt ? val : '';
      }
    });

    const parseCustomHeadersInput = () => {
      const raw = ($('#cfgCustomHeaders')?.value || '').trim();
      if (!raw) return {};
      const nameRe = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
      let obj;
      if (raw.startsWith('{')) {
        try {
          obj = JSON.parse(raw);
        } catch (e) {
          throw new Error('自定义请求头 JSON 格式无效：' + e.message);
        }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          throw new Error('自定义请求头必须是 JSON 对象，例如 {"X-Custom":"value"}');
        }
      } else {
        obj = {};
        for (const line of raw.split(/\r?\n/)) {
          const s = line.trim();
          if (!s || s.startsWith('#')) continue;
          const idx = s.indexOf(':');
          if (idx <= 0) throw new Error(`自定义请求头格式无效（缺少冒号）：${s.slice(0, 40)}`);
          obj[s.slice(0, idx).trim()] = s.slice(idx + 1).trim();
        }
      }
      const out = {};
      for (const [k, v] of Object.entries(obj)) {
        const name = String(k || '').trim();
        if (!name || !nameRe.test(name)) {
          throw new Error(`自定义请求头名称不合法：${name || '(空)'}`);
        }
        if (v === null || v === undefined) continue;
        out[name] = String(v).replace(/[\r\n]+/g, ' ').trim();
      }
      return out;
    };

    const isCustomHeadersDirty = () => ($('#cfgCustomHeaders')?.value || '').trim() !== initialCustomHeadersRaw.trim();

    $('#cfgFetchModels').addEventListener('click', async () => {
      const btn = $('#cfgFetchModels');
      btn.disabled = true;
      $('#cfgStatus').textContent = '正在拉取模型列表...';
      try {
        const customHeaders = isCustomHeadersDirty() ? parseCustomHeadersInput() : undefined;
        const j = await fetchModels($('#cfgBase').value.trim(), $('#cfgKey').value.trim(), customHeaders, $('#cfgStProxy')?.value);
        if (seq !== getModalSeq()) return;
        if (j?.ok === false) throw new Error(j.error || '拉取失败');
        const models = j.models || [];
        const sel = $('#cfgModelSelect');
        if (sel && models.length) {
          const cur = $('#cfgModel').value.trim();
          sel.innerHTML =
            `<option value="">-- 从已拉取的 ${models.length} 个模型中选择 --</option>` +
            models.map((m) => `<option value="${esc(m)}" ${m === cur ? 'selected' : ''}>${esc(m)}</option>`).join('');
          sel.style.display = 'block';
          if (!cur || !models.includes(cur)) {
            $('#cfgModel').value = models[0];
            sel.value = models[0];
          }
        }
        $('#cfgStatus').textContent = models.length
          ? `已拉取 ${models.length} 个可用模型，可在下拉框直接选择`
          : '接口返回了 0 个模型，请手动输入模型名称';
      } catch (e) {
        if (seq !== getModalSeq()) return;
        $('#cfgStatus').textContent = '拉取失败: ' + e.message;
      } finally {
        if (seq === getModalSeq()) btn.disabled = false;
      }
    });

    $('#cfgSaveBtn').addEventListener('click', async () => {
      const btn = $('#cfgSaveBtn');
      btn.disabled = true;
      try {
        const rawMaxTokens = Number($('#cfgMaxTokens').value);
        const rawTempStr = $('#cfgTemperature').value.trim();
        const parsedTemp = rawTempStr === '' ? null : Number(rawTempStr);
        const reVal = ($('#cfgReasoningEffort')?.value || '').trim().toLowerCase();
        const patch = {
          chatBase: $('#cfgBase').value.trim(),
          chatModel: $('#cfgModel').value.trim(),
          defaultCorpus: $('#cfgDefaultCorpus').value,
          maxTokens: Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? Math.floor(rawMaxTokens) : null,
          temperature: parsedTemp !== null && Number.isFinite(parsedTemp) && parsedTemp >= 0 && parsedTemp <= 2 ? parsedTemp : null,
          reasoningEffort: reVal || null,
          llmStream: $('#cfgStream') ? $('#cfgStream').checked : true,
          retrievalMode: $('#cfgRetrievalMode')?.value === 'low-cost' ? 'low-cost' : 'agent',
          rerankBase: ($('#cfgRerankBase')?.value || '').trim(),
          rerankModel: ($('#cfgRerankModel')?.value || '').trim(),
          fastEngine: ($('#cfgFastEngine')?.value || 'auto').trim(),
          decisionModel: ($('#cfgDecisionModel')?.value || 'gemini-decision-1').trim(),
          decisionBase: ($('#cfgDecisionBase')?.value || '').trim(),
          customRetrievalPrompt: ($('#cfgCustomRetrievalPrompt')?.value || '').trim(),
          retrievalLimits: (() => {
            const out = {};
            const map = [
              ['decisionBatchSize', '#cfgLimDecisionBatch'],
              ['shot2Budget', '#cfgLimShot2Budget'],
              ['maxPerArc', '#cfgLimMaxPerArc'],
              ['maxReadScenes', '#cfgLimMaxReadScenes'],
              ['maxExpandArcs', '#cfgLimMaxExpandArcs'],
              ['timelineMaxChars', '#cfgLimTimelineChars'],
              ['rerankDocMaxChars', '#cfgLimRerankDocChars'],
            ];
            for (const [k, sel] of map) {
              if (!$(sel)) continue;
              const raw = String($(sel).value ?? '').trim();
              if (raw === '') {
                out[k] = '';
                continue;
              }
              const n = Number(raw);
              if (Number.isFinite(n) && n >= 0) out[k] = Math.floor(n);
            }
            if ($('#cfgLimLowCostFullText')) out.lowCostFullText = Boolean($('#cfgLimLowCostFullText').checked);
            return out;
          })(),
        };
        if ($('#cfgStProxy')) patch.stProxyMode = $('#cfgStProxy').value;
        if (isCustomHeadersDirty()) patch.customHeaders = parseCustomHeadersInput();
        const newKey = $('#cfgKey').value.trim();
        if (newKey) patch.chatKey = newKey;
        const newRerankKey = ($('#cfgRerankKey')?.value || '').trim();
        if (newRerankKey) patch.rerankKey = newRerankKey;
        const newDecisionKeys = ($('#cfgDecisionKeys')?.value || '').trim();
        if (newDecisionKeys) patch.decisionKeys = newDecisionKeys;
        const res = await saveConfig(patch);
        if (window.parent && window.parent !== window) {
          const stSync = {
            retrievalMode: patch.retrievalMode,
            rerankBase: patch.rerankBase,
            rerankModel: patch.rerankModel,
            fastEngine: patch.fastEngine,
            decisionModel: patch.decisionModel,
            decisionBase: patch.decisionBase,
            customRetrievalPrompt: patch.customRetrievalPrompt,
            retrievalLimits: patch.retrievalLimits,
          };
          if ('customHeaders' in patch) {
            stSync.customHeaders = patch.customHeaders;
          } else if (patch.chatBase !== String(cfg.chatBase || '').trim()) {
            stSync.customHeaders = {};
          }
          if (newRerankKey) stSync.rerankKey = newRerankKey;
          if (newDecisionKeys) stSync.decisionKeys = newDecisionKeys;
          await requestStParent('lorecodex:st-save-settings', { patch: stSync }, 'lorecodex:st-settings-saved', 4000).catch(() => {});
        }
        state.modelName = res.config?.chatModel || patch.chatModel;
        actions.refreshModelMeta?.();
        showToast('服务模型配置已保存', 'ok');
        if (seq !== getModalSeq()) return;
        closeModal();
      } catch (e) {
        if (seq === getModalSeq()) $('#cfgStatus').textContent = '保存失败: ' + e.message;
      } finally {
        if (seq === getModalSeq()) btn.disabled = false;
      }
    });

    $('#cfgPurgeVectorsBtn')?.addEventListener('click', async () => {
      const ok = window.confirm('确定要清除所有历史遗留的向量数据与旧 Embedding 配置吗？\n\n此操作不会影响任何书库原文、目录或手账记忆。');
      if (!ok) return;
      const btn = $('#cfgPurgeVectorsBtn');
      btn.disabled = true;
      $('#cfgStatus').textContent = '正在清除旧向量数据...';
      try {
        const res = await purgeLegacyVectors();
        if (seq !== getModalSeq()) return;
        const count = Number(res?.removedFiles ?? res?.totalRemoved ?? 0);
        const msg = count > 0
          ? `已清除 ${count} 份旧向量数据${res?.clearedConfig ? '及旧 Embedding 配置' : ''}`
          : res?.clearedConfig
            ? '未发现旧向量文件，已清理旧 Embedding 配置字段'
            : '未发现残留的旧向量数据';
        $('#cfgStatus').textContent = msg;
        showToast(msg, 'ok');
      } catch (e) {
        if (seq === getModalSeq()) $('#cfgStatus').textContent = '清除失败: ' + e.message;
        showToast('清除失败: ' + e.message, 'err');
      } finally {
        if (seq === getModalSeq()) btn.disabled = false;
      }
    });
  } catch (e) {
    if (seq !== getModalSeq()) return;
    const body = $('#settingsBody');
    if (body) body.textContent = '加载配置失败: ' + e.message;
  }
}

async function confirmAndDeleteCorpus(corpus, { onDeleted } = {}) {
  const cid = String(corpus?.id || '').trim();
  const cname = String(corpus?.name || cid).trim();
  if (!cid) return false;
  const ok = window.confirm(
    `确定要永久删除书库「${cname}」(${cid}) 吗？\n\n此操作会移除该书库的索引、原文切片与配置，且无法撤销。`
  );
  if (!ok) return false;
  try {
    const res = await deleteCorpus(cid);
    state.sceneCache.clear();
    state.corpora = res.corpora || [];
    showToast(`已删除书库「${cname}」`, 'ok');
    if (state.corpusId === cid) {
      const nextId = res.defaultCorpus || state.corpora[0]?.id || '';
      if (nextId && state.corpora.some((x) => x.id === nextId)) {
        await actions.switchCorpus?.(nextId);
      } else {
        actions.renderEmptyLibraryState?.();
      }
    }
    if (typeof onDeleted === 'function') await onDeleted(res);
    return true;
  } catch (e) {
    showToast(`删除失败: ${e.message}`, 'err');
    return false;
  }
}

export async function openLibraryModal() {
  const seq = openDialog(`
    <div class="modal-head">
      <span class="modal-title">书库管理</span>
      <button class="btn-ghost" data-close-modal>✕</button>
    </div>
    <div class="modal-body" id="libModalBody"><div style="color:var(--ink-muted);">正在载入书库列表...</div></div>
  `, 'wide');

  let libSeq = 0;
  const renderList = async (forceReload = false) => {
    const myLibSeq = ++libSeq;
    try {
      const listRes = forceReload ? await reloadCorpora() : await fetchCorpora();
      if (seq !== getModalSeq() || myLibSeq !== libSeq) return;
      state.corpora = listRes.corpora || [];
      const rows = state.corpora;

      const cardsHtml = rows.length
        ? rows
            .map((c) => {
              const st = c.stats || {};
              const arcs = Number(st.arcs) || 0;
              const scenes = Number(st.scenes) || 0;
              const llmScenes = Number(st.llm_scenes) || 0;
              const isCur = c.id === state.corpusId;
              const llmBadge =
                scenes === 0
                  ? '<span class="lib-badge">空书库</span>'
                  : llmScenes >= scenes
                  ? `<span class="lib-badge ok">智能目录已就绪 (${llmScenes}/${scenes})</span>`
                  : `<span class="lib-badge warn">待建智能目录 (${llmScenes}/${scenes} 幕)</span>`;
              return `
                <div class="lib-card ${isCur ? 'current' : ''}" data-lib-id="${esc(c.id)}">
                  <div class="lib-card-main">
                    <div class="lib-card-title">
                      <b>${esc(c.name || c.id)}</b>
                      <span class="lib-card-id">${esc(c.id)}</span>
                      ${isCur ? '<span class="lib-badge cur">当前打开</span>' : ''}
                    </div>
                    <div class="lib-card-meta">
                      <span>${arcs} 卷 · ${scenes} 幕 · ${fmtChars(st.total_chars || 0)}</span>
                      ${llmBadge}
                    </div>
                  </div>
                  <div class="lib-card-actions">
                    <button type="button" class="btn-sm" data-lib-open="${esc(c.id)}" ${isCur ? 'disabled' : ''}>${isCur ? '当前' : '打开'}</button>
                    <button type="button" class="btn-sm ${llmScenes < scenes ? 'btn-seal' : ''}" data-lib-upgrade="${esc(c.id)}">智能目录</button>
                    <button type="button" class="btn-sm" data-lib-export="${esc(c.id)}" title="导出完整书库包（含原文）">导出</button>
                    <button type="button" class="btn-sm" data-lib-export-index="${esc(c.id)}" title="仅导出目录摘要、别名表与锚点（不含原著正文，便于创意工坊合规分享）">导出索引</button>
                    <button type="button" class="btn-sm btn-danger" data-lib-delete="${esc(c.id)}">删除</button>
                  </div>
                </div>`;
            })
            .join('')
        : '<div style="text-align:center;padding:28px 12px;color:var(--ink-muted);font-size:13px;">当前没有任何书库，点击下方「导入新书」开始。</div>';

      $('#modalDialog').innerHTML = `
        <div class="modal-head">
          <span class="modal-title">书库管理（共 ${rows.length} 本）</span>
          <button class="btn-ghost" data-close-modal>✕</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:10px;">
          <div class="lib-list">${cardsHtml}</div>
        </div>
        <div class="modal-foot">
          <button id="libImportBtn" type="button" class="btn-seal" style="margin-right:auto;">+ 导入新书</button>
          <button id="libReloadBtn" type="button" class="btn-sm">重新扫描</button>
          <button data-close-modal>关闭</button>
        </div>
      `;

      bindCloseButtons();
      $('#libImportBtn')?.addEventListener('click', () => openImportModal());
      $('#libReloadBtn')?.addEventListener('click', () => renderList(true));

      $('#modalDialog').querySelectorAll('[data-lib-open]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await actions.switchCorpus?.(btn.dataset.libOpen, { notifyParent: true });
          closeModal();
        });
      });
      $('#modalDialog').querySelectorAll('[data-lib-upgrade]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const cid = btn.dataset.libUpgrade;
          if (state.corpusId !== cid) {
            await actions.switchCorpus?.(cid, { notifyParent: true });
          }
          openCorpusModal('upgrade');
        });
      });
      $('#modalDialog').querySelectorAll('[data-lib-export]').forEach((btn) => {
        btn.addEventListener('click', () => {
          exportCorpusLorepack(btn.dataset.libExport).catch((e) => showToast('导出失败: ' + e.message, 'err'));
        });
      });
      $('#modalDialog').querySelectorAll('[data-lib-export-index]').forEach((btn) => {
        btn.addEventListener('click', () => {
          exportCorpusLoreIndex(btn.dataset.libExportIndex).catch((e) => showToast('导出索引失败: ' + e.message, 'err'));
        });
      });
      $('#modalDialog').querySelectorAll('[data-lib-delete]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const target = rows.find((x) => x.id === btn.dataset.libDelete);
          if (!target) return;
          const deleted = await confirmAndDeleteCorpus(target);
          if (deleted) await renderList(false);
        });
      });
    } catch (e) {
      if (seq !== getModalSeq() || myLibSeq !== libSeq) return;
      const body = $('#libModalBody');
      if (body) body.textContent = '加载书库列表失败: ' + e.message;
    }
  };

  await renderList(false);
}

export async function openCorpusModal(initialTab = 'basic') {
  if (!state.corpusId) return showToast('请先选择一个书库', 'err');
  const seq = openDialog(`
    <div class="modal-head">
      <span class="modal-title">编辑书库配置 · ${esc(state.corpusId)}</span>
      <button class="btn-ghost" data-close-modal>✕</button>
    </div>
    <div class="modal-body" id="corpusModalLoading">正在读取 corpus.json...</div>
  `);

  try {
    const detail = await fetchCorpusDetail(state.corpusId);
    if (seq !== getModalSeq()) return;
    const c = detail.config;
    const stageText = (c.stage_card_patterns || []).join('\n');

    const normalizeAliasRows = (cfg) => {
      const lockedSet = new Set(
        (Array.isArray(cfg?.locked_aliases) ? cfg.locked_aliases : [])
          .map((x) => String(x || '').trim())
          .filter(Boolean)
      );
      return (Array.isArray(cfg?.aliases) ? cfg.aliases : [])
        .map((g) => (Array.isArray(g) ? g.map((x) => String(x || '').trim()).filter(Boolean) : []))
        .filter((g) => g.length)
        .map((g) => {
          const text = g.join(', ');
          const locked = lockedSet.has(text) || (g[0] ? lockedSet.has(g[0]) : false);
          return { text, locked };
        });
    };

    const normalizeGlossaryRows = (cfg) => {
      const lockedSet = new Set(
        (Array.isArray(cfg?.locked_glossary) ? cfg.locked_glossary : [])
          .map((x) => String(x || '').trim())
          .filter(Boolean)
      );
      return (Array.isArray(cfg?.glossary) ? cfg.glossary : [])
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .map((text) => ({ text, locked: lockedSet.has(text) }));
    };

    let aliasRows = normalizeAliasRows(c);
    let glossaryRows = normalizeGlossaryRows(c);

    const seriesList = Array.isArray(state.index?.series) ? state.index.series : [];
    const totalScenes = Number(state.index?.stats?.scenes || detail.stats?.scenes || 0);
    const llmScenes = Number(state.index?.stats?.llm_scenes || 0);
    const seriesOptions = [
      '<option value="">全部卷宗</option>',
      ...seriesList.map(
        (s) => `<option value="${esc(s.series)}">${esc(s.series)} (${Number(s.arcs) || 0}卷 / ${Number(s.scenes) || 0}幕)</option>`
      ),
    ].join('');

    $('#modalDialog').innerHTML = `
      <div class="modal-head">
        <span class="modal-title">语料包在线配置 · ${esc(c.name)} (${esc(c.id)})</span>
        <button class="btn-ghost" data-close-modal>✕</button>
      </div>
      <div class="modal-tabs">
        <div class="modal-tab active" data-ctab="basic">基础与世界观</div>
        <div class="modal-tab" data-ctab="aliases">别名与编制表</div>
        <div class="modal-tab" data-ctab="memory">司书手账</div>
        <div class="modal-tab" data-ctab="framing">防误判与注入包装</div>
        <div class="modal-tab" data-ctab="upgrade">智能目录补全</div>
      </div>
      <div class="modal-body">
        <div id="ctab-basic" class="ctab-pane" style="display:flex;flex-direction:column;gap:10px;">
          <div class="fld-group"><label class="fld">显示名称</label><input id="ccName" type="text" value="${esc(c.name)}" /></div>
          <div class="fld-group"><label class="fld">书库简介</label><textarea id="ccDesc" rows="2">${esc(c.description || '')}</textarea></div>
          <div class="fld-row-2">
            <div class="fld-group"><label class="fld">防剧透进度标签</label><input id="ccOrderLabel" type="text" value="${esc(c.spoiler_gate?.order_label || '章节进度')}" /></div>
            <div class="fld-group" style="justify-content:flex-end;">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;">
                <input id="ccSpoilerEnabled" type="checkbox" ${c.spoiler_gate?.enabled ? 'checked' : ''} />
                <span>默认开启防剧透门控</span>
              </label>
            </div>
          </div>
          <details class="adv-details">
            <summary>高级检索与世界观调优（开发者）</summary>
            <div class="adv-details-body">
              <div class="fld-group"><label class="fld">3层自动折叠阈值 (卷)</label><input id="ccThreshold" type="number" min="20" value="${Math.max(20, Number(c.hierarchy?.auto_series_threshold) || 250)}" /></div>
              <div class="fld-group"><label class="fld">世界观前提 (world_premise)</label><textarea id="ccPremise" rows="3">${esc(c.world_premise || '')}</textarea></div>
              <div class="fld-group"><label class="fld">主动触发召回条件</label><textarea id="ccTriggers" rows="2">${esc(c.active_recall_triggers || '')}</textarea></div>
              <div class="fld-group"><label class="fld">日常跳过判据</label><textarea id="ccSkip" rows="2">${esc(c.skip_criteria || '')}</textarea></div>
            </div>
          </details>
        </div>

        <div id="ctab-aliases" class="ctab-pane" style="display:none;flex-direction:column;gap:10px;">
          <div class="fld-group">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <label class="fld" style="margin:0;">人物/实体别名组（逗号分隔，锁定后 LLM 补全不会覆盖）</label>
              <button id="ccAddAliasBtn" type="button" class="btn-sm">+ 添加别名组</button>
            </div>
            <div id="ccAliasesList" style="display:flex;flex-direction:column;gap:6px;max-height:190px;overflow-y:auto;padding-right:2px;"></div>
          </div>
          <div class="fld-group">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <label class="fld" style="margin:0;">编制/势力/关系速查表（锁定后 LLM 补全不会覆盖）</label>
              <button id="ccAddGlossaryBtn" type="button" class="btn-sm">+ 添加词条</button>
            </div>
            <div id="ccGlossaryList" style="display:flex;flex-direction:column;gap:6px;max-height:170px;overflow-y:auto;padding-right:2px;"></div>
          </div>
          <div class="fld-row-2">
            <div class="fld-group"><label class="fld">防张冠李戴 OC 示例（逗号分隔）</label><input id="ccOc" type="text" value="${esc((c.oc_examples || []).join(', '))}" /></div>
            <div class="fld-group"><label class="fld">英文短语扫描排除词（逗号分隔）</label><input id="ccEnExcl" type="text" value="${esc((c.grep?.english_exclude_terms || []).join(', '))}" /></div>
          </div>
        </div>

        <div id="ctab-memory" class="ctab-pane" style="display:none;flex-direction:column;gap:10px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div class="pane-sub" id="ccMemStats" style="margin:0;">正在翻开司书笺语的手账...</div>
            <button id="ccMemClearBtn" type="button" class="btn-sm">清空未锁定笔记</button>
          </div>
          <div class="fld-group">
            <input id="ccMemSearch" type="text" placeholder="按主题、线索词或节点编号检索笺语手账..." />
          </div>
          <div id="ccMemList" style="display:flex;flex-direction:column;gap:8px;max-height:330px;overflow-y:auto;padding-right:2px;"></div>
        </div>

        <div id="ctab-framing" class="ctab-pane" style="display:none;flex-direction:column;gap:10px;">
          <div class="fld-group"><label class="fld">舞台/城市卡屏蔽正则（每行一条，匹配时禁止拿卡名搜目录）</label><textarea id="ccStage" rows="2">${esc(stageText)}</textarea></div>
          <div class="fld-group"><label class="fld">氛围分流指引 (tone_routing_hints)</label><textarea id="ccToneHints" rows="2">${esc(c.tone_routing_hints || '')}</textarea></div>
          <div class="fld-row-2">
            <div class="fld-group"><label class="fld">注入 XML 标签名</label><input id="ccXmlTag" type="text" value="${esc(c.prompt_framing?.xml_tag || '')}" /></div>
            <div class="fld-group"><label class="fld">用户身份防混淆提示</label><input id="ccUserGuard" type="text" value="${esc(c.user_identity_guard?.note || '')}" /></div>
          </div>
          <div class="fld-group"><label class="fld">注入导语 Header</label><textarea id="ccHeader" rows="2">${esc(c.prompt_framing?.header || '')}</textarea></div>
          <div class="fld-group"><label class="fld">事实优先级规则</label><textarea id="ccPriority" rows="2">${esc(c.prompt_framing?.priority_rule || '')}</textarea></div>
        </div>

        <div id="ctab-upgrade" class="ctab-pane" style="display:none;flex-direction:column;gap:10px;">
          <div class="pane-sub" id="ccUpgCoverage">
            当前智能目录覆盖度：<b>${llmScenes}</b> / ${totalScenes} 幕（单幕章节自动复用幕级摘要，支持断点续传与分卷补全）
          </div>
          <div class="fld-group">
            <label class="fld">目标分卷范围</label>
            <select id="ccUpgSeries" class="fld-sel">${seriesOptions}</select>
          </div>
          <div class="fld-row-2">
            <div class="fld-group">
              <label class="fld">并发数（推荐 6~12）</label>
              <input id="ccUpgWorkers" type="number" min="1" max="24" value="8" />
            </div>
            <div class="fld-group">
              <label class="fld">限量章数（0 = 所选范围全部）</label>
              <input id="ccUpgLimit" type="number" min="0" value="0" />
            </div>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px;font-size:12px;">
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
              <input id="ccUpgSynthMeta" type="checkbox" checked />
              <span>同时提炼别名表、设定速查与分卷简介</span>
            </label>
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
              <input id="ccUpgForce" type="checkbox" />
              <span>强制重生成已有摘要</span>
            </label>
          </div>
          <div id="ccUpgEstimate" class="pane-sub"></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
            <button id="ccUpgStartBtn" type="button" class="btn-seal">补全智能目录</button>
            <button id="ccUpgStopBtn" type="button" class="btn-sm" style="display:none;">暂停并保存断点</button>
          </div>
          <div id="ccUpgJobWrap" style="display:none;flex-direction:column;gap:6px;">
            ${renderJobProgressMarkup('ccUpg')}
            <div id="ccUpgJobStatus" style="font-size:12px;font-weight:600;">准备补全...</div>
            <div id="ccUpgJobLogs" class="job-logs"></div>
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <div style="display:flex;gap:6px;margin-right:auto;">
          <button id="ccDeleteBtn" type="button" class="btn-sm btn-danger" title="永久删除当前书库">删除此书库</button>
          <button id="ccExportPackBtn" type="button" class="btn-sm" title="导出为单个 .lorepack.json 文件，可直接导入 TauriTavern / 手机内置免服务端引擎">导出 .lorepack</button>
          <button id="ccExportIndexBtn" type="button" class="btn-sm" title="仅导出目录、摘要、别名与锚点 (.loreindex.json)，不含原著正文，适合合规分享">导出仅索引 (.loreindex)</button>
        </div>
        <button data-close-modal>取消</button>
        <button id="ccSaveBtn" class="btn-seal">保存并热重载语料</button>
      </div>
    `;

    bindCloseButtons();
    $('#ccDeleteBtn')?.addEventListener('click', async () => {
      const deleted = await confirmAndDeleteCorpus(c);
      if (deleted) closeModal();
    });
    $('#ccExportPackBtn')?.addEventListener('click', () => {
      exportCorpusLorepack(c.id).catch((e) => showToast('导出失败: ' + e.message, 'err'));
    });
    $('#ccExportIndexBtn')?.addEventListener('click', () => {
      exportCorpusLoreIndex(c.id).catch((e) => showToast('导出索引失败: ' + e.message, 'err'));
    });
    const renderEditorRows = (containerId, rows, placeholder, emptyHint, rowKind) => {
      const wrap = $(containerId);
      if (!wrap) return;
      if (!rows.length) {
        wrap.innerHTML = `<div class="pane-sub" style="padding:6px 8px;border:1px dashed var(--rule);border-radius:var(--radius-sm);">${esc(emptyHint)}</div>`;
        return;
      }
      wrap.innerHTML = rows
        .map(
          (item, idx) => `
          <div class="cc-kv-row" data-kind="${esc(rowKind)}" data-idx="${idx}" style="display:flex;align-items:center;gap:6px;">
            <input type="text" class="cc-kv-input" data-kind="${esc(rowKind)}" data-idx="${idx}" value="${esc(item.text)}" placeholder="${esc(placeholder)}" style="flex:1;min-width:0;" />
            <label style="display:flex;align-items:center;gap:4px;font-size:11.5px;white-space:nowrap;cursor:pointer;" title="锁定后 LLM 补全不会覆盖此项">
              <input type="checkbox" class="cc-kv-lock" data-kind="${esc(rowKind)}" data-idx="${idx}" ${item.locked ? 'checked' : ''} />
              <span>锁定</span>
            </label>
            <button type="button" class="btn-sm btn-danger cc-kv-del" data-kind="${esc(rowKind)}" data-idx="${idx}" title="删除">✕</button>
          </div>`
        )
        .join('');

      wrap.querySelectorAll('.cc-kv-input').forEach((inp) => {
        inp.addEventListener('input', () => {
          const i = Number(inp.dataset.idx);
          if (rows[i]) rows[i].text = inp.value;
        });
      });
      wrap.querySelectorAll('.cc-kv-lock').forEach((chk) => {
        chk.addEventListener('change', () => {
          const i = Number(chk.dataset.idx);
          if (rows[i]) rows[i].locked = chk.checked;
        });
      });
      wrap.querySelectorAll('.cc-kv-del').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.dataset.idx);
          rows.splice(i, 1);
          renderEditorRows(containerId, rows, placeholder, emptyHint, rowKind);
        });
      });
    };

    const renderAliasesEditor = () =>
      renderEditorRows(
        '#ccAliasesList',
        aliasRows,
        '例如：可露凯, HK416, 416',
        '暂无别名组，点击右上角「+ 添加别名组」或通过智能目录补全自动提炼。',
        'alias'
      );

    const renderGlossaryEditor = () =>
      renderEditorRows(
        '#ccGlossaryList',
        glossaryRows,
        '例如：格里芬：私人军事承包商',
        '暂无设定词条，点击右上角「+ 添加词条」或通过智能目录补全自动提炼。',
        'glossary'
      );

    renderAliasesEditor();
    renderGlossaryEditor();

    $('#ccAddAliasBtn')?.addEventListener('click', () => {
      aliasRows.push({ text: '', locked: false });
      renderAliasesEditor();
      const inputs = $('#ccAliasesList')?.querySelectorAll('.cc-kv-input');
      inputs?.[inputs.length - 1]?.focus();
    });

    $('#ccAddGlossaryBtn')?.addEventListener('click', () => {
      glossaryRows.push({ text: '', locked: false });
      renderGlossaryEditor();
      const inputs = $('#ccGlossaryList')?.querySelectorAll('.cc-kv-input');
      inputs?.[inputs.length - 1]?.focus();
    });

    let memNotes = [];
    let memLoaded = false;

    const renderMemoryList = () => {
      const statsEl = $('#ccMemStats');
      const listEl = $('#ccMemList');
      if (!statsEl || !listEl) return;
      const totalHits = memNotes.reduce((acc, n) => acc + (Number(n.hits) || 1), 0);
      const lockedCount = memNotes.filter((n) => n.locked).length;
      statsEl.innerHTML = `司书笺语已记下 <b>${memNotes.length}</b> 条直达路标（锁定 ${lockedCount} 条 · 累计复用 ${totalHits} 次，只存原文指针，防剧透且不替代原文）`;
      const kw = String($('#ccMemSearch')?.value || '').trim().toLowerCase();
      const byId = new Map(memNotes.map((n) => [n.id, n]));
      const filtered = kw
        ? memNotes.filter((n) => {
            const hay = `${n.topic} ${(n.triggers || []).join(' ')} ${n.summary || ''} ${(n.refs || []).map((r) => r.node_id).join(' ')} ${(n.arc_refs || []).map((a) => `${a.arc_id} ${a.title || ''}`).join(' ')}`.toLowerCase();
            return hay.includes(kw);
          })
        : memNotes;
      if (!filtered.length) {
        listEl.innerHTML = `<div class="pane-sub" style="margin:0;">${memNotes.length ? '手账里没有匹配该关键词的记录。' : '手账还是空的，开始检索后，司书笺语会自动把查证过的原文路标与关联线索记在这里，越用越快！'}</div>`;
        return;
      }
      listEl.innerHTML = filtered
        .map((n) => {
          const triggersHtml = (n.triggers || [])
            .slice(0, 6)
            .map((t) => `<span style="padding:1px 6px;border-radius:4px;background:var(--paper-alt);border:1px solid var(--rule);font-size:11px;">${esc(t)}</span>`)
            .join('');
          const refsHtml = (n.refs || [])
            .slice(0, 6)
            .map((r) => `<button type="button" class="btn-sm cc-mem-jump-node" data-nid="${esc(r.node_id)}" style="font-family:var(--mono);font-size:11px;padding:1px 6px;height:auto;">${esc(r.node_id)}${r.order != null ? `(序${esc(r.order)})` : ''}</button>`)
            .join('');
          const arcRefsHtml = (n.arc_refs || [])
            .slice(0, 5)
            .map((a) => `<button type="button" class="btn-sm cc-mem-jump-arc" data-aid="${esc(a.arc_id)}" style="font-size:11px;padding:1px 6px;height:auto;">${esc(a.title || a.arc_id)}${a.order != null ? `(序${esc(a.order)})` : ''}</button>`)
            .join('');
          const linkEntries = Object.entries(n.links || {})
            .filter(([tid, w]) => w > 0 && byId.has(tid))
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3);
          const linksHtml = linkEntries
            .map(([tid, w]) => `<button type="button" class="btn-sm cc-mem-jump-note" data-tid="${esc(tid)}" style="font-size:11px;padding:1px 6px;height:auto;">${esc(byId.get(tid).topic)} (${Number(w).toFixed(2)})</button>`)
            .join('');
          const lockTag = n.locked
            ? `<span style="font-size:10.5px;font-weight:500;padding:1px 5px;border-radius:3px;border:1px solid var(--seal);color:var(--seal);margin-right:5px;">已锁</span>`
            : '';
          return `
            <div class="cc-mem-card" data-mem-id="${esc(n.id)}" style="border:1px solid var(--rule-strong);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:5px;transition:border-color .2s;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                <div style="font-weight:600;font-size:13px;">${lockTag}${esc(n.topic)} <span style="font-weight:400;font-size:11px;opacity:.75;">· 命中 ${Number(n.hits) || 1} 次</span></div>
                <div style="display:flex;gap:6px;flex-shrink:0;">
                  <button type="button" class="btn-sm cc-mem-lock" data-id="${esc(n.id)}">${n.locked ? '解锁' : '锁定'}</button>
                  <button type="button" class="btn-sm cc-mem-del" data-id="${esc(n.id)}">删除</button>
                </div>
              </div>
              ${n.summary ? `<div style="font-size:12px;opacity:.88;line-height:1.45;">${esc(n.summary)}</div>` : ''}
              <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;">${triggersHtml}</div>
              <div style="font-size:11px;opacity:.88;display:flex;flex-wrap:wrap;gap:4px;align-items:center;"><span>原文指针：</span>${refsHtml}</div>
              ${arcRefsHtml ? `<div style="font-size:11px;opacity:.88;display:flex;flex-wrap:wrap;gap:4px;align-items:center;"><span>宏观卷：</span>${arcRefsHtml}</div>` : ''}
              ${linksHtml ? `<div style="font-size:11px;opacity:.88;display:flex;flex-wrap:wrap;gap:4px;align-items:center;"><span>关联线索：</span>${linksHtml}</div>` : ''}
            </div>`;
        })
        .join('');
      listEl.querySelectorAll('.cc-mem-jump-node').forEach((btn) => {
        btn.addEventListener('click', () => {
          const nid = btn.dataset.nid;
          if (!nid) return;
          closeModal();
          actions.openScene?.(nid);
        });
      });
      listEl.querySelectorAll('.cc-mem-jump-arc').forEach((btn) => {
        btn.addEventListener('click', () => {
          const aid = btn.dataset.aid;
          if (!aid) return;
          closeModal();
          actions.openArc?.(aid);
        });
      });
      listEl.querySelectorAll('.cc-mem-jump-note').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tid = btn.dataset.tid;
          const targetCard = [...listEl.querySelectorAll('.cc-mem-card')].find((el) => el.dataset.memId === tid);
          if (!targetCard) return;
          targetCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          targetCard.style.borderColor = 'var(--seal)';
          setTimeout(() => { targetCard.style.borderColor = 'var(--rule-strong)'; }, 1200);
        });
      });
      listEl.querySelectorAll('.cc-mem-lock').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            const mo = state.maxOrder > 0 ? state.maxOrder : null;
            const res = await updateLibrarianMemory(c.id, { action: 'toggle_lock', id: btn.dataset.id }, mo);
            if (seq !== getModalSeq()) return;
            memNotes = res.notes || [];
            renderMemoryList();
          } catch (e) {
            if (seq !== getModalSeq()) return;
            showToast('更新锁定状态失败: ' + e.message, 'err');
          }
        });
      });
      listEl.querySelectorAll('.cc-mem-del').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            const mo = state.maxOrder > 0 ? state.maxOrder : null;
            const res = await updateLibrarianMemory(c.id, { action: 'delete', id: btn.dataset.id }, mo);
            if (seq !== getModalSeq()) return;
            memNotes = res.notes || [];
            renderMemoryList();
            showToast('已从司书手账删除该条记录', 'ok');
          } catch (e) {
            if (seq !== getModalSeq()) return;
            showToast('删除失败: ' + e.message, 'err');
          }
        });
      });
    };

    const loadMemoryIfNeeded = async () => {
      if (memLoaded) return;
      try {
        const mo = state.maxOrder > 0 ? state.maxOrder : null;
        const res = await fetchLibrarianMemory(c.id, mo);
        if (seq !== getModalSeq()) return;
        memNotes = Array.isArray(res?.notes) ? res.notes : [];
        memLoaded = true;
        renderMemoryList();
      } catch (e) {
        if (seq !== getModalSeq()) return;
        if ($('#ccMemStats')) $('#ccMemStats').textContent = '加载失败: ' + e.message;
      }
    };

    $('#ccMemSearch')?.addEventListener('input', renderMemoryList);
    $('#ccMemClearBtn')?.addEventListener('click', async () => {
      if (!window.confirm('确认清空司书手账中所有未锁定的记录？（已锁定记录会保留）')) return;
      try {
        const mo = state.maxOrder > 0 ? state.maxOrder : null;
        const res = await updateLibrarianMemory(c.id, { action: 'clear', includeLocked: false }, mo);
        if (seq !== getModalSeq()) return;
        memNotes = res.notes || [];
        renderMemoryList();
        showToast(`已清空 ${res.changed || 0} 条未锁定笔记`, 'ok');
      } catch (e) {
        if (seq !== getModalSeq()) return;
        showToast('清空失败: ' + e.message, 'err');
      }
    });

    const activateCorpusTab = (targetTab) => {
      $('#modalDialog').querySelectorAll('[data-ctab]').forEach((t) => t.classList.toggle('active', t.dataset.ctab === targetTab));
      $('#modalDialog').querySelectorAll('.ctab-pane').forEach((p) => (p.style.display = 'none'));
      const pane = $(`#ctab-${targetTab}`);
      if (pane) pane.style.display = 'flex';
      if (targetTab === 'memory') loadMemoryIfNeeded();
    };
    $('#modalDialog')
      .querySelectorAll('[data-ctab]')
      .forEach((tab) => {
        tab.addEventListener('click', () => activateCorpusTab(tab.dataset.ctab));
      });
    if (initialTab && initialTab !== 'basic') {
      activateCorpusTab(initialTab);
    }

    const updateUpgEstimate = () => {
      const estEl = $('#ccUpgEstimate');
      if (!estEl) return;
      const workersVal = Math.min(Math.max(Number($('#ccUpgWorkers')?.value) || 8, 1), 24);
      const est = estimateIndexUpgradePlan(state.index, {
        series: $('#ccUpgSeries')?.value || '',
        limitArcs: Math.max(0, Number($('#ccUpgLimit')?.value) || 0),
        workers: workersVal,
        force: Boolean($('#ccUpgForce')?.checked),
        skipMeta: !$('#ccUpgSynthMeta')?.checked,
      });
      if (!est.totalArcs && !est.totalCalls) {
        estEl.textContent = '所选范围均已完成智能目录构建（如需重跑请勾选“强制重生成已有摘要”）';
        return;
      }
      estEl.textContent = est.totalArcs > 0
        ? `本次待补全 ${est.totalArcs} 章 / ${est.totalScenes} 幕 · 预计 ${est.totalCalls} 次请求（并发 ${est.effectiveWorkers}）· 启动前参考耗时约 ${formatDurationZh(est.estMinMs)} ~ ${formatDurationZh(est.estMaxMs)}`
        : `本次待补全 ${est.totalSeriesMeta} 卷全卷总览与别名设定 · 预计 ${est.totalCalls} 次请求 · 启动前参考耗时约 ${formatDurationZh(est.estMinMs)} ~ ${formatDurationZh(est.estMaxMs)}`;
    };
    updateUpgEstimate();
    $('#ccUpgSeries')?.addEventListener('change', updateUpgEstimate);
    $('#ccUpgWorkers')?.addEventListener('input', updateUpgEstimate);
    $('#ccUpgLimit')?.addEventListener('input', updateUpgEstimate);
    $('#ccUpgSynthMeta')?.addEventListener('change', updateUpgEstimate);
    $('#ccUpgForce')?.addEventListener('change', updateUpgEstimate);

    const upgBtn = $('#ccUpgStartBtn');
    const stopBtn = $('#ccUpgStopBtn');

    const refreshAfterUpg = async (isAborted = false) => {
      state.sceneCache.clear();
      const [listRes, freshDetail] = await Promise.all([
        fetchCorpora(),
        fetchCorpusDetail(c.id).catch(() => null),
      ]);
      state.corpora = listRes.corpora || [];
      await actions.switchCorpus?.(c.id, { keepRun: true });
      if (seq !== getModalSeq()) return;
      if (freshDetail?.config) {
        const fc = freshDetail.config;
        aliasRows = normalizeAliasRows(fc);
        glossaryRows = normalizeGlossaryRows(fc);
        renderAliasesEditor();
        renderGlossaryEditor();
      }
      const newLlm = Number(state.index?.stats?.llm_scenes) || 0;
      const newTot = Number(state.index?.stats?.scenes || totalScenes) || 0;
      if ($('#ccUpgCoverage')) {
        $('#ccUpgCoverage').innerHTML = isAborted
          ? `当前智能目录覆盖度：<b>${newLlm}</b> / ${newTot} 幕（已暂停并保存断点，可随时点击「补全智能目录」续传）`
          : `当前智能目录覆盖度：<b>${newLlm}</b> / ${newTot} 幕（已完成本轮补全并重载，新增别名与设定已同步至左侧标签页）`;
      }
      updateUpgEstimate();
    };

    const attachUpgJob = (jobObj, reused = false) => {
      upgBtn.disabled = true;
      $('#ccUpgJobWrap').style.display = 'flex';
      if (reused) {
        $('#ccUpgJobStatus').textContent = '已接管正在后台进行的智能目录构建任务...';
      }
      startModalJobPoll({
        jobId: jobObj.id,
        initialJob: jobObj,
        progPrefix: 'ccUpg',
        logsEl: $('#ccUpgJobLogs'),
        statusEl: $('#ccUpgJobStatus'),
        stopBtnEl: stopBtn,
        runningText: (job) => {
          const p = job?.progress;
          if (p && p.totalCalls > 0) {
            const etaStr = p.etaMs !== null && p.etaMs !== undefined ? ` · 剩余约 ${formatDurationZh(p.etaMs)}` : '';
            return `正在补全智能目录（${p.percent}%${etaStr}，可切回主页面或随时暂停）`;
          }
          return '正在补全智能目录（可切回主页面或稍候）...';
        },
        onDone: async (job) => {
          $('#ccUpgJobStatus').textContent = `补全完成（耗时 ${formatDurationZh(job?.progress?.elapsedMs)}）！正在热重载书库索引...`;
          await refreshAfterUpg(false);
          showToast(`书库「${c.id}」智能目录补全完成！`, 'ok');
          upgBtn.disabled = false;
        },
        onAborted: async () => {
          await refreshAfterUpg(true);
          showToast('已暂停 LLM 补全并保存断点', 'ok');
          upgBtn.disabled = false;
        },
        onError: () => {
          upgBtn.disabled = false;
        },
      });
    };

    const existingActiveJob = findRunningJobForCorpus(c.id);
    if (existingActiveJob) {
      attachUpgJob(existingActiveJob, true);
    }

    $('#ccUpgStartBtn')?.addEventListener('click', async () => {
      upgBtn.disabled = true;
      $('#ccUpgJobWrap').style.display = 'flex';
      $('#ccUpgJobStatus').textContent = '正在提交智能目录补全任务...';
      try {
        const res = await upgradeCorpus(c.id, {
          series: $('#ccUpgSeries').value,
          workers: Math.min(Math.max(Number($('#ccUpgWorkers')?.value) || 8, 1), 24),
          limitArcs: Math.max(0, Number($('#ccUpgLimit').value) || 0),
          skipMeta: !$('#ccUpgSynthMeta').checked,
          force: $('#ccUpgForce').checked,
        });
        if (seq !== getModalSeq()) return;
        attachUpgJob(res.job, Boolean(res.reused));
      } catch (e) {
        if (seq !== getModalSeq()) return;
        $('#ccUpgJobStatus').textContent = '提交失败: ' + e.message;
        upgBtn.disabled = false;
      }
    });

    $('#ccSaveBtn').addEventListener('click', async () => {
      const btn = $('#ccSaveBtn');
      btn.disabled = true;
      try {
        const splitLines = (v) => v.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        const splitComma = (v) => v.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
        const aliases = [];
        const lockedAliases = [];
        for (const row of aliasRows) {
          const group = splitComma(row.text || '');
          if (!group.length) continue;
          aliases.push(group);
          if (row.locked) lockedAliases.push(group.join(', '));
        }
        const glossary = [];
        const lockedGlossary = [];
        for (const row of glossaryRows) {
          const term = String(row.text || '').trim();
          if (!term) continue;
          glossary.push(term);
          if (row.locked) lockedGlossary.push(term);
        }

        await saveCorpusConfig(c.id, {
          name: $('#ccName').value.trim() || c.id,
          description: $('#ccDesc').value.trim(),
          world_premise: $('#ccPremise').value.trim(),
          active_recall_triggers: $('#ccTriggers').value.trim(),
          skip_criteria: $('#ccSkip').value.trim(),
          aliases,
          locked_aliases: Array.from(new Set(lockedAliases)),
          glossary,
          locked_glossary: Array.from(new Set(lockedGlossary)),
          oc_examples: splitComma($('#ccOc').value),
          stage_card_patterns: splitLines($('#ccStage').value),
          tone_routing_hints: $('#ccToneHints').value.trim(),
          user_identity_guard: { enabled: true, note: $('#ccUserGuard').value.trim() },
          spoiler_gate: {
            ...(c.spoiler_gate || {}),
            enabled: $('#ccSpoilerEnabled').checked,
            order_label: $('#ccOrderLabel').value.trim() || '章节进度',
          },
          hierarchy: {
            ...(c.hierarchy || {}),
            auto_series_threshold: Math.max(20, Number($('#ccThreshold').value) || 250),
          },
          grep: {
            ...(c.grep || {}),
            english_exclude_terms: splitComma($('#ccEnExcl').value),
          },
          prompt_framing: {
            ...(c.prompt_framing || {}),
            xml_tag: $('#ccXmlTag').value.trim(),
            header: $('#ccHeader').value.trim(),
            priority_rule: $('#ccPriority').value.trim(),
          },
        });

        const listRes = await fetchCorpora();
        state.corpora = listRes.corpora || [];
        await actions.switchCorpus?.(c.id, { keepRun: true });
        showToast(`书库「${c.id}」配置已更新并热重载`, 'ok');
        if (seq !== getModalSeq()) return;
        closeModal();
      } catch (e) {
        showToast('保存失败: ' + e.message, 'err');
      } finally {
        if (seq === getModalSeq()) btn.disabled = false;
      }
    });
  } catch (e) {
    if (seq !== getModalSeq()) return;
    const el = $('#corpusModalLoading');
    if (el) el.textContent = '加载失败: ' + e.message;
  }
}

export async function openStSettingsModal() {
  const seq = openDialog(`
    <div class="modal-head">
      <span class="modal-title">酒馆联动设置</span>
      <button class="btn-ghost" data-close-modal>✕</button>
    </div>
    <div class="modal-body"><div style="color:var(--ink-muted);">正在读取酒馆扩展配置...</div></div>
  `);

  try {
    const reply = await requestStParent('lorecodex:st-get-settings', {}, 'lorecodex:st-settings');
    if (seq !== getModalSeq()) return;
    const st = reply.settings || {};
    const arcs = state.index?.arcs || [];
    const maxAvail = Number(state.index?.stats?.max_order || state.corpusMeta?.stats?.max_order) || 0;
    const hasExplicitOrder = st.maxOrder !== null && st.maxOrder !== undefined && st.maxOrder !== '';
    const curOrder = hasExplicitOrder ? Math.max(0, Math.floor(Number(st.maxOrder) || 0)) : null;
    const curOrderVal = curOrder === null ? '' : String(curOrder);

    // Build human-readable spoiler gate options (per-arc if <=60 arcs, else per-series ceiling)
    const sgMeta = state.corpusMeta?.spoiler_gate || state.index?.corpus?.spoiler_gate || {};
    const defaultOrderHint =
      sgMeta.enabled && sgMeta.default_max_order ? `（当前默认：序 ≤ ${Number(sgMeta.default_max_order)}）` : '';
    const orderOptions = [
      { value: '', label: `跟随书库默认${defaultOrderHint}` },
      { value: '0', label: '全库开放（显式关闭防剧透）' },
    ];
    const orderedArcs = arcs
      .filter((a) => Number(a.order) > 0)
      .sort((a, b) => Number(a.order) - Number(b.order));
    if (orderedArcs.length > 0 && orderedArcs.length <= 60) {
      const seen = new Set();
      for (const a of orderedArcs) {
        const ord = Math.floor(Number(a.order));
        if (seen.has(ord)) continue;
        seen.add(ord);
        const seriesPrefix = a.series && a.series !== a.title ? `${a.series} · ` : '';
        orderOptions.push({
          value: String(ord),
          label: `序 ≤ ${ord} · ${seriesPrefix}${a.title || a.arc_id}`,
        });
      }
    } else if (orderedArcs.length > 60) {
      const seriesMax = new Map();
      for (const a of orderedArcs) {
        const sk = String(a.series || a.category || '默认分卷').trim();
        const ord = Math.floor(Number(a.order));
        if (!seriesMax.has(sk) || ord > seriesMax.get(sk).ord) {
          seriesMax.set(sk, { ord, title: a.title || '' });
        }
      }
      const entries = [...seriesMax.entries()].sort((a, b) => a[1].ord - b[1].ord);
      for (const [sk, info] of entries) {
        orderOptions.push({
          value: String(info.ord),
          label: `至「${sk}」完结（序 ≤ ${info.ord}）`,
        });
      }
    }
    const hasExactOpt = orderOptions.some((o) => o.value === curOrderVal);
    const selectOptsHtml = orderOptions
      .map((o) => `<option value="${o.value}" ${o.value === curOrderVal ? 'selected' : ''}>${esc(o.label)}</option>`)
      .join('') + (!hasExactOpt ? `<option value="${curOrderVal}" selected>自定义序数（序 ≤ ${curOrder}）</option>` : '');

    $('#modalDialog').innerHTML = `
      <div class="modal-head">
        <span class="modal-title">酒馆联动设置</span>
        <button class="btn-ghost" data-close-modal>✕</button>
      </div>
      <div class="modal-body">
        <div class="fld-group">
          <label class="fld">防剧透进度上限（仅检索该进度之前的剧情${maxAvail ? `，全书共 ${maxAvail} 序` : ''}）</label>
          <div style="display:flex;gap:8px;align-items:center;">
            <select id="stMaxOrderSelect" class="fld-sel" style="flex:1;min-width:0;">${selectOptsHtml}</select>
            <input id="stMaxOrder" type="number" min="0" value="${curOrderVal}" placeholder="默认" title="留空=跟随书库默认，0=显式全库开放" style="width:82px;flex-shrink:0;" />
          </div>
        </div>
        <div class="fld-group">
          <label class="fld">检索视角角色 POV（可选，留空为全景视角）</label>
          <input id="stPov" type="text" value="${esc(st.pov || '')}" placeholder="例如：主角名，缺席场景自动标注转述" />
        </div>
        <div class="fld-group">
          <label class="fld">额外屏蔽标签（默认已自动清洗常见思维链/状态栏，冷门标签可在此补充）</label>
          <input id="stStripTags" type="text" value="${esc(st.stripTags || '')}" placeholder="逗号分隔，例如：xyz, meta, log（留空即可自动清洗）" />
          <div style="font-size:11.5px;color:var(--ink-muted);margin-top:4px;line-height:1.45;">
            已自动读取酒馆 Reasoning 思维链定界符，并自动剔除含 think/cot/reason/status/思考/推演/状态栏 等关键词的成对标签（保留 &lt;正文&gt;/&lt;content&gt; 等正文内容）；此处仅用于补充冷门代号标签。
          </div>
        </div>
        <div class="fld-group">
          <label class="fld">书库存储位置（免外部后台模式下可选）</label>
          <select id="stStorageMode" class="fld-sel">
            <option value="idb" ${st.storageMode !== 'st-files' ? 'selected' : ''}>浏览器本地 IndexedDB（默认 · 离线极速）</option>
            <option value="st-files" ${st.storageMode === 'st-files' ? 'selected' : ''}>SillyTavern 后端文件（/api/files · 跨设备同步）</option>
          </select>
          <div style="font-size:11.5px;color:var(--ink-muted);margin-top:4px;line-height:1.45;">
            仅纯前端免后台引擎下生效；切换后书库独立存放，可用「书库管理 → 导出 .lorepack」迁移；API Key 始终保留在本地，不会上传至酒馆附件目录。
          </div>
        </div>
        <div class="fld-group">
          <label class="fld">检索模式</label>
          <select id="stRetrievalMode" class="fld-sel">
            <option value="agent" ${st.retrievalMode !== 'low-cost' ? 'selected' : ''}>深度多轮翻树（默认 · 适合跨卷深度查证）</option>
            <option value="low-cost" ${st.retrievalMode === 'low-cost' ? 'selected' : ''}>低成本决策二跳（Decision 目录筛选 → 幕次决策）</option>
          </select>
          <div style="font-size:11.5px;color:var(--ink-muted);margin-top:4px;line-height:1.45;">
            低成本模式严格使用 Decision 做两跳扫描：先筛篇章，再对候选幕决策，最后注入完整原文。未配置或不可用时直接报错，不会回退到 BM25、纯本地或普通 Chat。
          </div>
        </div>
        <div class="fld-group" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border:1px solid var(--rule);border-radius:8px;">
          <div style="font-size:11.5px;color:var(--ink-muted);line-height:1.5;">
            <div><b>Rerank 精排：</b>${st.rerankModel ? esc(st.rerankModel) : '未配置（跳过精排）'}</div>
            <div><b>高速引擎：</b>${esc(st.fastEngine || 'auto')}${st.decisionKeys ? '（已配 Gemini Decision Keys）' : ''}</div>
          </div>
          <button type="button" id="stOpenModelConfigBtn" class="btn-sm" style="white-space:nowrap;">去配置 Decision / Rerank →</button>
        </div>

        <details class="adv-details">
          <summary>高级 / 开发者选项（检索深度、外部服务端与注入正则）</summary>
          <div class="adv-details-body">
            <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;">
              <div class="fld-group">
                <label class="fld">对话轮数</label>
                <input id="stRecentTurns" type="number" min="1" max="15" value="${Number(st.recentTurns) || 2}" />
              </div>
              <div class="fld-group">
                <label class="fld">最大幕数 (0=自决)</label>
                <input id="stMaxScenes" type="number" min="0" max="12" value="${Number(st.maxScenes) || 0}" />
              </div>
              <div class="fld-group">
                <label class="fld">检索轮数上限 (2–12)</label>
                <input id="stMaxTurns" type="number" min="2" max="12" value="${Number(st.maxTurns) || 8}" />
              </div>
              <div class="fld-group">
                <label class="fld">注入深度</label>
                <input id="stDepth" type="number" min="0" max="10" value="${st.depth !== null && st.depth !== undefined && st.depth !== '' && Number.isFinite(Number(st.depth)) ? Number(st.depth) : 1}" />
              </div>
            </div>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer;">
              <input id="stReuseOnReroll" type="checkbox" ${st.reuseOnReroll !== false ? 'checked' : ''} style="width:auto;" />
              <span><b>重roll 时复用上次检索</b>（用户消息没变就不再调用旁路模型）</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer;">
              <input id="stLocalMode" type="checkbox" ${st.localMode !== false ? 'checked' : ''} style="width:auto;" />
              <span><b>使用纯前端免后台引擎</b>（取消勾选则连接下方外部 Node 服务端）</span>
            </label>
            <div class="fld-group">
              <label class="fld">外部 Node 服务端地址</label>
              <input id="stRagServer" type="text" value="${esc(st.ragServer || 'http://127.0.0.1:5240')}" />
            </div>
            <div class="fld-group">
              <label class="fld">自定义 XML 标签名（留空随语料）</label>
              <input id="stXmlTag" type="text" value="${esc(st.customXmlTag || '')}" placeholder="默认随当前语料 corpus.json" />
            </div>
            <div class="fld-group">
              <label class="fld">注入导语 Header</label>
              <textarea id="stHeader" rows="2" placeholder="留空使用当前语料默认">${esc(st.customHeader || '')}</textarea>
            </div>
            <div class="fld-group">
              <label class="fld">事实优先级规则</label>
              <textarea id="stPriorityRule" rows="2" placeholder="留空使用当前语料默认">${esc(st.customPriorityRule || '')}</textarea>
            </div>
          </div>
        </details>
      </div>
      <div class="modal-foot">
        <button class="btn-sm" data-close-modal>取消</button>
        <button id="saveStSettingsBtn" class="btn-seal">保存并同步到酒馆</button>
      </div>`;

    bindCloseButtons();
    const orderSel = $('#stMaxOrderSelect');
    const orderInp = $('#stMaxOrder');
    if (orderSel && orderInp) {
      orderSel.addEventListener('change', () => {
        orderInp.value = orderSel.value;
      });
      orderInp.addEventListener('input', () => {
        const raw = String(orderInp.value).trim();
        const v = raw === '' ? '' : String(Math.max(0, Math.floor(Number(raw) || 0)));
        const match = [...orderSel.options].some((o) => o.value === v);
        if (match) orderSel.value = v;
      });
    }
    $('#stOpenModelConfigBtn')?.addEventListener('click', () => openSettingsModal());

    $('#saveStSettingsBtn').addEventListener('click', async () => {
      const btn = $('#saveStSettingsBtn');
      btn.disabled = true;
      try {
        const prevStorageMode = st.storageMode === 'st-files' ? 'st-files' : 'idb';
        const nextStorageMode = $('#stStorageMode')?.value === 'st-files' ? 'st-files' : 'idb';
        const rawMaxOrder = String($('#stMaxOrder').value ?? '').trim();
        const parsedMaxOrder = rawMaxOrder === '' ? null : Math.max(0, Math.floor(Number(rawMaxOrder) || 0));
        const patch = {
          maxOrder: parsedMaxOrder,
          pov: $('#stPov').value.trim(),
          recentTurns: Math.max(1, Math.floor(Number($('#stRecentTurns').value) || 2)),
          maxScenes: Math.max(0, Math.floor(Number($('#stMaxScenes').value) || 0)),
          maxTurns: Math.min(12, Math.max(2, Math.floor(Number($('#stMaxTurns').value) || 8))),
          depth: Math.max(0, Math.floor(Number($('#stDepth').value) || 0)),
          localMode: $('#stLocalMode').checked,
          storageMode: nextStorageMode,
          retrievalMode: $('#stRetrievalMode')?.value === 'low-cost' ? 'low-cost' : 'agent',
          reuseOnReroll: $('#stReuseOnReroll').checked,
          ragServer: $('#stRagServer').value.trim() || 'http://127.0.0.1:5240',
          customXmlTag: $('#stXmlTag').value.trim(),
          customHeader: $('#stHeader').value,
          customPriorityRule: $('#stPriorityRule').value,
          stripTags: $('#stStripTags').value.trim(),
        };
        await requestStParent('lorecodex:st-save-settings', { patch }, 'lorecodex:st-settings-saved', 12000);
        if (patch.localMode) {
          await saveConfig({ retrievalMode: patch.retrievalMode }).catch(() => {});
        }
        if (prevStorageMode !== nextStorageMode && patch.localMode) {
          await setLocalStorageMode(nextStorageMode);
          const listRes = await reloadCorpora();
          state.sceneCache.clear();
          state.corpora = listRes.corpora || [];
          const nextId = listRes.defaultCorpus || state.corpora[0]?.id || '';
          if (nextId && state.corpora.some((x) => x.id === nextId)) {
            await actions.switchCorpus?.(nextId, { notifyParent: true, initialMaxOrder: patch.maxOrder });
          } else {
            actions.renderEmptyLibraryState?.();
          }
        } else {
          const resolvedOrder =
            patch.maxOrder === null
              ? sgMeta.enabled && sgMeta.default_max_order
                ? Math.max(0, Math.floor(Number(sgMeta.default_max_order) || 0))
                : 0
              : patch.maxOrder;
          if (resolvedOrder !== state.maxOrder) {
            await actions.setMaxOrder?.(patch.maxOrder);
          }
        }
        showToast('已同步保存到酒馆扩展', 'ok');
        if (seq === getModalSeq()) closeModal();
      } catch (e) {
        showToast('同步失败: ' + e.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });
  } catch (e) {
    if (seq !== getModalSeq()) return;
    $('#modalDialog').innerHTML = `
      <div class="modal-head"><span class="modal-title">酒馆联动设置</span><button class="btn-ghost" data-close-modal>✕</button></div>
      <div class="modal-body" style="color:var(--seal);">${esc(e.message)}</div>`;
    bindCloseButtons();
  }
}
