import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertLicenses,
  assertMetadata,
  packageName,
  referencePlatform,
  root,
  run,
  unpackNpmArchive,
} from "../support/build.js";

function packageMetadata(cwd) {
  const { packages } = JSON.parse(
    run(
      "cargo",
      [
        "metadata",
        "--locked",
        "--offline",
        "--no-deps",
        "--format-version",
        "1",
      ],
      cwd,
    ),
  );
  const [crate] = packages;
  assert.equal(packages.length, 1);
  return crate;
}

test("Rust metadata matches the grammar and license", {
  skip: !referencePlatform,
}, () => {
  const crate = packageMetadata(root);
  assert.equal(crate.name, `konomanoasa-${packageName}`);
  assertMetadata(
    crate.version,
    crate.description,
    crate.license,
    crate.repository,
  );
});

test("a Rust consumer builds and uses the bindings from npm and Cargo archives", () => {
  const directory = mkdtempSync(join(tmpdir(), "rust-dist-"));
  try {
    const npmSource = unpackNpmArchive(directory);
    const cargoTarget = join(directory, "cargo-package");
    run("cargo", [
      "package",
      "--locked",
      "--offline",
      "--allow-dirty",
      "--no-verify",
      "--target-dir",
      cargoTarget,
    ]);
    const packageDirectory = join(cargoTarget, "package");
    const archives = readdirSync(packageDirectory).filter((name) =>
      name.endsWith(".crate"),
    );
    assert.equal(archives.length, 1);
    const cargoRoot = join(packageDirectory, "cargo");
    mkdirSync(cargoRoot);
    run("tar", ["-xf", archives[0], "-C", "cargo"], packageDirectory);
    const cargoSource = join(cargoRoot, archives[0].slice(0, -".crate".length));
    assertLicenses(cargoSource);

    for (const [format, source] of [
      ["npm", npmSource],
      ["cargo", cargoSource],
    ]) {
      const consumer = join(directory, format);
      mkdirSync(join(consumer, "tests"), { recursive: true });
      const crate = packageMetadata(source);
      const runtime = crate.dependencies.find(
        ({ name, kind }) => name === "tree-sitter" && kind === "dev",
      );
      const bindings = crate.targets.find(
        ({ name, kind }) => name === "bindings" && kind.includes("test"),
      );
      assert.ok(
        runtime,
        "Cargo.toml must declare the Tree-sitter test runtime",
      );
      assert.ok(
        bindings,
        "Cargo.toml must declare the bindings integration test",
      );
      copyFileSync(bindings.src_path, join(consumer, "tests/bindings.rs"));
      if (format === "cargo")
        copyFileSync(join(source, "Cargo.lock"), join(consumer, "Cargo.lock"));
      writeFileSync(
        join(consumer, "Cargo.toml"),
        [
          "[package]",
          'name = "grammar-consumer"',
          'version = "0.0.0"',
          'edition = "2024"',
          "[dependencies]",
          `${crate.name} = { path = ${JSON.stringify(source)} }`,
          `tree-sitter = ${JSON.stringify(runtime.req)}`,
          "",
        ].join("\n"),
      );
      const output = run(
        "cargo",
        [
          "test",
          "--offline",
          "--target-dir",
          join(directory, "build"),
          "--test",
          "bindings",
        ],
        consumer,
      );
      assert.match(output, /^test result: ok[.] [1-9][0-9]* passed;/m);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
