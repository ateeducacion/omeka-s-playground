import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ALL_PHP_VERSIONS,
  buildManifestFilename,
  buildRuntimeId,
  buildRuntimeLabel,
  DEFAULT_OMEKA_VERSION,
  DEFAULT_PHP_VERSION,
  getCompatiblePhpVersions,
  getDefaultOmekaVersion,
  getOmekaVersionMetadata,
  isCompatibleCombination,
  OMEKA_VERSIONS,
  parseQueryParams,
  parseRuntimeId,
  resolveOmekaVersion,
  resolveRuntimeConfig,
  resolveRuntimeSelection,
  resolveVersions,
} from "../src/shared/omeka-versions.js";

describe("OMEKA_VERSIONS", () => {
  it("includes the supported 4.1, 4.2, 4.3 and develop versions", () => {
    assert.deepEqual(
      OMEKA_VERSIONS.map((entry) => entry.version),
      ["4.1.1", "4.2.1", "4.3.0", "develop"],
    );
    assert.equal(getDefaultOmekaVersion().version, "4.3.0");
    assert.equal(DEFAULT_OMEKA_VERSION, "4.3.0");
  });

  it("uses the matching SQLite support branch for each Omeka line", () => {
    const branches = Object.fromEntries(
      OMEKA_VERSIONS.map((entry) => [entry.version, entry.source.branch]),
    );

    assert.equal(branches["4.1.1"], "feature/experimental-sqlite-support-4.1");
    assert.equal(branches["4.2.1"], "feature/experimental-sqlite-support-4.2");
    assert.equal(branches["4.3.0"], "feature/experimental-sqlite-support-4.3");
    assert.equal(branches.develop, "feature/experimental-sqlite-support");
  });

  it("exposes the full PHP matrix and a sensible default", () => {
    assert.deepEqual(ALL_PHP_VERSIONS, ["8.1", "8.2", "8.3", "8.4", "8.5"]);
    assert.equal(DEFAULT_PHP_VERSION, "8.3");
  });
});

describe("getOmekaVersionMetadata", () => {
  it("matches by exact version string", () => {
    assert.equal(getOmekaVersionMetadata("4.1.1")?.version, "4.1.1");
    assert.equal(getOmekaVersionMetadata("4.2.1")?.version, "4.2.1");
    assert.equal(getOmekaVersionMetadata("4.3.0")?.version, "4.3.0");
  });

  it("returns null for unknown versions", () => {
    assert.equal(getOmekaVersionMetadata("3.0"), null);
    assert.equal(getOmekaVersionMetadata(null), null);
  });
});

describe("resolveOmekaVersion", () => {
  it("accepts exact version strings", () => {
    assert.equal(resolveOmekaVersion("4.1.1"), "4.1.1");
    assert.equal(resolveOmekaVersion("4.2.1"), "4.2.1");
    assert.equal(resolveOmekaVersion("4.3.0"), "4.3.0");
  });

  it("resolves a major.minor request to the declared patch version", () => {
    assert.equal(resolveOmekaVersion("4.1"), "4.1.1");
    assert.equal(resolveOmekaVersion("4.2"), "4.2.1");
    assert.equal(resolveOmekaVersion("4.3"), "4.3.0");
  });

  it("returns null for unknown input", () => {
    assert.equal(resolveOmekaVersion("3.5"), null);
    assert.equal(resolveOmekaVersion(""), null);
    assert.equal(resolveOmekaVersion(undefined), null);
  });
});

describe("getCompatiblePhpVersions / isCompatibleCombination", () => {
  it("returns the declared PHP versions for each Omeka version", () => {
    assert.deepEqual(getCompatiblePhpVersions("4.1.1"), [
      "8.1",
      "8.2",
      "8.3",
      "8.4",
      "8.5",
    ]);
  });

  it("detects invalid combinations", () => {
    assert.equal(isCompatibleCombination("8.3", "4.1.1"), true);
    assert.equal(isCompatibleCombination("7.4", "4.2.1"), false);
    assert.equal(isCompatibleCombination("8.3", "nope"), false);
  });
});

