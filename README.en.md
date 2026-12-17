# LoreCodex (`st-tree-lore`)

[![CI](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml/badge.svg)](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml)
![Pure Frontend & Node >= 18](https://img.shields.io/badge/Runtime-Browser%20IndexedDB%20%7C%20Node%20%3E%3D18-339933?style=flat-square)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-0ea5e9?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)

**Let characters consult the original work during roleplay: index a whole novel or game script as a table of contents, and before each reply a retrieval model looks up the source scenes and hands them to your main model.**

> Originally inspired by [PageIndex](https://github.com/VectifyAI/PageIndex), **LoreCodex v4.0 has converged on pure zero-vector Agentic Search**: a flat, high-quality scene corpus + millisecond deterministic in-RAM tools (character timelines, alias grep, scene-level `±1` character hard-pruning) + cheap parallel Decision full-scene scans with automatic multi-key sharding.
>
> **v4.0.0 Upgrade & Compatibility Note**: This major release removes the main-engine Hybrid (`Rerank → 4D Decision`) cascade and mandatory prose arc-summary LLM calls during building. **All existing `.lorepack` corpora and legacy configs remain 100% backward-compatible** (`hybrid` transparently resolves to `decision` / `chunked-rerank`, no re-indexing required). If you prefer the legacy Hybrid pipeline, you can roll back anytime using the **`v3.5.0`** archive on [Releases](https://github.com/lena13144/lorecodex/releases/tag/v3.5.0).

[简体中文说明 (Default)](./README.md)

---

## What problem it solves

In fan cards and long roleplays, the hardest thing is keeping characters faithful to **what happened in the original work and who said what**:

- **Worldbooks** hold hand-written lore. Writing hundreds of entries is slow, they fire on keywords, and plot events and exact lines rarely make it in.
- **Vector retrieval** finds passages with similar meaning, but struggles with questions that are common in long narratives:
  - "What exactly did she say in chapter 3?" — questions that need a precise source;
  - characters appearing under nicknames or codenames that don't match the text;
  - cause and effect across volumes;
  - later chapters you shouldn't see yet while playing through the story.
- **Stuffing in a synopsis** loses the original voice and details.

What LoreCodex does:

1. **Build the index once.** Split the work into `volume → arc → scene`; an LLM focuses on writing concrete event titles and detail summaries for every scene while arcs auto-aggregate `characters` and `key_items`, alongside a character alias table and a glossary.
2. **Before each reply, the retrieval model looks things up itself.** It browses volumes, expands arcs, searches the full text by name and alias, and finally reads source scenes. Scenes handed to the main model **must have been read in full**, not guessed from summaries.
3. **Inject complete source scenes.** Nothing is truncated or chunked, so the main model can match the original tone and details.
4. **Living Librarian Notebook (Loria).** After verified lookups, Loria records pointer-only notes (scene refs, macro arc refs, and exponentially decaying co-access links — zero embeddings, strictly spoiler-gated). Follow-up or related queries jump straight to `read_scene`, cutting search turns and token spend; you can inspect, lock, or clear notes anytime in the workbench.

## How it differs

| | Worldbook | Vector retrieval | LoreCodex |
|---|---|---|---|
| Content | Hand-written entries | Text chunks | Full original text, organized by volume / arc / scene |
| When it applies | A keyword appears | Semantically similar | The retrieval model decides whether and what to look up |
| What gets injected | Entry text | Short fragments | Complete source scenes |
| Nicknames, codenames | Hand-written triggers | Often missed | Expanded from the alias table |
| Spoiler control | None | None | Visibility locked to chapter progress (including notebook) |
| Repeat & related lookups | Static keywords | Re-searches chunks every time | Living notebook caches source pointers & decaying co-access links |

**Costs & trade-offs, stated plainly:** every turn invokes the retrieval model. While the Librarian Notebook, slimmer prompts, character timelines, and the on-demand `crossfire_search` tool cut round-trips and token spend substantially, multi-turn `agent` lookups still take 2–4 requests. If you use **strict low-RPM, per-request APIs, or want fast single-event recall**, **Low-Cost Single-Turn Mode (`low-cost`)** ships with **pure zero-vector fast engines** (`auto` defaults to pure long-context Decision parallel scene scanning with deterministic `characters`/`arc_ids` hard-pruning, with automatic 429 failover to `Chunked Rerank` or local Domain-Trie BM25F + alias grep), then runs exactly **1** Chat turn to select complete source scenes in chronological order (the Embedding/vector layer and the legacy Hybrid Rerank→4D cascade have been removed completely; Decision and Rerank are optional). Building the index is a one-time LLM cost (or zero API cost with `cloud-builder-kit`). Spoiler gating follows reading `order`; for heavily non-linear / flashback works where you don't need spoiler gating, sorting volumes chronologically before import (while keeping original prose intact) works best. It fits settings with **a lot of source text where faithfulness matters**; for original cards or light lore, a worldbook is enough.

## Features

1. **Pure frontend, no backend (`IndexedDB` & `st-files` cross-device storage).** The extension bundles a pure-frontend engine (`browser_engine.js`) and workbench UI (`extension/st-tree-lore/ui/`). After installing from the GitHub URL, no Node.js, Python, or Termux is needed; you can also switch storage in **酒馆设置** to SillyTavern's `/api/files` backend (`st-files`) for cross-device sync (API keys always stay local). `st-files` includes optimistic revision locking (`rev`), orthogonal auto-merge, conflict backups, 3-slot rolling pre-overwrite directory backups, tombstones for deleted corpora & librarian notes (preventing stale-device resurrection), and manifest read-back verification retries. **Upgrade note:** when syncing across multiple devices, update all devices to the latest version for full conflict detection—legacy clients write without bumping `rev` during mixed-version windows (rolling pre-overwrite backups still bound damage).
2. **Dual retrieval modes with pure zero-vector Decision engine (shared ESM core across browser & Node).** Both the built-in browser engine and the Node Server / MCP / `dsh` engine share the same zero-dependency ESM retrieval core: the default multi-turn `agent` mode converges on pure Agentic Search—free of Turn-0 vector anchoring noise, with a **100%-coverage Character Timeline** (zero-slicing cross-era chronology via alias expansion), millisecond alias grep, deterministic `characters`/`arc_ids` hard-pruning, anti-early-stop coverage transparency, and an on-demand `crossfire_search` tool. `low-cost` mode **uses no tool calling** (compatible with relays lacking Function Calling) and defaults `auto` to **pure long-context Decision parallel scanning** (with automatic 429 failover to Chunked Rerank or local BM25F + alias grep), paired with `±1` neighbor continuity into a single Chat decision, injecting complete chronological scenes. You can also inspect the built-in prompt and configure a **custom retrieval prompt**.
3. **Many sources, one tree.** Supports `.txt` (auto UTF-8 / GB18030), `.epub`, `.md`, SillyTavern worldbook `.json`, Character Card V2 `.json` with `character_book`, and single-file `.lorepack.json` bundles.
4. **LLM indexing with checkpoint resume & normalized tone tags.** Focuses parallel LLM calls on concrete scene event titles and detail summaries while arcs auto-aggregate `characters` and `key_items` (no mandatory prose arc summaries; 100% backward-compatible with existing corpora that include `description`), resolves pronouns to names, builds the alias table (`aliases`) and glossary (`glossary`), and enforces 6 canonical tone tags with automatic UI collapsing for legacy corpora. Progress is saved continuously so you can pause and resume.
5. **Alias-aware full-text search.** Searching any name expands to all of that character's aliases; millions of characters usually finish in under 15 ms. Scenes where a character speaks without being credited in the TOC are flagged `[CAMEO]`.
6. **Living Librarian Notebook (Loria).** Stores verified scene pointers, macro arc pointers, and exponentially decaying co-access links locally (zero embeddings, strictly `maxOrder`-gated). Manage, lock, search, and jump straight to source scenes from the workbench.
7. **Spoiler gate (`maxOrder`).** Once set, the TOC, search, fast retrieval, reads, and librarian notebook never return later chapters; timeless lore with no chapter order is unaffected.
8. **Session recall.** If your database-style memory extension appends a `# 记忆召回` block (`id(summary)` items) to your message, the retrieval model uses it to resolve references, but does not search the original work for events that only happened in this session.
9. **Shareable packs & Workshop (`.lorepack.json` / `.loreindex.json`).** Export a complete `.lorepack.json`, or a lightweight text-free **index-only `.loreindex.json`**—pull from the built-in **Workshop (`工坊`)** or import locally alongside your own `.txt` / `.md` / `.epub` source file to anchor-stitch the full corpus without paying to rebuild the index.

---

## Workbench Preview

| Light theme · **Paper (`素笺`)** (dossier & retrieval trace) | Dark theme · **Studio Dark (`曜夜`)** (alias grep & text highlight) |
| :---: | :---: |
| ![LoreCodex Paper Theme Preview](./docs/preview-paper.png) | ![LoreCodex Studio Dark Theme Preview](./docs/preview-studio-dark.png) |

---

## How retrieval works

Before each reply (via SillyTavern's `generate_interceptor`, after the user message is saved and before the prompt is assembled), LoreCodex feeds your current message, recent turns, and optional session recall into the retrieval engine while enforcing the `maxOrder` spoiler gate throughout:

### 1. Multi-turn tree navigation (`agent`, default)

```text
Your message + recent N turns (+ optional session recall)
   │
   ▼  First decide: does this turn need source text? Pure small talk skips injection
   │
   ├──► Level 0 / 1: `list_series` for volume overviews, `list_story_arcs` for arc lists
   │       plus `grep_scenes` (alias full-text search), `get_character_timeline` (full chronology),
   │       and on-demand `crossfire_search` (fast cross-arc lookup)
   │
   ├──► Level 2: `get_arc_scenes` to inspect scene summaries inside candidate arcs
   │
   └──► Level 3: `read_scene` to read source text (up to 10 scenes per call)
           only scenes actually read can be selected; spoiler gate enforced throughout
   │
   ▼  Inject into the main model: brief guide + complete chronological source scenes
```

The tool set is close to how a coding agent (such as Claude Code) navigates a codebase: check the structure, grep, read files, and only act on what was read. The difference is that retrieval can run on every turn, so the model first decides whether looking anything up is necessary.

### 2. Zero-vector fast engine (`low-cost` / `crossfire_search` backend)

For multi-million-character corpora or low-RPM / non-tool-calling relays, the fast engine requires **zero pre-built embeddings** and removes the lossy legacy Hybrid (`Rerank Top-48 → 4D Decision`) cascade. `auto` defaults to pure long-context **Decision parallel scanning** (failing over automatically to `Chunked Rerank` → local `BM25F + Grep` on 429 or when no Decision key is configured):

```text
User query + alias expansion + millisecond full-text Grep / Librarian Notebook hits
   │
   ├──► Deterministic hard-pruning (when `characters` / `arc_ids` are provided)
   │      • Filters directly to matching scenes via alias table or arc IDs, bypassing lossy funneling
   │        to run parallel Decision full-scene scans directly
   │      • Reports coverage transparency (scanned vs omitted scope) to prevent premature stopping
   │
   ├──► Unscoped corpus parallel scan (multi-key round-robin)
   │      • Pure Decision: cheap long-context models evaluate pooled candidate scenes in parallel
   │      • Failover chain: falls back seamlessly to Chunked Rerank or local BM25F + alias Grep on 429
   │
   ▼  Single Chat turn final selection → injects complete chronological source scenes
```

---

## Quick Start (SillyTavern & TauriTavern)

> [!WARNING]
> **Keep 本卡 Wiki (Card Wiki) and 世界书智能感知 (LoreSense) off for now.** Card Wiki can duplicate character details already supplied by the original worldbook. LoreSense may miss entries the author intended to trigger by keyword. Keep the original worldbook active. Source retrieval and character profiles work independently of both options.

Runs purely in the browser by default—no backend process required on desktop or mobile TauriTavern.

1. **Install the extension**: In SillyTavern or TauriTavern, open **Extensions → Install Extension** and paste:
   ```text
   https://github.com/lena13144/lorecodex
   ```
2. **Open the panel**: Expand **LoreCodex 典籍检索** in the sidebar. It comes with a sample corpus preloaded, light/dark themes, enable switch, corpus selector with character binding, an **LLM Index Progress Bar**, last-retrieval summary, and **打开 LoreCodex 大面板** (or run `/loreui`).
3. **Configure a model and import text**:
   - In the SillyTavern workbench, **模型 → 跨域请求（CORS）** offers automatic fallback on network errors (default), always proxy, or direct only. Fetching models previews your selection. Save to apply it in this browser for this Tavern origin. Proxying shares API keys and request bodies with the Tavern server. Only enable `enableCorsProxy: true` on a trusted server and restart it.
   - Click **去配置** (or **模型** in the workbench) and enter any OpenAI-compatible **API Base URL**, **API Key**, and model (leave `Max Tokens` blank to use the model's native limit).
   - Click **导入** to load `.txt` / `.epub` / `.md` novels or `.json` worldbooks/cards. LoreCodex runs a free offline split and shows a structure preflight report first; once it looks right, start LLM directory building with IndexedDB checkpoint resume.
   - Use **书库管理** to check LLM coverage, export `.lorepack.json`, or delete corpora, and **酒馆设置** to configure the spoiler gate and POV.

---

## Card-specific character profiles (v4.1.0)

In a solo chat, open a saved, fully unlocked character in the original character library and choose **本卡适配**. Preview and select a few saved Wiki pages, character card fields or bound worldbook entries. Generating a draft sends the name, original profile and selected material to your configured retrieval model. Review the proposed identity and relationships, then save to enable. You can also write the profile manually using two or more distinct Markdown level-two headings.

The approved profile is available to multi-turn retrieval across chats with the same card and corpus. It stays separate from the shared original and the author's worldbook. Leave automatic Wiki reading and LoreSense off. Use **停用并保留** to disable an adaptation separately.

## Release Packages & Agent Integrations (DeepSeek Harness / MCP / Skill)

[**GitHub Releases**](https://github.com/lena13144/lorecodex/releases) provides **4 standalone packages** so you only download what you need:

1. **`lorecodex-sillytavern-tauritavern-extension-v4.2.0.zip`** — Frontend extension for SillyTavern & TauriTavern (mobile/desktop): sidebar card, IndexedDB / `st-files` dual-storage engine, pure Agentic Search & zero-vector Decision fast engine (scene-level `±1` `characters`/`arc_ids` hard-pruning, automatic multi-key sharding, character timeline), Workshop & `.loreindex.json` anchor stitching, custom retrieval prompt, embedded workbench UI, in-browser TXT/GB18030/EPUB/JSON builders, LLM directory upgrader, and `demo-chronicles.lorepack.json`.
2. **`lorecodex-cloud-builder-kit-v4.2.0.zip`** — Zero-dependency Python scripts (`build_novel.py`, `build_lore.py`, `slice_batches.py`, `pack_lorepack.py`) plus `AGENT_INSTRUCTIONS.md`. Upload alongside your novel to a cloud AI task (Gemini / Claude / Grok / Qoder / WorkBuddy, etc.) to produce a `.lorepack.json` without an external API key.
3. **`lorecodex-agent-dsh-mcp-plugin-v4.2.0.zip`** — Agent-only bundle containing the **DeepSeek Harness (`@deepseek-ai/dsh` / Cordis)** plugin (`src/dsh_plugin.js` + `cordis.patch.yml`), zero-dependency **MCP stdio server** (`src/mcp_server.js`), and **Agent Skill** (`skills/lorecodex/SKILL.md`), exposing 9 tools (`lorecodex_list_corpora`, `lorecodex_list_series`, `lorecodex_list_arcs`, `lorecodex_expand_arc`, `lorecodex_grep_scenes`, `lorecodex_read_scenes`, `lorecodex_build_corpus`, `lorecodex_update_index_meta`, and `lorecodex_ask_agent`).
4. **`lorecodex-full-server-workbench-v4.2.0.zip`** — Full package with the optional Node HTTP server (`src/server.js`, also useful for bypassing browser CORS on custom API relays), Python CLI builders (`builders/`, with web/MediaWiki noise stripping and `--h1-is-volume` / `--strip-block` / `--allow-noisy`), standalone workbench UI, SillyTavern extension, and agent integrations.

```bash
# Install directly into DeepSeek Harness (dsh)
dsh plugin --profile web add "github:lena13144/lorecodex"
```

---

## Character Wiki (source checkout)

**We recommend leaving Card Wiki and LoreSense off.** The import instructions below are for users maintaining existing Wiki pages.

Use the standalone WebUI to build and browse corpora. The in-chat workspace has searchable directories for shared profiles and card pages, plus four memory notes per chat. Review the rendered role card under 扮演卡, edit its Markdown and switch to 原著证据 without losing edits. 查看原幕 opens the source scene and highlights the quote. The latest cited scene gates the whole profile. Editing the card preserves its evidence.

In a single-character Tavern chat, open **LoreCodex → 高级选项 → 本卡 Wiki → 打开 Wiki**, import a `.wiki.json` pack, card entry or Markdown page, enable reading and save. Packs add pages without replacing local edits. Conflicting IDs cancel the entire import. The multi-turn retrieval agent sees the visible page directory, calls `read_wiki` on demand, and selects previously read pages for the writing model. Explicit names also trigger the matching 扮演速记 section or, when absent, an approved visible role card, even when the agent skips retrieval. Optional edit suggestions require review. Pages are local to the character and corpus. Server mode sends the current Wiki to your configured LoreCodex server. Group chats and single-pass mode do not use this feature.

The cast directory works before the first profile is saved. Search by name or alias and open a character to inspect up to 60 matching scenes within the current spoiler limit. In multi-turn mode, enable 允许 Agent 读取图鉴 to check explicitly named characters per turn. The agent receives available profile IDs, matching card-page IDs and normally up to 720 characters of visible source text per missing profile. For a short single-character entrance, the agent prioritizes approved sections or reads up to three 900-character source windows. It uses at most two model rounds and one output scene. This adds input tokens without an extra model request. Research starts only when requested. Server installations need the matching `/tree-characters` endpoint.

**原作人物图鉴** stores original character profiles separately by corpus ID. Enter a name, pick a research mode (`首次建档`, `增量维护`, or `深度研究`) with turn/token/time/cost budgets, and run background checkpointed research without the current chat or card (continues when the dialog closes, with pause/stop/resume), or import a `.canon.json` file. Review each citation and approve to share the profile across cards using that corpus; long dossiers split automatically into multiple read-on-demand pages. When enabled, the agent can also propose a profile during regular retrieval. Verified proposals persist in the local review queue until accepted or dismissed. The agent cannot use pending drafts. Review speaker attribution and chronology before approving. Each profile needs evidence for both identity and personal memories. The agent rechecks quotations and progress limits before reuse. A matching quote alone cannot establish who spoke or knew something. Server mode sends the archive to your configured server.

Use **人物模板** or unique Markdown `##` headings for section reads. A proposed change to a structured page must target a single section the agent has read. Locking prevents edit proposals and leaves the section readable. Use separate progress-gated pages for spoilers.

If you already use a memory extension, leave **本局记忆** off (the default). The agent can use `AM1234(summary)` hints from a `# 记忆召回` block in the latest raw user message. That marker or a `<recall>` tag pauses built-in memory for the turn, even with bare IDs. A loaded and enabled Decision Memory plugin also takes precedence. Card imports skip common AM-coded and TavernDB entries. Other formats may go undetected. LoreCodex never writes back to the external plugin.

For chats without another memory plugin, enable **本局记忆** per chat. The retrieval agent can store one exact quote per turn from the previous assistant reply or current user message. Four slots track state, commitments, facts and changes in knowledge. Quotes include the speaker and message position. Edits invalidate affected quotes. Up to 100 updates are retained for rollback. These turns skip corpus run history and librarian writes. Server mode sends prior excerpts to the configured server.

### Optional external editing

Use the MCP or dsh integration to maintain local Markdown drafts without building a corpus. Try the [sample card](examples/wiki/lan.json). Preview a JSON or PNG card or ST worldbook with `lorecodex_wiki_import`, then repeat with its `import_token`. Use a separate `source_id` per book. Read the index and individual sources with `lorecodex_wiki_read`. Save a page with `lorecodex_wiki_edit` using the latest Wiki revision and all source references. Reimport flags stale pages without rewriting them. Open `corpora/.wikis/<wiki_id>/index.md` to browse the drafts. The tools leave the original card and chat prompts unchanged.

## Verification

```bash
# Offline test suite (no API key required)
npm test

# Build the 4 release packages under dist/releases/
npm run build:releases
```

---

## From Vector RAG to Pure Tree Search—and Back to Pure Agentic Search

This project did not start out trying to be vectorless or serverless. It started as a textbook vector RAG pipeline, and took almost every detour along the way:

1. **Stage 1: A textbook vector RAG setup.**  
   Facing millions of characters of game scripts and novels, fixed-size chunking, embeddings, a vector index, and a reranker felt like the obvious choice. Once we actually used it in roleplay, the cracks showed fast: complete scenes and dialogue turns got sliced in half; nicknames, uncredited cameos, and cross-volume arcs tripped up similarity search; and just to hold the vectors and run reranking, everyone had to keep a local backend server running.
2. **Stage 2: Add a TOC tree, keep vectors as a fallback.**  
   Inspired by PageIndex, we added an LLM-built three-level TOC, an alias table, and in-memory alias search—but kept the vector tool around just in case. After running it for a while, we checked the retrieval logs and had to laugh: once the tree and alias search were there, the model did not touch the vector tool in 99.9% of retrievals. The heaviest part of the stack was sitting completely idle.
3. **Stage 3: Drop vectors, then realize the backend isn't needed either.**  
   The moment we deleted the vector layer, it clicked: everything left (`tree_index.json`, `tree_texts.json`, alias search, multi-turn tool calls) was just JSON and string operations. There was no real reason to make desktop and mobile users keep a `127.0.0.1:5240` server alive for that. So we moved the whole pipeline—building (GB18030 decoding, `.epub` extraction, parallel LLM indexing with checkpoints), search, retrieval agent, and workbench—straight into the browser on IndexedDB. Along the way we also removed the early guardrails we had put on the model: no hardcoded `max_tokens`, no disabled thinking, parallel first-turn tool calls, and batched `read_scene`. Give the model a clean table of contents and a fast search tool, and let it look things up itself.
4. **Stage 4 (v3.2): We never opposed vectors—only losing the source text.**  
   After months on multi-million-character corpora, two real needs surfaced: low-RPM or non-tool-calling relays needed a fast single-turn mode, while multi-turn agents occasionally spent extra turns guessing literal keywords for fuzzy or paraphrased memories—yet blindly injecting Turn-0 vectors caused anchoring noise.  
   So we settled on a clean division of labor: **keep the narrative TOC tree and lossless full scenes as the backbone, and bring back vectors and reranking strictly as optional lenses**. Compact Int8 TOC vectors (never chunking source text), Domain-Trie BM25F, full-text grep snippets, and optional full-body Cross-Encoder Rerank now power Cross-Fire 2.0—driving tool-free single-turn `low-cost` mode (~90% fewer tokens) and serving as an on-demand `crossfire_search` tool for `agent` mode without Turn-0 noise. By now, LoreCodex has grown into a dedicated **lossless source-text memory database and retrieval agent** for long-form roleplay: summaries and guides for orientation, and verbatim original scenes whenever it counts.
5. **Stage 5 (v3.3): Removing the vector layer completely—zero-vector Decision engines, character timelines & Workshop.**  
   Running v3.2's TOC vectors in the wild exposed two more practical frictions: switching embedding providers or adding chapters still forced users to re-embed, and asking for a character's full multi-year biography inevitably dropped scattered side-story appearances under any Top-K cutoff.  
   So v3.3 **removed the entire Embedding & Int8 vector layer** and made the fast path genuinely zero-vector: a multi-key pooled two-shot **`Gemini Decision` funnel** (arc-level screening + grep-guaranteed scene scoring) and a **zero-vector Chunked Rerank** engine with automatic 429 failover—import a corpus and fast retrieval works immediately. Alongside it, we added a **100%-coverage Character Timeline** (zero slicing, alias-expanded across eras), the **Workshop & text-free `.loreindex.json` anchor stitching** (share indexes without distributing copyrighted text), **custom retrieval prompts with built-in prompt preview**, and lone UTF-16 surrogate sanitization.
6. **Stage 6 (v4.0): The Bitter Lesson—returning to pure Agentic Search.**  
   Benchmarking the engine end-to-end on an 11.29M-character multi-volume corpus (365 arcs / 2,980 scenes) delivered a clear Bitter Lesson: several hand-tuned multi-stage heuristics were doing more harm than good.
   - **Removing the Hybrid (`Rerank Top-48 → 4D Decision`) cascade**: long-context T0 Decision models (`subq-snap-1.3`, `drex-max-v1.2`, etc.) scanning scenes directly outperformed Rerank pre-filtering followed by 4D re-scoring. The Hybrid cascade is removed from the main engine, and `auto` now defaults to pure Decision (legacy `hybrid` configs transparently fall back to `decision`, or `chunked-rerank` if no Decision key is set).
   - **Dropping mandatory PageIndex-style prose arc summaries (`arc.description`)**: prose arc summaries caused lossy funneling during Shot 1 (compressing away concrete subplot details) and contributed 0% to macro timeline queries. Builders now focus LLM effort on concrete scene event titles and details, while arcs auto-aggregate `characters` and `key_items` (while remaining 100% backward-compatible with existing packs that have `description`).
   - **Converging on pure Agentic Search**: flat, high-quality scenes + millisecond deterministic in-RAM tools (`get_character_timeline`, `grep_scenes`, scene-level `±1` `characters`/`arc_ids` hard-pruning) + natural-language parallel Decision full-scene scans (with automatic multi-key sharding and transient network retry) + anti-early-stop coverage transparency. Less hand-crafted scaffolding, cleaner scene data, and faster deterministic tools let the model do the reasoning.

## Inspiration & Acknowledgements

- **[PageIndex by VectifyAI](https://github.com/VectifyAI/PageIndex)**: LoreCodex's core idea comes from PageIndex — let a reasoning model navigate a hierarchical TOC instead of relying on vector chunks. LoreCodex is an independent implementation extended for long-form fiction, game scripts, and roleplay: a volume / arc / scene narrative tree, alias expansion, a spoiler gate, and the rule that cited scenes must have been read in full.
- **[shujuku by AlbusKen](https://github.com/AlbusKen/shujuku)**: thanks for the SillyTavern database plugin's cross-fire mode engineering practices—specifically feeding full source text (rather than short summaries) to Cross-Encoder Rerank, preserving chronological order on output, and keeping third-party rerank requests free of host CSRF headers.
- **Agentic search in coding agents** (e.g. Claude Code): the retrieval tools (browse the tree, grep, read the source, cite only what was read) borrow from how coding agents find code.
- **[SillyTavern](https://github.com/SillyTavern/SillyTavern)** & **[TauriTavern](https://github.com/Darkatse/TauriTavern)**: thanks to the open-source roleplay frontend community.
- **[DeepSeek Harness (`@deepseek-ai/dsh`)](https://github.com/deepseek-ai/deepseek-harness)**: thanks for the Cordis-based modular agent harness architecture.

---

## License

Released under the [MIT License](./LICENSE).
