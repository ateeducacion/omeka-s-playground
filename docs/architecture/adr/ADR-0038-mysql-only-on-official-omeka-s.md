---
id: ADR-0038
title: "Run the official Omeka S on its MySQL code only"
status: Proposed
date: 2026-12-26
deciders: [erseco]
reviewers: []
related:
  issues: []
  prs: [288, 301]
  adrs: [ADR-0037]
supersedes: [ADR-0037]
superseded_by: []
ai_assistance:
  tool: "Claude Code"
  model: "Claude Opus 5.6"
---

# ADR-0038: Run the official Omeka S on its MySQL code only

## Status

Proposed. Supersedes ADR-0037, which added this mode behind `?db=mysql`.

## Context

The playground built Omeka S from four branches of a fork that adds a native
SQLite platform: about 3,500 lines per branch, to be carried to every new Omeka
version. ADR-0037 added a second mode in which Omeka S keeps its own MySQL code
and [mysql-shim](https://github.com/erseco/mysql-shim) runs it on a SQLite file.

A second problem showed up while preparing this change. A saved site was tied to
the exact build of the bundle, so each deployment of the playground deleted the
database of every site made before it, with only a line in the log.

## Decision

- mysql-shim is the only database mode. `?db=` is ignored, so old links work.
- Bundles come from the official Omeka S: the release ZIP for 4.1.1, 4.2.1 and
  4.3.0, and the `develop` branch for develop. The PHP code of Omeka S is not
  changed. 4.1.1 and 4.2.1 lose the line that asks Google for fonts in three
  templates; 4.3.0 and develop have no such line.
- Omeka S asks for the extensions `pdo_mysql` and `fileinfo`, which php-wasm does
  not have. `config/local.config.php`, Omeka's own place for this, replaces the
  service `Omeka\Environment` with one that does not ask for these two.
- The adaptations of EasyAdmin's SQL to SQLite are removed.
- mysql-shim is pinned to the commit of a release. `SOURCE.json` in the bundle
  has the commit and a checksum, and a browser test compares them with the
  classes that PHP loaded.
  Since 0.2.0 it is GPL-2.0-or-later, like the WordPress translator that it
  includes; this repository and Omeka S are GPL-3.0.
- No saved site is deleted without a choice of the user:
  - A new build of the playground keeps the saved site. If it no longer has the
    Omeka version of the site, Omeka's own page offers to update the database.
  - The database of the native SQLite platform is converted when its tab is opened
    again: Omeka's own schema, the tables of the modules read from the old file,
    and every row, which SQLite then compares. It is built outside the saved
    files and copied at the end, so an interruption changes nothing. The old
    file stays.
  - If the conversion fails, the boot stops, says why, and leaves "Reset
    Playground" to the user.
  - A site of another Omeka S version than the one in the address is not opened,
    and the page says which one it needs. Before, it was deleted. The option
    `resetOnVersionMismatch` is gone.
  - Another blueprint in the same tab, "Apply & Reset" and "Reset Playground"
    still start a new site, as before.

## Consequences

- Omeka S and its modules run the same SQL as on a MySQL server, and a new Omeka
  version does not need a branch of the fork.
- A library must behave like MySQL. Its differences are in the
  [documentation of MySQL SQLite Bridge](https://github.com/erseco/mysql-sqlite-bridge/blob/main/docs/known-differences.md).
- Installing a new site takes about 0.2 s more, and a reload the same. A page takes
  5 ms more, and 40 to 60 ms more if it lists items: 110 ms and not 61 for the
  admin list. ADR-0037 measured 8–12% for a mix of 60 pages; that mix hid the
  difference of the lists.
- A search by a property takes 0.1 s instead of 0.9 s with 1,000 items, because
  the connection now keeps SQLite's statistics. All the numbers are in
  [performance](../../performance.md).
- Mapping works in part since mysql-shim 0.2.0: markers and shapes can be added,
  changed, read through the API and shown on maps. Since 0.4.0 of the library, which
  has `ST_Buffer()` and `ST_Intersects()`, so do the search around a place and copying
  coordinates in batch. The block of grouped maps still fails, because it asks for
  `ST_Collect()`. In DataTypeGeometry and Cartography, geometries can be drawn, changed
  and removed, and their searches fail: they need `ST_Distance_Sphere()`, `MBRContains()`
  and others that the library does not have.
- Going back to a playground from before this decision loses the converted sites:
  that version resets a tab that has the file of the other database mode.

## Alternatives considered

- **Keep both modes.** Everything has to be tested twice, and the fork branches
  stay, for a mode that is less faithful to production.
- **Build the fork without its SQLite code.** The rest of the fork's changes are
  not needed here.
- **Start old sites from scratch.** Simpler, but it deletes work of the user, and
  the conversion takes about a second.
- **Change the list of extensions in Omeka's code at build time**, as this
  decision did first. It was the only change of code left, and a patch to keep.
