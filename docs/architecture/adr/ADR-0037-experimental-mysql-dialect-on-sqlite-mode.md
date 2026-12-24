---
id: ADR-0037
title: "Experimental MySQL dialect on SQLite database mode"
status: Proposed
date: 2026-12-23
deciders: [erseco]
reviewers: []
related:
  issues: []
  prs: [288]
  adrs: []
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Claude Code"
  model: "Claude Fable 5.2"
---

# ADR-0037: Experimental MySQL dialect on SQLite database mode

## Status

Proposed. Opt-in (`?db=mysql`); the default database mode does not change. The
library it depends on is decided in moodle-playground ADR-0056.

## Context

The playground has no database server. Omeka S runs on a fork
([ateeducacion/omeka-s](https://github.com/ateeducacion/omeka-s), branches
`feature/experimental-sqlite-support*`) that adds a native SQLite platform:
its own installer schema, its own full-text adapter and SQLite branches where
core SQL is MySQL-specific. Core is covered; a module is not unless its author
did the same work. A module that sends MySQL DDL, `INSERT IGNORE`,
`ON DUPLICATE KEY UPDATE`, `SHOW …` or `information_schema` queries fails on
the SQLite platform, and upstream Omeka S only documents MySQL/MariaDB.

moodle-playground maintains `php/mysql-shim`, a PHP library that keeps the
application on its MySQL driver and MySQL SQL and answers on a SQLite file:
statements SQLite reads the same way run directly on PDO SQLite; everything else
goes through the WordPress `sqlite-database-integration` MySQL-on-SQLite
translator on the same connection. It ships a Doctrine DBAL 2.13 driver
(`MysqlShim\Doctrine\Dbal2\Driver`), and every Omeka version built here uses
DBAL 2.13. It needs only `pdo_sqlite` and `mbstring`, which php-wasm has
(`pdo_mysql` and `mysqli` do not exist in the browser).

## Problem

Can the playground offer Omeka S its upstream MySQL code path without a
database server, and how is that mode selected, stored and built, without
changing the default?

## Decision drivers

- The default (native SQLite) boot stays byte-for-byte the same.
- No new WebAssembly payload on the default path; a small one at most.
- One source for the library; this repository does not fork or copy it.
- A mode switch must end in a clean, installed site, never in a half state.
- The mode is experimental: easy to turn on from a URL, easy to remove.

## Options considered

### Option 1: MySQL dialect on SQLite through `mysql-shim`

About 1 MB of PHP (41 files) in each core bundle, loaded only when asked for.
Same SQLite engine, same MEMFS file, same journal. Not a MySQL server: see the
known limits below.

### Option 2: A real MySQL or MariaDB server compiled to WebAssembly

Full fidelity in principle, but a far heavier download, a second WebAssembly
runtime next to PHP, a network protocol bridge to it, and a much slower boot.
Nothing maintained fits a static, serverless page today.

### Option 3: PGlite (PostgreSQL in WebAssembly)

Robust and available, but a different dialect: Omeka S supports neither
PostgreSQL nor its SQL, so it solves a problem the application does not have.

### Option 4: Keep only the fork's native SQLite support

No new code, and the right default. It leaves modules with MySQL-only SQL
unsupported and gives no way to exercise Omeka's MySQL code path in the browser.

## Evidence

Measured on 2026-12-23 against a local build, headless Chromium, Omeka 4.3.0
and PHP 8.3 unless stated.

- The unmodified fork installs and serves the admin and public sites on the
  driver once two things hold: the library's autoloader is registered before
  Omeka creates its connection, and the environment check accepts `pdo_sqlite`
  for this driver.
- Clean boot to the admin dashboard, five runs each: 2.4–2.9 s in the default
  mode, 2.9–3.4 s in MySQL mode. The installer step (install, site, three items
  with media) takes about 0.47 s and 0.70 s respectively.
- 60 admin, public and REST API URLs fetched in both modes (lists, filters,
  full-text searches, item, media and site pages, System information) return
  the same status, page titles and result counts; total request time was 8 to
  12 % higher in MySQL mode over two runs.
- The existing browser suite (32 tests: blueprint provisioning, module install,
  JSON-LD import, reload persistence, scope ownership, OPcache) passes when
  every boot is forced into MySQL mode.
- MySQL mode boots, creates an item and finds it by full-text search on Omeka
  4.1.1, 4.2.1, 4.3.0 and develop, and on PHP 8.1 (with 4.1.1), 8.2, 8.3, 8.4
  and 8.5.
- `tests/e2e/mysql-mode.spec.mjs` passes in Chromium, Firefox and WebKit.
- The 100 most downloaded modules of the omeka.org catalogue that are hosted on
  GitHub and support Omeka S 4, one at a time on native PHP 8.4: install, crawl
  of admin, public and API pages, forms, API calls and uninstall. Every
  statement was replayed on MariaDB 11.8 and the final tables compared, except
  sessions, jobs and logs; all were the same. 99 install; Ldap needs the PHP `ldap` extension. Mapping,
  DataTypeGeometry and Cartography install, but fail when they use spatial
  functions.
- EasyAdmin in the browser (Chromium): its database checks and fixes run, and the
  SQL of its database backup, made with the same library on native PHP, loads in
  MariaDB. Eleven more modules install and open there: Common, BulkEdit,
  AdvancedSearch, Log, Reference, CustomVocab, AdvancedResourceTemplate,
  NumericDataTypes, FacetedBrowse, CSVImport and ValueSuggest.

## Decision

Add an experimental database mode selected by the URL flag `?db=mysql`
(`sqlite`, an empty or an unknown value mean the default mode; an unknown value
is reported in the shell log). The pure logic lives in `src/shared/db-mode.js`.

1. **Plumbing.** The flag travels like `?opcache=`: shell → `remote.html` →
   worker URL and `configure-blueprint` runtime parameters → bootstrap. The
   default mode adds nothing to any URL or message. There is no info panel
   control.
2. **Connection.** In MySQL mode `config/database.ini` names the driver class
   and the SQLite file:

   ```ini
   user = ""
   password = ""
   dbname = "omeka"
   host = ""
   driverClass = "MysqlShim\Doctrine\Dbal2\Driver"
   path = "/persist/mutable/db/omeka.mysql.sqlite"
   driverOptions.pragmas.0 = "journal_mode = WAL"
   ```

   Omeka's `ConnectionFactory` takes its MySQL branch for any driver other than
   `pdo_sqlite`, so the installer and all core SQL are the upstream MySQL ones.
   That branch sets no SQLite pragma, so the file asks for the write-ahead log
   that the SQLite branch sets itself: crash recovery copies the database file
   alone, and with a rollback journal a transaction in progress would already
   have changed that file.
3. **Separate database file.** MySQL mode uses
   `/persist/mutable/db/omeka.mysql.sqlite`; the default mode keeps
   `/persist/mutable/db/omeka.sqlite`. The two schemas are different and are
   never read by the other mode. Crash-recovery snapshots follow the mode's
   file.
4. **Mode switch is a clean boot.** The mode is part of the shell's blueprint
   source identity (`blueprintSourceKey` gains `|db:mysql`; default keys are
   unchanged), so switching in a tab clears the journal and installs a fresh
   site, like a different blueprint does. As a second guard, the runtime resets
   `/persist` when the restored journal contains the other mode's database file
   (a scope reopened with `?scope=` and no session state). A scope therefore
   holds one database, and data is not carried across modes.
5. **Autoloader.** In MySQL mode the runtime writes
   `/internal/shared/preload/mysql-shim.php`, which requires
   `/www/omeka/mysql-shim/autoload.php`. php-wasm's own `auto_prepend_file`
   requires every file of that directory before any web or CLI script, so the
   driver class exists before Omeka's connection is built. `/internal` is not
   journaled and the file is not written in the default mode.
6. **Bundle.** `scripts/build-omeka-bundle.sh` adds the library to every Omeka
   version at `/www/omeka/mysql-shim/` (`autoload.php`, `src/`, `translator/`)
   through `scripts/fetch-mysql-shim.sh`, which downloads
   `https://github.com/ateeducacion/moodle-playground/archive/<commit>.tar.gz`,
   extracts `php/mysql-shim` and runs its `bin/build-dist.sh`. The commit is a
   full SHA pinned in one place (`MYSQL_SHIM_PINNED_REF` in that script);
   `MYSQL_SHIM_DIR=<checkout>` builds from a local copy without downloading.
   A bundle without the library refuses `?db=mysql` with an explicit error.
7. **EasyAdmin's database backup.** It names a constant of `ext-pdo_mysql`, which
   PHP WASM lacks. `src/runtime/easyadmin-patches.js` writes its number instead
   when the module is installed, next to the patches it already needs.
8. **Environment check.** Omeka's `Environment` requires `pdo_mysql` for every
   non-SQLite connection. `scripts/patch-omeka-source.mjs` replaces that one
   line at build time so that `pdo_sqlite` is required instead when the driver
   is `MysqlShim\Doctrine\Dbal2\Driver`; real MySQL connections and the server
   version check are untouched. The patch matches the upstream text exactly,
   once, and fails the build otherwise (`scripts/lib/omeka-source-patches.mjs`).

### Licences

This repository is GPL-3.0. `mysql-shim` is GPL-3.0-or-later; the translator it
installs (WordPress `sqlite-database-integration` 3.2.1) is GPL-2.0-or-later and
keeps its own licence. Both are compatible with distribution under GPL-3.0,
like Omeka S itself. The bundle's `mysql-shim/README.txt` names both sources.

### Known limits

These come from running MySQL SQL on one SQLite connection and are documented,
not worked around:

- One connection: named locks are always granted and nothing ever blocks.
- Text comparison is case-insensitive for ASCII only and never
  accent-insensitive.
- `VARCHAR` lengths are not enforced.
- There are no spatial functions (`ST_*`), views, triggers or routines.
- Affected rows count the rows that matched, not the ones that changed.
- Full-text search (`MATCH … AGAINST`) matches whole words and word prefixes,
  without relevance weighting, stop words or a minimum word length.
- Numbers follow SQLite (64-bit signed integers, no unsigned types), and
  decimals are shown without their final zeros.
- A string is compared as a number only when all of it is one, and two columns
  of different types follow SQLite's rules.
- `WITH ROLLUP` and the less common functions fail with an error.
- `SELECT VERSION()` answers with the library's own version string
  (`8.0.38-mysql-on-sqlite-3.2.1` in the build measured above).

## Consequences

### Positive

- Omeka's upstream MySQL code path, installer and full-text adapter run in the
  browser; modules written only for MySQL have a mode to be tried in.
- The default mode, its bundle layout apart from one extra directory, and its
  persisted data are unchanged.

### Negative

- Every core bundle grows by about 1 MB uncompressed for a mode most visitors
  never use.
- A build-time dependency on another repository's commit, and one more source
  patch to keep matching upstream.
- MySQL mode is slower: translated statements cost more than native ones.

### Neutral

- Switching modes discards the scope's data, as switching blueprints does.
- The bundle build needs a `php` binary for the library's build step; it
  already needs one for Composer.

## Risks

- A fork branch changes the patched `Environment` line: the bundle build fails
  with the patch name until the patch is updated. Intended.
- The pinned commit stops being downloadable (see follow-up work) and bundle
  builds fail at the download step. `.cache/mysql-shim/` only hides that on
  machines that already have the tarball.
- The pinned commit falls behind library fixes: bump `MYSQL_SHIM_PINNED_REF`
  deliberately and rerun the browser spec.
- A module relies on MySQL behaviour in the known limits (locks, collations,
  relevance ranking) and behaves differently than on a server.

## Validation

- `tests/db-mode.test.mjs`, `tests/php-worker-db-mode.test.mjs`,
  `tests/omeka-source-patches.test.mjs`, `tests/fetch-mysql-shim.test.mjs` and
  the db-mode cases in the bootstrap, shell, remote, paths and version tests.
- `tests/e2e/mysql-mode.spec.mjs`: clean boot with `?db=mysql`, item created in
  the admin UI and found by full-text search, data kept across a reload, clean
  site after each mode switch, and a foreign scope reset by the runtime.

Revisit if the mode proves reliable enough to become selectable from the info
panel, or if it stays unused and the bundle cost is not justified.

## Follow-up work

- The pin names a commit of moodle-playground's `feature/mysql-on-sqlite-mode`
  branch (ateeducacion/moodle-playground#473). Move `MYSQL_SHIM_PINNED_REF` to
  the merge commit on moodle-playground `main` once that pull request is
  merged: a squash merge leaves the pinned branch commit unreachable, and its
  archive is not guaranteed to stay downloadable.
- Spatial functions, if the mapping modules are to be tried in this mode.

## References

- moodle-playground ADR-0056 and `php/mysql-shim/README.md`
  (<https://github.com/ateeducacion/moodle-playground>)
- WordPress `sqlite-database-integration`:
  <https://github.com/WordPress/sqlite-database-integration>
- Doctrine DBAL 2.13 custom drivers (`driverClass`):
  <https://www.doctrine-project.org/projects/doctrine-dbal/en/2.13/reference/configuration.html>
- [ADR-0027](ADR-0027-selective-crash-recovery-snapshots.md) (crash-recovery
  snapshots) and [ADR-0031](ADR-0031-experimental-opcache-via-sapi-name.md)
  (the `?opcache=` flag this one is plumbed like)
