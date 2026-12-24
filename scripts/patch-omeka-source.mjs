#!/usr/bin/env node

// Apply the exact-text source patches to a staged Omeka S tree.
//
// Usage: node scripts/patch-omeka-source.mjs <staged Omeka directory>
//
// Exits non-zero, naming the patch, when the upstream text it replaces is not
// found exactly once. See scripts/lib/omeka-source-patches.mjs.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyExactPatch,
  OMEKA_SOURCE_PATCHES,
} from "./lib/omeka-source-patches.mjs";

const stageDir = process.argv[2];
if (!stageDir) {
  console.error("Usage: patch-omeka-source.mjs <staged Omeka directory>");
  process.exit(2);
}

try {
  for (const patch of OMEKA_SOURCE_PATCHES) {
    const path = join(stageDir, patch.file);
    writeFileSync(path, applyExactPatch(readFileSync(path, "utf8"), patch));
    console.error(`Patched ${patch.file} (${patch.name}).`);
  }
} catch (error) {
  console.error(`patch-omeka-source: ${error.message}`);
  process.exit(1);
}
