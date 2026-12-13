import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDefaultBlueprint,
  buildEffectivePlaygroundConfig,
  normalizeBlueprint,
} from "../src/shared/blueprint.js";

const baseConfig = {
  siteTitle: "Test Playground",
  locale: "es_ES",
  timezone: "Europe/Madrid",
  admin: { username: "admin", email: "test@example.com", password: "admin" },
  landingPath: "/",
};

describe("normalizeBlueprint", () => {
  it("returns defaults when called with empty object", () => {
    const result = normalizeBlueprint({}, baseConfig);
    assert.equal(result.siteOptions.title, "Test Playground");
    assert.equal(result.siteOptions.locale, "es_ES");
    assert.equal(result.siteOptions.timezone, "Europe/Madrid");
    assert.equal(result.landingPage, "/admin");
  });

  it("returns defaults when called with null", () => {
    const result = normalizeBlueprint(null, baseConfig);
    assert.equal(result.siteOptions.title, "Test Playground");
    assert.equal(result.users.length, 1);
  });

  it("preserves custom siteOptions", () => {
    const result = normalizeBlueprint(
      {
        siteOptions: {
          title: "Mi Mediateca",
          locale: "ca_ES",
          timezone: "Atlantic/Canary",
        },
      },
      baseConfig,
    );
    assert.equal(result.siteOptions.title, "Mi Mediateca");
    assert.equal(result.siteOptions.locale, "ca_ES");
    assert.equal(result.siteOptions.timezone, "Atlantic/Canary");
  });

  it("normalizes landingPage with leading slash", () => {
    const result = normalizeBlueprint(
      { landingPage: "admin/item" },
      baseConfig,
    );
    assert.equal(result.landingPage, "/admin/item");
  });

  it("sets debug.enabled to false by default", () => {
    const result = normalizeBlueprint({}, baseConfig);
    assert.equal(result.debug.enabled, false);
  });

  it("sets debug.enabled to true only when explicitly true", () => {
    const result = normalizeBlueprint({ debug: { enabled: true } }, baseConfig);
    assert.equal(result.debug.enabled, true);
  });

  it("creates default user from config", () => {
    const result = normalizeBlueprint({}, baseConfig);
    assert.equal(result.users.length, 1);
    assert.equal(result.users[0].username, "admin");
    assert.equal(result.users[0].email, "test@example.com");
    assert.equal(result.users[0].role, "global_admin");
    assert.equal(result.users[0].isActive, true);
  });

  it("normalizes user roles", () => {
    const result = normalizeBlueprint(
      {
        users: [
          {
            email: "admin@example.com",
            password: "pass",
            role: "Admin",
          },
        ],
      },
      baseConfig,
    );
    assert.equal(result.users[0].role, "global_admin");
  });

  it("falls back to config defaults for first user missing email", () => {
    const result = normalizeBlueprint(
      { users: [{ password: "pass" }] },
      baseConfig,
    );
    assert.equal(result.users[0].email, "test@example.com");
  });

  it("falls back to config defaults for first user missing password", () => {
    const result = normalizeBlueprint(
      { users: [{ email: "a@b.com" }] },
      baseConfig,
    );
    assert.equal(result.users[0].password, "admin");
  });

  it("throws on second user without email", () => {
    assert.throws(
      () =>
        normalizeBlueprint(
          {
            users: [
              { email: "admin@example.com", password: "pass" },
              { password: "pass2" },
            ],
          },
          baseConfig,
        ),
      /must include email and password/u,
    );
  });

  it("normalizes themes as addon collection", () => {
    const result = normalizeBlueprint(
      { themes: [{ name: "MyTheme" }] },
      baseConfig,
    );
    assert.equal(result.themes.length, 1);
    assert.equal(result.themes[0].name, "MyTheme");
    assert.deepEqual(result.themes[0].source, { type: "bundled" });
  });

  it("normalizes modules with state", () => {
    const result = normalizeBlueprint(
      { modules: [{ name: "Mapping", state: "activate" }] },
      baseConfig,
    );
    assert.equal(result.modules.length, 1);
    assert.equal(result.modules[0].name, "Mapping");
    assert.equal(result.modules[0].state, "activate");
  });

  it("passes through module asset overlays and drops incomplete ones", () => {
    const result = normalizeBlueprint(
      {
        modules: [
          {
            name: "ExeLearning",
            state: "activate",
            source: { type: "url", url: "https://example.com/module.zip" },
            assets: [
              {
                url: "https://example.com/editor.zip",
                destination: "dist/static",
              },
              { url: "", destination: "skip-no-url" },
              { url: "https://example.com/x.zip", destination: "" },
            ],
          },
        ],
      },
      baseConfig,
    );
    assert.equal(result.modules[0].assets.length, 1);
    assert.equal(
      result.modules[0].assets[0].url,
      "https://example.com/editor.zip",
    );
    assert.equal(result.modules[0].assets[0].destination, "dist/static");
  });

  it("merges a duplicate module into the first occurrence, in its position", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const result = normalizeBlueprint(
      {
        modules: [
          { name: "Foo", state: "install" },
          { name: "Bar" },
          { name: "foo", state: "activate" },
        ],
      },
      baseConfig,
    );
    // shallow merge: the later fields win, the first position is kept
    assert.deepEqual(
      result.modules.map((module) => [module.name, module.state]),
      [
        ["foo", "activate"],
        ["Bar", "activate"],
      ],
    );
    assert.equal(warn.mock.callCount(), 1);
    assert.match(
      warn.mock.calls[0].arguments[0],
      /"foo" is declared more than once; the later definition updates the earlier one/u,
    );
  });

  it("does not warn when a duplicate theme repeats the same definition", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const result = normalizeBlueprint(
      { themes: ["Foundation", { name: "Foundation" }] },
      baseConfig,
    );
    assert.equal(result.themes.length, 1);
    assert.equal(warn.mock.callCount(), 0);
  });

  it("merges only on a field the entry gives that identifies the record", () => {
    const result = normalizeBlueprint(
      {
        files: [
          {
            source: "https://e.org/a.zip",
            destination: "themes",
            extract: true,
          },
          {
            source: "https://e.org/b.zip",
            destination: "themes",
            extract: true,
          },
        ],
        resourceTemplates: [
          { source: "https://e.org/t.json" },
          { source: "https://e.org/t.json" },
        ],
        sites: [{ title: "Same" }, { title: "Same" }],
      },
      baseConfig,
    );
    // files have no identity; a template merges on label and a site on slug only
    assert.equal(result.files.length, 2);
    assert.equal(result.resourceTemplates.length, 2);
    assert.equal(result.sites.length, 2);
  });

  it("keeps the source of a module when a later entry changes its state", () => {
    const result = normalizeBlueprint(
      {
        modules: [
          { name: "Foo", source: "https://e.org/Foo.zip" },
          { name: "Foo", state: "install" },
        ],
      },
      baseConfig,
    );
    assert.equal(result.modules.length, 1);
    assert.equal(result.modules[0].state, "install");
    assert.equal(result.modules[0].source.url, "https://e.org/Foo.zip");
  });

  it("replaces the first entry in place when the two have different forms", () => {
    const result = normalizeBlueprint(
      {
        itemSets: [
          { source: "https://e.org/p.jsonld", title: "Photos" },
          { title: "Other" },
          { title: "photos", description: "Simple" },
        ],
      },
      baseConfig,
    );
    assert.deepEqual(
      result.itemSets.map((set) => [set.title, set.source, set.description]),
      [
        ["photos", undefined, "Simple"],
        ["Other", undefined, ""],
      ],
    );
  });

  it("accepts the download module state", () => {
    const result = normalizeBlueprint(
      { modules: [{ name: "Log", state: "download" }] },
      baseConfig,
    );
    assert.equal(result.modules[0].state, "download");
  });

  it("keeps module and theme versions", () => {
    const result = normalizeBlueprint(
      {
        modules: [{ name: "Common", version: "3.4.60" }],
        themes: [{ name: "Foundation", version: " 1.6.0 " }],
      },
      baseConfig,
    );
    assert.equal(result.modules[0].version, "3.4.60");
    assert.equal(result.themes[0].version, "1.6.0");
  });

  it("normalizes settings given as a map", () => {
    const result = normalizeBlueprint(
      { settings: { installation_title: "Demo", pagination_per_page: 50 } },
      baseConfig,
    );
    assert.deepEqual(result.settings, {
      installation_title: "Demo",
      pagination_per_page: 50,
    });
  });

  it("merges settings given as a list, later maps winning", () => {
    const result = normalizeBlueprint(
      {
        settings: [
          { locale: "en_US", media_alt_text_property: "dcterms:title" },
          { locale: "es" },
        ],
      },
      baseConfig,
    );
    assert.deepEqual(result.settings, {
      locale: "es",
      media_alt_text_property: "dcterms:title",
    });
  });

  it("defaults settings to an empty map", () => {
    assert.deepEqual(normalizeBlueprint({}, baseConfig).settings, {});
  });

  it("rejects settings $import references", () => {
    assert.throws(
      () =>
        normalizeBlueprint(
          { settings: [{ $import: "./settings.json" }] },
          baseConfig,
        ),
      /\$import/u,
    );
  });

  it("throws on addon name with path separator", () => {
    assert.throws(
      () => normalizeBlueprint({ modules: [{ name: "foo/bar" }] }, baseConfig),
      /single path segment/u,
    );
  });

  it("normalizes itemSets", () => {
    const result = normalizeBlueprint(
      {
        itemSets: [
          { title: "Collection A", description: "Desc A" },
          { title: "Collection B" },
        ],
      },
      baseConfig,
    );
    assert.equal(result.itemSets.length, 2);
    assert.equal(result.itemSets[0].title, "Collection A");
    assert.equal(result.itemSets[0].description, "Desc A");
    assert.equal(result.itemSets[1].description, "");
  });

  it("filters out itemSets without title", () => {
    const result = normalizeBlueprint(
      { itemSets: [{ description: "no title" }] },
      baseConfig,
    );
    assert.equal(result.itemSets.length, 0);
  });

  it("normalizes items with media", () => {
    const result = normalizeBlueprint(
      {
        items: [
          {
            title: "Test Item",
            media: [{ url: "https://example.com/img.png", title: "Img" }],
          },
        ],
      },
      baseConfig,
    );
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].title, "Test Item");
    assert.equal(result.items[0].media.length, 1);
    assert.equal(result.items[0].media[0].type, "url");
  });

  it("normalizes site section when present", () => {
    const result = normalizeBlueprint(
      { site: { title: "My Site", theme: "classic" } },
      baseConfig,
    );
    assert.equal(result.site.title, "My Site");
    // without a slug, Omeka S derives it from the title
    assert.equal(result.site.slug, "");
    assert.equal(result.site.theme, "classic");
    assert.equal(result.site.isPublic, true);
  });

  it("sets site to null when not provided", () => {
    const result = normalizeBlueprint({}, baseConfig);
    assert.equal(result.site, null);
    assert.deepEqual(result.sites, []);
  });

  it("keeps single site backward compatibility (site + sites[0])", () => {
    const result = normalizeBlueprint(
      { site: { title: "My Site", theme: "classic" } },
      baseConfig,
    );
    assert.equal(result.sites.length, 1);
    assert.equal(result.sites[0].title, "My Site");
    // Single-site mode keeps the historical setAsDefault default of true.
    assert.equal(result.sites[0].setAsDefault, true);
    assert.equal(result.site.title, "My Site");
  });

  it("normalizes a sites array and picks the default", () => {
    const result = normalizeBlueprint(
      {
        sites: [
          { title: "Site A", slug: "site-a" },
          { title: "Site B", slug: "site-b", setAsDefault: true },
        ],
      },
      baseConfig,
    );
    assert.equal(result.sites.length, 2);
    assert.equal(result.sites[0].setAsDefault, false);
    assert.equal(result.sites[1].setAsDefault, true);
    // `site` (singular) resolves to the default site.
    assert.equal(result.site.slug, "site-b");
  });

  it("keeps assignNewItems: false and defaults it to true", () => {
    const result = normalizeBlueprint(
      {
        sites: [
          { title: "Site A", slug: "site-a", assignNewItems: false },
          { title: "Site B", slug: "site-b" },
        ],
      },
      baseConfig,
    );
    assert.equal(result.sites[0].assignNewItems, false);
    assert.equal(result.sites[1].assignNewItems, true);
  });

  it("defaults the first site when no setAsDefault is given in a sites array", () => {
    const result = normalizeBlueprint(
      { sites: [{ title: "Site A" }, { title: "Site B" }] },
      baseConfig,
    );
    assert.equal(result.sites[0].setAsDefault, true);
    assert.equal(result.sites[1].setAsDefault, false);
    assert.equal(result.site.title, "Site A");
  });

  it("prefers the sites array over the singular site", () => {
    const result = normalizeBlueprint(
      {
        site: { title: "Legacy" },
        sites: [{ title: "New Site", slug: "new-site" }],
      },
      baseConfig,
    );
    assert.equal(result.sites.length, 1);
    assert.equal(result.site.slug, "new-site");
  });

  it("merges a repeated site slug into the first site", () => {
    const result = normalizeBlueprint(
      {
        sites: [
          { title: "A", slug: "dup" },
          { title: "C", slug: "other" },
          { title: "B", slug: "dup" },
        ],
      },
      baseConfig,
    );
    assert.deepEqual(
      result.sites.map((site) => [site.slug, site.title]),
      [
        ["dup", "B"],
        ["other", "C"],
      ],
    );
  });

  it("normalizes site permissions and clamps unknown roles", () => {
    const result = normalizeBlueprint(
      {
        sites: [
          {
            title: "Site A",
            permissions: [
              { user: "a@example.com", role: "Admin" },
              { email: "b@example.com", role: "weird" },
              { role: "editor" },
            ],
          },
        ],
      },
      baseConfig,
    );
    const perms = result.sites[0].permissions;
    assert.equal(perms.length, 2);
    assert.deepEqual(perms[0], { user: "a@example.com", role: "admin" });
    assert.deepEqual(perms[1], { user: "b@example.com", role: "viewer" });
  });

  it("normalizes per-user settings", () => {
    const result = normalizeBlueprint(
      {
        users: [
          {
            email: "a@b.com",
            password: "pass",
            settings: { limit_to_granted_sites: true, junk: "" },
          },
        ],
      },
      baseConfig,
    );
    // a user without role is an author; the configured admin goes first
    const user = result.users.find((entry) => entry.email === "a@b.com");
    assert.equal(user.role, "author");
    assert.equal(user.settings.limit_to_granted_sites, true);
    assert.equal(user.settings.junk, "");
  });

  it("defaults user settings to an empty object", () => {
    const result = normalizeBlueprint(
      { users: [{ email: "a@b.com", password: "pass" }] },
      baseConfig,
    );
    assert.deepEqual(result.users[0].settings, {});
  });

  it("keeps item site assignments (slugs or titles) as written", () => {
    const result = normalizeBlueprint(
      {
        items: [{ title: "Item 1", sites: ["Site A", " site-b ", ""] }],
      },
      baseConfig,
    );
    assert.deepEqual(result.items[0].sites, ["Site A", "site-b"]);
  });

  it("keeps a valid site slug as written and fixes a legacy invalid one", () => {
    const result = normalizeBlueprint(
      {
        sites: [
          { title: "A", slug: "My_Site" },
          { title: "B", slug: "my site!" },
        ],
      },
      baseConfig,
    );
    assert.deepEqual(
      result.sites.map((site) => site.slug),
      ["My_Site", "my-site"],
    );
  });
});

