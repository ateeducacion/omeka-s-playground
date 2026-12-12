---
id: ADR-0036
title: "Mutation testing with StrykerJS across shared, runtime and request entry points"
status: Proposed
date: 2026-12-09
deciders: [erseco]
reviewers: []
related:
  issues: []
  prs: [274, 275]
  adrs: []
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Claude Code"
  model: "Claude Opus 5.5"
---

# ADR-0036: Mutation testing with StrykerJS across shared, runtime and request entry points

## Status

Proposed. Same decision as moodle-playground ADR-0053
(ateeducacion/moodle-playground#446), extended from the `src/shared` pilot to
the runtime persistence/recovery modules and the two request entry points.

## Context

Line coverage says a line ran during a test, not that a test checks its result.
Mutation testing does: it makes small changes to the source (negate a condition,
drop a statement, change an operator) and reruns the tests; a change no test
notices ("surviving mutant") is code the suite executes without checking.

`src/shared/**` holds blueprint normalization and imports, URL rewriting under
subpaths, version selection, protocol and monitoring. The runtime adds the
journal, crash recovery, PHP request adaptation, OPcache policy and the
spawn-handler allowlist. `sw.js` and `php-worker.js` turn all of that into the
request path the browser actually uses. These are pure, branchy modules that
unit tests reach without a browser, and mistakes there are security-sensitive
(URL scoping, command allowlisting, persistence prefix matching, request replay).

## Problem

Should this repository adopt mutation testing, with which tool, over which code,
and how often should it run?

## Decision drivers

- Keep `node:test`; no test rewrite.
- Find unchecked branches in the logic the runtime trusts.
- Do not slow down PRs or make CI flaky.
- One maintained dev dependency at most.

## Options considered

### Option 1: StrykerJS with the `tap` test runner

The tap runner runs any file that prints TAP, including the built-in Node.js
test runner, so the current tests run unchanged. Coverage is per test file, so
each mutant only reruns the files that execute it; incremental mode reuses
earlier results. A whole test file counts as one test, each file runs in its own
process, and mutants that only run at module load go undetected.

### Option 2: StrykerJS after moving the tests to Vitest or Mocha

Finer reporting and faster runs, at the cost of porting every test file before
the tool has proven useful here.

### Option 3: No mutation testing

Free, but leaves "executed but never checked" code invisible.

## Evidence

- StrykerJS tap runner docs: supports the Node.js test runner; a test is a test
  file; each file runs in a separate process
  (<https://stryker-mutator.github.io/stryker-js/tap-runner.html>).
- moodle-playground ADR-0053 and ateeducacion/nextcloud-playground PR #172 found
  real gaps in blueprint defaults, persistence prefix matching, cache policy,
  worker error pages and HTML entity decoding.
- The pilot on this repository (`src/shared/**`, PR #274) measured 3,424
  mutants: 81.30 % mutation score after the follow-up test pass. Lowest files:
  `github.js`, `omeka-catalog.js`, `html-url-rewrite.js`.
- Extending the scope to the runtime and request entry points added 2,147
  mutants. Final full-scope run: 5,571 mutants, 4,581 killed, 72 timeouts, 869
  survived, 49 without coverage, 0 instrumentation errors. Mutation score
  83.52 % (84.26 % covered), 22 min 11 s on a 10-core laptop with 9 runners.
  An immediate unchanged incremental run reused all results in 21 s.

## Decision

Adopt StrykerJS with the `tap` runner (`@stryker-mutator/core` and
`@stryker-mutator/tap-runner` as dev dependencies), configured in
`stryker.config.json` to mutate:

```text
src/shared/**/*.js
src/shell/blueprint-editor-core.js
src/runtime/fs-persistence.js
src/runtime/crash-recovery.js
src/runtime/php-compat.js
src/runtime/manifest.js
src/runtime/opcache.js
src/runtime/networking.js
src/runtime/spawn-handler.js
sw.js
php-worker.js
```

It runs by hand through `make test-mutation` / `npm run test:mutation`,
incrementally, with no score threshold (`thresholds.break: null`). It is not
part of CI.

`bootstrap.js`, `addons.js`, the PHP loader/VFS, DOM-heavy shell orchestration,
generated bundles, downloaded Omeka core, vendor code and browser E2E tests stay
out of the mutation scope. Their unit tests continue to run normally.
`tests/dev-server-routes.test.mjs` is excluded from the Stryker test files: it
depends on the local `curl` (it fails on some machines on `main` too) and does
not cover the mutated modules.

## Consequences

### Positive

- Surviving mutants point at specific unchecked branches, fixed with targeted
  assertions.
- Later runs are short: only code and tests that changed are retested (21 s for
  an unchanged full-scope report).

### Negative

- A larger dev-dependency tree (Stryker brings Babel for instrumentation).
- The first full-scope run takes about 22 minutes on a 10-core laptop; the tap
  runner names the test file that killed a mutant, not the test.

### Neutral

- `reports/`, `.stryker-tmp/` and `stryker.log` are git-ignored.
- The ADR/skill documentation lives outside the installed skill directories.

## Risks

- Equivalent mutants and log strings survive without meaning a real gap: triage
  survivors per module instead of chasing a score.
- Timing-dependent tests can time out under load and show as `Timeout`.

## Validation

The pilot paid off: triaging survivors produced real assertions for GitHub
archive URLs, catalog keys, HTML-entity re-encoding, journal prefix boundaries,
byte budgets, snapshot restoration and worker progress/error pages, and found a
production bug (below). Revisit if full runs stop fitting a manual workflow, if
survivors are mostly equivalent mutants, or if the tap runner limits triage.

## Follow-up work

- Triage the remaining `blueprint.js`/`blueprint-imports.js` survivors (the
  largest group) and extend the mutation scope to `bootstrap.js`/`addons.js`
  only if it becomes practical.
- Consider a scheduled job with a cached incremental file; keep it out of
  required checks.
- Keep this ADR and `docs/mutation-testing.md` in sync with the measured scores.

## References

- StrykerJS: <https://stryker-mutator.io/docs/stryker-js/introduction/>
- Tap runner: <https://stryker-mutator.io/docs/stryker-js/tap-runner/>
- Incremental mode: <https://stryker-mutator.io/docs/stryker-js/incremental/>
- moodle-playground ADR-0053 and PRs #446, #447, #448, #450
- ateeducacion/nextcloud-playground PR #172
