#!/usr/bin/env node

// Compare running playgrounds in a real browser. See docs/performance.md.
//
//   node tests/benchmark/run.mjs [options] <label>=<URL> [<label>=<URL> ...]
//
//   --boots=10      cold boots (new browser profile) and warm boots (reload)
//   --pages=30      times that each page is requested
//   --times=10      times that each operation runs
//   --items=1000    items that the site gets first; a list runs every size
//   --skip=<regexp> pages and operations to leave out
//   --browser=chromium|firefox|webkit
//   --out=<file>    the raw numbers in JSON
//
// The playgrounds take turns in each round, in a different order each time, so
// that a busy or hot computer does not favour one of them.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { chromium, firefox, webkit } from "@playwright/test";
import { zipSync } from "fflate";

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    boots: { type: "string", default: "10" },
    pages: { type: "string", default: "30" },
    times: { type: "string", default: "10" },
    items: { type: "string", default: "1000" },
    skip: { type: "string", default: "^$" },
    browser: { type: "string", default: "chromium" },
    out: { type: "string" },
  },
});
const playgrounds = positionals.map((entry) => {
  const at = entry.indexOf("=");
  return { label: entry.slice(0, at), url: entry.slice(at + 1) };
});
const browser = await { chromium, firefox, webkit }[options.browser].launch();
const results = { version: browser.version(), measures: {}, answers: {} };

const PAGES = [
  "/admin",
  "/admin/item",
  "/admin/item?sort_by=title&sort_order=asc&page=3",
  "/admin/item?fulltext_search=harbour",
  "/admin/system-info",
  "/s/playground/item",
  "/api/items?per_page=25",
  "/api/items?property[0][property]=1&property[0][type]=in&property[0][text]=harbour",
];
// Reads first: every playground answers them with the same data.
const OPERATIONS = [
  "list by date",
  "list by title",
  "list by title, page 5",
  "full-text search",
  "property contains",
  "three filters",
  "item create",
  "item update",
  "item partial update",
  "media create",
  "item delete",
  "batch create 20",
  "batch update 20",
  "batch delete 20",
  "item set create",
  "template create",
  "vocabulary import",
  "schema change",
];

const wanted = (name) => !new RegExp(options.skip, "u").test(name);
const pages = PAGES.filter(wanted);
const operations = OPERATIONS.filter(wanted);

function record(measure, label, ...ms) {
  results.measures[measure] ??= {};
  results.measures[measure][label] ??= [];
  results.measures[measure][label].push(...ms);
}

// Rotate and flip, so that no playground always follows the same one.
function turn(round) {
  const list = playgrounds.map(
    (_, i) => playgrounds[(i + round) % playgrounds.length],
  );
  return round % 2 ? list.reverse() : list;
}

const shown = (page) =>
  page
    .frameLocator("#site-frame")
    .frameLocator("#remote-frame")
    .locator("h1", { hasText: "Admin dashboard" })
    .waitFor({ timeout: 120_000 });

// When a step of the boot happened, from the log of the shell. Playwright looks
// into the frames only every half a second, which is too coarse for a boot.
async function stepTime(page, text) {
  const lines = (await page.locator("#log-panel").innerText()).split("\n");
  return Date.parse(lines.findLast((line) => line.includes(text)).slice(1, 25));
}

async function boots() {
  for (let round = 0; round < Number(options.boots); round += 1) {
    for (const { label, url } of turn(round)) {
      const context = await browser.newContext();
      const page = await context.newPage();
      let start = Date.now();
      await page.goto(url);
      await shown(page);
      const ready = await stepTime(page, "Bootstrap complete");
      record("cold boot", label, ready - start);
      record(
        "installation and content",
        label,
        ready - (await stepTime(page, "Running automatic Omeka installer")),
      );
      // Past the debounced write of the journal.
      await page.waitForTimeout(2500);
      start = Date.now();
      await page.reload({ waitUntil: "commit" });
      await shown(page);
      record(
        "warm boot",
        label,
        (await stepTime(page, "Bootstrap complete")) - start,
      );
      await context.close();
    }
  }
}

function blueprint(url) {
  const name = "PlaygroundBench";
  const files = ["Module.php", "bench.php", "config/module.ini"];
  const zip = zipSync(
    Object.fromEntries(
      files.map((file) => [
        `${name}/${file}`,
        new Uint8Array(
          readFileSync(new URL(`./${name}/${file}`, import.meta.url)),
        ),
      ]),
    ),
  );
  return {
    modules: [
      {
        name,
        source: new URL("/dist/benchmark.zip", url).href,
        state: "activate",
      },
    ],
    site: { title: "Playground", slug: "playground" },
    zip,
  };
}

