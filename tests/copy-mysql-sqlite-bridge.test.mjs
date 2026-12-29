import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// scripts/copy-mysql-sqlite-bridge.sh, run as the bundle build runs it, in a
// project of its own with a double of the npm package.
const script = fileURLToPath(
  new URL("../scripts/copy-mysql-sqlite-bridge.sh", import.meta.url),
);
const root = mkdtempSync(join(tmpdir(), "copy-bridge-"));
after(() => rmSync(root, { recursive: true, force: true }));

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// Computed apart from the script. Only the PHP files count.
const CHECKSUM = sha256(
  `${sha256("b")}  ./autoload.php\n${sha256("c")}  ./mysqli.php\n${sha256("a")}  ./src/Engine.php\n${sha256("d")}  ./translator/load.php\n`,
);

function library(dir) {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "translator"));
  writeFileSync(join(dir, "src/Engine.php"), "a");
  writeFileSync(join(dir, "autoload.php"), "b");
  writeFileSync(join(dir, "mysqli.php"), "c");
  writeFileSync(join(dir, "translator/load.php"), "d");
  writeFileSync(join(dir, "LICENSE"), "e");
  writeFileSync(join(dir, "THIRD-PARTY-NOTICES.txt"), "f");
  return dir;
}

function run(project, env = {}) {
  mkdirSync(join(project, "scripts"), { recursive: true });
  const copy = join(project, "scripts/copy-mysql-sqlite-bridge.sh");
  copyFileSync(script, copy);
  const target = join(project, "out/library");
  const result = spawnSync("sh", [copy, target], {
    encoding: "utf8",
    env: { ...process.env, MYSQL_SQLITE_BRIDGE_DIR: "", ...env },
  });
  return { result, target };
}

const project = () => mkdtempSync(join(root, "project-"));
const source = (target) =>
  JSON.parse(readFileSync(join(target, "SOURCE.json"), "utf8"));

describe("copy-mysql-sqlite-bridge.sh", () => {
  it("copies the npm package and records its version", () => {
    const dir = project();
    const installed = library(
      join(dir, "node_modules/@erseco/mysql-sqlite-bridge"),
    );
    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({ name: "x", version: "1.2.3" }, null, 2),
    );
    // What a version before left there goes away.
    mkdirSync(join(dir, "out/library/src"), { recursive: true });
    writeFileSync(join(dir, "out/library/src/Old.php"), "old");

    const { result, target } = run(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(source(target), {
      package: "@erseco/mysql-sqlite-bridge",
      version: "1.2.3",
      sha256: CHECKSUM,
    });
    assert.ok(existsSync(join(target, "THIRD-PARTY-NOTICES.txt")));
    assert.ok(!existsSync(join(target, "package.json")));
  });

  it("takes a local checkout instead", () => {
    const { result, target } = run(project(), {
      MYSQL_SQLITE_BRIDGE_DIR: library(join(project(), "checkout")),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(source(target).version, "local");
    assert.equal(source(target).sha256, CHECKSUM);
  });

  it("stops when the library is not there, or a part of it", () => {
    const missing = run(project());
    assert.equal(missing.result.status, 1);
    assert.match(missing.result.stderr, /Run npm ci first/u);

    const half = library(join(project(), "checkout"));
    rmSync(join(half, "mysqli.php"));
    const { result, target } = run(project(), {
      MYSQL_SQLITE_BRIDGE_DIR: half,
    });
    assert.notEqual(result.status, 0);
    assert.ok(!existsSync(join(target, "SOURCE.json")));
  });

  it("stops when it cannot compute the checksum of a file", () => {
    const bin = project();
    // It fails with a file, and not with what comes through a pipe.
    writeFileSync(
      join(bin, "shasum"),
      '#!/bin/sh\n[ $# -eq 2 ] || exit 1\nprintf "%064d  -\\n" 0\n',
      { mode: 0o755 },
    );
    const { result, target } = run(project(), {
      MYSQL_SQLITE_BRIDGE_DIR: library(join(project(), "checkout")),
      PATH: `${bin}:${process.env.PATH}`,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not compute the checksum/u);
    assert.ok(!existsSync(join(target, "SOURCE.json")));
  });
});
