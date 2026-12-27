# LoreCodex 第三方检索结果处理接口（v1）

LoreCodex 酒馆扩展（`extension/st-tree-lore`）在页面全局对象公开 `globalThis.LoreCodex`（`apiVersion: 1`），允许独立酒馆扩展（如 LC Plus）在 LoreCodex 选出本轮允许注入的原幕片段与人物资料之后，异步提炼补充性的「第三方表演参考」，并由 LoreCodex 统一等待并在原有 XML 包装内单次注入。

> **说明**：第三方扩展注册后**默认启用**，装完即可生效；用户可随时在 SillyTavern 右侧 **LoreCodex → 第三方处理器** 面板（仅在有扩展注册时显示）手动关闭对应扩展或查看运行状态。

---

## 1. 公开契约

LoreCodex 仅在 `globalThis.LoreCodex` 暴露以下冻结只读入口（绝不复用 `__loreCodexTestHooks`）：

```ts
interface LoreCodexV1 {
  readonly apiVersion: 1
  readonly capabilities: readonly ('append' | 'runOnEmpty' | 'inheritOnQuiet' | 'omitScenes' | 'receipt')[]
  registerProcessor(spec: Processor): () => void
}

interface Processor {
  id: string                       // 1-64 位，仅允许 [A-Za-z0-9._-]，建议用扩展包名
  label?: string                   // 面板展示名称
  priority?: number                // 默认 100，数字越小越先运行；同值按注册顺序
  timeoutMs?: number               // 默认 0（不限时，等待回调完成或被 AbortSignal 取消）；如需自限可传正毫秒数
  inheritOnQuiet?: boolean         // 默认 true。false 时静默回放同时排除本处理器的追加和省略
  canOmitScenes?: boolean          // 默认 false，声明支持申请省略原幕
  onCommit?(receipt: Readonly<Receipt>): void
  runOnEmpty?: boolean             // 默认 false；设为 true 时允许在正常检索零命中（非异常/quiet/关闭）时运行
  process(ctx: Readonly<Turn>, signal: AbortSignal):
    void | Result | Promise<void | Result>
}

interface Result {
  append: string
  omitSceneIds?: string[]
}

interface Receipt {
  requestId: string
  retrievalId: string
  committed: boolean
  appendAccepted: boolean
  keptSceneIds: readonly string[]
  omittedSceneIds: readonly string[]
}

interface Turn {
  readonly canOmitScenes: boolean   // 仅表示本处理器调用时的有效权限
  apiVersion: 1
  requestId: string                // 每次生成新建，含命中缓存的重生成
  retrievalId: string              // 新检索新建，复用同一基础结果时保持
  chatId: string | null
  corpusId: string
  generationType: string           // 保留酒馆传入原值，缺失为 'unknown'
  userFloor: number | null         // 本轮检索依据的最后一条用户消息（零基），无法可靠映射为 null
  targetFloor: number | null       // 仅在续写/替换已有消息（swipe/regenerate/continue）时有值
  swipeId: number | null           // 可确认的当前候选索引，保留 0
  cacheHit: boolean
  emptyHit: boolean                // 本轮是否无原幕且无人物（仅 runOnEmpty: true 的处理器会收到 true）
  query: string                    // 已清理、截断的本轮查询
  maxOrder: number | null          // 已生效的可见进度，沿用 LC 的 0 与 null 语义
  budget: Readonly<{
    maxChars: number               // 单处理器字数上限（默认 0 = 不限制，不静默截断）
    chainTimeoutMs: number         // 整条处理器链超时预算（默认 0 = 不限时）
  }>
  scenes: readonly {
    nodeId: string
    arcId: string | null
    title: string
    order: number | null
    text: string
    source: 'retrieved' | 'carry'
  }[]
  characters: readonly {
    id: string
    name: string
    kind: 'canon' | 'adaptation'
    body: string
    sliced: boolean
  }[]
}
```

### 初始化与发现

- API 安装完成后，LoreCodex 在 `window` 上派发一次 `lorecodex:ready` 事件（**不携带**任何检索正文）。
- 伴随扩展应**先监听 `lorecodex:ready`，再立即探测 `globalThis.LoreCodex`**，避免受扩展加载顺序影响。
- 若页面上已存在同名且不兼容的 `globalThis.LoreCodex`，LoreCodex 会输出告警并保留原对象，主流程继续正常工作。
- 重复注册同一 `id` 会抛出错误，不会静默覆盖。返回的注销函数幂等，且只移除自身注册实例。

