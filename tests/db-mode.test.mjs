import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDatabaseIni,
  buildMysqlShimPreload,
  DB_MODE_MYSQL,
  DB_MODE_SQLITE,
  DEFAULT_DB_MODE,
  dbModeSourceKeySuffix,
  dbPathForMode,
  dbUrlParam,
  foreignDbPathForMode,
  isKnownDbMode,
  MYSQL_DB_NAME,
  MYSQL_DB_PATH,
  MYSQL_SHIM_AUTOLOAD_PATH,
  MYSQL_SHIM_DRIVER_CLASS,
  MYSQL_SHIM_PRELOAD_PATH,
  PHP_PRELOAD_DIR,
  resolveDbMode,
  SQLITE_DB_PATH,
} from "../src/shared/db-mode.js";

// Values of ?db= that must select the MySQL-dialect mode, and values that
// must not. Anything unrecognised is the default mode.
const MYSQL_VALUES = ["mysql", "MySQL", "MYSQL", "  mysql\t"];
const DEFAULT_VALUES = [
  null,
  undefined,
  "",
  "   ",
  "sqlite",
  "SQLite",
  "mysqli",
  "my sql",
  "mariadb",
  "postgres",
  "1",
  "true",
  0,
  false,
];

describe("database mode constants (ADR-0037)", () => {
  it("defaults to SQLite and keeps one database file per mode", () => {
    assert.equal(DB_MODE_SQLITE, "sqlite");
    assert.equal(DB_MODE_MYSQL, "mysql");
    assert.equal(DEFAULT_DB_MODE, "sqlite");
    assert.equal(SQLITE_DB_PATH, "/persist/mutable/db/omeka.sqlite");
    assert.equal(MYSQL_DB_PATH, "/persist/mutable/db/omeka.mysql.sqlite");
    assert.notEqual(SQLITE_DB_PATH, MYSQL_DB_PATH);
  });

  it("keeps both database names journal-safe", () => {
    // fs-persistence skips SQLite's rollback journal by this suffix; a file
    // named otherwise would get its transient journal persisted.
    const transient = /\.(sqlite-journal|sqlite-wal|sqlite-shm)$/;
    for (const path of [SQLITE_DB_PATH, MYSQL_DB_PATH]) {
      assert.match(`${path}-journal`, transient);
      assert.match(`${path}-wal`, transient);
      assert.doesNotMatch(path, transient);
    }
  });

  it("points at the library bundled in the core and at php-wasm's preload directory", () => {
    assert.equal(
      MYSQL_SHIM_AUTOLOAD_PATH,
      "/www/omeka/mysql-shim/autoload.php",
    );
    assert.equal(PHP_PRELOAD_DIR, "/internal/shared/preload");
    assert.equal(
      MYSQL_SHIM_PRELOAD_PATH,
      "/internal/shared/preload/mysql-shim.php",
    );
    assert.equal(MYSQL_SHIM_DRIVER_CLASS, "MysqlShim\\Doctrine\\Dbal2\\Driver");
    assert.equal(MYSQL_DB_NAME, "omeka");
  });
});

describe("resolveDbMode", () => {
  it("selects mysql only for that word, whatever its case or padding", () => {
    for (const value of MYSQL_VALUES) {
      assert.equal(resolveDbMode(value), "mysql", JSON.stringify(value));
    }
  });

  it("sends everything else to the default mode", () => {
    for (const value of DEFAULT_VALUES) {
      assert.equal(resolveDbMode(value), "sqlite", JSON.stringify(value));
    }
  });
});

describe("isKnownDbMode", () => {
  it("accepts an absent value and both mode names", () => {
    for (const value of [
      null,
      undefined,
      "",
      "  ",
      "sqlite",
      " SQLite ",
      ...MYSQL_VALUES,
    ]) {
      assert.equal(isKnownDbMode(value), true, JSON.stringify(value));
    }
  });

  it("rejects anything else", () => {
    for (const value of ["mysqli", "postgres", "mariadb", "1", "sqlite3", 0]) {
      assert.equal(isKnownDbMode(value), false, JSON.stringify(value));
    }
  });
});

