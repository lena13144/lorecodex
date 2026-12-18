# LoreCodex (`st-tree-lore`)

[![CI](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml/badge.svg)](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml)
![Pure Frontend & Node >= 18](https://img.shields.io/badge/Runtime-Browser%20IndexedDB%20%7C%20Node%20%3E%3D18-339933?style=flat-square)
![零第三方依赖](https://img.shields.io/badge/Dependencies-Zero-0ea5e9?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)

**让角色在扮演中翻阅原作：把整部小说或游戏剧情建成目录树，每轮对话前由检索 Agent（司书）查到原文场景，再连同导读交给正文模型。**

> 「人不必正在回忆，过去也会参与他此刻说话的方式。……我们把翻书的自由交给了司书。书仍然摊在你面前。」

[English Documentation](./README.en.md)

---

## 为什么做 LoreCodex

在同人创作与长线角色扮演里，最难的是让角色记住**原作里发生过什么、谁在什么处境下说过什么**：

- **手写世界书**适合存放固定设定，但几百上千幕的剧情经过、人物在不同年代的对白腔调与细节，很难靠人工拆成关键词词条。
- **向量切片检索**擅长找字面意思相近的段落，却容易把一幕完整重逢或争执拦腰切碎；遇到外号代号、跨卷伏笔、未署名客串，或是只因桌上一杯冷黑咖啡就该想起的一只旧糖罐，固定 Top-K 切片往往无能为力。
- **只塞剧情大纲**看似省事，却在建库那一刻就把原著的对白节奏和细节永远删掉了。

LoreCodex 选择了一条**相对无损、把取舍留到相遇那一刻**的路径：

1. **保留原文，把索引当作寻找原文的线索**
   整部作品按 `卷 → 篇 → 幕` 组织，保留完整原文。目录、分幕摘要、人物时间线、别名表和人物档案都只是帮司书找到原文的线索——目录可以重建，模型可以更换，只要原文还在，今天没被想起的细节，明天依然找得到。
2. **读过多少、带回多少、最后写出多少，是三个不同的问题**
   每轮对话前，司书（检索 Agent）自己查目录、按别名搜全文、顺着人物时间线核实猜测。它可以读完很多幕，把几幕之间的跨时代联系写进「记忆导读」，挑最关键的完整原文交给正文模型，也可以在读过之后决定不用。**只有真正读过原文的场景，才允许被选中。**
3. **认识她，但别把她写死**
   「原作人物图鉴」用来回答“她原本是谁、亲身经历过什么”，每条陈述都绑定原幕 ID 与逐字引文，随时可以点开原幕核对；当同人角色进入新世界观（如不同时间线或平行舞台）时，可以通过「本卡适配」审阅调整，避免把一句概括变成锁死人物成长的教条。
4. **把阅读和选择的权利留给你**
   司书搜过哪些词、哪些线索走不通、翻开了哪几幕、耗时多久，都会在检索轨迹中完整摊开。等正文模型回复时，你可以直接点开轨迹里的原幕当小说读；如果你不同意司书的取舍，也可以从历史记录或导读卷宗里亲自勾选下一轮要参考的原幕。

### 与其他做法的对比

| 维度 | 传统世界书 | 向量切片 RAG | LoreCodex |
| :--- | :--- | :--- | :--- |
| **内容基底** | 人工编写的设定词条 | 几百字的原文碎片 | 完整原作全文（按 `卷 → 篇 → 幕` 组织） |
| **如何找资料** | 关键词字面触发 | 语义相似度 Top-K 召回 | 司书按对话意图自主翻目录、查时间线、搜别名并核对原文 |
| **交给正文模型什么** | 触发的词条文本 | 切碎的段落切片 | 记忆导读 + 完整场景原文（按原著时间线保序，不切碎） |
| **外号、代号与客串** | 需手动维护全部触发词 | 极易漏召或张冠李戴 | 别名表自动展开，未署名登场自动标记 `[CAMEO]` |
| **防剧透门控** | 无 | 无 | 按章节进度 `maxOrder` 锁定可见范围（含目录、搜索、图鉴与手账） |
| **人的参与感** | 黑盒触发 | 黑盒召回 | 完整展示检索轨迹，支持随时回读原著、手选下一轮参考原幕 |

**代价与边界也要说清楚：** 每轮需要查证的对话都会调用检索模型（纯闲聊会自动跳过）。深度多轮翻树模式（`agent`）通常产生 2~4 次工具往返；如果你的接口限制 RPM、不支持工具调用或追求单次查证速度，可切换至**低成本单轮终审模式（`low-cost`）**（纯零向量，支持长上下文 Decision 并行全幕扫描、分块 Rerank 或纯本地 BM25F + 别名 Grep，固定 1 次请求完成挑幕）。建目录需要一次性 LLM 费用（也可使用 `cloud-builder-kit` 交给网页版 AI 免费建库，或在「工坊」导入他人分享的 `.loreindex.json` 索引包与本地原著自动缝合）。它适合**有大量原作文本、在意人物经历与对白质感**的长篇扮演；设定简短的原创卡，直接用原生世界书就够了。

---

## 工作台界面预览

| 浅色主题 · **素笺 (`Paper`)**（导读卷宗与检索轨迹） | 深色主题 · **曜夜 (`Studio Dark`)**（别名搜索与原文高亮） |
| :---: | :---: |
| ![LoreCodex 素笺主题工作台预览](./docs/preview-paper.png) | ![LoreCodex 曜夜主题全文检索预览](./docs/preview-studio-dark.png) |

---

## 快速开始（SillyTavern / TauriTavern）

插件内置纯前端引擎（`browser_engine.js`）与书阁工作台，桌面浏览器和手机 TauriTavern 安装后即可直接使用，**无需启动 Node.js、Python 或 Termux 后台**。

### 1. 安装扩展
1. 打开 SillyTavern / TauriTavern 顶部的 **扩展 (Extensions) → 安装扩展 (Install Extension)**；
2. 填入仓库地址并确认安装：
   ```text
   https://github.com/lena13144/lorecodex
   ```
3. 刷新页面，展开右侧扩展栏的 **LoreCodex 树形典籍检索**（也可随时输入 `/loreui` 打开内嵌工作台）。插件内置《苍穹残响·灰烬星港编年史》示例书库供直接体验。

### 2. 配置检索模型
1. 点击侧边栏的 **去配置**，或在工作台右上角点击 **模型**；
2. 填入任意 OpenAI 兼容接口的 **API Base URL** 与 **API Key**（如 DeepSeek、Gemini、OpenRouter、硅基流动等），点击 **拉取模型** 并选择模型保存（`Max Tokens` 留空即可沿用模型原生上限）。
3. **跨域请求（CORS）**：默认开启 **自动回退**（浏览器直连遇到网络或跨域错误时，自动尝试通过酒馆代理转发）；也可在「模型 → 跨域请求」中切换为 **始终通过酒馆转发** 或 **仅浏览器直连**。使用酒馆转发需在可信酒馆的 `config.yaml` 中设置 `enableCorsProxy: true`。

### 3. 导入原作并建立目录
在工作台顶栏点击 **导入**（或进入 **书库管理**）：
1. **直接导入成品书库**：选择 `.lorepack.json` 即可秒级载入；若在「工坊」获取了不含原著正文的轻量索引包 `.loreindex.json`，配对本地原著文件（`.txt` / `.md` / `.epub`）即可自动锚点缝合，免去建库开销。
2. **从原著新建书库**：选择 `.txt`（自动识别 UTF-8 / GB18030）、`.epub`、`.md`、世界书 `.json` 或角色卡 `.json`，先免费完成离线切分并查看**结构预检报告**（卷数、章数、字数与抽样），确认无误后再点击 **开始 LLM 建立目录**（支持实时断点续传与按卷分批构建）。

### 4. 开始扮演与日常推荐配置

保持侧边栏顶部「启用」打开，选中当前原作书库，按需设置**防剧透上限**与**角色绑定**即可开始对话。

> [!TIP]
> **保持路径精简：日常扮演只需开启「原作书库检索」与按需使用的「原作人物图鉴」。**
> 「高级选项」中的实验性功能（**本卡 Wiki**、**本局记忆便签**、**世界书智能感知 LoreSense**）默认关闭，日常无需开启——角色卡自带的设定请交由酒馆原生世界书触发，长线对话记忆建议交给专门的记忆插件（LoreCodex 会自动读取消息中的 `# 记忆召回` 块来辅助理解指代，不会发生冲突）。
>
> 如果此前曾手动开启过这些实验项、希望恢复纯粹的查书模式，可在对应入口一键停用并保留已有数据：
> - **本卡 Wiki**：`高级选项 → 本卡 Wiki → 打开 Wiki → 读取与改稿权限`，取消勾选「允许多轮 Agent 读取本卡 Wiki」并保存；
> - **本局记忆便签**：`高级选项 → 本局记忆便签 → 查看便签`，点击「停用并保留摘录」；
> - **世界书智能感知**：`高级选项 → 世界书智能感知`，关闭该栏「启用」。

---

## 阅读检索轨迹、耗时与手选原幕

LoreCodex 不把检索做成黑盒。每次生成回复时，侧边栏与工作台都会保留完整的翻书过程：

- **顺着轨迹读原作**：点开侧边栏「上次检索」或工作台的「导读卷宗」，可以看到司书每一轮搜了哪些词、哪些猜测被排除、翻开了哪几幕，以及它为正文模型整理的「记忆导读」。点击任意一幕即可直接阅读原著全文——哪怕司书最后没有把那一幕选进正文，你依然可以把它读完。
- **从历史检索挑选原幕**：如果你希望下一轮对话明确带入某段往事，可在酒馆侧栏展开 **从历史记录选原文**（或在工作台阅读导读卷宗时直接勾选「下次回复参考这段」）。选中的原幕会在下一次生成时按当前防剧透进度一并交给正文模型，注入后自动清空。
- **查看耗时明细**：展开「上次检索 → 耗时明细」（或工作台历史记录中的「检索耗时明细」），可以清楚看到载入书库、词法与别名检索、各轮模型请求（含首个流式输出时间与缓存命中）分别花了多少时间。

---

## 原作人物图鉴与本卡适配

除了按对话即时查书，你还可以围绕书库里的角色建立有据可查的人物档案，或帮助原作角色自然地融入同人新舞台。

### 1. 从人物总目查原文与建立档案
打开 **原作人物图鉴**，搜索角色名或任意别名即可展开其跨卷出场时间线，并查看当前书库中的**原作档案**：
- **证据绑定，可回读原幕**：每份原作档案包含「身份与来历」「原初记忆」「口吻与称呼」等小节，以及提炼后的「扮演卡」。切到「原著证据」视图即可核对每条陈述对应的原幕序号与逐字引文，点击「查看原幕」直接调出原文并高亮引文。剧情进度低于最晚证据时，档案会自动锁定以防剧透。
- **后台人物研究**：在「人物研究与导入」中输入角色名，设置轮数或预算后即可在后台逐轮翻阅原文、自动核验引文并生成待审档案（支持暂停、断点续跑与导入 `.canon.json`）。只有经你审阅通过并保存的档案，才会供检索 Agent 读取。
- **即时补查**：开启「允许 Agent 读取图鉴」后，当对话中提到尚无档案的配角或新登场人物时，引擎会自动从原著索引补查匹配的原文片段供当轮参考，并可将模型整理出的草稿放进「待审」列表，留待你日后核对。

### 2. 让同人角色融入当前卡（本卡适配）
临时客串直接查原作即可；如果某位原作角色要在当前同人卡的新世界观里长期登场（例如带着从前的性格与经历，在另一个城市从事新的职业），可以使用 **本卡适配**：
1. 在「原作人物图鉴」中选中已解锁的人物档案，点击 **本卡适配**；
2. 按需勾选当前角色卡或世界书中的时代背景与同类人物范例，点击 **生成适配草稿**（或直接手写修改）；
3. 审阅人物口吻、当前身份与未发生过的旧识边界，点击 **审核通过，保存并启用**——不会改写原作档案或作者原有的世界书。
4. **可选：同步到酒馆原生世界书**。点击「同步到酒馆世界书」，会将已审核的适配档案写入一本独立的附加世界书 `LoreCodex - 卡名` 并绑定到当前卡，由酒馆原生关键词触发（此时 LoreCodex 会自动跳过该人物档案的重复注入；随时可点「撤回同步」恢复）。详见 [docs/NATIVE-LOREBOOK-SYNC.md](./docs/NATIVE-LOREBOOK-SYNC.md)。

---

## 检索原理与核心能力

每次生成回复前（通过酒馆 `generate_interceptor`），LoreCodex 会根据所选检索模式运行，并全程执行 `maxOrder` 防剧透门控：

### 1. 深度多轮翻树模式（`agent`，默认）

```text
当前消息 + 最近 N 轮对话（+ 可选的外部 # 记忆召回）
   │
   ▼  司书先判断：这一轮需要查原作吗？纯闲聊直接跳过
   │
   ├──► 找线索：`list_series`（卷总览）、`list_story_arcs`（篇章目录）、
   │            `grep_scenes`（毫秒级别名与 [CAMEO] 全文搜索）、
   │            `get_character_timeline`（100% 覆盖的角色跨卷编年史时间线）、
   │            `crossfire_search`（按需跨卷快检定位）与司书手账（笺语 / Loria）
   │
   ├──► 看摘要：`get_arc_scenes` 展开候选篇章，阅读分幕事件摘要
   │
   └──► 读原文：`read_scene` 调取完整原文（单次最多 10 幕）
   │        只有真正读过原文的场景才允许被选中；全程受防剧透进度锁保护
   │
   ▼  注入正文模型：记忆导读 + 完整原文场景（按原著时间线保序）
```

### 2. 零向量快速引擎（`low-cost` 单轮终审 / `crossfire_search` 底层）

面对低 RPM 接口、不支持 Function Calling 的渠道或需要快速扫描全书的场景，快速引擎**无需预建任何向量库**：
- **确定性硬剪枝**：当指定人物（`characters`）或篇章范围（`arc_ids`）时，直接按别名表过滤目标幕并包含 `±1` 邻幕脉络，同时输出已扫/未扫覆盖率统计，防止盲目早停。
- **全库并行扫描与自动降级**：`auto` 默认使用长上下文便宜模型并行执行 **Decision 全幕扫描**（支持多 API Key 自动分池均摊）；若遇 429 限流或未配置独立 Decision 渠道，无缝降级至 `分块 Rerank` 或纯本地 `BM25F + 别名 Grep`，最后固定通过 **1 次** Chat 终审挑出完整原幕。

### 3. 会成长的司书手账（笺语 / Loria）与跨设备同步
- **司书手账**：每次经 `read_scene` 核实原文后，司书会在本地沉淀主题线索、原幕指针与共现关联边（零向量，严格遵守防剧透门控）。下次聊到同一或关联往事时可直达原文，你也可以在工作台随时查看、锁定或清理手账。
- **双模存储（`IndexedDB` / `st-files`）**：默认保存在浏览器本地 `IndexedDB`；在「酒馆设置」中可一键切换至 SillyTavern 后端目录（`st-files`）实现电脑与手机跨设备同步（内置修订锁、自动合并与滚动备份，API Key 始终仅保存在本地浏览器）。

### 4. 酒馆斜杠命令
- `/loreui` — 打开内嵌书阁工作台
- `/lorecodex [on|off]` — 开关 LoreCodex 检索
- `/lorecorpus <corpus_id>` — 切换当前书库
- `/loreorder <n|off>` — 设置或解除防剧透章节上限
- `/lorepov <角色名>` — 设置当前视角（角色不在场的原幕会自动标注为背景或转述）

---

## GitHub Releases 分包

除了在酒馆中通过 GitHub URL 直接安装，[**GitHub Releases**](https://github.com/lena13144/lorecodex/releases) 还提供 4 个按场景拆分的独立发行包：

| 发行包 | 适用场景 | 包含内容 |
| :--- | :--- | :--- |
| `lorecodex-sillytavern-tauritavern-extension-v4.3.0.zip` | SillyTavern / TauriTavern 玩家（免后台） | `st-tree-lore` 酒馆扩展、`IndexedDB` / `st-files` 双模前端引擎、内嵌工作台 UI、前端建库器与示例书库 |
| `lorecodex-cloud-builder-kit-v4.3.0.zip` | 用云端网页 AI 免费建库（Gemini / Claude / Grok 等） | 零依赖 Python 切分与打包脚本及 `AGENT_INSTRUCTIONS.md`，连同小说发给网页版 AI 即可生成 `.lorepack.json` |
| `lorecodex-agent-dsh-mcp-plugin-v4.3.0.zip` | AI Agent 集成（DeepSeek Harness `dsh` / Claude Code / Cursor / Antigravity） | Cordis (`dsh`) 插件、MCP stdio 服务端、Agent Skill 与核心树检索引擎 |
| `lorecodex-full-server-workbench-v4.3.0.zip` | 独立桌面工作台 / 本地命令行批量建库 | 完整 Node HTTP 服务端（`127.0.0.1:5240`）、独立 Web UI、Python 建树脚本、酒馆扩展与 Agent 插件 |

---

## 作为 AI Agent 工具与命令行使用（MCP / `dsh` / CLI）

仓库内置了 **DeepSeek Harness (`@deepseek-ai/dsh` / Cordis) 插件**（`src/dsh_plugin.js`）、**MCP Server**（`src/mcp_server.js`）与 **Agent Skill**（`skills/lorecodex/SKILL.md`），与浏览器端共享同一套零依赖 ESM 核心。

### 1. 接入 DeepSeek Harness (`dsh`) 或 MCP
```bash
# DeepSeek Harness (dsh)
dsh plugin --profile web add "github:lena13144/lorecodex"
```

```json
// Claude Code / Antigravity / Cursor MCP 配置
{
  "mcpServers": {
    "lorecodex": {
      "command": "node",
      "args": ["/path/to/lorecodex/src/mcp_server.js"]
    }
  }
}
```

注册工具一览：
- **目录与原文检索（6 个）**：`lorecodex_list_corpora`、`lorecodex_list_series`、`lorecodex_list_arcs`、`lorecodex_expand_arc`、`lorecodex_grep_scenes`（别名与 `[CAMEO]` 扫描）、`lorecodex_read_scenes`（单次最多读 10 幕原文）。
- **时间线、快检与手账（3 个）**：`lorecodex_character_timeline`、`lorecodex_crossfire_search`、`lorecodex_librarian_memory`。
- **建库与无 Key 索引写回（2 个）**：`lorecodex_build_corpus`（从本地文件切树或按卷升级 LLM 目录）、`lorecodex_update_index_meta`（由宿主 Agent 读完原文后直接将分幕摘要、别名表与词汇表写回索引）。
- **独立司书代理（1 个）**：`lorecodex_ask_agent`（由子 Agent 翻完目录后只返回导读与选中的原文，节省主 Agent 上下文）。
- **本地 Markdown 角色 Wiki 工具（3 个，可选）**：`lorecodex_wiki_import`、`lorecodex_wiki_read`、`lorecodex_wiki_edit`，支持宿主 Agent 在本地 `corpora/.wikis/<wiki_id>/` 下将角色卡（如 [examples/wiki/lan.json](./examples/wiki/lan.json)）整理为带原文引用的 Markdown 页面并维护版本，不改写原卡。

### 2. 可选：独立 Node 服务端与命令行建库

如果需要脱离酒馆在浏览器独立打开工作台（`http://127.0.0.1:5240`），或将书库放在本地 `corpora/` 目录下供 MCP 与酒馆共享：

```bash
# 启动独立 HTTP 服务（默认仅监听本机 127.0.0.1；若绑定 --host 0.0.0.0 须配置 API_TOKEN）
node src/server.js

# 命令行离线切树与并发 LLM 目录升级
python3 builders/build_novel.py --input path/to/novel.txt --corpus-id my-novel --name "我的小说" --no-llm
python3 builders/build_novel.py --upgrade --corpus-id my-novel --series "第1卷" --workers 8

# 将 SillyTavern 世界书或 V2 角色卡并入同一棵树
python3 builders/build_lore.py --input path/to/worldbook.json --corpus-id my-novel --merge-into corpora/my-novel --filter-game-stats

# 运行离线全量验收测试 / 构建 4 个 Release 发行包
npm test
npm run build:releases
```

---

## 目录结构

```text
lorecodex/
├── manifest.json          # 仓库根清单（供 SillyTavern / TauriTavern 通过 GitHub URL 安装）
├── cordis.patch.yml       # DeepSeek Harness (dsh / @deepseek-ai/cordis) 插件声明
├── docs/
│   └── NATIVE-LOREBOOK-SYNC.md  # 本卡适配同步至酒馆原生世界书说明
├── extension/
│   └── st-tree-lore/      # 酒馆纯前端扩展（默认免后台）
│       ├── index.js       # 侧边栏面板、generate_interceptor 注入、角色绑定与斜杠命令
│       ├── browser_engine.js # 前端引擎（解析、LLM 建库升级、别名搜索、人物图鉴与 Tree Agent）
│       ├── style.css      # 抽屉与浮层样式
│       └── ui/            # 内嵌工作台（同步自根目录 ui/）
├── src/
│   ├── dsh_plugin.js      # DeepSeek Harness 插件入口
│   ├── mcp_server.js      # 零依赖 MCP stdio 服务端
│   ├── server.js          # 可选独立 HTTP 服务端与异步建库调度
│   ├── corpus_manager.js  # 多书库管理与懒加载
│   ├── tree_agent.js      # 目录树检索与多轮工具循环
│   ├── prompt_builder.js  # 提示词与工具 Schema 生成
│   ├── grep_engine.js     # 内存别名与客串感知 grep
│   ├── librarian_memory.js # 司书笺语手账（原文指针索引、衰减关联边与防剧透门控）
│   ├── wiki.js            # 本地角色资料导入与 Markdown Wiki 编辑
│   └── utils.js           # 文本清洗与 order 防剧透门控
├── skills/
│   └── lorecodex/SKILL.md # AI Agent Skill 说明文件
├── ui/                    # 书阁与轨迹工作台前端源码
├── builders/              # Python 命令行建树与 --upgrade 升级脚本
├── corpora/
│   └── demo-chronicles/   # 内置示例书库（小说 + 世界书）
└── scripts/
    ├── build_releases.mjs # 打包 4 个独立 Release 发行包
    └── verify.mjs         # 离线端到端验收测试脚本
```

---

## 演进历程与致谢

LoreCodex 最初是一套标准的向量切片 RAG。在千万字跨时代游戏剧情与长篇小说的实测中，我们一步步做起了减法：

1. **从切碎原文到保留整幕**：固定字数切块会切断对白与反转，也会在外号、代号与跨卷伏笔上频频失手。受 [PageIndex](https://github.com/VectifyAI/PageIndex) 启发，我们改用 `卷 → 篇 → 幕` 目录树与内存别名表定位完整原幕。
2. **从挂后台服务到纯前端零向量**：当发现有了目录树、人物时间线和毫秒级别名 Grep 之后，检索模型几乎不再触碰向量层，我们索性砍掉了整套 Embedding 向量库，把建树、搜索、司书 Agent 和工作台全部搬进浏览器 `IndexedDB`，让桌面与手机玩家彻底告别本地后台进程。
3. **把取舍留给阅读的那一刻（v4.x）**：在 1,129 万字全集书库的端到端实测后，我们进一步移除了会在建库或粗筛阶段造成信息损耗的散文式篇章压缩与多级重排漏斗，将算力集中在每一幕的具体事件摘要、有据可查的原作人物图鉴，以及司书在对话现场的自主查证上。

**灵感来源与致谢：**
- **[PageIndex (VectifyAI)](https://github.com/VectifyAI/PageIndex)**：启发了无向量分层目录树检索的早期思路。
- **[shujuku (AlbusKen)](https://github.com/AlbusKen/shujuku)**：启发了将完整正文按原著时间线保序注入的工程实践。
- **编程 Agent 的代理式搜索**（如 Claude Code）：看目录、搜关键词、读原文、读过才允许引用的工具设计。
- **[SillyTavern](https://github.com/SillyTavern/SillyTavern)**、**[TauriTavern](https://github.com/Darkatse/TauriTavern)** 与 **[DeepSeek Harness (`@deepseek-ai/dsh`)](https://github.com/deepseek-ai/deepseek-harness)** 开源生态。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
