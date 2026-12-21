import { budgetStop, newResearch, researchBudget } from './engine/canon_research.js';
import { canonReady } from './engine/role_wiki.js';

// Keep earlier observations even when a later revision passes.
export function collectIssues(...sources) {
    const items = sources.flatMap(s => [...(s?.previousIssues || []), ...(s?.audit?.issues || [])]);
    return [...new Map(items.map(i => [JSON.stringify([i.category, i.severity, i.detail]), i])).values()];
}

export function draftWriter(archive, canonKey, save) {
    return async (state, revision, recover = false) => {
        if (!state?.facts?.length && !state?.card) return;
        const drafts = archive.drafts || [];
        const old = drafts.find(p => p.name === state.name);
        const marker = state.name + ':' + revision;
        if (archive.lastDraftCheckpoint === marker) return;
        if (recover && !state.draftId && (old || archive.profiles.some(p => p.name === state.name))) return;
        const draftId = state.draftId || 'legacy:' + state.name;
        if (old && old.draftId !== draftId) {
            if (recover) return;
            throw new Error('同名待审稿已保留，请先处理该稿，再审阅当前断点。');
        }
        const { name, facts, card, audit, lockedSections } = state;
        const draft = { name, facts, card, audit, lockedSections, draftId,
            previousIssues: collectIssues(old, state), checkpoint: state };
        const next = { ...archive, revision: archive.revision + 1, lastDraftCheckpoint: marker,
            drafts: [...drafts.filter(p => p !== old), draft] };
        if (!await save(canonKey, next, { expectedRevision: archive.revision })) {
            throw new Error('待审草稿写入失败，研究断点仍保留。请重新打开图鉴。');
        }
        Object.assign(archive, next);
    };
}

const running = new Map();
const batchRunning = new Map();