describe("buildRuntimeId / parseRuntimeId", () => {
  it("round-trips modern runtime ids", () => {
    const id = buildRuntimeId("8.3", "4.2.1");
    assert.equal(id, "php83-omeka421");
    assert.deepEqual(parseRuntimeId(id), {
      phpVersion: "8.3",
      omekaVersion: "4.2.1",
    });

    const id411 = buildRuntimeId("8.3", "4.1.1");
    assert.equal(id411, "php83-omeka411");
    assert.deepEqual(parseRuntimeId(id411), {
      phpVersion: "8.3",
      omekaVersion: "4.1.1",
    });

    assert.deepEqual(parseRuntimeId(buildRuntimeId("8.4", "develop")), {
      phpVersion: "8.4",
      omekaVersion: "develop",
    });
    const id430 = buildRuntimeId("8.3", "4.3.0");
    assert.equal(id430, "php83-omeka430");
    assert.deepEqual(parseRuntimeId(id430), {
      phpVersion: "8.3",
      omekaVersion: "4.3.0",
    });
  });

  it("maps legacy phpXY ids to the default Omeka version", () => {
    assert.deepEqual(parseRuntimeId("php83"), {
      phpVersion: "8.3",
      omekaVersion: DEFAULT_OMEKA_VERSION,
    });
    assert.deepEqual(parseRuntimeId("php81-cgi"), {
      phpVersion: "8.1",
      omekaVersion: DEFAULT_OMEKA_VERSION,
    });
  });

  it("returns null for unrecognised ids", () => {
    assert.equal(parseRuntimeId(null), null);
    assert.equal(parseRuntimeId("garbage"), null);
  });
});

describe("resolveVersions / resolveRuntimeSelection", () => {
  it("prefers explicit params over other inputs", () => {
    assert.deepEqual(
      resolveVersions({
        php: "8.4",
        omeka: "4.1.1",
        runtimeId: "php83-omeka421",
      }),
      { phpVersion: "8.4", omekaVersion: "4.1.1" },
    );
  });

  it("falls back to the runtime id when params are missing", () => {
    assert.deepEqual(resolveVersions({ runtimeId: "php82-omeka411" }), {
      phpVersion: "8.2",
      omekaVersion: "4.1.1",
    });
  });

  it("falls back to defaults when nothing is supplied", () => {
    assert.deepEqual(resolveVersions({}), {
      phpVersion: DEFAULT_PHP_VERSION,
      omekaVersion: DEFAULT_OMEKA_VERSION,
    });
  });

  it("drops incompatible explicit PHP versions", () => {
    // PHP 7.4 is not in the compatibility list — the resolver should fall
    // back to the Omeka version's default.
    const resolved = resolveVersions({ php: "7.4", omeka: "4.2.1" });
    assert.equal(resolved.omekaVersion, "4.2.1");
    assert.notEqual(resolved.phpVersion, "7.4");
  });

  it("buildRuntimeLabel synthesises a readable label", () => {
    assert.equal(buildRuntimeLabel("8.3", "4.1.1"), "PHP 8.3 + Omeka S 4.1.1");
  });

  it("resolveRuntimeSelection returns a consistent runtime id", () => {
    const selection = resolveRuntimeSelection({ omeka: "4.3", php: "8.3" });
    assert.equal(selection.omekaVersion, "4.3.0");
    assert.equal(selection.phpVersion, "8.3");
    assert.equal(selection.runtimeId, "php83-omeka430");
  });
});

describe("resolveRuntimeConfig", () => {
  const fakeConfig = {
    runtimes: [
      {
        id: "php83-omeka421",
        label: "PHP 8.3 + Omeka 4.2.1",
        phpVersion: "8.3",
        omekaVersion: "4.2.1",
        default: true,
      },
      {
        id: "php83-omeka411",
        label: "PHP 8.3 + Omeka 4.1.1",
        phpVersion: "8.3",
        omekaVersion: "4.1.1",
        default: false,
      },
    ],
  };

  it("returns the exact runtime entry when present", () => {
    const resolved = resolveRuntimeConfig(fakeConfig, {
      runtimeId: "php83-omeka421",
    });
    assert.equal(resolved.id, "php83-omeka421");
    assert.equal(resolved.label, "PHP 8.3 + Omeka 4.2.1");
  });

  it("synthesises a runtime entry for unconfigured combinations", () => {
    const resolved = resolveRuntimeConfig(fakeConfig, {
      runtimeId: "php83-omeka430",
    });
    assert.equal(resolved.id, "php83-omeka430");
    assert.equal(resolved.phpVersion, "8.3");
    assert.equal(resolved.omekaVersion, "4.3.0");
    assert.equal(resolved.label, "PHP 8.3 + Omeka S 4.3.0");
  });

  it("returns null when the config has no runtimes", () => {
    assert.equal(resolveRuntimeConfig({ runtimes: [] }, {}), null);
    assert.equal(resolveRuntimeConfig(null, {}), null);
  });
});

