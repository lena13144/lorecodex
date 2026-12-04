'use strict';

const { loadSharedEngine } = require('./engine_bridge');

/** Delegate async /chat/completions streaming & fallback to shared ESM engine. */
async function postChatCompletion(opts) {
  const { llmStream } = await loadSharedEngine();
  return llmStream.postChatCompletion(opts);
}

module.exports = {
  postChatCompletion,
};
