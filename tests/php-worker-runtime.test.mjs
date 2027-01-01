import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFakeRawPhp } from "./helpers/fake-php.mjs";

// Drives php-worker.js through its real message protocol. The WASM runtime,
// Omeka bootstrap and CLI runtime are doubles (globalThis.__workerStub); the
// worker's own queueing, crash recovery and snapshot logic run for real.
const phar = new TextEncoder().encode("phar bytes");
const pharSha256 = createHash("sha256").update(phar).digest("hex");
const cliCommandsUrl = new URL(
  "../src/shared/cli-commands.js",
  import.meta.url,
);
const stubs = {
  "./src/shared/cli-commands.js": `
    export * from "${cliCommandsUrl}";
    export const CLI_PHAR_SHA256 = "${pharSha256}";`,
  "./src/runtime/bootstrap.js": `
    export const bootstrapOmeka = (o) => globalThis.__workerStub.bootstrapOmeka(o);
    export const startCoreArchivePrefetch = (o) => globalThis.__workerStub.startCoreArchivePrefetch(o);`,
  "./src/runtime/php-loader.js":
    "export const createPhpRuntime = (...a) => globalThis.__workerStub.createPhpRuntime(...a);",
  "./src/runtime/cli-runtime.js":
    "export const executeCliCommandInRuntime = (o) => globalThis.__workerStub.executeCli(o);",
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ? new URL(context.parentURL).pathname : "";
    if (parent.endsWith("/php-worker.js") && stubs[specifier]) {
      return {
        url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const DB_PATH = "/persist/mutable/db/omeka.mysql.sqlite";
const shell = [];
const workerMessages = [];
const bridgeOut = [];
let bridge = null;
const closedChannels = [];
const originals = {};

class FakeBroadcastChannel extends EventTarget {
  constructor(name) {
    super();
    this.name = name;
    if (name.startsWith("omeka-playground-php:")) {
      bridge = this;
    }
  }
  postMessage(message) {
    if (this.name.startsWith("omeka-playground-php:")) {
      if (this.failNext) {
        this.failNext -= 1;
        throw new Error("bridge closed");
      }
      bridgeOut.push(message);
    } else {
      shell.push({ channel: this.name, ...message });
    }
  }
  close() {
    closedChannels.push(this.name);
  }
}

// Per-runtime behavior; tests mutate it between requests.
const behavior = {
  request: async () => new Response("page", { status: 200 }),
  serveStatic: () => null,
  bootstrap: async ({ publish }) => {
    publish("installing", 0.5);
    publish("still installing", 0.3);
    return { readyPath: "/admin/dashboard" };
  },
  dbBytes: "SQLite format 3",
};
const runtimes = [];
// The `clean` flag of every bootstrap, in order.
const cleanBoots = [];

function createRuntime(runtime, options) {
  const raw = createFakeRawPhp();
  if (behavior.dbBytes) {
    raw.FS.mkdirTree("/persist/mutable/db");
    raw.writeFile(DB_PATH, behavior.dbBytes);
  }
  const php = {
    runtime,
    options,
    raw,
    refreshed: false,
    flushes: [],
    async refresh() {
      this.refreshed = true;
    },
    request: (request) => behavior.request(request, php),
    serveStatic: (pathname) => behavior.serveStatic(pathname, php),
    async flushPersistence(opts) {
      php.flushes.push(opts);
      if (behavior.flushError) throw behavior.flushError;
      return { enabled: false };
    },
    run: (code) => behavior.run(code),
    get _php() {
      return behavior.noRawPhp ? null : raw;
    },
  };
  runtimes.push(php);
  return php;
}

async function settle(predicate, label) {
  for (let i = 0; i < 500; i += 1) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

let nextId = 0;
async function send(request, extra = {}) {
  const id = `req-${(nextId += 1)}`;
  bridge.dispatchEvent(
    new MessageEvent("message", {
      data: { kind: "http-request", id, request, ...extra },
    }),
  );
  const message = await settle(
    () => bridgeOut.find((entry) => entry.id === id),
    `response ${id}`,
  );
  const { response } = message;
  return { ...response, text: new TextDecoder().decode(response.body) };
}

const get = (path) => ({
  url: `https://app.test/playground/scope/rt${path}`,
  method: "GET",
  headers: {},
});

function postToWorker(data) {
  globalThis.self.dispatchEvent(new MessageEvent("message", { data }));
}

const fatal = () => new WebAssembly.RuntimeError("memory access out of bounds");

before(async () => {
  originals.self = globalThis.self;
  originals.BroadcastChannel = globalThis.BroadcastChannel;
  originals.fetch = globalThis.fetch;
  const worker = new EventTarget();
  worker.location = new URL(
    "https://app.test/dist/php-worker.bundle.js?scope=s1&runtime=php83-omeka421&instance=i1",
  );
  worker.postMessage = (message) => workerMessages.push(message);
  globalThis.self = worker;
  globalThis.BroadcastChannel = FakeBroadcastChannel;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /playground\.config\.json$/);
    return Response.json({
      phpCorsProxyUrl: "https://cors.test/?url=",
      landingPath: "/admin",
      opcache: true,
      runtimes: [
        {
          id: "php83-omeka421",
          label: "PHP 8.3 + Omeka S 4.2.1",
          phpVersion: "8.3",
          omekaVersion: "4.2.1",
          default: true,
        },
      ],
    });
  };
  globalThis.__workerStub = {
    createPhpRuntime: createRuntime,
    bootstrapOmeka: (options) => {
      cleanBoots.push(options.clean);
      return behavior.bootstrap(options);
    },
    startCoreArchivePrefetch({ onProgress }) {
      onProgress({ ratio: 0.5 });
      onProgress({});
      return behavior.prefetchFails
        ? Promise.reject(new Error("prefetch failed"))
        : Promise.resolve({
            manifest: { release: "4.2.1" },
            bytes: new Uint8Array(),
          });
    },
    executeCli: async (options) => ({ stdout: "cli", options }),
  };
  await import("../php-worker.js");
});

after(() => {
  globalThis.self = originals.self;
  globalThis.BroadcastChannel = originals.BroadcastChannel;
  globalThis.fetch = originals.fetch;
});

describe("php-worker", () => {
  it("ignores unrelated messages and configures the bridge on request", () => {
    postToWorker({ kind: "something-else" });
    assert.equal(bridge, null);
    postToWorker({
      kind: "configure-blueprint",
      blueprint: { landingPage: "/s/demo" },
      runtimeParams: {
        scopeId: "s2",
        runtimeId: "php83-omeka421",
        instanceId: "i2",
      },
    });
    assert.equal(bridge.name, "omeka-playground-php:s2");
    assert.deepEqual(workerMessages.at(-1), {
      kind: "worker-ready",
      scopeId: "s2",
      runtimeId: "php83-omeka421",
    });
    // Reconfiguring without params keeps the scope and replaces the channel.
    postToWorker({ kind: "configure-blueprint", clean: true });
    assert.deepEqual(closedChannels, ["omeka-playground-php:s2"]);
    assert.equal(workerMessages.at(-1).scopeId, "s2");
  });

  it("ignores non-request bridge traffic", async () => {
    bridge.dispatchEvent(
      new MessageEvent("message", { data: { kind: "noise" } }),
    );
    bridge.dispatchEvent(new MessageEvent("message", { data: null }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bridgeOut.length, 0);
  });

  it("does not cache a boot that failed before bootstrapOmeka()", async () => {
    const stub = globalThis.__workerStub;
    const createPhpRuntime = stub.createPhpRuntime;
    stub.createPhpRuntime = () => {
      stub.createPhpRuntime = createPhpRuntime;
      throw new Error("runtime download failed");
    };
    const bootstrap = behavior.bootstrap;
    behavior.bootstrap = async () => {
      throw new Error("second boot ran");
    };
    assert.match((await send(get("/admin"))).text, /runtime download failed/);
    assert.match((await send(get("/admin"))).text, /second boot ran/);
    behavior.bootstrap = bootstrap;
  });

  it("reports a bootstrap failure and boots again on the next request", async () => {
    behavior.bootstrap = async () => {
      throw new Error("install exploded");
    };
    behavior.prefetchFails = true;
    const failed = await send(get("/admin"));
    assert.equal(failed.status, 500);
    assert.match(failed.text, /install exploded/);
    assert.match(failed.headers["content-type"], /text\/html/);
    assert.equal(failed.headers["cache-control"], "no-store");
    const error = shell.findLast((m) => m.kind === "error");
    assert.equal(error.path, "/playground/scope/rt/admin");
    assert.equal(error.channel, "omeka-playground-shell:s2:i2");
    behavior.prefetchFails = false;
    behavior.bootstrap = async ({ publish, blueprint }) => {
      publish("installing", 0.5);
      publish("still installing", 0.3);
      publish("no progress");
      assert.equal(blueprint, null); // the last configure carried none
      return { readyPath: "/admin/dashboard" };
    };
  });

  it("boots the runtime on first request and answers through PHP", async () => {
    shell.length = 0;
    const response = await send(get("/admin"));
    assert.equal(response.status, 200);
    assert.equal(response.text, "page");

    const php = runtimes.at(-1);
    assert.equal(php.refreshed, true);
    assert.equal(php.options.phpVersion, "8.3");
    assert.equal(php.options.phpCorsProxyUrl, "https://cors.test/?url=");
    assert.equal(php.options.scopeId, "s2");
    assert.equal(php.options.forceCleanBoot, true);
    assert.equal(php.options.opcache, true);
    assert.equal(php.options.appBaseUrl, "https://app.test/dist/");
    assert.equal(php.runtime.id, "php83-omeka421");
    assert.equal(php.runtime.label, "PHP 8.3 + Omeka S 4.2.1");

    const progress = shell.filter((m) => m.kind === "progress");
    const values = progress.map((m) => m.progress);
    assert.deepEqual(
      values,
      [...values].sort((a, b) => a - b),
      "progress never goes backwards",
    );
    assert.ok(progress.some((m) => m.detail === "Downloading Omeka core: 50%"));
    assert.ok(
      progress.some(
        (m) =>
          m.title === "Downloading Omeka core" &&
          m.detail === "Downloading Omeka core: 50%" &&
          m.progress === 0.375,
      ),
    );
    assert.ok(
      progress.some(
        (m) =>
          m.title === "Refreshing PHP runtime" &&
          m.detail === "Booting PHP 8.3 + Omeka S 4.2.1.",
      ),
    );
    assert.deepEqual(shell.at(-1), {
      channel: "omeka-playground-shell:s2:i2",
      kind: "ready",
      detail: "Omeka bootstrapped for PHP 8.3 + Omeka S 4.2.1.",
      path: "/admin/dashboard",
    });
  });

  it("does not rotate a runtime that crashes too early", async () => {
    // Fresh runtime counter: reconfigure keeps state, so check the guard first.
    // (Requests so far are < MIN_REQUESTS_BEFORE_RESTART on this runtime.)
    runtimes.at(-1).raw.unlink(DB_PATH);
    const before = runtimes.length;
    behavior.request = async () => {
      throw fatal();
    };
    const response = await send(get("/admin"));
    assert.equal(response.status, 500);
    assert.match(response.text, /<pre>Runtime crashed after only \d+ request/);
    assert.doesNotMatch(response.text, /restart limit/);
    // A declined POST must not claim the runtime is restarting either.
    const post = await send({ ...get("/admin"), method: "POST", body: "x" });
    assert.match(post.text, /<pre>Runtime crashed after only \d+ request/);
    assert.ok(
      shell.some((m) => /crash after only \d+ requests/.test(m.detail || "")),
    );
    assert.ok(
      shell.some(
        (m) =>
          m.detail === "[snapshot] live checkpoint skipped (db-read-failed)",
      ),
    );
    assert.equal(runtimes.length, before);
    behavior.request = async () => new Response("page");
  });

  it("forwards POST bodies and lets the spawn bridge reach the CLI runtime", async () => {
    let seen;
    behavior.request = async (request) => {
      seen = { method: request.method, body: await request.text() };
      return new Response("saved", { status: 201, statusText: "Created" });
    };
    const response = await send({
      url: "https://app.test/admin/item/add",
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "title=1",
    });
    assert.deepEqual(seen, { method: "POST", body: "title=1" });
    assert.equal(response.status, 201);
    assert.equal(response.statusText, "Created");

    const php = runtimes.at(-1);
    const cli = await php.options.cliExecutor({ kind: "php" }, { cwd: "/x" });
    assert.equal(cli.stdout, "cli");
    assert.equal(cli.options.mainPhp, php);
    assert.deepEqual(cli.options.spawnOptions, { cwd: "/x" });
    assert.equal(cli.options.runtimeId, "php83-omeka421");
    behavior.request = async () => new Response("page");
  });

  it("serves static assets from MEMFS without entering the PHP queue", async () => {
    let phpCalls = 0;
    behavior.request = async () => {
      phpCalls += 1;
      return new Response("php");
    };
    behavior.serveStatic = (pathname) =>
      pathname.endsWith(".css") ? new Response("css") : null;
    assert.equal((await send(get("/a.css"))).text, "css");
    assert.equal(phpCalls, 0);

    // Not a static file → PHP pipeline; throwing serveStatic and non-GET too.
    assert.equal((await send(get("/admin"))).text, "php");
    behavior.serveStatic = () => {
      throw new Error("fs busy");
    };
    assert.equal((await send(get("/a.css"))).text, "php");
    assert.equal(
      (
        await send({
          url: "https://app.test/a.css",
          method: "POST",
          headers: {},
        })
      ).text,
      "php",
    );
    // An unparsable URL skips the fast path and fails as a request.
    assert.equal((await send({ url: "not a url", headers: {} })).status, 500);
    assert.equal(phpCalls, 3);

    // A body that fails to read falls back to a 500.
    behavior.serveStatic = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("broken stream"));
          },
        }),
      );
    const broken = await send(get("/b.css"));
    assert.equal(broken.status, 500);
    assert.match(broken.text, /Static fast-path failed/);
    behavior.serveStatic = () => null;
    behavior.request = async () => new Response("page");
  });

  it("answers ordinary PHP errors with a 500 without rotating the runtime", async () => {
    const before = runtimes.length;
    behavior.request = async () => {
      throw new Error("<b>bad</b> template");
    };
    const response = await send(get("/admin/items?x=1"));
    assert.equal(response.status, 500);
    assert.match(response.text, /&lt;b&gt;bad&lt;\/b&gt;/);
    assert.equal(runtimes.length, before);
    assert.equal(shell.at(-1).path, "/playground/scope/rt/admin/items");
    behavior.request = async () => new Response("page");
  });

  it("snapshots the DB, rotates and replays an idempotent request", async () => {
    for (let i = 0; i < 10; i += 1) await send(get("/warm"));
    const crashed = runtimes.at(-1);
    crashed.raw.FS.mkdirTree("/persist/mutable/db");
    crashed.raw.writeFile(DB_PATH, "SNAPSHOT-DB");
    behavior.dbBytes = "fresh-install-db";
    behavior.request = async (_request, php) => {
      if (php === crashed) throw fatal();
      return new Response("replayed");
    };
    const response = await send(get("/admin"));
    assert.equal(response.text, "replayed");
    const fresh = runtimes.at(-1);
    assert.notEqual(fresh, crashed);
    // The crashed runtime's DB was restored onto the fresh one before boot.
    assert.equal(fresh.raw.readFileAsText(DB_PATH), "SNAPSHOT-DB");
    // The worker was configured for a clean boot. That boot is done, so the
    // recovery boot must not clear the journal or reset the restored state.
    assert.equal(crashed.options.forceCleanBoot, true);
    assert.equal(fresh.options.forceCleanBoot, false);
    assert.equal(cleanBoots.at(-1), false);
    assert.ok(
      shell.some(
        (m) => m.detail === "[snapshot] restored state onto fresh runtime",
      ),
    );
    assert.ok(
      shell.some((m) => /^\[runtime\] restart \(1\/20\)/.test(m.detail || "")),
    );
    assert.ok(shell.some((m) => m.title === "Crash recovery"));
  });

  it("gives up after a crash on retry", async () => {
    for (let i = 0; i < 10; i += 1) await send(get("/warm"));
    behavior.request = async () => {
      throw fatal();
    };
    const response = await send(get("/admin"));
    assert.equal(response.status, 503);
    assert.match(response.text, /crashed again on retry/);
    // Already marked as a retry: no second replay.
    for (let i = 0; i < 10; i += 1) {
      behavior.request = async () => new Response("ok");
      await send(get("/warm"));
    }
    behavior.request = async () => {
      throw fatal();
    };
    const retried = await send(get("/admin"), { _retried: true });
    assert.equal(retried.status, 503);
    assert.match(
      retried.text,
      /Runtime crashed again on retry. Manual reload required/,
    );
  });

  it("answers a retry that fails with a non-fatal error", async () => {
    behavior.request = async () => new Response("ok");
    for (let i = 0; i < 10; i += 1) await send(get("/warm"));
    const crashed = runtimes.at(-1);
    behavior.request = async (_request, php) => {
      if (php === crashed) throw fatal();
      throw new Error("plain failure");
    };
    const response = await send(get("/admin"));
    assert.equal(response.status, 503);
    assert.match(response.text, /plain failure/);
  });

  it("does not replay a crashed POST but boots the replacement runtime", async () => {
    behavior.request = async () => new Response("ok");
    // Each rotation needs fresh requests; the previous test rotated twice.
    for (let i = 0; i < 12; i += 1) await send(get("/warm"));
    const before = runtimes.length;
    behavior.request = async () => {
      throw fatal();
    };
    behavior.bootstrap = async () => {
      throw new Error("recovery boot failed");
    };
    const response = await send({
      url: "https://app.test/admin/item/add",
      method: "POST",
      headers: {},
      body: "x",
    });
    assert.equal(response.status, 503);
    assert.match(response.text, /Non-idempotent request was not retried/);
    await settle(
      () =>
        shell.find((m) =>
          /^Runtime recovery failed: .*recovery boot failed/s.test(
            m.detail || "",
          ),
        ),
      "recovery failure",
    );
    assert.equal(runtimes.length, before + 1);
    behavior.bootstrap = async () => ({});
    behavior.request = async () => new Response("ok");
    assert.equal((await send(get("/admin"))).text, "ok");
    assert.equal(shell.findLast((m) => m.kind === "ready").path, "/admin");
  });

  it("reports snapshot hydration failures and missing raw runtimes", async () => {
    for (let i = 0; i < 10; i += 1) await send(get("/warm"));
    const crashed = runtimes.at(-1);
    crashed.flushPersistence = async () => {
      throw null;
    };
    behavior.request = async (_request, php) => {
      if (php === crashed) throw fatal();
      return new Response("ok");
    };
    await send(get("/admin"));
    assert.ok(
      shell.some((m) =>
        /^\[runtime\] snapshot hydration failed: /.test(m.detail || ""),
      ),
    );

    behavior.request = async () => new Response("ok");
    for (let i = 0; i < 10; i += 1) await send(get("/warm"));
    behavior.noRawPhp = true;
    const crashed2 = runtimes.at(-1);
    behavior.request = async (_request, php) => {
      if (php === crashed2) throw fatal();
      return new Response("fresh");
    };
    assert.equal((await send(get("/admin"))).text, "fresh");
    behavior.noRawPhp = false;
  });

  it("keeps the queue alive when responding itself fails", async () => {
    behavior.request = async () => new Response("ok");
    bridge.failNext = 2;
    bridge.dispatchEvent(
      new MessageEvent("message", {
        data: { kind: "http-request", id: "lost", request: get("/admin") },
      }),
    );
    await settle(
      () =>
        shell.find(
          (m) => m.detail === "[worker] request handler failed: bridge closed",
        ),
      "handler failure",
    );
    assert.equal((await send(get("/admin"))).text, "ok");
  });

  it("captures phpinfo and flushes persistence for the shell", async () => {
    behavior.run = async (code) => {
      assert.match(code, /phpinfo\(\)/);
      return { text: "<h1>PHP</h1>" };
    };
    postToWorker({ kind: "capture-phpinfo" });
    const info = await settle(
      () => shell.find((m) => m.kind === "phpinfo"),
      "phpinfo",
    );
    assert.equal(info.html, "<h1>PHP</h1>");

    behavior.run = async () => ({});
    postToWorker({ kind: "capture-phpinfo" });
    await settle(
      () => shell.filter((m) => m.kind === "phpinfo").length === 2,
      "empty phpinfo",
    );
    assert.equal(shell.filter((m) => m.kind === "phpinfo")[1].html, "");

    behavior.run = async () => {
      throw new Error("<oops>");
    };
    postToWorker({ kind: "capture-phpinfo" });
    const failed = await settle(
      () => shell.filter((m) => m.kind === "phpinfo")[2],
      "failed phpinfo",
    );
    assert.match(failed.detail, /^Failed to capture PHP info: Error: <oops>/);
    assert.match(failed.html, /&lt;oops&gt;/);

    postToWorker({ kind: "flush-persistence" });
    const flushed = await settle(
      () => shell.find((m) => m.kind === "persistence-flushed"),
      "flush",
    );
    assert.equal(flushed.detail, "Persistence journal flushed.");

    behavior.flushError = new Error("idb gone");
    postToWorker({ kind: "flush-persistence" });
    const flushFailed = await settle(
      () => shell.filter((m) => m.kind === "persistence-flushed")[1],
      "flush failure",
    );
    assert.match(
      flushFailed.detail,
      /^Persistence flush failed: Error: idb gone/,
    );
    behavior.flushError = null;
  });

  describe("console commands", () => {
    let runs;
    let downloads;
    let cliCount = 0;

    beforeEach(() => {
      runs = [];
      downloads = [];
      behavior.request = async () => new Response("ok");
      globalThis.__workerStub.executeCli = async (options) => {
        runs.push(options);
        return {
          stdout: "out",
          stderr: "err",
          exitCode: 0,
          changed: options.shouldCopyBack(0),
        };
      };
      globalThis.fetch = async (url, init) => {
        downloads.push({ url: String(url), init });
        return new Response(phar);
      };
    });

    async function runCli(command) {
      const id = `cli-${(cliCount += 1)}`;
      postToWorker({ kind: "run-cli", id, command });
      const result = await settle(
        () => shell.find((m) => m.kind === "cli-result" && m.id === id),
        `result of ${id}`,
      );
      return result;
    }

    it("answers what needs no PHP without starting it", async () => {
      assert.match((await runCli("help")).stdout, /site:list/);
      assert.equal((await runCli("nope")).exitCode, 127);
      assert.match((await runCli('site:add "x')).stderr, /not closed/);
      assert.match((await runCli("site:list -b /")).stderr, /not allowed/);
      const blocked = await runCli("db:clear");
      assert.equal(blocked.blocked, true);
      assert.equal(blocked.exitCode, null);
      assert.equal(runs.length + downloads.length, 0);
    });

    it("reports a failed download and tries again with the next command", async () => {
      globalThis.fetch = async () => new Response("", { status: 404 });
      const failed = await runCli("site:list");
      assert.equal(failed.exitCode, null);
      assert.match(failed.stderr, /could not run: Failed to fetch .*404/);
      assert.equal(runs.length, 0);

      // Some hosts answer a missing file with their own page.
      globalThis.fetch = async () => new Response("<!doctype html>");
      const page = await runCli("site:list");
      assert.match(page.stderr, /Omeka S CLI SHA-256 mismatch/);
      assert.equal(runs.length, 0);
    });

    it("cancels the download, and only that command", async () => {
      globalThis.fetch = (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      const pending = runCli("site:list");
      const { id } = await settle(
        () => shell.findLast((m) => m.kind === "cli-progress"),
        "progress",
      );
      assert.match((await runCli("user:list")).stderr, /still running/);
      postToWorker({ kind: "cancel-cli", id: "another" });
      postToWorker({ kind: "cancel-cli", id });
      const result = await pending;
      assert.equal(result.stderr, "Cancelled.");
      assert.equal(runs.length, 0);
    });

    it("downloads the PHAR once and runs it with the fixed options", async () => {
      const result = await runCli('omeka-s-cli config:get "a; b"');
      assert.equal(result.stdout, "out");
      assert.equal(result.stderr, "err");
      assert.equal(result.exitCode, 0);
      assert.equal(result.changed, false);
      assert.equal(typeof result.durationMs, "number");
      assert.deepEqual(
        shell
          .filter((m) => m.kind === "cli-progress" && m.id === result.id)
          .map((m) => m.progress),
        [0, 1, null],
      );
      await runCli("site:list");
      assert.equal(downloads.length, 1);
      assert.match(
        downloads[0].url,
        /\/assets\/cli\/omeka-s-cli-1\.0\.1\.phar$/,
      );

      const [options] = runs;
      assert.deepEqual(options.commandSpec.argv, [
        "php",
        "/tmp/omeka-s-cli.phar",
        "config:get",
        "a; b",
        "--base-path",
        "/www/omeka",
        "--color",
        "never",
      ]);
      assert.deepEqual(options.files, { "/tmp/omeka-s-cli.phar": phar });
      assert.deepEqual(options.spawnOptions.env, {
        BOX_REQUIREMENT_CHECKER: "0",
      });
      assert.equal(options.omekaVersion, "4.2.1");
      assert.equal(options.mainPhp, runtimes.at(-1));
      // Without the bytes of the core, which would stay in memory.
      assert.deepEqual(await options.corePrefetch, {
        manifest: { release: "4.2.1" },
      });
    });

    it("keeps the changes of a write that exits with 0, and no others", async () => {
      assert.equal((await runCli("site:list")).changed, false);
      assert.equal((await runCli("site:add x")).changed, true);
      const [read, write] = runs;
      assert.equal(read.shouldCopyBack(0), false);
      assert.equal(write.shouldCopyBack(0), true);
      assert.equal(write.shouldCopyBack(1), false);

      // As with --help.
      globalThis.__workerStub.executeCli = async () => ({
        exitCode: 0,
        changed: false,
      });
      assert.equal((await runCli("site:add x")).changed, false);
    });

    it("does not ask for a reload while a page waits for its turn", async () => {
      let finish;
      globalThis.__workerStub.executeCli = () =>
        new Promise((resolve) => {
          finish = () => resolve({ exitCode: 0, changed: true });
        });
      const command = runCli("site:add x");
      await settle(() => finish, "command start");
      const page = send({
        ...get("/admin/site"),
        method: "POST",
        headers: { accept: "text/html,*/*" },
      });
      finish();
      assert.equal((await command).changed, false);
      await page;
      finish = null;
      const next = runCli("site:add y");
      await settle(() => finish, "command start");
      // What a page asks for in the background does not count.
      void send(get("/api/items"));
      finish();
      assert.equal((await next).changed, true);
    });

    it("runs in the request queue, and a crash leaves the site running", async () => {
      const count = runtimes.length;
      let crash;
      globalThis.__workerStub.executeCli = () =>
        new Promise((_resolve, reject) => {
          crash = () => reject(fatal());
        });
      const command = runCli("site:list");
      await settle(() => crash, "command start");
      let served = false;
      const page = send(get("/admin")).then((response) => {
        served = true;
        return response;
      });
      // Turns of the event loop, as settle() counts them: a delay in
      // milliseconds could use up all the turns that runCli() waits.
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(served, false);
      crash();
      const result = await command;
      assert.equal(result.exitCode, null);
      assert.match(result.stderr, /could not run: memory access/);
      assert.equal((await page).text, "ok");
      assert.equal(runtimes.length, count);
    });

    it("does not start a command that was cancelled while it waited", async () => {
      let finishPage;
      behavior.request = () =>
        new Promise((resolve) => {
          finishPage = () => resolve(new Response("ok"));
        });
      const page = send(get("/admin"));
      await settle(() => finishPage, "page request");
      const command = runCli("site:add x");
      postToWorker({ kind: "cancel-cli", id: `cli-${cliCount}` });
      // The next one is accepted, although the first is still in the queue.
      const next = runCli("site:list");
      finishPage();
      await page;
      assert.equal((await command).stderr, "Cancelled.");
      assert.equal((await next).stdout, "out");
      assert.equal(runs.length, 1);
    });

    it("tells the shell when PHP does not start for a command", async () => {
      // A new worker configuration does not stop the runtime: crash it.
      behavior.request = async () => new Response("ok");
      for (let i = 0; i < 10; i += 1) await send(get("/"));
      const bootstrap = behavior.bootstrap;
      behavior.bootstrap = async () => {
        throw new Error("no memory left");
      };
      behavior.request = async () => {
        throw fatal();
      };
      await send({ ...get("/"), method: "POST" });
      shell.length = 0;
      assert.match((await runCli("site:list")).stderr, /no memory left/);
      const last = shell.findLast((m) =>
        ["progress", "error"].includes(m.kind),
      );
      assert.equal(last.kind, "error");
      assert.match(last.detail, /no memory left/);
      behavior.bootstrap = bootstrap;
      behavior.request = async () => new Response("ok");
    });

    it("never puts the command in the log or in an error report", () => {
      const others = shell.filter((m) => !m.kind.startsWith("cli-"));
      assert.doesNotMatch(JSON.stringify(others), /site:add|site:list/);
    });

    it("needs PHP 8.2", async () => {
      const configure = (runtimeId) =>
        postToWorker({
          kind: "configure-blueprint",
          runtimeParams: { scopeId: "s2", runtimeId, instanceId: "i2" },
        });
      configure("php81-omeka421");
      assert.match((await runCli("site:list")).stderr, /needs PHP 8\.2/);
      configure("php83-omeka421");
      assert.equal(runs.length, 0);
    });
  });

  it("posts a trace when the request high watermark is reached", async () => {
    behavior.request = async () => new Response("ok");
    const before = shell.length;
    let found = null;
    for (let i = 0; i < 1600 && !found; i += 1) {
      await send(get("/warm"));
      found = shell
        .slice(before)
        .find((m) => /request count reached 1500/.test(m.detail || ""));
    }
    assert.ok(found);
  });

  it("stops rotating once the restart limit is reached", async () => {
    let limited = null;
    for (let round = 0; round < 25 && !limited; round += 1) {
      behavior.request = async () => new Response("ok");
      for (let i = 0; i < 10; i += 1) await send(get("/warm"));
      const crashed = runtimes.at(-1);
      behavior.request = async (_request, php) => {
        if (php === crashed) throw fatal();
        return new Response("ok");
      };
      const response = await send(get("/admin"));
      limited = shell.find((m) =>
        /restart limit reached \(20\/20\)/.test(m.detail || ""),
      );
      if (limited) {
        assert.match(response.text, /<pre>Runtime restart limit reached\./);
      }
    }
    assert.ok(limited);
  });
});
