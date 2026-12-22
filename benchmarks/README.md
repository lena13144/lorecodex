# LoreSense-Bench：开源角色扮演世界书语义检索评测集

**LoreSense-Bench** 是一套轻量、零外部依赖、可完全在本地运行的角色扮演（SillyTavern）世界书检索评测套件，旨在用**真实 RP 场景指标**（召回率、陷阱误触率、上下文字符开销）替代单纯的合成相似度评分。

- **100% 原创脱敏**：内置公开基准集 [loresense_public_sample.json](./loresense_public_sample.json) 不含任何私人剧情或现有版权作品。
- **支持任意世界书**：可直接传入你自己的 SillyTavern 世界书 `.json` 与聊天记录 `.jsonl`，一键在本地对比「传统关键词扫描」与「语义检索（UnivR2 + 通用 Skill V3）」的真实差异。

---

## 独立终端版

从 [Experimental 发布页](https://github.com/lena13144/lorecodex/releases/tag/v4.4.0-experimental.1) 下载 `LoreSense-Bench-standalone.zip`。解压后在该目录打开终端，需要 Node.js 18+，推荐 22 LTS。无需酒馆、LoreCodex 插件、npm install 或 Python。Windows 双击 Start.cmd 可离线运行关键词基线。下列命令也能在仓库根目录使用。

1. 运行 `node scripts/bench_loresense.mjs --offline --out before.json`。自带 9 个场景，预期关键词命中 16/18、误触 5 次。离线模式忽略环境中的 Decision 配置。
2. 复制 `benchmarks/loresense_public_sample.json` 为 `mine.json`。修改条目的 `skillMeta`、关键词、对话和标注，保留原文件作为参照。使用 `--suite mine.json --case metaphor_alias` 单测一例。去掉 `--case` 可跑整套。
3. 要验证语义检索，设置环境变量 `LORESENSE_DECISION_BASE`、`LORESENSE_DECISION_MODEL` 和 `LORESENSE_DECISION_KEY`，然后运行 `node scripts/bench_loresense.mjs --suite mine.json --case metaphor_alias --out after.json`。这会把场景及候选发给指定服务，可能计费。请确认输出中含有有效的 UnivR2 结果。没有配置接口及模型时只会计算关键词。
4. 修改独立包内 `engine/loresense/retrieval_engine.js` 的 UNIV_R2_RULES 或分级标准，或使用 `--threshold 0.55`。保留同一套样本和模型，改用新的报告文件名重跑。对照报告中的 expectedIds、forbiddenIds、实际 UID、分数和字符数。回退或非目标策略会被排除，进程返回 2。报告可能含条目名，请勿直接公开私人报告。

自备聊天时用下方的 `--worldbook` 和 `--chat`，每例取上一条角色回复和用户输入。没有标注时只显示选择与开销，不能推算真实召回率。该终端内置关键词与 UnivR2 两种评测，未集成 Agentic 世界书。只有维护者从仓库重新打包时才需要运行 `python scripts/pack_loresense_bench.py`。

## 内置公开基准：9 大典型 RP 痛点场景

| 场景 ID | 类别 | 核心考察点 |
| :--- | :--- | :--- |
| `daily_quiet` | 简单日常 | 买菜/喝茶等轻日常，不应误拉无关角色长档案 |
| `duo_emotion` | 双人情感互动 | 提及角色名聊心事，召回性格设定，屏蔽无关装备清单 |
| `squad_callout` | 点名小队成员 | 仅点名小队/团体名称，连带召回核心成员设定 |
| `public_place_trap` | 公共地点撞车陷阱 | 提及共享公共据点，只召回地点规则，绝不误拉不在场角色 |
| `lore_backstory` | 追问过往来历 | 明确追问历史渊源时，稳定召回事件与人物来历 |
| `short_deictic` | 简短指令承接 | 用户仅回复“好，按刚才说的办”时，承接上一楼活跃对象 |
| `group_scene` | 多人转场群戏 | 多角色+环境规则同时在场，做到核心成员零漏选且不误拉不在场者 |
| `gear_detail` | 专项装备细节 | 真正翻找装备时才召回详细工具清单 |
| `metaphor_alias` | 外号与隐喻代称 | 零本名关键词命中，仅靠性格/外貌隐喻代称实现语义召回 |

---

## 快速开始

### 1. 运行内置公开示例集（零配置看词法基线 / 配 Decision 接口看语义对比）

```bash
# 仅跑词法基线（无需 API Key）
node scripts/bench_loresense.mjs

# 对比词法基线 vs 语义检索 (UnivR2)
node scripts/bench_loresense.mjs \
  --threshold 0.50 \
  --decision-base https://api.subq.ai/v1/systemone \
  --decision-key <YOUR_API_KEY> \
  --decision-model subq-snap-1.3
```

### 2. 在任意 SillyTavern 世界书与聊天记录上本地自测

评测程序在本地运行。纯关键词模式无需联网。启用远程决策模型后，相关聊天内容及世界书候选信息将发送至用户配置的 API。启用 Skill 生成时，世界书条目原文将发送至所配置的生成模型。相关服务可能产生费用。

```bash
# 从聊天记录中分层随机抽样 10 轮进行评测
node scripts/bench_loresense.mjs \
  --worldbook path/to/your_worldbook.json \
  --chat path/to/your_chat.jsonl \
  --sample 10 \
  --threshold 0.50 \
  --decision-base <DECISION_ENDPOINT> \
  --decision-key <API_KEY> \
  --decision-model <MODEL>

# 可选：首次评测时先为任意世界书自动构建通用 Skill V3 缓存（增量落盘）
node scripts/bench_loresense.mjs \
  --worldbook path/to/your_worldbook.json \
  --chat path/to/your_chat.jsonl \
  --sample 10 \
  --skill-cache ./my_skill_v3_cache.json \
  --build-skill \
  --chat-base <OPENAI_COMPAT_BASE_URL> \
  --chat-key <LLM_KEY> \
  --chat-model <LLM_MODEL> \
  --decision-base <DECISION_ENDPOINT> \
  --decision-key <API_KEY> \
  --decision-model <MODEL> \
  --out ./bench_report.json
```

### 常用参数

| 参数 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--worldbook <path>` | SillyTavern 世界书 JSON 路径（省略则跑内置公开示例集） | 内置示例集 |
| `--chat <path>` | SillyTavern 聊天记录 JSONL 路径（配合 `--worldbook` 使用） | - |
| `--sample <N>` | 从有效对话轮次中分层随机抽样 N 轮 | `8` |
| `--turns <a,b,c>` | 指定评测具体楼层号（过滤后的消息索引） | - |
| `--seed <N>` | 随机抽样种子，保证多次对比可复现 | `42` |
| `--threshold <0~1>` | 语义检索通过阈值 | `0.50` |
| `--skill-cache <path>` | 加载/保存通用 Skill V3 索引缓存 JSON | - |
| `--build-skill` | 调用旁路 LLM 增量构建通用 Skill V3 索引 | 关闭 |
| `--out <path>` | 导出完整 JSON 评测报告 | - |

---

## 欢迎贡献测试用例

欢迎通过 PR 向 `benchmarks/` 提交新的**原创/完全脱敏**测试场景（请确保不包含真实私人聊天记录或受版权保护的正文）。每条用例只需包含 `id`、`category`、`expectedIds`、`forbiddenIds` 与最近 2 轮 `messages` 即可直接接入评测。
