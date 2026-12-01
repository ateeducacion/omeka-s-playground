import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  declaresSharedSchema,
  exportBlueprintPayload,
  loadBlueprintDocument,
  normalizeBlueprint,
  parseImportedBlueprintPayload,
  SHARED_BLUEPRINT_SCHEMA_URL,
} from "../src/shared/blueprint.js";
import {
  BlueprintImportError,
  BlueprintSchemaError,
  fetchJsonDocument,
  parseJsonc,
  resolveBlueprintImports,
  resolveReference,
  withoutImportReferences,
} from "../src/shared/blueprint-imports.js";
import * as schema from "../src/shared/blueprint-schema.js";

// `$import`, `vocabularies` and `resourceTemplates` of the shared Omeka S
// blueprint format, and the shared-schema validation.

const config = {
  siteTitle: "Test",
  locale: "en_US",
  timezone: "UTC",
  admin: { username: "admin", email: "admin@example.com", password: "pw" },
};
const ROOT = "https://example.org/repo/blueprint.json";

// A fake network: URL -> parsed JSON (or an Error to throw).
function fakeFetch(documents) {
  const fetched = [];
  const fetchJson = async (url) => {
    fetched.push(url);
    if (!(url in documents)) {
      throw new Error("HTTP 404");
    }
    const value = documents[url];
    if (value instanceof Error) {
      throw value;
    }
    return structuredClone(value);
  };
  return { fetchJson, fetched };
}

const load = (document, documents = {}, options = {}) =>
  loadBlueprintDocument(document, config, {
    baseUrl: ROOT,
    fetchJson: fakeFetch(documents).fetchJson,
    schema,
    ...options,
  });

const shared = (blueprint) => ({
  $schema: SHARED_BLUEPRINT_SCHEMA_URL,
  ...blueprint,
});

const vocabulary = (extra = {}) => ({
  prefix: "ex",
  namespaceUri: "https://example.org/ns#",
  label: "Example",
  source: "./vocab.ttl",
  ...extra,
});

