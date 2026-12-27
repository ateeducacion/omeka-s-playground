import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { zipSync } from "fflate";

// Which mysql-shim answers in `?db=mysql`, and whether a version that is not
// released yet works in the playground. The bundle has the library of
// MYSQL_SHIM_REF, or the pinned one without it (scripts/fetch-mysql-shim.sh):
//
//   MYSQL_SHIM_REF=<commit> make bundle
//   MYSQL_SHIM_REF=<commit> npx playwright test tests/e2e/mysql-shim-candidate.spec.mjs
//
// The MysqlShimProbe module ships probe.php, which runs statements on Omeka's
// own connection and tells which library that connection uses.
test.describe.configure({ timeout: 300_000 });

const repoPath = (path) =>
  fileURLToPath(new URL(`../../${path}`, import.meta.url));
const candidateRef = process.env.MYSQL_SHIM_REF || undefined;
const pinnedRef = readFileSync(
  repoPath("scripts/fetch-mysql-shim.sh"),
  "utf8",
).match(/^MYSQL_SHIM_PINNED_REF="([0-9a-f]{40})"$/mu)[1];
// One file for each worker: two of them must not write the same ZIP.
const zipPath = (info) =>
  `dist/e2e/MysqlShimProbe-${info.project.name}-${info.workerIndex}.zip`;

test.beforeAll(({ browserName: _ }, info) => {
  const files = ["Module.php", "probe.php", "config/module.ini"];
  mkdirSync(repoPath("dist/e2e"), { recursive: true });
  writeFileSync(
    repoPath(zipPath(info)),
    zipSync(
      Object.fromEntries(
        files.map((file) => [
          `MysqlShimProbe/${file}`,
          new Uint8Array(
            readFileSync(repoPath(`tests/e2e/fixtures/MysqlShimProbe/${file}`)),
          ),
        ]),
      ),
    ),
  );
});

async function waitForRuntimeReady(page) {
  await expect(page.locator("#runtime-id-value")).not.toHaveText("-");
  await expect(page.locator("#address-input")).toBeEnabled();
  await expect(page.locator("#site-frame")).toHaveAttribute("src", /scope=/);
}

function remoteFrame(page) {
  return page.frameLocator("#site-frame").frameLocator("#remote-frame");
}

// Ask for the pending writes, and wait until they are stored.
async function storeNow(page) {
  const log = page.locator("#log-panel");
  const stored = async () =>
    (await log.textContent()).split("Persistence journal flushed").length;
  const before = await stored();
  await page
    .locator("#site-frame")
    .evaluate((frame) =>
      frame.contentWindow.postMessage(
        { kind: "flush-persistence" },
        location.origin,
      ),
    );
  await expect.poll(stored).toBeGreaterThan(before);
}

async function open(page, path) {
  await page.locator("#address-input").fill(path);
  await page.locator("#address-input").press("Enter");
}

async function bootWithProbe(page, baseURL, mode) {
  const blueprint = {
    modules: [
      {
        name: "MysqlShimProbe",
        source: new URL(zipPath(test.info()), baseURL).href,
      },
    ],
    "x-playground": { landingPage: "/admin/module" },
  };
  const payload = Buffer.from(JSON.stringify(blueprint)).toString("base64url");
  await page.goto(`/?${mode}blueprint=${payload}`);
  await waitForRuntimeReady(page);
  await expect(remoteFrame(page).locator("body")).toContainText(
    "MySQL Shim Probe",
  );
}

