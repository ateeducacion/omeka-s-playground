export function patchEasyAdminGitLabArchiveFallback(rawPhp) {
  return String(rawPhp).replace(
    /(\s+case 'gitlab\.com':\s+)(\$zip = \$url \. '\/repository\/archive\.zip';)(\s+break;)/u,
    "$1// EasyAdmin builds an obsolete GitLab archive URL here. GitLab serves\n                    // public repository archives from the web archive route instead.\n                    $repoName = basename(parse_url($url, PHP_URL_PATH) ?: trim($url, '/'));\n                    $zip = rtrim($url, '/') . '/-/archive/master/' . $repoName . '-master.zip';$3",
  );
}

// The database backup asks the wrapped connection for unbuffered rows with a
// constant that only exists with ext-pdo_mysql, which PHP WASM lacks.
// MySQL SQLite Bridge accepts the attribute by its number.
export function patchEasyAdminDatabaseBackup(rawPhp) {
  return String(rawPhp).replaceAll(
    "\\PDO::MYSQL_ATTR_USE_BUFFERED_QUERY",
    "1000",
  );
}