describe("$import", () => {
  it("splices a relative import in place, resolved against the blueprint", async () => {
    const result = await load(
      { modules: ["A", { $import: "./partials/modules.json" }, "D"] },
      { "https://example.org/repo/partials/modules.json": ["B", "C"] },
    );
    assert.deepEqual(
      result.modules.map((module) => module.name),
      ["A", "B", "C", "D"],
    );
  });

  it("resolves nested imports and their assets against the file that declares them", async () => {
    const result = await load(
      { vocabularies: [{ $import: "./partials/vocabularies.json" }] },
      {
        "https://example.org/repo/partials/vocabularies.json": [
          { $import: "../shared/more.json" },
          vocabulary({ source: "rdf/ex.ttl" }),
        ],
        "https://example.org/repo/shared/more.json": vocabulary({
          prefix: "other",
          namespaceUri: "https://example.org/other#",
          source: "./other.rdf",
        }),
      },
    );
    assert.deepEqual(
      result.vocabularies.map((entry) => entry.source),
      [
        "https://example.org/repo/shared/other.rdf",
        "https://example.org/repo/partials/rdf/ex.ttl",
      ],
    );
  });

  it("resolves relative sources of inline entries against the blueprint URL", async () => {
    const result = await load({
      files: [{ source: "./config/a.php", destination: "config/a.php" }],
      resourceTemplates: [{ source: "templates/book.json" }],
      vocabularies: [vocabulary()],
    });
    assert.equal(
      result.files[0].source,
      "https://example.org/repo/config/a.php",
    );
    assert.equal(
      result.resourceTemplates[0].source,
      "https://example.org/repo/templates/book.json",
    );
    assert.equal(
      result.vocabularies[0].source,
      "https://example.org/repo/vocab.ttl",
    );
  });

  it("imports absolute URLs and GitHub file references from a blueprint without URL", async () => {
    const { fetchJson, fetched } = fakeFetch({
      "https://cdn.example.org/themes.json": ["freedom"],
      "https://raw.githubusercontent.com/owner/repo/v1/users.json": [
        { email: "e@example.org" },
      ],
    });
    const result = await loadBlueprintDocument(
      {
        themes: [{ $import: "https://cdn.example.org/themes.json#ignored" }],
        users: [{ $import: "gh:owner/repo@v1:users.json" }],
      },
      config,
      { fetchJson },
    );
    assert.deepEqual(fetched, [
      "https://cdn.example.org/themes.json",
      "https://raw.githubusercontent.com/owner/repo/v1/users.json",
    ]);
    assert.equal(result.themes[0].name, "freedom");
    assert.equal(result.users.at(-1).email, "e@example.org");
  });

  it("converts repository references like Omeka-S-Cli", () => {
    assert.equal(
      resolveReference("https://github.com/o/r/blob/main/a/b.json#L3", null),
      "https://raw.githubusercontent.com/o/r/main/a/b.json",
    );
    assert.equal(
      resolveReference("gh:o/r:b.json", null),
      "https://raw.githubusercontent.com/o/r/HEAD/b.json",
    );
    assert.equal(
      resolveReference("gl:group/sub/r@v2:b.json", null),
      "https://gitlab.com/group/sub/r/-/raw/v2/b.json",
    );
    assert.equal(
      resolveReference("./x.json", "gh:o/r@v1:dir/blueprint.json"),
      "https://raw.githubusercontent.com/o/r/v1/dir/x.json",
    );
  });

  it("reads gh:owner/repo#ref:path as an add-on shorthand, not as a file", () => {
    assert.throws(
      () => resolveReference("gh:o/r#v1:a.json", null),
      /unsupported scheme/u,
    );
    assert.throws(
      () => resolveReference("gl:group/r#v1:a.json", null),
      /unsupported scheme/u,
    );
  });

  it("converts repository file references without a blueprint URL", async () => {
    const result = await resolveBlueprintImports({
      files: [{ source: "gh:o/r@v1:a.php", destination: "config/a.php" }],
      items: [
        {
          title: "Repo media",
          media: [{ url: "gh:o/r@v1:img.png" }, { url: "gl:g/r:b.png" }],
        },
      ],
    });
    assert.equal(
      result.files[0].source,
      "https://raw.githubusercontent.com/o/r/v1/a.php",
    );
    assert.deepEqual(
      result.items[0].media.map((media) => media.url),
      [
        "https://raw.githubusercontent.com/o/r/v1/img.png",
        "https://gitlab.com/g/r/-/raw/HEAD/b.png",
      ],
    );
  });

  it("keeps relative paths inside the blueprint folder", async () => {
    const { fetchJson } = fakeFetch({
      "https://example.org/repo/lists/modules.json": [
        { name: "Up", source: "../zips/Up.zip" },
      ],
      "https://example.org/repo/lists/escape.json": [
        { name: "Out", source: "../../Out.zip" },
      ],
      "https://cdn.example.org/shared/files.json": [
        { source: "./a.php", destination: "config/a.php" },
      ],
      "https://cdn.example.org/shared/escape.json": [
        { source: "../b.php", destination: "config/b.php" },
      ],
    });
    const resolve = (document) =>
      resolveBlueprintImports(document, { baseUrl: ROOT, fetchJson });

    const result = await resolve({
      modules: [{ $import: "./lists/modules.json" }],
      files: [{ $import: "https://cdn.example.org/shared/files.json" }],
    });
    assert.equal(
      result.modules[0].source,
      "https://example.org/repo/zips/Up.zip",
    );
    // a file imported by URL is its own root
    assert.equal(
      result.files[0].source,
      "https://cdn.example.org/shared/a.php",
    );

    for (const document of [
      { files: [{ source: "../a.php", destination: "config/a.php" }] },
      { items: [{ title: "Up", media: [{ url: "../m.png" }] }] },
      { modules: [{ $import: "../lists.json" }] },
      { modules: [{ $import: "./lists/escape.json" }] },
      { files: [{ $import: "https://cdn.example.org/shared/escape.json" }] },
    ]) {
      await assert.rejects(
        () => resolve(document),
        /outside the blueprint folder/u,
        JSON.stringify(document),
      );
    }
  });

  it("does not let a repository reference leave its repository", () => {
    for (const reference of [
      "gh:trusted/..@attacker:evil/main/evil.php",
      "gl:trusted/../attacker/repo:f",
      "gh:o/r:../../x/y/main/evil.php",
      "gh:o/r@v1:a/%2E%2E/b.json",
      "https://github.com/o/r/blob/main/../../x/y/blob/main/a.json",
    ]) {
      assert.throws(
        () => resolveReference(reference, null),
        /would leave its repository/u,
        reference,
      );
    }
  });

  it("gives a file the same root whatever the import order", async () => {
    const { fetchJson } = fakeFetch({
      "https://example.org/repo/sub/q.json": [
        { name: "Q", source: "../x.zip" },
      ],
      "https://example.org/repo/sub/p.json": [{ $import: "./q.json" }],
    });
    const viaRoot = { $import: "./sub/q.json" };
    // p is imported by URL, so it and q (relative to p) have the root sub/
    const viaUrl = { $import: "https://example.org/repo/sub/p.json" };
    for (const modules of [
      [viaRoot, viaUrl],
      [viaUrl, viaRoot],
    ]) {
      await assert.rejects(
        () =>
          resolveBlueprintImports({ modules }, { baseUrl: ROOT, fetchJson }),
        /"\.\.\/x\.zip" is outside the blueprint folder https:\/\/example\.org\/repo\/sub\//u,
      );
    }
  });

  it("does not let .. past the host root escape a blueprint at the root", async () => {
    await assert.rejects(
      () =>
        resolveBlueprintImports(
          { files: [{ source: "../../x.php", destination: "config/x.php" }] },
          { baseUrl: "https://example.org/blueprint.json" },
        ),
      /outside the blueprint folder https:\/\/example\.org\//u,
    );
  });

  it("checks x-playground content and names the media that leaves the root", async () => {
    await assert.rejects(
      () =>
        resolveBlueprintImports(
          {
            "x-playground": {
              items: [{ source: "./a.jsonld", media: [{ url: "../m.png" }] }],
            },
          },
          { baseUrl: ROOT },
        ),
      /^BlueprintImportError: Blueprint items media url in https:\/\/example\.org\/repo\/blueprint\.json: "\.\.\/m\.png" is outside/u,
    );
  });

  it("reports a non-string $import outside the shared schema as an import error", async () => {
    const { fetchJson } = fakeFetch({});
    await assert.rejects(
      () =>
        resolveBlueprintImports(
          { modules: [{ $import: 5 }] },
          { baseUrl: ROOT, fetchJson },
        ),
      { name: "BlueprintImportError" },
    );
  });

  it("rejects a relative import when the blueprint has no URL", async () => {
    await assert.rejects(
      loadBlueprintDocument({ modules: [{ $import: "./m.json" }] }, config, {
        fetchJson: fakeFetch({}).fetchJson,
      }),
      (error) =>
        error instanceof BlueprintImportError &&
        /"\.\/m\.json" cannot be resolved/u.test(error.message),
    );
  });

  it("rejects absolute paths and file: URLs, as Omeka-S-Cli does", () => {
    for (const reference of [
      "/etc/passwd",
      "\\\\server\\share.json",
      "C:\\blueprints\\a.json",
      "file:///etc/passwd",
    ]) {
      assert.throws(
        () => resolveReference(reference, ROOT),
        /is an absolute path or a file: URL/u,
        reference,
      );
    }
  });

  it("rejects absolute paths and file: URLs in sources of a blueprint without URL too", async () => {
    for (const blueprint of [
      { files: [{ source: "/etc/passwd", destination: "x" }] },
      { files: [{ source: "file:///etc/passwd", destination: "x" }] },
      { vocabularies: [vocabulary({ source: "C:\\rdf\\v.ttl" })] },
      { resourceTemplates: [{ source: "/templates/t.json" }] },
      { modules: [{ name: "M", source: "/tmp/M.zip" }] },
    ]) {
      await assert.rejects(
        loadBlueprintDocument(blueprint, config, {
          fetchJson: fakeFetch({}).fetchJson,
        }),
        (error) =>
          error instanceof BlueprintImportError &&
          /is an absolute path or a file: URL/u.test(error.message),
        JSON.stringify(blueprint),
      );
    }
    // relative sources without a base URL keep resolving against the page
    const result = await loadBlueprintDocument(
      { files: [{ source: "./a.php", destination: "a.php" }] },
      config,
      { fetchJson: fakeFetch({}).fetchJson },
    );
    assert.equal(result.files[0].source, "./a.php");
  });

  it("resolves a local ZIP of a module or theme against its file, not URLs or gh:", async () => {
    const result = await load(
      {
        modules: [
          { name: "Local", source: "./zips/Local-1.0.zip" },
          { name: "Remote", source: "https://e.org/Remote.zip" },
          { name: "Repo", source: "gh:owner/repo" },
        ],
        themes: [{ $import: "partials/themes.json" }],
      },
      {
        "https://example.org/repo/partials/themes.json": [
          { name: "local-theme", source: "../zips/theme.zip" },
        ],
      },
    );
    assert.deepEqual(
      result.modules.map((module) => module.source.url),
      [
        "https://example.org/repo/zips/Local-1.0.zip",
        "https://e.org/Remote.zip",
        "https://github.com/owner/repo/archive/HEAD.zip",
      ],
    );
    assert.equal(
      result.themes[0].source.url,
      "https://example.org/repo/zips/theme.zip",
    );
  });

  it("rejects schemes other than http(s)", () => {
    for (const reference of ["ftp://e.org/a.json", "data:,[]"]) {
      assert.throws(
        () => resolveReference(reference, ROOT),
        /unsupported scheme/u,
        reference,
      );
    }
  });

  it("detects cycles, naming the chain", async () => {
    await assert.rejects(
      load(
        { items: [{ $import: "a.json" }] },
        {
          "https://example.org/repo/a.json": [{ $import: "b.json" }],
          "https://example.org/repo/b.json": [{ $import: "./a.json" }],
        },
      ),
      {
        name: "BlueprintImportError",
        message:
          "Circular $import: https://example.org/repo/blueprint.json -> https://example.org/repo/a.json -> https://example.org/repo/b.json -> https://example.org/repo/a.json",
      },
    );
  });

  it("allows the same document to be imported twice without a cycle", async () => {
    const result = await load(
      { itemSets: [{ $import: "s.json" }], items: [{ $import: "s.json" }] },
      { "https://example.org/repo/s.json": [{ title: "T" }] },
    );
    assert.equal(result.itemSets[0].title, "T");
    assert.equal(result.items[0].title, "T");
  });

  it("reports failed downloads and invalid content with the source", async () => {
    await assert.rejects(
      load({ modules: [{ $import: "missing.json" }] }),
      /Unable to import https:\/\/example\.org\/repo\/missing\.json \(modules in https:\/\/example\.org\/repo\/blueprint\.json\): HTTP 404/u,
    );
    await assert.rejects(
      load(
        { modules: [{ $import: "n.json" }] },
        { "https://example.org/repo/n.json": 42 },
      ),
      /Imported modules document https:\/\/example\.org\/repo\/n\.json must be a JSON list or object/u,
    );
  });

  it("checks imported documents against the schema when the blueprint declares it", async () => {
    const documents = {
      "https://example.org/repo/v.json": [{ prefix: "ex" }],
    };
    await assert.rejects(
      load(shared({ vocabularies: [{ $import: "v.json" }] }), documents),
      (error) =>
        error instanceof BlueprintSchemaError &&
        error.message.includes("https://example.org/repo/v.json") &&
        error.message.includes("must have required property 'source'"),
    );
  });

  it("rejects a reference with other properties when the blueprint declares the shared schema", async () => {
    const documents = { "https://example.org/repo/m.json": ["A"] };
    for (const entry of [
      { $import: "m.json", unexpected: true },
      { $import: 42 },
    ]) {
      await assert.rejects(
        load(shared({ modules: [entry] }), documents),
        (error) =>
          error instanceof BlueprintSchemaError &&
          /a reference holds only a "\$import" string/u.test(error.message),
        JSON.stringify(entry),
      );
    }
    // in settings too
    await assert.rejects(
      load(shared({ settings: [{ $import: "t.json", x: 1 }] }), {
        "https://example.org/repo/t.json": { a: 1 },
      }),
      /unexpected: x/u,
    );
    // in an imported document, its own schema check names that file
    await assert.rejects(
      load(shared({ settings: [{ $import: "s.json" }] }), {
        "https://example.org/repo/s.json": [{ $import: "t.json", x: 1 }],
        "https://example.org/repo/t.json": { a: 1 },
      }),
      (error) =>
        error instanceof BlueprintSchemaError &&
        error.message.includes("https://example.org/repo/s.json"),
    );
  });

  it("merges imported settings in order, nested ones included", async () => {
    const result = await load(
      {
        settings: [{ a: 1, b: 1 }, { $import: "settings.json" }, { c: 3 }],
      },
      {
        "https://example.org/repo/settings.json": [
          { b: 2, c: 2 },
          { $import: "more/settings.json" },
        ],
        "https://example.org/repo/more/settings.json": { d: 4 },
      },
    );
    assert.deepEqual(result.settings, { a: 1, b: 2, c: 3, d: 4 });
  });

  it("refuses an $import where the format does not allow one", () => {
    assert.throws(
      () => normalizeBlueprint({ sites: [{ $import: "s.json" }] }, config),
      /Blueprint sites has an unresolved \$import "s\.json"/u,
    );
    assert.throws(
      () => normalizeBlueprint({ settings: { $import: "s.json" } }, config),
      /unresolved \$import/u,
    );
  });

  it("leaves a blueprint without imports as it was", async () => {
    const document = { modules: ["A"], settings: { x: 1 } };
    assert.deepEqual(
      await resolveBlueprintImports(document, {
        fetchJson: fakeFetch({}).fetchJson,
      }),
      document,
    );
  });
});