describe("dbUrlParam", () => {
  it("names the MySQL mode and leaves the default mode out of the URL", () => {
    for (const value of MYSQL_VALUES) {
      assert.equal(dbUrlParam(value), "mysql", JSON.stringify(value));
    }
    for (const value of DEFAULT_VALUES) {
      assert.equal(dbUrlParam(value), null, JSON.stringify(value));
    }
  });

  it("round-trips through resolveDbMode", () => {
    for (const mode of [DB_MODE_SQLITE, DB_MODE_MYSQL]) {
      assert.equal(resolveDbMode(dbUrlParam(mode)), mode);
    }
  });
});

describe("dbPathForMode and foreignDbPathForMode", () => {
  it("gives each mode its own file and the other mode's file as foreign", () => {
    for (const value of MYSQL_VALUES) {
      assert.equal(dbPathForMode(value), MYSQL_DB_PATH, JSON.stringify(value));
      assert.equal(
        foreignDbPathForMode(value),
        SQLITE_DB_PATH,
        JSON.stringify(value),
      );
    }
    for (const value of DEFAULT_VALUES) {
      assert.equal(dbPathForMode(value), SQLITE_DB_PATH, JSON.stringify(value));
      assert.equal(
        foreignDbPathForMode(value),
        MYSQL_DB_PATH,
        JSON.stringify(value),
      );
    }
  });
});

describe("buildDatabaseIni", () => {
  it("writes Omeka's SQLite connection in the default mode, byte for byte", () => {
    const expected =
      'driver = "pdo_sqlite"\npath = "/persist/mutable/db/omeka.sqlite"\n';
    for (const value of DEFAULT_VALUES) {
      assert.equal(buildDatabaseIni(value), expected, JSON.stringify(value));
    }
    assert.equal(buildDatabaseIni(), expected);
  });

  it("writes the MySQL connection on the library's driver and its own file", () => {
    const expected = [
      'user = ""',
      'password = ""',
      'dbname = "omeka"',
      'host = ""',
      'driverClass = "MysqlShim\\Doctrine\\Dbal2\\Driver"',
      'path = "/persist/mutable/db/omeka.mysql.sqlite"',
      'driverOptions.pragmas.0 = "journal_mode = WAL"',
      "",
    ].join("\n");
    for (const value of MYSQL_VALUES) {
      assert.equal(buildDatabaseIni(value), expected, JSON.stringify(value));
    }
  });

  it("never names a driver in MySQL mode", () => {
    // A "driver" key equal to pdo_sqlite would send Omeka down its SQLite
    // branch; any other value is overwritten by Omeka, so it must be absent.
    const keys = buildDatabaseIni("mysql")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" = ")[0]);
    assert.deepEqual(keys, [
      "user",
      "password",
      "dbname",
      "host",
      "driverClass",
      "path",
      "driverOptions.pragmas.0",
    ]);
  });

  it("journals the MySQL file the way Omeka journals its SQLite file", () => {
    // Crash recovery copies the database file alone. That copy is only whole
    // when a transaction in progress has not touched the file yet, which is
    // what a write-ahead log guarantees and a rollback journal does not.
    // Omeka's SQLite branch sets this itself; its MySQL branch never would.
    assert.match(
      buildDatabaseIni("mysql"),
      /^driverOptions\.pragmas\.0 = "journal_mode = WAL"$/mu,
    );
    assert.doesNotMatch(buildDatabaseIni("sqlite"), /pragmas|journal_mode/u);
  });
});

describe("buildMysqlShimPreload", () => {
  it("is a PHP file that requires the bundled autoloader once", () => {
    const php = buildMysqlShimPreload();
    assert.ok(php.startsWith("<?php\n"));
    assert.ok(
      php.endsWith("\nrequire_once '/www/omeka/mysql-shim/autoload.php';\n"),
    );
    // Everything between the open tag and the require is a comment.
    const body = php.split("\n").slice(1, -2);
    assert.ok(body.length > 0);
    for (const line of body) {
      assert.match(line, /^\/\/ /);
    }
  });
});

describe("dbModeSourceKeySuffix", () => {
  it("marks the MySQL mode and adds nothing in the default mode", () => {
    for (const value of MYSQL_VALUES) {
      assert.equal(dbModeSourceKeySuffix(value), "|db:mysql");
    }
    for (const value of DEFAULT_VALUES) {
      assert.equal(dbModeSourceKeySuffix(value), "", JSON.stringify(value));
    }
  });
});
