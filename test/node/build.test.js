import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { packNpmArchive, run, runNpm } from "../support/build.js";

test("npm archives build installable Node.js bindings with their public API", () => {
  const temporaryRoot =
    process.platform === "win32"
      ? process.env.RUNNER_TEMP || tmpdir()
      : tmpdir();
  const directory = mkdtempSync(join(temporaryRoot, "node-"));
  try {
    const archive = realpathSync(
      join(directory, packNpmArchive(directory).filename),
    );
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        allowScripts: {
          [`file:${archive.replaceAll("\\", "/")}`]: true,
          "tree-sitter": true,
        },
      }),
    );
    runNpm(["install", archive], directory);
    copyFileSync(
      join(import.meta.dirname, "bindings.test.js"),
      join(directory, "bindings.test.js"),
    );
    const output = run(
      process.execPath,
      ["--test-reporter=tap", "bindings.test.js"],
      directory,
    );
    assert.match(output, /^# pass [1-9][0-9]*$/m);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
