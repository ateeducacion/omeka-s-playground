import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { createSnapshotManager } from "../src/runtime/crash-recovery.js";

// The files that a real SQLite leaves when PHP dies with the connection open.
const php = {
  flushPersistence: async () => ({ enabled: true, ok: true }),
  _php: {
    fileExists: existsSync,
    readFileAsBuffer: readFileSync,
    writeFile: writeFileSync,
  },
};

describe("crash recovery with a real SQLite database", () => {
  for (const mode of ["WAL", "TRUNCATE"]) {
    it(`keeps what was committed, and only that, with journal_mode = ${mode}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "omeka-crash-"));
      const path = join(dir, "omeka.sqlite");
      const crashed = new DatabaseSync(path);
      try {
        // A small cache makes SQLite write pages before the transaction ends.
        crashed.exec(`PRAGMA journal_mode = ${mode}; PRAGMA cache_size = 10;
          CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT)`);
        const insert = crashed.prepare("INSERT INTO item (title) VALUES (?)");
        crashed.exec("BEGIN");
        for (let i = 0; i < 2000; i++) insert.run("committed".repeat(20));
        crashed.exec("COMMIT; BEGIN");
        crashed.exec("UPDATE item SET title = 'unfinished'");

        const snapshot = createSnapshotManager({ postShell() {} });
        await snapshot.hydrate(php, path);
        crashed.close();
        for (const suffix of ["", "-journal", "-wal", "-shm"]) {
          rmSync(path + suffix, { force: true });
        }
        await snapshot.restore(php);

        const restored = new DatabaseSync(path);
        const { integrity_check: integrity } = restored
          .prepare("PRAGMA integrity_check")
          .get();
        const { rows } = restored
          .prepare(
            "SELECT COUNT(*) AS rows FROM item WHERE title LIKE 'committed%'",
          )
          .get();
        restored.close();
        assert.equal(integrity, "ok");
        assert.equal(rows, 2000);
      } finally {
        if (crashed.isOpen) crashed.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
