// Mirrors one approved card adaptation into a LoreCodex-owned SillyTavern lorebook attached to this card only.
// ST then owns keyword scan, budget and injection. The author's primary book and other attached books are never touched.
const MARK = 'lorecodex';

const hash = text => {
    let h = 2166136261;
    for (const c of text) h = Math.imul(h ^ c.codePointAt(0), 16777619);
    return (h >>> 0).toString(36);
};

export const nativeBookName = card =>
    'LoreCodex - ' + String(card?.name || card?.data?.name || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

const stem = avatar => avatar.replace(/\.[^/.]+$/, '');

export function describeSync(card, role) {
    const book = role.native?.book || nativeBookName(card);
    return `卡「${card.name}」→ 附加世界书「${book}」\n人物：${role.name}（来源：本卡适配）\n触发词：${role.aliases.join('、')}（同步后可在酒馆里调整）\n`
        + `约 ${role.body.length} 字\n\n作者的主世界书和已有附加书不会改动。同步后由酒馆原生触发，LoreCodex 不再为该人物注入本卡适配和原作档案全文。`
        + (role.order ? `\n注意：该适配带剧情序 ${role.order} 限制，原生世界书无法按进度隐藏。` : '')
        + '\n同步是持久副本：停用插件、换书库、降低进度或本地删除都不会自动撤回，可用「撤回同步」停用该条目。\n\n继续？';
}

async function readBook(st, book) {
    const res = await fetch('/api/worldinfo/get', { method: 'POST', headers: st.headers(), body: JSON.stringify({ name: book }), cache: 'no-cache' });
    return res.ok ? res.json() : null;
}

async function ownedBook(st, avatar, book) {
    const wi = st.worldInfoMod;
    await wi.updateWorldInfoList();
    const exists = wi.world_names?.includes(book);
    const data = exists ? await wi.loadWorldInfo(book) : { entries: {} };
    if (!data?.entries) throw new Error('无法读取世界书「' + book + '」，未作任何修改。');
    const mine = Object.values(data.entries).filter(e => e?.extensions?.[MARK]);
    if (exists && !mine.length && Object.keys(data.entries).length) throw new Error('已有同名世界书「' + book + '」，并非 LoreCodex 创建。请先改名或删除。');
    if (mine.some(e => e.extensions[MARK].avatar !== avatar)) throw new Error('世界书「' + book + '」属于另一张同名角色卡，已取消。');
    return { data, mine };
}

// st: { worldInfoMod, headers, saveSettings }. Returns the mapping to store on the role.
export async function syncRoleToBook({ st, card, role, ask = confirm }) {
    const avatar = card?.avatar;
    if (!avatar) throw new Error('当前卡没有头像文件标识，无法绑定世界书。');
    const wi = st.worldInfoMod, book = role.native?.book || nativeBookName(card);
    const { data, mine } = await ownedBook(st, avatar, book);
    let entry = mine.find(e => e.extensions[MARK].role === role.id);
    if (!entry && role.native && !ask('此前同步的条目已被删除，重新创建？')) throw new Error('已取消同步。');
    if (entry && hash(entry.content ?? '') !== entry.extensions[MARK].hash && !ask('该条目在酒馆里被手动修改过，用 LoreCodex 的内容覆盖？')) throw new Error('已取消同步，酒馆中的手改保持不变。');
    // Keys of an existing entry are the user's trigger tuning; only the content is refreshed.
    entry ||= Object.assign(wi.createWorldInfoEntry(book, data), { key: role.aliases, comment: role.title });
    entry.content = role.body;
    entry.disable = false;
    entry.extensions = { ...entry.extensions, [MARK]: { avatar, role: role.id, hash: hash(role.body) } };
    await wi.saveWorldInfo(book, data, true);
    await wi.updateWorldInfoList();
    // The save path writes the cache first, so confirm from the file itself.
    const saved = (await readBook(st, book))?.entries?.[entry.uid];
    if (saved?.content !== role.body || saved.extensions?.[MARK]?.hash !== hash(role.body)) throw new Error('世界书写入后回读不一致，未标记为已同步。');
    const file = stem(avatar);
    if (!wi.world_info.charLore?.find(e => e.name === file)?.extraBooks?.includes(book)) await wi.charUpdateAddAuxWorld(avatar, book);
    await st.saveSettings();
    // During initialization ST can defer the settings write. Only acknowledge a persisted binding.
    for (const wait of [0, 400, 1200, 2200]) {
        if (wait) await new Promise(resolve => setTimeout(resolve, wait));
        const response = await fetch('/api/settings/get', { method: 'POST', headers: st.headers(), body: '{}', cache: 'no-store' });
        if (!response.ok) continue;
        const settings = JSON.parse((await response.json()).settings);
        const lore = settings.world_info_settings?.world_info?.charLore || settings.world_info?.charLore;
        if (lore?.find(e => e.name === file)?.extraBooks?.includes(book)) {
            return { book, uid: entry.uid, hash: hash(role.body) };
        }
    }
    throw new Error('世界书已写入，但附加绑定未能保存。请在酒馆角色的附加世界书里手动添加「' + book + '」。');
}

// Soft retire: disable the entry (reversible) and leave the book and binding alone.
export async function retireNativeEntry({ st, card, role }) {
    const { data, mine } = await ownedBook(st, card.avatar, role.native.book);
    const entry = mine.find(e => e.extensions[MARK].role === role.id);
    if (!entry) return;
    entry.disable = true;
    await st.worldInfoMod.saveWorldInfo(role.native.book, data, true);
    if ((await readBook(st, role.native.book))?.entries?.[entry.uid]?.disable !== true) throw new Error('停用条目后回读不一致。');
}