describe("buildDefaultBlueprint", () => {
  it("includes meta section", () => {
    const result = buildDefaultBlueprint(baseConfig);
    assert.ok(result.meta);
    assert.equal(result.meta.author, "omeka-s-playground");
  });

  it("includes preferredVersions", () => {
    const result = buildDefaultBlueprint(baseConfig);
    assert.ok(result.preferredVersions.php);
    assert.ok(result.preferredVersions.omeka);
  });

  it("uses config values for install", () => {
    const result = buildDefaultBlueprint(baseConfig);
    assert.equal(result.install.title, "Test Playground");
    assert.equal(result.install.locale, "es_ES");
    assert.equal(result.install.timezone, "Europe/Madrid");
  });

  it("creates default user from config.admin", () => {
    const result = buildDefaultBlueprint(baseConfig);
    assert.equal(result.users.length, 1);
    assert.equal(result.users[0].username, "admin");
    assert.equal(result.users[0].email, "test@example.com");
    assert.equal(result.users[0].role, "global_admin");
  });

  it("includes a default item set and item", () => {
    const result = buildDefaultBlueprint(baseConfig);
    assert.ok(result.itemSets.length > 0);
    assert.ok(result.items.length > 0);
  });
});

describe("buildEffectivePlaygroundConfig", () => {
  it("merges blueprint into config", () => {
    const blueprint = normalizeBlueprint(
      {
        siteOptions: { title: "Overridden Title" },
      },
      baseConfig,
    );
    const effective = buildEffectivePlaygroundConfig(baseConfig, blueprint);
    assert.equal(effective.siteTitle, "Overridden Title");
    assert.equal(effective.locale, "es_ES");
  });

  it("uses primary user as admin", () => {
    const blueprint = normalizeBlueprint(
      {
        users: [
          {
            username: "superadmin",
            email: "super@example.com",
            password: "secret",
            role: "global_admin",
          },
        ],
      },
      baseConfig,
    );
    const effective = buildEffectivePlaygroundConfig(baseConfig, blueprint);
    assert.equal(effective.admin.username, "superadmin");
    assert.equal(effective.admin.email, "super@example.com");
  });
});

