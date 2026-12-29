import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// scripts/fetch-mysql-shim.sh, run as the bundle build runs it. The library is
// a double: a directory with the two files the script checks and a
// bin/build-dist.sh that records how it was called. No network is used; the
// download branch is exercised from a tarball already in the cache.
const script = fileURLToPath(
  new URL("../scripts/fetch-mysql-shim.sh", import.meta.url),
);
const root = mkdtempSync(join(tmpdir(), "fetch-mysql-shim-"));
after(() => rmSync(root, { recursive: true, force: true }));

const NULL_ID = "0".repeat(40);
const REF = "0123456789abcdef0123456789abcdef01234567";

const BUILD_DIST = `#!/bin/sh
set -eu
TARGET=$1
mkdir -p "$TARGET/src/Doctrine/Dbal2" "$TARGET/translator" "$MYSQL_SHIM_CACHE_DIR"
printf '%s' "\${FAKE_LABEL:-local}" > "$TARGET/autoload.php"
: > "$TARGET/src/Doctrine/Dbal2/Driver.php"
if [ "\${FAKE_BROKEN:-}" != "1" ]; then : > "$TARGET/translator/load.php"; fi
printf '%s\\n' "$PHP" > "$TARGET/php-binary.txt"
ls "$MYSQL_SHIM_CACHE_DIR" > "$TARGET/cache-seen.txt"
if [ ! -f "$MYSQL_SHIM_CACHE_DIR/translator-1.zip" ]; then
  printf 'zip' > "$MYSQL_SHIM_CACHE_DIR/translator-1.zip"
fi
`;

