import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertMetadata,
  checkMetadata,
  root,
  run,
  unpackNpmArchive,
} from "../support/build.js";

test("Python distribution metadata matches the configured grammar", {
  skip: !checkMetadata,
}, () => {
  const project = JSON.parse(
    run("uv", [
      "run",
      "--no-sync",
      "python",
      "-c",
      "import json, tomllib; print(json.dumps(tomllib.load(open('pyproject.toml', 'rb'))['project']))",
    ]),
  );
  assert.equal(project.name, "konomanoasa-tree-sitter-c");
  assertMetadata(
    project.version,
    project.description,
    project.license,
    project.urls?.Repository,
  );
});

test("the sdist, wheel and npm archive install the language capsule, types and query in isolated environments", () => {
  const directory = mkdtempSync(join(tmpdir(), "c17-python-"));
  try {
    const [python, runtime] = JSON.parse(
      run("uv", [
        "run",
        "--no-sync",
        "python",
        "-c",
        "import json, sys; from importlib.metadata import version; print(json.dumps([sys.executable, 'tree-sitter==' + version('tree-sitter')]))",
      ]),
    );
    run("uv", [
      "build",
      "--no-sources",
      "--python",
      python,
      "--out-dir",
      directory,
    ]);
    const contents = readdirSync(directory);
    const archives = [".tar.gz", ".whl"].map((suffix) => {
      const matches = contents.filter((name) => name.endsWith(suffix));
      assert.equal(matches.length, 1, suffix);
      return join(directory, matches[0]);
    });
    run("uv", ["run", "--no-sync", "twine", "check", "--strict", ...archives]);
    for (const [index, archive] of [
      ...archives,
      unpackNpmArchive(directory),
    ].entries()) {
      const environment = join(directory, `env-${index}`);
      run("uv", ["venv", "--python", python, environment], directory);
      const executable = join(
        environment,
        process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
      );
      run(
        "uv",
        ["pip", "install", "--python", executable, archive, runtime],
        directory,
      );
      run(executable, ["-I", join(root, "test/bindings.test.py")], directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