// The dialog only subscribes. Closing it cannot cancel an in-flight task.
export async function openResearchJob({ key, load, save, request, maxOrder, onStopped, draftFor }) {
    const active = running.get(key);
    if (active) return active;
    const record = await load(key, { revision: 0 });
    if (running.has(key)) return running.get(key);
    let revision = record.revision;
    let state = record.job || null;
    if (onStopped && state && state.maxOrder === maxOrder) {
        await onStopped(state, revision, true);
    }
    let controller = null;
    let pause = false;
    let error = '';
    const listeners = new Set();
    const notify = () => { for (const fn of listeners) fn(state, Boolean(controller), error, pause); };
    async function checkpoint(next) {
        if (!await save(key, { revision: revision + 1, job: next }, { expectedRevision: revision })) {
            throw new Error('进度写入失败或另一窗口已更新，请重新打开。');
        }
        revision++;
        state = next;
        notify();
    }
    async function run(initial) {
        if (controller || running.has(key)) throw new Error('本书库已有正在运行的研究。');
        controller = new AbortController();
        running.set(key, job);
        pause = false;
        error = '';
        let started = false;
        try {
            const stop = budgetStop(initial);
            if (stop) throw new Error(stop + '，请先调整总预算。');
            await checkpoint(initial);
            started = true;
            while (!pause && !state.reason && !controller.signal.aborted) {
                const start = Date.now();
                const ms = Math.min(2147483647, Math.max(1, state.budget.minutes * 60000 - state.elapsed));
                const timer = setTimeout(() => controller.abort('时间预算已用完'), ms);
                let result;
                try {
                    result = await request(state, controller.signal);
                    if (controller.signal.aborted) throw new Error('建档中止');
                    if (!result || (!result.reason && result.turn !== state.turn + 1)) throw new Error('未收到有效建档进度，请同步更新服务端。');
                } catch (err) {
                    const elapsed = state.elapsed + Math.max(0, Date.now() - start);
                    await checkpoint({ ...state, elapsed });
                    throw err;
                } finally {
                    clearTimeout(timer);
                }
                const next = { ...state, ...result, elapsed: state.elapsed + Math.max(0, Date.now() - start) };
                next.previousIssues = collectIssues(state, next);
                next.reason = result.reason || budgetStop(next);
                if (result.error) {
                    error = result.error;
                    delete next.error;
                    pause = true;
                }
                await checkpoint(next);
            }
        } catch (err) {
            error = controller.signal.aborted ? String(controller.signal.reason) : err?.message || String(err) || '研究失败';
        } finally {
            if (started && onStopped) {
                try { await onStopped(state, revision); }
                catch (e) { error = [error, e.message].filter(Boolean).join(' · '); }
            }
            controller = null;
            pause = false;
            running.delete(key);
            notify();
        }
    }
    const job = {
        getState: () => error ? { ...state, error } : state,
        subscribe(fn) {
            listeners.add(fn);
            fn(state, Boolean(controller), error, pause);
            return () => listeners.delete(fn);
        },
        start(name, options, prior) {
            if (draftFor?.(name.trim())) throw new Error('已有同名待审草稿，请打开该稿继续研究或先处理草稿。');
            return run({ ...newResearch(name, options, prior, maxOrder),
                draftId: Date.now() + ':' + revision, previousIssues: collectIssues(prior) });
        },
        continueAudit(options, draft) {
            const source = draft?.checkpoint || state;
            if (!source || source.maxOrder !== maxOrder) throw new Error('请先恢复研究时的剧情进度。');
            const ready = source.card && canonReady(source.facts);
            const budget = researchBudget({ ...source.budget, ...options, mode: source.budget.mode });
            if (budget.auditLimit <= (source.auditRounds || 0)) throw new Error('请提高自动审校上限。');
            const stop = budgetStop({ ...source, budget });
            if (stop) throw new Error(stop + '，请先提高对应的总预算。');
            return run({ ...source, budget, draftId: draft?.draftId || source.draftId,
                reason: '', stale: 0, focusPending: ready ? false : source.focusPending,
                previousIssues: collectIssues(source, draft),
                // A stopped audit clears its tool results. Restore the findings for the revision turn.
                inbox: source.audit?.status === 'issues' && !source.inbox?.length
                    ? [{ tool: 'submit_canon_audit', summary: '上次审校意见', text: JSON.stringify(source.audit.issues) }]
                    : source.inbox,
                audit: !ready || source.audit?.status === 'issues' ? source.audit : { status: 'unchecked', issues: [] } });
        },
        resume(options) {
            if (!state || state.maxOrder !== maxOrder) throw new Error('防剧透进度已变化，请恢复原进度或重新建档。');
            const draft = draftFor?.(state.name);
            if (draft?.checkpoint) return job.continueAudit(options, draft);
            return run({ ...state, reason: '', budget: researchBudget({ ...state.budget, ...options, mode: state.budget.mode }) });
        },
        pause() { pause = true; notify(); },
        stop() { controller?.abort('已停止，保留上次完成的进度'); },
        async clear() {
            if (controller || running.has(key)) throw new Error('请先停止研究。');
            error = '';
            await checkpoint(null);
        },
    };
    return job;
}

