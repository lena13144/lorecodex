# 同一本世界书，三种选法

给三种方法看同一段对话和同一本世界书，看看谁找到了该用的资料，谁又多带了一份无关的清单。

- **关键词**：在两条消息里找触发词。免费，可离线运行。
- **Agentic**：让聊天模型一次看完候选目录，直接列出要用的条目。
- **LoreSense**：让评分模型逐条判断需要程度，达到指定分数就选中。

## 第一次用

1. 下载 [独立测试包](https://github.com/lena13144/lorecodex/releases/download/v4.4.0-experimental.1/LoreSense-Bench-standalone.zip)，解压，安装 Node.js 18 或以上。无需酒馆或插件。
2. Windows 双击 **Start.cmd**。其他系统在解压目录运行 `node scripts/bench_loresense.mjs --menu`。
3. 选 **1** 可先离线看看。选 **2** 同时比较三种方法，按提示分别填写聊天模型和评分模型的地址、名称、密钥。聊天模型需要支持 OpenAI 格式的 JSON 回答，评分模型可用 SubQ。密钥输入时不显示，也不写进报告。
4. 可以跑内置的 9 个故事、选择自己的世界书 JSON 和聊天 JSONL，或打开自己标注的测试文件。第一次建议只测一个场景，输入 `metaphor_alias`，看看只叫外号能不能找到人。
5. 看屏幕上的结果。完整报告保存在当前目录的 report-时间戳.json 中。

**费用和隐私**：三方测试会把同一轮的对话及候选资料分别发给两家服务，资料可能含条目原文。每轮聊天模型请求一次，评分模型默认每 16 条请求一次，失败时可能重试。请先使用公开样本。报告含条目名，分享前请脱敏。

## 怎么读结果

聊天记录只取上一条角色回复和本轮用户输入。自定义场景也可只给一句用户输入。三方共用可选条目，跳过关闭、常驻、外部索引及被本轮排除的条目。只比较选条，不模拟跨轮状态、延迟、互斥组和随机概率。关键词是工具内的扫描结果。Agentic 采用先排序再让聊天模型选编号的方式，未运行第三方插件。三方都不会看到答案标注。

- **找回 2/3** 表示三条应该用的资料里找到了两条。**误选**只统计事先明确标为不该出现的条目。
- **字符数**是所选条目的正文长度，未计算完整提示词或费用。自己的聊天没有答案时，只列选了什么、多少条和多少字。
- 任一方失败、编号越界或切换到其他方法，该轮从三方汇总一起移除。合法的空选择仍参与统计。报告保留每轮结果，未全部完成时退出码为 2。

## 自己改，自己测

复制 `benchmarks/loresense_public_sample.json`，修改条目摘要或场景。每个场景用 messages 记录一至两条消息，expectedIds 填应该选的编号，forbiddenIds 填不该选的编号。改好后从菜单选择「自定义标注集」。独立包中的 `scripts/bench_agentic.mjs` 和 `engine/loresense/retrieval_engine.js` 分别控制两种模型的选条方式。

命令行也能用。离线运行 `node scripts/bench_loresense.mjs --offline`，内置关键词结果应为找回 16/18、误选 5 次。用 `node scripts/verify_loresense_bench.mjs` 离线检查程序，里面的模型回答都是模拟的。

自动比较时，分别设置环境变量 LORESENSE_AGENT_BASE、LORESENSE_AGENT_MODEL、LORESENSE_AGENT_KEY 和 LORESENSE_DECISION_BASE、LORESENSE_DECISION_MODEL、LORESENSE_DECISION_KEY。再运行以下任一命令：

```sh
node scripts/bench_loresense.mjs --compare --out report.json
node scripts/bench_loresense.mjs --compare --suite mine.json --case metaphor_alias --out one.json
node scripts/bench_loresense.mjs --compare --worldbook book.json --chat chat.jsonl --sample 5 --seed 42 --out five.json
```

可用 `--turns 19,31` 指定过滤后的用户消息下标，`--threshold 0.50` 修改评分线，`--skill-cache cache.json` 加载同一份条目摘要。可选的 `--build-skill` 会把世界书原文发送给另行配置的 LORESENSE_CHAT_BASE、LORESENSE_CHAT_MODEL、LORESENSE_CHAT_KEY 生成摘要，可能另行计费。只有维护者从仓库打包才需要 Python，运行 `python scripts/pack_loresense_bench.py`。
