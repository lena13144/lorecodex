# LoreCodex 角色 Wiki 钩子架构设计提案（可行性评审稿）

**状态**：后续提案（基于 [LLM-WIKI-DESIGN.md](LLM-WIKI-DESIGN.md) 与 LoreCodex 4.0 / LoreSense 现有代码契约）
**核心增量**：在原角色 Wiki 提案基础上，正式引入 **「Agent 留钩子（Hooks）」机制**——允许编辑期 Agent 替角色标注「重要剧情在原作树的哪里」（知识钩子）与「关键剧情分支路标」（叙事钩子），并明确存储形态、酒馆闭环与 V1 可行性边界。

> **一句话定位**：原作树按「作品时间线」组织，角色 Wiki 按「单个角色的扮演视角」组织。**钩子是两者的桥梁**——在编辑期预铺角色专属导览图，在运行期跳过全库盲搜、单跳直达原作原文，同时严格守住防剧透、不写回原卡、不静默推断状态的底线。

---

## 核心评审决策与代价（Trade-offs）

| 评审维度 | 建议方案 | 相对原稿的变化 | 代价（Trade-off） |
| --- | --- | --- | --- |
| **原作联动方式** | Agent 在 Wiki 中写入 `story_hook`（含 `corpusId + nodeIds + textHashes + revealOrder`），运行期命中后单跳直取原文 | 从“仅溯源校验”升级为“运行期钻取入口” | 需在 `getSceneText()` 补齐运行时 12 位 `textHash`，并显式区分未知进度与无时间限制 |
| **硬条件驱动方式** | V1 由 Wiki 声明状态钩子，酒馆顶栏提供「状态胶囊」人工点亮（存入 `chat_metadata`）；V2 增非阻塞轻提示 | 解决原稿“硬条件无人维护而长期跳过”的盲区 | V1 仍需玩家手动点一下胶囊切分支，换取零越权、零误触发 |
| **编辑态存储格式** | **编辑态**：Markdown + Frontmatter 目录 + `manifest.json`；**运行态**：编译单包 `.lorewiki.json` | 否决原稿“编辑态全塞单 JSON”的方案 | 多维护 ~150 行 Frontmatter 解析与外部手改哈希自愈逻辑，换取 Obsidian/Git 原生可读可编 |
| **酒馆同步方式** | 同一份 `.lorewiki.json` 契约支持**双轨**：本地 Node 只读端点热拉取 + 纯离线文件导入 | 补足本地用户的频繁改稿体验 | `server.js` 新增 1 个只读接口，离线用户仍需手动导包 |
| **延迟与预算控制** | 命中钩子采用 `nodeId` 单跳直取（不新增 LLM 轮次），并与原作树/世界书共享统一指纹去重与预算池 | 显式封死“三路并行注入膨胀”与“串行 Agent 延迟雪崩” | 超预算时整段跳过并提示原因，不做隐式摘要截断 |

---

## 1. 双钩子架构：知识钩子 + 叙事路标

### 1.1 知识钩子（`story_hook`）：标注「这个角色的重要剧情在哪里」

在原稿 §4 的 `Page.blocks[]` 中新增 `kind: "story_hook"`，将**原作事实锚点**与**当前卡扮演指导**显式解耦：

```json
{
  "id": "hook_old_harbor_rain",
  "kind": "story_hook",
  "title": "旧港雨夜决裂",
  "targets": [
    {
      "corpusId": "work-a",
      "arcId": "0012",
      "nodeIds": ["0045", "0046"],
      "textHashes": ["a1b2c3d4e5f6", "9f8e7d6c5b4a"],
      "anchorTitle": "旧港雨夜"
    }
  ],
  "trigger": {
    "when": "对话提及旧港失约、雨夜背叛，或质问其为何独自承担",
    "keywords": ["旧港", "失约"],
    "requireStates": [],
    "forbidStates": []
  },
  "spoilerGate": {
    "revealOrder": 120,
    "timeless": false
  },
  "canonStatus": "canon",
  "behaviorHint": "先沉默避开视线，用简短反问试探对方知道多少；不主动复述原作经过。",
  "delivery": "supplement",
  "locked": false
}
```

**现有代码库的 2 处真实缺口与最小补齐（不改旧书库格式）**：
1. **缺文本指纹（`textHash`）**：现有 `tree_index.json` / `tree_texts.json` 无内容哈希。最小补齐：在 `src/tree_agent.js` 与 `extension/st-tree-lore/engine/tree_agent.js` 的 `getSceneText()` 中，对 `stripMarkup(item.text)` 实时计算 12 位 `sha256` 随结果返回。
2. **`order == null` 语义歧义**：现有 `src/utils.js` 的 `isOrderAllowed()` 将 `null/undefined` 视为无时间限制放行，易误放“未知进度”的钩子。最小补齐：钩子模型强制区分 `timeless: true`（明确无剧透限制）与 `revealOrder: null`（未知进度）；开启防剧透时，`!timeless && (revealOrder == null || revealOrder > maxOrder)` **整条钩子连同标题、关键词与提示全部剔除**，不入目录、缓存和模型候选。

