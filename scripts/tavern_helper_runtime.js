// SillyTavern emits GENERATION_AFTER_COMMANDS before committing the user's input.
function listen(event, handler) {
    if (!event || lifetime.signal.aborted) return;
    eventSource.on(event, handler);
    lifetime.signal.addEventListener('abort', () => eventSource.removeListener(event, handler));
}

function registerCommand(command) {
    if (lifetime.signal.aborted || SlashCommandParser.commands[command.name]) return;
    SlashCommandParser.addCommandObject(command);
    lifetime.signal.addEventListener('abort', () => {
        for (const [name, value] of Object.entries(SlashCommandParser.commands)) {
            if (value === command) delete SlashCommandParser.commands[name];
        }
    });
}

let pending = null;
const retrieve = type => window.loreCodexGenerateInterceptor(getContext().chat, 0, null, type);
listen(event_types.GENERATION_AFTER_COMMANDS, async (type = 'normal', options = {}, dryRun) => {
    pending = null;
    if (dryRun) return;
    if (type === 'normal' && !options.automatic_trigger && $('#send_textarea').val()) {
        pending = { type, chatId: getContext().chatId };
        return;
    }
    await retrieve(type);
});
listen(event_types.MESSAGE_SENT, async () => {
    const turn = pending;
    pending = null;
    if (turn && turn.chatId === getContext().chatId) await retrieve(turn.type);
});
for (const event of [event_types.CHAT_CHANGED, event_types.GENERATION_STOPPED, event_types.GENERATION_ENDED]) {
    listen(event, () => { pending = null; });
}
lifetime.signal.addEventListener('abort', () => {
    activeRetrievalAbort?.abort();
    clearInjection(getSettings());
    clearLoreSenseInjection();
    $('#lorecodex_drawer_root').closest('.inline-drawer').remove();
    $('#lorecodex_wb_modal').remove();
    $(document).off('keydown.lorecodexWb');
    style.remove();
    URL.revokeObjectURL(workbenchUrl);
    delete window.loreCodexGenerateInterceptor;
    delete window.LoreCodex;
});
