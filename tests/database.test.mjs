import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDatabaseIni,
  buildMysqlShimPreload,
  LEGACY_DB_PATH,
  MYSQL_SHIM_AUTOLOAD_PATH,
  MYSQL_SHIM_PRELOAD_PATH,
  PLAYGROUND_DB_PATH,
} from "../src/shared/database.js";

describe("database (ADR-0038)", () => {
  it("never opens a file written by the native SQLite platform", () => {
    assert.equal(PLAYGROUND_DB_PATH, "/persist/mutable/db/omeka.mysql.sqlite");
    assert.equal(LEGACY_DB_PATH, "/persist/mutable/db/omeka.sqlite");
  });

  it("keeps the database name journal-safe", () => {
    // fs-persistence skips SQLite's rollback journal by this suffix; a file
    // named otherwise would get its transient journal persisted.
    assert.match(PLAYGROUND_DB_PATH, /\.sqlite$/);
  });

  it("points at the library bundled in the core and at php-wasm's preload directory", () => {
    assert.equal(
      MYSQL_SHIM_AUTOLOAD_PATH,
      "/www/omeka/mysql-shim/autoload.php",
    );
    assert.equal(
      MYSQL_SHIM_PRELOAD_PATH,
      "/internal/shared/preload/mysql-shim.php",
    );
  });

  it("writes the connection on the library's driver", () => {
    assert.equal(
      buildDatabaseIni(),
      [
        'user = ""',
        'password = ""',
        'dbname = "omeka"',
        'host = ""',
        'driverClass = "MysqlShim\\Doctrine\\Dbal2\\Driver"',
        'path = "/persist/mutable/db/omeka.mysql.sqlite"',
        'driverOptions.pragmas.0 = "journal_mode = WAL"',
        'driverOptions.pragmas.1 = "optimize = 0x10002"',
        "",
      ].join("\n"),
    );
  });

  it("registers the bundled autoloader from a PHP file", () => {
    const php = buildMysqlShimPreload();
    assert.ok(php.startsWith("<?php\n"));
    assert.ok(
      php.endsWith("\nrequire_once '/www/omeka/mysql-shim/autoload.php';\n"),
    );
    // Everything between the open tag and the require is a comment.
    for (const line of php.split("\n").slice(1, -2)) {
      assert.match(line, /^\/\/ /);
    }
  });
});