describe("default blueprint contract", () => {
  const config = {
    siteTitle: "T",
    locale: "en",
    timezone: "UTC",
    admin: { username: "root", email: "r@x", password: "pw" },
    defaults: { phpVersion: "8.3", omekaVersion: "4.2.1" },
  };

  it("pins every documented default field", () => {
    assert.deepEqual(buildDefaultBlueprint(config), {
      $schema:
        "https://omeka-s-contrib.github.io/omeka-s-blueprints/schema/v0/blueprint-schema.json",
      meta: {
        title: "T Blueprint",
        author: "omeka-s-playground",
        description: "Default Omeka S Playground blueprint.",
      },
      preferredVersions: { php: "8.3", omeka: "4.2.1" },
      install: { title: "T", locale: "en", timezone: "UTC" },
      users: [
        {
          username: "root",
          email: "r@x",
          password: "pw",
          role: "global_admin",
          isActive: true,
        },
      ],
      themes: [],
      modules: [],
      itemSets: [
        {
          title: "Playground Collection",
          description:
            "Default collection created from the Omeka S Playground blueprint.",
          onError: "skip",
        },
      ],
      items: [
        {
          title: "Openverse Sample Image",
          description:
            "Sample item created automatically from the default blueprint.",
          creator: "Openverse",
          itemSets: ["Playground Collection"],
          media: [
            {
              type: "url",
              url: "./assets/samples/playground-sample.png",
              title: "Playground sample image",
            },
          ],
          onError: "skip",
        },
      ],
      "x-playground": {
        landingPage: "/admin",
        debug: { enabled: false },
      },
    });
  });

  it("falls back to the default runtime and then to shipped versions", () => {
    const fromRuntime = buildDefaultBlueprint({
      ...config,
      defaults: undefined,
      runtimes: [{ phpVersion: "8.2", omekaVersion: "4.1.1", default: true }],
    });
    assert.deepEqual(fromRuntime.preferredVersions, {
      php: "8.2",
      omeka: "4.1.1",
    });
    const shipped = buildDefaultBlueprint({
      ...config,
      defaults: undefined,
      runtimes: [{ phpVersion: "8.4", omekaVersion: "4.3.0-alpha" }],
    });
    assert.deepEqual(shipped.preferredVersions, {
      php: "8.4",
      omeka: "4.3.0-alpha",
    });
  });

  it("rejects blueprint users without email or password", () => {
    assert.throws(
      () =>
        normalizeBlueprint(
          {
            users: [{ email: "a@x", password: "p" }, { username: "x" }],
          },
          config,
        ),
      /must include email and password/u,
    );
  });
});
