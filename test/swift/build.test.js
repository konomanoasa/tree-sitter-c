import assert from "node:assert/strict";
import { cpSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertLicenses,
  referencePlatform,
  run,
  unpackNpmArchive,
} from "../support/build.js";

test("a Swift package uses the public grammar and highlights from the npm archive", () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "swift-dist-"));
  const directory = scratch.path;
  const source = unpackNpmArchive(directory);
  assertLicenses(source);

  const manifest = JSON.parse(
    run("swift", ["package", "dump-package"], source),
  );
  if (referencePlatform) {
    assert.equal(manifest.name, "TreeSitterC");
    assert.equal(manifest.cLanguageStandard, "c17");
  }
  const runtime = manifest.dependencies
    .flatMap(({ sourceControl }) => sourceControl)
    .find(({ identity }) => identity === "swift-tree-sitter");
  const version = runtime?.requirement.exact?.[0];
  assert.ok(version, "Package.swift must pin the SwiftTreeSitter test runtime");

  const bindings = "test/swift/bindings.test.swift";
  cpSync(join(source, bindings), join(directory, bindings));
  writeFileSync(
    join(directory, "Package.swift"),
    `// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "GrammarConsumer",
  dependencies: [
    .package(path: "package"),
    .package(url: "https://github.com/tree-sitter/swift-tree-sitter", exact: "${version}"),
  ],
  targets: [
    .testTarget(
      name: "ConsumerTests",
      dependencies: [
        .product(name: "TreeSitterC", package: "package"),
        .product(name: "SwiftTreeSitter", package: "swift-tree-sitter"),
      ],
      path: "test/swift"
    )
  ]
)
`,
  );
  const output = run("swift", ["test", "--disable-swift-testing"], directory);
  assert.match(output, /Executed [1-9][0-9]* tests?, with 0 failures/);
});
