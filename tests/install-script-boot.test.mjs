import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// The generated playground-install.php must boot through Omeka's bootstrap.php,
// not require vendor/autoload.php directly. bootstrap.php registers a prepended
// autoloader that swaps in the patched Doctrine proxy classes under
// application/data/overrides/, which is what makes the core's intentional
// setAutoGenerateProxyClasses(-1) acceptable. Bypassing bootstrap.php loads the
// stricter vendor ProxyFactory and boot dies with "Invalid auto generate mode -1".
const bootstrapSrc = readFileSync(
  fileURLToPath(new URL("../src/runtime/bootstrap.js", import.meta.url)),
  "utf8",
);

function extractInstallScriptTemplate(src) {
  const start = src.indexOf("function buildInstallScript(");
  assert.ok(start !== -1, "buildInstallScript must exist in bootstrap.js");
  // The template literal that produces the PHP install stub starts at `<?php`.
  const phpStart = src.indexOf("<?php", start);
  assert.ok(phpStart !== -1, "buildInstallScript must emit a PHP script");
  // Bound the search to the first chunk of the template (the boot preamble).
  return src.slice(phpStart, phpStart + 600);
}

describe("playground-install.php boot preamble", () => {
  const preamble = extractInstallScriptTemplate(bootstrapSrc);

  it("boots through Omeka's bootstrap.php (carries the override autoloader)", () => {
    assert.ok(
      /require\s+'\$\{OMEKA_ROOT\}\/bootstrap\.php'/.test(preamble),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal JS template source being matched
      "install stub must require ${OMEKA_ROOT}/bootstrap.php",
    );
  });

  it("does not bypass bootstrap.php with a bare vendor/autoload require", () => {
    assert.ok(
      !preamble.includes("/vendor/autoload.php"),
      "install stub must not require vendor/autoload.php directly; bootstrap.php does it",
    );
  });

  it("still applies the configured timezone after bootstrap", () => {
    assert.ok(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal JS template source being matched
      preamble.includes("date_default_timezone_set('${config.timezone}')"),
      "install stub must set the configured timezone",
    );
  });
});

describe("playground-install.php blueprint settings", () => {
  it("applies global settings last, after modules, users and sites (as Omeka-S-Cli)", () => {
    const moduleContinue = bootstrapSrc.indexOf(
      'echo "omeka-playground-bootstrap-continue',
    );
    const settingsLoop = bootstrapSrc.indexOf("$blueprint['settings']");
    const usersLoop = bootstrapSrc.indexOf("$upsertUser($userSpec)");
    const sitesLoop = bootstrapSrc.indexOf("foreach ($siteSpecs as $siteSpec)");
    assert.ok(
      settingsLoop !== -1,
      "install stub must apply blueprint settings",
    );
    assert.ok(moduleContinue < usersLoop && usersLoop < sitesLoop);
    assert.ok(
      sitesLoop < settingsLoop,
      "settings come after sites, so default_site and module defaults cannot override them",
    );
  });
});

describe("playground-install.php vocabularies and resource templates", () => {
  it("imports vocabularies, then templates, after the modules and before settings", () => {
    const moduleContinue = bootstrapSrc.indexOf(
      'echo "omeka-playground-bootstrap-continue',
    );
    const vocabularies = bootstrapSrc.indexOf("$blueprint['vocabularies']");
    const templates = bootstrapSrc.indexOf("$blueprint['resourceTemplates']");
    const settings = bootstrapSrc.indexOf("$blueprint['settings']");
    assert.ok(vocabularies !== -1 && templates !== -1);
    assert.ok(moduleContinue < vocabularies);
    assert.ok(vocabularies < templates && templates < settings);
  });

  it("leaves an existing site as it is and only adds missing permissions", () => {
    assert.ok(
      bootstrapSrc.includes(
        "$siteRepo->findOneBy($slug !== '' ? ['slug' => $slug] : ['title' => $title])",
      ),
    );
    assert.ok(
      !bootstrapSrc.includes(
        "$apiManager->update('sites', $site->getId(), $payload",
      ),
    );
    assert.ok(
      bootstrapSrc.includes(
        "'o:assign_new_items' => array_key_exists('assignNewItems', $siteSpec) ? (bool) $siteSpec['assignNewItems'] : true",
      ),
    );
  });

  it("finds existing ones by namespace URI and label, not by id", () => {
    assert.ok(
      bootstrapSrc.includes(
        "$searchOne('vocabularies', ['namespace_uri' => $namespaceUri])",
      ),
    );
    assert.ok(
      bootstrapSrc.includes(
        "$searchOne('resource_templates', ['label' => $label])",
      ),
    );
  });

  it("installs Omeka's default vocabularies and template, as the core installer does", () => {
    for (const task of [
      "InstallDefaultVocabulariesTask",
      "InstallDefaultTemplatesTask",
    ]) {
      assert.ok(
        bootstrapSrc.includes(
          `registerTask(Omeka\\\\Installation\\\\Task\\\\${task}`,
        ),
        task,
      );
    }
  });
});

describe("playground-install.php install state", () => {
  it("does not overwrite the persisted $state while looping over modules", () => {
    // $state is written to the install state file (manifest, blueprint, addons)
    // and read back on the next boot to detect bundle version changes. Reusing
    // the name for a module's target state wrote a string such as "activate".
    const assignments = bootstrapSrc.match(/^\s*\$state\s*=/gmu) || [];
    assert.equal(
      assignments.length,
      1,
      "only the install state array may assign $state",
    );
  });
});
