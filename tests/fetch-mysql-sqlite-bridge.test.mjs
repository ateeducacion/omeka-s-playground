import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// scripts/fetch-mysql-sqlite-bridge.sh, run as the bundle build runs it, with a
// double of the library and of Composer: no network is used.
const repo = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const root = mkdtempSync(join(tmpdir(), "fetch-bridge-"));
after(() => rmSync(root, { recursive: true, force: true }));

const BUILD_DIST = `mkdir -p "$1/src"
printf a > "$1/src/Engine.php"
printf b > "$1/autoload.php"
printf c > "$1/README.txt"
`;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// Computed apart from the script. Only the PHP files count.
const CHECKSUM = sha256(
  `${sha256("b")}  ./autoload.php\n${sha256("a")}  ./src/Engine.php\n`,
);

const tempDir = () => mkdtempSync(join(root, "dir-"));

function library(buildDist = BUILD_DIST) {
  const dir = tempDir();
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "build-dist.sh"), buildDist);
  return dir;
}

function run(composer, env = {}) {
  const bin = tempDir();
  writeFileSync(join(bin, "composer"), `#!/bin/sh\n${composer}\n`);
  chmodSync(join(bin, "composer"), 0o755);
  const target = join(tempDir(), "library");
  const result = spawnSync(
    "sh",
    [repo("scripts/fetch-mysql-sqlite-bridge.sh"), target],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        MYSQL_SQLITE_BRIDGE_DIR: "",
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        ...env,
      },
    },
  );
  return { result, target };
}

const source = (target) =>
  JSON.parse(readFileSync(join(target, "SOURCE.json"), "utf8"));

describe("fetch-mysql-sqlite-bridge.sh", () => {
  it("installs the version of the lock file and records it", () => {
    // --working-dir has the copy of the lock file.
    const { result, target } =
      run(`for a in "$@"; do case "$a" in --working-dir=*) cd "\${a#*=}" ;; esac; done
test -s composer.json && test -s composer.lock || exit 1
mkdir -p vendor/erseco && cp -R "${library()}" vendor/erseco/mysql-sqlite-bridge`);
    assert.equal(result.status, 0, result.stderr);
    const lock = JSON.parse(
      readFileSync(repo("mysql-sqlite-bridge/composer.lock"), "utf8"),
    );
    assert.deepEqual(source(target), {
      repository: "erseco/mysql-sqlite-bridge",
      ref: lock.packages[0].dist.reference,
      sha256: CHECKSUM,
    });
  });

  it("takes a local checkout without Composer", () => {
    const { result, target } = run("exit 100", {
      MYSQL_SQLITE_BRIDGE_DIR: library(),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(source(target), {
      repository: "erseco/mysql-sqlite-bridge",
      ref: "local",
      sha256: CHECKSUM,
    });
  });

  it("stops the build when the library cannot be installed", () => {
    const failures = [
      [run("exit 100"), 100],
      [run("exit 0"), 1],
      [run("exit 0", { MYSQL_SQLITE_BRIDGE_DIR: tempDir() }), 1],
      [run("exit 0", { MYSQL_SQLITE_BRIDGE_DIR: library("exit 7") }), 7],
    ];
    for (const [{ result, target }, status] of failures) {
      assert.equal(result.status, status, result.stderr);
      assert.ok(!existsSync(join(target, "SOURCE.json")));
    }
  });
});
