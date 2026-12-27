# Development

## Contributing to the playground

The smallest safe workflow for most contributor changes is:

1. identify the layer you need to touch
2. make a targeted change
3. run the narrowest relevant validation commands
4. manually verify first boot, reload behavior, or UI changes when applicable
5. update docs if the behavior or contributor workflow changed

## Development commands

```bash
make deps
make prepare
make bundle
make serve
```

Mutation testing is an opt-in local command:

```bash
make test-mutation    # incremental StrykerJS run over the configured scope
```

It mutates `src/shared/**`, the blueprint editor core, the persistence/recovery
runtime modules, `spawn-handler.js`, `sw.js` and `php-worker.js`; reports go to
`reports/mutation/` and incremental state stays in
`reports/mutation/stryker-incremental.json`. It is deliberately not part of CI
and has no score threshold. See [ADR-0036](architecture/adr/ADR-0036-mutation-testing-pilot-with-strykerjs.md)
for the rationale, scope exclusions, survivor triage and measured results.

Common targeted syntax checks:

```bash
node --check src/shell/main.js
node --check sw.js
node --check php-worker.js
node --check src/runtime/bootstrap.js
node --check src/runtime/vfs.js
```

## The Build ID

Every build is stamped with a **Build ID** that names one deployed artifact:

```text
20260816T065012Z-9e39f37d
└──── UTC build time ───┘ └ commit ┘
```

It is deliberately **not** a semantic version — the playground ships a rolling
release. Because the timestamp is the *build* time (not the commit time), rebuilding
an unchanged commit still produces a new ID, so two deployments of the same source
are distinguishable:

```text
20260816T065012Z-9e39f37d   # rebuild
20260823T060003Z-9e39f37d   # same source, new artifact
```

A local build appends `-dirty` when the working tree has uncommitted changes. CI
builds are never dirty.

Generate it locally — `make prepare` and `make test` already do this for you:

```bash
npm run build:version                                 # write the metadata files
node scripts/write-build-version.mjs --print-version  # print the ID only
BUILD_VERSION=20260816T065012Z-9e39f37d npm run build:version   # pin an exact ID
```

Where to find it:

| Where | What you get |
|-------|--------------|
| Info panel → **Runtime → Playground build** | The running build, click to copy. |
| Runtime log | One `Playground build …` line at startup. |
| `assets/build-version.json` | `buildVersion`, `generatedAt`, `gitSha`, `dirty`. |
| `src/generated/build-version.js` | `BUILD_VERSION` for app code. |
| Sentry | The issue's `release`. |

Both generated files are git-ignored: nothing hand-maintains an identifier. This
replaced an earlier scheme where `scripts/esbuild.worker.mjs` wrote a content hash of
the worker bundle into a **committed** `src/generated/build-version.js` — that value
could not distinguish two builds of the same source, and it churned in git.

The `Deploy Pages` workflow computes the ID once and exports it through
`$GITHUB_ENV`, so every later step (including the second `make prepare` that
`make bundle-all` triggers) reuses it, and the GitHub Pages artifact and the
Cloudflare Pages deploy of the same `_site` report the same build.

The Build ID is also the cache version: it keys the Service Worker's
`omeka-static-…` cache (activation drops older generations), the `sw.js?v=…`
registration, and the versioned worker URL. It does **not** key persistent user
data — deploying invalidates code caches without wiping a visitor's site.

The Build ID identifies the Playground itself, never the Omeka S version running
inside it — those are shown separately. See
[ADR-0029](architecture/adr/ADR-0029-build-identification-and-cache-versioning.md).

## Documentation maintenance

Documentation source lives in `docs/`, and the site configuration lives in `mkdocs.yml`.

