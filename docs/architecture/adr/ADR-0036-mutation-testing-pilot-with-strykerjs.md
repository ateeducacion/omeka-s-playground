---
id: ADR-0036
title: "Mutation testing pilot with StrykerJS on src/shared, run by hand"
status: Proposed
date: 2026-12-09
deciders: [erseco]
related:
  issues: []
  prs: [274]
  adrs: []
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Claude Code"
  model: "Claude Opus 5.5"
---

# ADR-0036: Mutation testing pilot with StrykerJS on src/shared, run by hand

## Status

Proposed. Same decision as moodle-playground ADR-0053
(ateeducacion/moodle-playground#446), applied to this repository.

## Context

Line coverage says a line ran during a test, not that a test checks its
result. Mutation testing does: it makes small changes to the source (negate a
condition, drop a statement, change an operator) and reruns the tests; a change
no test notices ("surviving mutant") is code the suite executes without
checking.

`src/shared/**` holds the logic the rest of the runtime trusts: blueprint
normalization and imports (`blueprint.js`, `blueprint-imports.js`,
`blueprint-schema.js`), URL rewriting under subpaths (`html-url-rewrite.js`,
`paths.js`), version selection, protocol and monitoring. It is pure, branchy
code that unit tests reach without a browser.

## Problem

Should this repository adopt mutation testing, with which tool, over which code,
and how often should it run?

## Decision drivers

- Keep `node:test`; no test rewrite.
- Find unchecked branches in the shared logic.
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
  (<https://github.com/stryker-mutator/stryker-js/blob/master/docs/tap-runner.md>).
- moodle-playground ADR-0053: the first full run there (6,738 mutants) found
  real gaps, such as blueprint constants that could be dropped unnoticed and a
  missing cross-origin check on root deployments, fixed with tests in
  ateeducacion/moodle-playground#447 and #448.
- First full run here (14 files in `src/shared/**`, 10-core laptop, 9 runner
  processes): 3,424 mutants, mutation score 80.78 % (2,711 killed, 55 timeouts,
  625 survived, 33 without coverage), 2.50 test files rerun per mutant on
  average, 17 min 33 s. Setup check on `paths.js` alone: 34 s. Lowest scores:
  `github.js` 59.0 %, `omeka-catalog.js` 68.9 %, `html-url-rewrite.js` 70.1 %.
- Sampled survivors: `parseGitHubArchiveUrl` had no positive test for
  `github.com/<owner>/<repo>/archive/refs/...` URLs, so every condition of that
  branch could change unnoticed; `resolveCatalogRelease` never saw a catalog key
  that differs from its `dirname`; and every replacement in `escapeHtml` of
  `html-url-rewrite.js` survived. `rewriteHtmlDocument` uses it to re-encode a
  decoded URL before putting it back between quotes, which is what stops a
  value with an encoded quote from closing the attribute (reflected XSS); no
  test checked that output.

## Decision

We will pilot StrykerJS with the `tap` runner (`@stryker-mutator/core` and
`@stryker-mutator/tap-runner` as dev dependencies), configured in
`stryker.config.json` to mutate `src/shared/**` only. It runs by hand through
`make test-mutation` / `npm run test:mutation`, incrementally, with no score
threshold (`thresholds.break: null`). It is not part of CI.

`tests/dev-server-routes.test.mjs` is excluded from the Stryker test files: it
depends on the local `curl` (it fails on some machines on `main` too) and does
not cover `src/shared`.

## Consequences

### Positive

- Surviving mutants point at specific unchecked branches, fixed with targeted
  assertions.
- Later runs are short: only code and tests that changed are retested.

### Negative

- A larger dev-dependency tree (Stryker brings Babel for instrumentation).
- The first full run takes minutes, and the tap runner names the test file that
  killed a mutant, not the test.

### Neutral

- `reports/` and `.stryker-tmp/` are git-ignored.

## Risks

- Equivalent mutants and log strings survive without meaning a real gap: triage
  survivors per module instead of chasing a score.
- Timing-dependent tests can time out under load and show as `Timeout`.

## Validation

The pilot pays off if triaging one module's survivors leads to new assertions or
fixes. Revisit if full runs stop fitting a manual workflow (then a scheduled job
with the incremental file cached), if survivors are mostly equivalent mutants
(drop it), or if the tap runner limits triage (Option 2).

## Follow-up work

- Triage the survivors of the first run, starting with the lowest-scoring files.

## References

- StrykerJS: <https://stryker-mutator.io/docs/stryker-js/introduction/>
- Tap runner: <https://github.com/stryker-mutator/stryker-js/blob/master/docs/tap-runner.md>
- Incremental mode: <https://github.com/stryker-mutator/stryker-js/blob/master/docs/incremental.md>
- moodle-playground ADR-0053 and PRs #446, #447, #448
