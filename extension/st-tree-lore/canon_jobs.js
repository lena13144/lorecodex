import { budgetStop, newResearch, researchBudget } from './engine/canon_research.js';
import { canonReady } from './engine/role_wiki.js';

const running = new Map();
const batchRunning = new Map();

// The dialog only subscribes. Closing it cannot cancel an in-flight task.
export async function openResearchJob({ key, load, save, request, maxOrder }) {
    const active = running.get(key);
    if (active) return active;
    const record = await load(key, { revision: 0 });
    if (running.has(key)) return running.get(key);
    let revision = record.revision;
    let state = record.job || null;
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
        try {
            const stop = budgetStop(initial);
            if (stop) throw new Error(stop + '，请先调整总预算。');
            await checkpoint(initial);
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
            return run(newResearch(name, options, prior, maxOrder));
        },
        resume(options) {
            if (!state || state.maxOrder !== maxOrder) throw new Error('防剧透进度已变化，请恢复原进度或重新建档。');
            return run({ ...state, reason: '', budget: researchBudget({ ...options, mode: state.budget.mode }) });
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