export async function openBatchResearchQueue({ key, job, load, save, getPrior, onComplete }) {
    if (batchRunning.has(key)) return batchRunning.get(key);
    const record = await load(key, { revision: 0 });
    if (batchRunning.has(key)) return batchRunning.get(key);
    let revision = record.revision;
    const pending = item => item.status === 'pending';
    const unfinished = item => pending(item) || item.status === 'running';
    let queue = {
        options: record.queue?.options || {},
        items: (record.queue?.items || []).map(item => item.status === 'running' ? { ...item, status: 'pending' } : item),
    };
    let active = false, paused = false, error = '';
    const listeners = new Set();
    const notify = () => { for (const fn of listeners) fn(queue, active, error); };

    // Serialize edits with checkpoints so additions during a request survive its completion.
    let writes = Promise.resolve();
    function edit(change) {
        const write = writes.then(async () => {
            const next = change(queue);
            if (!next) return;
            if (!await save(key, { revision: revision + 1, queue: next }, { expectedRevision: revision })) {
                throw new Error('队列保存失败或另一窗口已更新，请重新打开。');
            }
            revision++;
            queue = next;
            notify();
        });
        writes = write.catch(() => {});
        return write;
    }
    const filter = keep => edit(q => ({ ...q, items: q.items.filter(keep) }));
    const controller = {
        getState: () => structuredClone(queue),
        subscribe(fn) {
            listeners.add(fn);
            fn(queue, active, error);
            return () => listeners.delete(fn);
        },
        async enqueue(names, { mode, focus } = {}) {
            let added = 0;
            await edit(q => {
                const seen = new Set(q.items.filter(unfinished).map(i => i.name.toLowerCase()));
                const items = [...q.items];
                for (const raw of Array.isArray(names) ? names : names.split(/[\r\n,，]+/)) {
                    const name = typeof raw === 'string' ? raw.trim() : '';
                    if (!name || name.length > 48 || /[\r\n<>{}]/.test(name) || seen.has(name.toLowerCase())) continue;
                    seen.add(name.toLowerCase());
                    const item = { name, status: 'pending' };
                    if (['create', 'update', 'deep'].includes(mode)) item.mode = mode;
                    if (typeof focus === 'string') item.focus = focus;
                    items.push(item);
                    added++;
                }
                if (added) return { ...q, items };
            });
            return added;
        },
        async start(options = queue.options) {
            if (batchRunning.has(key)) throw new Error('本书库已有正在运行的队列。');
            batchRunning.set(key, controller);
            active = true;
            paused = false;
            error = '';
            try {
                notify();
                while (!paused) {
                    let item;
                    await edit(q => {
                        const next = q.items.find(pending);
                        if (!next || paused) return;
                        item = { ...next, status: 'running' };
                        return { options, items: q.items.map(i => i === next ? item : i) };
                    });
                    if (!item) break;
                    let result;
                    try {
                        const perItem = { ...options };
                        if (item.mode) perItem.mode = item.mode;
                        if (item.focus !== undefined) perItem.focus = item.focus;
                        if (!paused) await job.start(item.name, perItem, getPrior?.(item.name));
                        if (!paused) {
                            const state = job.getState();
                            if (state?.error || !canonReady(state?.facts || [])) {
                                result = { status: 'failed', error: state?.error || state?.reason || '尚缺身份或原初记忆', reason: state?.reason };
                            } else {
                                await onComplete?.(state);
                                result = { status: 'done', reason: state.reason, auditStatus: state.audit?.status || 'unchecked' };
                            }
                        }
                    } catch (err) {
                        if (!paused) result = { status: 'failed', error: err?.message || String(err) };
                    }
                    const final = result ? { ...item, ...result, finishedAt: Date.now() } : { ...item, status: 'pending' };
                    await edit(q => ({ ...q, items: q.items.map(i => i === item ? final : i) }));
                }
            } catch (err) {
                error = err.message || String(err);
                queue = { ...queue, items: queue.items.map(i => i.status === 'running' ? { ...i, status: 'pending' } : i) };
                throw err;
            } finally {
                active = false;
                batchRunning.delete(key);
                notify();
            }
        },
        pause() { if (active) { paused = true; job.pause(); } },
        stop() { if (active) { paused = true; job.stop(); } },
        skip(name) {
            return edit(q => ({ ...q, items: q.items.map(i => i.name === name && pending(i) ? { ...i, status: 'skipped' } : i) }));
        },
        remove: (name, row) => filter(i => i.name !== name || i.status === 'running' || (row && i !== row)),
        clearDone: () => filter(unfinished),
        async clearAll() {
            if (active) throw new Error('请先暂停队列。');
            await filter(() => false);
        },
    };
    return controller;
}
