#!/usr/bin/env python3
"""
LoreCodex Standalone Packager & Agent Metadata Applier (Zero Dependencies)

Designed for Cloud AI Agents (Gemini App Task, Muse, Grok, Qoder, WorkBuddy, Claude Code)
and CLI power users to:
  1. Apply LLM-synthesized scene summaries, arc summaries, series summaries, character
     aliases, and glossary terms into an offline-split corpus directory safely.
  2. Validate corpus integrity (scene ID alignment, LLM TOC coverage, JSON structure).
  3. Export a single self-contained `<corpus_id>.lorepack.json` file ready for 1-second
     import into SillyTavern / TauriTavern (mobile or desktop) or LoreCodex Workbench.

Usage:
  python3 builders/pack_lorepack.py --corpus-dir ./out/my-book --out my-book.lorepack.json
  python3 builders/pack_lorepack.py --corpus-dir ./out/my-book --apply-meta meta1.json --apply-meta meta2.json --out my-book.lorepack.json
"""

import argparse
import collections
import datetime
import json
import os
import re
import secrets
import sys
import unicodedata

ALLOWED_TONE_TAGS = (
    "战斗/危机",
    "温情/日常",
    "心理/独白",
    "权谋/悬疑",
    "设定/档案",
    "叙事/剧情",
)
_TONE_TAG_KEYWORDS = (
    ("战斗/危机", ("战斗", "危机", "打斗", "交锋", "激战", "追杀", "遇袭", "生死", "斗法")),
    ("温情/日常", ("温情", "日常", "温馨", "休闲", "治愈", "相处", "轻松", "欢快", "撒娇", "发糖")),
    ("心理/独白", ("心理", "独白", "内心", "回忆", "情感", "情绪", "纠葛", "纠结", "迷惘", "感伤", "暧昧", "悲伤", "告别")),
    ("权谋/悬疑", ("权谋", "悬疑", "阴谋", "暗流", "谜团", "揭秘", "推理", "秘密", "密谋", "侦查", "诡秘")),
    ("设定/档案", ("设定", "档案", "世界观", "背景", "资料", "科普", "说明", "介绍")),
    ("叙事/剧情", ("叙事", "剧情", "主线", "推进", "过渡", "转折", "发展")),
)


def normalize_tone_tags(raw, fallback=None, limit=2):
    raw_items = [raw] if isinstance(raw, str) else (list(raw) if isinstance(raw, (list, tuple, set)) else [])
    items = []
    for entry in raw_items:
        text = str(entry or "").strip()
        if not text:
            continue
        for part in re.split(r"[,，、;；|]+", text):
            p = part.strip()
            if p:
                items.append(p)
    out = []
    for s in items:
        matched = s if s in ALLOWED_TONE_TAGS else None
        if not matched:
            for canon, kws in _TONE_TAG_KEYWORDS:
                if any(k in s for k in kws):
                    matched = canon
                    break
        if matched and matched not in out:
            out.append(matched)
            if len(out) >= limit:
                break
    if not out and fallback:
        return normalize_tone_tags(fallback, fallback=None, limit=limit)
    return out[:limit]

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def load_json(path, default=None):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def save_json(path, obj, compact=False):
    abs_path = os.path.abspath(path)
    os.makedirs(os.path.dirname(abs_path), exist_ok=True)
    tmp_path = f"{abs_path}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            if compact:
                json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
            else:
                json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, abs_path)
    except BaseException:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        raise


def merge_alias_groups(existing, incoming):
    groups = []

    def _absorb(g):
        if not isinstance(g, list):
            return
        cleaned = list(dict.fromkeys(str(x).strip() for x in g if str(x).strip()))
        if len(cleaned) < 2:
            return
        cset = {x.lower() for x in cleaned}
        hit_indices = [idx for idx, eg in enumerate(groups) if any(x.lower() in cset for x in eg)]
        if not hit_indices:
            groups.append(cleaned)
            return
        primary = hit_indices[0]
        combined = []
        seen_lower = set()
        for idx in hit_indices:
            for t in groups[idx]:
                tl = t.lower()
                if tl not in seen_lower:
                    seen_lower.add(tl)
                    combined.append(t)
        for t in cleaned:
            tl = t.lower()
            if tl not in seen_lower:
                seen_lower.add(tl)
                combined.append(t)
        groups[primary] = combined
        for idx in reversed(hit_indices[1:]):
            groups.pop(idx)

    for g in (existing or []):
        _absorb(g)
    for g in (incoming or []):
        _absorb(g)
    return groups


