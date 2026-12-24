import assert from "node:assert/strict";
import { test } from "node:test";

import { blueprintSourceKey } from "../src/shared/paths.js";

// The shell resets the persisted /persist when the blueprint *source* changes, so
// loading a different blueprint in a tab installs fresh instead of replaying the
// previous env. blueprintSourceKey is the stable per-source identity it compares.
test("blueprintSourceKey: different blueprint => different key, same => same, bare => default", () => {
  const a = "https://x/?blueprint-url=https://h/a.json";
  const b = "https://x/?blueprint-url=https://h/b.json";

  assert.notEqual(blueprintSourceKey(a), blueprintSourceKey(b));
  assert.equal(blueprintSourceKey(a), blueprintSourceKey(a));
  assert.equal(blueprintSourceKey("https://x/"), "default");

  const i1 = "https://x/?blueprint-data=AAAA";
  const i2 = "https://x/?blueprint-data=BBBB";
  assert.notEqual(blueprintSourceKey(i1), blueprintSourceKey(i2));
  assert.notEqual(blueprintSourceKey(i1), blueprintSourceKey(a));

  // ?blueprint= is the other spelling of an inline blueprint, and wins.
  assert.equal(
    blueprintSourceKey("https://x/?blueprint=AAAA"),
    blueprintSourceKey(i1),
  );
  assert.equal(
    blueprintSourceKey("https://x/?blueprint=AAAA&blueprint-data=BBBB"),
    blueprintSourceKey(i1),
  );
  assert.match(blueprintSourceKey(i1), /^inline:[0-9a-z]+$/u);
});

// The database mode (?db=mysql, ADR-0037) is part of the source identity: the
// two modes keep separate databases, so a switch must boot clean. The default
// mode adds nothing, so keys stored by earlier sessions keep matching.
test("blueprintSourceKey: the MySQL database mode changes the key, the default mode does not", () => {
  const bare = "https://x/";
  const url = "https://x/?blueprint-url=https://h/a.json";
  const inline = "https://x/?blueprint-data=AAAA";

  assert.equal(blueprintSourceKey("https://x/?db=mysql"), "default|db:mysql");
  assert.equal(
    blueprintSourceKey(`${url}&db=mysql`),
    "url:https://h/a.json|db:mysql",
  );
  assert.equal(
    blueprintSourceKey(`${inline}&db=MySQL`),
    `${blueprintSourceKey(inline)}|db:mysql`,
  );

  for (const base of [bare, url, inline]) {
    const join = base.includes("?") ? "&" : "?";
    assert.notEqual(
      blueprintSourceKey(`${base}${join}db=mysql`),
      blueprintSourceKey(base),
    );
    // sqlite, an empty value and an unknown value are all the default mode
    for (const value of ["sqlite", "", "postgres"]) {
      assert.equal(
        blueprintSourceKey(`${base}${join}db=${value}`),
        blueprintSourceKey(base),
        value,
      );
    }
  }
});
