'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const CORE_MODULES = [
  ['coreUtils', 'core_utils.js'],
  ['llmStream', 'llm_stream.js'],
  ['librarianMemory', 'librarian_memory.js'],
  ['retrieval', 'retrieval.js'],
  ['prompts', 'prompts.js'],
  ['treeAgent', 'tree_agent.js'],
];

function resolveCoreModulePath(fileName) {
  const standalonePath = path.join(__dirname, 'core', fileName);
  if (fs.existsSync(standalonePath)) return standalonePath;
  const repoPath = path.join(__dirname, '..', 'extension', 'st-tree-lore', 'engine', fileName);
  if (fs.existsSync(repoPath)) return repoPath;
  throw new Error(
    `Shared ESM engine module "${fileName}" not found. Checked: ${standalonePath} and ${repoPath}`
  );
}

let cachedEnginePromise = null;

function loadSharedEngine() {
  if (!cachedEnginePromise) {
    cachedEnginePromise = (async () => {
      const entries = await Promise.all(
        CORE_MODULES.map(async ([key, fileName]) => {
          const resolvedPath = resolveCoreModulePath(fileName);
          const mod = await import(pathToFileURL(resolvedPath).href);
          return [key, mod];
        })
      );
      return Object.fromEntries(entries);
    })().catch((err) => {
      cachedEnginePromise = null;
      throw err;
    });
  }
  return cachedEnginePromise;
}

module.exports = { loadSharedEngine, resolveCoreModulePath };
