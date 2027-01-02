import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import {
  bootWithProbe,
  open,
  packProbeModule,
  probe,
  remoteFrame,
  repoPath,
  storeNow,
  waitForRuntimeReady,
} from "./helpers/probe.mjs";

// Which library answers, and what it answers. The bundle has the npm package
// @erseco/mysql-sqlite-bridge. To try a version of it before its release:
//
//   MYSQL_SQLITE_BRIDGE_DIR=<checkout> make bundle
//   MYSQL_SQLITE_BRIDGE_DIR=<checkout> npx playwright test tests/e2e/mysql-shim.spec.mjs
test.describe.configure({ timeout: 300_000 });

const lock = JSON.parse(readFileSync(repoPath("package-lock.json"), "utf8"));
const expectedVersion = process.env.MYSQL_SQLITE_BRIDGE_DIR
  ? "local"
  : lock.packages["node_modules/@erseco/mysql-sqlite-bridge"].version;
test.beforeAll(({ browserName: _ }, info) => packProbeModule(info));

test("Omeka's connection runs on the library that the bundle was built with", async ({
  page,
  baseURL,
}) => {
  await bootWithProbe(page, baseURL);
  const { driver, library, answers } = await probe(page, [
    "SELECT COUNT(*) FROM mysql_shim_probe",
  ]);
  expect(driver).toBe("MysqlSqliteBridge\\Doctrine\\Dbal2\\Driver");
  expect(library.file).toBe("/www/omeka/mysql-shim/src/Engine.php");
  expect(library.source).toEqual({
    package: "@erseco/mysql-sqlite-bridge",
    version: expectedVersion,
    sha256: library.sha256,
  });
  expect(library.statements).toBeGreaterThan(0);
  // the rows that the module stored when it was installed
  expect(answers).toEqual([[[3]]]);
});

test("statements give what MySQL 8.4 gives", async ({ page, baseURL }) => {
  await bootWithProbe(page, baseURL);
  const cases = [
    // assignments, from left to right
    ["UPDATE mysql_shim_probe SET price = 7, ratio = price WHERE id = 1", 1],
    ["SELECT ratio FROM mysql_shim_probe WHERE id = 1", [[7]]],
    ["UPDATE mysql_shim_probe SET price = 2.5, ratio = 2.5 WHERE id = 1", 1],
    // DECIMAL rounds a tie away from zero, and DOUBLE to the even number
    [
      "SELECT ROUND(price), ROUND(ratio) FROM mysql_shim_probe ORDER BY id",
      [
        // PDO returns the DECIMAL as a string even with no fractional digits.
        ["3", 2],
        ["4", 4],
        ["5", 4],
      ],
    ],
    ["SELECT 5.5 % 2", [["1.5"]]],
    // The centre of a group of markers in Mapping.
    [
      "SELECT ST_AsText(ST_Centroid(ST_ConvexHull(ST_Collect(Point(id, property_id))))) FROM mysql_shim_probe",
      [["POINT(2 1)"]],
    ],
    // Equality must work without LIKE or an explicit COLLATE.
    ["SELECT label FROM mysql_shim_probe WHERE label = 'album'", [["Álbum"]]],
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
    ["UPDATE mysql_shim_probe SET label = 'album' WHERE id = 3", 1],
    ["SELECT COUNT(DISTINCT label) FROM mysql_shim_probe", [[2]]],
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
  await bootWithProbe(page, baseURL);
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
