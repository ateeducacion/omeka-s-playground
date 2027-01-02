import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initCliConsole } from "../src/shell/cli-console.js";
import { installBrowser } from "./helpers/shell-dom.mjs";

function open(t, { ready = true, ...options } = {}) {
  const env = installBrowser(t, options);
  const sent = [];
  const site = { reloads: 0, available: true };
  const cli = initCliConsole({
    postToRemote: (message) => {
      sent.push(message);
      return site.available;
    },
    reloadSite: () => {
      site.reloads += 1;
      return true;
    },
    openPhpSettings: () => {},
  });
  cli.setPhpVersion("8.3");
  if (ready) cli.setReady(true);
  const $ = env.$;
  $("#console-toggle-button").click();
  const input = $("#console-input");
  return {
    ...env,
    cli,
    sent,
    site,
    input,
    entries: () => [...env.document.querySelectorAll(".console__entry")],
    type(text) {
      input.value = text;
      input.dispatchEvent(new env.happy.Event("input"));
    },
    key(key, target = input, extra = {}) {
      const event = new env.happy.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...extra,
      });
      target.dispatchEvent(event);
      return event;
    },
    run(command) {
      input.value = command;
      this.key("Enter");
      return sent.at(-1);
    },
    answer(id, result = {}) {
      cli.handleMessage({ kind: "cli-result", id, exitCode: 0, ...result });
    },
    suggestions: () =>
      $("#console-suggestions").hidden
        ? []
        : [...$("#console-suggestions").children],
  };
}

describe("console results", () => {
  it("ignores answers to other commands", (t) => {
    const c = open(t);
    c.cli.handleMessage({ kind: "cli-result", id: "early", stdout: "early" });
    const { id } = c.run("site:list");
    c.answer("another", { stdout: "other" });
    const again = c.entries()[0].querySelector("button");
    assert.match(c.entries()[0].textContent, /running…/);
    assert.equal(again.hidden, true);
    c.answer(id, { stdout: "mine", durationMs: 1149 });
    assert.match(c.entries()[0].textContent, /exit 0, 1\.1 s.*mine/s);
    assert.equal(again.hidden, false);
    c.answer(id, { stdout: "late" });
    assert.doesNotMatch(c.$("#console-output").textContent, /early|other|late/);
  });

  it("runs one command at a time", (t) => {
    const c = open(t);
    const { id } = c.run("site:list");
    assert.equal(c.$("#console-run").textContent, "Running…");
    assert.equal(c.$("#console-run").disabled, true);
    c.run("user:list");
    assert.equal(c.sent.length, 1);
    c.answer(id);
    c.entries()[0].querySelector("button").click();
    assert.equal(c.sent.at(-1).command, "site:list");
    assert.notEqual(c.sent.at(-1).id, id);
    assert.equal(c.entries().length, 2);
  });

  it("marks an error by the exit code, not by stderr", (t) => {
    const c = open(t);
    c.answer(c.run("site:list").id, { stderr: "Found 1 site(s)." });
    c.answer(c.run("nope").id, { stderr: "not found", exitCode: 127 });
    c.answer(c.run("site:list").id, { stderr: "crash", exitCode: null });
    c.answer(c.run("db:clear").id, {
      stderr: "needs MySQL",
      exitCode: null,
      blocked: true,
    });
    assert.deepEqual(
      c
        .entries()
        .map((entry) => [
          entry.classList.contains("is-error"),
          entry.classList.contains("is-blocked"),
          entry.querySelector(".console__status").textContent,
        ]),
      [
        [false, false, "exit 0, 0.0 s"],
        [true, false, "exit 127, 0.0 s"],
        [true, false, "failed"],
        [false, true, "not run"],
      ],
    );
  });

  it("inserts the output as text and keeps the alignment of tables", (t) => {
    const c = open(t);
    c.answer(c.run("<b>x</b>").id, {
      stdout: "\n  +--+\n  | <img src=x> |\n\n",
      stderr: "<i>e</i>",
    });
    const [entry] = c.entries();
    assert.equal(entry.querySelector("img, i, b"), null);
    assert.equal(
      entry.querySelector("pre").textContent,
      "  +--+\n  | <img src=x> |",
    );
  });

  it("shows the download and lets it be cancelled", (t) => {
    const c = open(t);
    const { id } = c.run("site:list");
    const button = c.$("#console-run");
    c.cli.handleMessage({ kind: "cli-progress", id, progress: 0.62 });
    const bar = c.document.querySelector("#console [role=progressbar]");
    assert.equal(bar.getAttribute("aria-valuenow"), "62");
    assert.equal(button.textContent, "Cancel");
    // Enter must not press the button.
    c.key("Enter");
    assert.equal(c.sent.length, 1);
    // More progress must not take the focus from the button.
    button.focus();
    c.cli.handleMessage({ kind: "cli-progress", id, progress: 0.7 });
    assert.equal(c.document.activeElement, button);
    button.click();
    assert.deepEqual(c.sent.at(-1), { kind: "cancel-cli", id });

    c.cli.handleMessage({ kind: "cli-progress", id, progress: null });
    assert.equal(button.textContent, "Running…");
    assert.equal(c.document.activeElement, c.input);
    assert.equal(c.document.querySelector("#console [role=progressbar]"), null);
  });

  it("fails at once without a site, and empties the output", (t) => {
    const c = open(t);
    c.site.available = false;
    c.run("site:list");
    assert.match(c.entries()[0].textContent, /failed.*not available/s);
    c.site.available = true;
    const { id } = c.run("user:list");
    c.$("#console-clear").click();
    // The running command stays.
    assert.equal(c.entries().length, 1);
    c.answer(id);
    c.$("#console-clear").click();
    assert.equal(c.entries().length, 0);
    assert.equal(c.$("#console-empty").hidden, false);
  });
});