**卡设魔改冲突处理（Canon Diff）**：
- 若当前卡改写了某段原作事件，钩子标记 `canonStatus: "diverged"` 并附 `overrideNote`。
- 聊天运行期优先注入当前卡设定与 `behaviorHint`，**默认抑制冲突原作原文自动注入**；仅在玩家显式查询原作考据时，对照输出「原作原文 + 本卡已改写说明」。

### 1.2 叙事路标（`state_hook`）：让硬条件在酒馆里真正可用

原稿禁止通过语义打分静默推断「已和解」等硬条件。为避免硬条件因无人维护而沦为摆设，允许 Agent 在 Wiki 分支头声明轻量剧情路标：

```json
{
  "id": "reconciled",
  "label": "已和解",
  "clueWhen": "两人正面摊开旧港失约事件并互相表态谅解",
  "default": false
}
```

- **绝对硬过滤**：进入检索前由程序按当前聊天的 `activeStates` 校验 `requireStates / forbidStates`，未点亮状态的受限段落直接剔除。
- **V1 零负担交互（状态胶囊）**：仅当当前卡 Wiki 声明了状态路标时，在酒馆扩展快捷栏/聊天顶边显示紧凑胶囊（灰=未触发，亮=已确认）。点击即切换并写入当前 `chat_metadata`（严格按聊天隔离，Swipe/切聊互不污染），同步刷新缓存键。
- **V2 可选增强（非阻塞轻提示 & 变量桥接）**：复用单次 Decision 调用旁路评估 `clueWhen`，命中时**不改状态、不注入正文**，仅在胶囊旁浮现「疑似达成【已和解】，是否点亮？[确认][忽略]」；预留只读字段 `stVarExpr`，未来可对接 ST/MVU 变量。

---

## 2. 端到端工作流与系统闭环

```mermaid
flowchart LR
  subgraph Edit["编辑期（本地 Node / MCP）"]
    A["原卡 / 世界书快照（只读）"] --> C["编辑 Agent"]
    B["LoreCodex 原作树（只读）"] -->|"character_timeline / grep / read"| C
    C -->|"lorecodex_wiki_edit（服务端回查校验）"| D["Markdown + Frontmatter 目录"]
    D -->|"作者审查 diff 后发布"| E["编译单包 .lorewiki.json"]
  end

  subgraph Run["运行期（SillyTavern 扩展）"]
    E -->|"轨道A：本地只读端点热拉取<br/>轨道B：离线文件导入 IDB"| F["硬过滤（卡/分支/maxOrder/状态胶囊）"]
    F --> G["轻量匹配（词法 / LoreSense）"]
    G -->|"命中 story_hook：单跳直取原文"| H["GET /tree-scene 或 IDB 直读"]
    G --> I["统一去重与预算池（injector.js）"]
    H --> I
    I --> J["分层注入（Depth 1-2 防OOC / Depth 3 护Cache）"]
  end

  J -.->|"人工收藏好台词 / OOC反例"| K["Wiki 素材收集篮（inbox.md）"]
  K -.->|"作者主动触发整理"| C
```

### 2.1 编辑期：Agent 如何铺设钩子（零新增检索工具）
1. **全景扫描**：Agent 复用现有 `lorecodex_character_timeline`（自动展开别名）+ `lorecodex_grep_scenes(sort_by="rarity")`（补漏 `[CAMEO]` 客串），定位角色关键出场幕。
2. **核读提炼**：通过 `lorecodex_expand_arc` → `lorecodex_read_scenes` 核读原文（`read_scenes` 返回头最小扩展：追加 `order` 与 `hash`）。
3. **服务端硬校验写入**：Agent 调用 `lorecodex_wiki_edit` 写入 `story_hook` 时，**由服务端按 `corpusId + nodeIds` 自动回查并覆写 `arcId`、`revealOrder`（多节点取最大有效 `order`）与 `textHashes`**，从根源杜绝 Agent 幻觉虚构节点或填错剧透进度。
4. **RP 高杠杆写作范式（通过 `SKILL.md` 引导，不增复杂 Schema）**：
   - **重要剧情锚点页**：原作节点钩子 + 情感基调 + 演法提示。
   - **Canon Diff 差分页**：卡设相对原作的改动清单，压制主模型拿原作覆盖卡设。
   - **触发-反应矩阵**：具体情境 → 微动作/口癖/短句示范，复用 ST 互斥组 `group` 防同类堆叠。
   - **防 OOC 禁令段**：3–5 条具体反例替代空泛性格形容词。

