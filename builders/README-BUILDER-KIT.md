# LoreCodex 云端 AI 拆书工具包

本目录/压缩包是 **完全解耦的纯 Python 零依赖拆书工具包**，专为 **Gemini App Task、Muse、Grok、Qoder、WorkBuddy、Claude** 等带云端沙盒的 AI 工具设计。

无需在手机或电脑上折腾环境，也无需额外填外部 API Key——把本包和小说一起发给云端 AI，让它直接用自身算力切树、把精力集中在每一幕的具体事件标题与细节摘要、打氛围标签、提炼人物别名表（篇章层的 `characters` 与 `key_items` 由脚本自动聚合，无需浪费算力写散文式篇章总览），并输出单文件 **`.lorepack.json`**（或版权安全的 **`.loreindex.json`**）供酒馆 1 秒导入。

## 30 秒使用方式

1. 将 **`lorecodex-cloud-builder-kit-*.zip`**（或本 `builders/` 目录）和你的小说文件（`.txt` / `.epub` / `.md`，可选附带世界书 `.json`）一起上传给云端 AI。
2. 发送下面这段提示词即可：

```text
请解压附件中的 lorecodex-cloud-builder-kit，严格按照里面的 AGENT_INSTRUCTIONS.md 执行拆书流程：
1. 先用 builders/build_novel.py --no-llm 离线切分我上传的小说（若附带世界书请一并合并）；
2. 用 builders/slice_batches.py 把原文切成批次，每次只读一批，把精力集中在每一幕的具体事件标题与细节摘要（消解代词、记录回忆/伏笔线索）、氛围标签(tone_tags)、人物别名对照表(aliases)和专有术语表(glossary)；篇章层无需撰写散文式长段总览，由脚本自动聚合 characters 与 key_items；
3. 每写完一批就用 builders/pack_lorepack.py --apply-meta 回填校验，全部完成后打包输出最终的 .lorepack.json（如需上传创意工坊分享，可加 --index-only 同时输出不含正文的 .loreindex.json）供我下载。
```

长篇小说会分很多批完成。如果会话中断或上下文用完，换一个新会话，重新上传工具包和上次的 `out` 目录，说“按 `AGENT_INSTRUCTIONS.md` 继续 LoreCodex 拆书”，它会从 `batches/manifest.json` 记录的进度接着做。

3. 下载云端 AI 生成的 `.lorepack.json`（或 `.loreindex.json`），在 SillyTavern / TauriTavern 中打开 **LoreCodex 大面板 → 导入**，1 秒导入即可使用。
