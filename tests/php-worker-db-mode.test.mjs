import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, before, describe, it } from "node:test";
import { createFakeRawPhp } from "./helpers/fake-php.mjs";

// The database mode (?db=, ADR-0037) inside php-worker.js: where it comes from
// and everything that must follow it (bootstrap, CLI runtime, crash snapshot).
// Its own process, because the worker reads its URL once at import time; the
// collaborators are the same doubles as in php-worker-runtime.test.mjs.
const stubs = {
  "./src/runtime/bootstrap.js": `
    export const bootstrapOmeka = (o) => globalThis.__workerStub.bootstrapOmeka(o);
    export const startCoreArchivePrefetch = () => Promise.resolve({ manifest: {}, bytes: new Uint8Array() });`,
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

const SQLITE_DB = "/persist/mutable/db/omeka.sqlite";
const MYSQL_DB = "/persist/mutable/db/omeka.mysql.sqlite";
const shell = [];
const bridgeOut = [];
const bootstraps = [];
const runtimes = [];
let bridge = null;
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
      bridgeOut.push(message);
    } else {
      shell.push(message);
    }
  }
  close() {}
}

let request = async () => new Response("page");

function createRuntime(_runtime, options) {
  const raw = createFakeRawPhp();
  // The journal replay recreates the mutable layout on every runtime.
  raw.FS.mkdirTree("/persist/mutable/db");
  const php = {
    options,
    raw,
    async refresh() {},
    request: (req) => request(req, php),
    serveStatic: () => null,
    async flushPersistence() {
      return { enabled: false };
    },
    get _php() {
      return raw;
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
async function send(path) {
  const id = `req-${(nextId += 1)}`;
  bridge.dispatchEvent(
    new MessageEvent("message", {
      data: {
        kind: "http-request",
        id,
        request: {
          url: `https://app.test/playground/s/rt${path}`,
          method: "GET",
          headers: {},
        },
      },
    }),
  );
  const { response } = await settle(
    () => bridgeOut.find((entry) => entry.id === id),
    `response ${id}`,
  );
  return new TextDecoder().decode(response.body);
}

function configure(runtimeParams) {
  globalThis.self.dispatchEvent(
    new MessageEvent("message", {
      data: { kind: "configure-blueprint", blueprint: null, runtimeParams },
    }),
  );
}

// Crash the current runtime on an idempotent request: the worker snapshots the
// database, boots a fresh runtime and replays the request on it.
async function crashAndRecover(databases) {
  for (let i = 0; i < 10; i += 1) await send("/warm");
  const crashed = runtimes.at(-1);
  for (const [path, bytes] of Object.entries(databases)) {
    crashed.raw.writeFile(path, bytes);
  }
  request = async (_req, php) => {
    if (php === crashed) {
      throw new WebAssembly.RuntimeError("memory access out of bounds");
    }
    return new Response("replayed");
  };
  assert.equal(await send("/admin"), "replayed");
  request = async () => new Response("page");
  const fresh = runtimes.at(-1);
  assert.notEqual(fresh, crashed);
  return fresh;
}

before(async () => {
  originals.self = globalThis.self;
  originals.BroadcastChannel = globalThis.BroadcastChannel;
  originals.fetch = globalThis.fetch;
  const worker = new EventTarget();
  worker.location = new URL(
    "https://app.test/dist/php-worker.bundle.js?scope=s1&runtime=php83-omeka421&instance=i1&db=mysql",
  );
  worker.postMessage = () => {};
  globalThis.self = worker;
  globalThis.BroadcastChannel = FakeBroadcastChannel;
  globalThis.fetch = async () =>
    Response.json({
      landingPath: "/admin",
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
  globalThis.__workerStub = {
    createPhpRuntime: createRuntime,
    bootstrapOmeka: async (options) => {
      bootstraps.push(options);
      return { readyPath: "/admin" };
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

describe("php-worker database mode", () => {
  it("takes the mode from its own URL until the host sends runtime parameters", async () => {
    configure(undefined);
    assert.equal(await send("/admin"), "page");
    assert.equal(bootstraps.length, 1);
    assert.equal(bootstraps[0].dbMode, "mysql");
  });

  it("runs CLI commands in the same mode", async () => {
    const cli = await runtimes.at(-1).options.cliExecutor({ kind: "php" }, {});
    assert.equal(cli.options.dbMode, "mysql");
  });

  it("snapshots the MySQL-mode database on a crash, not the SQLite-mode file", async () => {
    const fresh = await crashAndRecover({
      [MYSQL_DB]: "MYSQL-MODE-DB",
      [SQLITE_DB]: "must-not-travel",
    });
    assert.equal(fresh.raw.readFileAsText(MYSQL_DB), "MYSQL-MODE-DB");
    assert.equal(fresh.raw.fileExists(SQLITE_DB), false);
    assert.ok(
      shell.some((m) => m.detail === "[snapshot] saved DB (13 bytes)"),
      "the snapshot read the MySQL-mode file",
    );
    assert.equal(bootstraps.at(-1).dbMode, "mysql");
  });

  it("follows the host's runtime parameters: no dbParam is the default mode", async () => {
    configure({ scopeId: "s2", runtimeId: "php83-omeka421", instanceId: "i2" });
    const fresh = await crashAndRecover({
      [SQLITE_DB]: "SQLITE-MODE-DB",
      [MYSQL_DB]: "must-not-travel",
    });
    assert.equal(bootstraps.at(-1).dbMode, "sqlite");
    assert.equal(fresh.raw.readFileAsText(SQLITE_DB), "SQLITE-MODE-DB");
    assert.equal(fresh.raw.fileExists(MYSQL_DB), false);
    const cli = await fresh.options.cliExecutor({ kind: "php" }, {});
    assert.equal(cli.options.dbMode, "sqlite");
  });

  it("switches to the MySQL mode when the host asks for it", async () => {
    configure({
      scopeId: "s3",
      runtimeId: "php83-omeka421",
      instanceId: "i3",
      dbParam: "mysql",
    });
    const fresh = await crashAndRecover({ [MYSQL_DB]: "AGAIN" });
    assert.equal(bootstraps.at(-1).dbMode, "mysql");
    assert.equal(fresh.raw.readFileAsText(MYSQL_DB), "AGAIN");
  });
});
