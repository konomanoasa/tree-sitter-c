import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { posix, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const { name, scripts } = JSON.parse(
  readFileSync(resolve(root, "package.json"), "utf8"),
);
const { bindings, grammars } = JSON.parse(
  readFileSync(resolve(root, "tree-sitter.json"), "utf8"),
);
const languages = new Set(grammars.map((grammar) => grammar.name));
const directory = resolve(root, "test");
const files = new Set(
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      posix.join(
        relative(directory, entry.parentPath).replaceAll("\\", "/"),
        entry.name,
      ),
    ),
);
const corpus = [...files].filter((file) => file.startsWith("corpus/"));
const extract = files.has("support/parser-cases.json");
const hasQueries = grammars.some((grammar) => grammar.highlights);
const hasScanner = grammars.some(({ path }) =>
  existsSync(resolve(root, path, "src/scanner.c")),
);
const performance = files.has("performance.test.js");
const required = [
  "build.test.js",
  "node/bindings.test.js",
  "node/build.test.js",
  "python/bindings.test.py",
  "python/build.test.js",
  "rust/bindings.test.rs",
  "rust/build.test.js",
];
if (bindings.c) required.push("c/bindings.test.c", "c/build.test.js");
if (bindings.go) required.push("go/bindings_test.go", "go/build.test.js");
if (bindings.swift)
  required.push("swift/bindings.test.swift", "swift/build.test.js");
if (hasScanner) required.push("scanner.test.c");
if (extract) required.push("parser.test.js");
if (/(?:^|\/)tree-sitter-(?:bash|dash|sh)$/.test(name)) {
  required.push("here-document.test.js", "word.test.js");
}
for (const file of required) assert.ok(files.has(file), `missing test/${file}`);
assert.equal(
  files.has("highlight.test.js"),
  hasQueries,
  "highlight test and queries",
);
assert.equal(
  extract,
  corpus.length === 0,
  "expected corpus or diagnostic cases",
);
assert.equal(extract, !hasQueries, "only diagnostic parsers omit highlighting");
assert.equal(
  scripts["test:performance"],
  performance ? "node --test test/performance.test.js" : undefined,
);
assert.equal(
  scripts["test:fuzz"],
  extract
    ? undefined
    : "npm run tree-sitter -- fuzz-all --iterations 100 --edits 5",
);
assert.equal(
  scripts["test:sanitize"],
  hasScanner ? "node scripts/check-c.js --sanitize" : undefined,
);
assert.equal(
  scripts["check:queries"],
  hasQueries ? "npm run tree-sitter -- check-queries" : undefined,
);

if (extract) {
  const cases = JSON.parse(
    readFileSync(resolve(directory, "support/parser-cases.json"), "utf8"),
  );
  assert.ok(
    Array.isArray(cases) && cases.length > 0,
    "missing diagnostic cases",
  );
  const names = new Set();
  for (const { name, source, expected, structure, children } of cases) {
    assert.ok(
      typeof name === "string" && name.trim() && !names.has(name),
      name,
    );
    names.add(name);
    assert.ok(
      typeof source === "string" ||
        (Array.isArray(source) &&
          source.every(
            (byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255,
          )),
      name,
    );
    assert.ok(
      expected !== undefined ||
        structure !== undefined ||
        children !== undefined,
      name,
    );
    if (expected !== undefined) assert.ok(Array.isArray(expected), name);
  }
}

const ordinary = [];
const modules = new Map();
const consumers = new Map();
for (const file of files) {
  if (file.startsWith("corpus/")) {
    checkCorpus(file);
    continue;
  }
  if (!required.includes(file) && file !== "support/parser-cases.json") {
    assert.match(
      file,
      /^(?:(?:cst|highlight|incremental|parser|performance|recovery)\.test|support\/(?:build|cst|parser|workloads))\.js$/,
    );
  }
  if (!file.endsWith(".js")) continue;
  const source = readFileSync(resolve(directory, file), "utf8");
  if (file.endsWith(".test.js")) {
    assert.match(source, /^import assert from "node:assert\/strict";/m, file);
    assert.match(
      source,
      /^import \{[^}]*\btest\b[^}]*\} from "node:test";/m,
      file,
    );
  }
  const imports = [];
  for (const [, path] of source.matchAll(
    /^import\s+(?:[^"';]+?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/gm,
  )) {
    const target = posix.join(posix.dirname(file), path);
    assert.ok(!target.endsWith(".test.js"), `${file} imports ${target}`);
    if (target.startsWith("support/")) {
      assert.ok(files.has(target), `${file} imports missing ${target}`);
      imports.push(target);
    }
  }
  modules.set(file, imports);
  if (file.startsWith("support/")) consumers.set(file, new Set());
  else if (file !== "performance.test.js" && !file.endsWith("/build.test.js"))
    ordinary.push(`test/${file}`);
}
for (const file of modules.keys()) {
  if (file.endsWith(".test.js")) visit(file, file);
}
for (const [file, users] of consumers)
  assert.ok(users.size > 1, `${file} needs multiple test files`);

const steps = [];
if (!extract) steps.push("npm run tree-sitter -- test-corpus --rebuild");
steps.push("node-gyp build");
steps.push(`node --test --test-concurrency=1 ${ordinary.sort().join(" ")}`);
if (hasScanner) steps.push("node scripts/check-c.js --test");
assert.equal(
  scripts.test,
  steps.join(" && "),
  "normal test order and coverage",
);

function visit(file, test) {
  for (const target of modules.get(file) ?? []) {
    const users = consumers.get(target);
    if (!users || users.has(test)) continue;
    users.add(test);
    visit(target, test);
  }
}

function checkCorpus(file) {
  assert.match(file, /^corpus\/[a-z][a-z0-9_]*\.txt$/);
  const text = readFileSync(resolve(directory, file), "utf8");
  const header = text.split("\n", 1)[0];
  const headerPattern = /^={18}[^=\r\n]*$/m;
  assert.match(header, headerPattern, file);
  const suffix = header.slice(18);
  const divider = `---${suffix}`;
  const sections = text.split(new RegExp(`^${RegExp.escape(header)}\\n`, "m"));
  assert.equal(sections.shift(), "", file);
  assert.equal(sections.length % 2, 0, file);
  const names = new Set();
  for (let i = 0; i < sections.length; i += 2) {
    const [title, ...attrs] = sections[i].trimEnd().split("\n");
    const label = `${file}: ${title}`;
    assert.match(title, /^[A-Z]/, label);
    assert.ok(!names.has(title), label);
    names.add(title);
    assert.equal(new Set(attrs).size, attrs.length, label);
    const selected = attrs.filter((item) => item.startsWith(":language("));
    for (const attr of attrs) assert.match(attr, /^:[a-z]+(?:\(.+\))?$/, label);
    if (languages.size > 1) assert.ok(selected.length, label);
    for (const item of selected)
      assert.ok(languages.has(item.slice(10, -1)), label);
    const body = sections[i + 1].split("\n");
    const split = body.lastIndexOf(divider);
    assert.ok(split >= 0, label);
    const expected = body
      .slice(split + 1)
      .join("\n")
      .trim();
    assert.doesNotMatch(
      suffix ? expected : sections[i + 1],
      headerPattern,
      `${label}: use one header suffix per file`,
    );
    assert.equal(expected.length === 0, attrs.includes(":error"), label);
  }
}