describe("duplicates (Omeka-S-Cli 0.18)", () => {
  it("merges a later entry into an imported one, which keeps its position", async () => {
    const result = await load(
      {
        modules: [
          { $import: "modules.json" },
          { name: "common", version: "2" },
        ],
      },
      {
        "https://example.org/repo/modules.json": [
          { name: "Common", version: "1", state: "install" },
          "Log",
        ],
      },
    );
    assert.deepEqual(
      result.modules.map((module) => [
        module.name,
        module.version,
        module.state,
      ]),
      [
        // shallow merge: the version changes, the state is kept
        ["common", "2", "install"],
        ["Log", undefined, "activate"],
      ],
    );
  });

  it("identifies vocabularies by namespace URI and templates by label only", () => {
    const result = normalizeBlueprint(
      {
        vocabularies: [
          vocabulary({ label: "First" }),
          vocabulary({ prefix: "ex2", label: "Second" }),
        ],
        resourceTemplates: [
          { source: "https://e.org/a.json" },
          { source: "https://e.org/b.json", label: "Book" },
          { source: "https://e.org/a.json", ignoreDeps: true },
          { source: "https://e.org/c.json", label: "book" },
        ],
      },
      config,
    );
    assert.deepEqual(
      result.vocabularies.map((entry) => entry.label),
      ["Second"],
    );
    assert.deepEqual(
      result.resourceTemplates.map((entry) => [entry.source, entry.ignoreDeps]),
      [
        ["https://e.org/a.json", false],
        ["https://e.org/c.json", false],
        ["https://e.org/a.json", true],
      ],
    );
  });

  it("identifies users by email and content by title; files have no identity", () => {
    const result = normalizeBlueprint(
      {
        users: [
          { email: "a@e.org", role: "editor" },
          { email: "a@e.org", role: "author" },
        ],
        files: [
          { source: "https://e.org/1", destination: "x" },
          { source: "https://e.org/2", destination: "x" },
        ],
        itemSets: [{ title: "S", description: "1" }, { title: "S" }],
        items: [
          { title: "I", creator: "1" },
          { title: "I", creator: "2" },
        ],
      },
      config,
    );
    assert.deepEqual(
      result.users
        .filter((user) => user.email === "a@e.org")
        .map((user) => user.role),
      ["author"],
    );
    assert.deepEqual(
      result.files.map((file) => file.source),
      ["https://e.org/1", "https://e.org/2"],
    );
    assert.equal(result.itemSets.length, 1);
    assert.equal(result.itemSets[0].description, "1");
    assert.equal(result.items[0].creator, "2");
  });
});