let counter = 0;
function tempDir(name) {
  const dir = join(root, `${counter++}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function fakeLibrary(dir, { buildDist = BUILD_DIST } = {}) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "autoload.php"), "<?php");
  if (buildDist !== null) {
    writeFileSync(join(dir, "bin", "build-dist.sh"), buildDist);
    chmodSync(join(dir, "bin", "build-dist.sh"), 0o755);
  }
  return dir;
}

// The checksum of SOURCE.json, computed apart from the script.
function checksum(target, paths) {
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  return sha256(
    paths
      .map((path) => `${sha256(readFileSync(join(target, path)))}  ./${path}\n`)
      .join(""),
  );
}

function run(args, env = {}) {
  const clean = { ...process.env };
  for (const key of [
    "MYSQL_SHIM_DIR",
    "MYSQL_SHIM_REF",
    "MYSQL_SHIM_CACHE_DIR",
    "PHP",
  ]) {
    delete clean[key];
  }
  return spawnSync("sh", [script, ...args], {
    encoding: "utf8",
    env: { ...clean, ...env },
  });
}

describe("fetch-mysql-shim.sh", () => {
  it("pins the library to one full commit id in one place", () => {
    const source = readFileSync(script, "utf8");
    const pinned = source.match(
      /^MYSQL_SHIM_PINNED_REF="([0-9a-f]{40})"$/mu,
    )?.[1];
    assert.equal(pinned?.length, 40);
    // A real commit: the script itself refuses the all-zero id.
    assert.notEqual(pinned, NULL_ID);
    assert.equal(source.split("MYSQL_SHIM_PINNED_REF=").length, 2);
    // The id itself is written once, so replacing it cannot miss a copy.
    assert.equal(source.match(/[0-9a-f]{40}/gu).length, 1);
    assert.match(
      source,
      /https:\/\/github\.com\/\$MYSQL_SHIM_REPOSITORY\/archive\/\$REF\.tar\.gz/u,
    );
    assert.match(source, /^MYSQL_SHIM_REPOSITORY="erseco\/mysql-shim"$/mu);
  });

  it("prints usage without a target", () => {
    const result = run([]);
    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /^Usage: .*fetch-mysql-shim\.sh <target directory>\n$/u,
    );
  });

  it("builds a local library into the target without downloading", () => {
    const cache = tempDir("cache");
    const target = join(tempDir("stage"), "mysql-shim");
    const library = fakeLibrary(tempDir("lib"));
    const result = run([target], {
      MYSQL_SHIM_DIR: library,
      MYSQL_SHIM_CACHE_DIR: cache,
      PHP: "/opt/php/bin/php",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /using the local library at /u);
    assert.match(result.stderr, /mysql-shim: installed into /u);
    assert.equal(readFileSync(join(target, "autoload.php"), "utf8"), "local");
    // The requested PHP binary reaches the library's build step.
    assert.equal(
      readFileSync(join(target, "php-binary.txt"), "utf8"),
      "/opt/php/bin/php\n",
    );
    // A local copy names no commit. The checksum covers only the PHP files.
    assert.deepEqual(
      JSON.parse(readFileSync(join(target, "SOURCE.json"), "utf8")),
      {
        repository: "erseco/mysql-shim",
        ref: "local",
        sha256: checksum(target, [
          "autoload.php",
          "src/Doctrine/Dbal2/Driver.php",
          "translator/load.php",
        ]),
      },
    );
    // The translator download is published for the next run; nothing else is
    // left behind, and no source tarball was fetched.
    assert.deepEqual(readdirSync(cache), ["translator"]);
    assert.deepEqual(readdirSync(join(cache, "translator")), [
      "translator-1.zip",
    ]);
    // The library's own directory is never used as a cache.
    assert.equal(existsSync(join(library, ".cache")), false);
  });

  it("defaults to the php on PATH and seeds the build from the shared cache", () => {
    const cache = tempDir("cache");
    mkdirSync(join(cache, "translator"));
    writeFileSync(join(cache, "translator", "translator-1.zip"), "cached");
    writeFileSync(join(cache, "translator", "notes.txt"), "not a download");
    const target = join(tempDir("stage"), "mysql-shim");
    const result = run([target], {
      MYSQL_SHIM_DIR: fakeLibrary(tempDir("lib")),
      MYSQL_SHIM_CACHE_DIR: cache,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(target, "php-binary.txt"), "utf8"), "php\n");
    assert.equal(
      readFileSync(join(target, "cache-seen.txt"), "utf8"),
      "translator-1.zip\n",
    );
    // An existing cache entry is kept as it is.
    assert.equal(
      readFileSync(join(cache, "translator", "translator-1.zip"), "utf8"),
      "cached",
    );
    assert.deepEqual(readdirSync(cache), ["translator"]);
  });

  it("rejects a directory that is not the library", () => {
    const empty = tempDir("empty");
    const noBuild = fakeLibrary(tempDir("lib"), { buildDist: null });
    for (const dir of [empty, noBuild]) {
      const result = run([join(tempDir("stage"), "mysql-shim")], {
        MYSQL_SHIM_DIR: dir,
        MYSQL_SHIM_CACHE_DIR: tempDir("cache"),
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /is not the mysql-shim library/u);
    }
  });

  it("fails when the built library misses a file the runtime loads", () => {
    const cache = tempDir("cache");
    const result = run([join(tempDir("stage"), "mysql-shim")], {
      MYSQL_SHIM_DIR: fakeLibrary(tempDir("lib")),
      MYSQL_SHIM_CACHE_DIR: cache,
      FAKE_BROKEN: "1",
    });
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /the built library is missing translator\/load\.php\./u,
    );
    assert.deepEqual(readdirSync(cache), ["translator"]);
  });

  it("propagates a failing library build", () => {
    const result = run([join(tempDir("stage"), "mysql-shim")], {
      MYSQL_SHIM_DIR: fakeLibrary(tempDir("lib"), {
        buildDist: "#!/bin/sh\necho 'checksum mismatch' >&2\nexit 7\n",
      }),
      MYSQL_SHIM_CACHE_DIR: tempDir("cache"),
    });
    assert.equal(result.status, 7);
    assert.match(result.stderr, /checksum mismatch/u);
    assert.doesNotMatch(result.stderr, /installed into/u);
  });

  // Git's null id is what an unset or blanked pin looks like. It is
  // passed explicitly here, so this test never downloads once the pin is set.
  it("refuses the all-zero id instead of asking GitHub for it", () => {
    const target = join(tempDir("stage"), "mysql-shim");
    const cache = tempDir("cache");
    const result = run([target], {
      MYSQL_SHIM_CACHE_DIR: cache,
      MYSQL_SHIM_REF: NULL_ID,
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /the all-zero id is not a commit/u);
    assert.match(result.stderr, /MYSQL_SHIM_DIR/u);
    assert.equal(existsSync(target), false);
    assert.deepEqual(readdirSync(cache), []);
  });

  it("accepts only a full commit id as the ref", () => {
    for (const ref of [
      "main",
      "v1.0.0",
      REF.slice(0, 39),
      `${REF}0`,
      REF.toUpperCase(),
      `${REF.slice(0, 39)}g`,
      `../${REF}`,
    ]) {
      const cache = tempDir("cache");
      const result = run([join(tempDir("stage"), "mysql-shim")], {
        MYSQL_SHIM_CACHE_DIR: cache,
        MYSQL_SHIM_REF: ref,
      });
      assert.equal(result.status, 2, ref);
      assert.match(result.stderr, /must be a full 40-digit commit id/u, ref);
      assert.deepEqual(readdirSync(cache), [], ref);
    }
  });

  function cachedLibrary(name, commit = REF) {
    const cache = tempDir("cache");
    const source = tempDir("source");
    const directory = `${name}-${commit}`;
    const top = join(source, directory);
    fakeLibrary(top);
    writeFileSync(join(top, "README.md"), "not extracted");
    const tar = spawnSync(
      "tar",
      ["-czf", join(cache, `${REF}.tar.gz`), "-C", source, directory],
      { encoding: "utf8" },
    );
    assert.equal(tar.status, 0, tar.stderr);

    const target = join(tempDir("stage"), "mysql-shim");
    const result = run([target], {
      MYSQL_SHIM_CACHE_DIR: cache,
      MYSQL_SHIM_REF: REF,
      FAKE_LABEL: "from-tarball",
    });
    return { cache, target, result };
  }

  for (const name of ["mysql-shim", "mysql-sqlite-bridge"]) {
    it(`builds from a cached ${name} archive of the pinned commit`, () => {
      const { cache, target, result } = cachedLibrary(name);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /downloading/u);
      assert.equal(
        readFileSync(join(target, "autoload.php"), "utf8"),
        "from-tarball",
      );
      assert.equal(
        JSON.parse(readFileSync(join(target, "SOURCE.json"), "utf8")).ref,
        REF,
      );
      assert.deepEqual(readdirSync(cache).sort(), [
        `${REF}.tar.gz`,
        "translator",
      ]);
    });
  }

  it("rejects a cached archive for a different commit", () => {
    const { target, result } = cachedLibrary(
      "mysql-sqlite-bridge",
      "a".repeat(40),
    );
    assert.equal(result.status, 1);
    assert.equal(existsSync(target), false);
  });

  it("fails when the pinned commit has no library", () => {
    const cache = tempDir("cache");
    const source = tempDir("source");
    mkdirSync(join(source, `mysql-shim-${REF}`, "src"), {
      recursive: true,
    });
    writeFileSync(join(source, `mysql-shim-${REF}`, "src", "a.js"), "");
    spawnSync("tar", [
      "-czf",
      join(cache, `${REF}.tar.gz`),
      "-C",
      source,
      `mysql-shim-${REF}`,
    ]);
    const target = join(tempDir("stage"), "mysql-shim");
    const result = run([target], {
      MYSQL_SHIM_CACHE_DIR: cache,
      MYSQL_SHIM_REF: REF,
    });
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `erseco/mysql-shim@${REF} is not the mysql-shim library\\.`,
        "u",
      ),
    );
    assert.equal(existsSync(target), false);
    assert.deepEqual(readdirSync(cache), [`${REF}.tar.gz`]);
  });
});
