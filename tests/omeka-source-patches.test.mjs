import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyExactPatch,
  OMEKA_SOURCE_PATCHES,
  REQUIRED_EXTENSIONS_PATCH,
} from "../scripts/lib/omeka-source-patches.mjs";

const script = fileURLToPath(
  new URL("../scripts/patch-omeka-source.mjs", import.meta.url),
);
const root = mkdtempSync(join(tmpdir(), "omeka-source-patches-"));
after(() => rmSync(root, { recursive: true, force: true }));

// The extension list in application/src/Stdlib/Environment.php of Omeka S
// (identical in 4.1.1, 4.2.1, 4.3.0 and develop).
const UPSTREAM = `    const PHP_REQUIRED_EXTENSIONS = ['fileinfo', 'mbstring', 'PDO', 'pdo_mysql', 'xml'];
`;
const PATCHED = `    const PHP_REQUIRED_EXTENSIONS = ['mbstring', 'PDO', 'pdo_sqlite'];
`;

let stageCounter = 0;
function stage(environmentSource) {
  const dir = join(root, String(stageCounter++));
  const file = join(dir, REQUIRED_EXTENSIONS_PATCH.file);
  mkdirSync(dirname(file), { recursive: true });
  if (environmentSource !== null) {
    writeFileSync(file, environmentSource);
  }
  return { dir, file };
}

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

describe("REQUIRED_EXTENSIONS_PATCH (ADR-0038)", () => {
  it("is the only source patch and asks for what php-wasm has", () => {
    assert.deepEqual(OMEKA_SOURCE_PATCHES, [REQUIRED_EXTENSIONS_PATCH]);
    assert.equal(applyExactPatch(UPSTREAM, REQUIRED_EXTENSIONS_PATCH), PATCHED);
  });
});

describe("applyExactPatch", () => {
  const patch = { name: "p", file: "f.php", from: "old();\n", to: "new();\n" };

  it("replaces the text when it appears exactly once", () => {
    assert.equal(applyExactPatch("a\nold();\nb\n", patch), "a\nnew();\nb\n");
  });

  it("fails when the upstream text is missing", () => {
    assert.throws(
      () => applyExactPatch("a\nb\n", patch),
      /^Error: Cannot apply "p" to f\.php: expected the upstream text exactly once, found it 0 time\(s\)\.$/,
    );
  });

  it("fails when the upstream text is ambiguous", () => {
    assert.throws(
      () => applyExactPatch("old();\nx\nold();\n", patch),
      /found it 2 time\(s\)\./,
    );
    assert.throws(
      () => applyExactPatch("old();\nold();\nold();\n", patch),
      /found it 3 time\(s\)\./,
    );
  });

  it("fails on a tree that is already patched instead of patching twice", () => {
    const once = applyExactPatch(UPSTREAM, REQUIRED_EXTENSIONS_PATCH);
    assert.throws(
      () => applyExactPatch(once, REQUIRED_EXTENSIONS_PATCH),
      /found it 0 time\(s\)\./,
    );
  });

  it("inserts the replacement literally, dollar signs included", () => {
    const dollars = { ...patch, to: "$& $1 $$ $`\n" };
    assert.equal(applyExactPatch("old();\n", dollars), "$& $1 $$ $`\n");
  });
});

describe("patch-omeka-source.mjs", () => {
  it("patches the staged Environment.php in place", () => {
    const { dir, file } = stage(`<?php\n${UPSTREAM}`);
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      "Patched application/src/Stdlib/Environment.php (required-extensions).\n",
    );
    const patched = readFileSync(file, "utf8");
    assert.ok(patched.startsWith("<?php\n"));
    assert.ok(patched.includes(PATCHED));
  });

  it("fails the build, naming the patch, when upstream changed the line", () => {
    const changed = `<?php\n${UPSTREAM.replace("'xml'", "'dom'")}`;
    const { dir, file } = stage(changed);
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /^patch-omeka-source: Cannot apply "required-extensions" to application\/src\/Stdlib\/Environment\.php: expected the upstream text exactly once, found it 0 time\(s\)\.\n$/,
    );
    assert.equal(readFileSync(file, "utf8"), changed);
  });

  it("fails when the file is missing and when no directory is given", () => {
    const missing = run(stage(null).dir);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^patch-omeka-source: ENOENT/);

    const usage = run();
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /^Usage: patch-omeka-source\.mjs </);
  });
});
