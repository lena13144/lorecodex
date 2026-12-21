import { openAdaptation } from './card_adaptation.js';
import { researchModes, researchCost } from './engine/canon_research.js';
import { auditCanonCardLocally, normalizeCanonAudit, normalizeLockedSections, cardWikiSources, canonReady, canonPage, cleanCanonCard, wikiPageValid, wikiSections, patchWikiSection, profileHeadings, memoryHeadings, visibleWikiPages, mentionOffset } from './engine/role_wiki.js';

function checkCapacity(pages) {
    if (pages.length > 150 || new TextEncoder().encode(JSON.stringify(pages)).length > 1536 * 1024) {
        throw new Error('当前最多 150 页，合计不超过 1.5 MiB。');
    }
}

export function wikiPackAdditions(pack, existing) {
    if (pack?.format !== 'lorecodex-role-wiki' || pack.version !== 1 ||
        !Array.isArray(pack.pages) || !pack.pages.length || pack.pages.length > 150) {
        throw new Error('请选择 LoreCodex 角色 Wiki 包（.wiki.json）。');
    }
    const ids = new Set();
    const additions = [];
    for (const row of pack.pages) {
        if (!wikiPageValid(row) || typeof row.id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(row.id) ||
            ids.has(row.id) || /<script\b|\{\{(?!\s*(?:user|char)\s*\}\})/i.test(row.title + '\n' + row.body)) {
            throw new Error('Wiki 包含无效页面、重复 ID 或动态宏，未导入。');
        }
        ids.add(row.id);
        const { id, title, body, order, lockedSections = [] } = row;
        const names = new Set(wikiSections(body).map(s => s.name));
        if (!Array.isArray(lockedSections) || lockedSections.some(s => !names.has(s))) throw new Error('锁定小节无效，未导入。');
        const old = existing.find(p => p.id === id);
        if (old) {
            if (old.title !== title || old.body !== body || old.order !== order) throw new Error('「' + old.title + '」已有不同版本，未导入任何页面。');
            continue;
        }
        additions.push({ id, title, body, order, lockedSections });
    }
    checkCapacity([...existing, ...additions]);
    return additions;
}

function node(tag, text) {
    const item = document.createElement(tag);
    item.textContent = text;
    return item;
}

// Render the dossier's Markdown subset as text nodes. Never execute card HTML or ST macros.
function markdown(target, body) {
    target.replaceChildren();
    let list, code, column = target;
    for (const line of body.split(/\r?\n/)) {
        if (/^```/.test(line)) {
            if (code) code = null;
            else column.append(code = node('pre', ''));
            list = null;
            continue;
        }
        if (code) { code.append(line + '\n'); continue; }
        const match = line.match(/^(#{1,6}|[-*+]|\d+\.|>)\s+(.*)$/);
        const prefix = match?.[1] || '';
        const tag = prefix.startsWith('#') ? 'h' + Math.min(4, prefix.length + 1)
            : prefix === '>' ? 'blockquote' : prefix ? 'li' : 'p';
        if (tag !== 'li') list = null;
        if (!line.trim()) continue;
        if (tag === 'li') {
            const type = /^\d/.test(prefix) ? 'ol' : 'ul';
            if (list?.localName !== type) column.append(list = document.createElement(type));
        }
        const block = document.createElement(tag);
        for (const part of (match?.[2] ?? line).split(/(\*\*.+?\*\*|`[^`]+`|\*[^*]+\*)/g)) {
            if (part.startsWith('**') && part.endsWith('**') && part.length > 4) block.append(node('strong', part.slice(2, -2)));
            else if (/^(`[^\n]+`|\*[^\n]+\*)$/.test(part)) block.append(node(part[0] === '`' ? 'code' : 'em', part.slice(1, -1)));
            else block.append(part);
        }
        if (target.hasAttribute('data-canon-preview') && prefix === '##') {
            const row = document.createElement('div');
            column = document.createElement('div');
            row.append(block, column);
            target.append(row);
        } else (list || column).append(block);
    }
}

