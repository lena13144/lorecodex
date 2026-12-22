/**
 * LoreCodex Browser Engine — Public Barrel Facade
 *
 * Modularized into native zero-bundler ESM modules under `./engine/`:
 *  - `engine/core_utils.js`       : Pure cross-platform text/order/JSON/config helpers
 *  - `engine/llm_stream.js`       : Pure cross-platform SSE/chat streaming client
 *  - `engine/librarian_memory.js` : Pure cross-platform librarian memory matching & recording
 *  - `engine/retrieval.js`        : Pure cross-platform Domain-Trie BM25F, Cross-Fire, RRF, Decision & Rerank
 *  - `engine/storage.js`          : Browser IndexedDB + SillyTavern `/api/files` storage
 *  - `engine/importer.js`         : Browser EPUB / TXT / Worldbook parser & structure inspector
 *  - `engine/tree_agent.js`       : Browser 3-tier Tree Agent & low-cost Cross-Fire orchestrator
 *  - `engine/llm_upgrader.js`     : Browser concurrent LLM directory builder & build lock
 */

export {
    normalizeCorpusConfig,
    applyCharacterEdit,
} from './engine/core_utils.js';

export {
    normalizeCustomHeaders,
    mergeRequestHeaders,
    fetchWithStCorsProxyFallback,
    getStProxyMode,
    resolveMaskedCustomHeaders,
} from './engine/llm_stream.js';

export {
    normalizeLibrarianMemoryInBrowser,
    filterLibrarianNotesInBrowser,
    matchLibrarianNotesInBrowser,
    applyLibrarianMemoryActionInBrowser,
} from './engine/librarian_memory.js';

export {
    buildCharacterTimeline,
    buildSceneObiText,
    createBm25fIndex,
    parseDecisionKeys,
    partitionArcsIntoPools,
    requestGeminiDecisions,
    requestSceneRerank,
    resolveFastEngine,
    runChunkedRerankSearch,
    runDecisionPoolSearch,
} from './engine/retrieval.js';

export {
    normalizeBrowserStorageMode,
    getBrowserStorageMode,
    setBrowserStorageMode,
    probeStFilesStorage,
    idbGetMeta,
    idbSetMeta,
    idbRecordRun,
    idbListRuns,
    idbListCorpora,
    idbGetCorpus,
    idbSaveCorpus,
    idbGetLibrarianMemory,
    idbUpdateLibrarianMemory,
    idbDeleteCorpus,
    idbPurgeAllTocVectors,
} from './engine/storage.js';

export {
    decodeTextBufferAuto,
    extractEpubTextInBrowser,
    parseStripBlockSpecs,
    cleanNovelLinesInBrowser,
    buildNovelCorpusInBrowser,
    listWorldbookEntriesInBrowser,
    buildLoreCorpusInBrowser,
    buildLoreIndexPack,
    hydrateLoreIndexWithNovel,
    summarizeCleanStats,
    inspectCorpusStructure,
} from './engine/importer.js';

export {
    normalizeSessionRecall,
    createBrowserTreeAgent,
} from './engine/tree_agent.js';

export {
    getCorpusBuildLock,
    acquireCorpusBuildLock,
    isArcLlmDone,
    formatDurationZh,
    estimateBrowserLlmUpgradePlan,
    upgradeBrowserCorpusWithLLM,
} from './engine/llm_upgrader.js';

export {
    parseWorldbookJson as parseLoreSenseWorldbook,
} from './engine/loresense/worldbook_adapter.js';

export {
    runSemanticWorldbookSearch,
    clearSwipeCache as clearLoreSenseSwipeCache,
} from './engine/loresense/retrieval_engine.js';

export {
    packWorldbookEntries,
    formatPromptPayload as formatLoreSensePayload,
} from './engine/loresense/injector.js';

export {
    mergeCachedSkillMeta,
    generateWorldbookSkillMeta,
} from './engine/loresense/skill_builder.js';

export {
    KNOWLEDGE_LAYERS,
    LAYER_LABELS,
    createEntityResolver,
    detectMissingCanonEntities,
    wikiToLoreSenseEntries,
    summarizeFastRecallForAgent,
    assembleUnifiedPrompt,
} from './engine/knowledge_layer.js';
