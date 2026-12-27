import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { patchEasyAdminGitLabArchiveFallback } from "../src/runtime/easyadmin-patches.js";
import { parseGitHubArchiveUrl } from "../src/shared/github.js";

describe("parseGitHubArchiveUrl", () => {
  it("parses GitHub archive branch URLs with nested branch names", () => {
    assert.deepEqual(
      parseGitHubArchiveUrl(
        "https://github.com/exelearning/omeka-s-exelearning/archive/refs/heads/feature/remote-embeded-editor.zip",
      ),
      {
        owner: "exelearning",
        repo: "omeka-s-exelearning",
        refType: "heads",
        ref: "feature/remote-embeded-editor",
        sourceUrl:
          "https://github.com/exelearning/omeka-s-exelearning/archive/refs/heads/feature/remote-embeded-editor.zip",
      },
    );
  });

  it("parses codeload archive tag URLs", () => {
    assert.deepEqual(
      parseGitHubArchiveUrl(
        "https://codeload.github.com/exelearning/omeka-s-exelearning/zip/refs/tags/v1.2.3",
      ),
      {
        owner: "exelearning",
        repo: "omeka-s-exelearning",
        refType: "tags",
        ref: "v1.2.3",
        sourceUrl:
          "https://codeload.github.com/exelearning/omeka-s-exelearning/zip/refs/tags/v1.2.3",
      },
    );
  });

  it("returns null for non-GitHub archive URLs", () => {
    assert.equal(
      parseGitHubArchiveUrl("https://example.com/downloads/addon.zip"),
      null,
    );
  });
});

describe("patchEasyAdminGitLabArchiveFallback", () => {
  it("rewrites the obsolete GitLab archive fallback used by EasyAdmin", () => {
    const original = `                case 'gitlab.com':
                    $zip = $url . '/repository/archive.zip';
                    break;`;

    const patched = patchEasyAdminGitLabArchiveFallback(original);

    assert.match(patched, /GitLab serves/u);
    assert.match(
      patched,
      /\$zip = rtrim\(\$url, '\/'\) \. '\/-\/archive\/master\/' \. \$repoName \. '-master\.zip';/u,
    );
    assert.doesNotMatch(patched, /repository\/archive\.zip/u);
  });
});