describe("console keyboard", () => {
  it("moves through the suggestions and completes one with Tab", (t) => {
    const c = open(t);
    c.type("site:");
    const names = c
      .suggestions()
      .map((s) => s.querySelector(".console__suggestion-name").textContent);
    assert.deepEqual(names.slice(0, 3), [
      "site:list",
      "site:list-permissions",
      "site:add",
    ]);
    assert.match(c.suggestions()[2].textContent, /changes the site/);
    assert.equal(c.input.getAttribute("aria-expanded"), "true");
    c.key("ArrowUp");
    c.key("ArrowDown");
    c.key("ArrowDown");
    assert.equal(
      c.input.getAttribute("aria-activedescendant"),
      "console-suggestion-1",
    );
    assert.equal(c.key("Tab").defaultPrevented, true);
    assert.equal(c.input.value, "site:list-permissions ");
    assert.equal(c.suggestions().length, 0);
    // With no suggestion open, Tab moves the focus as usual.
    assert.equal(c.key("Tab").defaultPrevented, false);
  });

  it("closes the suggestions with Escape and picks one with a click", (t) => {
    const c = open(t);
    c.type("db:");
    assert.match(c.suggestions()[0].textContent, /not available here/);
    c.key("Escape");
    assert.equal(c.suggestions().length, 0);
    assert.equal(c.$("#console").hidden, false);
    c.type("site:l");
    c.suggestions()[0].click();
    assert.equal(c.input.value, "site:list ");
    c.type("site:list --json");
    assert.equal(c.suggestions().length, 0);
  });

  it("moves through the history with the arrows", (t) => {
    const c = open(t);
    for (const command of ["site:list", "user:list", "user:list"]) {
      c.answer(c.run(command).id);
    }
    const seen = ["ArrowUp", "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown"];
    assert.deepEqual(
      seen.map((key) => {
        c.key(key);
        return c.input.value;
      }),
      ["user:list", "site:list", "site:list", "user:list", ""],
    );
  });

  it("keeps the line being typed when the arrows leave it", (t) => {
    const c = open(t);
    c.type("site:add Draft");
    c.key("ArrowUp");
    c.key("ArrowDown");
    assert.equal(c.input.value, "site:add Draft");
    c.answer(c.run("user:list").id);
    c.type("site:add Draft");
    const seen = ["ArrowDown", "ArrowUp", "ArrowUp", "ArrowDown"];
    assert.deepEqual(
      seen.map((key) => {
        c.key(key);
        return c.input.value;
      }),
      ["site:add Draft", "user:list", "user:list", "site:add Draft"],
    );
  });

  it("opens and closes with Ctrl + backtick, and returns the focus", (t) => {
    const c = open(t);
    const dock = c.$("#console");
    const toggle = c.$("#console-toggle-button");
    assert.equal(c.document.activeElement, c.input);
    c.key("`", c.input, { ctrlKey: true });
    assert.equal(dock.hidden, true);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(c.document.activeElement, toggle);
    c.key("`", c.document.body);
    assert.equal(dock.hidden, true);
    c.key("Dead", c.document.body, { ctrlKey: true, code: "Backquote" });
    assert.equal(dock.hidden, false);
  });

  it("grows, shrinks and waits for the site", (t) => {
    const c = open(t, { ready: false });
    assert.equal(c.input.disabled, true);
    assert.equal(c.$("#console-run").disabled, true);
    const expand = c.$("#console-expand");
    expand.click();
    assert.equal(c.$("#console").classList.contains("is-tall"), true);
    assert.equal(expand.textContent, "Shrink");
    expand.click();
    assert.equal(expand.textContent, "Expand");
    c.cli.setReady(true);
    assert.equal(c.input.disabled, false);
  });
});