// Fetch probe.php from inside remote.html, the frame the Service Worker
// controls, so the request reaches the PHP worker like any site request.
async function probe(page, statements = []) {
  const frame = page.frame({ url: /remote\.html/u });
  expect(frame, "remote.html frame").not.toBeNull();
  const text = await frame.evaluate(async (list) => {
    const inner = document.querySelector("#remote-frame");
    const scoped = new URL(inner.getAttribute("src"), window.location.href);
    const root = scoped.pathname.match(/^(.*\/playground\/[^/]+\/[^/]+)\//u);
    const query = new URLSearchParams({ statements: JSON.stringify(list) });
    const response = await fetch(
      `${root[1]}/modules/MysqlShimProbe/probe.php?${query}`,
      { cache: "no-store" },
    );
    return response.text();
  }, statements);
  return JSON.parse(text);
}

test("Omeka's connection runs on the mysql-shim that the bundle was built with", async ({
  page,
  baseURL,
}) => {
  await bootWithProbe(page, baseURL, "db=mysql&");
  const { driver, library, answers } = await probe(page, [
    "SELECT COUNT(*) FROM mysql_shim_probe",
  ]);
  expect(driver).toBe("MysqlShim\\Doctrine\\Dbal2\\Driver");
  expect(library.file).toBe("/www/omeka/mysql-shim/src/Engine.php");
  expect(library.source).toEqual({
    repository: "erseco/mysql-shim",
    ref: candidateRef ?? pinnedRef,
    sha256: library.sha256,
  });
  expect(library.statements).toBeGreaterThan(0);
  // the rows that the module stored when it was installed
  expect(answers).toEqual([[[3]]]);
});

test("the default database mode does not use mysql-shim", async ({
  page,
  baseURL,
}) => {
  await bootWithProbe(page, baseURL, "");
  const { driver, library, answers } = await probe(page, [
    "SELECT COUNT(*) FROM mysql_shim_probe",
  ]);
  expect(driver).toBe("Omeka\\Db\\Driver\\SqliteDriver");
  expect(library).toBeNull();
  expect(answers).toEqual([[[3]]]);
});

test.describe("what the candidate changes", () => {
  test.skip(!candidateRef, "needs a bundle built with MYSQL_SHIM_REF");

  test("statements give what MySQL 8.4 gives", async ({ page, baseURL }) => {
    await bootWithProbe(page, baseURL, "db=mysql&");
    const cases = [
      // assignments, from left to right
      ["UPDATE mysql_shim_probe SET price = 7, ratio = price WHERE id = 1", 1],
      ["SELECT ratio FROM mysql_shim_probe WHERE id = 1", [[7]]],
      ["UPDATE mysql_shim_probe SET price = 2.5, ratio = 2.5 WHERE id = 1", 1],
      // DECIMAL rounds a tie away from zero, and DOUBLE to the even number
      [
        "SELECT ROUND(price), ROUND(ratio) FROM mysql_shim_probe ORDER BY id",
        [
          [3, 2],
          [4, 4],
          [5, 4],
        ],
      ],
      ["SELECT 5.5 % 2", [[1.5]]],
      // texts, without minding the accents: rows, totals and order
      [
        "SELECT p.label FROM mysql_shim_probe p WHERE p.label LIKE '%album%'",
        [["Álbum"]],
      ],
      [
        "SELECT COUNT(*) FROM (SELECT 1 AS one FROM mysql_shim_probe p WHERE p.label LIKE '%album%' GROUP BY p.id) t",
        [[1]],
      ],
      [
        "SELECT p.label AS label_0 FROM mysql_shim_probe p ORDER BY p.label ASC, p.id ASC",
        [["Álbum"], ["beta"], ["zebra"]],
      ],
      // the description of a table, before and after it changes
      ["SHOW COLUMNS FROM mysql_shim_probe LIKE 'extra'", []],
      ["ALTER TABLE mysql_shim_probe ADD COLUMN extra INT NULL", 0],
      [
        "SHOW COLUMNS FROM mysql_shim_probe LIKE 'extra'",
        [["extra", "int", "YES", "", null, ""]],
      ],
      // error numbers
      ["UPDATE mysql_shim_probe SET nothing = 1", { error: 1054 }],
      ["SELECT 1 UNION SELECT 1, 2", { error: 1222 }],
      ["SELECT (SELECT 1, 2)", { error: 1241 }],
    ];
    const { answers } = await probe(
      page,
      cases.map(([sql]) => sql),
    );
    // Each statement next to its answer, so that a failure names it.
    expect(cases.map(([sql], i) => [sql, answers[i]])).toEqual(cases);
  });

  test("items in several languages are stored, found without accents, sorted and kept", async ({
    page,
    baseURL,
  }) => {
    await bootWithProbe(page, baseURL, "db=mysql&");
    const remote = remoteFrame(page);
    const items = [
      ["Zanja", "es"],
      ["Canción del mar", "es"],
      ["cancion popular", "es"],
      ["Álbum", "es"],
      ["Ελληνική γλώσσα", "el"],
      ["العربية 🌋", "ar"],
    ];
    for (const [title, language] of items) {
      await open(page, "/admin/item/add");
      const field = remote.locator(
        '#properties [data-property-term="dcterms:title"]',
      );
      await field.locator("textarea.input-value").fill(title);
      // Enter: at this width the text covers part of the link.
      await field.locator("a.value-language").press("Enter");
      await field.locator("input.value-language").fill(language);
      await remote.locator('button[name="add-item-submit"]').click();
      await expect(remote.locator("h1")).toContainText(title);
    }

    const stored =
      "SELECT v.value, v.lang, r.title FROM value v JOIN resource r ON r.id = v.resource_id WHERE v.lang IS NOT NULL ORDER BY v.id";
    const expected = [items.map(([title, lang]) => [title, lang, title])];
    expect((await probe(page, [stored])).answers).toEqual(expected);

    // Omeka counts the matches with one statement and reads them with another.
    const expectItems = async (path, titles) => {
      await open(page, path);
      await expect(remote.locator(".resource-name")).toHaveText(titles);
      await expect(remote.locator(".row-count").first()).toHaveText(
        `1–${titles.length} of ${titles.length}`,
      );
    };
    const byTitle = (text) =>
      `/admin/item?property[0][property]=1&property[0][type]=in&property[0][text]=${text}&sort_by=id&sort_order=asc`;
    const songs = ["Canción del mar", "cancion popular"];
    await expectItems(byTitle("cancion"), songs);
    await expectItems(byTitle("Canción"), songs);
    await expectItems("/admin/item?sort_by=title&sort_order=asc", [
      "Álbum",
      "Canción del mar",
      "cancion popular",
      "Zanja",
      "Ελληνική γλώσσα",
      "العربية 🌋",
    ]);

    // The same scope again.
    await storeNow(page);
    await page.reload({ waitUntil: "commit" });
    await waitForRuntimeReady(page);
    await expect(remote.locator("body")).toContainText("MySQL Shim Probe");
    expect((await probe(page, [stored])).answers).toEqual(expected);
    await expectItems(byTitle("cancion"), songs);
  });
});
