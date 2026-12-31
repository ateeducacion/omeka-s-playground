import { PHPResponse } from "@php-wasm/universal";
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
 * that is written, uploads among them.
 */
function syncTree(source, target, path) {
  if (!source.fileExists(path)) {
    removeTree(target, path);
    return;
  }

  if (isDirectory(source, path)) {
    if (isDirectory(target, path)) {
      const names = new Set(source.listFiles(path));
      for (const name of target.listFiles(path)) {
        if (!names.has(name)) {
          removeTree(target, `${path}/${name}`);
        }
      }
    } else {
      removeTree(target, path);
      target.mkdirTree(path);
    }
    for (const entry of source.listFiles(path, { prependPath: true })) {
      syncTree(source, target, entry);
    }
    return;
  }

  if (isDirectory(target, path)) {
    removeTree(target, path);
  }
  const bytes = source.readFileAsBuffer(path);
  if (!hasSameBytes(target, path, bytes)) {
    target.writeFile(path, bytes);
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
 * the one of the main runtime.
 */
export async function executeCliCommandInRuntime({
  appBaseUrl,
  blueprint,
  commandSpec,
  config,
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

    if (shouldCopyBack(exitCode)) {
      syncTree(cliRawPhp, mainRawPhp, "/persist");
      await mountPersistedAddons({ php: mainPhp, omekaRoot: OMEKA_ROOT });
    }

    return {
      stdout: response.text || "",
      stderr: response.errors || "",
      exitCode,
    };
  } finally {
    // Each runtime holds at least 128 MB of WASM memory.
    cliPhp._php?.exit();
  }
}