def glossary_to_list(val):
    """Normalize glossary to the runtime format: a list of "术语：释义" strings.

    Accepts the list format and the {"术语": "释义"} object format (older SOP); the
    runtime (prompt_builder / browser_engine) drops anything that is not a list.
    """
    if isinstance(val, dict):
        items = []
        for k, v in val.items():
            ks, vs = str(k).strip(), str(v).strip()
            if ks and vs:
                items.append(f"{ks}：{vs}")
            elif ks:
                items.append(ks)
        return items
    if isinstance(val, list):
        return [str(x).strip() for x in val if str(x).strip()]
    return []


def _glossary_head(item):
    for sep in ("：", ":"):
        if sep in item:
            h = item.split(sep, 1)[0].strip().lstrip("- ").lower()
            if h:
                return h
    return item.strip().lstrip("- ").lower()


def merge_glossary(existing, incoming, max_items=0):
    """Merge by term head (the text before "："); a longer definition replaces a shorter one."""
    out, head_idx = [], {}
    for item in glossary_to_list(existing) + glossary_to_list(incoming):
        if len(item) > 240:
            continue
        h = _glossary_head(item)
        if h in head_idx:
            if len(item) > len(out[head_idx[h]]):
                out[head_idx[h]] = item
            continue
        head_idx[h] = len(out)
        out.append(item)
    return out[:max_items] if max_items and max_items > 0 else out


def scene_text(texts_data, nid):
    """tree_texts.json values are {"text": ..., ...} records (older builds stored plain strings)."""
    rec = texts_data.get(nid)
    if isinstance(rec, dict):
        return rec.get("text")
    return rec


