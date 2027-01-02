import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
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

// Sites saved before ADR-0038, on the native SQLite platform of a fork.
// native-sqlite-site.sqlite.gz is the database of such a site, made in a browser
// with the playground of commit 7df7e8f: the MysqlShimProbe module, three items
// and a user, all added by hand in the admin pages.
test.describe.configure({ timeout: 300_000 });
test.beforeAll(({ browserName: _ }, info) => packProbeModule(info));

const LEGACY_DB = "/persist/mutable/db/omeka.sqlite";
const DB = "/persist/mutable/db/omeka.mysql.sqlite";
const TITLES = ["Canción del niño en Málaga 🌋", "Ελληνική γλώσσα", "العربية"];
const legacyDatabase = gunzipSync(
  readFileSync(repoPath("tests/e2e/fixtures/native-sqlite-site.sqlite.gz")),
);

// Save files as the journal of a scope that no tab has open.
async function saveSite(page, scope, files) {
  await page.goto("/playground.config.json");
  await page.evaluate(
    async ({ scope, files }) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(`omeka-fs-journal:${scope}`, 1);
        request.onupgradeneeded = () =>
          request.result.createObjectStore("ops", { autoIncrement: true });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const transaction = db.transaction("ops", "readwrite");
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
        const ops = transaction.objectStore("ops");
        for (const path of [
          "/persist/mutable",
          "/persist/mutable/config",
          "/persist/mutable/db",
        ]) {
          ops.add({ operation: "CREATE", path, nodeType: "directory" });
        }
        for (const [path, base64] of files) {
          ops.add({
            operation: "WRITE",
            path,
            nodeType: "file",
            data: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
          });
        }
      });
      db.close();
    },
    {
      scope,
      files: Object.entries(files).map(([path, data]) => [
        path,
        Buffer.from(data).toString("base64"),
      ]),
    },
  );
}

