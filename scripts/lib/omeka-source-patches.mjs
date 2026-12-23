// Exact-text patches applied to the staged Omeka S source before it is packed
// into the core bundle. Each patch replaces one piece of upstream text that
// must appear exactly once; anything else fails the build, so an upstream
// change can never drop a patch silently.

// Omeka's environment check requires ext-pdo_mysql whenever the connection is
// not SQLite. The experimental MySQL-dialect mode (?db=mysql) reaches that
// branch with the mysql-shim Doctrine driver, which talks to pdo_sqlite: for
// that driver, and only for it, require pdo_sqlite instead. Every other check
// (PHP version, MySQL version through SELECT VERSION()) still runs.
// See docs/architecture/adr/ADR-0037-experimental-mysql-dialect-on-sqlite-mode.md.
export const MYSQL_SHIM_ENVIRONMENT_PATCH = {
  name: "mysql-shim-environment-check",
  file: "application/src/Stdlib/Environment.php",
  from: "        $requiredDbExtension = $isSqlite ? 'pdo_sqlite' : 'pdo_mysql';\n",
  to:
    "        // Omeka S Playground: the MySQL-on-SQLite driver runs on pdo_sqlite.\n" +
    "        $requiredDbExtension = ($isSqlite || $connection->getDriver() instanceof \\MysqlShim\\Doctrine\\Dbal2\\Driver) ? 'pdo_sqlite' : 'pdo_mysql';\n",
};

export const OMEKA_SOURCE_PATCHES = [MYSQL_SHIM_ENVIRONMENT_PATCH];

function countOccurrences(source, needle) {
  let count = 0;
  let index = source.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = source.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * Return `source` with the patch applied. Throws unless the upstream text is
 * present exactly once.
 */
export function applyExactPatch(source, patch) {
  const found = countOccurrences(source, patch.from);
  if (found !== 1) {
    throw new Error(
      `Cannot apply "${patch.name}" to ${patch.file}: expected the upstream text exactly once, found it ${found} time(s).`,
    );
  }
  return source.replace(patch.from, () => patch.to);
}