describe("parseQueryParams", () => {
  it("reads omeka/php params from a URL string", () => {
    const parsed = parseQueryParams("https://example.com/?omeka=4.1.1&php=8.4");
    assert.equal(parsed.omeka, "4.1.1");
    assert.equal(parsed.php, "8.4");
  });

  it("reads from an existing URL object", () => {
    const url = new URL("https://example.com/?omekaVersion=4.3.0");
    const parsed = parseQueryParams(url);
    assert.equal(parsed.omekaVersion, "4.3.0");
  });

  it("reads the experimental opcache flag (ADR-0031)", () => {
    assert.equal(
      parseQueryParams("https://example.com/?opcache=1").opcache,
      "1",
    );
    assert.equal(parseQueryParams("https://example.com/").opcache, null);
  });

  it("reads the database mode flag as written (ADR-0037)", () => {
    assert.equal(parseQueryParams("https://example.com/?db=mysql").db, "mysql");
    assert.equal(parseQueryParams("https://example.com/?db=Nope").db, "Nope");
    assert.equal(parseQueryParams("https://example.com/?db=").db, null);
    assert.equal(parseQueryParams("https://example.com/").db, null);
  });
});

describe("buildManifestFilename", () => {
  it("produces the declared manifest filename for each version", () => {
    assert.equal(buildManifestFilename("4.1.1"), "4.1.1.json");
    assert.equal(buildManifestFilename("4.2.1"), "4.2.1.json");
    assert.equal(buildManifestFilename("4.3.0"), "4.3.0.json");
  });

  it("falls back to latest.json for unknown versions", () => {
    assert.equal(buildManifestFilename("9.9.9"), "latest.json");
  });
});

describe("version helpers: loose and unknown inputs", () => {
  it("parses shortened numeric runtime tokens and rejects unknown ones", () => {
    assert.deepEqual(parseRuntimeId("php83-omeka42"), {
      phpVersion: "8.3",
      omekaVersion: "4.2.1",
    });
    assert.equal(parseRuntimeId("php83-omeka99"), null);
  });

  it("falls back for unknown Omeka versions", () => {
    assert.deepEqual(getCompatiblePhpVersions("9.9.9"), [DEFAULT_PHP_VERSION]);
    assert.equal(buildRuntimeId("8.3", "9.9.9"), "php83-omeka999");
    assert.equal(buildRuntimeLabel("8.3", "9.9.9"), "PHP 8.3 + Omeka S 9.9.9");
    assert.equal(resolveRuntimeConfig({ runtimes: [] }, {}), null);
    assert.equal(resolveRuntimeConfig(undefined, {}), null);
  });

  it("reads query params from strings, location-likes and nothing", () => {
    assert.equal(parseQueryParams("https://x.test/?php=8.2").php, "8.2");
    assert.equal(parseQueryParams({ search: "?phpVersion=8.4" }).php, "8.4");
    assert.equal(parseQueryParams(undefined).php, null);
    assert.equal(parseQueryParams(new URLSearchParams("php=8.1")).php, "8.1");
  });

  it("prefers omekaVersion over omeka and drops incompatible PHP", () => {
    assert.deepEqual(
      resolveVersions({ omekaVersion: "4.1", omeka: "4.2.1", php: "7.4" }),
      { phpVersion: DEFAULT_PHP_VERSION, omekaVersion: "4.1.1" },
    );
  });
});

