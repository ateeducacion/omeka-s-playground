import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLI_COMMANDS,
  isCliPhpVersionSupported,
  parseCommandLine,
  resolveCliCommand,
} from "../src/shared/cli-commands.js";

describe("parseCommandLine", () => {
  it("splits at spaces and keeps what is quoted or escaped together", () => {
    for (const [line, expected] of [
      ["", []],
      ["  site:list \t --json\n", ["site:list", "--json"]],
      ['site:add "My site"', ["site:add", "My site"]],
      ["site:add 'My \"best\" site'", ["site:add", 'My "best" site']],
      ["site:add My\\ site", ["site:add", "My site"]],
      ['a "b \\"c\\" \\\\ \\n"', ["a", 'b "c" \\ \\n']],
      ["a 'b\\'", ["a", "b\\"]],
      ["a \"\" ''", ["a", "", ""]],
      ["--slug=\"a b\"'c'd", ["--slug=a bcd"]],
      ["a \\", ["a", "\\"]],
    ]) {
      assert.deepEqual(parseCommandLine(line), expected, line);
    }
  });

  it("treats shell syntax as plain text", () => {
    assert.deepEqual(parseCommandLine("a | b; $(c) > d `e` $HOME *"), [
      "a",
      "|",
      "b;",
      "$(c)",
      ">",
      "d",
      "`e`",
      "$HOME",
      "*",
    ]);
  });

  it("rejects quotes that are not closed, and NUL", () => {
    assert.throws(() => parseCommandLine('site:add "My'), /" that is not/);
    assert.throws(() => parseCommandLine("site:add 'My"), /' that is not/);
    assert.throws(() => parseCommandLine("site:list --\0"), /not allowed/);
  });
});

describe("resolveCliCommand", () => {
  it("returns the arguments of a listed command", () => {
    assert.deepEqual(resolveCliCommand('omeka-s-cli site:add "My site"'), {
      access: "write",
      args: ["site:add", "My site"],
    });
    assert.deepEqual(resolveCliCommand("site:list --json"), {
      access: "read",
      args: ["site:list", "--json"],
    });
  });

  it("reports quotes that are not closed as an error of the user", () => {
    const { result } = resolveCliCommand('site:add "My');
    assert.equal(result.exitCode, null);
    assert.match(result.stderr, /not closed/);
  });

  it("answers 127 to a command that is not listed", () => {
    for (const line of [
      "nope",
      "toString",
      "--color never db:clear",
      "SITE:LIST",
    ]) {
      assert.equal(resolveCliCommand(line).result.exitCode, 127, line);
    }
  });

  it("gives the reason of a blocked command", () => {
    const { result } = resolveCliCommand("db:clear");
    assert.equal(result.blocked, true);
    assert.equal(result.exitCode, null);
    assert.match(result.stderr, /^db:clear needs a MySQL server/);
    assert.equal(
      resolveCliCommand("module:download Mapping").result.blocked,
      true,
    );
  });

  it("refuses the options that the worker sets", () => {
    for (const option of [
      "--",
      "-b",
      "-b=/tmp",
      "-b/tmp",
      "-qb",
      "--base-path",
      "--base-path=/tmp",
      '"--base-path"',
    ]) {
      const { result, args } = resolveCliCommand(`site:list ${option} /tmp`);
      assert.equal(args, undefined, option);
      assert.match(result.stderr, /not allowed/, option);
    }
    assert.ok(resolveCliCommand("item:list -p a=b --public -- -").result);
    assert.ok(resolveCliCommand("item:list -p a=b --public").args);
  });

  it("lists the catalogue as help", () => {
    for (const line of ["help", "omeka-s-cli", "--help", "-h"]) {
      const { result } = resolveCliCommand(line);
      assert.equal(result.exitCode, 0);
      for (const { name } of CLI_COMMANDS) {
        assert.ok(result.stdout.includes(`  ${name} `), name);
      }
    }
  });
});

describe("CLI_COMMANDS", () => {
  it("has one complete entry per command", () => {
    const names = CLI_COMMANDS.map((entry) => entry.name);
    assert.equal(new Set(names).size, names.length);
    for (const entry of CLI_COMMANDS) {
      assert.ok(entry.description, entry.name);
      assert.ok(["read", "write", "blocked"].includes(entry.access));
      assert.equal(Boolean(entry.reason), entry.access === "blocked");
    }
  });
});

it("knows the PHP versions that can run the CLI", () => {
  assert.deepEqual(
    ["7.4", "8.1", "8.2", "8.5", "9.0", undefined].map(
      isCliPhpVersionSupported,
    ),
    [false, false, true, true, true, false],
  );
});
