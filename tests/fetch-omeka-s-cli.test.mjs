import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(
  new URL("../scripts/fetch-omeka-s-cli.mjs", import.meta.url),
);

it("stops on a wrong checksum and writes nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omeka-s-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "cli", "omeka-s-cli.phar");

  await assert.rejects(
    promisify(execFile)(process.execPath, [script], {
      env: {
        ...process.env,
        OMEKA_S_CLI_URL: "data:application/octet-stream,tampered",
        OMEKA_S_CLI_TARGET: target,
      },
    }),
    (error) => error.code !== 0 && /SHA-256 mismatch/.test(error.stderr),
  );
  assert.equal(existsSync(target), false);
});
