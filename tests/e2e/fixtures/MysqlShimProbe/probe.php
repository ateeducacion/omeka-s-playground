<?php
// E2E fixture for tests/e2e/mysql-shim-candidate.spec.mjs. Answers in JSON which
// library Omeka's own connection uses, and what the statements of the
// "statements" parameter give on it: rows, affected rows or a MySQL error.
error_reporting(E_ALL & ~E_DEPRECATED);
require '/www/omeka/bootstrap.php';

$application = Omeka\Mvc\Application::init(require OMEKA_PATH . '/application/config/application.config.php');
$connection = $application->getServiceManager()->get('Omeka\Connection');

$answers = [];
foreach (json_decode($_GET['statements'] ?? '[]', true) as $sql) {
    try {
        $answers[] = preg_match('~^\s*(?:SELECT|SHOW)\b~i', $sql)
            ? $connection->executeQuery($sql)->fetchAllNumeric()
            : $connection->executeStatement($sql);
    } catch (Doctrine\DBAL\Exception\DriverException $e) {
        $answers[] = ['error' => $e->getErrorCode()];
    }
}

// The same checksum as scripts/fetch-mysql-sqlite-bridge.sh, over the files that are here now.
function installedChecksum(string $directory): string
{
    $files = [];
    foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($directory, FilesystemIterator::SKIP_DOTS)) as $file) {
        if ($file->getExtension() === 'php') {
            $files['./' . substr($file->getPathname(), strlen($directory) + 1)] = hash_file('sha256', $file->getPathname());
        }
    }
    ksort($files, SORT_STRING);
    $list = '';
    foreach ($files as $path => $checksum) {
        $list .= "$checksum  $path\n";
    }

    return hash('sha256', $list);
}

$library = null;
$connection->connect();
$wrapped = $connection->getWrappedConnection();
if ($wrapped instanceof MysqlSqliteBridge\Doctrine\Dbal2\Connection) {
    $engine = $wrapped->engine();
    $file = (new ReflectionClass($engine))->getFileName();
    $directory = dirname($file, 2);
    $library = [
        'file' => $file,
        'source' => json_decode(file_get_contents("$directory/SOURCE.json"), true),
        'sha256' => installedChecksum($directory),
        'statements' => array_sum($engine->stats()),
    ];
}

header('Content-Type: application/json');
echo json_encode([
    'driver' => get_class($connection->getDriver()),
    'library' => $library,
    'answers' => $answers,
], JSON_UNESCAPED_UNICODE);
