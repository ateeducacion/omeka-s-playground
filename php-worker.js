import { loadPlaygroundConfig } from "./src/shared/config.js";
import {
  DEFAULT_OMEKA_VERSION,
  parseRuntimeId,
  resolveRuntimeConfig,
  resolveVersions,
} from "./src/shared/omeka-versions.js";
import {
  CLI_MIN_PHP_VERSION,
  CLI_PHAR_ASSET,
  CLI_PHAR_SHA256,
  isCliPhpVersionSupported,
  resolveCliCommand,
} from "./src/shared/cli-commands.js";
import { PLAYGROUND_DB_PATH } from "./src/shared/database.js";
import { resolveProjectUrl } from "./src/shared/paths.js";
import {
  createPhpBridgeChannel,
  createShellChannel,
  escapeHtml,
  formatErrorDetail,
} from "./src/shared/protocol.js";
import {
  bootstrapOmeka,
  startCoreArchivePrefetch,
} from "./src/runtime/bootstrap.js";
import { downloadVerified } from "./lib/omeka-loader.js";
import { executeCliCommandInRuntime } from "./src/runtime/cli-runtime.js";
import { isOpcacheEnabled } from "./src/runtime/opcache.js";
import { createPhpRuntime } from "./src/runtime/php-loader.js";
import {
  bootAfterUnreplayedCrash,
  isFatalWasmError,
  isSafeToReplay,
  createSnapshotManager,
  requestPathname,
} from "./src/runtime/crash-recovery.js";

const workerUrl = new URL(self.location.href);
let scopeId = workerUrl.searchParams.get("scope");
let runtimeId = workerUrl.searchParams.get("runtime");
// OPcache flag (on by default, ADR-0035), forwarded by remote.html (ADR-0031).
let opcacheParam = workerUrl.searchParams.get("opcache") || null;

let instanceId = workerUrl.searchParams.get("instance");
let bridgeChannel = null;
let runtimeStatePromise = null;
let requestQueue = Promise.resolve();
// Pages in the queue, the one that runs included. Not what a page asks for in
// the background: only a navigation asks for HTML.
let pendingPages = 0;
const isPage = (request) => /text\/html/u.test(request?.headers?.accept);
// Synchronous handle to the fully-booted runtime, used by the static fast-path
// (null until bootstrap completes and again after a runtime rotation).
let readyState = null;
let activeBlueprint = null;
let forceCleanBoot = false;

const MAX_REACTIVE_RESTARTS = 20;
const MIN_REQUESTS_BEFORE_RESTART = 10;
const RUNTIME_HIGH_WATERMARK_REQUESTS = 1500;

const CLI_PHAR_PATH = "/tmp/omeka-s-cli.phar";
// Downloaded by the first console command and kept for the next ones.
let cliPhar = null;
// The console command that is downloading, waiting or running.
let activeCli = null;

let requestCount = 0;
let reactiveRestartCount = 0;

let snapshot = null;

function postShell(message) {
  const channel = new BroadcastChannel(createShellChannel(scopeId, instanceId));
  channel.postMessage(message);
  channel.close();
}

snapshot = createSnapshotManager({ postShell });

function respond(payload) {
  bridgeChannel.postMessage(payload);
}

function serializeResponse(response) {
  return response.arrayBuffer().then((body) => ({
    status: response.status,
    statusText: response.statusText,
    headers: Object.fromEntries(response.headers.entries()),
    body,
  }));
}

function deserializeRequest(requestLike) {
  const init = {
    method: requestLike.method,
    headers: requestLike.headers,
  };

  if (!["GET", "HEAD"].includes(requestLike.method) && requestLike.body) {
    init.body = requestLike.body;
  }

  return new Request(requestLike.url, init);
}

