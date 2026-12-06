import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser, editTree } from "./support/parser.js";

const regularSizes = [32, 128, 512];
const warmups = 1;
const samples = 3;
const normalLatencyMs = 1000;
const growthAllowance = 3;
const timingNoiseMs = 10;

function repeatedUnit(unit, from) {
  const offset = unit.indexOf(from);
  assert.notEqual(offset, -1);
  return (count) => {
    const child = Math.floor(count / 2);
    return {
      source: unit.repeat(count),
      index: child * unit.length + offset,
      oldLength: from.length,
      child,
      childCount: count,
    };
  };
}

const cases = [
  ...["x", "p->x", "p.x"].map((argument) => ({
    name: `renaming x in f(${argument})`,
    input: repeatedUnit(`int t(void){return f(${argument});}\n`, "x"),
    sizes: regularSizes,
    scaling: false,
    to: "y",
  })),
  {
    name: "renaming the middle type in a cast chain inside a call argument",
    input(count) {
      const prefix = "int g(void){return f(v,";
      const head = "(T)";
      return {
        source: `${prefix}${head.repeat(count)}(U*)*p);}`,
        index: prefix.length + Math.floor(count / 2) * head.length + 1,
        oldLength: 1,
        child: 0,
        childCount: 1,
      };
    },
    sizes: regularSizes,
    scaling: true,
    to: "V",
  },
  ...["if (x)", "@"].map((tail) => ({
    name: `renaming the middle type in a macro cast statement followed by ${tail}`,
    input(count) {
      const prefix = "#define M ";
      const head = "(f(x))";
      return {
        source: `${prefix}${head.repeat(count)}(int)+c; ${tail}\nint after;`,
        index: prefix.length + Math.floor(count / 2) * head.length + 1,
        oldLength: 1,
        child: 0,
        childCount: 2,
      };
    },
    sizes: regularSizes,
    scaling: true,
    to: "g",
  })),
  {
    name: "replacing a macro name splice with a space",
    input: repeatedUnit("#define F\\\n(x) x\n", "\\\n"),
    sizes: regularSizes,
    scaling: false,
    to: " ",
  },
  {
    name: "renaming a declaration in the central #if group",
    input: repeatedUnit("#if FEATURE\nint a;\n#else\nint b;\n#endif\n", "a"),
    sizes: [32, 256, 1024],
    scaling: true,
    to: "z",
  },
  {
    name: "renaming the innermost token in nested preprocessing groups",
    input(depth) {
      const prefix = `#define M ${"(@ ".repeat(depth)}`;
      return {
        source: `${prefix}x${")".repeat(depth)}\nint after;\n`,
        index: prefix.length,
        oldLength: 1,
        child: 0,
        childCount: 2,
      };
    },
    sizes: [64, 256, 512, 1024],
    scaling: true,
    to: "y",
  },
  ...[false, true].map((closed) => ({
    name: closed
      ? "removing the closing brace from a macro initializer"
      : "closing an initializer at the end of a macro replacement list",
    input(count) {
      const items = Array.from(
        { length: count },
        (_, i) => `ITEM(value[${i}])`,
      );
      const line = `#define M(value) { ${items.join(", ")}`;
      const suffix = closed ? " }" : "";
      return {
        source: `${line}${suffix}\nint after;\n`,
        index: line.length,
        oldLength: suffix.length,
        child: 0,
        childCount: 2,
      };
    },
    sizes: [8, 32, 128, 1000, 4000],
    scaling: true,
    to: closed ? "" : " }",
  })),
];

function median(times) {
  return times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)];
}

for (const { name, input, sizes, scaling, to } of cases) {
  test(`fresh and incremental parse times for ${name}`, (t) => {
    const parser = createParser();
    let previous;
    for (const count of sizes) {
      const { source, index, oldLength, child, childCount } = input(count);
      const freshTimes = [];
      const incrementalTimes = [];
      for (let run = 0; run < warmups + samples; run++) {
        const start = performance.now();
        const original = parser.parse(source);
        const freshMs = performance.now() - start;
        assert.equal(original.rootNode.hasError, false);
        const updated = editTree(original, source, index, oldLength, to);
        const editStart = performance.now();
        const incremental = parser.parse(updated, original);
        const incrementalMs = performance.now() - editStart;
        assert.equal(incremental.rootNode.hasError, false);
        if (run >= warmups) {
          freshTimes.push(freshMs);
          incrementalTimes.push(incrementalMs);
        }
        if (run === warmups + samples - 1) {
          assert.equal(incremental.rootNode.endIndex, updated.length);
          assert.equal(incremental.rootNode.namedChildCount, childCount);
          const reference = parser.parse(updated).rootNode.namedChild(child);
          assert.ok(reference);
          assert.equal(
            incremental.rootNode.namedChild(child)?.toString(),
            reference.toString(),
          );
        }
      }
      const freshMs = median(freshTimes);
      const incrementalMs = median(incrementalTimes);
      t.diagnostic(
        `${count} units, ${Buffer.byteLength(source)} bytes: fresh ${freshMs.toFixed(3)} ms, incremental ${incrementalMs.toFixed(3)} ms`,
      );
      if (!scaling) {
        assert.ok(
          freshMs < normalLatencyMs && incrementalMs < normalLatencyMs,
          `${count} units: fresh ${freshMs} ms, edit ${incrementalMs} ms`,
        );
      } else if (previous) {
        const allowance = (count / previous.count) * growthAllowance;
        assert.ok(
          freshMs <= previous.freshMs * allowance + timingNoiseMs,
          `${count} units: fresh ${freshMs} ms`,
        );
        assert.ok(
          incrementalMs <= previous.incrementalMs * allowance + timingNoiseMs,
          `${count} units: edit ${incrementalMs} ms`,
        );
      }
      previous = { count, freshMs, incrementalMs };
    }
  });
}