describe("vocabularies and resourceTemplates", () => {
  it("keeps every vocabulary field of the shared format", () => {
    const entry = vocabulary({
      source: "https://e.org/v.rdf",
      comment: "c",
      format: "rdfxml",
      lang: "en",
      labelProperty: "http://www.w3.org/2004/02/skos/core#prefLabel",
      commentProperty: "http://www.w3.org/2004/02/skos/core#definition",
    });
    const [normalized] = normalizeBlueprint(
      { vocabularies: [entry] },
      config,
    ).vocabularies;
    assert.deepEqual(normalized, entry);
  });

  it("requires source, namespaceUri, prefix and label", () => {
    for (const field of ["source", "namespaceUri", "prefix", "label"]) {
      assert.throws(
        () =>
          normalizeBlueprint(
            { vocabularies: [vocabulary({ [field]: "" })] },
            config,
          ),
        new RegExp(`requires "${field}"`, "u"),
      );
    }
    assert.throws(
      () => normalizeBlueprint({ resourceTemplates: [{ label: "x" }] }, config),
      /resource template requires "source"/u,
    );
  });

  it("normalizes idempotently and exports in the shared format", () => {
    const blueprint = {
      vocabularies: [vocabulary({ source: "https://e.org/v.ttl" })],
      resourceTemplates: [{ source: "https://e.org/t.json", label: "T" }],
    };
    const once = normalizeBlueprint(blueprint, config);
    assert.deepEqual(normalizeBlueprint(once, config), once);
    const exported = exportBlueprintPayload(config, blueprint);
    assert.deepEqual(exported.vocabularies, once.vocabularies);
    assert.deepEqual(exported.resourceTemplates, [
      { source: "https://e.org/t.json", label: "T", ignoreDeps: false },
    ]);
    assert.deepEqual(schema.validateBlueprintSchema(exported), []);
  });
});

