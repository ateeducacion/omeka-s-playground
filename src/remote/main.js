import { BUILD_VERSION } from "../generated/build-version.js";
import { loadActiveBlueprint } from "../shared/blueprint.js";
import { loadPlaygroundConfig } from "../shared/config.js";
import { resolveRuntimeConfig } from "../shared/omeka-versions.js";
import { buildScopedSitePath } from "../shared/paths.js";
import { createShellChannel } from "../shared/protocol.js";
import { acquireScopeOwnership } from "../shared/scope-ownership.js";
import {
  createServiceWorkerUnsupportedError,
  isServiceWorkerSupported,
  registerClassicServiceWorker,
  SERVICE_WORKER_SCRIPT,
} from "../shared/service-worker-support.js";
import { saveSessionState } from "../shared/storage.js";

const overlayEl = document.querySelector(".remote-boot__card");
const titleEl = document.querySelector("#remote-title");
const statusEl = document.querySelector("#remote-status");
const frameEl = document.querySelector("#remote-frame");
const progressFillEl = document.querySelector("#progress-fill");
const progressPercentEl = document.querySelector("#progress-percent");
let phpWorker;
const instanceId =
  new URL(window.location.href).searchParams.get("instance") ||
  globalThis.crypto.randomUUID();
let releaseScope;
let disposed = false;
let bootstrapTask;
window.addEventListener("pagehide", () => {
  disposed = true;
  phpWorker?.terminate();
  bootstrapTask.then(
    () => releaseScope?.(),
    () => releaseScope?.(),
  );
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) window.location.reload();
});
let activePath = "/";
let forceCleanBoot = false;

function setOverlayVisible(isVisible) {
  overlayEl?.classList.toggle("is-hidden", !isVisible);
}

function setRemoteProgress(detail, progress = null) {
  if (statusEl && detail) {
    // One line only: error details carry the stack after the message, and the
    // stack belongs in the shell logs, not in the overlay.
    statusEl.textContent = String(detail).split("\n", 1)[0];
  }
  if (progress != null) {
    const pct = Math.round(Math.min(1, Math.max(0, progress)) * 100);
    if (progressFillEl) {
      progressFillEl.style.width = `${pct}%`;
    }
    if (progressPercentEl) {
      progressPercentEl.textContent = `${pct}%`;
    }
  }
}

function emit(scopeId, message) {
  if (message?.kind === "progress") {
    setRemoteProgress(message.detail, message.progress);
  }
  if (message?.kind === "error") {
    setRemoteProgress(message.detail);
  }

  const channel = new BroadcastChannel(createShellChannel(scopeId, instanceId));
  channel.postMessage(message);
  channel.close();
}

async function registerRuntimeServiceWorker() {
  // Checked before any property access: in iOS Safari private browsing (and
  // any insecure context) navigator.serviceWorker does not exist at all.
  if (!isServiceWorkerSupported()) {
    throw createServiceWorkerUnsupportedError();
  }

  if (navigator.serviceWorker?.controller) {
    return navigator.serviceWorker.ready;
  }

  const swUrl = new URL(`../../${SERVICE_WORKER_SCRIPT}`, import.meta.url);
  // Only the build may vary the URL: one registration serves every scope and
  // runtime, so a per-tab URL would swap the worker under other tabs (#235).
  swUrl.searchParams.set("v", BUILD_VERSION);

  const registration = await registerClassicServiceWorker(swUrl);

  await navigator.serviceWorker?.ready;
  return registration;
}

async function waitForServiceWorkerControl() {
  // Read the container once: with no container there is nothing to wait for,
  // and awaiting a listener that can never fire would hang the boot forever.
  const container = navigator.serviceWorker;
  if (!container || container.controller) {
    return;
  }

  await new Promise((resolve) => {
    container.addEventListener("controllerchange", resolve, { once: true });
  });
}

