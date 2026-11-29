import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertMetadata,
  checkMetadata,
  configuration,
  root,
  run,
} from "./support/build.js";

test("the Node.js manifest describes the configured C17 language and query", {
  skip: !checkMetadata,
}, () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "@konomanoasa/tree-sitter-c");
  assertMetadata(
    pkg.version,
    pkg.description,
    pkg.license,
    pkg.repository?.replace(/^git[+]/, "").replace(/[.]git$/, ""),
  );
  assert.deepEqual(
    configuration.grammars.map(({ name, scope, highlights }) => [
      name,
      scope,
      highlights,
    ]),
    [["c", "source.c", "queries/highlights.scm"]],
  );
});

test("regeneration reproduces the checked-in lexer tables, parser, headers and node metadata", {
  skip: !checkMetadata,
}, () => {
  run(process.execPath, ["scripts/check-generated.js"]);
});
