import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { root } from "../../scripts/tree-sitter.js";

const buildTimeoutMs = 180_000;
const commandOutputBytes = 64 * 1024 * 1024;

export { root };
export const configuration = JSON.parse(
  readFileSync(join(root, "tree-sitter.json"), "utf8"),
);
export const packageName = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
)
  .name.split("/")
  .at(-1);
export const referencePlatform =
  !process.env.CI || process.platform === "darwin";

export function assertMetadata(version, description, license, repository) {
  const metadata = configuration.metadata;
  assert.equal(version, metadata.version);
  assert.equal(description, metadata.description);
  assert.equal(license, metadata.license);
  assert.equal(repository, metadata.links.repository);
}

function execute(command, args, cwd, expectedStatus) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: buildTimeoutMs,
    maxBuffer: commandOutputBytes,
    windowsHide: true,
    killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
  return result;
}

export function run(command, args, cwd = root) {
  return execute(command, args, cwd, 0).stdout;
}

export function checkGenerated(directory, expectedStatus) {
  return execute(
    process.execPath,
    ["scripts/check-generated.js"],
    directory,
    expectedStatus,
  ).stderr;
}

export function runNpm(args, cwd = root) {
  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run distribution checks through npm.");
  return run(process.execPath, [npm, ...args], cwd);
}

export function packNpmArchive(directory) {
  const [archive] = Object.values(
    JSON.parse(
      runNpm([
        "pack",
        "--json",
        "--ignore-scripts",
        "--pack-destination",
        directory,
      ]),
    ),
  );
  return archive;
}

export function npmArchive(directory) {
  return realpathSync(join(directory, packNpmArchive(directory).filename));
}

export function unpackNpmArchive(directory) {
  run("tar", ["-xf", packNpmArchive(directory).filename], directory);
  return join(directory, "package");
}

export function assertArchiveGrammars(source, directory) {
  const generated = join(directory, "generated");
  const cliPackage = dirname(
    fileURLToPath(import.meta.resolve("tree-sitter-cli/package.json")),
  );
  if (existsSync(join(source, "scripts/tree-sitter.js"))) {
    const modules = join(directory, "node_modules");
    mkdirSync(modules);
    symlinkSync(cliPackage, join(modules, "tree-sitter-cli"), "junction");
    run(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        "import { generateParsers } from './scripts/tree-sitter.js'; generateParsers(process.argv[1]);",
        generated,
      ],
      source,
    );
  } else {
    const cli = join(
      cliPackage,
      process.platform === "win32" ? "tree-sitter.exe" : "tree-sitter",
    );
    for (const { path } of configuration.grammars) {
      const output = join(generated, path, "src");
      mkdirSync(output, { recursive: true });
      run(
        cli,
        [
          "generate",
          join(source, path, "grammar.js"),
          "--abi",
          "latest",
          "--output",
          output,
        ],
        source,
      );
    }
  }
  for (const { path } of configuration.grammars) {
    for (const file of ["grammar.json", "node-types.json", "parser.c"]) {
      const relative = join(path, "src", file);
      assert.ok(
        readFileSync(join(generated, relative)).equals(
          readFileSync(join(source, relative)),
        ),
        `npm archive differs after generation: ${relative}`,
      );
    }
  }
}
