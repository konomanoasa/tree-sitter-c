import assert from "node:assert/strict";
import { copyFileSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertLicenses,
  configuration,
  referencePlatform,
  run,
  unpackNpmArchive,
} from "../support/build.js";

test("a Go module parses input with the C grammar from the npm archive", () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "go-dist-"));
  const directory = scratch.path;
  const source = unpackNpmArchive(directory);
  assertLicenses(source);

  const { metadata } = configuration;
  const modulePath = metadata.links.repository.slice("https://".length);
  if (referencePlatform) {
    const manifest = JSON.parse(run("go", ["mod", "edit", "-json"], source));
    assert.equal(manifest.Module.Path, modulePath);
  }
  for (const file of ["go.mod", "go.sum"])
    copyFileSync(join(source, file), join(directory, file));
  copyFileSync(
    join(source, "test/go/bindings_test.go"),
    join(directory, "bindings_test.go"),
  );
  run(
    "go",
    [
      "mod",
      "edit",
      "-module=example.com/consumer",
      `-require=${modulePath}@v${metadata.version}`,
      `-replace=${modulePath}=./package`,
    ],
    directory,
  );
  const output = run(
    "go",
    ["test", "-mod=readonly", "-count=1", "-v", "."],
    directory,
  );
  assert.match(output, /^--- PASS: Test/m);
});
