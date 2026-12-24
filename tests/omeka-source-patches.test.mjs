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
  MYSQL_SHIM_ENVIRONMENT_PATCH,
  OMEKA_SOURCE_PATCHES,
} from "../scripts/lib/omeka-source-patches.mjs";

const script = fileURLToPath(
  new URL("../scripts/patch-omeka-source.mjs", import.meta.url),
);
const root = mkdtempSync(join(tmpdir(), "omeka-source-patches-"));
after(() => rmSync(root, { recursive: true, force: true }));

// The lines around the extension check in application/src/Stdlib/Environment.php
// of the Omeka S fork (identical in the 4.1, 4.2, 4.3 and develop branches).
const UPSTREAM = `        // Check for the appropriate DB extension
        $requiredDbExtension = $isSqlite ? 'pdo_sqlite' : 'pdo_mysql';
        if (!extension_loaded($requiredDbExtension)) {
            $this->errorMessages[] = new Message(
                'Omeka requires the PHP extension %s, but it is not loaded.', // @translate
                $requiredDbExtension
            );
        }
`;
const PATCHED_LINE =
  "        $requiredDbExtension = ($isSqlite || $connection->getDriver() instanceof \\MysqlShim\\Doctrine\\Dbal2\\Driver) ? 'pdo_sqlite' : 'pdo_mysql';\n";

let stageCounter = 0;
function stage(environmentSource) {
  const dir = join(root, String(stageCounter++));
  const file = join(dir, MYSQL_SHIM_ENVIRONMENT_PATCH.file);
  mkdirSync(dirname(file), { recursive: true });
  if (environmentSource !== null) {
    writeFileSync(file, environmentSource);
  }
  return { dir, file };
}

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

describe("MYSQL_SHIM_ENVIRONMENT_PATCH (ADR-0037)", () => {
  it("targets Omeka's environment check and is the only source patch", () => {
    assert.equal(
      MYSQL_SHIM_ENVIRONMENT_PATCH.file,
      "application/src/Stdlib/Environment.php",
    );
    assert.equal(
      MYSQL_SHIM_ENVIRONMENT_PATCH.name,
      "mysql-shim-environment-check",
    );
    assert.deepEqual(OMEKA_SOURCE_PATCHES, [MYSQL_SHIM_ENVIRONMENT_PATCH]);
  });

  it("requires pdo_sqlite instead of pdo_mysql for the library's driver only", () => {
    const patched = applyExactPatch(UPSTREAM, MYSQL_SHIM_ENVIRONMENT_PATCH);
    assert.ok(patched.includes(PATCHED_LINE));
    assert.ok(
      !patched.includes("$requiredDbExtension = $isSqlite ? 'pdo_sqlite'"),
    );
    // Every other line of the check is untouched: a real MySQL connection
    // still needs pdo_mysql, and the extension is still verified.
    const [before, after] = UPSTREAM.split(MYSQL_SHIM_ENVIRONMENT_PATCH.from);
    assert.ok(patched.startsWith(before));
    assert.ok(patched.endsWith(after));
    assert.equal(
      patched,
      `${before}        // Omeka S Playground: the MySQL-on-SQLite driver runs on pdo_sqlite.\n${PATCHED_LINE}${after}`,
    );
  });

  it("names the driver class exactly as the library declares it", () => {
    assert.ok(
      MYSQL_SHIM_ENVIRONMENT_PATCH.to.includes(
        "instanceof \\MysqlShim\\Doctrine\\Dbal2\\Driver)",
      ),
    );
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
    const once = applyExactPatch(UPSTREAM, MYSQL_SHIM_ENVIRONMENT_PATCH);
    assert.throws(
      () => applyExactPatch(once, MYSQL_SHIM_ENVIRONMENT_PATCH),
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
      "Patched application/src/Stdlib/Environment.php (mysql-shim-environment-check).\n",
    );
    const patched = readFileSync(file, "utf8");
    assert.ok(patched.startsWith("<?php\n"));
    assert.ok(patched.includes(PATCHED_LINE));
  });

  it("fails the build, naming the patch, when upstream changed the line", () => {
    const changed = `<?php\n${UPSTREAM.replace("$isSqlite ?", "$isSqlite  ?")}`;
    const { dir, file } = stage(changed);
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /^patch-omeka-source: Cannot apply "mysql-shim-environment-check" to application\/src\/Stdlib\/Environment\.php: expected the upstream text exactly once, found it 0 time\(s\)\.\n$/,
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
