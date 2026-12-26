import { expect, test } from "@playwright/test";

// Omeka runs its own MySQL code against the mysql-shim Doctrine driver, with
// the data in a SQLite file (ADR-0038). These flows go through the real admin UI
// in the nested runtime frame; the journal in IndexedDB shows which database
// file the scope actually holds.

test.describe.configure({ timeout: 300_000 });

const LEGACY_DB = "/persist/mutable/db/omeka.sqlite";
const DB = "/persist/mutable/db/omeka.mysql.sqlite";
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

test("installs Omeka on its MySQL code, creates and finds an item, and keeps it across a reload", async ({
  page,
}) => {
  await page.goto("/");
  await expectInstalledDashboard(page);

  const log = page.locator("#log-panel");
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

  await expect.poll(() => journaledDatabases(page)).toEqual([DB]);

  // Reload: same scope, no clean boot, no second install.
  await page.waitForTimeout(2500);
  await page.reload({ waitUntil: "commit" });
  await expectInstalledDashboard(page);
  await expect(page.locator("#site-frame")).not.toHaveAttribute(
    "src",
    /clean=1/,
  );
  await expect(log).toContainText("Bootstrap complete");
  await expect(log).not.toContainText("Created site");
  await expectItemFoundBy(page, "Zanzibar", ITEM_TITLE);
  await open(page, "/admin/item");
  await expect(
    remoteFrame(page).getByRole("link", { name: SEEDED_TITLE, exact: true }),
  ).toHaveCount(1);
});

test("a site saved on the native SQLite platform starts clean", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await expectInstalledDashboard(page);
  const scope = (await page.locator("#site-frame").getAttribute("src")).match(
    /scope=([^&]+)/,
  )[1];
  await createItem(page, ITEM_TITLE);
  await expect.poll(() => journaledDatabases(page)).toEqual([DB]);
  await page.waitForTimeout(2500);
  // One tab owns a scope at a time.
  await page.close();

  // Give the saved database the name it had before ADR-0038.
  const other = await context.newPage();
  await other.goto("/playground.config.json");
  await other.evaluate(
    async ({ name, from, to }) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const transaction = db.transaction("ops", "readwrite");
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
        const cursor = transaction.objectStore("ops").openCursor();
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (!entry) return;
          if (entry.value.path === from) {
            entry.update({ ...entry.value, path: to });
          }
          entry.continue();
        };
      });
      db.close();
    },
    { name: `omeka-fs-journal:${scope}`, from: DB, to: LEGACY_DB },
  );

  await other.goto(`/?scope=${scope}`);
  await expectInstalledDashboard(other);
  const log = other.locator("#log-panel");
  await expect(log).toContainText("earlier database format");
  await expect(log).toContainText('Created site "Omeka S Playground Site"');
  await open(other, "/admin/item");
  const items = remoteFrame(other).locator("#content");
  await expect(
    items.getByRole("link", { name: SEEDED_TITLE, exact: true }),
  ).toHaveCount(1);
  await expect(items).not.toContainText(ITEM_TITLE);
  await expect.poll(() => journaledDatabases(other)).toEqual([DB]);
});
