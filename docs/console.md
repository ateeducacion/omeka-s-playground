# Omeka S CLI console

The **Console** button of the toolbar (or Ctrl + backtick) opens a console below
the site. It runs [Omeka-S-Cli](https://github.com/GhentCDH/Omeka-S-Cli) 1.0.1
against the Omeka S instance that is open in the tab.

```text
core:status
site:list
site:add "My site"
```

- `help` lists all commands, and `<command> --help` shows the arguments of one.
- Ctrl + backtick works while the focus is outside the page of the site.
- Enter runs, Tab completes the suggestion, the arrows move through the
  suggestions or the history, and Escape closes the suggestions.
- Commands marked "changes the site" keep their changes only if they exit with 0.
  If one changed something, the page of the site is reloaded, unless another page
  or a form is already waiting for its turn.
- There is no shell: quotes and backslash work, but `|`, `;`, `>` and `$()` are
  plain text.
- The history and the output are kept in memory only, and a reload deletes them.

## Limits

- The CLI needs PHP 8.2 or newer. Omeka S 4.1.1 and 4.2.1 can also run on
  PHP 8.1, and there the console only explains this.
- Some commands are blocked and say why: those that need a MySQL server, that
  change Omeka S, its modules or its themes, or that work with files.
  `module:download`, for example, would report success, and the module would be
  lost, because the copy that the command works on is discarded.
- A running command cannot be cancelled. Only the first download can.
- `module:list`, `module:search`, `theme:search` and `vocabulary:search` ask
  servers on the internet, so they are slower and need a connection.

## How it works

| Part | File |
| --- | --- |
| Interface | `src/shell/cli-console.js`, `src/styles/console.css` |
| Commands, and the parser of the typed line | `src/shared/cli-commands.js` |
| Queue, download and result | `runCli()` in `php-worker.js` |
| PHP runtime of each command | `src/runtime/cli-runtime.js` |
| Download of the PHAR at build time | `scripts/fetch-omeka-s-cli.mjs` |

The shell sends `run-cli` with an ID through `remote.html` to the PHP worker. The
worker answers on the shell channel with `cli-progress` during the first download
and once with `cli-result`. It checks every command against the catalogue, waits
for its turn in the request queue, and runs it in a PHP runtime of its own on a
copy of `/persist`. The reasons are in ADR-0039
(`docs/architecture/adr/ADR-0039-omeka-s-cli-console.md`).

`make prepare` downloads the PHAR to `assets/cli/` and checks its SHA-256. The
worker checks it again: some hosts answer a missing file with a page and status
200.

### Take a new version of the CLI

1. Change `CLI_VERSION` and `CLI_PHAR_SHA256` in `src/shared/cli-commands.js`,
   and run `make prepare`.
2. Compare `php assets/cli/omeka-s-cli-<version>.phar` with `CLI_COMMANDS`. A new
   command does not run until it is listed. Run it once before listing it, and
   check that it does not write outside `/persist` or start another process.

### Tests

```bash
node --test tests/cli-commands.test.mjs tests/cli-console.test.mjs \
  tests/cli-runtime.test.mjs tests/fetch-omeka-s-cli.test.mjs
npx playwright test tests/e2e/console.spec.mjs
```