async function openSite({ url }) {
  const page = await (await browser.newContext()).newPage();
  const { zip, ...document } = blueprint(url);
  await page
    .context()
    .route("**/dist/benchmark.zip", (route) =>
      route.fulfill({ body: Buffer.from(zip), contentType: "application/zip" }),
    );
  const address = new URL(url);
  address.searchParams.set(
    "blueprint",
    Buffer.from(JSON.stringify(document)).toString("base64url"),
  );
  await page.goto(address.href);
  await shown(page);
  // Requests go through the Service Worker to PHP, like those of the site.
  const request = (path) =>
    page.frame({ url: /remote\.html/u }).evaluate(async (path) => {
      const src = document.querySelector("#remote-frame").getAttribute("src");
      const root = new URL(src, location.href).pathname.match(
        /^.*\/playground\/[^/]+\/[^/]+/u,
      )[0];
      const start = performance.now();
      const response = await fetch(root + path, { cache: "no-store" });
      const text = await response.text();
      const ms = performance.now() - start;
      if (!response.ok)
        throw new Error(`${response.status} ${path} ${text.slice(0, 300)}`);
      return { ms, text };
    }, path);
  return { page, request };
}

async function requests(size) {
  const sites = new Map();
  for (const playground of playgrounds) {
    sites.set(playground.label, await openSite(playground));
  }
  const run = async (label, op, times) => {
    const query = new URLSearchParams({ op, times, items: size });
    const { ms, text } = await sites
      .get(label)
      .request(`/modules/PlaygroundBench/bench.php?${query}`);
    return { ms, ...JSON.parse(text), total: ms };
  };
  const name = (text) => `${text} (${size} items)`;
  for (const { label } of playgrounds) {
    record(name("seed"), label, (await run(label, "seed", 1)).total);
    for (const path of pages) await sites.get(label).request(path);
  }
  for (let round = 0; round < Number(options.pages); round += 1) {
    for (const { label } of turn(round)) {
      for (const path of pages) {
        const { ms } = await sites.get(label).request(path);
        record(name(path), label, ms);
      }
    }
  }
  for (const [i, op] of operations.entries()) {
    for (const { label } of turn(i)) {
      // The first run loads classes and fills caches.
      const { ms, answer, peak, statements } = await run(
        label,
        op,
        Number(options.times) + 1,
      );
      record(name(op), label, ...ms.slice(1));
      results.answers[name(op)] ??= {};
      results.answers[name(op)][label] = { answer, peak, statements };
    }
  }
  for (const { page } of sites.values()) await page.context().close();
}

const sorted = (list) => [...list].sort((a, b) => a - b);
const quantile = (list, q) =>
  sorted(list)[Math.min(list.length - 1, Math.ceil(q * list.length) - 1)];
const median = (list) =>
  (quantile(list, 0.5) + sorted(list)[Math.floor(list.length / 2)]) / 2;

if (Number(options.boots)) await boots();
for (const size of options.items.split(",").filter(Boolean))
  await requests(size);
await browser.close();

if (options.out) {
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, JSON.stringify(results));
}
const labels = playgrounds.map(({ label }) => label);
console.log(
  `${options.browser} ${results.version}, ${process.platform} ${process.arch}`,
);
console.log(`Median ms (p95) and difference with ${labels[0]}\n`);
console.log(
  `| | ${labels.join(" | ")} |\n|---|${"---:|".repeat(labels.length)}`,
);
for (const [measure, byLabel] of Object.entries(results.measures)) {
  const base = median(byLabel[labels[0]]);
  const cells = labels.map((label, i) => {
    const ms = median(byLabel[label]);
    const difference = i
      ? `, ${ms < base ? "" : "+"}${Math.round((ms / base - 1) * 100)}%`
      : "";
    return `${ms.toFixed(ms < 100 ? 1 : 0)} (${quantile(byLabel[label], 0.95).toFixed(0)})${difference}`;
  });
  console.log(`| ${measure} | ${cells.join(" | ")} |`);
}
for (const [measure, byLabel] of Object.entries(results.answers)) {
  const answers = new Set(
    Object.values(byLabel).map(({ answer }) => JSON.stringify(answer)),
  );
  if (answers.size > 1)
    console.log(`\nNot the same answer: ${measure}`, JSON.stringify(byLabel));
}