function buildLoadingResponse(message, status = 503) {
  // `message` can carry runtime/exception text (see respondError). Escape it
  // before interpolating into the HTML body so error details can never be
  // reinterpreted as markup in the playground iframe.
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Omeka S Playground</title><style>pre{white-space:pre-wrap}</style><body><pre>${escapeHtml(message)}</pre></body>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

// Returns { restarted: true }, or { restarted: false, declined } where
// `declined` is the user-facing reason the runtime was not restarted.
function resetRuntime(reason) {
  if (reactiveRestartCount >= MAX_REACTIVE_RESTARTS) {
    postShell({
      kind: "error",
      detail: `[runtime] restart limit reached (${reactiveRestartCount}/${MAX_REACTIVE_RESTARTS}), not restarting. Reason: ${reason}`,
    });
    return { restarted: false, declined: "Runtime restart limit reached." };
  }

  if (requestCount < MIN_REQUESTS_BEFORE_RESTART) {
    postShell({
      kind: "error",
      detail: `[runtime] crash after only ${requestCount} requests (minimum ${MIN_REQUESTS_BEFORE_RESTART}), likely a fundamental bug — not restarting. Reason: ${reason}`,
    });
    return {
      restarted: false,
      declined: `Runtime crashed after only ${requestCount} request(s); not restarting automatically. Manual reload required.`,
    };
  }

  reactiveRestartCount += 1;
  requestCount = 0;
  runtimeStatePromise = null;
  readyState = null;

  postShell({
    kind: "progress",
    title: "Runtime rotation",
    detail: `[runtime] restart (${reactiveRestartCount}/${MAX_REACTIVE_RESTARTS}): ${reason}`,
    progress: 0.01,
  });

  return { restarted: true };
}

async function getRuntimeState() {
  if (runtimeStatePromise) {
    return runtimeStatePromise;
  }

  const boot = (async () => {
    const config = await loadPlaygroundConfig();
    const parsedRuntime = parseRuntimeId(runtimeId);
    const resolvedSelection = resolveVersions({
      runtimeId,
      phpVersion: parsedRuntime?.phpVersion,
      omekaVersion: parsedRuntime?.omekaVersion,
    });
    const runtime = resolveRuntimeConfig(config, {
      runtimeId,
      phpVersion: resolvedSelection.phpVersion,
      omekaVersion: resolvedSelection.omekaVersion,
    });
    const omekaVersion =
      runtime?.omekaVersion ||
      resolvedSelection.omekaVersion ||
      DEFAULT_OMEKA_VERSION;
    const appBaseUrl =
      typeof __APP_ROOT__ !== "undefined"
        ? __APP_ROOT__
        : new URL("./", self.location.href).toString();
    let stateRef = null;
    const cliExecutor = async (commandSpec, spawnOptions) =>
      executeCliCommandInRuntime({
        appBaseUrl,
        blueprint: activeBlueprint,
        commandSpec,
        config,
        corePrefetch: coreManifest,
        mainPhp: stateRef.php,
        omekaVersion,
        runtime,
        runtimeId,
        spawnOptions,
      });
    const php = createPhpRuntime(runtime, {
      appBaseUrl,
      phpVersion:
        runtime.phpVersion ||
        runtime.phpVersionLabel ||
        resolvedSelection.phpVersion,
      phpCorsProxyUrl: config.phpCorsProxyUrl || null,
      cliExecutor,
      scopeId,
      forceCleanBoot,
      opcache: isOpcacheEnabled(opcacheParam, config),
    });

    // Monotonic progress: the parallel core download and the bootstrap steps
    // interleave, so clamp the reported progress so the bar never goes backward.
    let maxProgress = 0;
    const publishProgress = (title, detail, progress) => {
      if (typeof progress === "number") {
        maxProgress = Math.max(maxProgress, progress);
      }
      postShell({ kind: "progress", title, detail, progress: maxProgress });
    };

    // Parallel boot: start downloading the readonly-core manifest + bundle now
    // so the ~19 MB fetch overlaps the WASM runtime compile in php.refresh().
    const corePrefetch = startCoreArchivePrefetch({
      omekaVersion,
      onProgress: (p) => {
        if (p?.ratio !== undefined) {
          publishProgress(
            "Downloading Omeka core",
            `Downloading Omeka core: ${Math.round(p.ratio * 100)}%`,
            0.3 + p.ratio * 0.15,
          );
        }
      },
    });
    // Keep a handler attached so a prefetch failure during refresh doesn't raise
    // an unhandledrejection; the real error still surfaces where it is awaited.
    corePrefetch.catch(() => {});
    // For the other runtimes, without the bytes: those are in the Cache API.
    const coreManifest = corePrefetch.then(({ manifest }) => ({ manifest }));
    coreManifest.catch(() => {});

    publishProgress(
      "Refreshing PHP runtime",
      `Booting ${runtime.label}.`,
      0.12,
    );

    await php.refresh();
    stateRef = {
      appBaseUrl,
      config,
      coreManifest,
      omekaVersion,
      php,
      runtime,
    };

    // Restore saved snapshot if recovering from a crash
    if (snapshot.hasPendingRestore) {
      const restoreResult = await snapshot.restore(php);
      if (restoreResult?.restored) {
        postShell({
          kind: "trace",
          detail: "[snapshot] restored state onto fresh runtime",
        });
      }
    }

    const publish = (detail, progress) => {
      publishProgress("Bootstrapping Omeka", detail, progress);
    };

    const bootstrapState = await bootstrapOmeka({
      config,
      blueprint: activeBlueprint,
      clean: forceCleanBoot,
      corePrefetch,
      omekaVersion,
      php,
      publish,
      runtimeId,
    });

    // The clean boot is done. A crash-recovery boot must keep the journal and
    // the state it restores, so only a failed clean boot is retried as clean.
    forceCleanBoot = false;

    postShell({
      kind: "ready",
      detail: `Omeka bootstrapped for ${runtime.label}.`,
      path:
        bootstrapState.readyPath ||
        activeBlueprint?.landingPage ||
        config.landingPath,
    });

    // Expose the booted runtime to the static fast-path now that it can serve.
    readyState = stateRef;
    return stateRef;
  })();

  // Never cache a failed boot, whichever step failed: the next request retries.
  runtimeStatePromise = boot;
  boot.catch(() => {
    if (runtimeStatePromise === boot) {
      runtimeStatePromise = null;
    }
  });
  return boot;
}

async function executePhpRequest(state, serializedRequest) {
  return state.php.request(deserializeRequest(serializedRequest));
}

async function respondError(id, message, status) {
  const response = buildLoadingResponse(message, status);
  respond({
    kind: "http-response",
    id,
    response: await serializeResponse(response),
  });
}

/**
 * Serve an existing static asset straight from MEMFS, bypassing the serialized
 * request queue so a slow page render doesn't hold up its own CSS/JS/images.
 * Only kicks in for GET once the runtime is fully booted; returns false (and
 * does not respond) for anything that should go through the PHP pipeline, so
 * the caller falls back to the queue.
 */
function tryServeStaticFastPath(data) {
  if (!readyState || (data.request?.method || "GET") !== "GET") {
    return false;
  }

  let pathname;
  try {
    pathname = new URL(data.request.url).pathname;
  } catch {
    return false;
  }

  let response;
  try {
    response = readyState.php.serveStatic(pathname);
  } catch {
    return false;
  }
  if (!response) {
    return false;
  }

  serializeResponse(response)
    .then((serialized) => {
      respond({ kind: "http-response", id: data.id, response: serialized });
    })
    .catch(async () => {
      await respondError(data.id, "Static fast-path failed.", 500);
    });
  return true;
}

function installBridgeListener() {
  bridgeChannel.addEventListener("message", (event) => {
    const data = event.data;

    if (data?.kind !== "http-request") {
      return;
    }

    if (tryServeStaticFastPath(data)) {
      return;
    }

    const pages = isPage(data.request) ? 1 : 0;
    pendingPages += pages;
    requestQueue = requestQueue.then(async () => {
      const isRetry = Boolean(data._retried);

      try {
        requestCount += 1;
        if (requestCount === RUNTIME_HIGH_WATERMARK_REQUESTS) {
          postShell({
            kind: "trace",
            detail: `[perf] request count reached ${RUNTIME_HIGH_WATERMARK_REQUESTS}; a manual reset may release accumulated memory.`,
          });
        }
        const state = await getRuntimeState();
        const response = await executePhpRequest(state, data.request);
        respond({
          kind: "http-response",
          id: data.id,
          response: await serializeResponse(response),
        });
      } catch (error) {
        if (!isFatalWasmError(error)) {
          const detail = formatErrorDetail(error);
          await respondError(data.id, detail, 500);
          postShell({
            kind: "error",
            detail,
            path: requestPathname(data.request),
          });
          return;
        }

        // --- Fatal WASM error path ---
        try {
          const currentState = await runtimeStatePromise;
          if (currentState?.php?._php) {
            const snapshotResult = await snapshot.hydrate(
              currentState.php,
              PLAYGROUND_DB_PATH,
            );
            if (snapshotResult?.captured === false) {
              postShell({
                kind: "trace",
                detail: `[snapshot] live checkpoint skipped (${snapshotResult.reason || "unknown"})`,
              });
            }
          }
        } catch (hydrateErr) {
          postShell({
            kind: "error",
            detail: `[runtime] snapshot hydration failed: ${hydrateErr.message}`,
          });
        }

        const { restarted: didReset, declined } = resetRuntime(
          `fatal WASM error: ${error.message}`,
        );
        const canReplay = isSafeToReplay(data.request);

        if (isRetry || !canReplay || !didReset) {
          const detail = formatErrorDetail(error);
          const status = didReset || isRetry ? 503 : 500;
          const message = isRetry
            ? `Runtime crashed again on retry. Manual reload required.\n\n${detail}`
            : !didReset
              ? `${declined}\n\n${detail}`
              : `Runtime restarting after crash. Non-idempotent request was not retried.\n\n${detail}`;
          await respondError(data.id, message, status);
          await bootAfterUnreplayedCrash({
            didReset,
            isRetry,
            canReplay,
            boot: getRuntimeState,
            onError: (recoveryError) =>
              postShell({
                kind: "error",
                detail: `Runtime recovery failed: ${formatErrorDetail(recoveryError)}`,
              }),
          });
          return;
        }

        // Automatic retry on fresh runtime
        postShell({
          kind: "progress",
          title: "Crash recovery",
          detail: "[runtime] replaying request on fresh runtime…",
          progress: 0.02,
        });

        try {
          const freshState = await getRuntimeState();
          const retryResponse = await executePhpRequest(
            freshState,
            data.request,
          );
          respond({
            kind: "http-response",
            id: data.id,
            response: await serializeResponse(retryResponse),
          });
        } catch (retryError) {
          if (isFatalWasmError(retryError)) {
            resetRuntime(`fatal WASM error on retry: ${retryError.message}`);
          }
          const detail = formatErrorDetail(retryError);
          await respondError(
            data.id,
            `Runtime crashed again on retry. Manual reload required.\n\n${detail}`,
            503,
          );
        }
      }
    }).catch((error) => {
      // Keep the queue usable: if the error path above throws, a rejected
      // requestQueue would silently skip every later request.
      postShell({
        kind: "error",
        detail: `[worker] request handler failed: ${error?.message || error}`,
      });
    }).finally(() => {
      pendingPages -= pages;
    });
  });
}

// The shell asks for this before swapping the runtime iframe to toggle OPcache:
// the journal flush is debounced (fs-persistence FLUSH_DELAY_MS), and tearing
// the worker down mid-flush would drop the last batch of /persist writes.
async function flushPersistenceForShell() {
  let detail = "Persistence journal flushed.";
  try {
    const state = await getRuntimeState();
    await state.php.flushPersistence();
  } catch (error) {
    detail = `Persistence flush failed: ${formatErrorDetail(error)}`;
  }
  postShell({ kind: "persistence-flushed", detail });
}

async function capturePhpInfo() {
  try {
    const state = await getRuntimeState();
    const response = await state.php.run(
      "<?php ob_start(); phpinfo(); echo ob_get_clean();",
    );
    postShell({
      kind: "phpinfo",
      detail: "Captured PHP runtime diagnostics.",
      html: response.text || "",
    });
  } catch (error) {
    postShell({
      kind: "phpinfo",
      detail: `Failed to capture PHP info: ${formatErrorDetail(error)}`,
      html: `<!doctype html><meta charset="utf-8"><pre>${escapeHtml(formatErrorDetail(error))}</pre>`,
    });
  }
}

// Run a line typed in the console and answer once with "cli-result". Nothing
// here may log the command or its output: they can contain passwords.
async function runCli({ id, command }) {
  const reply = (result) =>
    postShell({
      kind: "cli-result",
      id,
      stdout: "",
      stderr: "",
      exitCode: null,
      blocked: false,
      changed: false,
      durationMs: 0,
      ...result,
    });

  const resolved = resolveCliCommand(command);
  if (resolved.result) {
    reply(resolved.result);
    return;
  }
  if (!isCliPhpVersionSupported(parseRuntimeId(runtimeId)?.phpVersion)) {
    reply({ stderr: `Omeka S CLI needs PHP ${CLI_MIN_PHP_VERSION} or newer.` });
    return;
  }
  if (activeCli) {
    reply({ stderr: "Another command is still running." });
    return;
  }

  const job = { id, controller: new AbortController() };
  activeCli = job;
  const { signal } = job.controller;
  try {
    cliPhar ??= await downloadCliPhar(id, signal);
    // In the request queue: no page may change /persist while it is copied.
    const run = requestQueue.then(() => executeCli(resolved, signal));
    requestQueue = run.catch(() => {});
    reply(await run);
  } catch (error) {
    reply({
      stderr: signal.aborted
        ? "Cancelled."
        : `The command could not run: ${error?.message || error}`,
    });
  } finally {
    if (activeCli === job) {
      activeCli = null;
    }
  }
}

async function downloadCliPhar(id, signal) {
  const postProgress = (progress) =>
    postShell({ kind: "cli-progress", id, progress });
  postProgress(0);
  // A host can answer a missing file with a page and status 200, and PHP would
  // print that page and exit with 0.
  const bytes = await downloadVerified(
    resolveProjectUrl(CLI_PHAR_ASSET),
    CLI_PHAR_SHA256,
    ({ ratio }) => postProgress(ratio),
    "Omeka S CLI",
    { signal },
  );
  // null: the download ended, and from here the command cannot be cancelled.
  postProgress(null);
  return bytes;
}

async function executeCli({ access, args }, signal) {
  const state = await getRuntimeState().catch((error) => {
    // The progress of this boot locked the shell, and it waits for no answer
    // to the command any more.
    postShell({ kind: "error", detail: formatErrorDetail(error) });
    throw error;
  });
  // The shell gives up on a command when the runtime restarts before it.
  signal.throwIfAborted();

  const startedAt = performance.now();
  const shouldCopyBack = (exitCode) => access === "write" && exitCode === 0;
  const result = await executeCliCommandInRuntime({
    appBaseUrl: state.appBaseUrl,
    blueprint: activeBlueprint,
    commandSpec: {
      kind: "script",
      scriptPath: CLI_PHAR_PATH,
      // The CLI keeps the last value of a global option: these come last.
      argv: [
        "php",
        CLI_PHAR_PATH,
        ...args,
        "--base-path",
        "/www/omeka",
        "--color",
        "never",
      ],
    },
    config: state.config,
    corePrefetch: state.coreManifest,
    files: { [CLI_PHAR_PATH]: cliPhar },
    mainPhp: state.php,
    omekaVersion: state.omekaVersion,
    runtime: state.runtime,
    runtimeId,
    shouldCopyBack,
    // The PHAR's own check asks for pdo_mysql, which php-wasm does not have.
    // Omeka S connects through the bundled MySQL-on-SQLite library instead.
    spawnOptions: { env: { BOX_REQUIREMENT_CHECKER: "0" } },
  });
  return {
    ...result,
    // The shell then loads the page again. That would cancel a page or a form
    // that waits for its turn, which shows the change anyway.
    changed: Boolean(result.changed) && pendingPages === 0,
    durationMs: Math.round(performance.now() - startedAt),
  };
}

function installMessageListener() {
  self.addEventListener("message", (event) => {
    if (event.data?.kind === "capture-phpinfo") {
      void capturePhpInfo();
      return;
    }

    if (event.data?.kind === "flush-persistence") {
      void flushPersistenceForShell();
      return;
    }

    if (event.data?.kind === "run-cli") {
      void runCli(event.data);
      return;
    }

    if (event.data?.kind === "cancel-cli") {
      if (activeCli?.id === event.data.id) {
        activeCli.controller.abort();
        // The next command does not have to wait until this one leaves the
        // queue.
        activeCli = null;
      }
      return;
    }

    if (event.data?.kind !== "configure-blueprint") {
      return;
    }

    const params = event.data.runtimeParams;
    if (params) {
      scopeId = params.scopeId;
      runtimeId = params.runtimeId;
      instanceId = params.instanceId;
      opcacheParam = params.opcacheParam || null;
    }
    bridgeChannel?.close();
    bridgeChannel = new BroadcastChannel(createPhpBridgeChannel(scopeId));
    installBridgeListener();

    activeBlueprint = event.data.blueprint || null;
    forceCleanBoot = event.data.clean === true;

    self.postMessage({
      kind: "worker-ready",
      scopeId,
      runtimeId,
    });
  });
}

try {
  // HTTP must wait for the owning host to configure this worker.
  installMessageListener();
} catch (error) {
  self.postMessage({
    kind: "worker-startup-error",
    scopeId,
    runtimeId,
    detail: formatErrorDetail(error),
  });
  throw error;
}