export function openWikiEditor({ initialTab, initialName, loadCharacters, recentPeople = [], card, wiki, worldInfoMod, st, draft, save, session, saveSession, archive, corpus, maxOrder, readScene, canonDraft, research, batchQueue, importCanon, saveArchive, adaptations, adaptationApi, saveAdaptations }) {
    if (document.getElementById('lorecodex_wiki_dialog')) return;
    const dialog = document.createElement('dialog');
    dialog.id = 'lorecodex_wiki_dialog';
    dialog.innerHTML = `
        <header><strong><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/><path d="M8 7h8"/><path d="M8 11h6"/></svg>LoreCodex</strong><nav>
            <button data-tab="canon">原作人物图鉴</button><button data-tab="wiki">本卡 Wiki</button><button data-tab="memory">本局记忆便签</button>
        </nav><button data-close aria-label="关闭">×</button></header>
        <aside>
            <div data-book><b data-scope></b><small data-scope-info></small></div>
            <input type="search" data-search aria-label="搜索目录">
            <div data-filters>
                <button data-filter="all">全部</button><button data-filter="saved">有档案</button>
                <button data-filter="missing">无档案</button><button data-filter="pending">待审</button>
            </div>
            <div data-directory></div>
            <button data-task></button>
            <div data-access><button data-canon-toggle role="switch">允许 Agent 读取图鉴</button></div>
            <div data-create><button data-new>新建页面</button><button data-profile>人物模板</button></div>
        </aside>
        <main>
            <section data-canon>
                <small data-intro>全书库跨卡共享 · 选择人物即可用 AI 生成或手动建档</small>
                <div class="actions" data-selection hidden>
                    <button data-batch-generate></button><button data-cancel-selection>取消选择</button>
                </div>
                <div data-job hidden>
                    <progress data-bar aria-label="已用轮数"></progress>
                    <div data-job-status role="log"></div>
                    <button data-pause>本轮后暂停</button>
                    <button data-stop>立即停止</button>
                    <button data-resume>继续研究</button>
                    <button data-result>审阅建档结果</button>
                    <button data-clear-job>清除进度</button>
                </div>
                <div data-canon-status role="status"></div>
                <button data-retry hidden>重新读取人物索引</button>
                <div data-reader>
                    <div data-identity>
                        <div class="byline"><h1 data-person></h1><span data-count></span></div>
                        <div data-badges></div>
                        <small data-card-match></small>
                        <button data-adapt hidden>本卡适配</button>
                        <small data-gate></small>
                        <div class="actions" data-unfiled hidden>
                            <button data-generate>AI 生成档案</button>
                            <button data-manual>手动编写档案</button>
                        </div>
                    </div>
                    <ul data-audit-issues hidden></ul>
                    <div class="actions" data-tabs>
                        <button data-role>扮演卡</button><button data-facts>原著证据</button>
                        <button data-edit>编辑扮演卡</button>
                    </div>
                    <p data-review-note hidden>请核对引文的说话人、经历归属和时间。旧职务与原作关系不一定适用于本局。审核前不会交给正文模型。</p>
                    <article data-canon-preview></article>
                    <label data-editor hidden>至少两个不重名的 ## 小节，最多 8000 字，不能含尖括号或花括号
                        <textarea data-card aria-label="扮演卡 Markdown"></textarea>
                    </label>
                    <div class="actions" data-canon-locks hidden></div>
                    <article data-evidence hidden></article>
                    <div data-reference hidden>
                        <div class="actions"><button data-timeline>查看出场时间线</button><button data-study></button></div>
                        <div data-scenes hidden></div>
                    </div>
                    <details data-audit-options hidden>
                        <summary>自动审校与剩余预算</summary>
                        <small data-audit-info></small>
                        <label>自动审校上限<input type="number" class="text_pole" min="1" data-more-audit></label>
                        <label>总 Token<input type="number" class="text_pole" min="1" data-more-tokens></label>
                        <label>总轮数<input type="number" class="text_pole" min="1" data-more-turns></label>
                        <label>总分钟<input type="number" class="text_pole" min="0.01" step="any" data-more-minutes></label>
                        <label data-more-cost-label>总费用上限<input type="number" class="text_pole" min="0" step="any" data-more-cost></label>
                    </details>
                    <div class="actions" data-approval>
                        <button data-save-draft hidden>保存草稿</button>
                        <button data-continue-audit hidden>继续自动审校</button>
                        <button data-human-approve hidden>人工核准</button>
                        <button data-canon-accept hidden>核对通过，保存并开启</button>
                        <button data-dismiss hidden>放弃草稿</button>
                        <button data-revert hidden>撤销编辑</button>
                        <button data-canon-delete hidden>删除档案</button>
                    </div>
                </div>
                <div data-tasks>
                    <h1>研究参数与队列</h1>
                    <small data-metrics></small>
                    <p>按当前剧情进度检索原作。审阅保存后，同一书库的角色卡可共用档案。原作经历是否生效由卡设决定。服务端模式会发送档案。</p>
                    <input data-canon-name maxlength="48" aria-label="原作姓名" placeholder="输入原作姓名">
                        <div data-research>
                            <input class="text_pole" data-focus maxlength="200" aria-label="补充方向（可选）" placeholder="补充方向（可选）">
                            <div class="actions">
                                <select class="text_pole" data-mode aria-label="研究模式">
                                    <option value="create">首次建档</option>
                                    <option value="update">增量维护</option>
                                    <option value="deep">深度研究</option>
                                </select>
                                <label>自动审校上限<input class="text_pole" data-auditLimit type="number" min="1" value="2"></label>
                                <label>总轮数<input class="text_pole" data-turns type="number" min="1" max="64" value="32"></label>
                            </div>
                            <details>
                                <summary>Token、时间与费用预算</summary>
                                <label>总 Token<input class="text_pole" data-tokens type="number" value="250000" min="1"></label>
                                <label>运行分钟数<input class="text_pole" data-minutes type="number" value="30" min="0.01" step="any"></label>
                                <label>费用上限（0 表示不设）<input class="text_pole" data-cost type="number" value="0" min="0" step="any"></label>
                                <label>每百万输入 Token 单价<input class="text_pole" data-input type="number" value="0" min="0" step="any"></label>
                                <label>每百万输出 Token 单价<input class="text_pole" data-output type="number" value="0" min="0" step="any"></label>
                                <div class="lorecodex-muted">三项金额请使用同一币种。按用量和填写的单价估算，缺少用量时按字节估算。中断、重试或供应商额外计费可能造成差异。</div>
                            </details>
                            <div class="lorecodex-muted">后台逐轮调用检索模型，关掉面板仍会运行。刷新后手动续写。每个书库保留一份进度，审核前不影响已保存档案。</div>
                            <button data-canon-generate>开始后台研究</button>
                            <details data-batch hidden>
                                <summary>批量建档队列</summary>
                                <small>每人分别使用上方预算和补充方向。完成后进入待审阅，暂停后重启当前人物。</small>
                                <textarea data-names rows="2" style="min-height:0" aria-label="批量姓名" placeholder="姓名用换行或逗号分隔"></textarea>
                                <div class="actions"><button data-enqueue>加入队列</button><button data-unfiled-add>加入前 5 位缺少原作档案的人物</button></div>
                                <div data-queue-list style="max-height:15rem;overflow:auto"></div>
                                <div class="actions"><button data-batch-start>开始批量研究</button><button data-batch-pause>暂停队列</button><button data-batch-clear>清理已结束</button></div>
                                <small data-batch-note role="status"></small>
                            </details>
                        </div>
                        <label>导入 .canon.json 并查证<input type="file" accept=".json" data-canon-file></label>
                </div>
            </section>
            <section data-memory>
                    <small>仅限当前聊天 · 记录本局约定与进展</small>
                    <div class="byline"><h1 data-memory-label></h1><small data-memory-state></small></div>
                    <div class="lorecodex-muted">仅当前聊天，每栏保留最新一条原话。开启后，Agent 可从上一条角色回复和本轮输入摘录。已有记忆插件时建议保持关闭，检测到外部召回时自动暂停。</div>
                    <div data-memory-error role="status"></div>
                    <article data-memory-items></article>
                    <button data-toggle-memory></button>
                    <button data-clear-memory>清空本局记忆</button>
                    <div class="lorecodex-muted">以上操作立即生效。服务端模式会将可用摘录发给配置的服务器。</div>
            </section>
            <section data-wiki>
                <small>本角色卡与当前书库共享 · 管理角色设定与扮演资料</small>
                <div class="actions"><h1 data-page-name></h1><button data-page-edit></button>
                    <button data-save>保存本卡 Wiki</button></div>
                <div data-status role="status"></div>
                <details data-review hidden>
                    <summary>审阅上一轮 Agent 建议</summary>
                    <article data-proposal></article>
                    <button data-accept>载入编辑区</button>
                </details>
                <article data-page-preview></article>
                <div data-page-form>
                <label>标题<input class="text_pole" maxlength="100" data-title></label>
                <label>正文 · Markdown<textarea class="text_pole" rows="9" data-body></textarea></label>
                <details data-locks hidden>
                    <summary>锁定小节，禁止 Agent 改稿</summary>
                    <div data-lock-list></div>
                </details>
                <div class="lorecodex-muted">用「## 小节名」分节，名称须唯一且不超过 60 字。角色设定由本卡同书库的聊天共用。</div>
                <label>开始可见的剧情序号<input class="text_pole" data-order type="number" min="1" step="1" placeholder="留空表示不限进度"></label>
                    <button data-remove>移除此页</button>
                </div>
                <footer>
                <details data-permissions><summary>读取与改稿权限</summary>
                <label><input type="checkbox" data-enable> 允许多轮 Agent 读取本卡 Wiki</label>
                <label><input type="checkbox" data-draft> 允许 Agent 提交改稿建议，审核后生效</label>
                <div class="lorecodex-muted">仅保存在本机。启用后，检索模型会看到目录和按需读取的正文。服务端模式会把本卡 Wiki 发送给配置的服务器。</div>
                </details>
                <details data-import>
                    <summary>导入 Wiki 包、角色卡或 Markdown</summary>
                    <label>选择 .wiki.json 整包或单篇文档<input type="file" accept=".json,.md,.txt" data-file></label>
                    <div class="lorecodex-muted">选择一条原文即可复制为新页。已过滤常见 AM 编号和数据库导出条目。酒馆常驻内容建议先精简。</div>
                    <select class="text_pole" aria-label="角色卡条目" data-sources></select>
                    <button data-copy>复制为新页</button>

                </details>
                </footer>
            </section>
        </main>`;
    const el = name => dialog.querySelector('[data-' + name + ']');
    const status = text => { el('status').textContent = text; };
    const pages = (wiki?.pages || []).map(p => ({ ...p }));
    let current = pages[0], revision = wiki?.revision || 0;
    const cardName = card?.name || card?.data?.name || '当前角色';
    const queued = () => archive?.drafts || [];
    let pending = canonDraft && !queued().some(p => p.name === canonDraft.name) ? canonDraft : null;
    const isReview = item => Boolean(item && (item === pending || queued().includes(item)));
    let tab, selected = pending || queued().find(p => p.name === canonDraft?.name) || queued()[0] || archive?.profiles[0];
    let page, tasks = !selected, dirty = false, edited = false, editing = false;
    let openedCanon = false, filter = 'all', roster = [], jobName = '';
    let waitingForGate = Boolean(archive && loadCharacters);
    const indexByName = new Map();
    const lookup = name => indexByName.get(name.toLowerCase());
    const recent = new Set(recentPeople.map(p => p.name));
    const chosen = new Set();
    let studying = false, batching = false;
    const mentioned = p => recent.has(p.name) || recent.has(lookup(p.name)?.name);
    const count = p => lookup(p.name)?.sceneCount;
    const appearances = p => count(p) == null ? '原著索引未匹配' : '原著索引 ' + count(p) + ' 幕';
    let cardTitles = [];
    const matches = new Map();
    function indexCard() {
        cardTitles = [...visibleWikiPages({ pages: wiki?.pages }, maxOrder).values()].map(p => p.title);
        matches.clear();
    }
    function cardMatches(entry) {
        const person = entry.unfiled ? entry : lookup(entry.name) || entry;
        if (!matches.has(person)) {
            const terms = [person.name, ...(person.aliases || [])].filter(t => t.length > 1 && !/^\d+$/.test(t));
            matches.set(person, cardTitles.filter(title => terms.some(t => mentionOffset(title, t) >= 0)));
        }
        return matches.get(person);
    }
    function cardStatus(entry) {
        if (!card || !wiki?.pages?.length) return '';
        const titles = cardMatches(entry);
        if (!titles.length) return '本卡 Wiki 无匹配页';
        return '本卡 Wiki ' + titles.length + ' 页' + (wiki?.enabled ? '' : '（读取已关）');
    }
    const priority = p => isReview(p) ? 2 : Number(mentioned(p));
    const stateOf = p => isReview(p) ? '待审' : studying && p.name === jobName ? '研究中' : p.unfiled ? '未建档' : '已建档';
    function badge(text, kind = text) {
        const pill = node('span', text);
        pill.dataset.badge = kind;
        return pill;
    }
    function selection() {
        el('selection').hidden = !chosen.size;
        el('batch-generate').textContent = '批量生成档案（已选 ' + chosen.size + ' 人）';
        el('batch-generate').disabled = studying || batching;
    }
    el('cancel-selection').onclick = () => { chosen.clear(); selection(); directory(); };
    function people() {
        const saved = archive?.profiles || [];
        const taken = new Set([...saved, ...queued(), ...(pending ? [pending] : [])].map(p => lookup(p.name)));
        const missing = roster.filter(p => !taken.has(p));
        return [...(pending ? [pending] : []), ...queued(), ...saved, ...missing]
            .sort((a, b) => priority(b) - priority(a) || (count(b) ?? 0) - (count(a) ?? 0) || a.name.localeCompare(b.name, 'zh'));
    }
    function setFilter(value) {
        filter = value;
        for (const b of dialog.querySelectorAll('[data-filter]')) b.setAttribute('aria-pressed', String(b.dataset.filter === value));
        directory();
    }
    for (const b of dialog.querySelectorAll('[data-filter]')) b.onclick = () => setFilter(b.dataset.filter);
    async function loadRoster() {
        if (!archive || !loadCharacters) return;
        el('retry').hidden = true;
        message('正在读取人物索引与剧情进度…');
        try {
            const index = await loadCharacters('', abort.signal);
            if (abort.signal.aborted) return;
            if (!Array.isArray(index?.people)) throw new Error('无法读取书库人物索引。');
            maxOrder = index.maxOrder ?? maxOrder;
            indexCard();
            waitingForGate = false;
            roster = index.people.map(p => ({ ...p, unfiled: true, facts: [] }));
            for (const p of roster) for (const alias of p.aliases) indexByName.set(alias.toLowerCase(), p);
            // Keep a saved adaptation manageable after its shared original has been removed.
            for (const role of adaptations?.roles || []) {
                if (lookup(role.name) || (maxOrder > 0 && role.order > maxOrder)) continue;
                const person = { name: role.name, aliases: role.aliases, unfiled: true, facts: [] };
                roster.push(person);
                indexByName.set(role.name.toLowerCase(), person);
            }
            const entries = people();
            const requested = initialName && lookup(initialName);
            const match = requested && entries.find(p => lookup(p.name) === requested);
            selectProfile(match || (isReview(selected) ? selected : entries.find(p => p.name === jobName && studying) || entries[0]));
            if (initialName && !match) message('当前酒馆进度下找不到这个人物。');
        } catch (e) {
            if (!abort.signal.aborted) {
                message(e.message);
                el('retry').hidden = false;
            }
        }
    }
    el('retry').onclick = loadRoster;
    function directory() {
        if (!tab || tab === 'memory') return;
        el('filters').hidden = tab !== 'canon' || !archive;
        const entries = tab === 'canon' ? (waitingForGate ? [] : people()) : pages;
        el('scope-info').textContent = tab === 'canon'
            ? '原著索引 ' + roster.length + ' 人　原作档案 ' + (archive?.profiles.length || 0) + (maxOrder ? '　进度 ' + maxOrder : '')
            : (corpus || '未绑定书库') + '　' + pages.length + ' / 150 页';
        const query = el('search').value.trim().toLowerCase();
        const active = tab === 'canon' ? !tasks && selected : current;
        const rows = [];
        for (const entry of entries) {
            const title = entry.name || entry.title || entry.section || '未命名';
            const type = isReview(entry) ? 'pending' : entry.unfiled ? 'missing' : 'saved';
            if (tab === 'canon' && filter !== 'all' && filter !== type) continue;
            const person = tab === 'canon' && lookup(title);
            const subtitle = tab === 'canon' ? appearances(entry)
                : wikiSections(entry.body).length + ' 个小节' + (entry.order ? ' · 序号 ' + entry.order : '');
            if (![title, subtitle, ...(person?.aliases || [])].some(t => t.toLowerCase().includes(query))) continue;
            const button = node('button', '');
            const label = node('span', title);
            button.append(label);
            if (tab === 'canon') {
                label.append(node('small', subtitle));
                const role = adaptations?.roles.find(p => p.name === entry.name);
                if (role && !(maxOrder > 0 && role.order > maxOrder)) label.append(node('small', role.enabled ? '本卡适配已启用' : '本卡适配已停用'));
                const status = cardStatus(entry);
                if (status) label.append(node('small', status));
            } else button.append(node('small', subtitle));
            button.setAttribute('aria-current', String(active === entry));
            button.onclick = () => {
                if (tab === 'canon') {
                    if (tasks) message('');
                    if (selected !== entry && !discardEdit()) return;
                    tasks = false;
                    if (selected !== entry) selectProfile(entry);
                    else render();
                } else show(entry);
                dialog.querySelector('main').scrollTop = 0;
            };
            if (tab === 'canon') {
                const row = node('div', '');
                row.className = 'person-row';
                if (batchQueue && research && entry.unfiled) {
                    const box = node('input', '');
                    box.type = 'checkbox';
                    box.checked = chosen.has(title);
                    box.setAttribute('aria-label', '选择' + title);
                    box.onchange = () => {
                        if (box.checked) chosen.add(title);
                        else chosen.delete(title);
                        selection();
                        if (chosen.size) dialog.querySelector('main').scrollTop = 0;
                    };
                    row.append(box);
                }
                const state = stateOf(entry);
                button.append(badge(state === '未建档' ? '无原作档案' : state === '已建档' ? '有原作档案' : state, state));
                row.append(button);
                rows.push(row);
            } else rows.push(button);
            if (active !== entry) continue;
            const article = tab === 'wiki' ? el('page-preview') : evidence ? el('evidence') : el('canon-preview');
            if (article.hidden) continue;
            const seen = new Set();
            for (const heading of article.querySelectorAll('h3')) {
                if (seen.has(heading.textContent)) continue;
                seen.add(heading.textContent);
                const jump = node('button', heading.textContent);
                jump.className = 'section-link';
                jump.onclick = () => heading.scrollIntoView({ block: 'start' });
                rows.push(jump);
            }
        }
        el('directory').replaceChildren(...(rows.length ? rows : [node('p', query || (tab === 'canon' && filter !== 'all') ? '没有匹配项' : '暂无条目')]));
        el('access').hidden = tab !== 'canon' || !archive;
        el('task').hidden = el('access').hidden || waitingForGate;
        el('create').hidden = tab !== 'wiki';
        el('task').setAttribute('aria-current', String(tasks));
    }
    function navigate(next) {
        tab = next;
        if (tab === 'canon' && !openedCanon) {
            openedCanon = true;
            setFilter('all');
            loadRoster();
        }
        dialog.dataset.view = tab;
        dialog.querySelector('aside').hidden = tab === 'memory';
        dialog.setAttribute('aria-label', dialog.querySelector('[data-tab="' + tab + '"]').textContent);
        for (const b of dialog.querySelectorAll('[data-tab]')) {
            el(b.dataset.tab).hidden = b.dataset.tab !== tab;
            b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
        }
        el('scope').textContent = tab === 'canon' ? corpus || '未选择书库' : cardName;
        el('search').placeholder = tab === 'canon' ? '搜索人物' : '搜索页面标题';
        el('search').value = '';
        directory();
        dialog.querySelector('main').scrollTop = 0;
    }
    for (const b of dialog.querySelectorAll('[data-tab]')) {
        b.hidden = b.dataset.tab !== 'canon' && (initialTab === 'canon' || !card);
        b.disabled = b.dataset.tab !== 'canon' && !card;
        if (b.disabled) b.title = '请先打开单人角色聊天';
        b.onclick = () => navigate(b.dataset.tab);
    }
    el('search').oninput = directory;
    el('task').textContent = '研究参数与队列';
    el('enable').checked = Boolean(wiki?.enabled);
    el('draft').checked = Boolean(wiki?.allowDraft);
    const abort = new AbortController();
    dialog.addEventListener('close', () => abort.abort());
    const message = text => {
        el('canon-status').textContent = text;
        if (text && tab === 'canon') dialog.querySelector('main').scrollTop = 0;
    };
    const discardEdit = () => !edited || confirm('放弃未保存的扮演卡修改？');
    let locks = [];
    function renderCanonLocks() {
        const row = el('canon-locks');
        row.hidden = el('editor').hidden;
        if (row.hidden) return;
        row.replaceChildren(node('small', '增量维护时锁定'));
        for (const [i, { name }] of wikiSections(el('card').value).entries()) {
            const active = locks.includes(name);
            const button = node('button', (active ? '🔒 ' : '') + name);
            button.setAttribute('aria-pressed', String(active));
            button.disabled = !active && locks.length >= 12;
            button.onclick = () => {
                locks = active ? locks.filter(s => s !== name) : [...locks, name];
                el('card').oninput();
                row.children[i + 1]?.focus();
            };
            row.append(button);
        }
    }
    let evidence = false;
    function jobVisibility() {
        el('job').hidden = !jobName || (!tasks && selected?.name !== jobName);
        el('generate').disabled = studying || batching;
        selection();
    }
    function refreshApproval(row) {
        const saved = archive?.profiles.find(p => p.name === row.dataset.reviewName);
        row.querySelector('small').textContent = saved?.humanApprovedAt >= Number(row.dataset.finished) &&
            !queued().some(p => p.name === row.dataset.reviewName) ? '人工核准' : row.dataset.auditText;
    }
    function render() {
        dialog.querySelectorAll('[data-review-name]').forEach(refreshApproval);
        jobVisibility();
        el('reader').hidden = waitingForGate || tasks || !selected;
        el('tasks').hidden = waitingForGate || !archive || !tasks;
        el('canon-toggle').hidden = !archive;
        if (!archive) return message('请先在 LoreCodex 选择书库。');
        el('canon-toggle').setAttribute('aria-checked', String(archive.enabled));
        if (waitingForGate) return;
        if (!selected || tasks) return directory();
        const missing = Boolean(selected.unfiled);
        const blocked = !page && !missing;
        const order = blocked ? canonPage(selected).order : page?.order;
        const restricted = blocked || page?.sliced;
        const review = isReview(selected);
        el('person').textContent = selected.name;
        el('count').textContent = appearances(selected);
        const aliases = lookup(selected.name)?.aliases || [];
        const state = stateOf(selected);
        el('badges').replaceChildren(badge(state === '未建档' ? '原作扮演档案未创建' : '原作档案' + state, state),
            ...aliases.filter(a => a !== selected.name).map(a => badge(a, 'alias')));
        const status = cardStatus(selected);
        const adapted = adaptations?.roles.find(p => p.name === selected.name);
        const adapt = el('adapt');
        adapt.hidden = !card || !adaptations || review || restricted || editing || edited || (missing && !adapted);
        adapt.disabled = maxOrder > 0 && adapted?.order > maxOrder;
        adapt.textContent = '本卡适配' + (adapt.disabled ? ' · 进度未解锁' : adapted ? (adapted.enabled ? ' · 已启用' : ' · 已停用') : '');
        adapt.onclick = () => openAdaptation({
            parent: dialog, profile: selected, aliases, card, wiki, worldInfoMod, st, maxOrder,
            store: adaptations, api: adaptationApi,
            save: async roles => {
                checkCapacity(roles);
                await saveAdaptations(roles);
                render();
                message('本卡适配状态已保存。可重新打开「本卡适配」查看同步状态。');
            },
        });
        const titles = status ? cardMatches(selected) : [];
        el('card-match').textContent = [
            status && (titles.length ? status + ' · ' + titles.join('、') : status + '（仅匹配当前进度可见的已保存页标题）'),
            missing ? '无需建档即可查原文。' : '',
        ].filter(Boolean).join('。');
        if (mentioned(selected)) el('badges').append(badge('本轮提及'));
        el('review-note').hidden = restricted || !review;
        el('gate').textContent = blocked ? '剧情序号达到 ' + order + ' 后，整份档案才可阅读和调用。'
            : page?.sliced ? `当前进度序 ${maxOrder}：仅展示可见阶段，已隐藏 ${page.hiddenFactCount} 条后期事实`
            : (order ? '最晚引文出自剧情序号 ' + order : '证据未标注序号') +
              (selected.card || edited ? '' : '，尚无扮演卡');
        const audit = !restricted && !missing && selected.audit;
        const issues = [...(!restricted && !missing ? selected.previousIssues || [] : []), ...(audit?.issues || [])];
        const approved = !edited && !review && Boolean(selected.humanApprovedAt);
        el('human-approve').hidden = restricted || missing || editing || edited || review || approved;
        if (!restricted && !missing) {
            if (!selected.facts.length) el('gate').textContent = '手写扮演卡 · 不随剧情进度隐藏';
            el('badges').append(badge(approved ? '人工核准' : edited ? '待审校' : audit?.status === 'passed' ? '审校通过' :
                audit?.status === 'issues' ? '存在问题' : '待审校'));
        }
        el('audit-issues').hidden = !issues.length;
        el('audit-issues').replaceChildren(...[...new Set(issues.map(issue => issue.detail))]
            .map(detail => node('li', (approved ? '审校意见（保留）· ' : '') + detail)));
        el('unfiled').hidden = !missing || editing;
        el('generate').hidden = !research;
        el('gate').hidden = missing && !editing;
        if (missing && editing) el('gate').textContent = '手写内容由本书库共享，不随剧情进度隐藏。';
        el('tabs').hidden = restricted || missing;
        el('reference').hidden = blocked || review || !lookup(selected.name) || (missing && editing);
        el('study').hidden = !research || missing;
        el('study').textContent = '增量维护';
        el('role').setAttribute('aria-pressed', String(!evidence));
        el('facts').hidden = !selected.facts.length;
        el('facts').setAttribute('aria-pressed', String(evidence));
        el('facts').textContent = '原著证据 · ' + (page ? selected.facts.length - page.hiddenFactCount : 0);
        el('edit').hidden = restricted || evidence;
        el('edit').textContent = editing ? '预览' : '编辑扮演卡';
        el('editor').hidden = restricted || evidence || !editing;
        renderCanonLocks();
        el('canon-preview').hidden = missing || blocked || evidence || editing;
        el('evidence').hidden = blocked || !evidence;
        const checkpoint = review && selected.checkpoint;
        const reviewing = review && (studying || batching);
        const incomplete = review && !canonReady(selected.facts);
        el('save-draft').hidden = !review || restricted || reviewing || !edited;
        el('continue-audit').hidden = el('audit-options').hidden = !checkpoint || !research || restricted || reviewing;
        el('continue-audit').textContent = incomplete || !selected.card ? '继续研究' : '继续自动审校';
        if (checkpoint && !restricted) {
            const used = checkpoint.usage.prompt + checkpoint.usage.completion;
            el('audit-info').textContent = '已用 ' + checkpoint.turn + ' 轮、' + used + ' Token。审校未通过 ' +
                (checkpoint.auditRounds || 0) + ' 次。预算按累计用量计算，继续前可提高上限。' +
                (incomplete ? '请继续研究，补齐身份与来历、原初记忆后再核准。' : '');
        }
        el('dismiss').disabled = Boolean(reviewing);
        el('canon-accept').hidden = restricted || !(review || edited);
        el('canon-accept').disabled = Boolean(reviewing || incomplete);
        el('canon-accept').textContent = review ? '人工核准，保存并开启' : '保存扮演卡';
        el('revert').hidden = !edited && !(missing && editing);
        el('canon-delete').hidden = missing || review || (!blocked && (!editing || evidence));
        el('dismiss').hidden = !review;
        if (!el('canon-preview').hidden) markdown(el('canon-preview'), page.sliced ? page.body : el('card').value || '暂无扮演卡，可在原著证据中核对引文。');
        directory();
    }
    function selectProfile(item) {
        selected = item;
        if (item?.checkpoint) {
            const budget = item.checkpoint.budget;
            el('more-audit').value = budget.auditLimit ?? 2;
            for (const k of ['turns', 'tokens', 'minutes', 'cost']) el('more-' + k).value = budget[k];
            el('more-cost-label').hidden = !budget.cost;
            el('audit-options').open = true;
        }
        locks = item?.lockedSections || [];
        tasks = !item;
        edited = editing = false;
        page = !waitingForGate && item ? canonPage(item, { maxOrder }) : null;
        evidence = Boolean(page && !item.unfiled && !page.sliced && !item.card);
        message('');
        el('scenes').replaceChildren();
        el('scenes').hidden = true;
        el('timeline').textContent = '查看出场时间线';
        el('card').value = '';
        el('evidence').replaceChildren();
        el('canon-preview').replaceChildren();
        if (page && !page.sliced) {
            el('card').value = item.card || '';
            for (const fact of item.facts) {
                const source = node('button', '查看原幕 · ' + fact.node_id + (fact.order ? ' · 序号 ' + fact.order : ''));
                const context = node('div', '');
                source.onclick = async () => {
                    if (context.hasChildNodes()) return context.replaceChildren();
                    source.disabled = true;
                    try {
                        const scene = await readScene(fact.node_id, abort.signal);
                        const at = scene?.text?.indexOf(fact.quote) ?? -1;
                        if (scene?.blocked || at < 0) throw new Error('当前进度下未找到匹配原文，请重新核验。');
                        context.append(node('h4', scene.arc_title || fact.node_id), scene.text.slice(0, at),
                            node('mark', fact.quote), scene.text.slice(at + fact.quote.length));
                    } catch (e) { context.textContent = e.message; }
                    finally { source.disabled = false; }
                };
                el('evidence').append(node('h3', fact.section), node('p', fact.text), node('blockquote', fact.quote), source, context);
            }
        }
        render();
        if (item?.unfiled) showTimeline();
        dialog.querySelector('main').scrollTop = 0;
    }
    async function showTimeline() {
        const person = lookup(selected.name);
        const panel = el('scenes');
        if (!person) return;
        panel.hidden = !panel.hidden;
        el('timeline').textContent = panel.hidden ? '查看出场时间线' : '收起出场时间线';
        if (panel.hidden || panel.hasChildNodes()) return;
        const list = node('div', '正在查阅书库…');
        panel.append(list);
        try {
            const result = await loadCharacters(person.name, abort.signal);
            if (!panel.contains(list) || abort.signal.aborted) return;
            list.replaceChildren(node('small', result.scenes.length ? '当前进度内含姓名或别名的原幕，最多列出 60 幕。' : '当前进度未找到含姓名的原幕。'));
            for (const sc of result.scenes) {
                const row = document.createElement('details');
                const text = node('div', '');
                row.append(node('summary', (sc.order ?? '—') + '　' + (sc.title || sc.node_id)), text);
                row.ontoggle = async () => {
                    if (!row.open || text.hasChildNodes()) return;
                    text.textContent = '正在读取…';
                    try {
                        const source = await readScene(sc.node_id, abort.signal);
                        if (!source?.text || source.blocked) throw new Error('当前进度无法读取。');
                        text.textContent = source.text;
                    } catch (e) { text.textContent = e.message; }
                };
                list.append(row);
            }
        } catch (e) { list.textContent = e.message; }
    }
    el('timeline').onclick = showTimeline;
    el('manual').onclick = () => {
        editing = edited = true;
        const field = el('card');
        field.value = ['身份与定位', '性格与言行', '关键经历', '人际关系'].map(h => '## ' + h + '\n').join('\n');
        render();
        field.focus();
        const start = field.value.indexOf('\n') + 1;
        field.setSelectionRange(start, start);
    };
    el('study').onclick = () => {
        el('task').click();
        if (el('canon-name').disabled) return message('当前研究仍在运行，请先暂停或完成。');
        if (jobName === selected.name && el('canon-name').value === jobName) return;
        el('canon-name').value = selected.name;
        el('mode').value = selected.unfiled ? 'create' : 'update';
        el('mode').onchange();
    };
    el('role').onclick = () => { evidence = false; render(); };
    el('facts').onclick = () => { evidence = true; render(); };
    el('edit').onclick = () => { editing = !editing; render(); if (editing) el('card').focus(); };
    el('card').oninput = () => {
        const saved = selected.lockedSections || [];
        const changed = el('card').value !== (selected.card || '') || locks.length !== saved.length || locks.some(s => !saved.includes(s));
        if (changed === edited) return renderCanonLocks();
        edited = changed;
        render();
    };
    el('revert').onclick = () => { if (discardEdit()) selectProfile(selected); };
    el('task').onclick = () => { tasks = true; message(''); render(); dialog.querySelector('main').scrollTop = 0; };
    selectProfile(selected);
    if (archive) {
        const busy = async fn => {
            el('access').inert = el('canon').inert = true;
            el('directory').inert = el('task').inert = true;
            try { await fn(); } catch (e) { message(e.message); }
            finally { el('access').inert = el('canon').inert = el('directory').inert = el('task').inert = false; }
        };
        el('dismiss').onclick = () => busy(async () => {
            if (!confirm('放弃当前待审档案和本次修改？已保存档案和研究断点会保留。')) return;
            if (queued().includes(selected)) await saveArchive(archive.enabled, archive.profiles, selected);
            if (pending === selected) pending = null;
            setFilter('all');
            selectProfile(pending || queued()[0] || archive.profiles.find(p => p.name === selected.name) ||
                archive.profiles[0] || lookup(selected.name));
        });
        const review = async load => {
            if (!discardEdit() || (pending && !confirm('替换当前待审阅的档案草稿？'))) return;
            message('正在查证原文…');
            const result = await load();
            if (!result || abort.signal.aborted) return;
            pending = result;
            setFilter('all');
            el('search').value = '';
            selectProfile(result);
            message('请核对人物、陈述和逐字引文。保存后本书库所有角色卡均可使用。');
        };
        el('research').hidden = !research;
        if (research) {
            const fields = ['mode', 'auditLimit', 'turns', 'tokens', 'minutes', 'cost', 'input', 'output'];
            const options = () => Object.fromEntries([...fields, 'focus'].map(k => [k, el(k).value]));
            const setMode = () => {
                const mode = researchModes[el('mode').value];
                el('turns').max = mode.cap;
                el('turns').value = mode.turns;
            };
            let state = null;
            let initialized = false;
            let hasPending = false;
            const controls = () => {
                for (const k of [...fields, 'focus', 'canon-name', 'canon-generate', 'resume', 'clear-job', 'result']) {
                    el(k).disabled = studying || batching;
                }
                jobVisibility();
                el('batch-start').disabled = studying || batching || !hasPending;
                el('batch-pause').disabled = !batching;
            };
            const unsubscribe = research.subscribe((currentJob, running, error, pausing) => {
                const stopped = studying && !running;
                state = currentJob;
                const changed = studying !== running || jobName !== (state?.name || '');
                studying = running;
                if (changed) {
                    jobName = state?.name || '';
                    if (batching) el('canon-name').value = jobName;
                    if (selected && !tasks && !waitingForGate) render();
                    else directory();
                }
                const fresh = queued().find(p => p.name === jobName);
                if (stopped && fresh && !pending && !edited && !editing && !waitingForGate && !batching &&
                    (tasks || !selected || selected.name === jobName)) {
                    setFilter('all');
                    selectProfile(fresh);
                }
                el('canon-generate').hidden = running;
                el('canon-generate').classList.toggle('replace-job', Boolean(state));
                el('canon-generate').textContent = state ? '替换进度并开始新研究' : '开始后台研究';
                controls();
                el('task').title = error || '研究参数与队列';
                if (error && (tasks || !state)) message(error);
                if (!state) {
                    el('task').textContent = '研究参数与队列';
                    el('metrics').textContent = '';
                    initialized = false;
                    return;
                }
                if (!initialized) {
                    initialized = true;
                    el('canon-name').value = state.name;
                    el('focus').value = state.focus || '';
                    el('mode').value = state.budget.mode;
                    setMode();
                    for (const k of fields) el(k).value = state.budget[k] ?? (k === 'auditLimit' ? 2 : '');
                }
                const { budget, turn, usage, facts, elapsed } = state;
                el('bar').max = budget.turns;
                el('bar').value = turn;
                const label = running ? (pausing ? '本轮后暂停' : '研究中') : state.reason || '已暂停';
                el('task').textContent = '研究参数与队列 · ' + state.name + ' · ' + (running ? label : canonReady(facts) ? '可审阅' : '已暂停');
                const cost = budget.input || budget.output ? ' · 估算费用 ' + researchCost(usage, budget).toFixed(4) : '';
                el('job-status').textContent = (error ? error + ' · ' : '') + state.name + ' · ' + label +
                    ' · ' + turn + '/' + budget.turns + ' 轮 · 已发现 ' + facts.length + ' 条事实' +
                    (!running && !canonReady(facts) ? ' · 尚缺身份或原初记忆' : '');
                el('metrics').textContent = (usage.prompt + usage.completion) + ' Token · ' + Math.ceil(elapsed / 1000) + ' 秒' +
                    cost + (state.last ? ' · 上次查阅 ' + state.last : '');
                el('pause').hidden = el('stop').hidden = !running;
                el('pause').disabled = pausing;
                el('clear-job').hidden = running;
                el('resume').hidden = running || ['已读完可见候选', '未找到含该姓名的可见原文'].includes(state.reason);
                el('result').hidden = running || (!fresh && !canonReady(facts));
                el('result').textContent = fresh ? '打开待审草稿' : '审阅建档结果';
            });
            dialog.addEventListener('close', unsubscribe, { once: true });
            if (batchQueue) {
                el('batch').hidden = false;
                const labels = { pending: '待研究', running: '研究中', done: '已完成', failed: '失败', skipped: '已跳过' };
                const audits = { passed: '审校通过', issues: '存在问题', unchecked: '待审校' };
                const note = text => { el('batch-note').textContent = text; };
                const report = err => note(err.message);
                const snapshot = batchQueue.getState();
                const saved = snapshot.options;
                if (saved.mode && !studying && snapshot.items.some(i => i.status === 'pending')) {
                    el('mode').value = saved.mode;
                    setMode();
                    for (const k of [...fields, 'focus']) if (saved[k] != null) el(k).value = saved[k];
                }
                const off = batchQueue.subscribe(({ items }, running, error) => {
                    batching = running;
                    hasPending = items.some(i => i.status === 'pending');
                    for (const p of queued()) chosen.delete(p.name);
                    controls();
                    note(error || '');
                    if (error && !tasks) message(error);
                    if (!running && !studying && queued().some(p => p.name === jobName)) {
                        el('result').hidden = false;
                        el('result').textContent = '打开待审草稿';
                    }
                    if (!running && !waitingForGate && !tasks && selected) render();
                    el('queue-list').replaceChildren(...items.map(item => {
                        const row = node('div', '');
                        row.className = 'byline';
                        const remove = node('button', '移除');
                        remove.disabled = item.status === 'running';
                        remove.setAttribute('aria-label', '移除' + item.name);
                        remove.onclick = () => batchQueue.remove(item.name, item).catch(report);
                        row.append(node('span', item.name), node('strong', labels[item.status]),
                            node('small', item.error || audits[item.auditStatus] || item.reason || ''), remove);
                        if (item.status === 'done') {
                            row.dataset.reviewName = item.name;
                            row.dataset.finished = String(item.finishedAt || 0);
                            row.dataset.auditText = audits[item.auditStatus] || item.reason || '';
                            refreshApproval(row);
                        }
                        return row;
                    }));
                    const draft = queued().find(p => p.name === selected?.name);
                    if (draft && selected?.unfiled && !editing && !tasks && tab === 'canon') selectProfile(draft);
                    else directory();
                });
                dialog.addEventListener('close', off, { once: true });
                const add = async names => {
                    try {
                        const count = await batchQueue.enqueue(names);
                        note('已加入 ' + count + ' 人，重复或无效姓名已跳过。');
                        if (count && typeof names === 'string') el('names').value = '';
                    } catch (err) { report(err); }
                };
                el('enqueue').onclick = () => add(el('names').value);
                el('unfiled-add').onclick = () => {
                    const taken = new Set(batchQueue.getState().items.filter(i => ['pending', 'running'].includes(i.status)).map(i => lookup(i.name)));
                    add(people().filter(p => p.unfiled && !taken.has(p)).slice(0, 5).map(p => p.name));
                };
                el('batch-generate').onclick = async () => {
                    if ((state || hasPending) && !confirm('将一并运行待研究队列并替换当前研究进度，已保存档案保持不变。继续吗？')) return;
                    el('batch-generate').disabled = true;
                    try {
                        const settings = hasPending ? options() : { mode: 'create', auditLimit: el('auditLimit').value };
                        await batchQueue.enqueue([...chosen], { mode: 'create', focus: '' });
                        chosen.clear();
                        selection();
                        directory();
                        message('已启动批量研究，可在「研究参数与队列」查看进度。');
                        await batchQueue.start(settings);
                    } catch (err) { message(err.message); }
                    finally { selection(); }
                };
                el('batch-start').onclick = () => {
                    if (state && !confirm('批量研究会替换当前研究进度，已保存档案保持不变。继续吗？')) return;
                    batchQueue.start(options()).catch(report);
                };
                el('batch-pause').onclick = () => batchQueue.pause();
                el('batch-clear').onclick = () => batchQueue.clearDone().catch(report);
            }
            el('mode').onchange = setMode;
            el('generate').onclick = () => start(selected.name, { mode: 'create', auditLimit: el('auditLimit').value });
            el('canon-generate').onclick = () => start(el('canon-name').value.trim(), options());
            async function start(name, settings) {
                if (!name) return message('请填写原作人物姓名。');
                if (queued().some(p => p.name === name.trim())) return message('该人物已有待审草稿，可在「待审」中打开并继续。');
                if (state && !confirm('新任务会替换「' + state.name + '」的研究进度，已保存档案保持不变。继续吗？')) return;
                message('');
                try {
                    initialized = false;
                    await research.start(name, settings, archive.profiles.find(p => p.name === name));
                } catch (e) { message(e.message); }
            }
            el('continue-audit').onclick = async () => {
                if (edited) return message('请先保存草稿，再继续审校。');
                const draft = selected;
                if (!queued().includes(draft) || !draft.checkpoint || studying || batching) return;
                const budget = { auditLimit: Number(el('more-audit').value) };
                for (const k of ['tokens', 'turns', 'minutes', 'cost']) budget[k] = Number(el('more-' + k).value);
                const cp = draft.checkpoint;
                if (budget.auditLimit <= (cp.auditRounds || 0)) {
                    el('audit-options').open = true;
                    return message('已达审校次数上限，请提高后再继续。');
                }
                if (cp.reason?.includes('Token') && budget.tokens <= cp.budget.tokens) {
                    el('audit-options').open = true;
                    return message('上次剩余 Token 不足，请先提高总 Token 预算。');
                }
                if (cp.budget.cost > 0 && budget.cost <= 0) return message('请填写有效的总费用上限。');
                if (state && state.name !== draft.name && !confirm('将切换当前研究断点到「' + draft.name + '」，其他已保存草稿保留。继续吗？')) return;
                try {
                    message('');
                    initialized = false;
                    await research.continueAudit(budget, draft);
                } catch (err) { message(err.message); }
            };
            el('pause').onclick = () => (batching ? batchQueue : research).pause();
            el('stop').onclick = () => (batching ? batchQueue : research).stop();
            el('resume').onclick = async () => {
                if (el('focus').value.trim() !== (state.focus || '')) return message('请恢复原补充方向后继续，或开始新任务。');
                if (state.budget.mode !== el('mode').value || state.name !== el('canon-name').value.trim()) return message('请恢复原姓名及模式后继续，或开始新任务。');
                message('');
                try { await research.resume(options()); } catch (e) { message(e.message); }
            };
            el('clear-job').onclick = async () => {
                if (!confirm('清除本次研究的断点和未保存结果？')) return;
                try { await research.clear(); message('研究进度已清除。'); } catch (e) { message(e.message); }
            };
            el('result').onclick = () => {
                const ready = queued().find(p => p.name === state.name);
                if (ready) { if (discardEdit()) selectProfile(ready); return; }
                return busy(() => review(() =>
                importCanon({ format: 'lorecodex-canon-v1', name: state.name, facts: state.facts,
                    ...(state.lockedSections?.length ? { lockedSections: state.lockedSections } : {}),
                    ...(state.card ? { card: state.card } : {}), ...(state.audit ? { audit: state.audit } : {}) }, abort.signal)));
            };
        }
        el('canon-file').onchange = () => busy(async () => {
            const file = el('canon-file').files[0];
            el('canon-file').value = '';
            if (!file) return;
            if (file.size > 512 * 1024) throw new Error('档案超过 512 KiB。');
            await review(async () => importCanon(JSON.parse(await file.text()), abort.signal));
        });
        el('canon-toggle').onclick = () => busy(async () => {
            await saveArchive(!archive.enabled, archive.profiles);
            render();
            message('设置已保存。');
        });
        el('save-draft').onclick = () => busy(async () => {
            if (!isReview(selected) || !edited || studying || batching) return;
            const card = cleanCanonCard(el('card').value);
            if (!card) return message('草稿须有至少两个不同的 Markdown 小节，且不超过 8000 字。');
            const local = auditCanonCardLocally(card, selected.facts);
            const audit = normalizeCanonAudit({ ...local, status: local.ok ? 'unchecked' : 'issues' });
            const previousIssues = [...new Map([...(selected.previousIssues || []), ...(selected.audit?.issues || [])]
                .map(i => [JSON.stringify([i.category, i.severity, i.detail]), i])).values()];
            const lockedSections = normalizeLockedSections(locks, card);
            const next = { ...selected, card, audit, previousIssues, lockedSections };
            if (selected.checkpoint) next.checkpoint = { ...selected.checkpoint, card, audit, previousIssues, lockedSections, priorCard: card };
            await saveArchive(archive.enabled, archive.profiles, selected, next);
            if (pending === selected) pending = null;
            selectProfile(next);
            message('草稿已保存，未更改正式图鉴。');
        });
        el('human-approve').onclick = () => busy(async () => {
            const item = selected;
            if (isReview(item) || edited || editing || !archive.profiles.includes(item) || !page || page.sliced) return;
            if (!confirm('确认已核对「' + item.name + '」的现有档案？审校意见将保留。')) return;
            const next = { ...item, humanApprovedAt: Date.now() };
            await saveArchive(archive.enabled, archive.profiles.map(p => p === item ? next : p));
            selectProfile(next);
            message('已人工核准「' + item.name + '」，原审校意见已保留。');
        });
        el('canon-accept').onclick = () => busy(async () => {
            const item = selected;
            const review = isReview(item);
            const card = cleanCanonCard(el('card').value);
            if (edited && !card) return message('扮演卡格式无效，请检查小节、长度和特殊字符。');
            const profile = item.unfiled ? { name: item.name, facts: [] } : item;
            let next = edited ? { ...profile, lockedSections: normalizeLockedSections(locks, card) } : item;
            if (edited && card !== item.card) {
                const local = auditCanonCardLocally(card, item.facts);
                const audit = normalizeCanonAudit({ ...local, status: local.ok ? 'unchecked' : 'issues' });
                if (!local.ok && !confirm(audit.issues.map(i => i.detail).join('\n') + '\n仍要保存并保留上述审校意见吗？')) return;
                next = { ...next, card, audit };
                delete next.humanApprovedAt;
            }
            if (review) {
                message('正在重新核对原文…');
                next = await importCanon({ ...next, format: 'lorecodex-canon-v1' }, abort.signal);
                if (!next || abort.signal.aborted) return;
                message('');
            }
            // Approval is local to the exact saved version, never taken from an imported draft.
            if (review) next = { ...next, humanApprovedAt: Date.now() };
            const person = lookup(item.name);
            const existing = archive.profiles.find(p => p.name === item.name) ||
                (person && archive.profiles.find(p => lookup(p.name) === person));
            if (review && existing && !confirm('确认替换「' + existing.name + '」的原作档案？其他角色卡也会使用新版本。')) return;
            const previous = [existing, item].flatMap(p => [...(p?.previousIssues || []), ...(p?.audit?.issues || [])]);
            const issueKey = i => JSON.stringify([i.category, i.severity, i.detail]);
            const details = new Set((next.audit?.issues || []).map(issueKey));
            const previousIssues = previous.filter(i => !details.has(issueKey(i)) && details.add(issueKey(i)));
            if (previousIssues.length || next.previousIssues) next = { ...next, previousIssues };
            const resolved = review && queued().find(p => p.name === item.name || (person && lookup(p.name) === person));
            await saveArchive(review || archive.enabled, existing ? archive.profiles.map(p => p === existing ? next : p) : [...archive.profiles, next], resolved);
            chosen.delete(item.name);
            selection();
            if (review || item.unfiled) {
                if (pending === item) pending = null;
                setFilter('all');
            }
            selectProfile(next);
            message('已保存「' + item.name + '」。');
        });
        el('canon-delete').onclick = () => busy(async () => {
            const name = selected.name;
            if (!confirm('从本书库移除「' + name + '」的原作档案及未保存修改？')) return;
            await saveArchive(archive.enabled, archive.profiles.filter(p => p.name !== name));
            selectProfile(pending || archive.profiles[0] || lookup(name));
            message('已移除。');
        });
    }
    const renderMemory = () => {
        el('memory-label').textContent = '本局记忆便签';
        el('memory-state').textContent = (!session ? '请先打开已保存的聊天' :
            session.decisionMemory ? 'Decision Memory 已接管' : session.enabled ? '已开启' : '已关闭');
        el('toggle-memory').disabled = el('clear-memory').disabled = !session;
        if (session?.decisionMemory && !session.enabled) el('toggle-memory').disabled = true;
        el('toggle-memory').textContent = session?.enabled ? '停用并保留摘录' : '开启本局记忆';
        el('memory-items').replaceChildren(...memoryHeadings.map(section => {
            const item = session?.items.find(entry => entry.section === section);
            const note = document.createElement('div');
            note.append(node('h2', section));
            if (item) note.append(node('small', item.speaker + ' · 第 ' + item.floor + ' 条'), node('blockquote', item.quote));
            else note.append(node('small', '暂无摘录'));
            return note;
        }));
    };
    const changeMemory = async reset => {
        if (!session || (reset && !confirm('清空此聊天的所有本局摘录和回退历史？角色 Wiki 和其他插件不受影响。'))) return;
        el('toggle-memory').disabled = el('clear-memory').disabled = true;
        el('memory-error').textContent = '';
        const enabled = reset ? session.enabled : !session.enabled;
        try {
            await saveSession(enabled, reset);
            session.enabled = enabled;
            if (reset) session.items = [];
        } catch (e) { el('memory-error').textContent = e.message; }
        renderMemory();
    };
    renderMemory();
    el('toggle-memory').onclick = () => changeMemory(false);
    el('clear-memory').onclick = () => changeMemory(true);
    const renderLocks = () => {
        const parts = wikiSections(current?.body || '');
        el('locks').hidden = !parts.length;
        el('lock-list').replaceChildren(...parts.map(({ name }) => {
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = current.lockedSections?.includes(name) || false;
            box.onchange = () => {
                const names = new Set(current.lockedSections || []);
                if (box.checked) names.add(name);
                else names.delete(name);
                current.lockedSections = [...names];
            };
            label.append(box, ' ' + name);
            return label;
        }));
    };
    const pageMode = editing => {
        el('page-form').hidden = !current || !editing;
        el('page-preview').hidden = !current || editing;
        el('page-edit').hidden = !current;
        el('page-edit').textContent = editing ? '预览' : '编辑';
        el('page-name').textContent = current ? current.title || '未命名' : '本卡 Wiki';
        if (current && !editing) markdown(el('page-preview'), current.body);
        directory();
    };
    el('page-edit').onclick = () => pageMode(el('page-form').hidden);
    const show = (page, editing = false) => {
        current = page;
        pageMode(editing);
        for (const key of ['title', 'body', 'order', 'remove']) el(key).disabled = !page;
        el('title').value = page?.title || '';
        el('body').value = page?.body || '';
        el('order').value = page?.order ?? '';
        renderLocks();
        status(!pages.length ? '从角色卡导入设定，或新建第一页。' : dirty ? '有未保存的修改' : '');
    };
    const add = (title = '', body = '') => {
        if (body && pages.some(p => p.body === body)) return status('已有相同正文。');
        const page = { id: 'p' + crypto.getRandomValues(new Uint32Array(2)).join('_'), title, body, order: null };
        pages.push(page);
        dirty = true;
        el('search').value = '';
        show(page, true);
        el('title').focus();
    };
    el('new').onclick = () => add();
    el('profile').onclick = () => add(cardName, profileHeadings.map(s => '## ' + s + '\n').join('\n'));
    el('remove').onclick = () => {
        if (!current || !confirm('从 Wiki 移除这一页？保存后生效，原卡不受影响。')) return;
        dirty = true;
        pages.splice(pages.indexOf(current), 1);
        show(pages[0]);
    };
    el('title').oninput = () => {
        current.title = el('title').value;
        directory();
        el('page-name').textContent = current.title || '未命名';
    };
    el('body').oninput = () => { current.body = el('body').value; renderLocks(); };
    el('order').oninput = () => { current.order = el('order').value === '' ? null : el('order').valueAsNumber; directory(); };

    let sources = cardWikiSources(card);
    const listSources = () => {
        el('sources').replaceChildren(...sources.map((s, i) => new Option(s.title + ' · ' + s.body.length + ' 字', String(i))));
        el('copy').disabled = !sources.length;
    };
    listSources();
    const world = card?.data?.extensions?.world;
    if (world && worldInfoMod?.loadWorldInfo) {
        el('import').ontoggle = async () => {
            if (!el('import').open) return;
            el('import').ontoggle = null;
            try {
                const book = await worldInfoMod.loadWorldInfo(world);
                if (!book) throw new Error();
                sources = cardWikiSources(card, book);
                listSources();
            } catch { status('绑定世界书读取失败，仅显示卡内资料。'); }
        };
    }
    el('copy').onclick = () => {
        const source = sources[el('sources').value];
        if (source) add(source.title, source.body);
    };
    el('file').onchange = async () => {
        const file = el('file').files[0];
        if (!file) return;
        try {
            if (file.size > 2 * 1024 * 1024) throw new Error('文件过大，请拆分后导入。');
            const raw = await file.text();
            if (/\.json$/i.test(file.name)) {
                const pack = JSON.parse(raw);
                const added = wikiPackAdditions(pack, pages);
                if (!added.length) return status('本包所有页面都已存在。');
                if (!confirm('将「' + String(pack.name || file.name).slice(0, 100) + '」的 ' + added.length + ' 页加入当前角色 Wiki？已有页面保持不变，保存后生效。')) return;
                dirty = true;
                pages.push(...added);
                show(added[0]);
                return status('已载入 ' + added.length + ' 页。请核对内容、启用读取并保存。');
            }
            const text = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
            add((text.match(/^#\s+(.+)$/m)?.[1] || file.name.replace(/\.[^.]+$/, '')).slice(0, 100), text);
        } catch (e) { status(e.message); }
        el('file').value = '';
    };
    if (draft) {
        el('review').hidden = false;
        el('review').open = true;
        const original = pages.find(p => p.id === draft.id);
        const part = original && wikiSections(original.body).find(p => p.name === draft.section);
        markdown(el('proposal'), part
            ? draft.title + ' · ' + part.name + '\n原文\n' + original.body.slice(part.content, part.end).trim() + '\n\n建议\n' + draft.body
            : draft.title + '\n\n' + draft.body);
        if (original) current = original;
        el('accept').onclick = () => {
            if (!draft.id) add(draft.title, draft.body);
            else if (draft.section) {
                const next = pages.includes(original) && patchWikiSection(original, draft.section, draft.body);
                if (!next) return status('小节已锁定、被移除或建议无效。');
                if (!confirm('仅替换「' + draft.section + '」小节的编辑内容？保存后生效。')) return;
                original.body = next;
                dirty = true;
                show(original, true);
            } else if (pages.includes(original) && confirm('用建议稿替换该页编辑区的内容？保存后生效。')) {
                original.title = draft.title;
                original.body = draft.body;
                dirty = true;
                show(original, true);
            }
        };
    }
    el('save').onclick = async () => {
        const invalid = pages.find(p => !wikiPageValid(p));
        if (invalid) {
            show(invalid, true);
            return status('请填写标题、正文和有效的正整数进度，进度可留空。');
        }
        try { checkCapacity(pages); } catch (e) { return status(e.message); }
        el('create').inert = el('wiki').inert = true;
        el('save').disabled = true;
        try {
            for (const p of pages) {
                if (p.lockedSections) p.lockedSections = p.lockedSections.filter(name => wikiSections(p.body).some(s => s.name === name));
            }
            const next = { revision: revision + 1, enabled: el('enable').checked, allowDraft: el('draft').checked, pages };
            await save(next);
            wiki = { ...next, pages: pages.map(p => ({ ...p })) };
            indexCard();
            if (openedCanon) render();
            dirty = false;
            revision++;
            status('已保存本卡 Wiki。');
        } catch (e) { status(e.message); }
        finally { el('create').inert = el('wiki').inert = false; el('save').disabled = false; }
    };
    el('wiki').oninput = event => {
        if (event.target.matches('[data-file],[data-sources]')) return;
        dirty = true;
        status('有未保存的修改');
    };
    const canClose = () => !(dirty || edited || (openedCanon && pending)) || confirm('关闭将放弃未保存的 Wiki 修改或待审档案。后台研究进度会保留。');
    el('close').onclick = () => { if (canClose()) dialog.close(); };
    dialog.oncancel = event => { if (!canClose()) event.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    show(current);
    navigate(!card ? 'canon' : initialTab || (pending || queued().length ? 'canon' : draft || !archive || (!selected && pages.length) ? 'wiki' : 'canon'));
    dialog.querySelector('main').tabIndex = -1;
    dialog.querySelector('main').setAttribute('autofocus', '');
    dialog.showModal();
}
