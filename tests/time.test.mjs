import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "paper-time-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(executable, args) {
  const result = spawnSync(executable, args, { encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function paper(...args) {
  return invoke(process.execPath, ["dist/cli.js", ...args]);
}

function source(name, content) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, content);
  return path;
}

test("std:time provides monotonic instants and converts durations at both optimization levels", () => {
  const path = source("time", `
    import { Duration as Span, Instant as Stamp, Time as Clock } from "std:time";
    import { console } from "std";
    struct Mark { time: Stamp; span: Span; }

    pure function delta(start: Stamp, end: Stamp): Span { return Clock.between(start, end); }

    function main(): void {
      const start = Clock.now();
      const elapsed = Clock.elapsed(Clock.now());
      const mark: Mark = { time: Clock.now(), span: elapsed };
      let budget = Span.fromSeconds(1);
      budget += Span.fromMilliseconds(250);
      const rest: Span = budget - Span.fromMilliseconds(125);
      console.log(mark.time >= start, delta(start, start) == zero(), Clock.elapsed(start) >= mark.span);
      console.log(Span.toSeconds(rest), Span.toMilliseconds(rest), Span.toNanoseconds(rest));
      console.log(Span.toNanoseconds(Span.fromNanoseconds(18446744073709551615)));
    }`);
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("run", path, opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "true true true\n1.125 1125 1125000000\n18446744073709551615\n");
  }
  const hir = paper("emit-ir", path, "--stage", "hir");
  assert.equal(hir.status, 0, hir.stderr);
  const { functions } = JSON.parse(hir.stdout);
  assert.deepEqual(functions.find(fn => fn.name === "delta").effects, []);
  assert.ok(functions.find(fn => fn.name === "main").effects.includes("time"));
});

test("monotonic instants can be compared across threads and survive native bitcode linking", () => {
  const path = source("thread-time", `
    import { Instant, Time } from "std:time";
    thread function stamp(): Instant { return Time.now(); }
    function main(): void {
      const start = Time.now();
      const worker = spawn(stamp());
      const end = join(worker);
      print(start <= end);
    }`);
  const bc = join(dir, "clock.bc");
  const artifact = join(dir, process.platform === "win32" ? "clock.exe" : "clock");
  const built = paper("build", path, "--emit", "llvm-bc", "-O2", "-o", bc);
  assert.equal(built.status, 0, built.stderr);
  const windows = process.platform === "win32";
  const args = [bc, "runtime/time.c", "runtime/synchronization.c", "-o", artifact];
  if (!windows) args.push("-pthread");
  const linked = invoke(process.env.PAPER_CLANG ?? "clang", args);
  assert.equal(linked.status, 0, linked.stderr);
  const run = invoke(artifact, []);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "true\n");
});

test("time checking rejects forged instants, mixed units and direct clock access in pure code", () => {
  const prelude = 'import { Duration, Instant, Time } from "std:time";\n';
  const cases = [
    ["pure function main(): void { Time.now(); }", /has effects: time/],
    ["function main(): void { const start: Instant = zero(); }", /zero\(\) cannot create an Instant/],
    ["struct Snapshot { stamps: Instant[2]; } function main(): void { const state: Snapshot = zero(); }",
      /zero\(\) cannot create an Instant/],
    ["function main(): void { Duration.toSeconds(Time.now()); }", /expected Duration, got Instant/],
    ["function main(): void { Time.elapsed(42); }", /expected Instant, got i32/],
    ["function main(): void { const d = Duration.fromSeconds(1); print(d as u64); }", /supported casts/],
  ];
  for (const [index, [content, diagnostic]] of cases.entries()) {
    const checked = paper("check", source("bad-time-" + index, prelude + content));
    assert.equal(checked.status, 1, checked.stderr);
    assert.match(checked.stderr, diagnostic);
  }
});

test("duration scale, addition and subtraction detect overflow or negative results", () => {
  const cases = [
    "Duration.fromSeconds(18446744073709551615);",
    "Duration.fromNanoseconds(18446744073709551615) + Duration.fromNanoseconds(1);",
    "Duration.fromNanoseconds(0) - Duration.fromNanoseconds(1);",
  ];
  for (const [index, body] of cases.entries()) {
    const path = source("overflow-" + index, 'import { Duration } from "std";\nfunction main(): void { ' + body + ' }');
    const run = paper("run", path, "-O2");
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /runtime error: integer overflow/);
  }
});