def apply_meta_file(index_data, corpus_cfg, meta_path):
    meta = load_json(meta_path)
    if not isinstance(meta, dict):
        raise ValueError(f"Meta file must be a JSON object: {meta_path}")

    scene_updates = meta.get("scene_summaries") or meta.get("scenes") or {}
    arc_updates = meta.get("arc_summaries") or meta.get("arcs") or {}
    series_updates = meta.get("series_summaries") or {}
    alias_updates = meta.get("aliases") or []
    glossary_updates = meta.get("glossary") or {}

    scene_hits = 0
    arc_hits = 0

    for arc in index_data.get("arcs") or []:
        aid = str(arc.get("arc_id") or "")
        arc_updated_desc = False
        if aid and aid in arc_updates:
            val = arc_updates[aid]
            if isinstance(val, str) and val.strip():
                arc["description"] = val.strip()
                arc_updated_desc = True
                arc_hits += 1
            elif isinstance(val, dict):
                desc = str(val.get("summary") or val.get("description") or "").strip()
                if desc:
                    arc["description"] = desc
                    arc_updated_desc = True
                if isinstance(val.get("characters"), list):
                    arc["characters"] = [str(x).strip() for x in val["characters"] if str(x).strip()]
                if isinstance(val.get("key_items"), list):
                    arc["key_items"] = [str(x).strip() for x in val["key_items"] if str(x).strip()]
                if val.get("tone_tags"):
                    arc["tone_tags"] = normalize_tone_tags(val.get("tone_tags"), fallback=arc.get("tone_tags"), limit=3)
                arc_hits += 1
        if arc_updated_desc:
            arc["_llm_desc"] = True

        scenes = arc.get("scenes") or []
        all_done = bool(scenes)
        for sc in scenes:
            nid = str(sc.get("node_id") or "")
            if nid and nid in scene_updates:
                val = scene_updates[nid]
                if isinstance(val, str) and val.strip():
                    sc["summary"] = val.strip()
                    sc["_llm_done"] = True
                    scene_hits += 1
                elif isinstance(val, dict):
                    if str(val.get("title") or "").strip():
                        sc["title"] = str(val["title"]).strip()
                    if str(val.get("summary") or "").strip():
                        sc["summary"] = str(val["summary"]).strip()
                        sc["_llm_done"] = True
                    if isinstance(val.get("characters"), list):
                        sc["characters"] = [str(x).strip() for x in val["characters"] if str(x).strip()]
                    if isinstance(val.get("keywords"), list):
                        sc["keywords"] = [str(x).strip() for x in val["keywords"] if str(x).strip()]
                    if val.get("tone_tags"):
                        sc["tone_tags"] = normalize_tone_tags(val.get("tone_tags"), fallback=sc.get("tone_tags"), limit=2)
                    scene_hits += 1
            if not sc.get("_llm_done"):
                all_done = False

        scene_chars = []
        tone_counter = collections.Counter()
        for sc in scenes:
            for c in sc.get("characters") or []:
                if c not in scene_chars:
                    scene_chars.append(c)
            for t in normalize_tone_tags(sc.get("tone_tags"), limit=2):
                tone_counter[t] += 1
        if scene_chars and not (isinstance(arc_updates.get(aid), dict) and arc_updates[aid].get("characters")):
            arc["characters"] = list(dict.fromkeys(scene_chars + list(arc.get("characters") or [])))
        if tone_counter and not (isinstance(arc_updates.get(aid), dict) and arc_updates[aid].get("tone_tags")):
            arc["tone_tags"] = [k for k, _ in tone_counter.most_common(3)]
        if not (isinstance(arc_updates.get(aid), dict) and arc_updates[aid].get("key_items")):
            scene_titles = [str(sc.get("title") or "").strip() for sc in scenes if str(sc.get("title") or "").strip()]
            if scene_titles:
                arc["key_items"] = list(dict.fromkeys(scene_titles))

        if all_done and scenes:
            arc["_llm_done"] = True
            if len(scenes) == 1:
                arc.pop("_llm_desc", None)
                # Single-scene arcs: the scene summary is the arc description (same as build_novel.py --upgrade).
                if aid not in arc_updates:
                    arc["description"] = str(scenes[0].get("summary") or "").strip() or arc.get("description", "")
                    if scenes[0].get("characters"):
                        arc["characters"] = list(scenes[0]["characters"])
                    if scenes[0].get("tone_tags"):
                        arc["tone_tags"] = list(scenes[0]["tone_tags"])
            else:
                # Multi-scene arcs: description is optional; auto-derive concise milestone string from key_items unless explicitly provided.
                if aid not in arc_updates and not arc_updated_desc and not arc.get("_llm_desc"):
                    if arc.get("key_items"):
                        arc["description"] = " · ".join(str(x).strip() for x in arc["key_items"] if str(x).strip())
                arc.pop("_llm_desc", None)

    if isinstance(series_updates, dict) and series_updates:
        ss = index_data.setdefault("series_summaries", {})
        for k, v in series_updates.items():
            ks = str(k).strip()
            vs = str(v).strip()
            if ks and vs:
                ss[ks] = vs

    if alias_updates:
        merged_aliases = merge_alias_groups(
            corpus_cfg.get("aliases") or index_data.get("aliases") or [],
            alias_updates,
        )
        corpus_cfg["aliases"] = merged_aliases
        index_data["aliases"] = merged_aliases

    if glossary_to_list(glossary_updates):
        gl = merge_glossary(corpus_cfg.get("glossary") or index_data.get("glossary") or [], glossary_updates)
        corpus_cfg["glossary"] = gl
        index_data["glossary"] = gl

    known_scenes = {str(sc.get("node_id")) for a in index_data.get("arcs") or [] for sc in a.get("scenes") or []}
    known_arcs = {str(a.get("arc_id")) for a in index_data.get("arcs") or []}
    unknown_scenes = [k for k in scene_updates if str(k) not in known_scenes]
    unknown_arcs = [k for k in arc_updates if str(k) not in known_arcs]
    return scene_hits, arc_hits, unknown_scenes, unknown_arcs


