# LoreCodex Cloud Builder Kit — Agent Execution SOP

You have been given this zero-dependency Python builder kit alongside one or more user source files (`.txt`, `.epub`, `.md` novels, and/or SillyTavern worldbook/character card `.json`).
Your goal is to build a high-quality, ready-to-import **`<corpus_id>.lorepack.json`** file for LoreCodex.

## Workflow (5 Steps)

### Step 1: Offline Split & Structure Preflight
Run the zero-dependency Python splitter first (never spend external API calls before checking structure):
```bash
python3 builders/build_novel.py --input "<source_file>" --corpus-id "<slug>" --name "<Book Title>" --no-llm --out-dir ./out
```
- If the user also provided a SillyTavern worldbook or V2 character card `.json`, merge it into the same corpus:
  ```bash
  python3 builders/build_lore.py --input "<worldbook.json>" --corpus-id "<slug>" --merge-into ./out/<slug>
  ```
- Inspect the `[build_novel] preflight:` line. If `series` looks wrong because the book uses Markdown `# Volume` headings, re-run with `--h1-is-volume`. If scraped web noise remains, use `--strip-block "start=<RE>||end=<RE>"`.

### Step 2: Slice Into Batches
`tree_texts.json` holds the whole book in one file (tens of MB for a long novel). **Do not open it directly.** Slice it into numbered batches of bounded size:
```bash
python3 builders/slice_batches.py --corpus-dir ./out/<slug> --batch-chars 40000
```
This writes `./out/<slug>/batches/batch_001.md ...` (each scene under a `## [node_id=XXXX]` heading, grouped under `# 篇章 [arc_id=XXXX]`) and `batches/manifest.json` (batch → node_ids, arcs, series, chars, status). Lower `--batch-chars` if one batch does not fit comfortably in your context.

### Step 3: Summarize One Batch at a Time (Loop)
Repeat until every batch is done:
1. Run `python3 builders/slice_batches.py --corpus-dir ./out/<slug> --status` and take the `next:` batch.
2. Read **only** that `batches/batch_NNN.md`. Never write a summary for a scene you have not read in this batch.
3. Write `batches/meta_NNN.json`:
   - `scene_summaries`: **exactly** the node_ids listed at the top of the batch file — one entry each, no extra ids. Each entry must include:
     - `title` (**required**, 6–14 chars): concrete event title naming key character(s) and irreversible plot turn/action (never generic labels like "回忆" or "第1节"; these titles are automatically aggregated into arc `key_items` so the Agent can pick arcs and milestones without reading prose).
     - `summary`: 80–150 Chinese (or source-language) characters, resolving pronouns ("他/她/对方") into canonical names, preserving key events, places, concrete items/works/codewords/nicknames and turns, and explicitly noting any flashbacks or past events/relationships mentioned in dialogue.
     - `characters`: characters present or explicitly mentioned.
     - `tone_tags`: 1–2 canonical tags strictly from `["战斗/危机", "温情/日常", "心理/独白", "权谋/悬疑", "设定/档案", "叙事/剧情"]`.
   - `arc_summaries` *(optional)*: multi-scene arc `key_items`, `characters`, `tone_tags`, and a concise milestone `description` are automatically derived from scene titles and metadata (single-scene arcs reuse their scene summary). Only include `arc_summaries` if you want to override a specific arc's description.
   - `series_summaries`: for each volume listed under "本批结束的分卷", first run `python3 builders/slice_batches.py --corpus-dir ./out/<slug> --digest-series "<卷名>"` to see all summaries written for it, then write a 60–120 character overview.
   - `aliases` / `glossary`: add what this batch introduces (they are merged across batches).
4. Apply it right away:
   ```bash
   python3 builders/pack_lorepack.py --corpus-dir ./out/<slug> --apply-meta ./out/<slug>/batches/meta_NNN.json --out <slug>.lorepack.json --strict
   ```
   This writes the summaries into `tree_index.json` and updates `manifest.json`. A non-zero exit or a `WARN` line means an id in your meta file does not exist, or some node_ids are still missing: fix `meta_NNN.json` and apply it again before moving on.
5. If the session is interrupted, start a new one and continue from step 1: progress lives in the files, not in your memory.

Schema of `meta_NNN.json`:
```json
{
  "scene_summaries": {
    "0002": { "title": "6-14字具体事件标题（必填）", "summary": "...", "characters": ["角色A", "角色B"], "tone_tags": ["温情/日常"], "keywords": ["关键词"] }
  },
  "series_summaries": {
    "第一卷": "..."
  },
  "aliases": [
    ["本名", "化名", "外号"]
  ],
  "glossary": [
    "专有名词：简明释义"
  ]
}
```
*(If the user explicitly supplied an external API key and asked to use it, write `chatBase`, `chatKey`, and `chatModel` into a `config.json` file and run `python3 builders/build_novel.py --upgrade --corpus-id <slug> --out-dir ./out --config <config.json> --workers 8` to skip Steps 2–3.)*

### Step 4: Final Export & Coverage Check
After the last batch, export once more without new meta files:
```bash
python3 builders/pack_lorepack.py --corpus-dir ./out/<slug> --out <slug>.lorepack.json --strict
```
- *(Optional, copyright-safe Workshop sharing)* Also export an index-only anchor bundle (strips full text, keeps directory + summaries + anchors for local stitching):
  ```bash
  python3 builders/pack_lorepack.py --corpus-dir ./out/<slug> --index-only --out <slug>.loreindex.json --strict
  ```
Verify `llm_toc=X/Y (100.0%)` and that `slice_batches.py --status` reports all batches done. Exit code must be `0`.

### Step 5: Deliver to User
Provide the generated **`<slug>.lorepack.json`** (and `<slug>.loreindex.json` if requested) to the user for download, along with a short summary (volumes, arcs, scenes, aliases count, glossary count).
