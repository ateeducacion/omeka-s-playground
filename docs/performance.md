# Performance of the database

Omeka S runs its MySQL code on SQLite through mysql-shim ([ADR-0038](architecture/adr/ADR-0038-mysql-only-on-official-omeka-s.md)). This page compares it with the native SQLite platform that the playground had before, in a real browser.

- **Starting a new site takes 0.6 s more** (15%). Reloading a saved one takes the same.
- **Admin pages take from the same time to 80 ms more.** A page is slower when it lists items: each one needs a statement that has to be translated.
- **Searching by a property is seven times faster** than before, with 1,000 items, because SQLite now has statistics about its tables.
- **Changing data takes two to four times as long**, but one change is still a few milliseconds.

## In the browser

Omeka S 4.3.0 on PHP 8.3 with OPcache, 1,000 items with three values each. Median, in milliseconds, and the difference with native SQLite.

| | Native SQLite | mysql-shim 0.1.1 | mysql-shim 0.2.0 | 0.2.0 with statistics (now) |
|---|--:|--:|--:|--:|
| New site, to the dashboard | 3,909 | 4,561 (+17%) | 4,457 (+14%) | 4,509 (+15%) |
| of which installation and content | 1,372 | 2,101 (+53%) | 2,129 (+55%) | 1,992 (+45%) |
| Reload | 2,869 | 2,873 (0%) | 2,861 (0%) | 2,656 (−7%) |
| Dashboard | 70 | 88 | 72 | 90 |
| System information | 51 | 55 | 71 | 53 |
| Public list of items | 61 | 61 | 79 | 59 |
| Admin list of items | 127 | 263 (+108%) | 160 (+26%) | 199 (+57%) |
| The same, sorted by title, page 3 | 123 | 273 (+122%) | 183 (+49%) | 180 (+46%) |
| The same, with a full-text search | 115 | 289 (+151%) | 220 (+91%) | 196 (+71%) |
| REST, 25 items | 108 | 321 (+199%) | 246 (+129%) | 180 (+67%) |
| REST, filtered by a property | 1,557 | 1,864 (+20%) | 1,747 (+12%) | **207 (−87%)** |

In the rows without a percentage the difference is smaller than the noise. The middle half of the times of a page spreads over 20 to 190 ms, so do not read much into differences of less than about 40 ms, such as the ones between the last two columns in the lists.

Operations through Omeka's API, inside one request:

| | Native SQLite | mysql-shim 0.1.1 | mysql-shim 0.2.0 | 0.2.0 with statistics (now) |
|---|--:|--:|--:|--:|
| Create an item | 2.6 | 8.4 | 4.5 | 6.8 |
| Update an item | 1.6 | 6.8 | 3.8 | 4.0 |
| Delete an item | 1.9 | 5.4 | 2.7 | 2.8 |
| Create 20 items at once | 21 | 96 | 59 | 90 |
| Update 20 items at once | 24 | 93 | 64 | 44 |
| Delete 20 items at once | 22 | 105 | 87 | 45 |
| Create a media (HTML) | 11 | 22 | 17 | 11 |
| Create an item set | 1.7 | 5.3 | 4.5 | 3.0 |
| Create a resource template | 1.9 | 6.5 | 3.7 | 3.7 |
| Import a vocabulary of 50 properties | 4.0 | 13 | 11 | 8.1 |
| Create, change and drop a table | 2.1 | 9.2 | 9.7 | 9.3 |
| Search three properties | 470 | 453 | 800 | **14** |
| Full-text search | 0.5 | 26 | 27 | 24 |

With **10,000 items**, the lists take the same as above. Full-text search takes 0.25 to 0.4 s, because PHP reads every text; the old platform took 6 ms, but it looked for the whole phrase and found nothing where MySQL finds 6,665 items. PHP uses up to 63 MB in that search, and 17 before.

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

In the browser, the version before #19 and 0.2.0 were compared in another run: the pages with a list took about 30% less (307 and 205 ms for the list of items), and the start did not change in a way that could be measured. **A page is much more than SQL**, so it gains less than the library alone.

Most of what is left in a list of items is one statement, sent once for each item, with a `CONCAT()` that is always translated: 33 of the 41 ms of SQL of a page of 25 items, natively.

## Statistics

The search by a property joins `resource` with `value`. Without statistics, SQLite looks the values up by their property and not by their resource, once for each item: 18 s with 10,000 items, natively, and 24 ms with them. `PRAGMA optimize`, in the `database.ini` that the runtime writes, updates them when a connection opens. Natively, it takes up to half a millisecond when there is nothing to do, and 80 ms after adding 10,000 items.

## Repeat it

Build each version in its own copy of the repository, serve them on different ports, and compare them:

```bash
node tests/benchmark/run.mjs --items=1000 --out=results.json \
  before=http://127.0.0.1:8091/ after=http://127.0.0.1:8092/
```

`run.mjs` opens the playgrounds in turns and in a different order each round, repeats each measure, leaves out the first one, and says when two of them do not give the same answer. It prints the 95th percentile too. Its options are at the top of the file. It installs `tests/benchmark/PlaygroundBench`, a module that runs the operations.

Measured on 2026-12-27: Apple M5 with 10 cores and 24 GB, macOS 26.4, Chromium 161 without a window, Playwright 1.66, PHP 8.3.37 in WebAssembly, with other programs using about three cores. 10 starts, 20 requests of each page and 10 repetitions of each operation. The native platform is commit `7df7e8f`, with the fork at `97e03da`. The answers were the same except the order of texts and the full-text search, where the old platform was not like MySQL.