---

## 2. 最小接入示例

```js
let unregister;

function connect() {
  const lc = globalThis.LoreCodex;
  if (unregister || lc?.apiVersion !== 1) return;
  unregister = lc.registerProcessor({
    id: 'lc-plus',
    label: 'LC Plus',
    priority: 100,
    async process(ctx, signal) {
      if (!ctx.characters.length && !ctx.scenes.length) return;
      // summarizeTurn 由伴随扩展自行实现；若发起网络请求请传递 signal。
      const text = await summarizeTurn({
        query: ctx.query,
        scenes: ctx.scenes,
        characters: ctx.characters,
        requestId: ctx.requestId,
        cacheHit: ctx.cacheHit,
      }, signal);
      if (!signal.aborted && typeof text === 'string') return { append: text };
    },
  });
}

window.addEventListener('lorecodex:ready', connect);
connect();

function disconnect() {
  window.removeEventListener('lorecodex:ready', connect);
  unregister?.();
  unregister = undefined;
}
```

可直接运行的无密钥离线演示脚本见 [`examples/result_processor_offline_demo.mjs`](../examples/result_processor_offline_demo.mjs)：

```bash
node examples/result_processor_offline_demo.mjs
```

---

## 3. 授权、隐私与数据边界

### 可选的原幕省略与采纳回执

通过 `capabilities.includes('omitScenes')` 和 `capabilities.includes('receipt')` 分别检测支持情况。原幕默认完整注入。处理器需声明 `canOmitScenes: true`，用户还需在「第三方处理器」中为该处理器勾选「允许省略已处理原幕」。该授权按处理器 ID 单独保存，默认关闭。处理器可以根据 `ctx.canOmitScenes` 提前跳过辅助模型调用，LC 在提交前再次检查授权。

仅在清洗后的 `append` 非空且被采纳时，LC 才接受该处理器的 `omitSceneIds`。请仅提交指导确实覆盖的 `ctx.scenes` 中的 `retrieved` 原幕 ID。手选幕、未知 ID、重复 ID 均不产生额外省略。多个处理器看到同一份完整资料，追加按原顺序独立采纳，省略 ID 取并集。静默回放仅合并允许继承的处理器，两种结果均不写入基础缓存。

每次进入 `process` 后，已注册的 `onCommit` 会收到一次深冻结的终态回执。回调同步调用，LC 不等待其返回的 Promise。回执描述正文提示词槽位的写入结果，不能证明模型已经收到请求。Quiet 不重复发回执。

| 情况 | committed | appendAccepted | 原幕 ID 列表 |
| --- | --- | --- | --- |
| 正文已写入且本处理器追加被采纳 | true | true | 本轮全局保留和省略结果 |
| 本处理器超时、失败或返回空值，正文仍写入 | true | false | 本轮全局保留和省略结果 |
| 整轮取消、切换聊天、被新请求取代或没有正文可写入 | false | false | 两个空数组 |

列表仅包含本轮可共享的原幕 ID。使用 `requestId` 关联请求，用 `appendAccepted` 判断自身输出是否被采纳。其他处理器可能独立申请省略同一幕。

### 资料范围

- **默认启用、可随时关闭**：注册的处理器默认启用（零配置即用），用户可随时在 **LoreCodex → 第三方处理器** 中手动停用（停用时立即中止在途调用并丢弃未提交输出）。设置中仅持久化开关状态，回调函数只在内存中保存。
- **非安全沙箱说明**：同一浏览器页面中的酒馆扩展共享 JS 运行环境，授权开关只控制 LoreCodex 是否主动传参，不能视为安全沙箱。
- **白名单深冻结快照**：`ctx` 仅包含上述白名单字段并经 `deepFreeze` 冻结，绝不传入 `cfg`、API Key、原始缓存键、整个 `chat`、`swipes`、隐藏推理、系统提示、请求头、原始响应或完整 `promptText`。
- **场景边界**：`ctx.scenes` 来自手选携带与本轮检索合并去重后的 `mergedScenes`，仅包含具有可靠 `node_id` 的原幕文本；不重新读取未授权/被锁原幕，不用 chunks、outlines 或普通世界书条目冒充原幕。
- **人物边界**：`ctx.characters` 仅包含本轮 `reader.select(...)` 授权后的**已保存原作扮演卡**（`kind: 'canon'`）与**已启用本卡适配**（`kind: 'adaptation'`），并严格保留进度切片与小节裁剪。待审草稿、未启用适配、已转交原生世界书的角色、普通卡 Wiki、会话便签与低成本模式均不暴露。

