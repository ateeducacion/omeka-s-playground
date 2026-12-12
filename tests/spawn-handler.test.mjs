import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ALLOWED_SCRIPT_PATHS,
  buildSpawnProgram,
  formatPhpVersionText,
  isAllowedPhpBinary,
  MAX_SPAWN_DEPTH,
  PHP_BIN_ALLOWLIST,
  parsePhpOptions,
  parseSpawnCommand,
  registerSpawnHandler,
  stripTrailingShellTokens,
} from "../src/runtime/spawn-handler.js";

function createMockProcessApi() {
  const collected = { stdout: "", stderr: "", exitCode: null };
  return {
    collected,
    stdout(data) {
      collected.stdout += typeof data === "string" ? data : String(data);
    },
    stderr(data) {
      collected.stderr += typeof data === "string" ? data : String(data);
    },
    exit(code) {
      collected.exitCode = code;
    },
    on() {},
  };
}

describe("isAllowedPhpBinary", () => {
  it("accepts the supported PHP binaries", () => {
    assert.equal(isAllowedPhpBinary("php"), true);
    assert.equal(isAllowedPhpBinary("/playground/php-wasm/php"), true);
    assert.equal(isAllowedPhpBinary("/usr/bin/php"), true);
    assert.equal(isAllowedPhpBinary("/custom/php"), true);
  });

  it("rejects unsupported binaries", () => {
    assert.equal(isAllowedPhpBinary("convert"), false);
    assert.equal(isAllowedPhpBinary("/usr/bin/convert"), false);
    assert.equal(isAllowedPhpBinary(""), false);
    assert.equal(isAllowedPhpBinary(undefined), false);
  });
});

describe("exported constants", () => {
  it("exports the allowlists used by the parser", () => {
    assert.ok(PHP_BIN_ALLOWLIST instanceof Set);
    assert.ok(ALLOWED_SCRIPT_PATHS instanceof Set);
    assert.equal(typeof MAX_SPAWN_DEPTH, "number");
    assert.ok(MAX_SPAWN_DEPTH > 0);
  });
});

describe("stripTrailingShellTokens", () => {
  it("removes trailing redirections and background operators", () => {
    assert.deepEqual(
      stripTrailingShellTokens([
        "/www/omeka/application/data/scripts/perform-job.php",
        "--job-id",
        "1",
        ">",
        "/dev/null",
        "2>&1",
        "&",
      ]),
      {
        args: [
          "/www/omeka/application/data/scripts/perform-job.php",
          "--job-id",
          "1",
        ],
        backgroundRequested: true,
      },
    );
  });

  it("keeps normal argv intact", () => {
    assert.deepEqual(stripTrailingShellTokens(["--task", "LoopItems"]), {
      args: ["--task", "LoopItems"],
      backgroundRequested: false,
    });
  });
});

describe("parseSpawnCommand", () => {
  it("parses php --version with PHP options and shell suffixes", () => {
    const parsed = parseSpawnCommand([
      "php",
      "-d",
      "memory_limit=256M",
      "--version",
      "2>&1",
      "&",
    ]);

    assert.deepEqual(parsed.spec, {
      kind: "builtin",
      bin: "php",
      builtinFlag: "--version",
      phpOptions: ["-d", "memory_limit=256M"],
      argv: ["php", "-d", "memory_limit=256M", "--version"],
      backgroundRequested: true,
    });
  });

  it("parses inline code commands", () => {
    const parsed = parseSpawnCommand(["php", "-r", "echo 'hi';", "2>&1"]);

    assert.deepEqual(parsed.spec, {
      kind: "inline",
      bin: "php",
      code: "echo 'hi';",
      phpOptions: [],
      argv: ["php", "-r", "echo 'hi';"],
      backgroundRequested: false,
    });
  });

  it("parses Omeka job commands and strips shell sugar", () => {
    const parsed = parseSpawnCommand([
      "/playground/php-wasm/php",
      "/www/omeka/application/data/scripts/perform-job.php",
      "--job-id",
      "12",
      "--base-path",
      "/",
      "--server-url",
      "http://127.0.0.1:8080",
      ">",
      "/dev/null",
      "2>&1",
      "&",
    ]);

    assert.deepEqual(parsed.spec, {
      kind: "script",
      bin: "/playground/php-wasm/php",
      scriptPath: "/www/omeka/application/data/scripts/perform-job.php",
      scriptArgs: [
        "--job-id",
        "12",
        "--base-path",
        "/",
        "--server-url",
        "http://127.0.0.1:8080",
      ],
      phpOptions: [],
      argv: [
        "/playground/php-wasm/php",
        "/www/omeka/application/data/scripts/perform-job.php",
        "--job-id",
        "12",
        "--base-path",
        "/",
        "--server-url",
        "http://127.0.0.1:8080",
      ],
      backgroundRequested: true,
    });
  });

  it("allows EasyAdmin task entrypoint", () => {
    const parsed = parseSpawnCommand([
      "php",
      "/www/omeka/modules/EasyAdmin/data/scripts/task.php",
      "--task",
      "LoopItems",
    ]);

    assert.equal(parsed.spec?.kind, "script");
    assert.equal(
      parsed.spec?.scriptPath,
      "/www/omeka/modules/EasyAdmin/data/scripts/task.php",
    );
  });

  it("rejects unsupported binaries", () => {
    const parsed = parseSpawnCommand(["convert", "input.jpg"]);

    assert.equal(parsed.exitCode, 127);
    assert.match(parsed.error, /Command not available/u);
  });

  it("rejects arbitrary PHP scripts", () => {
    const parsed = parseSpawnCommand(["php", "/tmp/test.php"]);

    assert.equal(parsed.exitCode, 1);
    assert.match(parsed.error, /Unsupported PHP CLI command/u);
  });

  it("rejects unsupported Omeka console commands", () => {
    const parsed = parseSpawnCommand([
      "php",
      "/www/omeka/application/omeka",
      "cache:clear",
    ]);

    assert.equal(parsed.exitCode, 1);
    assert.match(parsed.error, /Unsupported PHP CLI command/u);
  });
});

