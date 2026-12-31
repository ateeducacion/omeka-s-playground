#!/usr/bin/env node

// Download the pinned Omeka-S-Cli PHAR that the console runs, so that the
// browser gets it from our own origin. A wrong checksum stops the build.
//
// Environment:
//   OMEKA_S_CLI_URL     Another URL for the same file (used by the tests).
//   OMEKA_S_CLI_TARGET  Another file to write (used by the tests).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_PHAR_ASSET, CLI_VERSION } from "../src/shared/cli-commands.js";

const SHA256 =
  "d56c588c8fa968e8b017d3c0f874f0beb683d3ac50428903f1e292a1599fc198";
const url =
  process.env.OMEKA_S_CLI_URL ||
  `https://github.com/GhentCDH/Omeka-S-Cli/releases/download/v${CLI_VERSION}/omeka-s-cli.phar`;
const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target =
  process.env.OMEKA_S_CLI_TARGET || resolve(repoDir, CLI_PHAR_ASSET);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

if (existsSync(target) && sha256(readFileSync(target)) === SHA256) {
  console.log(`Omeka S CLI ${CLI_VERSION} is already in ${target}.`);
} else {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Unable to download ${url}: ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== SHA256) {
    throw new Error(
      `Omeka S CLI SHA-256 mismatch: expected ${SHA256}, got ${actual}`,
    );
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  console.log(`Downloaded Omeka S CLI ${CLI_VERSION} to ${target}.`);
}
