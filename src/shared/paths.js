import { dbModeSourceKeySuffix } from "./db-mode.js";

/**
 * Resolve a path relative to the project root. In the bundled worker,
 * __APP_ROOT__ (injected by esbuild) provides the root. Outside the
 * bundle, import.meta.url of this file (src/shared/) is two levels deep.
 */
export function resolveProjectUrl(assetPath) {
  const root =
    typeof __APP_ROOT__ !== "undefined"
      ? __APP_ROOT__
      : new URL("../../", import.meta.url).href;
  return new URL(assetPath, root);
}

export function getBasePathFromPathname(pathname = "/") {
  const segments = String(pathname || "/")
    .split("/")
    .filter(Boolean);

  if (segments.length <= 1) {
    return "/";
  }

  return `/${segments.slice(0, -1).join("/")}/`;
}

export function getBasePath() {
  return getBasePathFromPathname(window.location.pathname);
}

export function joinBasePath(basePath, path) {
  const cleanBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const cleanPath = path.startsWith("/") ? path.slice(1) : path;
  return `${cleanBase}/${cleanPath}`.replace(/\/{2,}/gu, "/");
}

export function resolveRemoteUrl(
  scopeId,
  runtimeId,
  path = "/",
  { opcache, db } = {},
) {
  const url = new URL("./remote.html", window.location.href);
  url.searchParams.set("scope", scopeId);
  url.searchParams.set("runtime", runtimeId);
  url.searchParams.set("path", path);
  if (opcache) {
    // OPcache flag (ADR-0031, ADR-0035), consumed by the PHP worker.
    url.searchParams.set("opcache", opcache);
  }
  if (db) {
    // Database mode (ADR-0037), consumed by the PHP worker; null by default.
    url.searchParams.set("db", db);
  }
  return url;
}

export function hasBlueprintUrlOverride(locationLike = window.location.href) {
  const url =
    locationLike instanceof URL
      ? locationLike
      : new URL(
          String(locationLike || window.location.href),
          window.location.href,
        );

  return (
    url.searchParams.has("blueprint") ||
    url.searchParams.has("blueprint-url") ||
    url.searchParams.has("blueprint-data")
  );
}

export function resolveAppUrl(path, locationLike) {
  const rawPath = String(path || "").trim();
  const fallbackLocation = globalThis.location?.href || "http://localhost/";
  const current =
    locationLike instanceof URL
      ? locationLike
      : new URL(String(locationLike || fallbackLocation), fallbackLocation);

  if (!rawPath) {
    return current;
  }

  try {
    return new URL(rawPath);
  } catch {
    // Fall through to app-relative resolution.
  }

  const normalizedPath = rawPath.startsWith("/") ? rawPath.slice(1) : rawPath;
  const pathname = joinBasePath(
    getBasePathFromPathname(current.pathname),
    normalizedPath,
  );
  return new URL(pathname, current.origin);
}

function isLocalDevHostname(hostname = "") {
  const normalized = String(hostname || "")
    .trim()
    .toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]"
  );
}

export function resolveConfiguredProxyUrl(config = {}, locationLike) {
  const current =
    locationLike instanceof URL
      ? locationLike
      : new URL(
          String(
            locationLike || globalThis.location?.href || "http://localhost/",
          ),
          globalThis.location?.href || "http://localhost/",
        );

  const proxyPath = String(
    config.proxyPath || config.addonProxyPath || "",
  ).trim();
  const proxyUrl = String(config.proxyUrl || config.addonProxyUrl || "").trim();

  if (isLocalDevHostname(current.hostname) && proxyPath) {
    return resolveAppUrl(proxyPath, current);
  }

  if (proxyUrl) {
    return resolveAppUrl(proxyUrl, current);
  }

  if (proxyPath) {
    return resolveAppUrl(proxyPath, current);
  }

  return null;
}

export function buildScopedSitePath(scopeId, runtimeId, path = "/") {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return joinBasePath(
    getBasePath(),
    `playground/${scopeId}/${runtimeId}${normalized}`,
  ).replace(/\/{2,}/gu, "/");
}

function djb2(value) {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

// Stable identity of the blueprint a URL points at. The shell compares it across
// reloads to decide whether to reset the persisted env: a different blueprint
// source => different key => clean boot; the same source => same key => keep the
// persisted data. Keyed by the source (URL value / inline param), not the
// resolved object, so it stays stable across reloads.
//
// The database mode (?db=, ADR-0037) is part of that identity: the two modes
// keep separate databases, so switching mode must install fresh as well. The
// default mode adds nothing, which keeps the keys of existing sessions valid.
export function blueprintSourceKey(href = window.location.href) {
  const params = new URL(href).searchParams;
  return `${blueprintKey(params)}${dbModeSourceKeySuffix(params.get("db"))}`;
}

function blueprintKey(params) {
  const url = params.get("blueprint-url");
  if (url) {
    return `url:${url}`;
  }
  const inline = params.get("blueprint") ?? params.get("blueprint-data");
  if (inline) {
    return `inline:${djb2(inline)}`;
  }
  return "default";
}
