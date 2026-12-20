import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { packageName, root } from "../../scripts/tree-sitter.js";

const buildTimeoutMs = 180_000;
const commandOutputBytes = 64 * 1024 * 1024;

export { packageName, root };
export const configuration = JSON.parse(
  readFileSync(join(root, "tree-sitter.json"), "utf8"),
);
export const referencePlatform =
  !process.env.CI || process.platform === "darwin";

export function assertMetadata(version, description, license, repository) {
  const metadata = configuration.metadata;
  assert.equal(version, metadata.version);
  assert.equal(description, metadata.description);
  assert.equal(license, metadata.license);
  assert.equal(repository, metadata.links.repository);
}

export function assertLicenses(directory) {
  const files = existsSync(join(root, "unicode"))
    ? ["LICENSE", "LICENSE-UNICODE"]
    : ["LICENSE"];
  for (const name of files) {
    assert.deepEqual(
      readFileSync(join(directory, name)),
      readFileSync(join(root, name)),
      name,
    );
  }
}

export function execute(
  command,
  args,
  cwd,
  expectedStatus,
  timeoutMs = buildTimeoutMs,
) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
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
  for (const { path } of archive.files) {
    assert.doesNotMatch(
      path,
      /^(target|build|dist|node_modules|[.]git|[.]venv)[/]/,
    );
  }
  return archive;
}

export function unpackNpmArchive(directory) {
  run("tar", ["-xf", packNpmArchive(directory).filename], directory);
  return join(directory, "package");
}
