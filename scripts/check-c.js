import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { root, tokenName } from "./tree-sitter.js";

const warnings = ["-Wall", "-Wextra", "-Werror", "-pedantic"];
const scanner = "src/scanner.c";
const contract = "test/scanner.test.c";
const binding = "test/c/bindings.test.c";
const sources = [
  "bindings/c/tree_sitter/tree-sitter-c.h",
  "bindings/go/scanner.c",
  "bindings/swift/c.h",
  "src/input.h",
  "src/source.h",
  scanner,
  binding,
  contract,
];
const commandTimeoutMs = 60_000;
const diagnosticTimeoutMs = 180_000;
const commandOutputLimitBytes = 64 * 1024 * 1024;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: commandTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: commandOutputLimitBytes,
    stdio: "inherit",
    ...options,
  });
  if (result.error) {
    throw new Error(`${command} ${args.join(" ")}: ${result.error.message}`, {
      cause: result.error,
    });
  }
  if (result.status !== 0) {
    const diagnostics = (result.stderr || result.stdout || "").trim();
    const outcome = result.signal
      ? `terminated by ${result.signal}`
      : `failed with status ${result.status}`;
    throw new Error(
      `${command} ${args.join(" ")} ${outcome}${diagnostics ? `\n${diagnostics}` : ""}`,
    );
  }
  return result;
}

function executableCandidates(name) {
  if (process.platform !== "win32") return [name];
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT")
    .split(";")
    .filter(Boolean)
    .map((extension) => extension.toLowerCase());
  if (extensions.some((extension) => name.toLowerCase().endsWith(extension)))
    return [name];
  return [name, ...extensions.map((extension) => name + extension)];
}

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findExecutable(name, directories) {
  if (isAbsolute(name) || name.includes("/") || name.includes("\\")) {
    if (isExecutable(name)) return name;
    throw new Error(`Cannot execute ${name}.`);
  }
  for (const directory of directories) {
    for (const candidate of executableCandidates(name)) {
      const path = join(directory, candidate);
      if (isExecutable(path)) return path;
    }
  }
  throw new Error(`Cannot find ${name} on PATH.`);
}

function versionMajor(command) {
  const version = run(command, ["--version"], { stdio: "pipe" }).stdout;
  const match = version.match(/version ([0-9]+)/);
  if (match === null)
    throw new Error(`Cannot determine the version of ${command}.`);
  return Number(match[1]);
}

function llvmCommands() {
  if (process.platform === "darwin") {
    const directory = "/opt/homebrew/opt/llvm/bin";
    return {
      clang: findExecutable(join(directory, "clang"), []),
      clangd: findExecutable(join(directory, "clangd"), []),
      clangFormat: findExecutable(join(directory, "clang-format"), []),
    };
  }
  const directories = (process.env.PATH ?? "").split(delimiter);
  const clangFormat = findExecutable(
    process.env.CLANG_FORMAT ?? "clang-format",
    directories,
  );
  const directory = dirname(realpathSync(clangFormat));
  return {
    clang: findExecutable(
      process.env.CLANG ?? "clang",
      process.env.CLANG === undefined ? [directory] : directories,
    ),
    clangd: findExecutable(
      process.env.CLANGD ?? "clangd",
      process.env.CLANGD === undefined ? [directory] : directories,
    ),
    clangFormat,
  };
}

function checkExternalTokenOrder(clang, directory) {
  const grammar = JSON.parse(
    readFileSync(join(root, "src/grammar.json"), "utf8"),
  );
  const assertions = grammar.externals.map(
    (external, index) =>
      `typedef char external_${index}[${tokenName(external)} == ${index} ? 1 : -1];`,
  );
  assertions.push(
    `typedef char external_count[TOKEN_COUNT == ${grammar.externals.length} ? 1 : -1];`,
  );
  const path = join(directory, "token-order.c");
  writeFileSync(path, ['#include "tokens.h"', ...assertions, ""].join("\n"));
  for (const standard of ["c99", "c17"])
    run(clang, [
      `-std=${standard}`,
      ...warnings,
      "-Isrc",
      "-fsyntax-only",
      path,
    ]);
}

function checkAllocatorSymbols(clang, directory) {
  const object = join(directory, "scanner.o");
  run(clang, [
    "-std=c17",
    ...warnings,
    "-DTREE_SITTER_REUSE_ALLOCATOR",
    "-c",
    scanner,
    "-o",
    object,
  ]);
  const output = run("nm", ["-u", object], { stdio: "pipe" }).stdout;
  const symbols = new Set(
    output
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/ +/).at(-1)?.replace(/^_/, "")),
  );
  const allocators = ["malloc", "calloc", "realloc", "free"];
  if (
    allocators.some((name) => symbols.has(name)) ||
    !allocators.some((name) => symbols.has(`ts_current_${name}`))
  )
    throw new Error("Scanner must use the Tree-sitter allocator.");
}

function main(args) {
  if (
    args.length > 1 ||
    (args.length === 1 &&
      !["--write", "--test", "--sanitize"].includes(args[0]))
  ) {
    throw new Error(
      "Usage: node scripts/check-c.js [--write | --test | --sanitize]",
    );
  }
  const [mode] = args;
  const testing = ["--test", "--sanitize"].includes(args[0]);
  const { clang, clangd, clangFormat } = testing
    ? {
        clang: findExecutable(
          process.env.CC ??
            (process.platform === "darwin"
              ? "/opt/homebrew/opt/llvm/bin/clang"
              : "clang"),
          (process.env.PATH ?? "").split(delimiter),
        ),
        clangd: "",
        clangFormat: "",
      }
    : llvmCommands();
  if (
    !testing &&
    new Set([clang, clangd, clangFormat].map(versionMajor)).size !== 1
  )
    throw new Error(
      "clang, clangd, and clang-format must use the same LLVM major version.",
    );
  if (mode === "--write") {
    run(clangFormat, ["-i", ...sources]);
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "c-scanner-"));
  try {
    if (!mode) {
      for (const source of sources) {
        const env = { ...process.env };
        if (source === binding) {
          const include = run(
            "pkg-config",
            ["--variable=includedir", "tree-sitter"],
            {
              stdio: "pipe",
            },
          ).stdout.trim();
          env.CPATH = [join(root, "bindings/c"), include, env.CPATH]
            .filter(Boolean)
            .join(delimiter);
        }
        run(clangd, ["--log=error", "--tweaks=", `--check=${source}`], {
          env,
          timeout: diagnosticTimeoutMs,
        });
      }
      checkAllocatorSymbols(clang, directory);
      run(clangFormat, ["--dry-run", "--Werror", ...sources]);
      return;
    }
    checkExternalTokenOrder(clang, directory);
    const sanitizer =
      mode === "--sanitize"
        ? [
            "-O1",
            "-g",
            "-fsanitize=address,undefined",
            "-fno-omit-frame-pointer",
            "-fno-sanitize-recover=all",
          ]
        : [];
    const binary = join(
      directory,
      process.platform === "win32" ? "scanner.exe" : "scanner",
    );
    for (const standard of ["c99", "c17"])
      for (const allocator of [[], ["-DTREE_SITTER_REUSE_ALLOCATOR"]]) {
        run(clang, [
          `-std=${standard}`,
          ...warnings,
          ...sanitizer,
          ...allocator,
          contract,
          "-o",
          binary,
        ]);
        run(binary, []);
      }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
