import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { createFakeRawPhp } from "./helpers/fake-php.mjs";

// Swap the heavy collaborators (WASM loader, Omeka bootstrap) for test doubles
// controlled through globalThis.__cliStub. Only cli-runtime's own imports are
// redirected, so addons.js and spawn-handler.js stay real.
const stubs = {
  "./php-loader.js":
    "export const createPhpRuntime = (...a) => globalThis.__cliStub.createPhpRuntime(...a);",
  "./bootstrap.js":
    'export const OMEKA_ROOT = "/www/omeka"; export const prepareOmekaRuntimeFilesystem = (o) => globalThis.__cliStub.prepare(o);',
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith("/src/runtime/cli-runtime.js") &&
      stubs[specifier]
    ) {
      return {
        url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { executeCliCommandInRuntime } = await import(
  "../src/runtime/cli-runtime.js"
);

// The real @php-wasm listFiles honors prependPath; cli-runtime walks with it.
function rawWithPrepend(files) {
  const raw = createFakeRawPhp({ files });
  raw.listFiles = (path, { prependPath } = {}) =>
    raw.FS.readdir(path)
      .filter((n) => n !== "." && n !== "..")
      .map((n) => (prependPath ? `${path}/${n}` : n));
  raw.rmdir = (path) => raw.FS.rmdir(path);
  raw.exits = 0;
  raw.exit = () => {
    raw.exits += 1;
  };
  return raw;
}

function wrap(raw) {
  return { _php: raw, binary: Promise.resolve({ FS: raw.FS }) };
}

function streamedResponse({ stdout = "", stderr = "", exitCode = 0 } = {}) {
  return {
    finished: Promise.resolve(),
    httpStatusCode: Promise.resolve(200),
    headers: Promise.resolve({}),
    stdoutBytes: Promise.resolve(new TextEncoder().encode(stdout)),
    stderrText: Promise.resolve(stderr),
    exitCode: Promise.resolve(exitCode),
  };
}

// A main runtime with one file, and a CLI runtime whose command changes it.
function setup({ exitCode = 0, prepare = async () => {} } = {}) {
  const main = rawWithPrepend({ "/persist/a.txt": "before" });
  const cli = rawWithPrepend({});
  cli.cli = async () => {
    cli.writeFile("/persist/a.txt", "after");
    return streamedResponse({ exitCode });
  };
  globalThis.__cliStub = {
    createPhpRuntime: () => ({ async refresh() {}, ...wrap(cli) }),
    prepare,
  };
  const execute = (options) =>
    executeCliCommandInRuntime({
      commandSpec: { kind: "script", argv: ["php", "/tmp/cli.phar"] },
      config: {},
      mainPhp: wrap(main),
      ...options,
    });
  return { main, cli, execute };
}

describe("executeCliCommandInRuntime", () => {
  it("mounts the core of the Omeka version that the site runs", async () => {
    let prepared;
    const { execute } = setup({
      prepare: async (options) => {
        prepared = options;
      },
    });
    await execute({ omekaVersion: "4.2.1" });
    assert.equal(prepared.omekaVersion, "4.2.1");
  });

  it("copies /persist back only when the caller asks for it", async () => {
    const seen = [];
    const { main, execute } = setup({ exitCode: 1 });
    await execute({
      shouldCopyBack: (exitCode) => {
        seen.push(exitCode);
        return false;
      },
    });
    assert.deepEqual(seen, [1]);
    assert.equal(main.readFileAsText("/persist/a.txt"), "before");

    // The callers that do not say, the spawn handler among them, always copy.
    await execute();
    assert.equal(main.readFileAsText("/persist/a.txt"), "after");
  });

  it("writes and removes only what the command changed", async () => {
    const { main, cli, execute } = setup();
    main.FS.mkdirTree("/persist/files");
    main.writeFile("/persist/files/photo.jpg", "same bytes");
    main.writeFile("/persist/files/old.jpg", "old");
    cli.cli = async () => {
      cli.writeFile("/persist/a.txt", "AFTER!");
      cli.writeFile("/persist/files/new.jpg", "new");
      cli.unlink("/persist/files/old.jpg");
      return streamedResponse();
    };
    const touched = [];
    for (const method of ["writeFile", "unlink", "rmdir"]) {
      const original = main[method];
      main[method] = (path, ...rest) => {
        touched.push(`${method} ${path}`);
        return original(path, ...rest);
      };
    }
    await execute();
    // The journal saves again every file that is written.
    assert.deepEqual(touched.sort(), [
      "unlink /persist/files/old.jpg",
      "writeFile /persist/a.txt",
      "writeFile /persist/files/new.jpg",
    ]);
    assert.equal(main.readFileAsText("/persist/a.txt"), "AFTER!");
  });

  it("tells whether the command changed anything", async () => {
    const { cli, execute } = setup();
    assert.equal((await execute()).changed, true);
    assert.equal(
      (await execute({ shouldCopyBack: () => false })).changed,
      false,
    );
    cli.cli = async () => streamedResponse();
    assert.equal((await execute()).changed, false);
    cli.cli = async () => {
      cli.unlink("/persist/a.txt");
      return streamedResponse();
    };
    assert.equal((await execute()).changed, true);
  });

  it("does not write into a database that the page has open", async () => {
    const db = "/persist/mutable/db/omeka.mysql.sqlite";
    const { main, cli, execute } = setup();
    main.FS.mkdirTree("/persist/mutable/db");
    for (const suffix of ["", "-wal", "-shm"]) {
      main.writeFile(`${db}${suffix}`, `old${suffix}`);
    }
    const order = [];
    for (const method of ["writeFile", "unlink"]) {
      const original = main[method];
      main[method] = (path, ...rest) => {
        order.push(`${method} ${path.replace(db, "db")}`);
        return original(path, ...rest);
      };
    }
    cli.cli = async () => streamedResponse();
    await execute();
    assert.deepEqual(order, []);

    // The WAL stays the same: it has to go too, or the page would go on
    // writing into the one of the new database.
    cli.cli = async () => {
      cli.writeFile(db, "new");
      return streamedResponse();
    };
    await execute();
    assert.deepEqual(order.slice(0, 3), [
      "unlink db",
      "unlink db-wal",
      "unlink db-shm",
    ]);
    assert.equal(order.filter((entry) => entry.startsWith("unl")).length, 3);
    assert.equal(main.readFileAsText(db), "new");
    assert.equal(main.readFileAsText(`${db}-wal`), "old-wal");
  });

  it("replaces a file by a folder, and a folder by a file", async () => {
    const { main, cli, execute } = setup();
    main.FS.mkdirTree("/persist/dir");
    main.writeFile("/persist/dir/x", "x");
    cli.cli = async () => {
      cli.unlink("/persist/a.txt");
      cli.FS.mkdirTree("/persist/a.txt");
      cli.unlink("/persist/dir/x");
      cli.rmdir("/persist/dir");
      cli.writeFile("/persist/dir", "file");
      return streamedResponse();
    };
    await execute();
    assert.equal(main.isDir("/persist/a.txt"), true);
    assert.equal(main.readFileAsText("/persist/dir"), "file");
  });

  it("writes the given files before the command starts", async () => {
    const { cli, main, execute } = setup();
    cli.FS.mkdirTree("/tmp");
    const run = cli.cli;
    cli.cli = async (...args) => {
      assert.equal(cli.readFileAsText("/tmp/cli.phar"), "phar");
      return run(...args);
    };
    await execute({
      files: { "/tmp/cli.phar": new TextEncoder().encode("phar") },
    });
    assert.equal(main.fileExists("/tmp/cli.phar"), false);
  });

  it("releases the runtime after a success and after a failure", async () => {
    const { cli, main, execute } = setup();
    await execute();
    assert.equal(cli.exits, 1);

    cli.cli = async () => {
      throw new Error("wasm trap");
    };
    await assert.rejects(execute(), /wasm trap/);
    assert.equal(cli.exits, 2);
    assert.equal(main.exits, 0);

    globalThis.__cliStub.createPhpRuntime = () => ({
      async refresh() {
        throw new Error("no memory");
      },
    });
    await assert.rejects(execute(), /no memory/);
  });

  it("answers builtin commands without booting a runtime", async () => {
    globalThis.__cliStub = {
      createPhpRuntime: () => assert.fail("must not boot"),
    };
    const result = await executeCliCommandInRuntime({
      commandSpec: { kind: "builtin" },
      config: {},
      runtime: { phpVersion: "8.3" },
    });
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /^PHP 8\.3/);
    assert.equal(result.stderr, "");
  });

  it("runs the script on a fresh runtime and syncs /persist both ways", async () => {
    const main = rawWithPrepend({
      "/persist/mutable/db/omeka.sqlite": "db-v1",
      "/persist/addons/modules/Foo/module.ini": "[info]",
    });
    main.FS.mkdirTree("/persist/empty");
    const cli = rawWithPrepend({ "/persist/stale.txt": "old" });
    let refreshed = false;
    let prepareArgs;
    let cliArgs;
    cli.cli = async (argv, options) => {
      cliArgs = { argv, options };
      // The CLI sees main's data and the stale file was removed.
      assert.equal(
        cli.readFileAsText("/persist/mutable/db/omeka.sqlite"),
        "db-v1",
      );
      assert.equal(cli.fileExists("/persist/stale.txt"), false);
      assert.equal(cli.isDir("/persist/empty"), true);
      cli.writeFile("/persist/mutable/db/omeka.sqlite", "db-v2");
      return {
        finished: Promise.resolve(),
        httpStatusCode: Promise.resolve(200),
        headers: Promise.resolve({}),
        stdoutBytes: Promise.resolve(new TextEncoder().encode("done\n")),
        stderrText: Promise.resolve("warn"),
        exitCode: Promise.resolve(3),
      };
    };
    let runtimeOptions;
    globalThis.__cliStub = {
      createPhpRuntime(runtime, options) {
        runtimeOptions = { runtime, options };
        return {
          async refresh() {
            refreshed = true;
          },
          ...wrap(cli),
        };
      },
      async prepare(options) {
        prepareArgs = options;
      },
    };

    const result = await executeCliCommandInRuntime({
      appBaseUrl: "https://app.test/",
      blueprint: { title: "bp" },
      corePrefetch: "manifest of the site",
      commandSpec: {
        kind: "php",
        argv: ["php", "/www/omeka/application/data/scripts/perform-job.php"],
        scriptPath: "/www/omeka/application/data/scripts/perform-job.php",
      },
      config: { phpCorsProxyUrl: "https://proxy.test/" },
      mainPhp: wrap(main),
      runtime: { phpVersionLabel: "8.4" },
      runtimeId: "php84-omeka",
      spawnOptions: { env: { FOO: "1" }, cwd: "/tmp" },
    });

    assert.deepEqual(result, {
      stdout: "done\n",
      stderr: "warn",
      exitCode: 3,
      changed: true,
    });
    assert.equal(refreshed, true);
    assert.deepEqual(runtimeOptions.options, {
      appBaseUrl: "https://app.test/",
      phpVersion: "8.4",
      phpCorsProxyUrl: "https://proxy.test/",
    });
    assert.equal(prepareArgs.runtimeId, "php84-omeka");
    assert.equal(prepareArgs.corePrefetch, "manifest of the site");
    assert.deepEqual(prepareArgs.blueprint, { title: "bp" });
    assert.deepEqual(cliArgs.argv, [
      "php",
      "/www/omeka/application/data/scripts/perform-job.php",
    ]);
    assert.deepEqual(cliArgs.options, {
      cwd: "/tmp",
      env: {
        FOO: "1",
        SCRIPT_PATH: "/www/omeka/application/data/scripts/perform-job.php",
        SHELL_PIPE: "0",
      },
    });
    // Writes made by the CLI flow back into the main runtime.
    assert.equal(
      main.readFileAsText("/persist/mutable/db/omeka.sqlite"),
      "db-v2",
    );
  });

  it("defaults cwd/env/proxy and tolerates an unreadable target tree", async () => {
    const main = rawWithPrepend({ "/persist/a.txt": "a" });
    const cli = rawWithPrepend({});
    // Existence checks that throw are treated as "nothing to remove".
    const realExists = cli.fileExists;
    let first = true;
    cli.fileExists = (path) => {
      if (first && path === "/persist") {
        first = false;
        throw new Error("io");
      }
      return realExists(path);
    };
    cli.isDir = (path) => {
      if (path === "/persist/broken") throw new Error("io");
      return (
        cli.FS.analyzePath(path).exists &&
        cli.FS.isDir(cli.FS.analyzePath(path).object.mode)
      );
    };
    cli.rmdir = () => {
      throw new Error("busy");
    };
    let options;
    cli.cli = async (_argv, opts) => {
      options = opts;
      cli.writeFile("/persist/broken", "x");
      return {
        finished: Promise.resolve(),
        httpStatusCode: Promise.resolve(200),
        headers: Promise.resolve({}),
        stdoutBytes: Promise.resolve(new Uint8Array()),
        stderrText: Promise.resolve(""),
        exitCode: Promise.resolve(0),
      };
    };
    const mainUnlink = main.unlink;
    main.unlink = (path) => {
      if (path === "/persist/a.txt") throw new Error("locked");
      return mainUnlink(path);
    };
    let runtimeOptions;
    globalThis.__cliStub = {
      createPhpRuntime(_runtime, opts) {
        runtimeOptions = opts;
        return { async refresh() {}, ...wrap(cli) };
      },
      async prepare() {},
    };
    const result = await executeCliCommandInRuntime({
      commandSpec: { kind: "php", argv: ["php", "-r", "1;"] },
      config: {},
      mainPhp: wrap(main),
      runtime: undefined,
    });
    assert.deepEqual(result, {
      stdout: "",
      stderr: "",
      exitCode: 0,
      changed: true,
    });
    assert.equal(runtimeOptions.phpCorsProxyUrl, null);
    assert.deepEqual(options, {
      cwd: "/www/omeka",
      env: { SCRIPT_PATH: "", SHELL_PIPE: "0" },
    });
    // The file the CLI wrote was copied back even though cleanup partly failed.
    assert.equal(main.readFileAsText("/persist/broken"), "x");
  });

  it("skips the copy when neither runtime has a /persist tree", async () => {
    const main = rawWithPrepend({});
    const cli = rawWithPrepend({});
    cli.cli = async () => ({
      finished: Promise.resolve(),
      httpStatusCode: Promise.resolve(200),
      headers: Promise.resolve({}),
      stdoutBytes: Promise.resolve(new TextEncoder().encode("ok")),
      stderrText: Promise.resolve(""),
      exitCode: Promise.resolve(0),
    });
    globalThis.__cliStub = {
      createPhpRuntime: () => ({ async refresh() {}, ...wrap(cli) }),
      async prepare() {},
    };
    const result = await executeCliCommandInRuntime({
      commandSpec: { kind: "php", argv: ["php", "-v"] },
      config: {},
      mainPhp: wrap(main),
    });
    assert.equal(result.stdout, "ok");
    assert.equal(main.fileExists("/persist"), false);
    assert.equal(cli.fileExists("/persist"), false);
  });
});
