import { resolveBootstrapArchive } from "../../lib/omeka-loader.js";
import {
  buildEffectivePlaygroundConfig,
  normalizeBlueprint,
} from "../shared/blueprint.js";
import {
  buildDatabaseIni,
  buildMysqlShimPreload,
  MYSQL_SHIM_AUTOLOAD_PATH,
  MYSQL_SHIM_PRELOAD_PATH,
  PHP_PRELOAD_DIR,
  PLAYGROUND_DB_PATH,
} from "../shared/database.js";
import { parseRuntimeId } from "../shared/omeka-versions.js";
import {
  materializeBlueprintAddons,
  materializeBlueprintFiles,
  materializeBlueprintSources,
  mountPersistedAddons,
} from "./addons.js";
import { convertLegacyDatabase } from "./legacy-database.js";
import { buildManifestState, fetchManifest } from "./manifest.js";
import { resolveProxyUrl } from "./networking.js";
import { mountReadonlyCore } from "./vfs.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const PLAYGROUND_CONFIG_PATH =
  "/persist/mutable/config/playground-state.json";
export const PLAYGROUND_PREPEND_PATH =
  "/persist/mutable/config/playground-prepend.php";
export const OMEKA_ROOT = "/www/omeka";
export const OMEKA_FILES_PATH = "/persist/mutable/files";
export const PLAYGROUND_BLUEPRINT_MEDIA_PATH =
  "/persist/runtime/blueprint-media";
// Marker recording that the blueprint's *content* (items + itemSets) has already
// been seeded. Lives under /persist so it is journaled and survives reloads. Its
// presence makes the install script seed content only once, so a user who
// deletes/edits a seeded item keeps that change (only a reset clears it).
export const PLAYGROUND_CONTENT_MARKER_PATH =
  "/persist/runtime/content-seeded.json";