### Preview docs locally

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-docs.txt
mkdocs serve
```

### Build docs locally

```bash
mkdocs build --strict
```

Use strict mode before opening a pull request so broken internal links or configuration issues are caught early.

## GitHub Pages publishing

The Pages workflow in `.github/workflows/pages.yml` now publishes two things together:

- the main static playground app at the repository root
- the generated documentation site under `/docs/`

The workflow:

1. checks out the repository
2. installs Node, PHP, and Python dependencies
3. prepares runtime assets and builds the Omeka bundle
4. builds the MkDocs site into the deploy artifact's `docs/` directory
5. uploads the assembled artifact to GitHub Pages

This keeps the public URLs stable:

- app: <https://ateeducacion.github.io/omeka-s-playground/>
- docs: <https://ateeducacion.github.io/omeka-s-playground/docs/>

## Documentation expectations for contributors

When you touch these areas, update the docs in the same pull request:

- runtime lifecycle or storage model
- `blueprint.json` semantics
- local development or deployment workflows
- navigation or externally visible user workflows

Good docs changes in this repository should:

- describe the actual implementation, not generic Playground theory
- include concrete file paths
- explain both the feature and the safest way to maintain it

## PHP CLI spawn handler

The playground registers a **spawn handler** on the `@php-wasm` runtime so
that PHP's `proc_open()` / `exec()` calls are intercepted in JavaScript and
handled in-process rather than silently failing.

### What works

- **PHP CLI commands** — commands whose binary is `php` or an absolute path
  ending in `/php` are executed in the same WASM runtime via `php.run()`.
  This enables Omeka's `Omeka\Stdlib\Cli::execute()` to run PHP scripts
  such as the job dispatcher (`application/omeka jobs:dispatch`).
- **Inline code** via `php -r "..."` is also supported.
- **stdout / stderr / exit code** are captured and propagated back to the
  calling PHP code.

### What is still limited

| Area | Status | Reason |
|---|---|---|
| Background jobs | Synchronous | The dispatch strategy remains `Synchronous`. The spawn handler runs PHP scripts in the same single-threaded WASM instance, so true async dispatch is not possible. |
| ImageMagick (`convert`) | Blocked | No WASM ImageMagick binary is available. Thumbnails use GD or fall back to no-thumbnail mode. |
| Arbitrary binaries | Blocked | Only PHP binaries from the allowlist are permitted. Unknown commands receive exit code 127. |
| Recursive spawns | Depth-limited | A re-entrant guard (`MAX_SPAWN_DEPTH = 3`) prevents infinite recursion when a spawned PHP script itself calls `exec()`. |
| True parallelism | Not supported | All spawned commands execute synchronously in the same WASM instance. There is no subprocess isolation. |

### Security model

The spawn handler uses a **binary allowlist** (`PHP_BIN_ALLOWLIST` in
`src/runtime/spawn-handler.js`). Commands not on the list are rejected
with a descriptive stderr message and exit code 127. The ImageMagick
guard in the `Omeka\Cli` override (`src/runtime/bootstrap.js`) is
checked first, before the command reaches `exec()`.

### Key files

- `src/runtime/spawn-handler.js` — handler registration, allowlist, in-process execution
- `src/runtime/php-loader.js` — calls `registerSpawnHandler()` after PHP init
- `src/runtime/bootstrap.js` — `Omeka\Cli` override delegates PHP commands to `exec()`
- `tests/spawn-handler.test.mjs` — unit tests for allowlist and spawn logic

## Database

Omeka S runs its own MySQL code against a SQLite file, through the library
[mysql-shim](https://github.com/erseco/mysql-shim) and its Doctrine DBAL 2.13
driver ([ADR-0038](architecture/adr/ADR-0038-mysql-only-on-official-omeka-s.md);
measurements and known limits in
[ADR-0037](architecture/adr/ADR-0037-experimental-mysql-dialect-on-sqlite-mode.md)).

### Runtime

- `database.ini` has `driverClass`, `path`
  (`/persist/mutable/db/omeka.mysql.sqlite`) and the `journal_mode = WAL` pragma.
- `/internal/shared/preload/mysql-shim.php` makes php-wasm load the library's
  autoloader before every web and CLI script.
- `config/local.config.php` replaces the service `Omeka\Environment`, because
  Omeka asks for two extensions that php-wasm does not have. mysql-shim takes the
  place of `pdo_mysql`, and the `finfo` class of the prepend file that of
  `fileinfo`. The other checks still run.
- `/persist/mutable/db/omeka.sqlite` is the database of a site made with the
  earlier native SQLite platform. `src/runtime/legacy-database.js` converts it at
  boot when there is no `omeka.mysql.sqlite` yet: Omeka's own `schema.sql`, the
  tables of the modules through Doctrine, and then every row. The result is built
  in `/tmp`, compared with the old file by SQLite, and copied into place. The old
  file is never changed. A failure stops the boot with the reason.

### Build

Every core bundle carries the library at `/www/omeka/mysql-shim/`. Omeka S itself
is packed as it is released, except that 4.1.1 and 4.2.1 lose the line that asks
Google for fonts in three templates.

- `scripts/fetch-mysql-shim.sh` downloads the commit of
  [mysql-shim](https://github.com/erseco/mysql-shim) pinned in
  `MYSQL_SHIM_PINNED_REF` (a full SHA, the only place it is set) and runs its `bin/build-dist.sh`. Downloads are cached under
  `.cache/mysql-shim/`. The build step needs `php` on `PATH` (or `PHP=<binary>`).
- The pin names a commit of that repository's `main`. To take a newer library,
  move it to another commit of `main` (one of a branch may stop being
  downloadable after a squash merge), rebuild the bundles and rerun
  `tests/e2e/database.spec.mjs`.
- To build from a local checkout of the library, without downloading:

  ```bash
  MYSQL_SHIM_DIR=/path/to/mysql-shim make bundle
  ```

- `MYSQL_SHIM_REF=<full commit SHA>` tries another commit without editing the
  script.
- `/www/omeka/mysql-shim/SOURCE.json` tells which commit a bundle has, with a
  checksum of the library's PHP files.

### Tests

```bash
node --test tests/database.test.mjs tests/fetch-mysql-shim.test.mjs
npx playwright test tests/e2e/database.spec.mjs tests/e2e/legacy-database.spec.mjs
```

`tests/e2e/mysql-shim.spec.mjs` checks that Omeka runs on the library that the
bundle was built with, and compares statements, and items in several languages,
with the answers of MySQL 8.4. To try a commit of mysql-shim before its release:

```bash
export MYSQL_SHIM_REF=<full commit SHA>
make bundle
npx playwright test --browser=all tests/e2e/mysql-shim.spec.mjs \
  tests/e2e/database.spec.mjs tests/e2e/legacy-database.spec.mjs
```

In CI, the job `e2e-database` runs these three files in Chromium, Firefox and
WebKit with the pinned library. Its `MYSQL_SHIM_REF` does the same as above in a
pull request; the published bundles always have the pinned commit.

## Exclusive scope ownership

Each scope has one active remote host, enforced by a native Web Lock before any
worker starts or persisted state is cleared. A duplicated tab or explicit
`?scope=` opened twice reports an ownership conflict; close the original owner
and explicitly reload the other tab, or use a fresh scope. Different scopes
remain independent. Web Locks are required; a missing or denied API fails closed.

`pagehide` terminates PHP before releasing ownership; BFCache restores reload the
remote host. Shell notifications are isolated by iframe generation, and HTTP
listening starts only after worker configuration. The Service Worker, response
UUIDs, persistence namespaces and safe crash-replay rules are unchanged. No POST
is queued or replayed on handover. Deployments must close old tabs and refresh
stale Service Worker caches because older code does not acquire the lock.

See [ADR-0033](architecture/adr/ADR-0033-exclusive-scope-ownership.md).
