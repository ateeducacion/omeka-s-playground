// Exact-text patches applied to the staged Omeka S source before it is packed
// into the core bundle. Each patch replaces one piece of upstream text that
// must appear exactly once; anything else fails the build, so an upstream
// change can never drop a patch silently.

// Omeka's environment check asks for extensions that php-wasm does not have:
// fileinfo, and pdo_mysql, whose place takes the mysql-shim Doctrine driver on
// pdo_sqlite. The other checks (PHP version, MySQL version through
// SELECT VERSION()) still run.
export const REQUIRED_EXTENSIONS_PATCH = {
  name: "required-extensions",
  file: "application/src/Stdlib/Environment.php",
  from: "const PHP_REQUIRED_EXTENSIONS = ['fileinfo', 'mbstring', 'PDO', 'pdo_mysql', 'xml'];",
  to: "const PHP_REQUIRED_EXTENSIONS = ['mbstring', 'PDO', 'pdo_sqlite'];",
};

export const OMEKA_SOURCE_PATCHES = [REQUIRED_EXTENSIONS_PATCH];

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