def recompute_stats(index_data, texts_data, allow_legacy_promote=True):
    arcs = index_data.get("arcs") or []
    old_stats = index_data.get("stats") or {}
    has_explicit_flag = any(
        "_llm_done" in a or any("_llm_done" in s for s in (a.get("scenes") or []))
        for a in arcs
    )
    # Legacy corpora built before _llm_done existed omit llm_scenes/llm_arcs in stats and carry no explicit flags.
    legacy_pre_flag = allow_legacy_promote and not has_explicit_flag and "llm_scenes" not in old_stats and "llm_arcs" not in old_stats
    total_scenes = 0
    llm_scenes = 0
    llm_arcs = 0
    total_chars = 0
    max_order = 0
    missing_texts = []

    for arc in arcs:
        ord_val = arc.get("order")
        if isinstance(ord_val, (int, float)) and ord_val > max_order:
            max_order = int(ord_val)
        scenes = arc.get("scenes") or []
        arc_done = bool(scenes)
        for sc in scenes:
            total_scenes += 1
            nid = str(sc.get("node_id") or "")
            txt = scene_text(texts_data, nid)
            if txt is None:
                missing_texts.append(nid)
                chars = int(sc.get("chars") or 0)
            else:
                chars = len(txt)
                sc["chars"] = chars
            total_chars += chars
            has_summary = bool(str(sc.get("summary") or "").strip())
            sc_done = bool(sc.get("_llm_done")) or (legacy_pre_flag and sc.get("_llm_done") is not False and has_summary)
            if sc_done and has_summary:
                sc["_llm_done"] = True
                llm_scenes += 1
            else:
                arc_done = False
        if arc_done and scenes:
            if len(scenes) == 1 or arc.get("_llm_done") or not legacy_pre_flag or arc.get("_llm_done") is not False:
                arc["_llm_done"] = True
                llm_arcs += 1

    stats = index_data.setdefault("stats", {})
    stats["arcs"] = len(arcs)
    stats["scenes"] = total_scenes
    stats["llm_arcs"] = llm_arcs
    stats["llm_scenes"] = llm_scenes
    stats["total_chars"] = total_chars
    if max_order > 0:
        stats["max_order"] = max_order

    return {
        "arcs": len(arcs),
        "scenes": total_scenes,
        "llm_arcs": llm_arcs,
        "llm_scenes": llm_scenes,
        "total_chars": total_chars,
        "missing_texts": missing_texts,
    }


