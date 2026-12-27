import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { zipSync } from "fflate";

// The MysqlShimProbe module (tests/e2e/fixtures): it creates a table, and its
// probe.php runs statements on Omeka's own connection and tells which library
// that connection uses.

export const repoPath = (path) =>
  fileURLToPath(new URL(`../../../${path}`, import.meta.url));
// One file for each worker: two of them must not write the same ZIP.
const zipPath = (info) =>
  `dist/e2e/MysqlShimProbe-${info.project.name}-${info.workerIndex}.zip`;

export function packProbeModule(info) {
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
}

export async function waitForRuntimeReady(page) {
  await expect(page.locator("#runtime-id-value")).not.toHaveText("-");
  await expect(page.locator("#address-input")).toBeEnabled();
  await expect(page.locator("#site-frame")).toHaveAttribute("src", /scope=/);
}

export function remoteFrame(page) {
  return page.frameLocator("#site-frame").frameLocator("#remote-frame");
}

// Ask for the pending writes, and wait until they are stored.
export async function storeNow(page) {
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

export async function open(page, path) {
  await page.locator("#address-input").fill(path);
  await page.locator("#address-input").press("Enter");
}

export async function bootWithProbe(page, baseURL, query = "") {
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
  await page.goto(`/?${query}blueprint=${payload}`);
  await waitForRuntimeReady(page);
  await expect(remoteFrame(page).locator("body")).toContainText(
    "MySQL Shim Probe",
  );
}

// Fetch probe.php from inside remote.html, the frame the Service Worker
// controls, so the request reaches the PHP worker like any site request.
export async function probe(page, statements = []) {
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
