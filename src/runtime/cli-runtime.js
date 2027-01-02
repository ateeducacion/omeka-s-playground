import { PHPResponse } from "@php-wasm/universal";
import { PLAYGROUND_DB_PATH } from "../shared/database.js";
import { mountPersistedAddons } from "./addons.js";
import { OMEKA_ROOT, prepareOmekaRuntimeFilesystem } from "./bootstrap.js";
import { createPhpRuntime } from "./php-loader.js";
import { formatPhpVersionText } from "./spawn-handler.js";

function isDirectory(rawPhp, path) {
  try {
    return rawPhp.isDir(path);
  } catch {
    return false;
  }
}

function removeTree(rawPhp, path) {
  try {
    if (!rawPhp.fileExists(path)) {
      return;
    }
  } catch {
    return;
  }

  if (isDirectory(rawPhp, path)) {
    for (const entry of rawPhp.listFiles(path, { prependPath: true })) {
      removeTree(rawPhp, entry);
    }
    try {
      rawPhp.rmdir(path);
    } catch {
      // Best effort cleanup only.
    }
    return;
  }

  try {
    rawPhp.unlink(path);
  } catch {
    // Best effort cleanup only.
  }
}

/**
 * Make `path` in the target the same as in the source. Only what differs is
 * written or removed: the journal of the main runtime saves again every file
 * that is written, uploads among them. Returns whether anything differed.
 */
function syncTree(source, target, path) {
  if (!source.fileExists(path)) {
    const existed = target.fileExists(path);
    removeTree(target, path);
    return existed;
  }

  let changed = false;
  if (isDirectory(source, path)) {
    if (isDirectory(target, path)) {
      const names = new Set(source.listFiles(path));
      for (const name of target.listFiles(path)) {
        if (!names.has(name)) {
          removeTree(target, `${path}/${name}`);
          changed = true;
        }
      }
    } else {
      removeTree(target, path);
      target.mkdirTree(path);
      changed = true;
    }
    for (const entry of source.listFiles(path, { prependPath: true })) {
      changed = syncTree(source, target, entry) || changed;
    }
    return changed;
  }

  if (isDirectory(target, path)) {
    removeTree(target, path);
  }
  const bytes = source.readFileAsBuffer(path);
  if (hasSameBytes(target, path, bytes)) {
    return false;
  }
  target.writeFile(path, bytes);
  return true;
}

/**
 * Remove a database that is about to be replaced, with its side files. The
 * page that started a job still has it open: new bytes in the same files would
 * mix with its own writes and damage the database. That page keeps the old ones.
 */
function detachChangedDatabase(source, target) {
  const paths = ["", "-wal", "-shm", "-journal"].map(
    (suffix) => `${PLAYGROUND_DB_PATH}${suffix}`,
  );
  const differs = paths.some((path) =>
    source.fileExists(path)
      ? !hasSameBytes(target, path, source.readFileAsBuffer(path))
      : target.fileExists(path),
  );
  if (differs) {
    for (const path of paths) {
      removeTree(target, path);
    }
  }
}

function hasSameBytes(rawPhp, path, bytes) {
  if (!rawPhp.fileExists(path)) {
    return false;
  }
  const current = rawPhp.readFileAsBuffer(path);
  if (current.length !== bytes.length) {
    return false;
  }
  for (let i = 0; i < bytes.length; i += 1) {
    if (current[i] !== bytes[i]) {
      return false;
    }
  }
  return true;
}

function captureBuiltinOutput(_commandSpec, phpVersion) {
  return {
    stdout: formatPhpVersionText(phpVersion),
    stderr: "",
    exitCode: 0,
  };
}

function buildCliArgv(commandSpec) {
  return [...commandSpec.argv];
}

/**
 * Run one command in a PHP runtime of its own, over a copy of `/persist`.
 *
 * `files` are written into that runtime before the command starts, and
 * `shouldCopyBack` decides from the exit code whether its `/persist` replaces
 * the one of the main runtime; `changed` tells whether that made a difference.
 * `corePrefetch` gives the manifest of the core that the site runs: without it,
 * every command would need a connection and could get a newer core.
 */
export async function executeCliCommandInRuntime({
  appBaseUrl,
  blueprint,
  commandSpec,
  config,
  corePrefetch = null,
  files = {},
  mainPhp,
  omekaVersion,
  runtime,
  runtimeId,
  shouldCopyBack = () => true,
  spawnOptions = {},
}) {
  if (commandSpec.kind === "builtin") {
    return captureBuiltinOutput(
      commandSpec,
      runtime?.phpVersion || runtime?.phpVersionLabel,
    );
  }

  const cliPhp = createPhpRuntime(runtime, {
    appBaseUrl,
    phpVersion: runtime?.phpVersion || runtime?.phpVersionLabel,
    phpCorsProxyUrl: config.phpCorsProxyUrl || null,
  });

  try {
    await cliPhp.refresh();

    const mainRawPhp = mainPhp._php;
    const cliRawPhp = cliPhp._php;

    await prepareOmekaRuntimeFilesystem({
      blueprint,
      config,
      corePrefetch,
      omekaVersion,
      php: cliPhp,
      runtimeId,
    });

    syncTree(mainRawPhp, cliRawPhp, "/persist");
    await mountPersistedAddons({ php: cliPhp, omekaRoot: OMEKA_ROOT });
    for (const [path, bytes] of Object.entries(files)) {
      cliRawPhp.writeFile(path, bytes);
    }

    const streamed = await cliRawPhp.cli(buildCliArgv(commandSpec), {
      cwd: spawnOptions.cwd || OMEKA_ROOT,
      env: {
        ...(spawnOptions.env || {}),
        SCRIPT_PATH: commandSpec.scriptPath || "",
        SHELL_PIPE: "0",
      },
    });
    const response = await PHPResponse.fromStreamedResponse(streamed);
    const exitCode = response.exitCode ?? 0;

    let changed = false;
    if (shouldCopyBack(exitCode)) {
      detachChangedDatabase(cliRawPhp, mainRawPhp);
      changed = syncTree(cliRawPhp, mainRawPhp, "/persist");
      await mountPersistedAddons({ php: mainPhp, omekaRoot: OMEKA_ROOT });
    }

    return {
      stdout: response.text || "",
      stderr: response.errors || "",
      exitCode,
      changed,
    };
  } finally {
    // Each runtime holds at least 128 MB of WASM memory.
    cliPhp._php?.exit();
  }
}