### 2.2 运行期：单跳钻取与三路注入防打架
- **单跳直达（零额外 LLM 轮次）**：命中 `story_hook` 后跳过全库 Tree Search / Crossfire，直接按 `nodeIds` 拉取原文：
  - **本地有 Node**：复用 `src/server.js` 现有 `GET /tree-scene?corpus=&id=&maxOrder=`（服务端二次强校验防剧透，越界返回 `403`）；可选增批量端点 `POST /tree-scenes`。
  - **纯前端离线**：若该 `corpusId` 已入 IndexedDB，调用 `agent.getSceneText(nodeId, { maxOrder })` 毫秒直读；未挂载原作库时自动降级为仅注入 `behaviorHint`，并在预览区提示跳过原文钻取。
- **三路并行注入防膨胀**：现有 `lorecodex_context`（原作树）+ `loresense_worldbook`（语义世界书）+ ST 原卡/世界书叠加 Wiki 后，必须在 `injector.js` 建立**统一去重与字符预算池**：
  - 按 `sourceId / contentHash / nodeId` 跨路去重；
  - 分区标明来源（原文标「原作依据」，指导标「扮演提示」），避免模型混淆事实与表演建议；
  - 利用 `injector.js` 的 `groupByPosition: true`：**防 OOC 短禁令段放 Depth 1–2（近尾防遗忘），剧情锚点与其余段落放 Depth 3（保护主模型 KV Cache）**。

### 2.3 「边玩边养卡」反向回路（素材收集篮）
严守“当前聊天不自动污染跨聊天设定”，仅在酒馆消息菜单增加 1 个轻按钮 **「收入 Wiki 素材」**（选 `[好台词/高光]` 或 `[OOC 反例]` + 一句批注），暂存本地 IndexedDB。攒够后导出 `inbox.md`，由作者主动交给编辑 Agent 提炼入页并走 diff 审阅发布。

---

## 3. 存储架构与同步双轨制

- **编辑态（Markdown + Frontmatter 目录）**：
  ```text
  wikis/<wikiId>/
    manifest.json      # 全局 revision、绑定卡标识、各页 sha256、状态路标声明
    sources.json       # 只读来源快照与版本历史
    pages/*.md         # YAML frontmatter + Markdown 段落（Obsidian/Git 直接可读写）
    history/           # 整批修订差异日志（支持撤回）
    .lock              # 跨进程互斥锁（PID + TTL）
  ```
  - **跨进程防写穿**：`server.js` 与 `mcp_server.js` 共用 `.lock` 文件 + `baseRevision` 乐观锁 + 临时文件原子替换（`writeJsonAtomic`）；读取时若检测到作者用外部编辑器手改导致单页 `sha256` 漂移，触发读时自愈并拒绝旧版并发覆盖。
- **运行态（单包 `.lorewiki.json` 双轨交付）**：
  - 发布时编译为纯净单文件，**剥离原卡快照、未发布草稿、作者备注与聊天记录**。
  - **轨道 A（本地伴随，推荐）**：`src/server.js` 暴露只读端点 `GET /wiki/:wikiId/bundle`（带 `ETag / revision`），酒馆切卡或点「同步」一键热更新，ST 无写盘权限。
  - **轨道 B（离线兜底）**：手动导入 `.lorewiki.json` 至 IndexedDB，零本地服务依赖。

---

## 4. 红队风险缓解与安全信任边界

### 4.1 四大核心风险与工程护栏

| 风险 | 后果 | 工程护栏 |
| --- | --- | --- |
| **三路并行注入打架** | Prompt 膨胀、同源重复、原作与卡设冲突 | 默认「仅查阅」零增量；统一预算池 + `sourceId/nodeId/contentHash` 跨路去重；`canonStatus: "diverged"` 抑制冲突原作自动注入 |
| **钩子腐烂与错位钻取** | 原作库重编译后拉错幕、回退进度剧透 | `lint` 与运行期双检 `nodeId + textHash`：哈希变则标 `stale` 暂停推演，节点缺则立即停钻（绝不静默拉错幕）；`maxOrder` 硬过滤 |
| **TTFT 延迟雪崩** | 串行多轮 Agent 检索导致对话卡顿 | 钩子钻取必须为 `nodeId` 单跳直取，**零新增 LLM 轮次**；复用现有 Decision 与本地 BM25F 降级 |
| **跨进程写穿 / 离线僵尸包** | 半写损坏或改卡后旧包继续生效 | `.lock` + `baseRevision` + 原子写；ST 加载/切卡时核对当前卡来源指纹，发现禁用或变更立即暂停依赖段落 |