// Database files of the scope's journal, with a checksum of their contents, or
// with their id if they are saved in blocks.
function savedDatabases(page, scope) {
  return page.evaluate(async (scope) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(`omeka-fs-journal:${scope}`);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const ops = await new Promise((resolve, reject) => {
      const request = db.transaction("ops").objectStore("ops").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    const files = {};
    for (const { operation, path, data, blocksId } of ops) {
      if (operation === "WRITE" && blocksId) {
        files[path] = blocksId;
      } else if (operation === "WRITE" && path.endsWith(".sqlite")) {
        const hash = await crypto.subtle.digest("SHA-256", data);
        files[path] = [...new Uint8Array(hash)]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
      }
    }
    return files;
  }, scope);
}

async function expectItems(page, path, titles) {
  await open(page, path);
  await expect(remoteFrame(page).locator(".resource-name")).toHaveText(titles);
}

test("a site saved on the native SQLite platform is converted, and its old database kept", async ({
  page,
  baseURL,
}) => {
  await saveSite(page, "legacy-site", { [LEGACY_DB]: legacyDatabase });
  const legacyChecksum = (await savedDatabases(page, "legacy-site"))[LEGACY_DB];

  // A link of the time when there were two modes: the parameter does nothing.
  await bootWithProbe(page, baseURL, "db=sqlite&scope=legacy-site&");
  const log = page.locator("#log-panel");
  await expect(log).toContainText("Converted the database of a site");
  await expect(log).not.toContainText("Created site");

  await expectItems(page, "/admin/item?sort_by=id&sort_order=asc", TITLES);
  await expectItems(page, "/admin/item?fulltext_search=pingüino", [TITLES[0]]);
  const { driver, answers } = await probe(page, [
    "SELECT name, role FROM user WHERE email = 'editor@example.com' AND name = 'editora nunez'",
    "SELECT label, price, ratio FROM mysql_shim_probe ORDER BY id",
    // the table of the module kept its index and its foreign key
    "SELECT INDEX_NAME, COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_NAME = 'mysql_shim_probe' AND INDEX_NAME = 'label'",
    "INSERT INTO mysql_shim_probe (property_id, label, price, ratio) VALUES (999999, 'x', 1, 1)",
  ]);
  expect(driver).toBe("MysqlSqliteBridge\\Doctrine\\Dbal2\\Driver");
  expect(answers).toEqual([
    [["Editora Núñez", "editor"]],
    [
      ["zebra", "2.50", 2.5],
      ["Álbum", "3.50", 3.5],
      ["beta", "4.50", 4.5],
    ],
    [["label", "label"]],
    { error: 1452 },
  ]);

  await storeNow(page);
  const saved = await savedDatabases(page, "legacy-site");
  expect(Object.keys(saved).sort()).toEqual([DB, LEGACY_DB]);
  expect(saved[LEGACY_DB]).toBe(legacyChecksum);

  // The next visit uses the converted database.
  await page.reload({ waitUntil: "commit" });
  await waitForRuntimeReady(page);
  await expect(log).toContainText("Bootstrap complete");
  await expect(log).not.toContainText("Converted the database");
  await expectItems(page, "/admin/item?sort_by=id&sort_order=asc", TITLES);
});

// The fork did not look at the length of a text, and the library does.
test("a text longer than its column is converted whole", async ({
  page,
  baseURL,
}, info) => {
  const path = info.outputPath("long-text.sqlite");
  writeFileSync(path, legacyDatabase);
  const legacy = new DatabaseSync(path);
  legacy.exec(
    "UPDATE user SET name = printf('%.191c', 'x') WHERE email = 'editor@example.com'",
  );
  legacy.close();
  await saveSite(page, "long-text", { [LEGACY_DB]: readFileSync(path) });

  await bootWithProbe(page, baseURL, "scope=long-text&");
  await expect(page.locator("#log-panel")).toContainText(
    "Converted the database of a site",
  );
  const { answers } = await probe(page, [
    "SELECT CHAR_LENGTH(name) FROM user WHERE email = 'editor@example.com'",
    // what is written from now on has to fit
    "UPDATE user SET name = REPEAT('y', 191) WHERE email = 'editor@example.com'",
  ]);
  expect(answers).toEqual([[[191]], { error: 1406 }]);
});

test("a saved site that cannot be converted stays as it is until the user resets it", async ({
  page,
}) => {
  const damaged = Buffer.from(legacyDatabase);
  damaged.fill(7, 20_000, 90_000);
  await saveSite(page, "damaged-site", { [LEGACY_DB]: damaged });
  const before = await savedDatabases(page, "damaged-site");

  const log = page.locator("#log-panel");
  const reset = page.locator("#reset-button");
  for (let visit = 0; visit < 2; visit += 1) {
    await page.goto("/?scope=damaged-site", { waitUntil: "commit" });
    await expect(log).toContainText("could not be converted");
    await expect(remoteFrame(page).locator("body")).toContainText(
      'use "Reset Playground"',
    );
    await expect(log).toContainText("Failed to capture PHP info");
    await expect(reset).toBeEnabled();
  }
  expect(await savedDatabases(page, "damaged-site")).toEqual(before);

  if (!(await reset.isVisible())) {
    await page.locator("#panel-toggle-button").click();
    await page.locator("#info-tab").click();
  }
  await reset.click();
  await expect(log).toContainText("Bootstrap complete");
  await expect(remoteFrame(page).locator("h1")).toHaveText("Admin dashboard");
});

test("a saved site of another Omeka version is not touched", async ({
  page,
}) => {
  await saveSite(page, "other-version", {
    [DB]: "a database",
    "/persist/mutable/config/playground-state.json": JSON.stringify({
      manifest: { runtimeId: "php83-omeka421" },
    }),
  });
  const before = await savedDatabases(page, "other-version");
  await page.goto("/?scope=other-version&omeka=4.3.0");
  await expect(remoteFrame(page).locator("body")).toContainText(
    "a site made with Omeka S 4.2.1, and this address asks for 4.3.0",
  );
  await expect(page.locator("#log-panel")).toContainText(
    "Failed to capture PHP info",
  );
  expect(await savedDatabases(page, "other-version")).toEqual(before);
});
