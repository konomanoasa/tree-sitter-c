import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { npmArchive, root, run } from "../support/build.js";

test("an npm tarball builds and exposes the c language, node types and query", () => {
  const directory = mkdtempSync(join(tmpdir(), "c17-node-"));
  try {
    const npm = process.env.npm_execpath;
    assert.ok(npm, "Run through npm exec.");
    const tarball = npmArchive(directory);
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        allowScripts: {
          [`file:${tarball.replaceAll("\\", "/")}`]: true,
          "tree-sitter": true,
        },
      }),
    );
    run(process.execPath, [npm, "install", tarball], directory);
    copyFileSync(
      join(root, "test/bindings.test.js"),
      join(directory, "bindings.test.js"),
    );
    const output = run(
      process.execPath,
      ["--test", "--test-reporter=tap", "bindings.test.js"],
      directory,
    );
    assert.match(output, /^# pass 1$/m);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
