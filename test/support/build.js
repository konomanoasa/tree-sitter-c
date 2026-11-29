import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

export const root = join(import.meta.dirname, "../..");
export const configuration = JSON.parse(
  readFileSync(join(root, "tree-sitter.json"), "utf8"),
);
export const checkMetadata = !process.env.CI || process.platform === "darwin";
const buildTimeoutMs = 180_000;
const outputLimitBytes = 16 * 1024 * 1024;

export function run(command, args, cwd = root) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: buildTimeoutMs,
    maxBuffer: outputLimitBytes,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

export function assertMetadata(version, description, license, repository) {
  const metadata = configuration.metadata;
  assert.equal(version, metadata.version);
  assert.equal(description, metadata.description);
  assert.equal(license, metadata.license);
  assert.equal(repository, metadata.links.repository);
}

export function npmArchive(directory) {
  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run distribution checks through npm exec.");
  const [archive] = Object.values(
    JSON.parse(
      run(process.execPath, [
        npm,
        "pack",
        "--json",
        "--ignore-scripts",
        "--pack-destination",
        directory,
      ]),
    ),
  );
  return realpathSync(join(directory, archive.filename));
}

export function unpackNpmArchive(directory) {
  run("tar", ["-xf", npmArchive(directory), "-C", directory]);
  return join(directory, "package");
}
