# Performance of the database

Omeka S runs its MySQL code on SQLite through mysql-shim ([ADR-0038](architecture/adr/ADR-0038-mysql-only-on-official-omeka-s.md)). This page compares it with the native SQLite platform that the playground had before, in a real browser.

- **Installing a new site takes about 0.2 s more**, of a start of 2.4 to 2.9 s. Reloading a saved one takes the same.
- **A page takes 5 ms more, and 40 to 60 ms more if it lists items**: each item needs a statement that has to be translated.
- **Searching by a property is almost eight times faster** than before, with 1,000 items, because SQLite now has statistics about its tables.
- **Changing data takes two to three times as long**, but one change is still a few milliseconds.

## In the browser

Omeka S 4.3.0 on PHP 8.3 with OPcache, 1,000 items with three values each. Median, in milliseconds, and the difference with native SQLite. "Before #19" is the commit of mysql-shim just before its [faster parsing](https://github.com/erseco/mysql-shim/pull/19), and "now" is 0.2.0 with the statistics.

| | Native SQLite | 0.1.1 | Before #19 | 0.2.0 | Now |
|---|--:|--:|--:|--:|--:|
| Install a new site, with its content | 706 | 968 (+37%) | 954 (+35%) | 988 (+40%) | 843 (+19%) |
| Dashboard | 36 | 41 (+15%) | 42 (+16%) | 40 (+13%) | 40 (+12%) |
| System information | 29 | 35 (+19%) | 36 (+21%) | 34 (+17%) | 34 (+16%) |
| Public list of items | 34 | 41 (+19%) | 40 (+18%) | 39 (+15%) | 40 (+16%) |
| Admin list of items | 61 | 167 (+176%) | 144 (+138%) | 107 (+76%) | 110 (+82%) |
| The same, sorted by title, page 3 | 60 | 167 (+180%) | 145 (+142%) | 109 (+82%) | 110 (+85%) |
| The same, with a full-text search | 61 | 174 (+186%) | 153 (+151%) | 117 (+92%) | 119 (+95%) |
| REST, 25 items | 66 | 185 (+180%) | 161 (+144%) | 119 (+79%) | 103 (+55%) |
| REST, filtered by a property | 870 | 1,011 (+16%) | 992 (+14%) | 972 (+12%) | 113 (−87%) |

The times of a page are close to each other: 95% of the requests took less than 80 ms for the dashboard, the system information and the public list, and less than 225 ms for the lists of the admin and of REST without a filter.

Operations through Omeka's API, inside one request, in milliseconds:

| | Native SQLite | 0.1.1 | Before #19 | 0.2.0 | Now |
|---|--:|--:|--:|--:|--:|
| Create an item | 1.6 | 5.5 | 3.7 | 3.3 | 3.0 |
| Update an item | 0.9 | 4.2 | 2.8 | 2.7 | 2.5 |
| Delete an item | 0.9 | 2.3 | 1.6 | 1.8 | 1.7 |
| Create 20 items at once | 12 | 60 | 37 | 32 | 32 |
| Update 20 items at once | 12 | 60 | 39 | 33 | 34 |
| Delete 20 items at once | 15 | 36 | 27 | 29 | 28 |
| Create a media (HTML) | 5.6 | 12 | 9.8 | 9.4 | 6.3 |
| Create an item set | 1.2 | 4.1 | 2.7 | 2.4 | 2.1 |
| Create a resource template | 1.6 | 5.3 | 3.0 | 3.1 | 3.0 |
| Import a vocabulary of 50 properties | 3.9 | 8.8 | 6.0 | 6.8 | 5.8 |
| Create, change and drop a table | 1.7 | 7.3 | 7.7 | 6.7 | 6.6 |
| Search three properties | 273 | 284 | 292 | 287 | 8.4 |
| Full-text search | 0.6 | 23 | 22 | 24 | 23 |

With **10,000 items**, full-text search takes 0.3 to 0.4 s, because PHP reads every text. The old platform took 5 ms, but it looked for the whole phrase and found nothing where MySQL finds 6,665 items. PHP uses up to 63 MB in that search, and 17 before.

### Memory and size

| | Native SQLite | mysql-shim 0.1.1 | mysql-shim 0.2.0 |
|---|--:|--:|--:|
| Bundle to download | 10.03 MB | 9.96 MB | 9.98 MB |
| Bundle unpacked | 93.5 MB | 92.9 MB | 93.0 MB |
| WebAssembly memory of PHP after the boot | 64 MB | 77 MB | 77 MB |
| and after 40 pages | 92 MB | 92 MB | 92 MB |
| Peak of PHP in one request, 1,000 items | 16–18 MB | 22–24 MB | 20–24 MB |
| Database of a new site with six items | 0.51 MB | 0.75 MB | 0.75 MB |
| Database with 10,000 items | 9.1 MB | | 11.0 MB |

## Where the time goes

The library passes to SQLite what SQLite reads like MySQL, and translates the rest. In the 8,452 statements of a session of Omeka S, 1,401 are translated: 17% of the statements and 41% of the time.

The same statements without a browser, median of the total:

| | 0.1.1 | Before faster parsing | With it ([#19](https://github.com/erseco/mysql-shim/pull/19)) | 0.2.0 |
|---|--:|--:|--:|--:|
| PHP 8.3 CLI, processor time, 10 rounds | 4.6 s | 4.1 s | 2.2 s (−45%) | 2.7 s |
| PHP-WASM 8.3 in Node, 5 rounds | 16.6 s | 14.9 s | 10.9 s (−27%) | 10.6 s |

In the browser, #19 makes the pages with a list 26% faster (144 and 107 ms for the list of items), and the others the same. **A page is much more than SQL**, so it gains less than the library alone.

Most of what is left in a list of items is one statement, sent once for each item, with a `CONCAT()` that is always translated: 33 of the 41 ms of SQL of a page of 25 items, natively. [mysql-shim#27](https://github.com/erseco/mysql-shim/pull/27) sends it directly to SQLite: with it the list of items took 92 ms instead of 108, and 59 on the native platform.

## Statistics

The search by a property joins `resource` with `value`. Without statistics, SQLite looks the values up by their property and not by their resource, once for each item: 18 s with 10,000 items, natively, and 24 ms with them. `PRAGMA optimize`, in the `database.ini` that the runtime writes, updates them when a connection opens. Natively, it takes up to half a millisecond when there is nothing to do, and 80 ms after adding 10,000 items.

## Repeat it

Build each version in its own copy of the repository, serve them on different ports, and compare them:

```bash
node tests/benchmark/run.mjs --items=1000 --out=results.json \
  before=http://127.0.0.1:8091/ after=http://127.0.0.1:8092/
```

`run.mjs` opens the playgrounds in turns and in a different order each round, repeats each measure, leaves out the first one, and says when two of them do not give the same answer. It prints the 95th percentile too. Its options are at the top of the file. It installs `tests/benchmark/PlaygroundBench`, a module that runs the operations.

Measured on 2026-12-27: Apple M5 with 10 cores and 24 GB, macOS 26.4, Chromium 161 without a window, Playwright 1.66, PHP 8.3.37 in WebAssembly, on a computer that was almost idle. 10 starts, 30 requests of each page and 10 repetitions of each operation. The rows about memory, 10,000 items and the library alone come from other runs of the same day. The native platform is commit `7df7e8f`, with the fork at `97e03da`. The answers were the same except the order of texts and the full-text search, where the old platform was not like MySQL.
