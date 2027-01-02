import { expect, test } from "@playwright/test";

const app = (page) =>
  page.frameLocator("#site-frame").frameLocator("#remote-frame");

async function openConsole(page, url = "/") {
  await page.goto(url);
  await page.locator("#console-toggle-button").click();
  await expect(page.locator("#console-input")).toBeEnabled({
    timeout: 120_000,
  });
}

// Type a command and return the locator of its finished result.
async function run(page, command) {
  const count = await page.locator(".console__entry").count();
  await page.locator("#console-input").fill(command);
  await page.locator("#console-input").press("Enter");
  const entry = page.locator(".console__entry").nth(count);
  await expect(entry.locator(".console__status")).not.toHaveText("running…");
  return entry;
}

test("runs commands against the open site and keeps what they change", async ({
  page,
}) => {
  await openConsole(page);

  const status = await run(page, "core:status");
  await expect(status).toContainText("exit 0");
  await expect(status.locator("pre")).toHaveText("installed");

  const list = await run(page, "omeka-s-cli site:list");
  await expect(list).toContainText("Found 1 site(s).");
  await expect(list.locator("pre")).toContainText("Omeka S Playground Site");

  const unknown = await run(page, "nope:nope");
  await expect(unknown.locator(".console__status")).toContainText("exit 127");

  // A failed write says so and leaves the site as it was.
  await expect(await run(page, "site:delete nope")).toHaveClass(/is-error/);

  await page.locator("#address-input").fill("/admin/site");
  await page.locator("#address-input").press("Enter");
  await expect(
    app(page).getByRole("link", { name: "Omeka S Playground Site" }).first(),
  ).toBeVisible();
  const added = await run(page, 'site:add "Console test"');
  await expect(added).toContainText("exit 0");
  await expect(added).toContainText("The page above was reloaded.");
  const link = app(page).getByRole("link", { name: "Console test" }).first();
  await expect(link).toBeVisible();
  // It exits with 0 as well, but changes nothing.
  await expect(await run(page, "site:add --help")).not.toContainText(
    "The page above was reloaded.",
  );

  // A page on its way is not lost. Either of the two can reach the worker first,
  // and if it is the page, that page is the one reloaded.
  await page.locator("#console-input").fill('site:add "Second test"');
  await page.evaluate(() => {
    const site = document.querySelector("#site-frame").contentDocument;
    const { contentDocument } = site.querySelector("#remote-frame");
    document.querySelector("#console-run").click();
    contentDocument.querySelector('a[href$="/admin/item"]').click();
  });
  const second = page.locator(".console__entry").last();
  await expect(second).toContainText("exit 0");
  await expect(
    app(page).getByRole("heading", { name: "Items", level: 1 }),
  ).toBeVisible();
  await expect(page.locator("#address-input")).toHaveValue(/\/admin\/item/);
  await page.locator("#address-input").fill("/admin/site");
  await page.locator("#address-input").press("Enter");
  await expect(
    app(page).getByRole("link", { name: "Second test" }).first(),
  ).toBeVisible();

  // Wait past the debounced journal flush, as the other persistence tests do.
  await page.waitForTimeout(2500);
  await page.reload({ waitUntil: "commit" });
  // The buttons work once the shell has started, not when they are painted.
  await expect(page.locator("#runtime-id-value")).not.toHaveText("-");
  await page.locator("#console-toggle-button").click();
  await expect(page.locator("#console-input")).toBeEnabled({
    timeout: 120_000,
  });
  await expect(link).toBeVisible();
  // Commands and output live in memory only.
  await expect(page.locator(".console__entry")).toHaveCount(0);
  await expect((await run(page, "site:list")).locator("pre")).toContainText(
    "Console test",
  );
});

test("downloads the CLI once, with the first command that needs it", async ({
  browserName,
  page,
}) => {
  test.skip(
    browserName !== "chromium",
    "Playwright only intercepts requests that pass through a Service Worker in Chromium.",
  );
  const downloads = [];
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.context().route("**/assets/cli/*.phar", async (route) => {
    downloads.push(route.request().url());
    if (downloads.length === 1) {
      await held;
    }
    await route.continue().catch(() => {});
  });
  await openConsole(page);
  await expect(await run(page, "db:clear")).toContainText("not run");
  await run(page, "help");
  expect(downloads).toHaveLength(0);

  // Cancel the first download; the next command starts another one.
  await page.locator("#console-input").fill("core:version");
  await page.locator("#console-run").click();
  await expect(page.locator("#console [role=progressbar]")).toBeVisible();
  // The progress appears before the request starts.
  await expect.poll(() => downloads.length).toBe(1);
  await page.locator("#console-run", { hasText: "Cancel" }).click();
  await expect(page.locator(".console__entry").last()).toContainText(
    "Cancelled.",
  );
  release();

  await expect(await run(page, "core:version")).toContainText("exit 0");
  await expect(await run(page, "core:version")).toContainText("exit 0");
  expect(downloads).toHaveLength(2);
});

test("leaves room for the site and works next to the side panel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await openConsole(page);
  const height = async (selector) =>
    (await page.locator(selector).boundingBox()).height;
  expect(await height("#site-frame")).toBeGreaterThan(150);
  await page.locator("#console-expand").click();
  expect(await height("#site-frame")).toBeGreaterThan(120);
  expect(await height("#console")).toBeCloseTo((500 - 54) * 0.7, 0);

  await page.locator("#panel-toggle-button").click();
  await page.locator("#logs-tab").click();
  await expect(page.locator("#log-panel")).toBeVisible();
  await expect(page.locator("#console-input")).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#panel-toggle-button").click();
  await expect(page.locator("#console")).toBeHidden();
  await page.locator("#console-toggle-button").click();
  expect(await page.locator("#console").boundingBox()).toEqual({
    x: 0,
    y: 54,
    width: 390,
    height: 790,
  });
});

test("explains that PHP 8.1 is too old", async ({ page }) => {
  await page.goto("/?php=8.1&omeka=4.2.1");
  await page.locator("#console-toggle-button").click();
  await expect(page.locator("#console-unsupported")).toContainText(
    "This site runs PHP 8.1.",
  );
  await page.locator("#console-php-settings").click();
  await expect(page.locator("#info-php-version")).toBeFocused();
});
