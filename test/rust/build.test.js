import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertMetadata,
  checkMetadata,
  run,
  unpackNpmArchive,
} from "../support/build.js";

test("Rust distribution metadata matches the configured grammar", {
  skip: !checkMetadata,
}, () => {
  const { packages } = JSON.parse(
    run("cargo", [
      "metadata",
      "--locked",
      "--offline",
      "--no-deps",
      "--format-version",
      "1",
    ]),
  );
  assert.equal(packages.length, 1);
  const [crate] = packages;
  assert.equal(crate.name, "konomanoasa-tree-sitter-c");
  assertMetadata(
    crate.version,
    crate.description,
    crate.license,
    crate.repository,
  );
});

test("Cargo and npm archives build the language and query", () => {
  const directory = mkdtempSync(join(tmpdir(), "rust-dist-"));
  try {
    const target = join(directory, "target");
    run("cargo", [
      "package",
      "--locked",
      "--offline",
      "--allow-dirty",
      "--no-verify",
      "--target-dir",
      target,
    ]);
    const archives = join(target, "package");
    const crates = readdirSync(archives).filter((file) =>
      file.endsWith(".crate"),
    );
    assert.equal(crates.length, 1);
    const source = join(directory, "source");
    mkdirSync(source);
    run("tar", ["-xf", join(archives, crates[0]), "-C", source], directory);
    const extracted = join(source, crates[0].slice(0, -".crate".length));
    for (const { sourceRoot, flags } of [
      { sourceRoot: extracted, flags: ["--locked"] },
      { sourceRoot: unpackNpmArchive(directory), flags: [] },
    ]) {
      const output = run(
        "cargo",
        [
          "test",
          ...flags,
          "--offline",
          "--target-dir",
          join(directory, "build"),
          "--test",
          "bindings",
        ],
        sourceRoot,
      );
      assert.match(output, /^test result: ok[.] 1 passed;/m);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