def main():
    parser = argparse.ArgumentParser(
        description="Apply Agent-synthesized metadata and package a LoreCodex corpus into a single .lorepack.json file."
    )
    parser.add_argument("--corpus-dir", required=True, help="Path to corpus directory containing tree_index.json & tree_texts.json")
    parser.add_argument(
        "--apply-meta",
        action="append",
        default=[],
        help="Optional JSON file(s) containing scene_summaries, arc_summaries, series_summaries, aliases, glossary (repeatable)",
    )
    parser.add_argument("--out", default="", help="Output .lorepack.json (or .loreindex.json with --index-only) path")
    parser.add_argument("--index-only", action="store_true", help="Strip full scene texts and export a copyright-safe .loreindex.json bundle with compact per-scene anchors")
    parser.add_argument("--pretty", action="store_true", help="Pretty-print output JSON instead of compact single-line JSON")
    parser.add_argument("--strict", action="store_true", help="Exit non-zero if any scene node_id is missing from tree_texts.json")
    args = parser.parse_args()

    cdir = os.path.abspath(args.corpus_dir)
    idx_path = os.path.join(cdir, "tree_index.json")
    txt_path = os.path.join(cdir, "tree_texts.json")
    cfg_path = os.path.join(cdir, "corpus.json")
    graph_path = os.path.join(cdir, "graph.json")

    if not os.path.exists(idx_path) or not os.path.exists(txt_path):
        print(f"[pack_lorepack] ERROR: missing tree_index.json or tree_texts.json in {cdir}", file=sys.stderr)
        sys.exit(2)

    index_data = load_json(idx_path)
    texts_data = load_json(txt_path)
    corpus_cfg = load_json(cfg_path, default={}) or {}
    graph_data = load_json(graph_path, default=[])
    if not isinstance(graph_data, list):
        graph_data = []

    cid = str(corpus_cfg.get("id") or index_data.get("corpus_id") or os.path.basename(cdir)).strip()
    cname = str(corpus_cfg.get("name") or index_data.get("corpus_name") or cid).strip()
    corpus_cfg.setdefault("id", cid)
    corpus_cfg.setdefault("name", cname)
    index_data.setdefault("corpus_id", cid)
    index_data.setdefault("corpus_name", cname)

    total_scene_hits = 0
    total_arc_hits = 0
    unknown_total = 0
    for mp in args.apply_meta:
        sh, ah, bad_sc, bad_arc = apply_meta_file(index_data, corpus_cfg, mp)
        total_scene_hits += sh
        total_arc_hits += ah
        print(f"[pack_lorepack] applied {mp}: scenes={sh}, arcs={ah}")
        if bad_sc or bad_arc:
            unknown_total += len(bad_sc) + len(bad_arc)
            print(
                f"[pack_lorepack] WARN: {mp} has ids not in tree_index.json (ignored): "
                f"node_ids={bad_sc[:8]} arc_ids={bad_arc[:8]}",
                file=sys.stderr,
            )

    summary = recompute_stats(index_data, texts_data, allow_legacy_promote=not bool(args.apply_meta))

    if args.apply_meta and unknown_total and args.strict:
        sys.exit(4)

    if summary["missing_texts"]:
        msg = f"[pack_lorepack] WARN: {len(summary['missing_texts'])} scene(s) missing in tree_texts.json: {summary['missing_texts'][:5]}"
        print(msg, file=sys.stderr)
        if args.strict:
            sys.exit(3)

    if args.apply_meta:
        save_json(idx_path, index_data, compact=False)
        save_json(cfg_path, corpus_cfg, compact=False)
        manifest_path = os.path.join(cdir, "batches", "manifest.json")
        if os.path.exists(manifest_path):
            # Keep slice_batches.py progress in sync with the summaries just applied.
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            from slice_batches import refresh_manifest_status, print_status

            manifest = refresh_manifest_status(load_json(manifest_path), index_data)
            save_json(manifest_path, manifest)
            print_status(manifest)

    if args.index_only:
        def _norm_anchor(txt):
            return "".join(ch.lower() for ch in str(txt or "") if unicodedata.category(ch)[0] in ("L", "N"))

        anchors = {}
        for arc in index_data.get("arcs") or []:
            for sc in arc.get("scenes") or []:
                nid = str(sc.get("node_id") or "")
                if not nid:
                    continue
                raw_txt = scene_text(texts_data, nid) or ""
                norm = _norm_anchor(raw_txt)
                anchors[nid] = {
                    "arc_id": str(arc.get("arc_id") or ""),
                    "arc_title": str(arc.get("title") or ""),
                    "order": sc.get("order") if sc.get("order") is not None else arc.get("order"),
                    "chars": len(raw_txt),
                    "head": norm[:24],
                    "tail": norm[-24:] if len(norm) > 24 else norm,
                }
        out_path = os.path.abspath(args.out) if args.out else os.path.abspath(f"{cid}.loreindex.json")
        pack = {
            "format": "lorecodex-index-v1",
            "id": cid,
            "corpus_id": cid,
            "corpus_name": cname,
            "config": corpus_cfg,
            "indexData": index_data,
            "graphData": graph_data,
            "anchors": anchors,
            "exportedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
        }
    else:
        out_path = os.path.abspath(args.out) if args.out else os.path.abspath(f"{cid}.lorepack.json")
        pack = {
            "format": "lorecodex-pack-v2",
            "id": cid,
            "corpus_id": cid,
            "corpus_name": cname,
            "config": corpus_cfg,
            "indexData": index_data,
            "textsData": texts_data,
            "graphData": graph_data,
            "exportedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
        }
    save_json(out_path, pack, compact=(not args.pretty))
    size_kb = os.path.getsize(out_path) / 1024.0
    cov = (summary["llm_scenes"] / summary["scenes"] * 100.0) if summary["scenes"] else 0.0
    mode_tag = "index-only" if args.index_only else "full"
    print(
        f"[pack_lorepack] DONE ({mode_tag}): {out_path} ({size_kb:.1f} KB) | "
        f"arcs={summary['arcs']}, scenes={summary['scenes']}, "
        f"llm_toc={summary['llm_scenes']}/{summary['scenes']} ({cov:.1f}%), "
        f"aliases={len(corpus_cfg.get('aliases') or [])}, "
        f"glossary={len(corpus_cfg.get('glossary') or {})}"
    )


if __name__ == "__main__":
    main()