describe("version table and runtime id boundaries", () => {
  it("declares the exact supported version table", () => {
    assert.deepEqual(OMEKA_VERSIONS, [
      {
        version: "4.1.1",
        label: "Omeka S 4.1.1",
        slug: "4.1.1",
        manifestFile: "4.1.1.json",
        bundleDir: "4.1.1",
        phpVersions: ["8.1", "8.2", "8.3", "8.4", "8.5"],
        source: {
          type: "git",
          repository: "https://github.com/ateeducacion/omeka-s.git",
          branch: "feature/experimental-sqlite-support-4.1",
        },
        default: false,
      },
      {
        version: "4.2.1",
        label: "Omeka S 4.2.1",
        slug: "4.2.1",
        manifestFile: "4.2.1.json",
        bundleDir: "4.2.1",
        phpVersions: ["8.1", "8.2", "8.3", "8.4", "8.5"],
        source: {
          type: "git",
          repository: "https://github.com/ateeducacion/omeka-s.git",
          branch: "feature/experimental-sqlite-support-4.2",
        },
        default: false,
      },
      {
        version: "4.3.0",
        label: "Omeka S 4.3.0",
        slug: "4.3.0",
        manifestFile: "4.3.0.json",
        bundleDir: "4.3.0",
        phpVersions: ["8.2", "8.3", "8.4", "8.5"],
        source: {
          type: "git",
          repository: "https://github.com/ateeducacion/omeka-s.git",
          branch: "feature/experimental-sqlite-support-4.3",
        },
        default: true,
      },
      {
        version: "develop",
        label: "Omeka S develop",
        slug: "develop",
        manifestFile: "develop.json",
        bundleDir: "develop",
        phpVersions: ["8.2", "8.3", "8.4", "8.5"],
        source: {
          type: "git",
          repository: "https://github.com/ateeducacion/omeka-s.git",
          branch: "feature/experimental-sqlite-support",
        },
        default: false,
      },
    ]);
  });

  it("parses legacy, loose and invalid runtime ids", () => {
    assert.equal(parseRuntimeId(undefined), null);
    assert.equal(parseRuntimeId(42), null);
    assert.equal(parseRuntimeId("omeka421"), null);
    assert.equal(parseRuntimeId("php83-omeka999"), null);
    assert.deepEqual(parseRuntimeId("php83"), {
      phpVersion: "8.3",
      omekaVersion: "4.3.0",
    });
    assert.deepEqual(parseRuntimeId("php83-cgi"), {
      phpVersion: "8.3",
      omekaVersion: "4.3.0",
    });
    assert.deepEqual(parseRuntimeId("php83-omeka41"), {
      phpVersion: "8.3",
      omekaVersion: "4.1.1",
    });
    assert.deepEqual(parseRuntimeId("php83-omeka411"), {
      phpVersion: "8.3",
      omekaVersion: "4.1.1",
    });
  });

  it("resolves runtime config by exact id, equivalent id or synthesis", () => {
    const config = {
      runtimes: [
        {
          id: "php83-omeka421",
          label: "PHP 8.3 + Omeka S 4.2.1",
          phpVersion: "8.3",
          omekaVersion: "4.2.1",
          default: true,
        },
      ],
    };
    assert.equal(
      resolveRuntimeConfig(config, { runtimeId: "php83-omeka421" }).label,
      "PHP 8.3 + Omeka S 4.2.1",
    );
    assert.deepEqual(
      resolveRuntimeConfig(config, { runtimeId: "php83-omeka411" }),
      {
        id: "php83-omeka411",
        label: "PHP 8.3 + Omeka S 4.1.1",
        phpVersion: "8.3",
        omekaVersion: "4.1.1",
        default: true,
      },
    );
    assert.equal(resolveRuntimeConfig({ runtimes: [] }, {}), null);
  });

  it("falls back to the first config runtime when none is flagged", () => {
    const config = {
      runtimes: [
        {
          id: "php82-omeka421",
          label: "PHP 8.2 + Omeka S 4.2.1",
          phpVersion: "8.2",
          omekaVersion: "4.2.1",
        },
      ],
    };
    assert.equal(
      resolveRuntimeConfig(config, { runtimeId: "php82-omeka411" }).id,
      "php82-omeka411",
    );
  });
});