function describeWorkerError(event) {
  return [
    event.message || "php-worker failed before signalling readiness.",
    event.filename ? `file=${event.filename}` : "",
    event.lineno ? `line=${event.lineno}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
}

// The timeout alone cannot tell a slow worker bundle download from a worker
// that loaded and hung. Sent as Sentry `extra`, never in the message, which
// is the grouping key.
function workerLoadDiagnostics(workerUrl) {
  return {
    workerScript: performance.getEntriesByName(workerUrl.href).length
      ? "downloaded"
      : "not downloaded",
    visibility: document.visibilityState,
    connection: navigator.connection?.effectiveType,
    downlinkMbps: navigator.connection?.downlink,
  };
}

async function waitForPhpWorkerReady(scopeId, runtimeId, worker, workerUrl) {
  await new Promise((resolve, reject) => {
    const fail = (error) => {
      window.clearTimeout(timeoutId);
      worker.removeEventListener("message", onWorkerMessage);
      worker.removeEventListener("error", onWorkerError);
      reject(error);
    };
    const timeoutId = window.setTimeout(() => {
      const error = new Error(
        `Timed out while waiting for php-worker readiness for ${runtimeId}.`,
      );
      error.diagnostics = workerLoadDiagnostics(workerUrl);
      fail(error);
    }, 30000);

    // A script that fails to load must fail the boot now, once, instead of
    // also tripping the timeout 30 s later.
    const onWorkerError = (event) =>
      fail(new Error(describeWorkerError(event)));

    const onWorkerMessage = (event) => {
      const message = event.data;

      if (message?.kind === "worker-startup-error") {
        fail(new Error(message.detail || "php-worker failed during startup."));
        return;
      }

      if (message?.kind !== "worker-ready") {
        return;
      }

      if (message.scopeId !== scopeId || message.runtimeId !== runtimeId) {
        return;
      }

      window.clearTimeout(timeoutId);
      worker.removeEventListener("message", onWorkerMessage);
      worker.removeEventListener("error", onWorkerError);
      resolve();
    };

    worker.addEventListener("message", onWorkerMessage);
    worker.addEventListener("error", onWorkerError);
  });
}

function extractUnscopedPath(locationLike, scopeId, runtimeId) {
  const url = new URL(String(locationLike), window.location.origin);
  const match = url.pathname.match(/\/playground\/([^/]+)\/([^/]+)(\/.*)?$/u);
  if (match && match[1] === scopeId && match[2] === runtimeId) {
    return `${match[3] || "/"}${url.search}${url.hash}`;
  }

  return `${url.pathname}${url.search}${url.hash}`;
}

function emitNavigation(scopeId, runtimeId, href) {
  emit(scopeId, {
    kind: "navigate",
    path: extractUnscopedPath(href, scopeId, runtimeId),
  });
}

function buildEntryUrl(scopeId, runtimeId, path) {
  return new URL(
    buildScopedSitePath(scopeId, runtimeId, path),
    window.location.origin,
  );
}

function navigateFrame(scopeId, runtimeId, path) {
  const entryUrl = buildEntryUrl(scopeId, runtimeId, path);
  activePath = path;

  if (frameEl.src !== entryUrl.toString()) {
    frameEl.src = entryUrl.toString();
  } else if (frameEl.contentWindow) {
    frameEl.contentWindow.location.href = entryUrl.toString();
  }
}

function bindFrameNavigation(scopeId, runtimeId) {
  frameEl.addEventListener("load", () => {
    let path = activePath;
    try {
      if (frameEl.contentWindow?.location?.href) {
        path = extractUnscopedPath(
          frameEl.contentWindow.location.href,
          scopeId,
          runtimeId,
        );
      }
    } catch {
      // Ignore transient about:blank/cross-context timing during iframe swaps.
    }

    activePath = path;
    setOverlayVisible(false);
    emit(scopeId, {
      kind: "ready",
      detail: `Iframe loaded for ${runtimeId}.`,
      path,
      source: "frame",
    });
    emitNavigation(
      scopeId,
      runtimeId,
      frameEl.contentWindow?.location?.href ||
        buildEntryUrl(scopeId, runtimeId, path).toString(),
    );
  });
}

function bindShellCommands(scopeId, runtimeId) {
  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin) {
      return;
    }

    const message = event.data;
    if (message?.kind === "navigate-site") {
      navigateFrame(scopeId, runtimeId, message.path || "/");
      return;
    }

    if (message?.kind === "capture-phpinfo" && phpWorker) {
      phpWorker.postMessage({ kind: "capture-phpinfo" });
      return;
    }

    if (message?.kind === "flush-persistence" && phpWorker) {
      phpWorker.postMessage({ kind: "flush-persistence" });
      return;
    }

    if (message?.kind === "run-cli" && phpWorker) {
      const { id, command } = message;
      phpWorker.postMessage({ kind: "run-cli", id, command });
      return;
    }

    if (message?.kind === "cancel-cli" && phpWorker) {
      phpWorker.postMessage({ kind: "cancel-cli", id: message.id });
    }
  });
}

async function bootstrapRemote() {
  const url = new URL(window.location.href);
  const scopeId = url.searchParams.get("scope");
  releaseScope = await acquireScopeOwnership(scopeId);
  if (disposed) {
    releaseScope();
    return;
  }
  const requestedRuntimeId = url.searchParams.get("runtime");
  const requestedPath = url.searchParams.get("path") || "/";
  forceCleanBoot = url.searchParams.get("clean") === "1";
  const opcache = url.searchParams.get("opcache") || null;
  activePath = requestedPath;
  const config = await loadPlaygroundConfig();
  const blueprint = loadActiveBlueprint(scopeId);
  const runtime = resolveRuntimeConfig(config, {
    runtimeId: requestedRuntimeId,
  });
  setOverlayVisible(true);

  setRemoteProgress(
    "Registering the Service Worker and bootstrapping the PHP CGI worker.",
    0.08,
  );
  emit(scopeId, {
    kind: "progress",
    title: "Preparing runtime",
    detail: `Registering service worker for ${runtime.label}.`,
    progress: 0.08,
  });

  await registerRuntimeServiceWorker();
  await waitForServiceWorkerControl();
  setRemoteProgress("Service Worker ready and controlling this tab.", 0.12);

  navigator.serviceWorker?.controller?.postMessage({
    kind: "configure-service-worker",
    addonProxyUrl: config.addonProxyUrl || null,
  });

  if (disposed) return;
  let workerUrl;
  if (!phpWorker) {
    workerUrl = new URL("../../dist/php-worker.bundle.js", import.meta.url);
    // Cache-bust the worker bundle (fixed filename, not SW-cached) so a redeploy
    // never serves a stale runtime from the browser HTTP cache.
    workerUrl.searchParams.set("v", BUILD_VERSION);
    workerUrl.searchParams.set("scope", scopeId);
    workerUrl.searchParams.set("instance", instanceId);
    workerUrl.searchParams.set("runtime", runtime.id);
    if (opcache) {
      workerUrl.searchParams.set("opcache", opcache);
    }
    phpWorker = new Worker(workerUrl, { type: "module" });
  }

  // Listen to bootstrap progress from the worker via the shell channel
  // so the loading overlay shows real-time status.
  let readyNavigated = false;
  const shellChannel = new BroadcastChannel(
    createShellChannel(scopeId, instanceId),
  );
  shellChannel.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.kind === "progress") {
      setRemoteProgress(msg.detail, msg.progress);
    }
    if (msg?.kind === "error") {
      setRemoteProgress(msg.detail);
    }
    if (msg?.kind === "ready") {
      setRemoteProgress(msg.detail, 1);
      // Only the PHP worker's "ready" carries a landing path to follow. The
      // channel also echoes this page's own frame "ready", which can arrive
      // after a newer navigation and would send the frame back.
      if (msg.source !== "frame" && msg.path && msg.path !== activePath) {
        activePath = msg.path;
        readyNavigated = true;
        navigateFrame(scopeId, runtime.id, activePath);
      }
    }
  });

  const workerReadyPromise = waitForPhpWorkerReady(
    scopeId,
    runtime.id,
    phpWorker,
    workerUrl,
  );
  phpWorker.postMessage({
    kind: "configure-blueprint",
    runtimeParams: {
      scopeId,
      runtimeId: runtime.id,
      instanceId,
      opcacheParam: opcache,
    },
    blueprint,
    clean: forceCleanBoot,
  });
  await workerReadyPromise;
  // Errors before readiness fail the boot inside waitForPhpWorkerReady().
  phpWorker.addEventListener("error", (event) => {
    const detail = describeWorkerError(event);
    setRemoteProgress(detail);
    emit(scopeId, { kind: "error", detail });
  });
  setRemoteProgress(`php-worker ready for ${runtime.id}.`, 0.16);

  saveSessionState(scopeId, {
    runtimeId: runtime.id,
    path: requestedPath,
  });

  bindShellCommands(scopeId, runtime.id);
  bindFrameNavigation(scopeId, runtime.id);
  if (!readyNavigated) {
    navigateFrame(scopeId, runtime.id, activePath);
  }
}

bootstrapTask = bootstrapRemote();
bootstrapTask.catch((error) => {
  const url = new URL(window.location.href);
  const scopeId = url.searchParams.get("scope");
  setOverlayVisible(true);
  // The overlay is the only thing the user sees here, so relabel it: leaving
  // "Preparing…" above a failure message reads as a boot still in progress.
  if (titleEl) {
    titleEl.textContent = "The playground cannot start";
  }
  setRemoteProgress(String(error?.message || error));
  emit(scopeId, {
    kind: "error",
    // The shell owns the monitoring client; the error name lets it tell an
    // unsupported browser apart from a genuine runtime failure.
    errorName: error?.name || "Error",
    detail: [String(error?.message || error), error?.stack]
      .filter(Boolean)
      .join("\n"),
    diagnostics: error?.diagnostics,
  });
});
