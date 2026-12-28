**English** | [简体中文](./README.md)

# LoreCodex (`st-tree-lore`)

[![CI](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml/badge.svg)](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml)
![Pure Frontend & Node >= 18](https://img.shields.io/badge/Runtime-Browser%20IndexedDB%20%7C%20Node%20%3E%3D18-339933?style=flat-square)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-0ea5e9?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)

> **Without a past, how can anyone imagine a future?**

The first time I read a novel, I can hardly wait to find out what becomes of the people in it. The second time, there’s usually an afternoon I wish would go a little slower.

Imagine an afternoon like this.

Two people are squatting in the garden, deciding what to plant next year. She wants to grow gourds on a trellis. In that case, he says, they’ll have to move the clothesline a little to the west. They quarrel over the clothesline until it starts to rain, and then they both hurry to bring in the washing.

The first time, I turn the page without a thought. The second time, I know they won’t be together next year.

Only now do I see how much time they still have on this page.

**LoreCodex is for anyone who finishes a book and wants to stay a little longer.**

Import a novel or a script. Talk to a character, or try writing the scene where two people meet again years later. An AI we call the Librarian follows clues in the conversation back through the book. It sends selected scenes and a reading guide to the model writing the reply.

You can follow the Librarian’s trail and read the pages it opened. It might be looking for the day those two parted. You might stop along the way and spend a rainy afternoon in their company.

[Get started](#start) · [Download v4.3.0](https://github.com/lena13144/lorecodex/releases/tag/v4.3.0) · [Reuse a scene](#history)

### Which mode should I use?

| Your goal | Suggested mode |
|---|---|
| Follow a lead across chapters and decide what to read next | **Multi-turn tree search** (agent, default). Requires tool calls. |
| Use a model without tool calls or reduce chat requests | **Single-pass review** (low-cost). One chat turn selects scenes. Remote ranking and retries can add requests. |

The Librarian may call a model even when it ultimately skips retrieval. The number of turns, scene length and manual selections affect latency and cost.


## Workbench Preview

| Light theme · **Paper (`素笺`)** (reading dossier & retrieval trace) | Dark theme · **Studio Dark (`曜夜`)** (alias grep & text highlight) |
| :---: | :---: |
| ![LoreCodex Paper Theme Preview](./docs/preview-paper.png) | ![LoreCodex Studio Dark Theme Preview](./docs/preview-studio-dark.png) |

---

<a id="start"></a>

## Quick Start (SillyTavern & TauriTavern)

LoreCodex bundles a pure-frontend engine (`browser_engine.js`) and workbench UI. Once installed in desktop browsers or mobile TauriTavern, it runs out of the box with **no Node.js, Python, or Termux backend required**.

### 1. Install the Extension
1. Open **Extensions → Install Extension** in SillyTavern or TauriTavern;
2. Paste the repository URL and confirm:
   ```text
   https://github.com/lena13144/lorecodex
   ```
3. Refresh the page and expand **LoreCodex 树形典籍检索** in the right sidebar (or run `/loreui` anytime to open the embedded workbench). A built-in sample corpus is preloaded so you can try it right away.

### Which installation should regular players use?

- **SillyTavern / TauriTavern extension**: follow the steps above and install from the repository URL. This is the recommended option with the full extension UI.
- **Tavern Helper script**: download the [LoreCodex Tavern Helper JSON](https://github.com/lena13144/lorecodex/releases/download/v4.4.0/LoreCodex-v4.4.0-tavern-helper.json), import it in Tavern Helper's script library, enable the global script, and refresh the Tavern page. Use this option if you already manage your extensions through Tavern Helper scripts.

Enable only one of these two installation methods. Running the original extension and the Tavern Helper version together will perform duplicate retrieval and injection.

### For character-card authors

To bundle LoreCodex with a character card, avoid putting the full 1.5 MB script in the card. Add this line as the Tavern Helper script content:

```js
await import('https://cdn.jsdelivr.net/gh/lena13144/lorecodex@main/examples/lorecodex-tavern-helper-loader.js');
```

The stable loader downloads the versioned main script from GitHub Releases and hands it to the Tavern page. Card authors only need to embed this line, so a new LoreCodex release does not require republishing the character card. See [`docs/TAVERN-HELPER-CARD-AUTHOR.md`](./docs/TAVERN-HELPER-CARD-AUTHOR.md) for the full guide.

### 2. Configure the Retrieval Model
1. Click **去配置** in the sidebar, or **模型** in the top-right corner of the workbench;
2. Enter any OpenAI-compatible **API Base URL** and **API Key** (DeepSeek, Gemini, OpenRouter, SiliconFlow, etc.), click **拉取模型** to fetch the model list, and save (leave `Max Tokens` blank to use the model's native limit).
3. **CORS Request Mode (`跨域请求`)**: defaults to **Auto Fallback (`自动回退`)**—tries a direct browser request first and falls back to SillyTavern's proxy on network/CORS errors. You can also switch to **Always Proxy** or **Direct Only** under `模型 → 跨域请求`. Using the Tavern proxy requires `enableCorsProxy: true` in a trusted server's `config.yaml`.

### Configure the Decision API

**Low-cost Decision two-hop** requires a Decision API. It never silently falls back to BM25 or ordinary Chat. Open `模型 → 检索模式与零向量高速引擎` and fill in:

- **Decision API Keys**: one key per line, or multiple keys separated by commas;
- **Decision model**: for example `gemini-decision-1` or `subq-snap-1.3`;
- **Decision Endpoint**: leave blank for the default endpoint, or enter a compatible relay endpoint.

This mode performs one Crossfire retrieval flow. Decision first filters the relevant arcs, then scores candidate scenes, and the selected original text is injected directly. If the Decision API is unavailable, LoreCodex reports an error instead of silently using BM25, local-only retrieval, or ordinary Chat.

> **Privacy**　Remote models may receive chat and source text. The Tavern proxy also receives the request body and API key when forwarding a request. Select **仅浏览器直连** and save to prevent proxy fallback.

### 3. Import the Work & Build the Table of Contents
Click **导入** in the workbench top bar (or open **书库管理**):
1. **Load a ready-made pack**: select a `.lorepack.json` to load immediately; or take a lightweight text-free `.loreindex.json` from the **Workshop (`工坊`)** and pair it with your local `.txt` / `.md` / `.epub` file for automatic anchor stitching without spending API tokens.
2. **Build from source text**: select `.txt` (auto UTF-8 / GB18030), `.epub`, `.md`, worldbook `.json`, or V2 character card `.json`. LoreCodex first runs a free offline split and displays a **structure preflight report** (volumes, chapters, word counts, and samples). Once verified, click **开始 LLM 建立目录** (with live checkpoint resume and per-volume building).

### 4. Start Roleplaying (Recommended Daily Setup)

Keep the top **启用** toggle on in the sidebar, select your corpus, and set your **spoiler limit (`防剧透上限`)** and **character binding (`绑角色`)**.

For alternate storylines, open **手动时间线** in the sidebar, enter the first and last corpus order numbers (e.g. 1 and 3), then click **应用**. Both ends are included. The Librarian uses recent dialogue to find relevant background within this range and respects any earlier spoiler limit. Scenes inherit their arc's order if needed. Scenes with neither order are excluded.

The range stays fixed for this chat and corpus until you change it or click **解除**. Applying or clearing it resets pending reuse and manually queued scenes. Native Tavern worldbooks remain under Tavern's control. If you use an external LoreCodex server, update it alongside the extension.

**Try the demo.** Select 《苍穹残响·灰烬星港编年史》 and allow chapter one. Ask “Who said 欢迎回到泥潭 to Zero-7 at the spaceport?” Open **上次检索** in the sidebar and check the scene with Su Li (苏璃) by the ship’s gangway.

> [!TIP]
> **Keep the path simple: for everyday roleplay, you only need source corpus retrieval and (optionally) Original Character Dossiers (`原作人物图鉴`).**
> Keep the card’s original worldbook active. You can leave Card Wiki, chat notes and LoreSense off. The Librarian can use a # 记忆召回 block from a memory extension to resolve references.
>
> If you previously turned on any of those experimental toggles and want to return to clean source lookup while keeping your saved data:
> - **Card Wiki**: `高级选项 → 本卡 Wiki → 打开 Wiki → 读取与改稿权限` → uncheck `允许多轮 Agent 读取本卡 Wiki` and save;
> - **Session Notes**: `高级选项 → 本局记忆便签 → 查看便签` → click `停用并保留摘录`;
> - **LoreSense**: `高级选项 → 世界书智能感知` → turn off `启用`.

---

<a id="history"></a>

## Reading the Retrieval Trace, Timings & Picking Scenes

**Read while you wait.** Open **上次检索 → 在大面板查看完整轨迹** in the sidebar. The trace shows searches and tool calls. Click a scene ID to open the source, even if the Librarian read it and left it out of the final selection.

**Bring an earlier scene into your next reply** without copying text or typing a command.

1. Open **从历史记录选原文** in the sidebar and find the earlier message.
2. Click **查看原文** and check scenes from one or more results. In the workbench you can also check **下次回复参考这段**.
3. Send your message as usual. Retrieval still runs. Your picks follow the current spoiler limit and are deduplicated. The earlier guide stays behind.

You can pick scenes **previously selected** in this corpus. They use context space and clear after injection. Pick them again before regenerating. Reloading or switching chats or corpora also clears your picks.

**Still in the same scene?** Turn on **持续复用** or type `/lorereuse hold` to keep the same guide and sources across messages, continuations, and rerolls. Switching it off or typing `/lorereuse off` forces a fresh search on the next reply, even on a reroll.

For one reply, click **下次复用** or type `/lorereuse`. Click **取消复用** to cancel. Both modes skip worldbook and corpus searches, even with automatic reroll reuse off. Reloading, switching chats or corpora, or changing spoiler limits clears the request. Hand-picked scenes take priority and stay single-use.

**Inspect timing.** Open **上次检索 → 耗时明细** for the stages before writing starts. **检索耗时明细** in a saved run shows individual requests and retry delays. Cache usage appears when the provider reports it.

> **Known issues in v4.3.0**　Simultaneous saves in chat and the workbench can overwrite a history entry. Let one finish before starting the other. Opening a whole chapter for the first time may take longer.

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
   ▼  The Librarian decides whether to look up the source
   │
   ├──► Find clues: `list_series` (volumes), `list_story_arcs` (arcs),
   │                `grep_scenes` (millisecond alias & [CAMEO] full-text search),
   │                `get_character_timeline` (character timeline),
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
- **Candidate search** can use Decision, chunked reranking or local BM25F and alias search. Low-cost Decision two-hop uses Decision for both arc filtering and scene scoring. In multi-turn mode the Librarian can call crossfire_search as needed.

### 3. Living Librarian Notebook (`Loria`) & Cross-Device Storage
- **Librarian Notebook**: after verified `read_scene` lookups, Loria records pointer-only notes and exponentially decaying co-access links locally (zero vectors, strictly spoiler-gated), letting follow-up turns jump straight to the source text.
- **Storage** defaults to browser IndexedDB. Choose st-files in **酒馆设置** to access corpora and notes across devices on the same Tavern server. Export local corpora before clearing browser data.

### 4. Slash Commands
- `/loreui` — Open the embedded workbench
- `/lorecodex [on|off]` — Toggle LoreCodex retrieval
- `/lorereuse` — Reuse once. Use `/lorereuse hold` for ongoing reuse and `/lorereuse off` to stop.
- `/lorecorpus <corpus_id>` — Switch active corpus
- `/loreorder <n|off>` — Set or clear the spoiler chapter limit
- `/lorepov <character>` — Set active POV (scenes where the POV character is absent are marked as background/hearsay)

---

## Release Packages & Agent Integrations (`dsh` / MCP / CLI)

[**GitHub Releases**](https://github.com/lena13144/lorecodex/releases) provides **5 standalone packages**:

| Package | Target Use Case | Contents |
| :--- | :--- | :--- |
| [`LoreCodex-v4.4.0-tavern-helper.json`](https://github.com/lena13144/lorecodex/releases/download/v4.4.0/LoreCodex-v4.4.0-tavern-helper.json) | Players who already use Tavern Helper | One global script containing the retrieval engine, settings panel, workbench, and local corpus support |
| [`lorecodex-tavern-helper-v4.4.0.js`](https://github.com/lena13144/lorecodex/releases/download/v4.4.0/lorecodex-tavern-helper-v4.4.0.js) | Character-card authors embedding the script remotely | Versioned main script downloaded by the stable card loader and executed by the Tavern page |
| [`lorecodex-sillytavern-tauritavern-extension-v4.3.0.zip`](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-sillytavern-tauritavern-extension-v4.3.0.zip) | SillyTavern & TauriTavern users (no backend) | `st-tree-lore` extension, `IndexedDB` / `st-files` frontend engine, embedded workbench UI, in-browser builders & sample corpus |
| [`lorecodex-cloud-builder-kit-v4.3.0.zip`](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-cloud-builder-kit-v4.3.0.zip) | Build corpora with cloud web AIs (Gemini / Claude / Grok, etc.) | Zero-dependency Python split/pack scripts & `AGENT_INSTRUCTIONS.md` to generate `.lorepack.json` without an external API key |
| [`lorecodex-agent-dsh-mcp-plugin-v4.3.0.zip`](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-agent-dsh-mcp-plugin-v4.3.0.zip) | AI Agents (DeepSeek Harness `dsh` / Claude Code / Cursor / Antigravity) | Cordis (`dsh`) plugin, MCP stdio server, Agent Skill & core tree engine |
| [`lorecodex-full-server-workbench-v4.3.0.zip`](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-full-server-workbench-v4.3.0.zip) | Standalone desktop workbench / local CLI building | Node HTTP server (`127.0.0.1:5240`), standalone Web UI, Python CLI builders, ST extension & Agent plugins |

### Using with DeepSeek Harness (`dsh`), MCP & CLI

```bash
# Install into DeepSeek Harness (dsh)
dsh plugin --profile web add "github:lena13144/lorecodex"
```

Claude Code / Antigravity / Cursor MCP config

```json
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
2. **From a local backend server to pure-frontend zero-vector**: once the TOC tree, character timelines, and millisecond alias grep were in place, the retrieval model rarely used the vector tool in our tests. Deleting the vector layer let us move building, search, the Librarian agent, and the workbench straight into browser `IndexedDB`.
3. **Leaving selection to the moment of encounter (v4.x)**: end-to-end testing on an 11.29M-character corpus showed that lossy prose arc compression and multi-stage rerank funnels hurt recall more than they helped. We focused LLM effort on concrete scene summaries, citation-backed character dossiers, and the Librarian's own judgment at the moment of conversation.

**Acknowledgements:** [PageIndex (VectifyAI)](https://github.com/VectifyAI/PageIndex), [shujuku (AlbusKen)](https://github.com/AlbusKen/shujuku), agentic coding tools such as Claude Code, and the [SillyTavern](https://github.com/SillyTavern/SillyTavern), [TauriTavern](https://github.com/Darkatse/TauriTavern), and [DeepSeek Harness (`@deepseek-ai/dsh`)](https://github.com/deepseek-ai/deepseek-harness) communities.

---

## License

Released under the [MIT License](./LICENSE).