describe("shared schema", () => {
  it("validates blueprints that declare the shared schema", async () => {
    assert.ok(declaresSharedSchema(shared({})));
    assert.ok(
      declaresSharedSchema({
        $schema:
          "https://omeka-s-contrib.github.io/omeka-s-blueprints/schema/v0.1.0/blueprint-schema.json",
      }),
    );
    await assert.rejects(
      load(shared({ siteOptions: { title: "Legacy key" } })),
      (error) =>
        error instanceof BlueprintSchemaError &&
        /must NOT have additional properties/u.test(error.message),
    );
  });

  it("only warns for the earlier Playground format", async () => {
    const result = await load({ siteOptions: { title: "Legacy key" } });
    assert.equal(result.siteOptions.title, "Legacy key");
  });

  it("keeps the local schema copy in step with the URL blueprints declare", () => {
    assert.equal(
      schema.SHARED_BLUEPRINT_SCHEMA_ID,
      SHARED_BLUEPRINT_SCHEMA_URL,
    );
  });

  it("validates the default blueprint export", () => {
    assert.deepEqual(
      schema.validateBlueprintSchema(exportBlueprintPayload(config, {})),
      [],
    );
  });
});

describe("editor and uploaded blueprints", () => {
  it("checks a document with absolute imports without fetching them", () => {
    const document = {
      modules: ["A", { $import: "https://e.org/m.json" }],
      settings: [{ $import: "https://e.org/s.json" }],
    };
    assert.deepEqual(withoutImportReferences(document), {
      modules: ["A"],
      settings: [],
    });
    const parsed = parseImportedBlueprintPayload(document, config);
    assert.equal(parsed.type, "blueprint");
    assert.deepEqual(parsed.blueprint, document);
  });

  it("rejects a reference with other properties as loading would, with the shared schema", () => {
    const document = shared({
      modules: [{ $import: "https://e.org/m.json", unexpected: true }],
    });
    assert.throws(
      () => withoutImportReferences(document, { strict: true }),
      (error) =>
        error instanceof BlueprintSchemaError &&
        /unexpected: unexpected/u.test(error.message),
    );
    assert.throws(
      () => parseImportedBlueprintPayload(document, config),
      BlueprintSchemaError,
    );
    // the earlier Playground format is not held to the shared schema
    const legacy = { modules: [{ $import: "https://e.org/m.json", x: 1 }] };
    assert.deepEqual(withoutImportReferences(legacy).modules, []);
  });

  it("rejects relative imports that could never be resolved", () => {
    assert.throws(
      () => withoutImportReferences({ items: [{ $import: "./i.json" }] }),
      /cannot be resolved/u,
    );
  });
});

