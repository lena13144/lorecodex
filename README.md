[English](./README.en.md) | **简体中文**

# LoreCodex (`st-tree-lore`)

[![CI](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml/badge.svg)](https://github.com/lena13144/lorecodex/actions/workflows/ci.yml)
![Pure Frontend & Node >= 18](https://img.shields.io/badge/Runtime-Browser%20IndexedDB%20%7C%20Node%20%3E%3D18-339933?style=flat-square)
![零第三方依赖](https://img.shields.io/badge/Dependencies-Zero-0ea5e9?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)

## 让一个虚构的人，拥有真正属于他的过去

**LoreCodex 是为同人创作与角色扮演而生的 AI 司书。** 给它一部小说、一套游戏剧情或一本剧本，它会顺着你们的话题翻阅原作，把选中的场景和导读交给写回复的模型。你也可以跟着它一起读。

[安装与试用](#start) · [下载酒馆插件](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-sillytavern-tauritavern-extension-v4.3.0.zip) · [从历史里挑选原幕](#history) · [性能实测](#performance) · [其他发行包](#packages)

支持 SillyTavern 和 TauriTavern。酒馆扩展无需另开后台，无需向量数据库。检索模型需自行配置。

---

> **没有过去的人，无法想象未来。**

我一直很喜欢这句话。

而我们喜欢的那些虚构之人，恰恰已经拥有了如此漫长、如此丰富，却又常常在一张角色卡里被遗忘的一生。

我们读过几十卷小说，追过数年的游戏剧情，见证过一个人如何从最初的青涩走向成熟，如何与某个人相遇，又如何失去他。我们知道她为什么害怕某样东西，为什么习惯用某种口吻说话，为什么在多年以后，依然对一句旁人听来无关紧要的话耿耿于怀。

可当我们终于有机会在酒馆里与她重逢时，她所拥有的过去，或许只剩下了几千字的人物设定。

她知道自己的名字，知道自己的性格，知道自己喜欢什么、讨厌什么。

唯独忘了自己是如何成为今天这个人的。

这就是我们最初想做 LoreCodex 的原因。

## 一部作品里，究竟有多少值得被记住的事情？

面对几百万字的原著，同人卡作者常常要花几十个小时整理世界书，给数百条词条配置触发条件，在有限的上下文里反复取舍。

哪些剧情值得保留？哪些对白可以用一句话概括？哪些支线大概永远不会被玩家提起？

**在故事开始之前，我们凭什么知道，未来的某一天，哪一段过去会变得重要？**

想象一本小说里，两个尚且年轻的人，曾在某个寻常的午后商量明年要去哪里旅行。

对于整理剧情大纲的人来说，这或许是一段可以略过的日常。

可假如他们后来再也没能见面呢？

又假如，在你的故事里，他们终于在十年之后重逢了呢？

那场没有成行的旅行，或许会成为整个重逢中最重要的一段记忆。而它很可能早在建库的第一天，就已经被我们删掉了。

## 于是，我们把整本书留了下来

导入作品后，LoreCodex 按卷、篇、幕组织原文。默认的多轮检索模式下，司书可以查看目录，沿着人物的时间线跨卷追查，尝试不同的关键词与别名，读完原文后推翻自己的猜测，再循着新线索继续寻找。

它可以翻过很多页，挑出几幕交给正文模型，也可以读过之后决定这一轮用不上。你不用为每一种可能发生的对话预先写好触发词，照常讲你们的故事就好。

### 有时候，它会想起一些连你都已经忘记的事情

在一次真实的游戏剧情书库测试里，我们聊到了一件婚纱。

司书没能在书里找到「透明的蓝」这几个字。它换了个词，去查「婚纱」，翻出了十年前的一场商业拍摄。

那时候，一个女孩穿着洁白的婚纱，独自坐在摄影棚的休息室里。电视上播放着难民收容政策与配给暴动的新闻。她无法理解，为什么自己的同伴正在前线出生入死，自己却坐在这里任人摆布。

当年的指挥官告诉她，即使生活在一个千疮百孔的世界里，人类依然没有丧失创造美好事物的能力。

在后来的同人续写里，在另一个世界、另一个人的怀抱里，指挥官重新讲起了这段往事。一场关于婚纱的对话，最终变成了对苦难、幸福与希望的讨论。

**那个女孩甚至没有出现在这一幕里。**

另一次检索中，司书找到了同一个人相隔十年的两句对白。

十年前，她说：

> 「请让我一直看着您吧。」

十年后，在山顶的星空下，她说：

> 「请您再多看我一会吧。」

如果让我们为她编写一条世界书，大概会写下「渴望得到指挥官的认可」。

这句话当然没有错。可仅凭这一句话，我们还能读出这十年间，那份注视悄然发生的变化吗？

*两例来自自备书库的实际检索。「透明的蓝」属于这段同人对话。插件附带独立示例书库，其他作品需自行导入。*

### 关于记忆，我们有一点自己的理解

人不会时时刻刻回忆自己经历过的一切。

有时候，一件衣服会让我们想起很多年前的某个下午。一杯已经凉透的咖啡，会让我们想起一个再也见不到的人。

而更多的时候，我们甚至没有意识到自己正在回忆。过去早已参与了我们此刻说话的方式、面对他人的态度，以及做出某个决定时短暂的犹豫。

这就是 LoreCodex 所追求的**信息的相对无损**。尽可能保留原文，让目录、摘要、人物档案和索引成为回到原文的线索。至于此刻想起什么，留给司书循着对话去探索。

面对同一个开放性的问题，不同的模型，甚至同一个模型在不同的时刻，都可能带回不同的往事。

### 等模型生成的时候，你可以看看小说

打开检索轨迹，能看到司书搜过哪些词，翻过哪些章节，又是怎样从一句对白追查到另一段往事的。点击幕号，就能回到书库里阅读原文，包括那些司书读过、最后却没有选进正文的场景。

有时候，我会发现自己比正文模型更喜欢司书偶然翻到的某条支线。等回复生成完了，我还在工作台里读小说。

上上轮入选的那段对白，直到现在才觉得应该拿出来？打开「从历史记录选原文」，勾上它，继续聊天就好。

**我们把翻书的自由交给了司书。书仍然摊在你面前。**

---

## LoreCodex 能做些什么？

- **查原文，核对出处。** 用别名、外号和代号搜索全文，查看角色跨卷出场的时间线，从检索轨迹回到整幕对白。
- **按进度阅读。** 设置防剧透上限，让检索范围跟着故事走。让尚未发生的相遇保留陌生，让尚未揭晓的秘密继续成为秘密。
- **建立[原作人物图鉴与本卡适配](#profiles)。** 让经历过战争的人在和平年代经营一家咖啡馆，让故事中途离去的人在另一条时间线上继续生活。改编单独保存，原作档案仍可回读。
- **管理[司书手账](#notebook)。** 留下已查证的线索和原文位置，日后可以回看、锁定或清理。
- **[导入和分享书库](#start)。** 支持 TXT、EPUB、Markdown、世界书、角色卡和书库包。也可通过工坊分享仅索引包，由读者配对自己的原作文件。

### 选哪种检索模式？

| 你的需要 | 建议 |
|---|---|
| 追查别名、跨卷线索，读完一幕再决定下一步 | 默认的 **深度多轮翻树**（agent），需要支持工具调用的模型 |
| 接口不支持工具调用，或想减少聊天模型往返 | **低成本单轮终审**（low-cost），先筛候选，再由聊天模型选幕。远程筛选和重试可能另外发请求 |

司书即使最后决定不引用原文，也可能已经调用了模型。检索轮数、原幕长度和手选内容都会影响等待时间与费用。

## 工作台界面预览

| 浅色主题 · **素笺 (`Paper`)**（导读卷宗与检索轨迹） | 深色主题 · **曜夜 (`Studio Dark`)**（别名搜索与原文高亮） |
| :---: | :---: |
| ![LoreCodex 素笺主题工作台预览](./docs/preview-paper.png) | ![LoreCodex 曜夜主题全文检索预览](./docs/preview-studio-dark.png) |

---

<a id="start"></a>

## 快速开始（SillyTavern / TauriTavern）

插件内置纯前端引擎（`browser_engine.js`）与书阁工作台，桌面浏览器和手机 TauriTavern 安装后即可直接使用，**无需启动 Node.js、Python 或 Termux 后台**。

### 1. 安装扩展
1. 打开 SillyTavern / TauriTavern 顶部的 **扩展 (Extensions) → 安装扩展 (Install Extension)**；
2. 填入仓库地址并确认安装：
   ```text
   https://github.com/lena13144/lorecodex
   ```
3. 刷新页面，展开右侧扩展栏的 **LoreCodex 树形典籍检索**（也可随时输入 `/loreui` 打开内嵌工作台）。插件内置《苍穹残响·灰烬星港编年史》示例书库供直接体验。

### 普通玩家怎么装

- **SillyTavern / TauriTavern 扩展**：按上面的步骤，在「扩展 → 安装扩展」里填入仓库地址，安装后刷新页面即可。这是功能最完整、最推荐的方式。
- **酒馆助手脚本**：从 [GitHub Release 下载 LoreCodex 酒馆助手版](https://github.com/lena13144/lorecodex/releases/download/v4.4.0/LoreCodex-v4.4.0-tavern-helper.json)，在酒馆助手的「脚本库」中导入 JSON，启用全局脚本后刷新酒馆。它适合已经使用酒馆助手脚本体系的玩家。

两种安装方式只能启用一种。不要同时启用原版扩展和酒馆助手版，否则会重复检索和注入。

### 选择世界书条目

开启 **高级选项 → 世界书智能感知** 后，点击 **选择世界书条目**，可以按书逐条勾选交给 LoreSense 检索的普通条目，也可以使用每本书旁的 **全选** 或 **清空**。原版扩展和酒馆助手版都支持这套选择。选择会按世界书和条目 UID 保存。首次使用时默认全选可检索条目，之后新加入的条目需要手动勾选。禁用条目、常驻条目和外部索引条目会显示为不可选。未勾选条目仍由酒馆原生世界书机制处理。

### 给角色卡作者的内置方式

如果要把 LoreCodex 随角色卡一起分发，不要把完整 1.5 MB 脚本塞进卡里。把下面这一行作为酒馆助手脚本内容内置到卡中：

```js
await import('https://cdn.jsdelivr.net/gh/lena13144/lorecodex@main/examples/lorecodex-tavern-helper-loader.js');
```

它会从 GitHub Release 下载版本化主脚本，并交给酒馆主页面执行。卡作者只需要内置这一行，LoreCodex 后续发布新版本时不必重新制作角色卡。完整说明见 [`docs/TAVERN-HELPER-CARD-AUTHOR.md`](./docs/TAVERN-HELPER-CARD-AUTHOR.md)。

### 2. 配置检索模型
1. 点击侧边栏的 **去配置**，或在工作台右上角点击 **模型**；
2. 填入任意 OpenAI 兼容接口的 **API Base URL** 与 **API Key**（如 DeepSeek、Gemini、OpenRouter、硅基流动等），点击 **拉取模型** 并选择模型保存（`Max Tokens` 留空即可沿用模型原生上限）。
3. **跨域请求（CORS）**：默认开启 **自动回退**（浏览器直连遇到网络或跨域错误时，自动尝试通过酒馆代理转发）；也可在「模型 → 跨域请求」中切换为 **始终通过酒馆转发** 或 **仅浏览器直连**。使用酒馆转发需在可信酒馆的 `config.yaml` 中设置 `enableCorsProxy: true`。

### Decision API 配置

如果选择 **低成本决策二跳**，必须配置 Decision API，不能依赖 BM25 或普通 Chat 降级。打开「模型 → 检索模式与零向量高速引擎」，填写：

- **Decision API Keys**：每行一个 Key，也支持逗号分隔多个 Key；
- **Decision 模型名**：例如 `gemini-decision-1` 或 `subq-snap-1.3`；
- **Decision Endpoint**：留空使用默认端点，也可以填写兼容的中转地址。

该模式只执行一次 Crossfire 逻辑，由 Decision 先筛篇章，再筛候选幕，最后直接注入原文。没有可用 Decision API 时会明确报错，不会静默退回 BM25、纯本地或普通 Chat。

> **数据去向**　使用远程模型时，对话和相关原文可能发往所选接口。通过酒馆代理时，酒馆服务器也会收到请求内容和 API Key。需要避免转发时，请选择「仅浏览器直连」并保存。

### 3. 导入原作并建立目录
在工作台顶栏点击 **导入**（或进入 **书库管理**）：
1. **直接导入成品书库**：选择 `.lorepack.json` 即可导入；若在「工坊」获取了不含原著正文的轻量索引包 `.loreindex.json`，配对本地原著文件（`.txt` / `.md` / `.epub`）即可自动锚点缝合，免去建库开销。
2. **从原著新建书库**：选择 `.txt`（自动识别 UTF-8 / GB18030）、`.epub`、`.md`、世界书 `.json` 或角色卡 `.json`，先免费完成离线切分并查看**结构预检报告**（卷数、章数、字数与抽样），确认无误后再点击 **开始 LLM 建立目录**（支持实时断点续传与按卷分批构建）。

### 4. 开始扮演与日常推荐配置

保持侧边栏顶部「启用」打开，选中当前原作书库，按需设置**防剧透上限**与**角色绑定**即可开始对话。

**平行线或原创剧情**可以在侧栏展开「手动时间线」，填起始序和结束序后点「应用」。例如填 1 和 3，司书会结合近期对话，在第 1–3 序内查找能支持本轮的人物关系、称呼和处境。没有相关原文可以不选。序数以书库目录为准，原幕没有独立序数时沿用篇章序，二者都没有序数的原幕不参与范围检索。防剧透上限更早时，以更早的进度为准。

范围按聊天和书库保存，不自动推进，不修改角色绑定的防剧透进度。点「解除」可恢复常规检索。应用或解除会清空待复用资料和待携带原文。时间线约束原作检索，酒馆原生世界书仍由酒馆管理。使用外部服务时需同步更新服务端。

**先用示例试一次。** 选择《苍穹残响·灰烬星港编年史》，确保进度允许阅读第一章，然后问「在灰烬星港，是谁对 Zero-7 说了‘欢迎回到泥潭’？」展开侧栏的 **上次检索**，核对第一章里苏璃站在货船舷梯旁的那一幕。

> [!TIP]
> **保持路径精简：日常扮演只需开启「原作书库检索」与按需使用的「原作人物图鉴」。**
> 初次使用可保留角色卡原有的世界书，先不开启「本卡 Wiki」「本局记忆便签」和「世界书智能感知」。已有记忆插件时，司书可以参考消息里的 # 记忆召回 块理解指代。
>
> 如果此前曾手动开启过这些实验项、希望恢复纯粹的查书模式，可在对应入口一键停用并保留已有数据：
> - **本卡 Wiki**：`高级选项 → 本卡 Wiki → 打开 Wiki → 读取与改稿权限`，取消勾选「允许多轮 Agent 读取本卡 Wiki」并保存；
> - **本局记忆便签**：`高级选项 → 本局记忆便签 → 查看便签`，点击「停用并保留摘录」；
> - **世界书智能感知**：`高级选项 → 世界书智能感知`，关闭该栏「启用」。

---

<a id="history"></a>

## 阅读检索轨迹、耗时与手选原幕

**查看司书翻过的原文。** 展开侧栏的「上次检索」，点「在大面板查看完整轨迹」。工具记录里可以看到搜过的词和读过的幕。点带幕号的按钮，可以回到书库里读原文，包括这轮读过却没入选的场景。

**想把上上轮的一幕带回来？** 不用复制粘贴，也不用输入指令。

1. 在酒馆侧栏展开 **从历史记录选原文**，找到当时的消息。
2. 点 **查看原文**，勾选想带回的场景。可以跨多条记录选择，也可以在导读卷宗中勾选 **下次回复参考这段**。
3. 照常发消息。下一次正常生成仍会检索，手选原幕按当前防剧透进度追加，同一幕只放一次。旧导读不会一起带入。

可勾选的范围是当前书库历史结果里**曾经入选的原幕**。手选内容会占用上下文，注入后清空。重生成前请重新勾选。刷新页面、切换聊天或书库也会清空选择。

**同一幕还没演完？** 在酒馆侧栏打开 **持续复用**，或输入 `/lorereuse hold`。之后每次重 roll、续写或发新消息，LoreCodex 都沿用同一份导读和资料，跳过世界书快检和典籍检索。关掉开关或输入 `/lorereuse off` 后，下一次回复会重新检索，即使是重 roll。

只需要一次时，点 **下次复用** 或输入 `/lorereuse`，用完自动恢复，也可以提前点 **取消复用**。关闭自动重 roll 复用后仍可手动使用这两种模式。

只在当前聊天有可用结果时生效。刷新页面、换聊天、换书库或调整防剧透进度后，请先重新检索。手选历史原文优先，带手选原文的结果只用一次。

**想知道时间花在哪儿？** 侧栏「上次检索 → 耗时明细」显示正文生成前各阶段的用时。工作台历史记录中的「检索耗时明细」还可查看每轮模型请求和重试等待。缓存用量以接口返回为准。

> **v4.3.0 已知问题**　聊天和工作台同时保存可能丢失一条历史。建议等一边保存完成，再从另一边发起检索。首次打开整卷时也可能需要多等一会儿。

---

<a id="profiles"></a>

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
   ▼  司书判断是否需要查原作，可以跳过
   │
   ├──► 找线索：`list_series`（卷总览）、`list_story_arcs`（篇章目录）、
   │            `grep_scenes`（毫秒级别名与 [CAMEO] 全文搜索）、
   │            `get_character_timeline`（按角色查跨卷时间线）、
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
- **候选筛选**可使用 Decision、分块重排或本地 BM25F 与别名搜索。低成本决策二跳模式由 Decision 完成篇章和幕次筛选。多轮模式下，司书可按需调用 crossfire_search 继续查证。

<a id="notebook"></a>

### 3. 会成长的司书手账（笺语 / Loria）与跨设备同步
- **司书手账**：每次经 `read_scene` 核实原文后，司书会在本地沉淀主题线索、原幕指针与共现关联边（零向量，严格遵守防剧透门控）。下次聊到同一或关联往事时可直达原文，你也可以在工作台随时查看、锁定或清理手账。
- **书库存储**默认使用浏览器本地 IndexedDB。要在不同设备访问同一酒馆服务器上的书库和手账，可在「酒馆设置」中选择 st-files。清理浏览器数据前请先导出本地书库。

### 4. 酒馆斜杠命令
- `/loreui` — 打开内嵌书阁工作台
- `/lorecodex [on|off]` — 开关 LoreCodex 检索
- `/lorereuse` — 复用一次，`/lorereuse hold` 持续复用，`/lorereuse off` 关闭
- `/lorecorpus <corpus_id>` — 切换当前书库
- `/loreorder <n|off>` — 设置或解除防剧透章节上限
- `/lorepov <角色名>` — 设置当前视角（角色不在场的原幕会自动标注为背景或转述）

---

<a id="performance"></a>

## v4.3.0 · 让翻书更快，让思考依然自由

我们用一套包含 391 卷、3,507 幕、约 1,190 万字的真实剧情书库和一份 263 条目的世界书，对比了v4.3.0 发布前两个优化阶段的表现。

| 实测项目 | 第一阶段（P0） | 第二阶段（P1） |
|---|---:|---:|
| 世界书热检索中位耗时 | 108.29 ms | 43.53 ms |
| 打开历史记录后的 JS 堆内存 | 147.02 MiB | 67.84 MiB |
| 工作台重复打开中位耗时 | 335 ms | 187.6 ms |

世界书使用 35 个问题连续测两遍，列出第二遍的中位值。工作台使用本机 Chrome、40 条回放记录，连续开关四次，列出后三次的中位值。按需加载让历史记录更快打开，首次点开正文则可能多等一会儿。

我们保留了 Agent 的工具选择、探索轮数、上下文预算和可回读的检索轨迹。模型请求使用脚本回放，表中数据不能用来推算线上生成速度或费用。

---

<a id="packages"></a>

## GitHub Releases 分包

除了在酒馆中通过 GitHub URL 直接安装，[**GitHub Releases**](https://github.com/lena13144/lorecodex/releases) 还提供 5 个按场景拆分的独立发行包：

| 发行包 | 适用场景 | 包含内容 |
| :--- | :--- | :--- |
| [`LoreCodex-v4.4.0-tavern-helper.json`](https://github.com/lena13144/lorecodex/releases/download/v4.4.0/LoreCodex-v4.4.0-tavern-helper.json) | 已使用酒馆助手的玩家 | 单文件全局脚本，包含检索引擎、设置面板、工作台与本地书库支持 |
| [`lorecodex-tavern-helper-v4.4.0.js`](https://github.com/lena13144/lorecodex/releases/download/v4.4.0/lorecodex-tavern-helper-v4.4.0.js) | 角色卡作者的远程内置版本 | 由稳定加载器下载并交给酒馆主页面执行的版本化主脚本 |
| [`lorecodex-sillytavern-tauritavern-extension-v4.3.0.zip`](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-sillytavern-tauritavern-extension-v4.3.0.zip) | SillyTavern / TauriTavern 玩家（免后台） | `st-tree-lore` 酒馆扩展、`IndexedDB` / `st-files` 双模前端引擎、内嵌工作台 UI、前端建库器与示例书库 |
| [`lorecodex-cloud-builder-kit-v4.3.0.zip`](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-cloud-builder-kit-v4.3.0.zip) | 用云端网页 AI 免费建库（Gemini / Claude / Grok 等） | 零依赖 Python 切分与打包脚本及 `AGENT_INSTRUCTIONS.md`，连同小说发给网页版 AI 即可生成 `.lorepack.json` |
| [`lorecodex-agent-dsh-mcp-plugin-v4.3.0.zip`](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-agent-dsh-mcp-plugin-v4.3.0.zip) | AI Agent 集成（DeepSeek Harness `dsh` / Claude Code / Cursor / Antigravity） | Cordis (`dsh`) 插件、MCP stdio 服务端、Agent Skill 与核心树检索引擎 |
| [`lorecodex-full-server-workbench-v4.3.0.zip`](https://github.com/lena13144/lorecodex/releases/download/v4.3.0/lorecodex-full-server-workbench-v4.3.0.zip) | 独立桌面工作台 / 本地命令行批量建库 | 完整 Node HTTP 服务端（`127.0.0.1:5240`）、独立 Web UI、Python 建树脚本、酒馆扩展与 Agent 插件 |

---

## 作为 AI Agent 工具与命令行使用（MCP / `dsh` / CLI）

仓库内置了 **DeepSeek Harness (`@deepseek-ai/dsh` / Cordis) 插件**（`src/dsh_plugin.js`）、**MCP Server**（`src/mcp_server.js`）与 **Agent Skill**（`skills/lorecodex/SKILL.md`），与浏览器端共享同一套零依赖 ESM 核心。

### 1. 接入 DeepSeek Harness (`dsh`) 或 MCP
```bash
# DeepSeek Harness (dsh)
dsh plugin --profile web add "github:lena13144/lorecodex"
```

Claude Code / Antigravity / Cursor MCP 配置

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
│   ├── NATIVE-LOREBOOK-SYNC.md  # 本卡适配同步至酒馆原生世界书说明
│   └── RESULT-PROCESSORS.md     # 第三方检索结果处理接口 v1 接入文档（globalThis.LoreCodex）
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

## 写在最后

我想，许多人之所以喜欢同人创作，是因为原著总有结束的时候。

有人没能等到春天，有人没能履行约定，有些话直到故事结束也没有机会说出口。也有一些故事已经拥有了足够美好的结局，只是我们仍然舍不得离开。

于是我们拿起笔，或者打开酒馆，试着为他们写下另一个明天。

而在那个明天到来之前，我希望他们依然记得自己从哪里来，曾经爱过什么，失去过什么，又为什么会成为今天的自己。

**让一个虚构的人，拥有真正属于他的过去。**

**至于未来，留给你们自己。**

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
