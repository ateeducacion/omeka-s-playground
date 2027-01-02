# Omeka S Playground

[![Tests](https://github.com/ateeducacion/omeka-s-playground/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ateeducacion/omeka-s-playground/actions/workflows/ci.yml?query=branch%3Amain)
[![Coverage](https://codecov.io/gh/ateeducacion/omeka-s-playground/graph/badge.svg)](https://codecov.io/gh/ateeducacion/omeka-s-playground)

> Run a full Omeka S site in the browser — no server required.

<p align="center">
  <a href="https://omeka-s-playground.pages.dev/" target="_blank" rel="noopener noreferrer">
    <img src="assets/playground-preview-button.svg" alt="Try on Omeka S Playground" width="224">
  </a>
</p>

[Live demo](https://ateeducacion.github.io/omeka-s-playground/) · [Documentation](docs/) · [Blueprints](docs/blueprint-json.md)

<p align="center">
  <a href="https://ateeducacion.github.io/omeka-s-playground/">
    <img src=".github/screenshot.png" alt="Omeka S Playground with the side panel open" width="800">
  </a>
</p>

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
                 ├─ Omeka core in writable MEMFS  (extracted from the tar.zst bundle)
                 └─ Site data in MEMFS             (SQLite + config + files, saved for the tab in IndexedDB)
```

1. The shell boots a scoped runtime host inside an iframe.
2. The Service Worker intercepts all requests under `/playground/<scope>/<runtime>/…`.
3. The PHP worker extracts the Omeka bundle into writable MEMFS.
4. Omeka runs its MySQL code on a SQLite file; the site is saved for the tab that made it.
5. If the PHP runtime crashes (WASM OOM / file descriptor exhaustion), the worker snapshots the DB and addon files, boots a fresh runtime, and restores state automatically.

**Default credentials:** `admin@example.com` / `password` (configurable in [`playground.config.json`](playground.config.json)).

### Where a site is kept

A site belongs to the browser tab that made it. The database, uploads and add-ons are saved in IndexedDB, so they are still there after a reload, or when the browser restores the tab. A new tab starts a new site, and nothing leaves the browser. The playground is for demos and tests, not for storing data: there is no way to open a site in another browser, and clearing the browser's data deletes it.

| What happens | The saved site |
|---|---|
| Reload, another PHP version in the address, or a new version of the playground is deployed | Kept |
| It was made before the change to MySQL code ([ADR-0038](docs/architecture/adr/ADR-0038-mysql-only-on-official-omeka-s.md)) | Converted when its tab is opened again. If that is not possible, the page says why, changes nothing, and "Reset Playground" starts a new site |
| Another Omeka S version in the address | Kept and not opened: the page says which version it needs |
| Another blueprint in the same tab, or "Apply & Reset" in the panel | Replaced by a new site |
| "Reset Playground" | Replaced by a new, empty site |

### PHP version selection

The settings panel (⚙️ icon) lets you switch between PHP 8.1, 8.2, 8.3 (default), 8.4, and 8.5. Changing it there resets the playground to a clean install.

#### OPcache

OPcache's file cache is on by default (`"opcache": true` in `playground.config.json`, [ADR-0035](docs/architecture/adr/ADR-0035-opcache-on-by-default.md)). On PHP 8.1–8.4 php-src only starts it for whitelisted SAPI names and php-wasm reports `wasm`, so the runtime reports a whitelisted name (`uwsgi`) instead. Add `?opcache=0` to the playground URL to turn it off, or `?opcache=1` to force it on when a deployment sets `"opcache": false`. The "OPcache file cache" checkbox in the info panel's Configuration section does the same and only restarts the PHP runtime (same scope, data kept) instead of resetting the site; it first waits for the `/persist` journal flush so no recent write is lost. Nothing is persisted. phpinfo keeps showing the SAPI's pretty name; the "Opcode Caching: Up and Running" row is what tells you the cache is live. PHP 8.5 runs the cache regardless; rewritten PHP files are revalidated by mtime on every version. See [ADR-0030](docs/architecture/adr/ADR-0030-opcache-file-cache-timestamp-validation.md) and [ADR-0031](docs/architecture/adr/ADR-0031-experimental-opcache-via-sapi-name.md).

### Database

There is no database server. Omeka S runs its own MySQL code, and a PHP library, [MySQL SQLite Bridge](https://github.com/erseco/mysql-sqlite-bridge), runs it on a SQLite file ([ADR-0038](docs/architecture/adr/ADR-0038-mysql-only-on-official-omeka-s.md)). Modules send the same SQL as on a MySQL server.

It is not MySQL. What a site can notice:

- Text searches, sorting, `GROUP BY` and `DISTINCT` ignore case and accents on Omeka's usual text columns. A module counting distinct labels now counts `Álbum` and `album` once. "Is exactly", plain `=` and unique keys ignore case only for ASCII letters, so `Jose` and `José` still differ.
- Full-text search uses InnoDB's default minimum of three letters and its 36 stop words. It supports proximity and query expansion. Rankings can differ from InnoDB.
- Tables check `VARCHAR` lengths from version 0.4.0 of the library and integer and decimal ranges from 0.4.1. Older tables gain these checks when rebuilt. Named locks are local to each connection.
- Mapping can group markers and search around a place. `ST_Buffer()` now takes a radius in metres for a point in SRID 4326. Some distance and area searches in DataTypeGeometry and Cartography still fail. There are no spatial indexes. See [ADR-0038](docs/architecture/adr/ADR-0038-mysql-only-on-official-omeka-s.md).

The library lists [every known difference](https://github.com/erseco/mysql-sqlite-bridge/blob/main/docs/known-differences.md).

### Console

The "Console" button (Ctrl + backtick) runs [Omeka-S-Cli](https://github.com/GhentCDH/Omeka-S-Cli)
commands such as `site:list` against the open site. It needs PHP 8.2 or newer, and
some commands are blocked. See [the documentation](docs/console.md).

### Make targets

| Command | Description |
|---------|-------------|
| `make up` | Install deps, build the Omeka bundle, and serve locally |
| `make prepare` | Install npm deps, vendor browser assets, download Omeka S CLI, and bundle the PHP worker |
| `make bundle` | Fetch Omeka, run Composer if needed, build the tar.zst bundle and manifest |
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
| [Omeka S](https://omeka.org/s/) | The digital collections platform being served |
| [MySQL SQLite Bridge](https://github.com/erseco/mysql-sqlite-bridge) | Runs Omeka's MySQL statements on SQLite |
| [Service Workers](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API) | Intercept HTTP requests and route them to the WASM runtime |
| [esbuild](https://esbuild.github.io/) | Bundles the PHP worker and @php-wasm dependencies |
| [fflate](https://github.com/101arrowz/fflate) | ZIP extraction for the Omeka core bundle |

Omeka S 4.1.1, 4.2.1 and 4.3.0 are built from the official release ZIPs, and develop from the `develop` branch of [omeka/omeka-s](https://github.com/omeka/omeka-s) (see `src/shared/omeka-versions.js`).

---

## Known Limitations

- Remote addon installation only supports ZIP packages that are already ready to run in Omeka. Releases that require Composer, Node builds, or extra post-install steps are not supported in-browser.
- `omeka.org` slug resolution depends on the current HTML download links on omeka.org.
- Remote ZIP downloads need a proxy endpoint when the upstream host does not expose CORS headers.
- PHP outbound HTTP is limited by the configured `outboundHttp.allowedHosts` and `allowedMethods`.
- CI runs all browser tests in Chromium, and the database tests in Firefox and WebKit too. Safari itself is not tested.
- A site lives only in the tab that made it: see [Where a site is kept](#where-a-site-is-kept).

---

## Prior Art

- [WordPress Playground](https://github.com/WordPress/wordpress-playground) — the original inspiration for running a PHP CMS entirely in the browser.
- [Moodle Playground](https://github.com/ateeducacion/moodle-playground) — sister project running Moodle in the browser with the same architecture.

---

## Contributing

Contributions are welcome. [Open an issue](https://github.com/ateeducacion/omeka-s-playground/issues) or submit a pull request.

## License

See the repository for license details.
