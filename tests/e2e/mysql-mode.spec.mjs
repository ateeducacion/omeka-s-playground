import { expect, test } from "@playwright/test";

// Experimental MySQL-dialect database mode (`?db=mysql`, ADR-0037): Omeka runs
// its unmodified MySQL code path against the mysql-shim Doctrine driver, with
// the data in its own SQLite file. These flows go through the real admin UI in
// the nested runtime frame; the journal in IndexedDB shows which database file
// the scope actually holds.

test.describe.configure({ timeout: 300_000 });

const SQLITE_DB = "/persist/mutable/db/omeka.sqlite";
const MYSQL_DB = "/persist/mutable/db/omeka.mysql.sqlite";
// A title made of words no seeded item uses.
const ITEM_TITLE = "Zanzibar lighthouse survey";
const SEEDED_TITLE = "The Garden of Earthly Delights";

async function waitForRuntimeReady(page) {
  await expect(page.locator("#runtime-id-value")).not.toHaveText("-");
  await expect(page.locator("#address-input")).toBeEnabled();
  await expect(page.locator("#site-frame")).toHaveAttribute("src", /scope=/);
}

function remoteFrame(page) {
  return page.frameLocator("#site-frame").frameLocator("#remote-frame");
}

async function open(page, path) {
  await page.locator("#address-input").fill(path);
  await page.locator("#address-input").press("Enter");
}

async function expectInstalledDashboard(page) {
  await waitForRuntimeReady(page);
  await expect(remoteFrame(page).locator("h1")).toHaveText("Admin dashboard");
}

async function createItem(page, title) {
  const remote = remoteFrame(page);
  await open(page, "/admin/item/add");
  await remote
    .locator(
      '#properties [data-property-term="dcterms:title"] textarea.input-value',
    )
    .fill(title);
  await remote
    .locator(
      '#properties [data-property-term="dcterms:description"] textarea.input-value',
    )
    .fill("Notes on the keeper and the tide tables.");
  await remote.locator('button[name="add-item-submit"]').click();
  await expect(remote.locator(".messages")).toContainText(
    "Item successfully created",
  );
  await expect(remote.locator("h1")).toContainText(title);
}

// The admin search box runs Omeka's full-text search over the item list.
async function searchItems(page, query) {
  const remote = remoteFrame(page);
  await open(page, "/admin/item");
  // Every admin page has this search box, so wait for the unfiltered item list
  // itself: typing into the page being replaced would submit an empty query.
  await expect(remote.locator("body.items.browse")).toBeVisible();
  await expect(remote.locator("#fulltext-search")).toHaveValue("");
  await remote.locator("#fulltext-search").fill(query);
  await remote.locator("#search-submit").click();
  await expect(remote.locator("#fulltext-search")).toHaveValue(query);
  return remote.locator("#content");
}

async function expectItemFoundBy(page, query, title) {
  const results = await searchItems(page, query);
  await expect(
    results.getByRole("link", { name: title, exact: true }),
  ).toHaveCount(1);
  // only the match, not the whole list
  await expect(results).not.toContainText(SEEDED_TITLE);
}