describe("JSONC", () => {
  it("accepts comments and trailing commas, as Omeka-S-Cli does", () => {
    const text = `{
      // modules
      "modules": ["A", /* inline */ "B",],
      "meta": { "title": "a // not a comment, /* nor this */", },
      "settings": { "x": "quote \\" // still a string" }, // trailing
    }`;
    assert.deepEqual(parseJsonc(text), {
      modules: ["A", "B"],
      meta: { title: "a // not a comment, /* nor this */" },
      settings: { x: 'quote " // still a string' },
    });
  });

  it("still rejects what is not JSON", () => {
    for (const text of [
      "{ a: 1 }",
      "[1,,2]",
      "/* open",
      "[1] x",
      // a trailing comma needs a value before it
      "{,}",
      "[,]",
      "[ /* c */ , ]",
      "[1,,]",
      '{"a": {,}}',
    ]) {
      assert.throws(() => parseJsonc(text), SyntaxError, text);
    }
  });

  it("reads fetched blueprints and imports as JSONC", async (t) => {
    t.mock.method(
      globalThis,
      "fetch",
      async () => new Response('[ "A", // first\n "B", ]'),
    );
    assert.deepEqual(await fetchJsonDocument("https://e.org/m.jsonc"), [
      "A",
      "B",
    ]);
  });
});