describe("buildSpawnProgram", () => {
  it("delegates parsed commands and forwards process options", async () => {
    let receivedSpec = null;
    let receivedOptions = null;
    const program = buildSpawnProgram(async (spec, options) => {
      receivedSpec = spec;
      receivedOptions = options;
      return {
        stdout: "ok",
        stderr: "",
        exitCode: 0,
      };
    });
    const api = createMockProcessApi();

    await program(
      ["php", "/www/omeka/application/omeka", "jobs:dispatch", "2>&1"],
      api,
      { cwd: "/www/omeka", env: { TEST: "1" } },
    );

    assert.equal(api.collected.exitCode, 0);
    assert.equal(api.collected.stdout, "ok");
    assert.equal(receivedSpec.scriptPath, "/www/omeka/application/omeka");
    assert.deepEqual(receivedOptions, {
      cwd: "/www/omeka",
      env: { TEST: "1" },
    });
  });

  it("writes parser errors to stderr", async () => {
    const program = buildSpawnProgram(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
    }));
    const api = createMockProcessApi();

    await program(["php", "/tmp/nope.php"], api, {});

    assert.equal(api.collected.exitCode, 1);
    assert.match(api.collected.stderr, /Unsupported PHP CLI command/u);
  });

  it("writes executor failures to stderr", async () => {
    const program = buildSpawnProgram(async () => {
      throw new Error("boom");
    });
    const api = createMockProcessApi();

    await program(["php", "--version"], api, {});

    assert.equal(api.collected.exitCode, 1);
    assert.match(api.collected.stderr, /PHP execution error: boom/u);
  });
});

describe("spawn command edge cases", () => {
  const job = "/www/omeka/application/data/scripts/perform-job.php";

  it("strips a lone trailing operator and attached redirections", () => {
    assert.deepEqual(stripTrailingShellTokens([job, ">"]).args, [job]);
    assert.deepEqual(
      stripTrailingShellTokens([job, "2>/dev/null", ">>/tmp/log"]).args,
      [job],
    );
  });

  it("parses standalone PHP options and rejects an option without its value", () => {
    assert.deepEqual(
      parseSpawnCommand(["php", "-n", "--no-php-ini", job]).spec.phpOptions,
      ["-n", "--no-php-ini"],
    );
    assert.deepEqual(parsePhpOptions(["-d", "memory_limit=1G", "-v"]), {
      phpOptions: ["-d", "memory_limit=1G"],
      remainingArgs: ["-v"],
    });
    assert.deepEqual(parseSpawnCommand(["php", "-d"]), {
      error: "Missing value for PHP option: -d",
      exitCode: 1,
    });
  });

  it("rejects a bare php invocation and the omeka CLI without jobs:dispatch", () => {
    assert.equal(parseSpawnCommand(["php"]).exitCode, 1);
    assert.match(
      parseSpawnCommand(["php", "/www/omeka/application/omeka", "cache:clear"])
        .error,
      /Unsupported PHP CLI command/,
    );
    assert.equal(
      parseSpawnCommand([
        "php",
        "/www/omeka/application/omeka",
        "jobs:dispatch",
      ]).spec.kind,
      "script",
    );
    assert.match(parseSpawnCommand([]).error, /<empty>/);
  });

  it("formats the version banner with an unknown fallback", () => {
    assert.equal(formatPhpVersionText("8.3.1"), "PHP 8.3.1 (cli) (php-wasm)\n");
    assert.equal(formatPhpVersionText(), "PHP unknown (cli) (php-wasm)\n");
  });

  it("reports a parse error to stderr with its exit code", async () => {
    const program = buildSpawnProgram(() => assert.fail("must not execute"));
    const api = createMockProcessApi();
    await program(["php", "-z"], api);
    assert.equal(api.collected.exitCode, 1);
    assert.match(api.collected.stderr, /Missing value for PHP option: -z/);
  });

  it("refuses to nest spawns past the depth limit", async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let started = 0;
    const program = buildSpawnProgram(async () => {
      started += 1;
      await gate;
      return { stdout: "ok", exitCode: 0 };
    });
    const apis = Array.from(
      { length: MAX_SPAWN_DEPTH + 1 },
      createMockProcessApi,
    );
    const runs = apis.map((api) => program(["php", job], api));
    await runs.at(-1);
    assert.equal(started, MAX_SPAWN_DEPTH);
    assert.equal(apis.at(-1).collected.exitCode, 1);
    assert.match(apis.at(-1).collected.stderr, /Spawn depth limit reached/);
    release();
    await Promise.all(runs);
    assert.ok(apis.slice(0, -1).every((api) => api.collected.exitCode === 0));
  });

  it("registers the program as the PHP spawn handler", async () => {
    let handler;
    await registerSpawnHandler(
      {
        setSpawnHandler: async (value) => {
          handler = value;
        },
      },
      async () => ({ exitCode: 0 }),
    );
    assert.equal(typeof handler, "function");
  });
});