// Database files written to the scope's persistence journal (IndexedDB).
function journaledDatabases(page) {
  return page.evaluate(async () => {
    const scope = new URL(
      document.querySelector("#site-frame").src,
    ).searchParams.get("scope");
    const name = `omeka-fs-journal:${scope}`;
    // Never create the database from here: the runtime owns its schema.
    const known = await indexedDB.databases();
    if (!known.some((entry) => entry.name === name)) {
      return [];
    }
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const ops = await new Promise((resolve, reject) => {
        const request = db
          .transaction("ops", "readonly")
          .objectStore("ops")
          .getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const paths = ops
        .filter((op) => op.operation === "WRITE")
        .map((op) => op.path)
        .filter((path) =>
          /^\/persist\/mutable\/db\/[^/]+\.sqlite$/u.test(path),
        );
      return [...new Set(paths)].sort();
    } finally {
      db.close();
    }
  });
}

test("installs Omeka on the MySQL dialect, creates and finds an item, and keeps it across a reload", async ({
  page,
}) => {
  await page.goto("/?db=mysql");
  await expectInstalledDashboard(page);

  const frame = page.locator("#site-frame");
  const log = page.locator("#log-panel");
  await expect(frame).toHaveAttribute("src", /[?&]db=mysql(&|$)/);
  await expect(log).toContainText("Database mode: mysql");
  // a fresh install through Omeka's own installer, with the blueprint content
  await expect(log).toContainText('Created site "Omeka S Playground Site"');
  await open(page, "/admin/item");
  await expect(
    remoteFrame(page).getByRole("link", { name: SEEDED_TITLE, exact: true }),
  ).toHaveCount(1);

  // Omeka itself sees a MySQL server: System information reads the server
  // and client versions and the SQL mode from the connection.
  await open(page, "/admin/system-info");
  const systemInfo = remoteFrame(page).locator("#content");
  await expect(systemInfo).toContainText("Server Version");
  await expect(systemInfo).toContainText("Client Version");
  await expect(systemInfo).toContainText("STRICT_TRANS_TABLES");
  await expect(systemInfo).not.toContainText("SQLite Version");

  await createItem(page, ITEM_TITLE);

  // Full-text search (MATCH ... AGAINST in Omeka's MySQL path): a word of the
  // title, any letter case, a word of the description, and a word nobody used.
  await expectItemFoundBy(page, "Zanzibar", ITEM_TITLE);
  await expectItemFoundBy(page, "LIGHTHOUSE", ITEM_TITLE);
  await expectItemFoundBy(page, "tide", ITEM_TITLE);
  const none = await searchItems(page, "xylophonist");
  await expect(none).toContainText("Omeka could not find any items.");

  // The data lives in the mode's own file; the SQLite-mode file never exists.
  await expect.poll(() => journaledDatabases(page)).toEqual([MYSQL_DB]);

  // Reload: same mode, same scope, no clean boot, no second install.
  await page.waitForTimeout(2500);
  await page.reload({ waitUntil: "commit" });
  await expectInstalledDashboard(page);
  await expect(frame).toHaveAttribute("src", /[?&]db=mysql(&|$)/);
  await expect(frame).not.toHaveAttribute("src", /clean=1/);
  await expect(log).toContainText("Bootstrap complete");
  await expect(log).not.toContainText("Created site");
  await expectItemFoundBy(page, "Zanzibar", ITEM_TITLE);
  await open(page, "/admin/item");
  await expect(
    remoteFrame(page).getByRole("link", { name: SEEDED_TITLE, exact: true }),
  ).toHaveCount(1);
});

test("switching the database mode in a tab boots a clean site in the new mode", async ({
  page,
}) => {
  const frame = page.locator("#site-frame");
  const log = page.locator("#log-panel");

  await page.goto("/?db=mysql");
  await expectInstalledDashboard(page);
  const scope = (await frame.getAttribute("src")).match(/scope=([^&]+)/)[1];
  await createItem(page, ITEM_TITLE);
  await expect.poll(() => journaledDatabases(page)).toEqual([MYSQL_DB]);
  await page.waitForTimeout(2500);

  // Without the flag: the default SQLite mode, on the same scope. The mode is
  // part of the source identity, so this is a clean boot and a new install.
  await page.goto("/");
  await expectInstalledDashboard(page);
  await expect(frame).toHaveAttribute("src", new RegExp(`scope=${scope}`));
  await expect(frame).toHaveAttribute("src", /clean=1/);
  await expect(frame).not.toHaveAttribute("src", /[?&]db=/);
  await expect(log).not.toContainText("Database mode: mysql");
  await expect(log).toContainText('Created site "Omeka S Playground Site"');
  await open(page, "/admin/item");
  const defaultItems = remoteFrame(page).locator("#content");
  await expect(
    defaultItems.getByRole("link", { name: SEEDED_TITLE, exact: true }),
  ).toHaveCount(1);
  await expect(defaultItems).not.toContainText(ITEM_TITLE);

  // The default mode works as before: create, full-text search, own DB file.
  await createItem(page, "Quokka census ledger");
  await expectItemFoundBy(page, "quokka", "Quokka census ledger");
  await expect.poll(() => journaledDatabases(page)).toEqual([SQLITE_DB]);
  await page.waitForTimeout(2500);

  // And back: clean again, nothing from either earlier site.
  await page.goto("/?db=mysql");
  await expectInstalledDashboard(page);
  await expect(frame).toHaveAttribute("src", new RegExp(`scope=${scope}`));
  await expect(frame).toHaveAttribute("src", /clean=1/);
  await expect(frame).toHaveAttribute("src", /[?&]db=mysql(&|$)/);
  await open(page, "/admin/item");
  const mysqlItems = remoteFrame(page).locator("#content");
  await expect(
    mysqlItems.getByRole("link", { name: SEEDED_TITLE, exact: true }),
  ).toHaveCount(1);
  await expect(mysqlItems).not.toContainText(ITEM_TITLE);
  await expect(mysqlItems).not.toContainText("Quokka census ledger");
  await expect.poll(() => journaledDatabases(page)).toEqual([MYSQL_DB]);
});

test("a scope reopened in the other mode without its session state is reset by the runtime", async ({
  page,
  context,
}) => {
  await page.goto("/?db=mysql");
  await expectInstalledDashboard(page);
  const scope = (await page.locator("#site-frame").getAttribute("src")).match(
    /scope=([^&]+)/,
  )[1];
  await createItem(page, ITEM_TITLE);
  await expect.poll(() => journaledDatabases(page)).toEqual([MYSQL_DB]);
  await page.waitForTimeout(2500);
  // One tab owns a scope at a time.
  await page.close();

  // A new tab has no sessionStorage, so the shell cannot see the mode change
  // and does not ask for a clean boot. The runtime finds the other mode's
  // database in the restored journal and resets the persisted state itself.
  const other = await context.newPage();
  await other.goto(`/?scope=${scope}`);
  await expectInstalledDashboard(other);
  const frame = other.locator("#site-frame");
  await expect(frame).toHaveAttribute("src", new RegExp(`scope=${scope}`));
  await expect(frame).not.toHaveAttribute("src", /clean=1/);
  const log = other.locator("#log-panel");
  await expect(log).toContainText("Database mode changed");
  await expect(log).toContainText('Created site "Omeka S Playground Site"');
  await open(other, "/admin/item");
  const items = remoteFrame(other).locator("#content");
  await expect(
    items.getByRole("link", { name: SEEDED_TITLE, exact: true }),
  ).toHaveCount(1);
  await expect(items).not.toContainText(ITEM_TITLE);
  await expect.poll(() => journaledDatabases(other)).toEqual([SQLITE_DB]);
});