---

## 4. 执行预算、缓存与降级规则

- **静默生成**：`generateQuietPrompt()` 默认复用最近一轮的 LC 提示词，不重新检索或运行处理器。注册时设置 `inheritOnQuiet: false` 可让本处理器的 `append` 和对应的省略申请只参与正文生成。其他处理器的默认追加段与获准的省略仍会保留。该选项可与 `runOnEmpty: true` 同时使用。旧版会忽略未知字段，依赖此行为时请先检查 `globalThis.LoreCodex?.capabilities?.includes('inheritOnQuiet')`。
- **调用范围**：默认仅在 LoreCodex 主检索产出可共享场景或人物资料时运行。若处理器显式声明 `runOnEmpty: true` 且已授权，则允许在以下三种正常无原幕/无人物（`ctx.emptyHit === true`）场景下运行并单次注入独立参考段（若无返回则照常保留原有内容或清空槽位）：
  1. 正常检索完全零命中（非异常、非兜底）；
  2. 正常检索仅命中世界书/大纲等非共享内容、没有可共享原幕与人物（保留世界书原有注入，不暴露世界书正文）；
  3. LoreCodex 已启用且明确未配置书库（全局无书库且非存储/服务端断连故障，或在下拉框/角色卡绑定中显式选择「不使用书库」）时，跳过书库检索以空 `scenes` / `characters` 运行。
  `quiet`、LoreCodex 关闭、已配置书库但检索请求异常、独立 LoreSense、纯世界书兜底、后台建档与手动预览均不触发处理器。
- **串行与等待**：按 `priority` 升序（同值按注册顺序）串行执行。默认不设强制超时（`timeoutMs = 0`、`chainTimeoutMs = 0`），避免打断推理模型或长文本生成；扩展可按需传入正数 `timeoutMs` 自限超时，同时始终响应 `AbortSignal` 随时中断。处理器互相隔离，无法读取彼此输出。
- **同步阻塞说明**：同页同步阻塞代码无法被 Promise 超时强制抢占，扩展应避免在 `process()` 内执行长耗时同步计算。
- **故障降级**：单个处理器抛错、超时、返回空值或非法类型仅跳过自身，不影响其他处理器与原版提示词。若整条链内部异常，回退使用原版提示词，不触发重复检索或 LoreSense 二次注入。
- **输出清洗与预算**：
  - 仅接受非空字符串 `append`，默认不设硬字数上限（`maxChars = 0`，不静默截断输出）。
  - 所有酒馆宏（`{{...}}`）与伪造闭合标签（`</...>`）均会被转义。
  - 追加文本作为低优先级的「第三方表演参考」合并在 LoreCodex 原有 XML 标签内部，不能更改注入角色、深度或优先级。
- **缓存与重生成**：`lastRetrievalCache` 仅保存基础结果与只读基础快照，**绝不缓存第三方追加文本**。重生成命中缓存时复用 `retrievalId`，分配新 `requestId`，刷新 `generationType`、`userFloor`、`targetFloor`、`swipeId` 与 `cacheHit: true`，重新运行已授权处理器且不累积旧输出。
- **手动复用**可跨楼层。「下次复用」只生效一次，「持续复用」对开启期间的每次回复生效。复用时 `cacheHit` 为 `true`，`retrievalId`、场景和人物沿用上次检索，`query` 和楼层信息来自当前对话。处理器仍按本次请求运行。关闭持续复用后，下一次回复重新检索。
- **取消与失效**：监听 `CHAT_CHANGED`、`GENERATION_STOPPED`、新一轮生成抢占，以及运行中注销/撤销授权。旧请求被取消或会话/角色卡/书库/进度/资料版本变化后，立即丢弃结果，绝不覆盖新提示词、旧缓存或错误消费手选原幕。

---

## 5. 明确不支持的路径（v1）

- 直接改写原幕、人物原文或省略手选原幕。
- 读取整本人物图鉴、整座书库或未经本轮授权的章节/小节。
- 写回本局记忆、角色 Wiki、图鉴或世界书。
- 在 `quiet`、检索请求异常或 LoreCodex 关闭时接管注入。
- 通过 `iframe`、`postMessage` 或全局事件广播检索正文。
- 由 LoreCodex 内置特定扩展特例或代为请求外部模型。
