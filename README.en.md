# LoreCodex (`st-tree-lore`)

[![CI](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml/badge.svg)](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml)
![Pure Frontend & Node >= 18](https://img.shields.io/badge/Runtime-Browser%20IndexedDB%20%7C%20Node%20%3E%3D18-339933?style=flat-square)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-0ea5e9?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)

**Let characters consult the original work during roleplay: organize a full novel or game script as a table of contents, and before each reply a retrieval agent (the Librarian) looks up the verbatim source scenes and hands them—along with a reading guide—to your main model.**

> "A person does not have to be actively reminiscing for the past to shape the way they speak right now. ... We gave the Librarian the freedom to turn the pages. The book still lies open in front of you."

[简体中文说明](./README.md)

---

## Why LoreCodex

In fan fiction and long-running roleplay, the hardest part is helping characters remember **what happened in the original work and who said what under what circumstances**:

- **Hand-written worldbooks** are great for static lore, but hundreds of plot scenes, shifting relationships across eras, and the exact cadence of dialogue are nearly impossible to reduce to keyword-triggered entries by hand.
- **Vector chunk retrieval** finds passages with similar wording, but slices complete scenes in half; when faced with nicknames, codenames, uncredited cameos, cross-volume callbacks, or an empty sugar tin that only becomes relevant because a cup of cold black coffee is on the table, fixed Top-K chunks fall short.
- **Stuffing in a plot synopsis** seems convenient, but discards the original voice and small details the moment the index is built.

LoreCodex takes a **relentlessly lossless approach that leaves selection to the moment of encounter**:

1. **Keep the verbatim source text; treat every index as a clue to find it**
   The work is organized into `volume → arc → scene` with the full source text intact. Scene summaries, character timelines, alias tables, and character dossiers exist to help the Librarian locate the original scenes—indexes can be rebuilt and models can be swapped, as long as the text is still there for tomorrow's reading.
2. **How much is read, how much is brought back, and how much gets written are three separate questions**
   Before each reply, the Librarian (retrieval agent) browses the table of contents, greps by alias, and follows character timelines to verify its hunches. It can read many scenes, distill cross-era connections into a brief reading guide, pass the most relevant verbatim scenes to the writing model, or read a scene and decide not to use it. **Only scenes whose full text has actually been read can be selected.**
3. **Help the reader know her without freezing her in place**
   Original character dossiers (`原作人物图鉴`) answer *"Who was she originally, and what did she live through?"* Every statement is backed by a scene ID and a verbatim quote you can open and inspect in context. When a character enters a new setting or alternate timeline, **Per-Card Adaptation (`本卡适配`)** lets you review and tailor how her past carries into the present without turning a summary line into a rigid rule.
4. **Leave the right to read and choose with you**
   Every search term tried, dead end ruled out, scene opened, and millisecond spent is laid out in the retrieval trace. While waiting for the main model to reply, you can open any scene in the trace and read the original story yourself; if you disagree with the Librarian's selection, you can pick scenes directly from retrieval history or the dossier for the next reply.

### How It Compares

| Dimension | Traditional Worldbook | Vector Chunk RAG | LoreCodex |
| :--- | :--- | :--- | :--- |
| **Source foundation** | Hand-written lore entries | Short text fragments | Complete original work (`volume → arc → scene`) |
| **How material is found** | Literal keyword triggers | Semantic similarity Top-K | Librarian navigates TOC, timelines, and alias grep to verify source text |
| **What reaches the main model** | Triggered entry text | Sliced chunks | Reading guide + complete verbatim scenes (chronologically ordered) |
| **Nicknames, codenames & cameos** | Manual trigger maintenance | Often missed or confused | Automatic alias expansion; uncredited appearances flagged `[CAMEO]` |
| **Spoiler control** | None | None | Visibility locked to chapter progress `maxOrder` across TOC, search, dossiers & notebook |
| **Human agency** | Black-box triggers | Black-box recall | Full retrieval trace, one-click source reading, and manual scene picking for the next turn |

**Costs & boundaries, stated plainly:** every turn that needs verification calls the retrieval model (pure small talk skips retrieval automatically). Multi-turn tree search (`agent`) typically makes 2–4 tool round-trips; if your API has strict RPM limits, lacks Function Calling, or needs fast single-pass recall, switch to **Low-Cost Single-Turn Mode (`low-cost`)** (pure zero-vector: parallel long-context Decision full-scene scanning with automatic failover to Chunked Rerank or local BM25F + alias grep, followed by 1 Chat turn). Building the TOC is a one-time LLM cost (or free with `cloud-builder-kit` on web AIs, or by pairing a shared `.loreindex.json` from the Workshop with your local novel file). LoreCodex is built for **long-form works where lived history and original phrasing matter**; for short original cards, a native worldbook is all you need.

---

## Workbench Preview

| Light theme · **Paper (`素笺`)** (reading dossier & retrieval trace) | Dark theme · **Studio Dark (`曜夜`)** (alias grep & text highlight) |
| :---: | :---: |
| ![LoreCodex Paper Theme Preview](./docs/preview-paper.png) | ![LoreCodex Studio Dark Theme Preview](./docs/preview-studio-dark.png) |

---

## Quick Start (SillyTavern & TauriTavern)

LoreCodex bundles a pure-frontend engine (`browser_engine.js`) and workbench UI. Once installed in desktop browsers or mobile TauriTavern, it runs out of the box with **no Node.js, Python, or Termux backend required**.

### 1. Install the Extension
1. Open **Extensions → Install Extension** in SillyTavern or TauriTavern;
2. Paste the repository URL and confirm:
   ```text
   https://github.com/lena13144/lorecodex
   ```
3. Refresh the page and expand **LoreCodex 树形典籍检索** in the right sidebar (or run `/loreui` anytime to open the embedded workbench). A built-in sample corpus is preloaded so you can try it right away.

### 2. Configure the Retrieval Model
1. Click **去配置** in the sidebar, or **模型** in the top-right corner of the workbench;
2. Enter any OpenAI-compatible **API Base URL** and **API Key** (DeepSeek, Gemini, OpenRouter, SiliconFlow, etc.), click **拉取模型** to fetch the model list, and save (leave `Max Tokens` blank to use the model's native limit).
3. **CORS Request Mode (`跨域请求`)**: defaults to **Auto Fallback (`自动回退`)**—tries a direct browser request first and falls back to SillyTavern's proxy on network/CORS errors. You can also switch to **Always Proxy** or **Direct Only** under `模型 → 跨域请求`. Using the Tavern proxy requires `enableCorsProxy: true` in a trusted server's `config.yaml`.

### 3. Import the Work & Build the Table of Contents
Click **导入** in the workbench top bar (or open **书库管理**):
1. **Load a ready-made pack**: select a `.lorepack.json` to load immediately; or take a lightweight text-free `.loreindex.json` from the **Workshop (`工坊`)** and pair it with your local `.txt` / `.md` / `.epub` file for automatic anchor stitching without spending API tokens.
2. **Build from source text**: select `.txt` (auto UTF-8 / GB18030), `.epub`, `.md`, worldbook `.json`, or V2 character card `.json`. LoreCodex first runs a free offline split and displays a **structure preflight report** (volumes, chapters, word counts, and samples). Once verified, click **开始 LLM 建立目录** (with live checkpoint resume and per-volume building).

### 4. Start Roleplaying (Recommended Daily Setup)

Keep the top **启用** toggle on in the sidebar, select your corpus, and set your **spoiler limit (`防剧透上限`)** and **character binding (`绑角色`)**.

> [!TIP]
> **Keep the path simple: for everyday roleplay, you only need source corpus retrieval and (optionally) Original Character Dossiers (`原作人物图鉴`).**
> Experimental features under **Advanced Options (`高级选项`)**—**Card Wiki (`本卡 Wiki`)**, **Session Memory Notes (`本局记忆便签`)**, and **LoreSense (`世界书智能感知`)**—are off by default and not recommended for daily use. Let SillyTavern's native worldbook handle card lore, and let dedicated memory extensions handle session history (LoreCodex automatically reads `# 记忆召回` blocks to resolve references without conflict).
>
> If you previously turned on any of those experimental toggles and want to return to clean source lookup while keeping your saved data:
> - **Card Wiki**: `高级选项 → 本卡 Wiki → 打开 Wiki → 读取与改稿权限` → uncheck `允许多轮 Agent 读取本卡 Wiki` and save;
> - **Session Notes**: `高级选项 → 本局记忆便签 → 查看便签` → click `停用并保留摘录`;
> - **LoreSense**: `高级选项 → 世界书智能感知` → turn off `启用`.

---

## Reading the Retrieval Trace, Timings & Picking Scenes

LoreCodex never hides what the Librarian is doing behind a black box:

- **Read the original work through the trace**: expand **上次检索** in the sidebar or open the dossier in the workbench to see every query the Librarian ran, which hypotheses missed, which scenes it opened, and the reading guide it wrote. Click any scene to read the full source text—even scenes the Librarian read but decided not to hand to the main model.
- **Pick scenes from history for the next reply**: if you want the next reply to draw on a specific scene, expand **从历史记录选原文** in the sidebar (or check **下次回复参考这段** while reading a dossier in the workbench). Selected scenes are loaded within your current spoiler limit on the next generation and cleared automatically afterward.
- **Inspect retrieval timings**: expand **上次检索 → 耗时明细** (or **检索耗时明细** in workbench history) to see the exact breakdown for corpus loading, lexical/alias search, and each model request (including time-to-first-stream-chunk and cache hits).

---

## Original Character Dossiers & Per-Card Adaptation

Beyond turn-by-turn scene lookup, you can build citation-backed dossiers for characters in the corpus or adapt canon characters to a new fan-card setting.

### 1. Cast Directory & Source-Backed Dossiers
Open **原作人物图鉴** (`Original Character Dossiers`), search any name or alias to inspect the character's cross-volume timeline, and view or build their **Canon Dossier**:
- **Citation-backed & verifiable**: each dossier separates `身份与来历` (Identity & Origins), `原初记忆` (Formative Memories), and `口吻与称呼` (Voice & Address) alongside a distilled role card. Switch to **原著证据** (`Source Evidence`) to verify the scene ID and verbatim quote behind every claim, or click **查看原幕** to open the full scene with the quote highlighted. If your current spoiler limit is earlier than a dossier's latest evidence, the dossier locks automatically.
- **Background character research**: under **人物研究与导入**, enter a character name and optional turn/token/time/cost budgets to run checkpointed background research across the source text (supports pause, resume, and `.canon.json` import). Dossiers are only exposed to the retrieval agent after you review and approve them.
- **On-the-fly lookup**: when **允许 Agent 读取图鉴** is enabled and a named character has no saved dossier yet, the engine fetches matching source windows for the current turn and places any verified draft into the **待审** (`Pending Review`) queue for later inspection.

### 2. Adapting Canon Characters to a Fan Card (`本卡适配`)
For brief cameos, direct source lookup is enough. When a canon character takes on a recurring role in a new setting or alternate timeline, use **Per-Card Adaptation (`本卡适配`)**:
1. Select an unlocked character in **原作人物图鉴** and click **本卡适配**;
2. Optionally select setting entries or peer character examples from the current card or worldbook, then click **生成适配草稿** (or write/edit the Markdown sections directly);
3. Review the voice, local role, and relationship boundaries, then click **审核通过，保存并启用**—neither the shared canon dossier nor the author's original worldbook is modified.
4. **Optional: Sync to a native SillyTavern worldbook**. Click **同步到酒馆世界书** to write the approved adaptation into a dedicated auxiliary worldbook (`LoreCodex - <Card Name>`) bound to the current card so SillyTavern triggers it natively by keyword (LoreCodex automatically skips duplicate injection for synced characters; click **撤回同步** anytime to revert). See [docs/NATIVE-LOREBOOK-SYNC.md](./docs/NATIVE-LOREBOOK-SYNC.md).

---

## How Retrieval Works

Before each reply (via SillyTavern's `generate_interceptor`), LoreCodex runs your chosen retrieval mode under the `maxOrder` spoiler gate:

### 1. Multi-Turn Tree Search (`agent`, default)

```text
Current message + recent N turns (+ optional external # 记忆召回 hints)
   │
   ▼  First decide: does this turn need source text? Pure small talk skips retrieval
   │
   ├──► Find clues: `list_series` (volumes), `list_story_arcs` (arcs),
   │                `grep_scenes` (millisecond alias & [CAMEO] full-text search),
   │                `get_character_timeline` (100%-coverage cross-era chronology),
   │                `crossfire_search` (on-demand fast cross-arc scan) & Librarian Notebook
   │
   ├──► Inspect summaries: `get_arc_scenes` expands candidate arcs
   │
   └──► Read verbatim text: `read_scene` loads full scenes (up to 10 per call)
   │        only scenes actually read in full can be selected; spoiler-gated throughout
   │
   ▼  Inject into the main model: reading guide + complete chronological source scenes
```

### 2. Zero-Vector Fast Engine (`low-cost` single-turn / `crossfire_search` backend)

For low-RPM APIs, relays without Function Calling, or rapid full-corpus scans, the fast engine requires **zero pre-built embeddings**:
- **Deterministic hard-pruning**: when `characters` or `arc_ids` are specified, it filters directly to matching scenes with `±1` neighbor continuity and reports scanned vs. remaining coverage so the agent never stops blindly.
- **Parallel full-corpus scan & failover**: `auto` defaults to parallel long-context **Decision full-scene scanning** (with automatic multi-key pooling); if all keys hit 429 or no Decision key is configured, it fails over seamlessly to `Chunked Rerank` or local `BM25F + alias Grep`, followed by **1** Chat turn to select verbatim scenes.

### 3. Living Librarian Notebook (`Loria`) & Cross-Device Storage
- **Librarian Notebook**: after verified `read_scene` lookups, Loria records pointer-only notes and exponentially decaying co-access links locally (zero vectors, strictly spoiler-gated), letting follow-up turns jump straight to the source text.
- **Dual storage (`IndexedDB` / `st-files`)**: stores corpora and notes in browser `IndexedDB` by default, or switch to SillyTavern's `/api/files` backend (`st-files`) in **酒馆设置** for desktop-to-mobile sync (with optimistic revision locking, auto-merge, and rolling backups; API keys always stay in local browser storage).

### 4. Slash Commands
- `/loreui` — Open the embedded workbench
- `/lorecodex [on|off]` — Toggle LoreCodex retrieval
- `/lorecorpus <corpus_id>` — Switch active corpus
- `/loreorder <n|off>` — Set or clear the spoiler chapter limit
- `/lorepov <character>` — Set active POV (scenes where the POV character is absent are marked as background/hearsay)

---

## Release Packages & Agent Integrations (`dsh` / MCP / CLI)

[**GitHub Releases**](https://github.com/lena13144/lorecodex/releases) provides **4 standalone packages**:

| Package | Target Use Case | Contents |
| :--- | :--- | :--- |
| `lorecodex-sillytavern-tauritavern-extension-v4.3.0.zip` | SillyTavern & TauriTavern users (no backend) | `st-tree-lore` extension, `IndexedDB` / `st-files` frontend engine, embedded workbench UI, in-browser builders & sample corpus |
| `lorecodex-cloud-builder-kit-v4.3.0.zip` | Build corpora with cloud web AIs (Gemini / Claude / Grok, etc.) | Zero-dependency Python split/pack scripts & `AGENT_INSTRUCTIONS.md` to generate `.lorepack.json` without an external API key |
| `lorecodex-agent-dsh-mcp-plugin-v4.3.0.zip` | AI Agents (DeepSeek Harness `dsh` / Claude Code / Cursor / Antigravity) | Cordis (`dsh`) plugin, MCP stdio server, Agent Skill & core tree engine |
| `lorecodex-full-server-workbench-v4.3.0.zip` | Standalone desktop workbench / local CLI building | Node HTTP server (`127.0.0.1:5240`), standalone Web UI, Python CLI builders, ST extension & Agent plugins |

### Using with DeepSeek Harness (`dsh`), MCP & CLI

```bash
# Install into DeepSeek Harness (dsh)
dsh plugin --profile web add "github:lena13144/lorecodex"
```

```json
// Claude Code / Antigravity / Cursor MCP config
{
  "mcpServers": {
    "lorecodex": {
      "command": "node",
      "args": ["/path/to/lorecodex/src/mcp_server.js"]
    }
  }
}
```

Exposed tools:
- **TOC & source lookup (6)**: `lorecodex_list_corpora`, `lorecodex_list_series`, `lorecodex_list_arcs`, `lorecodex_expand_arc`, `lorecodex_grep_scenes`, `lorecodex_read_scenes`.
- **Timeline, fast scan & notebook (3)**: `lorecodex_character_timeline`, `lorecodex_crossfire_search`, `lorecodex_librarian_memory`.
- **Corpus build & keyless metadata writeback (2)**: `lorecodex_build_corpus`, `lorecodex_update_index_meta`.
- **Sub-agent retrieval (1)**: `lorecodex_ask_agent`.
- **Local Markdown character Wiki tools (3, optional)**: `lorecodex_wiki_import`, `lorecodex_wiki_read`, `lorecodex_wiki_edit` for organizing local character cards (e.g. [examples/wiki/lan.json](./examples/wiki/lan.json)) into citation-tracked Markdown drafts under `corpora/.wikis/<wiki_id>/`.

```bash
# Optional standalone HTTP server & offline verification
node src/server.js
npm test
npm run build:releases
```

---

## Evolution & Acknowledgements

LoreCodex started as a textbook vector-chunk RAG pipeline. Testing across multi-million-character game scripts and novels taught us to subtract:

1. **From sliced chunks to complete scenes**: fixed-size chunking severed dialogue turns and missed nicknames, cameos, and cross-volume callbacks. Inspired by [PageIndex](https://github.com/VectifyAI/PageIndex), we switched to a `volume → arc → scene` narrative tree and an in-memory alias table.
2. **From a local backend server to pure-frontend zero-vector**: once the TOC tree, character timelines, and millisecond alias grep were in place, the retrieval model ignored the vector tool in 99.9% of runs. Deleting the vector layer let us move building, search, the Librarian agent, and the workbench straight into browser `IndexedDB`.
3. **Leaving selection to the moment of encounter (v4.x)**: end-to-end testing on an 11.29M-character corpus showed that lossy prose arc compression and multi-stage rerank funnels hurt recall more than they helped. We focused LLM effort on concrete scene summaries, citation-backed character dossiers, and the Librarian's own judgment at the moment of conversation.

**Acknowledgements:** [PageIndex (VectifyAI)](https://github.com/VectifyAI/PageIndex), [shujuku (AlbusKen)](https://github.com/AlbusKen/shujuku), agentic coding tools such as Claude Code, and the [SillyTavern](https://github.com/SillyTavern/SillyTavern), [TauriTavern](https://github.com/Darkatse/TauriTavern), and [DeepSeek Harness (`@deepseek-ai/dsh`)](https://github.com/deepseek-ai/deepseek-harness) communities.

---

## License

Released under the [MIT License](./LICENSE).
