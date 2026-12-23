// Database modes of the runtime.
// See docs/architecture/adr/ADR-0037-experimental-mysql-dialect-on-sqlite-mode.md.
//
// "sqlite" (default): Omeka's SQLite code path against a SQLite file.
// "mysql" (experimental, `?db=mysql`): Omeka's unmodified MySQL code path. The
// statements go through the mysql-shim Doctrine driver bundled in the core,
// which runs them on a separate SQLite file.

export const DB_MODE_SQLITE = "sqlite";
export const DB_MODE_MYSQL = "mysql";
export const DEFAULT_DB_MODE = DB_MODE_SQLITE;

// One file per mode, so a mode never opens a database the other one wrote.
// Both names end in ".sqlite": fs-persistence skips the rollback journal next
// to the file by that suffix.
export const SQLITE_DB_PATH = "/persist/mutable/db/omeka.sqlite";
export const MYSQL_DB_PATH = "/persist/mutable/db/omeka.mysql.sqlite";

// Where scripts/build-omeka-bundle.sh puts the library inside the core bundle.
export const MYSQL_SHIM_AUTOLOAD_PATH = "/www/omeka/mysql-shim/autoload.php";
// php-wasm requires every PHP file of this directory before each script.
export const PHP_PRELOAD_DIR = "/internal/shared/preload";
export const MYSQL_SHIM_PRELOAD_PATH = `${PHP_PRELOAD_DIR}/mysql-shim.php`;
export const MYSQL_SHIM_DRIVER_CLASS = "MysqlShim\\Doctrine\\Dbal2\\Driver";
// The database name MySQL statements see (DATABASE(), information_schema).
export const MYSQL_DB_NAME = "omeka";

/**
 * Database mode for a `?db=` value. Anything that is not "mysql" is the
 * default mode, so a typo can never select a half-configured database.
 */
export function resolveDbMode(param) {
  return normalizeParam(param) === DB_MODE_MYSQL
    ? DB_MODE_MYSQL
    : DEFAULT_DB_MODE;
}

function normalizeParam(param) {
  return String(param ?? "")
    .trim()
    .toLowerCase();
}

/**
 * Whether a `?db=` value names a mode or is absent. The shell warns about the
 * rest, which resolveDbMode() sends to the default mode.
 */
export function isKnownDbMode(param) {
  const normalized = normalizeParam(param);
  return (
    normalized === "" ||
    normalized === DB_MODE_SQLITE ||
    normalized === DB_MODE_MYSQL
  );
}

/**
 * URL `db` value that selects `mode`: null for the default mode, which keeps
 * the URLs of the default runtime exactly as they were.
 */
export function dbUrlParam(mode) {
  return resolveDbMode(mode) === DB_MODE_MYSQL ? DB_MODE_MYSQL : null;
}

export function dbPathForMode(mode) {
  return resolveDbMode(mode) === DB_MODE_MYSQL ? MYSQL_DB_PATH : SQLITE_DB_PATH;
}

/**
 * Database file of the mode that is not `mode`. A scope holds one database:
 * finding this file means the scope was last booted in the other mode.
 */
export function foreignDbPathForMode(mode) {
  return resolveDbMode(mode) === DB_MODE_MYSQL ? SQLITE_DB_PATH : MYSQL_DB_PATH;
}

/**
 * Contents of Omeka's config/database.ini for a mode.
 */
export function buildDatabaseIni(mode) {
  if (resolveDbMode(mode) !== DB_MODE_MYSQL) {
    return ['driver = "pdo_sqlite"', `path = "${SQLITE_DB_PATH}"`, ""].join(
      "\n",
    );
  }

  // No "driver" key: Omeka's ConnectionFactory then takes its MySQL branch,
  // and Doctrine DBAL 2 prefers "driverClass" over the "pdo_mysql" it sets.
  return [
    'user = ""',
    'password = ""',
    `dbname = "${MYSQL_DB_NAME}"`,
    'host = ""',
    `driverClass = "${MYSQL_SHIM_DRIVER_CLASS}"`,
    `path = "${MYSQL_DB_PATH}"`,
    // Crash recovery copies the database file alone, so a transaction in
    // progress must not have touched it: a write-ahead log, as Omeka's own
    // SQLite branch sets. The library's driver runs these before anything else.
    'driverOptions.pragmas.0 = "journal_mode = WAL"',
    "",
  ].join("\n");
}

/**
 * PHP file that registers the library's autoloader. The runtime writes it to
 * MYSQL_SHIM_PRELOAD_PATH in MySQL mode only: php-wasm's auto_prepend_file
 * requires every /internal/shared/preload/*.php before the requested script,
 * for web requests and CLI runs alike. It has to be that early: Omeka's module
 * manager opens the connection before config/local.config.php is merged.
 */
export function buildMysqlShimPreload() {
  return `<?php
// Omeka S Playground, ?db=mysql: the Doctrine driver named in
// config/database.ini must be loadable before Omeka opens its connection.
require_once '${MYSQL_SHIM_AUTOLOAD_PATH}';
`;
}

/**
 * Shell identity suffix: a change of database mode is a different environment
 * and forces a clean boot, like a different blueprint source. Empty in the
 * default mode, so existing keys do not change.
 */
export function dbModeSourceKeySuffix(mode) {
  return resolveDbMode(mode) === DB_MODE_MYSQL ? `|db:${DB_MODE_MYSQL}` : "";
}
