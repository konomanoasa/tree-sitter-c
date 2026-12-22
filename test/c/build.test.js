import assert from "node:assert/strict";
import {
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertLicenses,
  configuration,
  packageName,
  referencePlatform,
  run,
  unpackNpmArchive,
} from "../support/build.js";

const windows = process.platform === "win32";
const compiler =
  process.env.CC ??
  (process.platform === "darwin"
    ? "/opt/homebrew/opt/llvm/bin/clang"
    : "clang");

function installGrammar(build, directory) {
  const source = unpackNpmArchive(directory);
  assertLicenses(source);
  const prefix = join(directory, "install");
  if (build === "CMake") {
    run(
      "cmake",
      [
        "-S",
        source,
        "-B",
        "build",
        "-DBUILD_SHARED_LIBS=OFF",
        "-DCMAKE_INSTALL_LIBDIR=lib",
        `-DCMAKE_INSTALL_PREFIX=${prefix}`,
        ...(windows ? [] : [`-DCMAKE_C_COMPILER=${compiler}`]),
      ],
      directory,
    );
    run(
      "cmake",
      ["--build", "build", "--config", "Release", "--target", "install"],
      directory,
    );
  } else {
    run("make", [`CC=${compiler}`], source);
    run("make", ["install", `CC=${compiler}`, `PREFIX=${prefix}`], source);
  }

  const lib = join(prefix, "lib");
  const pc = join(lib, "pkgconfig", `${packageName}.pc`);
  if (referencePlatform) {
    const { metadata } = configuration;
    const lines = readFileSync(pc, "utf8").split(/\r?\n/);
    assert.ok(lines.includes(`Name: ${packageName}`));
    assert.ok(lines.includes(`Version: ${metadata.version}`));
    assert.ok(lines.includes(`Description: ${metadata.description}`));
    assert.ok(lines.includes(`URL: ${metadata.links.repository}`));
  }
  return { prefix, lib, pc };
}

function compileConsumer(directory, { prefix, lib, pc }) {
  const binary = join(directory, windows ? "consumer.exe" : "consumer");
  const binding = join(import.meta.dirname, "bindings.test.c");
  const args = [];
  if (windows) {
    args.push(
      "--driver-mode=cl",
      "/std:c17",
      "/MD",
      binding,
      `/Fe:${binary}`,
      `/I${join(prefix, "include")}`,
      join(lib, `${packageName}.lib`),
      "tree-sitter.lib",
    );
    const runtime = process.env.TREE_SITTER_PREFIX;
    if (runtime)
      args.push(
        `/I${join(runtime, "include")}`,
        "/link",
        `/LIBPATH:${join(runtime, "lib")}`,
      );
  } else {
    const installed = run(
      "pkg-config",
      ["--variable=prefix", pc],
      directory,
    ).trim();
    assert.equal(realpathSync(installed), realpathSync(prefix));
    const flags = run(
      "pkg-config",
      ["--cflags", "--libs", pc, "tree-sitter"],
      directory,
    );
    writeFileSync(join(directory, "flags.rsp"), flags);
    args.push(
      "-std=c17",
      binding,
      "-o",
      binary,
      "@flags.rsp",
      `-Wl,-rpath,${lib}`,
    );
  }
  run(compiler, args, directory);
  return binary;
}

for (const build of windows ? ["CMake"] : ["CMake", "Make"]) {
  test(`a C consumer uses the c grammar and highlights installed by ${build} from the npm archive`, () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "c-dist-"));
    const directory = scratch.path;
    const installed = installGrammar(build, directory);
    const binary = compileConsumer(directory, installed);
    const highlights = configuration.grammars.map(({ name }) =>
      join(
        installed.prefix,
        "share/tree-sitter/queries",
        name,
        "highlights.scm",
      ),
    );
    assert.equal(
      run(binary, highlights, directory).trim(),
      "Parsed c and captured constant.macro.",
    );
  });
}
