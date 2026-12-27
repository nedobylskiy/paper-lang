import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "paper-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(...args) {
  const result = spawnSync(process.execPath, ["dist/cli.js", ...args], { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

function source(name, text) {
  const file = join(dir, name + ".paper");
  writeFileSync(file, text);
  return file;
}

function native(file, optimization) {
  const executable = join(dir, basename(file, ".paper") + optimization);
  const compiled = paper("build", file, optimization, "-o", executable);
  assert.equal(compiled.status, 0, compiled.stderr);
  const result = spawnSync(executable, [], { encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

test("all documented examples run as native programs", () => {
  for (const [file, expected] of [
    ["examples/arithmetic.paper", "6\ntrue\n"],
    ["examples/points.paper", "25\n9\n"],
    ["examples/modules/main.paper", "5050\n"],
  ]) {
    for (const opt of ["-O0", "-O2"]) {
      const result = native(file, opt);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expected);
    }
  }
});

test("HIR, CFG MIR and bitcode are available through the CLI", () => {
  const file = "examples/arithmetic.paper";
  for (const stage of ["hir", "mir", "llvm"]) {
    const output = paper("emit-ir", file, "--stage", stage);
    assert.equal(output.status, 0, output.stderr);
    if (stage === "llvm") {
      assert.match(output.stdout, /define i32 @main\(\)/);
    } else {
      const program = JSON.parse(output.stdout);
      assert.equal(program.functions[0].name, "gcd");
      if (stage === "mir") assert.ok(program.functions[0].blocks.some(block => block.term.kind === "branch"));
    }
  }
  const bitcode = join(dir, "test.bc");
  const assembled = paper("build", file, "--emit", "llvm-bc", "-o", bitcode);
  assert.equal(assembled.status, 0, assembled.stderr);
  assert.deepEqual(readFileSync(bitcode).subarray(0, 4), Buffer.from([0x42, 0x43, 0xc0, 0xde]));
  const output = join(dir, "from-bitcode");
  const clang = spawnSync(process.env.PAPER_CLANG ?? "clang", [bitcode, "-o", output], { encoding: "utf8" });
  assert.equal(clang.status, 0, clang.stderr);
  assert.equal(spawnSync(output, [], { encoding: "utf8" }).stdout, "6\ntrue\n");
});

test("checked semantics and evaluation order are preserved by optimization", () => {
  const file = source("ordering", [
    "function echo(x: i32): i32 { print(x); return x; }",
    "function dormant(): bool { return 1 / 0 == 0; }",
    "function first(): auto { return 11; }",
    "function remainder(a: f64, b: f64): f64 { return a % b; }",
    "function main(): i32 {",
    "  const a: i32[2] = [echo(1), echo(2)];",
    "  let b = a;",
    "  b[echo(0)] += echo(5);",
    "  print(a[0]); print(b[0]);",
    "  print(false && dormant()); print(true || dormant());",
    "  let total = 0;",
    "  for (let i = 0; i < 10; i++) {",
    "    if (i == 2) continue;",
    "    if (i == 5) break;",
    "    total += i;",
    "  }",
    "  print(total + first());",
    "  const max: u64 = 18446744073709551615;",
    "  print(max);",
    "  const small: f32 = 0.125;",
    "  print(small * 2);",
    "  print(remainder(3.75, 2));",
    "  print(1.0 / -0.0);",
    "  const nan = 0.0 / 0.0; print(nan != nan);",
    "  return 7;",
    "}",
  ].join("\n"));
  const expected = "1\n2\n0\n5\n1\n6\nfalse\ntrue\n19\n18446744073709551615\n0.25\n1.75\n-inf\ntrue\n";
  for (const opt of ["-O0", "-O2"]) {
    const result = native(file, opt);
    assert.equal(result.status, 7, result.stderr);
    assert.equal(result.stdout, expected);
  }
  assert.equal(paper("run", file, "-O2").status, 7);
});

test("generated arithmetic and control flow match a reference at both optimization levels", () => {
  const cases = Array.from({ length: 64 }, (_, n) => [
    (n * n * 79 + 13) % 701 - 350,
    n * 53 % 101 - 50,
    n % 17,
  ]);
  const expected = cases.map(([initial, factor, count]) => {
    let value = initial;
    for (let i = 0; i < count; i++) {
      if (value % 3 === 0) value = Math.trunc(value / 2) - factor;
      else value += (i - 8) * factor;
    }
    return String(value) + "\n";
  }).join("");
  const file = source("generated", [
    "function calculate(initial: i32, factor: i32, count: i32): i32 {",
    "  let value = initial;",
    "  for (let i = 0; i < count; i++) {",
    "    if (value % 3 == 0) value = value / 2 - factor;",
    "    else value += (i - 8) * factor;",
    "  }",
    "  return value;",
    "}",
    "function main(): void {",
    ...cases.map(values => "  print(calculate(" + values.join(", ") + "));"),
    "}",
  ].join("\n"));
  for (const opt of ["-O0", "-O2"]) {
    const result = native(file, opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  }
});

test("type errors and unsupported constructs produce source diagnostics", () => {
  const programs = [
    ["function main(): void { let x: i8 = 128; }", /out of range for i8/],
    ["function main(): void { const x = 1; x = 2; }", /cannot rebind const/],
    ["function main(): void { if (1) { return; } }", /expected bool, got i32/],
    ["function main(): void { print(missing); }", /unknown value/],
    ["function main(): void { let x: any = 0; }", /unknown or unsupported type|expected an ASCII identifier/],
    ["function main(): void { let x: i32[2] = []; }", /array literal length/],
    ["function main(): void { let x: i64[200000] = zero(); }", /exceeds the 1 MiB value limit/],
    ["function main(): void { let x: i32; print(x); }", /may be uninitialized/],
    ["function main(): void { print(missingFunction()); }", /unknown function/],
    ["function recursive(): auto { return recursive(); } function main(): void {}", /explicit return type/],
    ["function f(): i32 { if (true) return 7; } function main(): void {}", /without returning/],
    ["struct Loop { other: Loop; } function main(): void {}", /recursive fixed layout/],
    ["interface R {} function main(): void {}", /unsupported module syntax/],
    ["function main(): void { memory (x) { } }", /expected a local memory manager/],
    ["function main(): void { break; }", /enclosing loop/],
    ['import { nope } from "./missing.paper"; function main(): void {}', /cannot resolve source file/],
  ];
  for (const [index, [text, diagnostic]] of programs.entries()) {
    const file = source("invalid-" + index, "// Header\n" + text);
    const result = paper("check", file);
    assert.equal(result.status, 1, text);
    assert.match(result.stderr, /invalid-\d+\.paper:2:\d+: error:/);
    assert.match(result.stderr, diagnostic);
  }
});

test("integer and bounds traps report the same source error at -O0 and -O2", () => {
  const failures = [
    ["let x: i8 = 127; x += 1;", /integer overflow/],
    ["let x: u16 = 0; x -= 1;", /integer overflow/],
    ["let x: i32 = 32768; x *= 65536;", /integer overflow/],
    ["let x: i64 = -9223372036854775808; print(-x);", /integer overflow/],
    ["let x: i8 = -128; print(x / -1);", /integer overflow/],
    ["let x: i8 = -128; print(x % -1);", /integer overflow/],
    ["print(8 % 0);", /integer division by zero/],
    ["const a: i32[2] = [1, 2]; print(a[-1]);", /array index out of bounds/],
    ["let a: i32[2] = zero(); const x: u64 = 18446744073709551615; a[x] = 3;", /array index out of bounds/],
    ["const x: u64 = 18446744073709551615; print(x as i64);", /integer conversion out of range/],
    ["const x: i32 = -1; print(x as u32);", /integer conversion out of range/],
  ];
  for (const [index, [text, diagnostic]] of failures.entries()) {
    const file = source("trap-" + index, "function main(): void {\n" + text + "\n}");
    const debug = native(file, "-O0");
    const release = native(file, "-O2");
    assert.equal(debug.status, 1, debug.stderr);
    assert.equal(release.status, 1, release.stderr);
    assert.match(debug.stderr, /trap-\d+\.paper:2:\d+: runtime error:/);
    assert.match(debug.stderr, diagnostic);
    assert.equal(release.stderr, debug.stderr);
  }
});
