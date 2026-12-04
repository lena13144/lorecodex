#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'ui');
const DST = path.join(ROOT, 'extension', 'st-tree-lore', 'ui');
const PRESERVE = new Set(['demo-chronicles.lorepack.json']);

const DRY_RUN = process.argv.includes('--dry-run');
const removed = [];

function syncDir(srcDir, dstDir, isRoot = false) {
  if (!DRY_RUN) fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((e) => e.name));

  // Copy/recurse first so an IO failure mid-sync never leaves a half-deleted destination.
  for (const ent of srcEntries) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) syncDir(s, d, false);
    else if (!DRY_RUN) fs.copyFileSync(s, d);
  }

  if (fs.existsSync(dstDir)) {
    for (const ent of fs.readdirSync(dstDir, { withFileTypes: true })) {
      if (isRoot && PRESERVE.has(ent.name)) continue;
      if (!srcNames.has(ent.name)) {
        const target = path.join(dstDir, ent.name);
        removed.push(path.relative(ROOT, target));
        if (!DRY_RUN) fs.rmSync(target, { recursive: true, force: true });
      }
    }
  }
}

syncDir(SRC, DST, true);
if (removed.length) {
  console.log(`${DRY_RUN ? '[dry-run] Would remove' : 'Removed'} ${removed.length} stale path(s): ${removed.join(', ')}`);
}
console.log(`${DRY_RUN ? '[dry-run] Would sync' : 'Synced'} ${path.relative(ROOT, SRC)} -> ${path.relative(ROOT, DST)}`);
