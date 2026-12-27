import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "paper-stdlib-"));
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(command, args) {
  const result = spawnSync(command, args, { cwd: dir, encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function paper(...args) {
  return invoke(process.execPath, [cli, ...args]);
}

function file(name, text) {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

test("std imports expose pure math and console streams with scalar and domain string support", () => {
  const main = file("std.paper", `
    import { Math as math } from "std:math";
    import { console as terminal } from "std:console";
    pure function hypotenuse(x: f64, y: f64): f64 { return math.sqrt(x * x + y * y); }
    function main(): void {
      const storage = new OpaqueMemory();
      memory (storage) {
        const message = "é\\0漢";
        terminal.log(hypotenuse(3, 4), message, true, math.pow(2, 3));
        terminal.info(math.PI > 3.14, math.round(-1.5), 1.0 / math.round(-0.5) < 0.0);
        terminal.warn(math.min(6, 2), 1.0 / math.min(-0.0, 0.0) < 0.0);
      }
      terminal.error("error", 7);
      terminal.log();
    }
  `);
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("run", main, opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "5 é\0漢 true 8\ntrue -1 true\n\n");
    assert.equal(run.stderr.replaceAll("\r\n", "\n"), "2 true\nerror 7\n");
  }
  const hir = paper("emit-ir", main, "--stage", "hir");
  assert.equal(hir.status, 0, hir.stderr);
  assert.deepEqual(JSON.parse(hir.stdout).functions.find(fn => fn.name === "hypotenuse").effects, []);
});

test("std library diagnostics preserve type, effects and borrow checks", () => {
  const invalid = [
    ['import { missing } from "std"; function main(): void {}', /not exported/],
    ['import { Math } from "std"; function main(): void { Math.sqrt(true); }', /expected f64, got bool/],
    ['import { Math } from "std"; function main(): void { Math.pow(2); }', /expects 2 arguments/],
    ['function main(): void { Math.sqrt(4); }', /unknown value|named functions/],
    ['import { console } from "std"; pure function main(): void { console.log(1); }', /has effects: io/],
    [`import { console } from "std";
      function consume(move text: string): i32 { return 1; }
      function main(): void { const text = "abc"; console.log(text, consume(move text)); }`, /conflicting access/],
  ];
  for (const [index, [content, diagnostic]] of invalid.entries()) {
    const result = paper("check", file("invalid-std-" + index + ".paper", content));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  }
});

const windows = process.platform === "win32";
const library = windows ? "./paper-ffi-fixture.dll" : "./libpaper-ffi-fixture.so";

test("unsafe C-ABI imports call shared-library symbols and support exported aliases", () => {
  const fixture = file("native.c", `
    #include <stdbool.h>
    #include <stdint.h>
    #ifdef _WIN32
    #define PUBLIC __declspec(dllexport)
    #else
    #define PUBLIC
    #endif
    PUBLIC int8_t adjust(int8_t value, uint16_t step, bool add) { return add ? value + step : value - step; }
    PUBLIC double multiply(float first, double second) { return first * second; }
    PUBLIC bool yes(void) { return true; }
    PUBLIC void reset(void) {}
  `);
  const native = invoke(process.env.PAPER_CLANG ?? "clang", [
    "-shared", ...(!windows ? ["-fPIC"] : []), fixture, "-o", library,
  ]);
  assert.equal(native.status, 0, native.stderr);
  file("bindings.paper", `
    export extern function tweak(value: i8, step: u16, add: bool): i8 from "${library}" as "adjust";
    export extern function multiply(a: f32, b: f64): f64 from "${library}";
    export extern function yes(): bool from "${library}";
    export extern function reset(): void from "${library}";
  `);
  const main = file("native.paper", `
    import { console } from "std";
    import { tweak as calc, multiply, yes, reset } from "./bindings.paper";
    function main(): void {
      unsafe {
        reset();
        console.log(calc(-8, 3, yes()), calc(-8, 3, false), multiply(1.5, 4));
      }
    }
  `);
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", main, opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.replaceAll("\r\n", "\n"), "-5 -11 6\n");
  }
  const hir = paper("emit-ir", main, "--stage", "hir");
  assert.equal(hir.status, 0, hir.stderr);
  assert.deepEqual(JSON.parse(hir.stdout).functions[0].effects, ["io", "unsafe"]);
});

test("foreign signatures and loader errors are reported at the source", () => {
  const declarations = 'extern function missing(): i32 from "' + library + '";';
  const cases = [
    ["unsafe", declarations + "function main(): void { missing(); }", /requires an unsafe block/, "check"],
    ["pure", declarations + "pure function main(): void { unsafe { missing(); } }", /effects: io, unsafe/, "check"],
    ["signature", `extern function invalid(x: string): void from "${library}"; function main(): void {}`, /requires? C ABI scalars/, "check"],
    ["library", `extern function missing(): i32 from "./absent${windows ? ".dll" : ".so"}"; function main(): void { unsafe { missing(); } }`, /cannot load shared library.*absent/, "run"],
  ];
  const fixture = file("missing-symbol.c", "int available(void) { return 1; }");
  const otherLibrary = windows ? "./symbols.dll" : "./symbols.so";
  const built = invoke(process.env.PAPER_CLANG ?? "clang", ["-shared", fixture, "-o", otherLibrary]);
  assert.equal(built.status, 0, built.stderr);
  cases.push(["symbol", `extern function missing(): i32 from "${otherLibrary}"; function main(): void { unsafe { missing(); } }`, /cannot find symbol 'missing'/, "run"]);

  for (const [name, content, diagnostic, command] of cases) {
    const result = paper(command, file(name + ".paper", content));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(name + "\\.paper:1:"));
    assert.match(result.stderr, diagnostic);
  }
});

test("Windows target emits PE-compatible LLVM IR with runtime DLL resolution", () => {
  const main = file("windows.paper", `
    import { console } from "std";
    extern function narrow(value: i8): i8 from "./sample.dll";
    function main(): void { unsafe { console.log(narrow(-2)); } }
  `);
  const windowsIR = paper("emit-ir", main, "--stage", "llvm", "--target", "x86_64-w64-windows-gnu");
  assert.equal(windowsIR.status, 0, windowsIR.stderr);
  assert.match(windowsIR.stdout, /target triple = "x86_64-w64-windows-gnu"/);
  assert.match(windowsIR.stdout, /call i8 %t\d+\(i8 -2\)/);
  assert.match(windowsIR.stdout, /call ptr @paper_console_stream/);
  const linuxIR = paper("emit-ir", main, "--stage", "llvm", "--target", "x86_64-unknown-linux-gnu");
  assert.equal(linuxIR.status, 0, linuxIR.stderr);
  assert.match(linuxIR.stdout, /call signext i8 %t\d+\(i8 signext -2\)/);
});
