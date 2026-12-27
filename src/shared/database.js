// The database of the runtime: Omeka S runs its own MySQL code, and the
// mysql-shim Doctrine driver bundled in the core runs it on a SQLite file.
// See docs/architecture/adr/ADR-0038-mysql-only-on-official-omeka-s.md.

// The name ends in ".sqlite": fs-persistence skips the rollback journal next
// to the file by that suffix.
export const PLAYGROUND_DB_PATH = "/persist/mutable/db/omeka.mysql.sqlite";
// Database of a site saved before ADR-0038, on the native SQLite platform.
// src/runtime/legacy-database.js converts it and never changes this file.
export const LEGACY_DB_PATH = "/persist/mutable/db/omeka.sqlite";

// Where scripts/build-omeka-bundle.sh puts the library inside the core bundle.
export const MYSQL_SHIM_AUTOLOAD_PATH = "/www/omeka/mysql-shim/autoload.php";
// php-wasm requires every PHP file of this directory before each script.
export const PHP_PRELOAD_DIR = "/internal/shared/preload";
export const MYSQL_SHIM_PRELOAD_PATH = `${PHP_PRELOAD_DIR}/mysql-shim.php`;

/**
 * Contents of Omeka's config/database.ini. Omeka sets "driver" to "pdo_mysql"
 * itself, and Doctrine DBAL 2 prefers "driverClass" over it.
 */
export function buildDatabaseIni() {
  return [
    'user = ""',
    'password = ""',
    // The name MySQL statements see (DATABASE(), information_schema).
    'dbname = "omeka"',
    'host = ""',
    'driverClass = "MysqlShim\\Doctrine\\Dbal2\\Driver"',
    `path = "${PLAYGROUND_DB_PATH}"`,
    // The library's driver runs these before anything else.
    'driverOptions.pragmas.0 = "journal_mode = WAL"',
    // Count the rows of the tables that have grown. Without it SQLite takes the
    // wrong index of `value`, and a search by property takes seconds. When
    // there is nothing to count, this takes less than a millisecond.
    'driverOptions.pragmas.1 = "optimize = 0x10002"',
    "",
  ].join("\n");
}

/**
 * PHP file that registers the library's autoloader. php-wasm's
 * auto_prepend_file requires every /internal/shared/preload/*.php before the
 * requested script, for web requests and CLI runs alike. It has to be that
 * early: Omeka's module manager opens the connection before
 * config/local.config.php is merged.
 */
export function buildMysqlShimPreload() {
  return `<?php
// Omeka S Playground: the Doctrine driver named in config/database.ini must be
// loadable before Omeka opens its connection.
require_once '${MYSQL_SHIM_AUTOLOAD_PATH}';
`;
}