describe("sites (Omeka-S-Cli 0.18)", () => {
  it("imports sites and merges a repeated slug or title into the first one", async () => {
    const result = await load(
      {
        sites: [
          { $import: "sites.json" },
          { slug: "main", title: "Main (renamed)", isPublic: false },
        ],
      },
      {
        "https://example.org/repo/sites.json": [
          { title: "Main", slug: "main", theme: "default" },
          { title: "Other" },
        ],
      },
    );
    assert.deepEqual(
      result.sites.map((site) => [site.slug, site.title, site.isPublic]),
      [
        ["main", "Main (renamed)", false],
        ["", "Other", true],
      ],
    );
  });

  it("resolves a nested $import inside an imported sites document", async () => {
    const result = await load(shared({ sites: [{ $import: "sites.json" }] }), {
      "https://example.org/repo/sites.json": [
        { $import: "more/sites.json" },
        { title: "A", slug: "a" },
      ],
      "https://example.org/repo/more/sites.json": { title: "B", slug: "b" },
    });
    assert.deepEqual(
      result.sites.map((site) => site.slug),
      ["b", "a"],
    );
  });

  it("still rejects an invalid site inside a nested sites document", async () => {
    await assert.rejects(
      load(shared({ sites: [{ $import: "sites.json" }] }), {
        "https://example.org/repo/sites.json": [{ $import: "more.json" }],
        "https://example.org/repo/more.json": [{ slug: "no-title" }],
      }),
      /Imported sites document https:\/\/example\.org\/repo\/more\.json does not match/u,
    );
  });

  it("checks imported sites against the site list of the schema", async () => {
    await assert.rejects(
      load(shared({ sites: [{ $import: "sites.json" }] }), {
        "https://example.org/repo/sites.json": [{ slug: "no-title" }],
      }),
      /Imported sites document https:\/\/example\.org\/repo\/sites\.json does not match the shared blueprint schema: \/0 must have required property 'title'/u,
    );
  });
});

describe("cross-references (Omeka-S-Cli 0.18)", () => {
  it("are reported with the schema errors of a shared-format blueprint", async () => {
    await assert.rejects(
      load(
        shared({
          install: { admin: { email: "boss@e.org" } },
          users: [{ email: "editor@e.org" }],
          itemSets: [{ title: "Set" }],
          items: [{ title: "I", itemSets: ["set", "Missing"] }],
          sites: [
            {
              title: "S",
              slug: "bad slug",
              theme: "freedom",
              permissions: [
                { user: "boss@e.org" },
                { user: "editor@e.org" },
                { user: "nobody@e.org" },
              ],
            },
          ],
        }),
      ),
      (error) =>
        error instanceof BlueprintSchemaError &&
        error.message.includes(
          "items[0]: references unknown item set 'Missing'",
        ) &&
        error.message.includes("site 'S': invalid slug 'bad slug'") &&
        error.message.includes(
          "site 'S': theme 'freedom' is not declared in themes",
        ) &&
        error.message.includes(
          "site 'S': permission references unknown user 'nobody@e.org'",
        ) &&
        !error.message.includes("'set'") &&
        !error.message.includes("boss@e.org"),
    );
  });

  it("are only warnings for the earlier Playground format", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const result = await load({
      items: [{ title: "I", itemSets: ["Missing"] }],
    });
    assert.equal(result.items[0].itemSets[0], "Missing");
    assert.match(warn.mock.calls[0].arguments[0], /unknown item set/u);
  });

  it("accept the theme of a site when themes declares it", () => {
    assert.deepEqual(
      schema.validateBlueprintReferences({
        themes: ["Freedom"],
        sites: [
          { title: "S", theme: "freedom" },
          { title: "D", theme: "default" },
        ],
      }),
      [],
    );
  });
});