describe("shell token stripping per operator", () => {
  const job = "/www/omeka/application/data/scripts/perform-job.php";

  it("strips every supported operator with a following target", () => {
    for (const operator of [">", ">>", "<", "1>", "1>>", "2>", "2>>"]) {
      assert.deepEqual(
        stripTrailingShellTokens([job, "--x", operator, "/dev/null"]),
        { args: [job, "--x"], backgroundRequested: false },
        operator,
      );
    }
  });

  it("strips attached redirections and fd duplication", () => {
    for (const token of [
      "2>&1",
      "1>&2",
      "1>/dev/null",
      "2>>/tmp/e",
      "<in.txt",
      "2>err.log",
    ]) {
      assert.deepEqual(
        stripTrailingShellTokens([job, "--job-id", token]),
        { args: [job, "--job-id"], backgroundRequested: false },
        token,
      );
    }
  });

  it("marks a trailing background operator and keeps inner ampersands", () => {
    assert.deepEqual(stripTrailingShellTokens([job, "&"]), {
      args: [job],
      backgroundRequested: true,
    });
    assert.deepEqual(stripTrailingShellTokens([job, "a&b"]), {
      args: [job, "a&b"],
      backgroundRequested: false,
    });
  });
});

describe("spawn command option parsing per flag", () => {
  const job = "/www/omeka/application/data/scripts/perform-job.php";

  it("accepts every standalone and value-carrying PHP option", () => {
    for (const option of ["-n", "--no-php-ini"]) {
      assert.equal(
        parseSpawnCommand(["php", option, job]).spec.phpOptions[0],
        option,
      );
    }
    for (const option of ["-c", "--php-ini", "-d", "-z"]) {
      const parsed = parseSpawnCommand(["php", option, "value", job]);
      assert.deepEqual(parsed.spec.phpOptions, [option, "value"], option);
      assert.match(
        parseSpawnCommand(["php", option]).error,
        new RegExp(`Missing value for PHP option: ${option}`),
      );
    }
  });

  it("accepts both builtin version flags and rejects extra arguments", () => {
    for (const flag of ["--version", "-v"]) {
      assert.equal(parseSpawnCommand(["php", flag]).spec.builtinFlag, flag);
    }
    assert.equal(parseSpawnCommand(["php", "--version", "extra"]).exitCode, 1);
    assert.equal(parseSpawnCommand(["php", "-v", "--extra"]).exitCode, 1);
    assert.equal(parseSpawnCommand(["php", "-r"]).exitCode, 1);
    assert.equal(parseSpawnCommand(["php", "-r", "a", "b"]).exitCode, 1);
  });
});

describe("buildSpawnProgram result handling", () => {
  it("exits 0 when the executor omits an exit code and omits empty streams", async () => {
    const program = buildSpawnProgram(async () => ({}));
    const api = createMockProcessApi();
    await program(["php", "--version"], api);
    assert.equal(api.collected.stdout, "");
    assert.equal(api.collected.stderr, "");
    assert.equal(api.collected.exitCode, 0);
  });

  it("forwards only the streams that are present", async () => {
    const program = buildSpawnProgram(async () => ({ stderr: "warn\n" }));
    const api = createMockProcessApi();
    await program(["php", "--version"], api);
    assert.equal(api.collected.stdout, "");
    assert.equal(api.collected.stderr, "warn\n");
    assert.equal(api.collected.exitCode, 0);
  });

  it("restores the spawn depth after an executor throws", async () => {
    let calls = 0;
    const program = buildSpawnProgram(async () => {
      calls += 1;
      throw new Error("boom");
    });
    const api = createMockProcessApi();
    await program(["php", "--version"], api);
    await program(["php", "--version"], api);
    assert.equal(calls, 2, "a failed spawn must not consume the depth budget");
    assert.equal(api.collected.exitCode, 1);
  });
});
