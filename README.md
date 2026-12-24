# Omeka S Playground

[![Coverage](https://codecov.io/gh/ateeducacion/omeka-s-playground/graph/badge.svg)](https://codecov.io/gh/ateeducacion/omeka-s-playground)

<p align="center">
  <img src=".github/screenshot.png" alt="Omeka S Playground" width="600">
</p>

<p align="center">
  <a href="https://omeka-s-playground.pages.dev/" target="_blank" rel="noopener noreferrer">
    <img src="assets/playground-preview-button.svg" alt="Try on Omeka S Playground" width="224">
  </a>
</p>

[Live demo](https://ateeducacion.github.io/omeka-s-playground/) · [Documentation](docs/) · [Blueprints](docs/blueprint-json.md)

> Run a full Omeka S site in the browser — no server required.

Omeka S Playground runs [Omeka S](https://omeka.org/s/) entirely in the browser using WebAssembly, powered by [WordPress Playground](https://github.com/WordPress/wordpress-playground)'s `@php-wasm/web` runtime. Every page load boots a fresh Omeka S instance — nothing is stored on disk and nothing leaves your browser.

## Getting Started

### Try it online

Open the [live demo](https://ateeducacion.github.io/omeka-s-playground/) — no install needed.

### Run it locally

```bash
git clone https://github.com/ateeducacion/omeka-s-playground.git
cd omeka-s-playground
make up
```

Then open <http://localhost:8080>.

### Prerequisites

- Node.js 24+
- npm
- Composer
- Git

## How It Works

```text
index.html          Shell UI (toolbar, address bar, log panel)
  └─ remote.html    Runtime host — registers the Service Worker
       ├─ sw.js     Intercepts requests → routes to PHP worker
       └─ php-worker.js (bundled via esbuild)
            └─ @php-wasm/web (WebAssembly, PHP 8.1–8.5)
                 ├─ Omeka core in writable MEMFS  (extracted from ZIP bundle)
                 └─ In-memory state                (SQLite + config + files in MEMFS)
```

1. The shell boots a scoped runtime host inside an iframe.
2. The Service Worker intercepts all requests under `/playground/<scope>/<runtime>/…`.
3. The PHP worker extracts the Omeka ZIP bundle into writable MEMFS.
4. Omeka runs against an in-memory SQLite database — fully ephemeral, no persistence.
5. If the PHP runtime crashes (WASM OOM / file descriptor exhaustion), the worker snapshots the DB and addon files, boots a fresh runtime, and restores state automatically.

**Default credentials:** `admin@example.com` / `password` (configurable in [`playground.config.json`](playground.config.json)).

### No persistence by design

All state lives in memory (Emscripten MEMFS). Closing the tab destroys everything. This is intentional — the playground is meant for exploration, demos, and testing, not for storing data.

### PHP version selection

The settings panel (⚙️ icon) lets you switch between PHP 8.1, 8.2, 8.3 (default), 8.4, and 8.5. Changing PHP version resets the playground to a clean install.

#### OPcache

OPcache's file cache is on by default (`"opcache": true` in `playground.config.json`, [ADR-0035](docs/architecture/adr/ADR-0035-opcache-on-by-default.md)). On PHP 8.1–8.4 php-src only starts it for whitelisted SAPI names and php-wasm reports `wasm`, so the runtime reports a whitelisted name (`uwsgi`) instead. Add `?opcache=0` to the playground URL to turn it off, or `?opcache=1` to force it on when a deployment sets `"opcache": false`. The "OPcache file cache" checkbox in the info panel's Configuration section does the same and only restarts the PHP runtime (same scope, data kept) instead of resetting the site; it first waits for the `/persist` journal flush so no recent write is lost. Nothing is persisted. phpinfo keeps showing the SAPI's pretty name; the "Opcode Caching: Up and Running" row is what tells you the cache is live. PHP 8.5 runs the cache regardless; rewritten PHP files are revalidated by mtime on every version. See [ADR-0030](docs/architecture/adr/ADR-0030-opcache-file-cache-timestamp-validation.md) and [ADR-0031](docs/architecture/adr/ADR-0031-experimental-opcache-via-sapi-name.md).

### Experimental MySQL dialect (`?db=mysql`)

By default Omeka S runs on the fork's native SQLite platform. Add `?db=mysql` to the playground URL to run it on its upstream MySQL code path instead: Omeka keeps its MySQL driver and SQL, and a small PHP library answers on a SQLite file ([ADR-0037](docs/architecture/adr/ADR-0037-experimental-mysql-dialect-on-sqlite-mode.md)). There is still no database server. Useful for trying modules that only ship MySQL SQL.

- The two modes keep separate databases. Switching modes starts a clean, freshly installed site, like loading a different blueprint; data is not carried over.
- It is not MySQL: one connection (locks are always granted), case-insensitive comparison for ASCII only and never accent-insensitive, `VARCHAR` lengths not enforced, full-text search by word and prefix without relevance ranking or stop words, SQLite number semantics, and no spatial functions (the Mapping module needs them).
- `?db=sqlite`, no flag, or an unknown value use the default mode.

### Make targets

| Command | Description |
|---------|-------------|
| `make up` | Install deps, build the Omeka bundle, and serve locally |
| `make prepare` | Install npm deps, vendor browser assets, and bundle the PHP worker |
| `make bundle` | Fetch Omeka, run Composer, build the ZIP bundle and manifest |
| `make serve` | Start the local dev server on port 8080, including the addon download proxy |
| `make test` | Run unit tests |
| `make lint` | Check code with Biome |
| `make format` | Auto-fix code with Biome |
| `make clean` | Remove generated bundle, dist, and vendored runtime assets |

---

## Blueprints

Blueprints are JSON files that describe the desired state of a playground instance — similar to [WordPress Playground Blueprints](https://wordpress.github.io/wordpress-playground/blueprints/).

A default blueprint is bundled at [`assets/blueprints/default.blueprint.json`](assets/blueprints/default.blueprint.json). You can override it by:

- Passing `?blueprint=/path/to/file.json` in the URL.
- Passing `?blueprint-data=...` in the URL with a base64url-encoded UTF-8 JSON blueprint payload.
- Importing a `.json` file from the toolbar.

### What blueprints can configure

Blueprints use the shared [Omeka S blueprint format](https://github.com/omeka-s-contrib/omeka-s-blueprints), also understood by Omeka-S-Cli; browser-only settings go under `x-playground`. Blueprints in the earlier Playground format still load.

- Installation title, locale, timezone, and the administrator
- Landing page, autologin account, debug mode, and PHP constants (`x-playground`)
- Additional users, global settings, and files placed in the installation
- One or more sites with a theme and per-site permissions
- Item sets and items with remote media
- Modules and themes shipped with the core, from the omeka.org catalog, from ZIP URLs, or from GitHub repositories

### Example

```json
{
  "$schema": "https://omeka-s-contrib.github.io/omeka-s-blueprints/schema/v0/blueprint-schema.json",
  "install": {
    "title": "Demo Omeka",
    "locale": "es",
    "timezone": "Atlantic/Canary",
    "admin": { "name": "admin", "email": "admin@example.com", "password": "password" }
  },
  "modules": [
    { "name": "CSVImport", "state": "activate" },
    { "name": "Mapping", "state": "activate", "source": "https://example.com/Mapping.zip" }
  ],
  "itemSets": [{ "title": "Demo Collection" }],
  "items": [
    {
      "title": "Landscape sample",
      "itemSets": ["Demo Collection"],
      "media": [{ "type": "url", "url": "https://example.com/photo.jpg", "title": "Photo" }]
    }
  ],
  "sites": [
    { "title": "Demo Site", "slug": "demo", "theme": "default", "setAsDefault": true }
  ],
  "x-playground": {
    "landingPage": "/s/demo",
    "debug": { "enabled": true }
  }
}
```

See [blueprint.json](docs/blueprint-json.md) for every field and the [shared schema](https://omeka-s-contrib.github.io/omeka-s-blueprints/schema/v0/blueprint-schema.json).

---

## Key Technologies

| Technology | Role |
|-----------|------|
| [@php-wasm/web](https://github.com/WordPress/wordpress-playground) | PHP 8.1–8.5 compiled to WebAssembly (WordPress Playground runtime) |
| [Omeka S](https://omeka.org/s/) (SQLite branch) | The digital collections platform being served |
| [Service Workers](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API) | Intercept HTTP requests and route them to the WASM runtime |
| [esbuild](https://esbuild.github.io/) | Bundles the PHP worker and @php-wasm dependencies |
| [fflate](https://github.com/101arrowz/fflate) | ZIP extraction for the Omeka core bundle |

Each Omeka version is built from its SQLite branch of [ateeducacion/omeka-s](https://github.com/ateeducacion/omeka-s): `feature/experimental-sqlite-support-4.3`, `-4.2` and `-4.1`, and develop from `feature/experimental-sqlite-support` (see `src/shared/omeka-versions.js`).

---

## Known Limitations

- Remote addon installation only supports ZIP packages that are already ready to run in Omeka. Releases that require Composer, Node builds, or extra post-install steps are not supported in-browser.
- `omeka.org` slug resolution depends on the current HTML download links on omeka.org.
- Remote ZIP downloads need a proxy endpoint when the upstream host does not expose CORS headers.
- PHP outbound HTTP is limited by the configured `outboundHttp.allowedHosts` and `allowedMethods`.
- Browser compatibility is focused on Chromium; Firefox and Safari may need additional validation.
- All state is ephemeral — closing the tab destroys everything.

---

## Prior Art

- [WordPress Playground](https://github.com/WordPress/wordpress-playground) — the original inspiration for running a PHP CMS entirely in the browser.
- [Moodle Playground](https://github.com/ateeducacion/moodle-playground) — sister project running Moodle in the browser with the same architecture.

---

## Contributing

Contributions are welcome. [Open an issue](https://github.com/ateeducacion/omeka-s-playground/issues) or submit a pull request.

## License

See the repository for license details.