describe("item content", () => {
  it("resolves media URLs against the blueprint that declares them", async () => {
    const result = await load(
      shared({
        items: [
          {
            title: "Inline",
            media: [
              { url: "./media/a.png" },
              { url: "https://cdn.example.org/b.png" },
            ],
          },
          { $import: "./content/items.json" },
        ],
      }),
      {
        "https://example.org/repo/content/items.json": [
          { title: "Imported", media: [{ url: "../media/c.png" }] },
        ],
      },
    );
    assert.deepEqual(
      result.items.map((item) => item.media.map((media) => media.url)),
      [
        [
          "https://example.org/repo/media/a.png",
          "https://cdn.example.org/b.png",
        ],
        ["https://example.org/repo/media/c.png"],
      ],
    );
  });

  it("reads portable JSON-LD sources from x-playground, after the shared entries", async () => {
    const result = await load(
      shared({
        itemSets: [{ title: "Postcards" }],
        items: [{ title: "Market square" }],
        "x-playground": {
          itemSets: [{ source: "./content/sets/photographs.jsonld" }],
          items: [
            {
              source: "./content/items/harbour.jsonld",
              sites: ["collections"],
              media: [{ url: "./content/media/harbour.png" }],
            },
          ],
        },
      }),
    );
    assert.deepEqual(
      result.itemSets.map((entry) => entry.title || entry.source),
      ["Postcards", "https://example.org/repo/content/sets/photographs.jsonld"],
    );
    assert.deepEqual(result.items[1], {
      source: "https://example.org/repo/content/items/harbour.jsonld",
      title: "",
      sites: ["collections"],
      media: [
        {
          type: "url",
          url: "https://example.org/repo/content/media/harbour.png",
          title: "",
          altText: "",
        },
      ],
      onError: "fail",
    });

    // the normalized blueprint (handed to the worker) normalizes to itself
    assert.deepEqual(normalizeBlueprint(result, config).items, result.items);
    // and exports to the shared lists, as the shared format now writes them
    const exported = exportBlueprintPayload(config, result);
    assert.deepEqual(
      exported.items.map((item) => item.title || item.source),
      [
        "Market square",
        "https://example.org/repo/content/items/harbour.jsonld",
      ],
    );
    assert.deepEqual(exported.items[1], {
      source: "https://example.org/repo/content/items/harbour.jsonld",
      sites: ["collections"],
      media: result.items[1].media,
    });
    assert.equal(exported["x-playground"].items, undefined);
    assert.equal(schema.validateBlueprintSchema(exported).length, 0);
  });

  it("reads portable JSON-LD sources from the shared lists, in list order", async () => {
    const result = await load(
      shared({
        itemSets: [
          { source: "./content/sets/photographs.jsonld", title: "Photographs" },
          { title: "Postcards", onError: "skip" },
        ],
        items: [
          { source: "./content/items/harbour.jsonld", onError: "skip" },
          { title: "Street", itemSets: ["Photographs"] },
        ],
      }),
    );
    assert.deepEqual(
      result.itemSets.map((entry) => [entry.title, entry.onError]),
      [
        ["Photographs", "fail"],
        ["Postcards", "skip"],
      ],
    );
    assert.equal(
      result.itemSets[0].source,
      "https://example.org/repo/content/sets/photographs.jsonld",
    );
    assert.deepEqual(
      result.items.map((entry) => [entry.source || entry.title, entry.onError]),
      [
        ["https://example.org/repo/content/items/harbour.jsonld", "skip"],
        ["Street", "fail"],
      ],
    );

    // onError survives an export, and only when it is not the default
    const exported = exportBlueprintPayload(config, result);
    assert.equal(exported.items[0].onError, "skip");
    assert.equal("onError" in exported.items[1], false);
    assert.equal(exported.itemSets[1].onError, "skip");
    assert.equal(schema.validateBlueprintSchema(exported).length, 0);
  });

  it("rejects an unknown onError value under the shared schema", async () => {
    await assert.rejects(
      load(shared({ items: [{ title: "Street", onError: "ignore" }] })),
      /onError|must be equal to one of the allowed values|must match exactly one schema/,
    );
  });
});

describe("import resolution limits and errors", () => {
  it("rejects a non-object document and empty references", async () => {
    await assert.rejects(
      resolveBlueprintImports(null),
      /must be a JSON object/,
    );
    assert.throws(() => resolveReference("  "), /cannot be empty/);
    assert.equal(withoutImportReferences("raw"), "raw");
  });

  it("stops nested imports at the maximum depth", async () => {
    const documents = {};
    for (let i = 0; i < 20; i += 1) {
      documents[`https://example.org/repo/m${i}.json`] = [
        { $import: `m${i + 1}.json` },
      ];
    }
    const { fetchJson } = fakeFetch(documents);
    await assert.rejects(
      resolveBlueprintImports(
        { modules: [{ $import: "m0.json" }] },
        { baseUrl: ROOT, fetchJson },
      ),
      /exceeds the maximum nesting depth \(16\)/,
    );
  });

  it("reports a relative source that resolves to an unsupported scheme", async () => {
    await assert.rejects(
      resolveBlueprintImports(
        { files: [{ source: "mailto:someone@example.org", destination: "a" }] },
        { baseUrl: ROOT },
      ),
      /Blueprint files source in https:\/\/example.org\/repo\/blueprint.json: .*unsupported scheme "mailto:"/,
    );
  });

  it("turns GitLab blob pages into raw URLs", () => {
    assert.equal(
      resolveReference(
        "https://gitlab.com/group/repo/-/blob/main/modules.json",
      ),
      "https://gitlab.com/group/repo/-/raw/main/modules.json",
    );
  });

  it("names invalid JSON in fetched documents", async (t) => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response("{nope");
    t.after(() => {
      globalThis.fetch = original;
    });
    await assert.rejects(
      fetchJsonDocument("https://x.test/a.json"),
      /not valid JSON/,
    );
  });
});