function phpString(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

function phpBoolean(value) {
  return value ? "true" : "false";
}

// Valid PHP constant names: start with a letter or underscore, then letters,
// digits, or underscores. Mirrors the blueprint schema's propertyNames pattern.
const PHP_CONSTANT_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

// Emit guarded `define()` calls for the blueprint-provided PHP constants. The
// engine stays generic: each blueprint (not this engine) decides which
// constants to define before Omeka boots. Booleans map to PHP true/false,
// numbers to numeric literals, and strings to escaped single-quoted literals.
function buildPhpConstantDefines(phpConstants) {
  const defines = [];

  if (phpConstants && typeof phpConstants === "object") {
    for (const [name, value] of Object.entries(phpConstants)) {
      if (!PHP_CONSTANT_NAME_PATTERN.test(name)) {
        continue;
      }

      let phpValue;
      if (typeof value === "boolean") {
        phpValue = phpBoolean(value);
      } else if (typeof value === "number") {
        phpValue = String(value);
      } else if (typeof value === "string") {
        phpValue = `'${phpString(value)}'`;
      } else {
        continue;
      }

      defines.push(
        `if (!defined('${name}')) {\n    define('${name}', ${phpValue});\n}`,
      );
    }
  }

  return defines.join("\n");
}

function buildLocalConfig(config) {
  const debugEnabled = config.debug?.enabled === true;
  const phpConstantDefines = buildPhpConstantDefines(config.phpConstants);

  return `<?php
${debugEnabled ? "ini_set('display_errors', '1');" : ""}
${
  phpConstantDefines
    ? `// Blueprint-provided PHP constants. Also defined here because local.config.php is
// require()'d during Omeka's bootstrap (before any module loads), so the constants are
// reliably available to module code even where the auto_prepend_file prepend does not
// apply to a request.
${phpConstantDefines}
`
    : ""
}
$thumbnailerAlias = extension_loaded('gd')
    ? 'Omeka\\\\File\\\\Thumbnailer\\\\Gd'
    : 'Omeka\\\\File\\\\Thumbnailer\\\\NoThumbnail';

$browserPhpCliPath = '/playground/php-wasm/php';
$browserImageMagickPath = '/playground/unavailable/convert';
$browserImageMagickDir = dirname($browserImageMagickPath);

return [
    'installer' => [
        'tasks' => [
            Omeka\\Installation\\Task\\DestroySessionTask::class,
            Omeka\\Installation\\Task\\ClearCacheTask::class,
            Omeka\\Installation\\Task\\InstallSchemaTask::class,
            Omeka\\Installation\\Task\\RecordMigrationsTask::class,
            Omeka\\Installation\\Task\\InstallDefaultVocabulariesTask::class,
            Omeka\\Installation\\Task\\InstallDefaultTemplatesTask::class,
            Omeka\\Installation\\Task\\CreateFirstUserTask::class,
            Omeka\\Installation\\Task\\AddDefaultSettingsTask::class,
        ],
    ],
    'logger' => [
        'log' => ${phpBoolean(debugEnabled)},
        'priority' => ${debugEnabled ? "\\Laminas\\Log\\Logger::DEBUG" : "\\Laminas\\Log\\Logger::NOTICE"},
    ],
    'view_manager' => [
        'display_not_found_reason' => ${phpBoolean(debugEnabled)},
        'display_exceptions' => true,
    ],
    'assets' => [
        'use_externals' => false,
    ],
    'cli' => [
        'phpcli_path' => $browserPhpCliPath,
    ],
    'file_store' => [
        'local' => [
            'base_path' => '${OMEKA_FILES_PATH}',
        ],
    ],
    'translator' => [
        'locale' => '${config.locale}',
    ],
    'entity_manager' => [
        'is_dev_mode' => ${phpBoolean(debugEnabled)},
    ],
    'thumbnails' => [
        'types' => [
            'large' => ['constraint' => 800],
            'medium' => ['constraint' => 400],
            'square' => ['constraint' => 400],
        ],
        'thumbnailer_options' => [
            'imagemagick_dir' => $browserImageMagickDir,
        ],
    ],
    'service_manager' => [
        'factories' => [
            // Omeka asks for two extensions that php-wasm does not have: the library
            // takes the place of pdo_mysql, and the prepend file that of fileinfo.
            'Omeka\\Environment' => function ($services) {
                return new class ($services->get('Omeka\\Connection'), $services->get('Omeka\\Settings')) extends \\Omeka\\Stdlib\\Environment {
                    public function __construct($connection, $settings)
                    {
                        parent::__construct($connection, $settings);
                        $this->errorMessages = array_filter($this->errorMessages, function ($message) {
                            return !$message instanceof \\Omeka\\Stdlib\\Message
                                || !in_array($message->getArgs(), [['pdo_mysql'], ['fileinfo']], true);
                        });
                    }
                };
            },
            'Omeka\\Cli' => function ($services) use ($browserPhpCliPath, $browserImageMagickPath) {
                $logger = $services->get('Omeka\\\\Logger');
                return new class ($logger, $browserPhpCliPath, $browserImageMagickPath) extends \\Omeka\\Stdlib\\Cli {
                    private $browserPhpCliPath;
                    private $browserImageMagickPath;

                    public function __construct($logger, $browserPhpCliPath, $browserImageMagickPath)
                    {
                        parent::__construct($logger, 'exec');
                        $this->browserPhpCliPath = $browserPhpCliPath;
                        $this->browserImageMagickPath = $browserImageMagickPath;
                    }

                    public function getCommandPath($command)
                    {
                        if ($command === 'php') {
                            return $this->browserPhpCliPath;
                        }
                        if ($command === 'convert') {
                            return $this->browserImageMagickPath;
                        }
                        return false;
                    }

                    public function validateCommand($commandDir, $command = null)
                    {
                        $commandPath = $command === null ? (string) $commandDir : sprintf('%s/%s', rtrim((string) $commandDir, '/'), $command);
                        if ($commandPath === $this->browserPhpCliPath || $commandPath === $this->browserImageMagickPath) {
                            return $commandPath;
                        }
                        return false;
                    }

                    public function execute($command)
                    {
                        $command = (string) $command;
                        if (str_contains($command, $this->browserImageMagickPath)) {
                            return 'ImageMagick is not available in the browser playground. Thumbnail generation uses GD when available and otherwise falls back to no thumbnails.';
                        }
                        if (str_contains($command, $this->browserPhpCliPath)) {
                            $output = [];
                            $exitCode = 0;
                            exec($command . ' 2>&1', $output, $exitCode);
                            return implode(PHP_EOL, $output);
                        }
                        return false;
                    }
                };
            },
        ],
        'aliases' => [
            'Omeka\\File\\Thumbnailer' => $thumbnailerAlias,
            'Omeka\\Job\\DispatchStrategy' => 'Omeka\\Job\\DispatchStrategy\\Synchronous',
        ],
    ],
    'media_ingesters' => [
        'factories' => [
            'playground_cached_file' => function ($services) {
                $tempFileFactory = $services->get('Omeka\\\\File\\\\TempFileFactory');
                return new class ($tempFileFactory) implements \\Omeka\\Media\\Ingester\\IngesterInterface {
                    private $tempFileFactory;

                    public function __construct($tempFileFactory)
                    {
                        $this->tempFileFactory = $tempFileFactory;
                    }

                    public function getLabel()
                    {
                        return 'Playground cached file';
                    }

                    public function getRenderer()
                    {
                        return 'file';
                    }

                    public function ingest(\\Omeka\\Entity\\Media $media, \\Omeka\\Api\\Request $request, \\Omeka\\Stdlib\\ErrorStore $errorStore)
                    {
                        $data = $request->getContent();
                        $cachedPath = isset($data['playground_cached_path']) ? (string) $data['playground_cached_path'] : '';
                        if ($cachedPath === '' || !is_readable($cachedPath)) {
                            $errorStore->addError('playground_cached_path', 'No readable cached file was prepared for this media.');
                            return;
                        }

                        $tempFile = $this->tempFileFactory->build();

                        try {
                            if (!@copy($cachedPath, $tempFile->getTempPath())) {
                                $errorStore->addError('playground_cached_path', sprintf('Unable to copy cached file "%s" into Omeka temp storage.', $cachedPath));
                                return;
                            }

                            $sourceName = isset($data['playground_cached_name']) && $data['playground_cached_name'] !== ''
                                ? (string) $data['playground_cached_name']
                                : basename($cachedPath);

                            $tempFile->setSourceName($sourceName);
                            if (!array_key_exists('o:source', $data)) {
                                $media->setSource($sourceName);
                            }

                            $tempFile->mediaIngestFile($media, $request, $errorStore);
                        } finally {
                            if (file_exists($tempFile->getTempPath())) {
                                $tempFile->delete();
                            }
                        }
                    }

                    public function form(\\Laminas\\View\\Renderer\\PhpRenderer $view, array $options = [])
                    {
                        return '';
                    }
                };
            },
        ],
    ],
];
`;
}

function buildPhpPrepend(config) {
  const debugBlock =
    config.debug?.enabled === true
      ? `
// Enable a development-like Omeka/PHP mode when requested by the blueprint.
putenv('APPLICATION_ENV=development');
putenv('OMEKA_REPORT_DEPRECATED=1');
$_SERVER['APPLICATION_ENV'] = 'development';
ini_set('display_errors', '1');
ini_set('display_startup_errors', '1');
error_reporting(E_ALL);
`
      : "";

  // Blueprint-driven PHP constants. The engine is agnostic about their meaning:
  // whichever blueprint is loaded supplies `phpConstants`, and we define them
  // here (guarded by `!defined(...)`) so they are available before Omeka boots.
  const phpConstantDefines = buildPhpConstantDefines(config.phpConstants);
  const phpConstantsBlock = phpConstantDefines
    ? `\n// PHP constants requested by the active blueprint.\n${phpConstantDefines}\n`
    : "";

  return `<?php
// Generated by Omeka S Playground.
// This prepend file carries runtime shims needed by the php-wasm environment.

define('OMEKA_PLAYGROUND', true);
define('OMEKA_PLAYGROUND_PROXY_URL', '${phpString(resolveProxyUrl(config) || "")}');
${phpConstantsBlock}
if (!defined('FILEINFO_MIME_TYPE')) {
    define('FILEINFO_MIME_TYPE', 16);
}

if (!class_exists('finfo')) {
    // php-wasm builds used by the playground may not ship ext-fileinfo.
    // Omeka needs finfo only to resolve upload media types, so a small
    // compatibility shim is enough for common browser-uploaded assets.
    class finfo
    {
        public function __construct($flags = FILEINFO_MIME_TYPE)
        {
        }

        public function file($filename, $flags = null, $context = null)
        {
            if (function_exists('getimagesize')) {
                $imageInfo = @getimagesize($filename);
                if (is_array($imageInfo) && !empty($imageInfo['mime'])) {
                    return $imageInfo['mime'];
                }
            }

            $handle = @fopen($filename, 'rb');
            $head = $handle ? (string) fread($handle, 64) : '';
            if ($handle) {
                fclose($handle);
            }

            if (strncmp($head, "\\xFF\\xD8\\xFF", 3) === 0) {
                return 'image/jpeg';
            }
            if (strncmp($head, "\\x89PNG\\r\\n\\x1A\\n", 8) === 0) {
                return 'image/png';
            }
            if (strncmp($head, 'GIF87a', 6) === 0 || strncmp($head, 'GIF89a', 6) === 0) {
                return 'image/gif';
            }
            if (strncmp($head, 'RIFF', 4) === 0 && substr($head, 8, 4) === 'WEBP') {
                return 'image/webp';
            }
            if (strncmp($head, 'RIFF', 4) === 0 && substr($head, 8, 4) === 'WAVE') {
                return 'audio/wav';
            }
            if (strncmp($head, 'OggS', 4) === 0) {
                return 'application/ogg';
            }
            if (strncmp($head, 'ID3', 3) === 0 || strncmp($head, "\\xFF\\xFB", 2) === 0 || strncmp($head, "\\xFF\\xF3", 2) === 0 || strncmp($head, "\\xFF\\xF2", 2) === 0) {
                return 'audio/mpeg';
            }
            if (strncmp($head, "%PDF-", 5) === 0) {
                return 'application/pdf';
            }
            if (strncmp($head, "PK\\x03\\x04", 4) === 0 || strncmp($head, "PK\\x05\\x06", 4) === 0 || strncmp($head, "PK\\x07\\x08", 4) === 0) {
                return 'application/zip';
            }
            if (strncmp($head, 'glTF', 4) === 0) {
                return 'model/gltf-binary';
            }
            if (strlen($head) >= 12 && substr($head, 4, 4) === 'ftyp') {
                $majorBrand = substr($head, 8, 4);
                $videoBrands = ['isom', 'iso2', 'avc1', 'mp41', 'mp42', 'M4V ', 'MSNV', 'dash'];
                $audioBrands = ['M4A ', 'M4B ', 'f4a ', 'f4b '];
                if (in_array($majorBrand, $audioBrands, true)) {
                    return 'audio/mp4';
                }
                if (in_array($majorBrand, $videoBrands, true)) {
                    return 'video/mp4';
                }
            }
            if (strncmp($head, "\\x1A\\x45\\xDF\\xA3", 4) === 0) {
                return 'video/webm';
            }
            if (preg_match('/<svg\\b/i', $head)) {
                return 'image/svg+xml';
            }
            if (preg_match('/^solid\\s+/i', $head)) {
                return 'model/stl';
            }

            $extension = strtolower((string) pathinfo((string) $filename, PATHINFO_EXTENSION));
            $byExtension = [
                'elpx' => 'application/zip',
                'gif' => 'image/gif',
                'glb' => 'model/gltf-binary',
                'jpeg' => 'image/jpeg',
                'jpg' => 'image/jpeg',
                'json' => 'application/json',
                'm4a' => 'audio/mp4',
                'mp3' => 'audio/mpeg',
                'mp4' => 'video/mp4',
                'oga' => 'audio/ogg',
                'ogg' => 'audio/ogg',
                'ogv' => 'video/ogg',
                'pdf' => 'application/pdf',
                'png' => 'image/png',
                'stl' => 'model/stl',
                'svg' => 'image/svg+xml',
                'txt' => 'text/plain',
                'wav' => 'audio/wav',
                'webm' => 'video/webm',
                'webp' => 'image/webp',
                'zip' => 'application/zip',
            ];

            return $byExtension[$extension] ?? 'application/octet-stream';
        }
    }
}
${debugBlock}
`;
}

function buildInstallScript(config, manifestState, blueprint, addonsState) {
  // Boot through Omeka's own bootstrap.php instead of requiring vendor/autoload.php
  // directly. Recent Omeka registers a prepended autoloader there that swaps in the
  // patched Doctrine proxy classes under application/data/overrides/ (so the core's
  // intentional setAutoGenerateProxyClasses(-1) is accepted). The regular request
  // entrypoint (index.php) already goes through bootstrap.php; this install stub must
  // do the same or the unpatched vendor ProxyFactory loads and boot dies with
  // "Invalid auto generate mode -1".
  return `<?php
// Same error policy as Omeka's index.php. With the loader's display_errors=On
// and output_buffering=0, a displayed E_DEPRECATED (PHP 8.5 deprecates
// PDO::sqliteCreateFunction(), called by Doctrine DBAL 2 on connect) counts as
// sent output, after which ini_set('session.name') in MvcListeners is rejected
// and laminas-session throws on every run against an installed database.
error_reporting(E_ALL & ~E_DEPRECATED);
require '${OMEKA_ROOT}/bootstrap.php';
date_default_timezone_set('${config.timezone}');
$application = Omeka\\Mvc\\Application::init(require OMEKA_PATH . '/application/config/application.config.php');
$serviceManager = $application->getServiceManager();
$installer = new Omeka\\Installation\\Installer($serviceManager);
$apiManager = $serviceManager->get('Omeka\\\\ApiManager');
$entityManager = $serviceManager->get('Omeka\\\\EntityManager');
$auth = $serviceManager->get('Omeka\\\\AuthenticationService');
$settings = $serviceManager->get('Omeka\\\\Settings');
$themeManager = $serviceManager->get('Omeka\\\\Site\\\\ThemeManager');
$moduleManager = $serviceManager->get('Omeka\\\\ModuleManager');
$acl = $serviceManager->get('Omeka\\\\Acl');
$installer->registerPreTask(Omeka\\Installation\\Task\\CheckEnvironmentTask::class);
$installer->registerPreTask(Omeka\\Installation\\Task\\CheckDirPermissionsTask::class);
$installer->registerTask(Omeka\\Installation\\Task\\DestroySessionTask::class);
$installer->registerTask(Omeka\\Installation\\Task\\ClearCacheTask::class);
$installer->registerTask(Omeka\\Installation\\Task\\InstallSchemaTask::class);
$installer->registerTask(Omeka\\Installation\\Task\\RecordMigrationsTask::class);
$installer->registerTask(Omeka\\Installation\\Task\\InstallDefaultVocabulariesTask::class);
$installer->registerTask(Omeka\\Installation\\Task\\InstallDefaultTemplatesTask::class);
$installer->registerTask(Omeka\\Installation\\Task\\CreateFirstUserTask::class);
$installer->registerTask(Omeka\\Installation\\Task\\AddDefaultSettingsTask::class);
$status = $serviceManager->get('Omeka\\\\Status');
$blueprint = json_decode('${phpString(JSON.stringify(blueprint))}', true);

$statePath = '${PLAYGROUND_CONFIG_PATH}';
$state = [
  'manifest' => json_decode('${phpString(JSON.stringify(manifestState))}', true),
  'blueprint' => $blueprint,
  'addons' => json_decode('${phpString(JSON.stringify(addonsState))}', true),
  'installedAt' => gmdate('c'),
];

$warnings = [];
// Seed blueprint content (items + itemSets) only once per site: a user who
// deleted or edited a seeded item keeps that change. A reset wipes /persist,
// this marker included.
$contentMarkerPath = '${PLAYGROUND_CONTENT_MARKER_PATH}';
$shouldSeedContent = !is_file($contentMarkerPath);
$shouldRerunBootstrap = false;
$themeSpecsByName = [];
foreach (($blueprint['themes'] ?? []) as $themeSpec) {
  $themeName = trim((string) ($themeSpec['name'] ?? ''));
  if ($themeName !== '') {
    $themeSpecsByName[$themeName] = $themeSpec;
  }
}

$findUserByEmail = function (string $email) use ($entityManager) {
  return $entityManager->getRepository(Omeka\\Entity\\User::class)->findOneBy(['email' => $email]);
};

$upsertUser = function (array $spec) use ($apiManager, $entityManager, &$warnings, $findUserByEmail) {
  $existing = $findUserByEmail($spec['email']);
  $payload = [
    'o:is_active' => array_key_exists('isActive', $spec) ? (bool) $spec['isActive'] : true,
    'o:role' => $spec['role'] ?? 'researcher',
    'o:name' => $spec['username'] ?? $spec['name'] ?? strtok($spec['email'], '@'),
    'o:email' => $spec['email'],
  ];

  if ($existing) {
    $apiManager->update('users', $existing->getId(), $payload, [], ['isPartial' => true]);
    $user = $entityManager->find(Omeka\\Entity\\User::class, $existing->getId());
  } else {
    $response = $apiManager->create('users', $payload);
    $userId = $response->getContent()->id();
    $user = $entityManager->find(Omeka\\Entity\\User::class, $userId);
  }

  if (!empty($spec['password'])) {
    $user->setPassword($spec['password']);
    $entityManager->flush();
  }

  return $user;
};

$ensureAdminIdentity = function (string $email) use ($auth, $findUserByEmail, $entityManager) {
  $admin = $findUserByEmail($email);
  if (!$admin) {
    $admin = $entityManager->getRepository(Omeka\\Entity\\User::class)->findOneBy(['role' => 'global_admin'], ['id' => 'ASC']);
  }
  if ($admin) {
    $auth->getStorage()->write($admin);
  }
  return $admin;
};

$normalizeModuleState = function (?string $state): string {
  $normalized = strtolower(trim((string) $state));
  return $normalized ?: 'activate';
};

$searchOne = function (string $resource, array $query) use ($apiManager) {
  $response = $apiManager->search($resource, $query + ['limit' => 1]);
  $content = $response->getContent();
  return $content ? reset($content) : null;
};

$debug = function (string $message) {
  echo "[debug] " . $message . PHP_EOL;
};

$propertyIdByTerm = function (string $term) use ($searchOne, &$warnings) {
  static $propertyMap = [];
  if (array_key_exists($term, $propertyMap)) {
    return $propertyMap[$term];
  }

  $property = $searchOne('properties', ['term' => $term]);
  if (!$property) {
    $warnings[] = sprintf('Property "%s" is not available in this Omeka installation.', $term);
    return null;
  }

  $propertyMap[$term] = $property->id();
  return $propertyMap[$term];
};

$literalValues = function (?int $propertyId, ?string $value) {
  if (!$propertyId || $value === null || trim($value) === '') {
    return [];
  }

  return [[
    'property_id' => $propertyId,
    'type' => 'literal',
    '@value' => $value,
  ]];
};

$findExistingMediaBySource = function (int $itemId, string $source) use ($entityManager) {
  $item = $entityManager->find(Omeka\\Entity\\Item::class, $itemId);
  if (!$item) {
    return null;
  }

  return $entityManager->getRepository(Omeka\\Entity\\Media::class)->findOneBy([
    'item' => $item,
    'source' => $source,
  ]);
};

$flattenErrors = function ($messages) use (&$flattenErrors) {
  $flattened = [];
  foreach ((array) $messages as $key => $value) {
    if (is_array($value)) {
      foreach ($flattenErrors($value) as $nested) {
        $flattened[] = is_string($key) && $key !== '' ? sprintf('%s: %s', $key, $nested) : $nested;
      }
      continue;
    }

    if ($value instanceof Stringable) {
      $flattened[] = (string) $value;
      continue;
    }

    if ($value !== null && $value !== '') {
      $flattened[] = (string) $value;
    }
  }
  return $flattened;
};

$describeThrowable = function (Throwable $e) use ($flattenErrors) {
  $parts = [];
  $message = trim($e->getMessage());
  if ($message !== '') {
    $parts[] = $message;
  }
  if (method_exists($e, 'getErrorStore')) {
    $errors = $e->getErrorStore()->getErrors();
    $flattened = $flattenErrors($errors);
    if ($flattened) {
      $parts[] = implode(' | ', array_unique($flattened));
    }
  }
  return $parts ? implode(' | ', $parts) : get_class($e);
};

$ensureCoreVocabulary = function () use ($searchOne, $apiManager, &$warnings, $debug) {
  if ($searchOne('properties', ['term' => 'dcterms:title'])) {
    $debug('Dublin Core vocabulary already available.');
    return;
  }

  try {
    $existing = $searchOne('vocabularies', ['prefix' => 'dcterms']);
    if (!$existing) {
      $apiManager->create('vocabularies', [
        'o:namespace_uri' => 'http://purl.org/dc/terms/',
        'o:prefix' => 'dcterms',
        'o:label' => 'Dublin Core',
        'o:comment' => 'Basic resource metadata (DCMI Metadata Terms)',
        'o:property' => [
          [
            'o:local_name' => 'title',
            'o:label' => 'Title',
            'o:comment' => 'A name given to the resource.',
          ],
          [
            'o:local_name' => 'description',
            'o:label' => 'Description',
            'o:comment' => 'An account of the resource.',
          ],
          [
            'o:local_name' => 'creator',
            'o:label' => 'Creator',
            'o:comment' => 'An entity primarily responsible for making the resource.',
          ],
        ],
      ]);
      $debug('Created minimal Dublin Core vocabulary directly through the API.');
    } else {
      $debug('Dublin Core vocabulary already registered in Omeka.');
    }
  } catch (Throwable $e) {
    $warnings[] = sprintf('Unable to import the Dublin Core vocabulary automatically: %s', $e->getMessage());
  }
};

if (!$status->isInstalled()) {
  $installer->registerVars('Omeka\\\\Installation\\\\Task\\\\CreateFirstUserTask', [
    'name' => '${config.admin.username}',
    'email' => '${config.admin.email}',
    'password-confirm' => [
      'password' => '${config.admin.password}',
    ],
  ]);

  $installer->registerVars('Omeka\\\\Installation\\\\Task\\\\AddDefaultSettingsTask', [
    'administrator_email' => '${config.admin.email}',
    'installation_title' => '${config.siteTitle}',
    'time_zone' => '${config.timezone}',
    'locale' => '${config.locale}',
  ]);

  if (!$installer->install()) {
    echo implode(PHP_EOL, $installer->getErrors()) . PHP_EOL;
    exit(1);
  }
}

$ensureAdminIdentity('${config.admin.email}');

$settings->set('administrator_email', '${config.admin.email}');
$settings->set('installation_title', '${config.siteTitle}');
$settings->set('locale', '${config.locale}');
$settings->set('time_zone', '${config.timezone}');

// Initialize MVC controller context so module install hooks
// can use controller plugins (Url, Messenger, etc.)
$mvcEvent = $application->getMvcEvent();
$playgroundController = new class extends \\Laminas\\Mvc\\Controller\\AbstractActionController {
    public function indexAction() { return []; }
};
$playgroundController->setEvent($mvcEvent);
$serviceManager->get('ControllerPluginManager')->setController($playgroundController);

foreach (($blueprint['modules'] ?? []) as $moduleSpec) {
  $moduleName = trim((string) ($moduleSpec['name'] ?? ''));
  if ($moduleName === '') {
    continue;
  }

  $module = $moduleManager->getModule($moduleName);
  if (!$module) {
    $sourceType = strtolower(trim((string) (($moduleSpec['source']['type'] ?? 'bundled'))));
    if ($sourceType !== 'bundled') {
      throw new RuntimeException(sprintf('Module "%s" was requested from source type "%s" but is still missing from the runtime filesystem.', $moduleName, $sourceType));
    }

    // A config entry that cannot be applied stops the deploy (shared spec).
    throw new RuntimeException(sprintf('Blueprint module "%s" is not in this runtime: give it a source, or use a bundled module.', $moduleName));
  }

  $targetState = $normalizeModuleState($moduleSpec['state'] ?? 'activate');
  $moduleState = $module->getState();

  if ($moduleState === Omeka\\Module\\Manager::STATE_NOT_INSTALLED && in_array($targetState, ['install', 'activate'], true)) {
    $moduleManager->install($module);
    $shouldRerunBootstrap = true;
    break;
  }

  if ($moduleState === Omeka\\Module\\Manager::STATE_NOT_ACTIVE && $targetState === 'activate') {
    $moduleManager->activate($module);
    $shouldRerunBootstrap = true;
    break;
  }
}

if ($shouldRerunBootstrap) {
  file_put_contents($statePath, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));
  echo "omeka-playground-bootstrap-continue\\n";
  foreach ($warnings as $warning) {
    echo "[warning] " . $warning . "\\n";
  }
  exit(0);
}

// Vocabularies, then resource templates (which may use their properties), once
// every module is active and before settings, users and content. Each source
// was downloaded by the worker (cachedPath). They are found by what identifies
// them in Omeka S, a vocabulary by its namespace URI and a template by its
// label, so later boots leave existing ones (and edits to them) untouched.
$rdfImporter = $serviceManager->get('Omeka\\\\RdfImporter');
foreach (($blueprint['vocabularies'] ?? []) as $vocabularySpec) {
  $namespaceUri = (string) $vocabularySpec['namespaceUri'];
  $vocabularyName = sprintf('vocabulary "%s" (%s)', $vocabularySpec['prefix'], $namespaceUri);
  if ($searchOne('vocabularies', ['namespace_uri' => $namespaceUri])) {
    $debug(sprintf('Blueprint %s already exists.', $vocabularyName));
    continue;
  }
  $format = strtolower(trim((string) ($vocabularySpec['format'] ?? '')));
  $importOptions = array_filter([
    'file' => $vocabularySpec['cachedPath'] ?? null,
    'format' => in_array($format, ['', 'auto'], true) ? 'guess' : $format,
    'lang' => $vocabularySpec['lang'] ?? null,
    'label_property' => $vocabularySpec['labelProperty'] ?? null,
    'comment_property' => $vocabularySpec['commentProperty'] ?? null,
  ], fn ($value) => $value !== null);
  try {
    $vocabulary = $rdfImporter->import('file', array_filter([
      'o:namespace_uri' => $namespaceUri,
      'o:prefix' => $vocabularySpec['prefix'],
      'o:label' => $vocabularySpec['label'],
      'o:comment' => $vocabularySpec['comment'] ?? null,
    ], fn ($value) => $value !== null), $importOptions)->getContent();
  } catch (Throwable $e) {
    throw new RuntimeException(sprintf('Unable to import blueprint %s from %s: %s', $vocabularyName, $vocabularySpec['source'], $describeThrowable($e)));
  }
  $debug(sprintf('Imported blueprint %s: %d classes, %d properties.', $vocabularyName, $vocabulary->resourceClassCount(), $vocabulary->propertyCount()));
}

if ($blueprint['resourceTemplates'] ?? []) {
  // Omeka's own import checks (the admin "Import" form): format validation,
  // and flagging the vocabulary members that exist in this installation.
  $dataTypeManager = $serviceManager->get('Omeka\\\\DataTypeManager');
  $templateImporter = new class($dataTypeManager) extends Omeka\\Controller\\Admin\\ResourceTemplateController {
    public function prepare($import)
    {
      return $this->importIsValid($import) ? $this->flagValid($import) : null;
    }
  };
  $templateImporter->setPluginManager($serviceManager->get('ControllerPluginManager'));
  $registeredDataTypes = $dataTypeManager->getRegisteredNames();
  // A custom vocabulary's id differs between installations, so its data type
  // (customvocab:<id>) is matched by label, as Omeka-S-Cli does.
  $customVocabsByLabel = [];
  foreach ($registeredDataTypes as $dataTypeName) {
    if (str_starts_with($dataTypeName, 'customvocab:')) {
      $customVocabsByLabel[$dataTypeManager->get($dataTypeName)->getLabel()] = $dataTypeName;
    }
  }
  foreach ($blueprint['resourceTemplates'] as $templateSpec) {
    $import = $templateImporter->prepare(json_decode((string) @file_get_contents($templateSpec['cachedPath'] ?? ''), true));
    if (!$import) {
      throw new RuntimeException(sprintf('Blueprint resource template %s is not a valid resource template export.', $templateSpec['source']));
    }
    $label = trim((string) ($templateSpec['label'] ?? '')) ?: $import['o:label'];
    $import['o:label'] = $label;
    if ($searchOne('resource_templates', ['label' => $label])) {
      $debug(sprintf('Blueprint resource template "%s" already exists.', $label));
      continue;
    }

    // What this installation lacks: flagValid() leaves those members without
    // an id. Data types registered by modules are kept too, not only the core ones.
    $term = fn (array $member) => $member['vocabulary_namespace_uri'] . $member['local_name'];
    $missing = [];
    if (isset($import['o:resource_class']) && empty($import['o:resource_class']['o:id'])) {
      $missing[] = 'class ' . $term($import['o:resource_class']);
    }
    foreach (['o:title_property', 'o:description_property'] as $key) {
      if (isset($import[$key]) && empty($import[$key]['o:id'])) {
        $missing[] = 'property ' . $term($import[$key]);
      }
    }
    foreach ($import['o:resource_template_property'] as $index => $templateProperty) {
      if (empty($templateProperty['o:property'])) {
        $missing[] = 'property ' . $term($templateProperty);
        continue;
      }
      $dataTypeNames = [];
      foreach (($templateProperty['data_types'] ?? []) as $dataTypeName => $dataType) {
        if (str_starts_with($dataTypeName, 'customvocab:') && !in_array($dataTypeName, $registeredDataTypes, true)) {
          $dataTypeName = $customVocabsByLabel[$dataType['label'] ?? ''] ?? $dataTypeName;
        }
        $dataTypeNames[] = $dataTypeName;
      }
      foreach (array_diff($dataTypeNames, $registeredDataTypes) as $dataTypeName) {
        $missing[] = 'data type ' . $dataTypeName;
      }
      $import['o:resource_template_property'][$index]['o:data_type'] = array_values(array_intersect($dataTypeNames, $registeredDataTypes));
    }
    $missing = array_unique($missing);
    if ($missing && empty($templateSpec['ignoreDeps'])) {
      throw new RuntimeException(sprintf('Blueprint resource template "%s" needs what this installation lacks (declare it, or set ignoreDeps to import without it): %s.', $label, implode(', ', $missing)));
    }
    if ($missing) {
      $warnings[] = sprintf('Resource template "%s" imported without: %s.', $label, implode(', ', $missing));
    }

    try {
      $apiManager->create('resource_templates', $import);
    } catch (Throwable $e) {
      throw new RuntimeException(sprintf('Unable to import blueprint resource template "%s": %s', $label, $describeThrowable($e)));
    }
    $debug(sprintf('Imported blueprint resource template "%s".', $label));
  }
  $serviceManager->get('ControllerPluginManager')->setController($playgroundController);
}

// Create blueprint users only after all modules are installed and active, so
// module-defined roles (e.g. IsolatedSites' "site_editor") are registered and
// pass user validation, and apply each user's per-user settings.
$users = $blueprint['users'] ?? [];
if (!$users) {
  $users = [[
    'username' => '${config.admin.username}',
    'email' => '${config.admin.email}',
    'password' => '${config.admin.password}',
    'role' => 'global_admin',
    'isActive' => true,
  ]];
}

$userSettingsService = $serviceManager->get('Omeka\\\\Settings\\\\User');
foreach ($users as $userSpec) {
  $user = $upsertUser($userSpec);
  if ($user && !empty($userSpec['settings']) && is_array($userSpec['settings'])) {
    $userSettingsService->setTargetId($user->getId());
    foreach ($userSpec['settings'] as $settingKey => $settingValue) {
      $userSettingsService->set($settingKey, $settingValue);
    }
  }
}

$primaryAdmin = $ensureAdminIdentity($users[0]['email'] ?? '${config.admin.email}');
if (!$primaryAdmin) {
  throw new RuntimeException('Unable to establish a global admin identity for blueprint provisioning.');
}

// Support a list of sites (with per-user permissions); fall back to the legacy
// singular "site" key for backward compatibility.
$siteSpecs = $blueprint['sites'] ?? [];
if (!$siteSpecs && is_array($blueprint['site'] ?? null)) {
  $siteSpecs = [$blueprint['site']];
}

$siteRepo = $entityManager->getRepository(Omeka\\Entity\\Site::class);
// Site ids by lower-cased slug and title, for items[].sites.
$siteIdsByRef = [];
$defaultSiteId = null;
foreach ($siteSpecs as $siteSpec) {
  if (!is_array($siteSpec) || empty($siteSpec['title'])) {
    continue;
  }

  $themeName = trim((string) ($siteSpec['theme'] ?? 'default'));
  if (!$themeManager->getTheme($themeName)) {
    $themeSpec = $themeSpecsByName[$themeName] ?? null;
    $sourceType = strtolower(trim((string) (($themeSpec['source']['type'] ?? 'bundled'))));
    if ($sourceType !== 'bundled') {
      throw new RuntimeException(sprintf('Theme "%s" was requested from source type "%s" but is still missing from the runtime filesystem.', $themeName, $sourceType));
    }

    throw new RuntimeException(sprintf('Blueprint site "%s" uses the theme "%s", which is not in this runtime: declare it in themes with a source.', $siteSpec['title'], $themeName));
  }

  // Without a slug Omeka S derives one from the title, and the title then
  // identifies the site, as in Omeka-S-Cli.
  $slug = trim((string) ($siteSpec['slug'] ?? ''));
  $title = trim((string) $siteSpec['title']);
  $site = $siteRepo->findOneBy($slug !== '' ? ['slug' => $slug] : ['title' => $title]);

  try {
    if ($site) {
      // An existing site is left as it is (Omeka-S-Cli without --update), so
      // the user's changes survive a reload.
      $siteResource = $apiManager->read('sites', $site->getId())->getContent();
      $debug(sprintf('Blueprint site "%s" already exists.', $title));
    } else {
      $payload = [
        'o:title' => $title,
        'o:theme' => $themeName,
        'o:is_public' => array_key_exists('isPublic', $siteSpec) ? (bool) $siteSpec['isPublic'] : true,
        // default on, as in the admin form and Omeka-S-Cli
        'o:assign_new_items' => array_key_exists('assignNewItems', $siteSpec) ? (bool) $siteSpec['assignNewItems'] : true,
        'o:item_pool' => [],
      ];
      if ($slug !== '') {
        $payload['o:slug'] = $slug;
      }
      if (!empty($siteSpec['summary'])) {
        $payload['o:summary'] = $siteSpec['summary'];
      }
      // Omeka S makes the administrator creating it the owner and a site admin.
      $siteResource = $apiManager->create('sites', $payload)->getContent();
      $debug(sprintf('Created site "%s" (#%s).', $title, $siteResource->id()));
      if (!empty($siteSpec['setAsDefault'])) {
        $settings->set('default_site', $siteResource->id());
      }
    }
    $siteIdsByRef[strtolower($siteResource->slug())] = $siteResource->id();
    $siteIdsByRef += [strtolower($siteResource->title()) => $siteResource->id()];
    if (!empty($siteSpec['setAsDefault'])) {
      $defaultSiteId = $siteResource->id();
    }

    // Permissions by email: a missing one is added, a different role is left
    // as it is, and none is removed (Omeka-S-Cli without --update).
    $current = [];
    foreach ($siteResource->sitePermissions() as $sitePermission) {
      $current[$sitePermission->user()->id()] = $sitePermission->role();
    }
    $added = false;
    foreach (($siteSpec['permissions'] ?? []) as $permission) {
      $permissionEmail = trim((string) ($permission['user'] ?? ''));
      if ($permissionEmail === '') {
        continue;
      }
      $permissionUser = $findUserByEmail($permissionEmail);
      if (!$permissionUser) {
        $warnings[] = sprintf('Site "%s" permission skipped: user "%s" was not found.', $title, $permissionEmail);
        continue;
      }
      $role = trim((string) ($permission['role'] ?? 'viewer')) ?: 'viewer';
      $have = $current[$permissionUser->getId()] ?? null;
      if ($have === $role) {
        continue;
      }
      if ($have !== null) {
        $warnings[] = sprintf('Site "%s": "%s" has the %s role, the blueprint asks for %s; left as it is.', $title, $permissionEmail, $have, $role);
        continue;
      }
      $current[$permissionUser->getId()] = $role;
      $added = true;
    }
    if ($added) {
      $sitePermissions = [];
      foreach ($current as $userId => $role) {
        $sitePermissions[] = ['o:user' => ['o:id' => $userId], 'o:role' => $role];
      }
      $apiManager->update('sites', $siteResource->id(), ['o:site_permission' => $sitePermissions], [], ['isPartial' => true]);
    }
  } catch (Throwable $e) {
    throw new RuntimeException(sprintf('Unable to provision blueprint site "%s": %s', $title, $describeThrowable($e)));
  }
}

if (!$defaultSiteId && $siteIdsByRef) {
  $defaultSiteId = reset($siteIdsByRef);
}

// Global settings come last, as in Omeka-S-Cli, so a module installed above or
// the sites (default_site) cannot override them. Like install, they are
// re-applied on every boot.
foreach (($blueprint['settings'] ?? []) as $settingKey => $settingValue) {
  $settings->set((string) $settingKey, $settingValue);
}

$ensureCoreVocabulary();
$titlePropertyId = $propertyIdByTerm('dcterms:title');
$descriptionPropertyId = $propertyIdByTerm('dcterms:description');
$creatorPropertyId = $propertyIdByTerm('dcterms:creator');
$debug(sprintf(
  'Resolved property ids: title=%s description=%s creator=%s',
  json_encode($titlePropertyId),
  json_encode($descriptionPropertyId),
  json_encode($creatorPropertyId)
));

// Portable JSON-LD (Omeka-S-Cli's format): Omeka's JSON-LD with an inline
// @context, where o-ref:id names the record's identity and o-ref:ref a linked
// record, both {"<term>": "<value>"}; classes by o:term, templates by o:label,
// sites by o:slug. The same rules as Omeka-S-Cli's PayloadBuilder: properties
// are matched by namespace and an existing record is left as it is. A problem,
// an unresolved or ambiguous reference included, is an error for the entry.
//
// The onError of a content entry decides what an error does: "fail" (the
// default) stops the boot, "skip" leaves the entry out with a warning.
$contentError = function (array $spec, string $message) use (&$warnings) {
  if (($spec['onError'] ?? 'fail') === 'skip') {
    $warnings[] = 'Skipped ' . $message;
    return;
  }
  throw new RuntimeException('Blueprint ' . $message . ' Set "onError": "skip" on the entry to boot without it.');
};
// An item created in this boot whose media failed is removed again, so that
// the item and its media are created together, or not at all.
$deleteResource = function (string $resource, int $id) use ($apiManager, $debug, $describeThrowable) {
  try {
    $apiManager->delete($resource, $id);
  } catch (Throwable $e) {
    $debug(sprintf('Unable to remove %s #%s: %s', $resource, $id, $describeThrowable($e)));
  }
};
$oRefNamespace = 'https://omeka-s-contrib.github.io/omeka-s-ref/ns#';
$dataTypeManager = $serviceManager->get('Omeka\\\\DataTypeManager');
$vocabularyBy = function (string $field, string $value) use ($searchOne) {
  static $cache = [];
  $key = $field . '|' . $value;
  if (!array_key_exists($key, $cache)) {
    $cache[$key] = $searchOne('vocabularies', [$field => $value]);
  }
  return $cache[$key];
};
$hasProperty = function (string $term) use ($searchOne) {
  static $cache = [];
  return $cache[$term] ??= (bool) $searchOne('properties', ['term' => $term]);
};
// The ids of the records with a value; two at most, enough to see ambiguity.
$findByValue = function (string $resource, string $term, string $value) use ($apiManager) {
  return $apiManager->search($resource, [
    'property' => [['property' => $term, 'type' => 'eq', 'text' => $value]],
    'limit' => 2,
  ], ['returnScalar' => 'id'])->getContent();
};
$importPortable = function (string $resource, array $spec) use (
  $apiManager, $searchOne, $vocabularyBy, $hasProperty, $findByValue, $dataTypeManager,
  $oRefNamespace, $siteRepo, &$siteIdsByRef, &$defaultSiteId, &$warnings, $debug, $describeThrowable, $contentError
) {
  $source = (string) $spec['source'];
  $document = is_readable($spec['cachedPath'] ?? '') ? json_decode((string) file_get_contents($spec['cachedPath']), true) : null;
  if (!is_array($document)) {
    $contentError($spec, sprintf('content "%s": %s', $source, isset($spec['fetchError'])
      ? sprintf('unable to download it (%s).', $spec['fetchError'])
      : 'it is not a JSON-LD object.'));
    return null;
  }
  $context = array_filter(is_array($document['@context'] ?? null) ? $document['@context'] : [], 'is_string');
  $refPrefix = array_search($oRefNamespace, $context, true) ?: 'o-ref';
  $refKey = $refPrefix . ':ref';
  $problems = [];
  $notes = [];

  // A document term under the prefix this installation uses for its namespace.
  $mapTerm = function (string $term) use ($context, $vocabularyBy, &$problems) {
    [$prefix, $local] = array_pad(explode(':', $term, 2), 2, '');
    $namespace = $context[$prefix] ?? $vocabularyBy('prefix', $prefix)?->namespaceUri();
    if ($namespace === null) {
      $problems[] = sprintf('"%s": unknown prefix "%s"', $term, $prefix);
      return null;
    }
    $vocabulary = $vocabularyBy('namespace_uri', $namespace);
    if (!$vocabulary) {
      $problems[] = sprintf('"%s": vocabulary %s is not installed', $term, $namespace);
      return null;
    }
    return $vocabulary->prefix() . ':' . $local;
  };
  $resolveRef = function ($ref, string $target, string $what) use ($mapTerm, $findByValue, &$problems) {
    if (!is_array($ref) || count($ref) !== 1 || !is_string(array_key_first($ref)) || !is_scalar(reset($ref))) {
      $problems[] = sprintf('%s has an invalid reference', $what);
      return null;
    }
    $term = (string) array_key_first($ref);
    $value = (string) reset($ref);
    $mapped = $mapTerm($term);
    $ids = $mapped ? $findByValue($target, $mapped, $value) : [];
    if (count($ids) === 1) {
      return (int) reset($ids);
    }
    $problems[] = sprintf('%s to %s = "%s" %s', $what, $term, $value, $ids ? 'is ambiguous' : 'was not found');
    return null;
  };
  $isValueList = function ($values) use ($refKey) {
    if (!is_array($values) || !$values || !array_is_list($values)) {
      return false;
    }
    foreach ($values as $value) {
      if (!is_array($value) || !array_intersect(['type', '@value', '@id', 'value_resource_id', $refKey], array_keys($value))) {
        return false;
      }
    }
    return true;
  };
  $isPropertyKey = function ($key) {
    return is_string($key) && preg_match('/^[^:@]+:[^:]+$/', $key) && !str_starts_with($key, 'o:');
  };
  $mapValues = function (string $key, array $values) use (&$mapValues, $mapTerm, $hasProperty, $resolveRef, $isValueList, $isPropertyKey, $dataTypeManager, $refKey, &$problems) {
    $term = $mapTerm($key);
    if ($term === null) {
      return [null, []];
    }
    if (!$hasProperty($term)) {
      $problems[] = sprintf('property "%s" does not exist', $key);
      return [null, []];
    }
    $out = [];
    foreach ($values as $value) {
      $type = $value['type'] ?? null;
      if (!is_string($type) || $type === '') {
        $problems[] = sprintf('"%s": a value has no type', $key);
        continue;
      }
      if (!$dataTypeManager->has($type)) {
        $problems[] = sprintf('"%s": data type "%s" is not available', $key, $type);
        continue;
      }
      if (isset($value[$refKey])) {
        $target = ['resource:itemset' => 'item_sets', 'resource:media' => 'media'][$type] ?? 'items';
        $id = $resolveRef($value[$refKey], $target, sprintf('link "%s"', $key));
        if ($id === null) {
          continue;
        }
        unset($value[$refKey], $value['@id']);
        $value['value_resource_id'] = $id;
      }
      foreach (array_keys($value) as $valueKey) {
        if (in_array($valueKey, ['property_id', 'property_label', 'value_resource_name', 'url', 'display_title'], true) || str_starts_with((string) $valueKey, 'thumbnail_')) {
          unset($value[$valueKey]);
        }
      }
      if (is_array($value['@annotation'] ?? null)) {
        $annotation = [];
        foreach ($value['@annotation'] as $annotationKey => $annotationValues) {
          if ($isPropertyKey($annotationKey) && $isValueList($annotationValues)) {
            [$annotationTerm, $annotationValues] = $mapValues($annotationKey, $annotationValues);
            if ($annotationTerm !== null && $annotationValues) {
              $annotation[$annotationTerm] = $annotationValues;
            }
          } else {
            $annotation[$annotationKey] = $annotationValues;
          }
        }
        $value['@annotation'] = $annotation;
      }
      $value['property_id'] = 'auto';
      $out[] = $value;
    }
    return [$term, $out];
  };

  $payload = [];
  $namedSites = 0;
  foreach ($document as $key => $value) {
    $prefix = is_string($key) ? explode(':', $key, 2)[0] : '';
    if (!is_string($key) || ($context[$prefix] ?? ($prefix === 'o-ref' ? $oRefNamespace : null)) === $oRefNamespace
      || in_array($key, ['@context', '@id', '@type', '@reverse', 'o:id', 'o:owner', 'o:created', 'o:modified', 'o:title', 'o:thumbnail', 'thumbnail_display_urls', 'o:primary_media', 'o:media'], true)) {
      continue;
    }
    if ($key === 'o:resource_class') {
      $term = is_string($value['o:term'] ?? null) ? $mapTerm($value['o:term']) : null;
      $class = $term ? $searchOne('resource_classes', ['term' => $term]) : null;
      if ($class) {
        $payload[$key] = ['o:id' => $class->id()];
      } elseif ($term) {
        $problems[] = sprintf('resource class "%s" not found', $value['o:term']);
      }
    } elseif ($key === 'o:resource_template') {
      $label = is_string($value['o:label'] ?? null) ? $value['o:label'] : null;
      $template = $label ? $searchOne('resource_templates', ['label' => $label]) : null;
      if ($template) {
        $payload[$key] = ['o:id' => $template->id()];
      } elseif ($label) {
        $problems[] = sprintf('resource template "%s" not found', $label);
      }
    } elseif ($key === 'o:item_set' || $key === 'o:site') {
      if ($resource !== 'items') {
        continue;
      }
      $payload[$key] = [];
      foreach (is_array($value) ? $value : [] as $entry) {
        if ($key === 'o:item_set' && isset($entry[$refKey])) {
          $id = $resolveRef($entry[$refKey], 'item_sets', 'link "o:item_set"');
        } elseif ($key === 'o:site' && is_string($entry['o:slug'] ?? null)) {
          $namedSites++;
          $site = $siteRepo->findOneBy(['slug' => $entry['o:slug']]);
          $id = $site?->getId();
          if (!$site) {
            $notes[] = sprintf('site "%s" not found', $entry['o:slug']);
          }
        } else {
          $id = null;
        }
        if ($id !== null) {
          $payload[$key][] = ['o:id' => $id];
        }
      }
    } elseif ($isPropertyKey($key) && $isValueList($value)) {
      [$term, $values] = $mapValues($key, $value);
      if ($term !== null && $values) {
        $payload[$term] = $values;
      }
    } else {
      // o:is_public, o:is_open, ...
      $payload[$key] = $value;
    }
  }

  // The blueprint's sites replace the file's; no match, the default site.
  if ($resource === 'items') {
    if ($spec['sites'] ?? []) {
      $payload['o:site'] = [];
      foreach ($spec['sites'] as $siteRef) {
        if (isset($siteIdsByRef[strtolower($siteRef)])) {
          $payload['o:site'][] = ['o:id' => $siteIdsByRef[strtolower($siteRef)]];
        }
      }
      $namedSites = count($spec['sites']);
    }
    // an explicit empty o:site keeps the item out of every site
    if (empty($payload['o:site']) && ($namedSites || !isset($payload['o:site']))) {
      unset($payload['o:site']);
      if ($defaultSiteId) {
        $payload['o:site'] = [['o:id' => $defaultSiteId]];
      }
    }
  }

  $title = $payload['dcterms:title'][0]['@value'] ?? (is_string($document['o:title'] ?? null) ? $document['o:title'] : null);
  $label = sprintf('%s "%s"', $resource === 'items' ? 'item' : 'item set', $title ?? basename(parse_url($source, PHP_URL_PATH) ?: $source));
  foreach ($notes as $note) {
    $warnings[] = sprintf('Content %s: %s.', $label, $note);
  }
  if ($problems) {
    $contentError($spec, sprintf('content %s: %s.', $label, implode('; ', array_unique($problems))));
    return null;
  }

  // Identity: o-ref:id, else the title.
  $identity = $document[$refPrefix . ':id'] ?? null;
  $existing = [];
  if (is_array($identity) && count($identity) === 1 && is_string(array_key_first($identity)) && is_scalar(reset($identity))) {
    $identityTerm = $mapTerm((string) array_key_first($identity));
    $existing = $identityTerm ? $findByValue($resource, $identityTerm, (string) reset($identity)) : [];
  } elseif ($title !== null) {
    $existing = $findByValue($resource, 'dcterms:title', (string) $title);
  }
  if ($existing) {
    $debug(sprintf('Content %s already exists (#%s).', $label, reset($existing)));
    return ['id' => (int) reset($existing), 'title' => $title, 'label' => $label, 'created' => false];
  }

  try {
    $id = $apiManager->create($resource, $payload)->getContent()->id();
  } catch (Throwable $e) {
    $contentError($spec, sprintf('content %s: %s', $label, $describeThrowable($e)));
    return null;
  }
  $debug(sprintf('Created content %s (#%s) from "%s".', $label, $id, $source));
  return ['id' => $id, 'title' => $title, 'label' => $label, 'created' => true];
};

// The media that could not be attached, as error messages.
$attachMedia = function (int $itemId, string $itemTitle, array $mediaSpecs) use ($apiManager, $findExistingMediaBySource, $literalValues, $titlePropertyId, $debug, $describeThrowable) {
  $errors = [];
  foreach ($mediaSpecs as $mediaSpec) {
    if (($mediaSpec['type'] ?? 'url') !== 'url' || empty($mediaSpec['url'])) {
      continue;
    }

    $mediaSource = trim((string) $mediaSpec['url']);
    if ($mediaSource === '') {
      continue;
    }

    if ($findExistingMediaBySource($itemId, $mediaSource)) {
      $debug(sprintf('Skipped media "%s" for item "%s" (#%s) because it already exists.', $mediaSource, $itemTitle, $itemId));
      continue;
    }

    $cachedPath = isset($mediaSpec['cachedPath']) ? trim((string) $mediaSpec['cachedPath']) : '';
    $mediaPayload = [
      'o:item' => ['o:id' => $itemId],
      'o:source' => $mediaSource,
    ];
    if (!empty($mediaSpec['title'])) {
      $mediaPayload['dcterms:title'] = $literalValues($titlePropertyId, $mediaSpec['title']);
    }
    if (!empty($mediaSpec['altText'])) {
      $mediaPayload['o:alt_text'] = $mediaSpec['altText'];
    }

    try {
      if ($cachedPath !== '' && is_readable($cachedPath)) {
        $mediaPayload['o:ingester'] = 'playground_cached_file';
        $mediaPayload['playground_cached_path'] = $cachedPath;
        $mediaPayload['playground_cached_name'] = !empty($mediaSpec['cachedName']) ? $mediaSpec['cachedName'] : basename($cachedPath);
        $mediaResponse = $apiManager->create('media', $mediaPayload);
      } else {
        $mediaPayload['o:ingester'] = 'url';
        $mediaPayload['ingest_url'] = $mediaSource;
        $mediaResponse = $apiManager->create('media', $mediaPayload);
      }
      $debug(sprintf('Created media for item "%s" (#%s) from "%s" (#%s).', $itemTitle, $itemId, $mediaSource, $mediaResponse->getContent()->id()));
    } catch (Throwable $e) {
      $errors[] = sprintf('media "%s": %s', $mediaSource, $describeThrowable($e));
    }
  }
  return $errors;
};

$itemSetIdsByTitle = [];
if ($titlePropertyId && $shouldSeedContent) {
foreach (($blueprint['itemSets'] ?? []) as $itemSetSpec) {
  if (!empty($itemSetSpec['source'])) {
    $imported = $importPortable('item_sets', $itemSetSpec);
    if ($imported && $imported['title'] !== null) {
      $itemSetIdsByTitle[$imported['title']] = $imported['id'];
    }
    continue;
  }
  if (empty($itemSetSpec['title'])) {
    continue;
  }

  $searchQuery = [
    'property' => [[
      'property' => $titlePropertyId,
      'type' => 'eq',
      'text' => $itemSetSpec['title'],
    ]],
  ];
  $existing = $titlePropertyId ? $searchOne('item_sets', $searchQuery) : null;
  $payload = [
    'dcterms:title' => $literalValues($titlePropertyId, $itemSetSpec['title']),
  ];
  if (!empty($itemSetSpec['description'])) {
    $payload['dcterms:description'] = $literalValues($descriptionPropertyId, $itemSetSpec['description']);
  }

  try {
    if ($existing) {
      $apiManager->update('item_sets', $existing->id(), $payload);
      $itemSetIdsByTitle[$itemSetSpec['title']] = $existing->id();
      $debug(sprintf('Updated item set "%s" (#%s).', $itemSetSpec['title'], $existing->id()));
    } else {
      $response = $apiManager->create('item_sets', $payload);
      $itemSetIdsByTitle[$itemSetSpec['title']] = $response->getContent()->id();
      $debug(sprintf('Created item set "%s" (#%s).', $itemSetSpec['title'], $response->getContent()->id()));
    }
  } catch (Throwable $e) {
    $contentError($itemSetSpec, sprintf('item set "%s": %s', $itemSetSpec['title'], $describeThrowable($e)));
  }
}

foreach (($blueprint['items'] ?? []) as $itemSpec) {
  if (!empty($itemSpec['source'])) {
    $imported = $importPortable('items', $itemSpec);
    if ($imported && $imported['created']) {
      $mediaErrors = $attachMedia($imported['id'], $imported['title'] ?? $itemSpec['source'], $itemSpec['media'] ?? []);
      if ($mediaErrors) {
        $deleteResource('items', $imported['id']);
        $contentError($itemSpec, sprintf('content %s: %s.', $imported['label'], implode('; ', $mediaErrors)));
      }
    }
    continue;
  }
  if (empty($itemSpec['title'])) {
    continue;
  }

  $searchQuery = [
    'property' => [[
      'property' => $titlePropertyId,
      'type' => 'eq',
      'text' => $itemSpec['title'],
    ]],
  ];
  $existing = $titlePropertyId ? $searchOne('items', $searchQuery) : null;
  $payload = [
    'dcterms:title' => $literalValues($titlePropertyId, $itemSpec['title']),
  ];

  if (!empty($itemSpec['description'])) {
    $payload['dcterms:description'] = $literalValues($descriptionPropertyId, $itemSpec['description']);
  }

  if (!empty($itemSpec['creator'])) {
    $payload['dcterms:creator'] = $literalValues($creatorPropertyId, $itemSpec['creator']);
  }

  $itemSetIds = [];
  $missingItemSets = [];
  foreach (($itemSpec['itemSets'] ?? []) as $itemSetTitle) {
    if (isset($itemSetIdsByTitle[$itemSetTitle])) {
      $itemSetIds[] = ['o:id' => $itemSetIdsByTitle[$itemSetTitle]];
    } else {
      $missingItemSets[] = '"' . $itemSetTitle . '"';
    }
  }
  if ($missingItemSets) {
    $contentError($itemSpec, sprintf('item "%s": item set %s was not created.', $itemSpec['title'], implode(', ', $missingItemSets)));
    continue;
  }
  if ($itemSetIds) {
    $payload['o:item_set'] = $itemSetIds;
  }

  $itemSiteIds = [];
  foreach (($itemSpec['sites'] ?? []) as $itemSiteSlug) {
    $itemSiteSlug = trim((string) $itemSiteSlug);
    if ($itemSiteSlug !== '' && isset($siteIdsByRef[strtolower($itemSiteSlug)])) {
      $itemSiteIds[] = ['o:id' => $siteIdsByRef[strtolower($itemSiteSlug)]];
    }
  }
  if (!$itemSiteIds && $defaultSiteId) {
    $itemSiteIds[] = ['o:id' => $defaultSiteId];
  }
  if ($itemSiteIds) {
    $payload['o:site'] = $itemSiteIds;
  }

  try {
    if ($existing) {
      $apiManager->update('items', $existing->id(), $payload);
      $itemId = $existing->id();
      $debug(sprintf('Updated item "%s" (#%s).', $itemSpec['title'], $existing->id()));
    } else {
      $response = $apiManager->create('items', $payload);
      $itemId = $response->getContent()->id();
      $debug(sprintf('Created item "%s" (#%s).', $itemSpec['title'], $itemId));
    }
  } catch (Throwable $e) {
    $contentError($itemSpec, sprintf('item "%s": %s', $itemSpec['title'], $describeThrowable($e)));
    continue;
  }

  $mediaErrors = $attachMedia($itemId, $itemSpec['title'], $itemSpec['media'] ?? []);
  if ($mediaErrors) {
    // an item that already existed stays; one created now goes with its media
    if (!$existing) {
      $deleteResource('items', $itemId);
    }
    $contentError($itemSpec, sprintf('item "%s": %s.', $itemSpec['title'], implode('; ', $mediaErrors)));
  }
}
} elseif ($shouldSeedContent && (($blueprint['itemSets'] ?? []) || ($blueprint['items'] ?? []))) {
  $warnings[] = 'Blueprint content provisioning was skipped because dcterms:title is not available in this runtime.';
}

if ($shouldSeedContent) {
  @mkdir(dirname($contentMarkerPath), 0777, true);
  @file_put_contents($contentMarkerPath, gmdate('c'));
}
file_put_contents($statePath, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));
echo "omeka-playground-bootstrap-complete\\n";
foreach ($warnings as $warning) {
  echo "[warning] " . $warning . "\\n";
}
`;
}

function buildProbeScript() {
  return `<?php
$result = [
  'php_ini_loaded_file' => php_ini_loaded_file(),
  'pdo_loaded' => extension_loaded('PDO'),
  'sqlite_loaded' => extension_loaded('sqlite3'),
  'pdo_sqlite_loaded' => extension_loaded('pdo_sqlite'),
  'available_drivers' => class_exists('PDO') ? PDO::getAvailableDrivers() : [],
  'php_ini' => @file_get_contents('/php.ini'),
];
if (is_file('${PLAYGROUND_DB_PATH}') && filesize('${PLAYGROUND_DB_PATH}') > 0) {
  try {
    MysqlSqliteBridge\\Engine::open('${PLAYGROUND_DB_PATH}', ['database' => 'omeka', 'mysql_collations' => true])
      ->migrateCollations(atomic: true);
  } catch (MysqlSqliteBridge\\QueryException $e) {
    $result['collation_error'] = $e->errno;
  }
}

header('Content-Type: application/json');
echo json_encode($result, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
`;
}

function extractCsrfField(html) {
  const match = html.match(
    /<input[^>]+type=["']hidden["'][^>]+name=["']([^"']+_csrf|csrf)["'][^>]+value=["']([^"']*)["'][^>]*>/iu,
  );
  if (!match) {
    return null;
  }

  return {
    name: match[1],
    value: match[2],
  };
}

function buildFormUrlEncoded(payload) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    body.set(key, value);
  }
  return body.toString();
}

function isLoginPage(html) {
  return (
    /<body[^>]*class=["'][^"']*\blogin\b[^"']*["']/iu.test(html) ||
    /<h1>\s*Log in\s*<\/h1>/iu.test(html)
  );
}

async function performAutologin(php, config, publish) {
  publish("Signing in admin user automatically.", 0.9);

  const loginUrl = "https://playground.internal/login";
  const adminUrl = "https://playground.internal/admin";

  const loginPage = await php.request(new Request(loginUrl));
  const loginHtml = await loginPage.text();
  const csrfField = extractCsrfField(loginHtml);

  const formPayload = {
    email: config.admin.email,
    password: config.admin.password,
    submit: "Log in",
  };

  if (csrfField) {
    formPayload[csrfField.name] = csrfField.value;
  }

  const loginResponse = await php.request(
    new Request(loginUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: buildFormUrlEncoded(formPayload),
    }),
  );

  const location = loginResponse.headers.get("location") || "";
  if (location && /\/admin(?:\/|$)?/u.test(location)) {
    return {
      ok: true,
      path: "/admin",
    };
  }

  const adminResponse = await php.request(new Request(adminUrl));
  const adminHtml = await adminResponse.text();
  const adminLocation = adminResponse.headers.get("location") || "";
  const landedOnLogin =
    /\/login(?:\/|$)?/u.test(adminLocation) || isLoginPage(adminHtml);

  if (landedOnLogin) {
    return {
      ok: false,
      path: "/login",
      warning: "Automatic admin login did not establish a browser session.",
    };
  }

  return {
    ok: true,
    path: "/admin",
  };
}

function buildPhpIni(config) {
  const debugEnabled = config.debug?.enabled === true;

  return [
    `display_errors=${debugEnabled ? 1 : 0}`,
    `display_startup_errors=${debugEnabled ? 1 : 0}`,
    `error_reporting=${debugEnabled ? "E_ALL" : "E_ALL & ~E_DEPRECATED"}`,
    "memory_limit=256M",
    "max_execution_time=30",
    "allow_url_fopen=1",
    `auto_prepend_file=${PLAYGROUND_PREPEND_PATH}`,
    `date.timezone=${config.timezone}`,
    "session.save_path=/persist/mutable/session",
    "opcache.jit=0",
    "opcache.memory_consumption=96",
    "opcache.interned_strings_buffer=16",
    "",
  ].join("\n");
}

async function ensureDir(php, path) {
  const segments = path.split("/").filter(Boolean);
  let current = "";
  for (const segment of segments) {
    current = `${current}/${segment}`;
    const about = await php.analyzePath(current);
    if (!about?.exists) {
      try {
        await php.mkdir(current);
      } catch {
        // Ignore races between workers/requests.
      }
    }
  }
}

async function ensureMutableLayout(php) {
  for (const path of [
    "/persist",
    "/persist/addons",
    "/persist/mutable",
    "/persist/mutable/config",
    "/persist/mutable/db",
    "/persist/mutable/files",
    "/persist/mutable/logs",
    "/persist/mutable/session",
    "/persist/runtime",
    PLAYGROUND_BLUEPRINT_MEDIA_PATH,
  ]) {
    await ensureDir(php, path);
  }
}

async function resetPersistedState(php) {
  const binary = await php.binary;
  const { FS } = binary;
  const persistedRoot = "/persist";
  const about = FS.analyzePath(persistedRoot);
  if (!about.exists) {
    return;
  }

  for (const entry of FS.readdir(persistedRoot)) {
    if (entry === "." || entry === "..") {
      continue;
    }
    removeNodeIfPresent(
      FS,
      `${persistedRoot}/${entry}`.replace(/\/{2,}/gu, "/"),
    );
  }
}

function sanitizeMediaFilename(value, fallback = "media.bin") {
  const normalized = String(value || "")
    .trim()
    .replace(/[?#].*$/u, "");
  const candidate = normalized.split("/").filter(Boolean).pop() || fallback;
  const sanitized = candidate.replace(/[^a-zA-Z0-9._-]/gu, "_");
  return sanitized || fallback;
}

function buildBlueprintMediaCachePath(itemIndex, mediaIndex, filename) {
  const safeName = sanitizeMediaFilename(
    filename,
    `media-${itemIndex + 1}-${mediaIndex + 1}.bin`,
  );
  return `${PLAYGROUND_BLUEPRINT_MEDIA_PATH}/item-${itemIndex + 1}-media-${mediaIndex + 1}-${safeName}`;
}

async function cacheBlueprintMediaFiles({ php, blueprint, publish }) {
  const stagedBlueprint = structuredClone(blueprint);
  const items = Array.isArray(stagedBlueprint.items)
    ? stagedBlueprint.items
    : [];

  for (const [itemIndex, item] of items.entries()) {
    const mediaEntries = Array.isArray(item.media) ? item.media : [];
    for (const [mediaIndex, media] of mediaEntries.entries()) {
      if ((media?.type || "url") !== "url" || !media?.url) {
        continue;
      }

      const sourceUrl = String(media.url).trim();
      if (!sourceUrl) {
        continue;
      }

      try {
        const directFetch =
          globalThis.__omekaOriginalFetch || globalThis.fetch.bind(globalThis);
        const response = await directFetch(sourceUrl, { redirect: "follow" });
        if (!response.ok) {
          throw new Error(`${response.status} ${response.statusText}`.trim());
        }

        const bytes = new Uint8Array(await response.arrayBuffer());
        const cachedName = sanitizeMediaFilename(
          new URL(response.url || sourceUrl, sourceUrl).pathname,
          `media-${itemIndex + 1}-${mediaIndex + 1}.bin`,
        );
        const cachedPath = buildBlueprintMediaCachePath(
          itemIndex,
          mediaIndex,
          cachedName,
        );
        await php.writeFile(cachedPath, bytes);
        media.cachedPath = cachedPath;
        media.cachedName = cachedName;
      } catch (error) {
        const detail = error?.message ? String(error.message) : String(error);
        publish(
          `[warning] Unable to prefetch media "${sourceUrl}" for blueprint item "${item.title || `#${itemIndex + 1}`}": ${detail}`,
          0.56,
        );
      }
    }
  }

  return stagedBlueprint;
}

function removeNodeIfPresent(FS, path) {
  // Inspect the node itself: following a final symlink would recurse into its
  // target and delete it (e.g. /www/omeka/files -> /persist/mutable/files).
  const about = FS.analyzePath(path, true);
  if (!about.exists) {
    return;
  }

  const mode = about.object?.mode;
  if (typeof mode === "number" && FS.isDir(mode)) {
    for (const entry of FS.readdir(path)) {
      if (entry === "." || entry === "..") {
        continue;
      }
      removeNodeIfPresent(FS, `${path}/${entry}`.replace(/\/{2,}/gu, "/"));
    }
    FS.rmdir(path);
    return;
  }

  FS.unlink(path);
}

async function linkMutableFilesDir(php) {
  const binary = await php.binary;
  const { FS } = binary;
  const targetPath = `${OMEKA_ROOT}/files`;
  const about = FS.analyzePath(targetPath, true);

  if (about.exists) {
    const mode = about.object?.mode;
    if (typeof mode === "number" && FS.isLink(mode)) {
      const existingTarget = FS.readlink(targetPath);
      if (existingTarget === OMEKA_FILES_PATH) {
        return;
      }
    }

    removeNodeIfPresent(FS, targetPath);
  }

  FS.symlink(OMEKA_FILES_PATH, targetPath);
}

async function readJson(php, path) {
  const about = await php.analyzePath(path);
  if (!about?.exists) {
    return null;
  }

  const raw = await php.readFile(path);
  return JSON.parse(decoder.decode(raw));
}

async function appendPhpIniOverrides(php, config) {
  const about = await php.analyzePath("/php.ini");
  const existing = about?.exists
    ? decoder.decode(await php.readFile("/php.ini"))
    : "";

  const merged = `${existing.replace(/\s*$/u, "\n")}${buildPhpIni(config)}`;
  await php.writeFile("/php.ini", encoder.encode(merged));
  await php.writeFile(
    PLAYGROUND_PREPEND_PATH,
    encoder.encode(buildPhpPrepend(config)),
  );
}

/**
 * Start downloading the readonly-core manifest + bundle right away so the
 * ~19 MB fetch overlaps the WASM runtime compile in php.refresh() (parallel
 * boot). Resolves to { manifest, bytes }, consumed by prepareOmekaRuntimeFilesystem
 * once the live runtime can extract it. The bundle is Cache-API backed, so a
 * failed or duplicated fetch is cheap.
 */
export function startCoreArchivePrefetch({ omekaVersion, onProgress } = {}) {
  return fetchManifest({ omekaVersion }).then((manifest) =>
    resolveBootstrapArchive({ manifest }, onProgress),
  );
}

export async function prepareOmekaRuntimeFilesystem({
  blueprint,
  config,
  corePrefetch = null,
  omekaVersion,
  php,
  publish = () => {},
  runtimeId,
  mountPersistedAddonsOnly = false,
}) {
  const normalizedBlueprint = normalizeBlueprint(blueprint, config);
  const effectiveConfig = buildEffectivePlaygroundConfig(
    config,
    normalizedBlueprint,
  );

  publish("Preparing PHP filesystem layout.", 0.2);
  await ensureMutableLayout(php);

  publish("Loading Omeka readonly bundle manifest.", 0.28);
  // Reuse the manifest + core bytes prefetched in parallel with php.refresh()
  // when available; otherwise fetch lazily (e.g. the CLI media runtime path).
  const prefetched = corePrefetch ? await corePrefetch : null;
  const manifest =
    prefetched?.manifest ?? (await fetchManifest({ omekaVersion }));
  const manifestState = buildManifestState(
    manifest,
    runtimeId,
    effectiveConfig.bundleVersion,
  );

  publish("Mounting readonly Omeka core bundle.", 0.4);
  await mountReadonlyCore(php, manifest, {
    root: OMEKA_ROOT,
    publish,
    bytes: prefetched?.bytes ?? null,
  });
  await linkMutableFilesDir(php);

  // The library ships inside the core bundle (scripts/copy-mysql-sqlite-bridge.sh). Say
  // so here if it is missing, instead of failing on the first query.
  const shim = await php.analyzePath(MYSQL_SHIM_AUTOLOAD_PATH);
  if (!shim.exists) {
    throw new Error(
      `This Omeka bundle does not include the MySQL-on-SQLite library (${MYSQL_SHIM_AUTOLOAD_PATH}). Rebuild the bundle.`,
    );
  }
  // Register its autoloader through php-wasm's preload directory, so the
  // driver class exists before Omeka creates its connection.
  await ensureDir(php, PHP_PRELOAD_DIR);
  await php.writeFile(
    MYSQL_SHIM_PRELOAD_PATH,
    encoder.encode(buildMysqlShimPreload()),
  );

  publish("Writing database and local config overrides.", 0.6);
  await php.writeFile(
    `${OMEKA_ROOT}/config/database.ini`,
    encoder.encode(buildDatabaseIni()),
  );
  await php.writeFile(
    `${OMEKA_ROOT}/config/local.config.php`,
    encoder.encode(buildLocalConfig(effectiveConfig)),
  );
  await appendPhpIniOverrides(php, effectiveConfig);

  if (mountPersistedAddonsOnly) {
    publish("Mounting persisted addons.", 0.62);
    await mountPersistedAddons({ php, omekaRoot: OMEKA_ROOT });
  }

  return {
    effectiveConfig,
    manifest,
    manifestState,
    normalizedBlueprint,
  };
}

export async function bootstrapOmeka({
  blueprint,
  clean = false,
  config,
  corePrefetch = null,
  omekaVersion,
  php,
  publish,
  runtimeId,
}) {
  if (clean) {
    publish("Resetting persisted runtime state.", 0.16);
    await resetPersistedState(php);
  } else {
    // Only the user deletes a site. A version that this playground does not
    // have any more is null here: Omeka itself offers to update that database.
    const saved = parseRuntimeId(
      (await readJson(php, PLAYGROUND_CONFIG_PATH))?.manifest?.runtimeId,
    );
    if (saved && saved.omekaVersion !== omekaVersion) {
      throw new Error(
        `This tab holds a site made with Omeka S ${saved.omekaVersion}, and this address asks for ${omekaVersion}. Nothing in it was changed or deleted. To open it, put "omeka=${saved.omekaVersion}" in the address. To start a new site instead, use "Reset Playground" in the side panel.`,
      );
    }
  }

  const { effectiveConfig, manifest, manifestState, normalizedBlueprint } =
    await prepareOmekaRuntimeFilesystem({
      blueprint,
      config,
      corePrefetch,
      omekaVersion,
      php,
      publish,
      runtimeId,
    });
  if (await convertLegacyDatabase(php, OMEKA_ROOT)) {
    publish(
      "Converted the database of a site made with an earlier version of the playground.",
      0.5,
    );
  }
  publish("Preparing blueprint modules and themes.", 0.52);
  const addonsState = await materializeBlueprintAddons({
    php,
    blueprint: normalizedBlueprint,
    omekaRoot: OMEKA_ROOT,
    publish,
    config: effectiveConfig,
  });

  await materializeBlueprintFiles({
    php,
    blueprint: normalizedBlueprint,
    omekaRoot: OMEKA_ROOT,
    publish,
    config: effectiveConfig,
  });

  const sourcedBlueprint = await materializeBlueprintSources({
    php,
    blueprint: normalizedBlueprint,
    publish,
    config: effectiveConfig,
  });

  publish("Prefetching blueprint media files.", 0.56);
  const runtimeBlueprint = await cacheBlueprintMediaFiles({
    php,
    blueprint: sourcedBlueprint,
    publish,
  });
  await php.writeFile(
    `${OMEKA_ROOT}/playground-probe.php`,
    encoder.encode(buildProbeScript()),
  );

  let probeText;
  try {
    const probeResponse = await php.request(
      new Request("https://playground.internal/playground-probe.php"),
    );
    probeText = await probeResponse.text();
  } finally {
    await php.unlink(`${OMEKA_ROOT}/playground-probe.php`);
  }
  let probe;
  try {
    probe = JSON.parse(probeText);
  } catch (_error) {
    const preview = probeText.slice(0, 800);
    throw new Error(`Probe response was not valid JSON: ${preview}`);
  }

  if (!probe.available_drivers?.includes("sqlite")) {
    throw new Error(`SQLite probe failed: ${probeText}`);
  }

  if (probe.collation_error) {
    publish(
      probe.collation_error === 1062
        ? "[warning] Two keys would be duplicates under MySQL text comparison. Both were kept. Edit one of the duplicate values and reload to retry."
        : "[warning] Could not update text comparisons. Existing tables kept their original settings.",
      0.62,
    );
  }

  publish("Running automatic Omeka installer if needed.", 0.64);
  await php.writeFile(
    `${OMEKA_ROOT}/playground-install.php`,
    encoder.encode(
      buildInstallScript(
        effectiveConfig,
        manifestState,
        runtimeBlueprint,
        addonsState,
      ),
    ),
  );

  let bootstrapComplete = false;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const output = await php.request(
      new Request("https://playground.internal/playground-install.php"),
    );
    const outputText = await output.text();
    const outputLines = outputText
      .split(/\r?\n/gu)
      .map((line) => line.trim())
      .filter(Boolean);

    for (const line of outputLines) {
      if (
        line === "omeka-playground-bootstrap-complete" ||
        line === "omeka-playground-bootstrap-continue"
      ) {
        continue;
      }

      if (line.startsWith("[debug]")) {
        publish(line, 0.78);
        continue;
      }

      if (line.startsWith("[warning]")) {
        publish(line, 0.82);
        continue;
      }

      publish(`Installer output: ${line}`, 0.74);
    }

    if (outputText.includes("omeka-playground-bootstrap-complete")) {
      bootstrapComplete = true;
      break;
    }

    if (outputText.includes("omeka-playground-bootstrap-continue")) {
      publish("Reinitializing Omeka after module install.", 0.72);
      continue;
    }

    throw new Error(`Unexpected Omeka bootstrap output: ${outputText}`);
  }

  if (!bootstrapComplete) {
    throw new Error(
      "Omeka bootstrap did not complete after repeated module install passes.",
    );
  }

  let readyPath =
    runtimeBlueprint.landingPage || effectiveConfig.landingPath || "/admin";

  if (effectiveConfig.autologin) {
    const autologin = await performAutologin(php, effectiveConfig, publish);
    // A successful login keeps the blueprint landing page; only a failed one
    // falls back to the login form.
    if (!autologin.ok) {
      readyPath = autologin.path || readyPath;
    }
    if (autologin.warning) {
      publish(`[warning] ${autologin.warning}`, 0.92);
    }
  }

  publish("Bootstrap complete. Omeka is ready.", 0.96);

  return {
    manifest,
    manifestState,
    readyPath,
  };
}
