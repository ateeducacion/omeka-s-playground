---
id: ADR-0039
title: "Run Omeka S CLI commands from a console, each in its own PHP runtime"
status: Proposed
date: 2026-12-31
deciders: [erseco]
related:
  issues: [276]
  adrs: [ADR-0038]
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Claude Code"
  model: "Claude Opus 5.6"
---

# ADR-0039: Run Omeka S CLI commands from a console, each in its own PHP runtime

## Status

Proposed.

## Context

Issue #276 asks for a console that runs
[Omeka-S-Cli](https://github.com/GhentCDH/Omeka-S-Cli) against the site that is
open in the tab. The CLI is a PHAR for the command line: it ends with `exit()`,
refuses a SAPI that is not `cli`, and some of its commands need MySQL, write
files or start another PHP process.

## Decision

- **An isolated runtime for each command.** The console uses the runtime of
  `src/runtime/cli-runtime.js`, which already ran the background jobs. It calls
  `php.cli()`, gets a copy of `/persist`, and is released when the command ends.
  A command that crashes does not touch the runtime of the site.
- **`/persist` is copied back only after a write command that exits with 0.** The
  callers of the spawn handler keep copying it always. Only the files that differ
  are written, because the journal saves again every written file.
- **Commands run in the request queue**, so that no page changes `/persist`
  between the two copies.
- **A closed catalogue.** `src/shared/cli-commands.js` classifies each command as
  read, write or blocked. The shell uses it for the suggestions and the worker
  enforces it: what is not listed does not run. `--base-path`, `-b` and a bare
  `--` are refused, and the worker adds its own base path last.
- **The PHAR is not in `ALLOWED_SCRIPT_PATHS`.** PHP code inside Omeka S cannot
  start it.
- **The PHAR is pinned and served from our origin.** `make prepare` downloads it
  and checks its SHA-256. The browser gets it with the first command.
- **`BOX_REQUIREMENT_CHECKER=0`.** The PHAR's own check asks for `pdo_mysql`, which
  php-wasm does not have. Omeka S connects through the bundled library (ADR-0038).
- **Commands and output stay in memory.** They can contain passwords, so they do
  not go to the runtime log, Sentry or browser storage.

## Consequences

- Measured in headless Chromium on a MacBook, local server, Omeka S 4.3.0, PHP 8.3
  and the demo content: 0.35 s for the first command, with its download of 3.9 MB,
  and 0.33 s for the next ones. `site:add` took 0.4 s and `module:search`, which
  asks a server, 1.4 to 1.7 s. An earlier test on another setup measured 1 to
  1.7 s for most commands: about 0.25 s to start WASM, 0.5 to 0.8 s to mount the
  core, 0.4 to 0.6 s of PHP and 10 ms to copy `/persist`.
- The time to copy `/persist` grows with the uploaded files.
- Pages wait while a command runs, and a running command cannot be cancelled.
- After 40 commands in a row, the renderer used about 1 GB and did not keep
  growing. A run without the explicit release gave similar numbers, so the
  browser also reclaims the memory by itself.
- The background jobs now also run on the core of the Omeka S version of the site.
  Before, they always mounted the default version.
- Commands that change modules, themes or files stay blocked until their result
  can be kept.

## Alternatives considered

- **`php.run()` with a wrapper**, as the `wp-cli` step of WordPress Playground
  does. The CLI rejects it, because the SAPI is not `cli`.
- **Run in the runtime of the site.** No copy of the data, but `exit()` or a crash
  would take the site down.
- **Keep one runtime warm.** Faster, but it holds at least 128 MB and has to be
  kept in step with the site. It can be added later.
- **More from the `@php-wasm` packages.** The console already uses `php.cli()`,
  `PHPResponse` and `php.exit()` of `@php-wasm/universal`. From the rest:
  - `splitShellCommand()` of `@php-wasm/util` drops empty arguments, so
    `site:update x --summary ""` would lose its value, and accepts quotes that are
    not closed.
  - `proxyFileSystem()` of `@php-wasm/universal` shares folders between two
    runtimes. It could replace the extraction of the core for each command. It
    was not tried: writes would reach the live site at once, so it does not fit
    `/persist`, where a failed command must change nothing.
  - `sandboxedSpawnHandlerFactory()` runs any PHP script, without the allowlist
    of this project, and `@php-wasm/cli-util` is for CLIs on Node.
- **A tab in the side panel.** Its 340 px are too narrow for the tables.
- **xterm.js.** A dependency for features that single commands do not use.
