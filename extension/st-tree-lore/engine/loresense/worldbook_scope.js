import { isExternalIndexedEntry } from './worldbook_adapter.js';

export function isLoreSenseSelectableEntry(entry) {
    return Boolean(entry) && !entry.disabled && !entry.disable && !entry.constant && !isExternalIndexedEntry(entry);
}

export function applyWorldbookSelection(book, selection = {}) {
    const bookId = String(book?.bookId || book?.name || '');
    const allEntries = Array.isArray(book?.allEntries)
        ? book.allEntries
        : (Array.isArray(book?.entries) ? book.entries : []);
    const selectable = allEntries.filter(isLoreSenseSelectableEntry);
    const configured = Object.prototype.hasOwnProperty.call(selection || {}, bookId);
    const saved = configured && Array.isArray(selection[bookId])
        ? new Set(selection[bookId].map(String))
        : null;
    const selected = selectable.filter((entry) => !saved || saved.has(String(entry.uid ?? entry.id ?? '')));
    return {
        ...book,
        allEntries,
        entries: selected,
        bookId,
        selectionConfigured: configured,
        selectedUids: new Set(selected.map((entry) => String(entry.uid ?? entry.id ?? ''))),
        selectable,
    };
}

export function updateWorldbookSelection(selection = {}, bookId, uid, checked, allEntries = []) {
    const next = { ...(selection && typeof selection === 'object' ? selection : {}) };
    const key = String(bookId || '');
    if (!key) return next;
    const selectable = allEntries.filter(isLoreSenseSelectableEntry);
    const existing = Object.prototype.hasOwnProperty.call(next, key) && Array.isArray(next[key])
        ? new Set(next[key].map(String))
        : new Set(selectable.map((entry) => String(entry.uid ?? entry.id ?? '')));
    const id = String(uid ?? '');
    if (checked) existing.add(id);
    else existing.delete(id);
    next[key] = [...existing];
    return next;
}