### 4.2 安全与不可信输入边界
1. **数据与指令隔离**：原卡 `system_prompt`、世界书与收集篮素材均为不可信输入，送入编辑 Agent 时必须用显式数据定界符包裹，严禁作为 Agent 指令执行。
2. **工具层硬鉴权**：权限由工具代码强校验——`lorecodex_wiki_edit` 仅限写草稿，**禁止 Agent 自行发布、解锁 `locked` 段落或跨 `wikiId` 越权访问**。
3. **钩子纯数据化**：`story_hook` 仅允许结构化只读指针，`state_hook` 仅允许声明式状态名，禁止脚本、路径拼接或高权重系统指令。
4. **切卡/切聊竞态守卫**：沿用 `extension/st-tree-lore/index.js` 的 `AbortController + chatId` 守卫，在途请求在切卡/切聊后 100% 丢弃。

---

## 5. 代码复用、分期路线图与有意省略

### 5.1 现有模块复用与最小增量清单
- **直接复用**：`worldbook_adapter.js`（字段归一化与 `buildScanCardText`）、`retrieval_engine.js`（Decision 3 维门控、互斥组、BM25F 降级）、`injector.js`（整段装填、`xmlTag` 隔离、`groupByPosition`）、`src/server.js`（`GET /tree-scene`）、现有 MCP 原作检索工具链。
- **最小增量改造**：
  1. `src/tree_agent.js` & `extension/.../engine/tree_agent.js`：`getSceneText()` 返回 12 位 `textHash`。
  2. `src/mcp_server.js`：`read_scenes` 返回头增 `order/hash`；新增 Wiki CRUD/lint/publish 工具（编辑写入时自动回查校验 `story_hook`）。
  3. `src/server.js`：新增只读 `GET /wiki/:wikiId/bundle`（可选批量 `POST /tree-scenes`）。
  4. `retrieval_engine.js` & `injector.js`：Stage 1 前增 `requireStates/forbidStates` 与 `spoilerGate` 硬过滤；`fullCacheKey` 纳入 `wikiRevision + activeStates`；`packWorldbookEntries` 补齐 `sourceId/nodeId/contentHash` 跨路去重。
  5. `extension/st-tree-lore/index.js`：仅增 3 个轻触点——状态胶囊条、消息「收入素材」按钮、伴随模式端点配置。

### 5.2 分期切分（MVP 边界）
- **V1（验证核心价值）**：Markdown 目录存储 + `story_hook` 服务端校验 + 命中后 `nodeId` 单跳直取 + 状态胶囊人工点亮 + 双轨发布（本地只读端点 + 离线 `.lorewiki.json`）+ 素材收集篮导出 `inbox.md`。
- **V2（体验增强）**：Decision 旁路 `suggestedHooks[]` 非阻塞轻提示、ST/MVU 变量只读桥接、PNG/CHARX 二进制直解、跨角色/群聊钩子联动。

### 5.3 显式「有意省略」清单（缩小故障面）
- 不引入 SQLite、向量数据库或重型外部服务；
- 不反向写回原卡文件或 ST 原生世界书；
- 不做聊天中自动改写设定的黑盒状态机；
- 不接管 ST 复杂宏、脚本与概率触发条目；
- 不做酒馆端到编辑态的实时双向同步。

---

## 6. 可行性硬验收指标（Go / No-Go 门槛）

| 验收项 | 硬通过条件 |
| --- | --- |
| **零默认污染** | 导入旧卡与 Wiki 后，默认态对下一轮 Prompt 增量 **= 0**；启用补充段后严格受统一预算约束，无同源/同节点重复注入 |
| **零剧透与零串卡** | `maxOrder` 回退时，超纲或 `revealOrder == null`（且非 `timeless`）的钩子标题与正文 **0 泄漏**；切卡/切聊在途请求 **100% 丢弃** |
| **单跳延迟收益** | 命中 `story_hook` 拉取原作原文采用 `nodeId` 单跳直达，相比全树检索工具轮次减少 **≥1 轮**，且不新增串行 LLM 阶段 |
| **钩子失效安全** | 原作树删除或重编号目标 `nodeId` 时，运行期 **100% 暂停钻取**（不静默拉错幕），离线未挂原作库时平滑降级为仅注入 `behaviorHint` |
| **并发与防注入** | 旧 `baseRevision` 并发提交必被整批拒绝且无半写文件；卡内恶意指令尝试解锁 `locked` 段落或自动 `publish` 被工具层 **100% 拦截** |
