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
Its measurements and known limits still apply.

## Decision

- mysql-shim is the only database mode. `?db=` is ignored.
- Bundles come from the official Omeka S: the release ZIP for 4.1.1, 4.2.1 and
  4.3.0, and the `develop` branch for develop.
- One line of Omeka S is changed at build time: the list of required PHP
  extensions, because php-wasm has neither `pdo_mysql` nor `fileinfo`. The build
  fails if that line is not found exactly once.
- The adaptations of EasyAdmin's SQL to SQLite are removed.
- A site saved on the native SQLite platform cannot be converted: the runtime
  detects its database and starts clean.

## Consequences

- Omeka S and its modules run the same SQL as on a MySQL server, and a new Omeka
  version does not need a branch of the fork.
- Measured in ADR-0037: boot takes about 0.5 s longer and requests 8–12% longer
  than on the native SQLite platform.
- Modules that use MySQL's spatial functions (Mapping, DataTypeGeometry,
  Cartography) do not work, as before.
- Saved sites are lost once, as with any change of the bundle version.

## Alternatives considered

- **Keep both modes.** Everything has to be tested twice, and the fork branches
  stay, for a mode that is less faithful to production.
- **Build the fork without its SQLite code.** The rest of the fork's changes are
  not needed here.
