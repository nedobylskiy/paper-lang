import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "paper-async-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(...args) {
  const result = spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function source(name, text) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, text);
  return path;
}

const job = `
class Job { id: i32; drop(): void { print(this.id); } }
`;

test("bounded FIFO transfers owned messages and preserves async frames at both optimization levels", () => {
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", "examples/pipeline.paper", opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0\n100\n1\n101\n2\n102\n");
  }
  const ir = paper("emit-ir", "examples/pipeline.paper", "--stage", "llvm");
  assert.equal(ir.status, 0, ir.stderr);
  assert.match(ir.stdout, /switch i32 %pc/);
  assert.match(ir.stdout, /@paper_channel_(send|receive)/);
});

test("cancel drops unstarted inputs, suspended frames, waiting sends and unclaimed results once", () => {
  const path = source("cancellation", job + `
    async function finish(move item: Job): Promise<Job> { return move item; }
    async function wait(move item: Job, ch: Channel<Job>): void {
      const inner = new Job(3);
      await ch.send(new Job(4));
    }
    async function main(): void {
      const unused = finish(new Job(1));
      cancel(unused);
      const ch = new Channel<Job>(1);
      await ch.send(new Job(5));
      const blocked = wait(new Job(2), ch);
      const finished = finish(new Job(6));
      await yieldNow();
      cancel(finished);
      cancel(blocked);
    }`);
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", path, opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1\n6\n4\n3\n2\n5\n");
  }
});

test("close permits draining and destroys rejected messages; deadlock cancels the task tree", () => {
  const path = source("closing", job + `
    async function main(): void {
      const ch = new Channel<Job>(1);
      await ch.send(new Job(1));
      ch.close();
      const sent = await ch.send(new Job(2));
      print(sent);
      let received: Job;
      received = await ch.receive();
      const bad = await ch.receive();
    }`);
  const result = paper("run", path, "-O2");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "2\nfalse\n1\n");
  assert.match(result.stderr, /receive on a closed, empty channel/);

  const deadlock = source("deadlock", job + `
    async function child(move item: Job, ch: Channel<Job>): void { await ch.receive(); }
    async function main(): void {
      const ch = new Channel<Job>(1);
      await child(new Job(9), ch);
    }`);
  const stopped = paper("run", deadlock, "-O0");
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.equal(stopped.stdout, "9\n");
  assert.match(stopped.stderr, /async deadlock/);
});

test("async scalars and aggregates interoperate with separately linked LLVM bitcode and memory domains", () => {
  const path = source("native", job + `
    struct Pair { id: i32; done: bool; }
    async function echo(move item: Job, ch: Channel<Pair>): i32 {
      const manager = new OpaqueMemory();
      memory (manager) {
        const numbers: i32[] = [item.id];
        print(numbers[0]);
      }
      await ch.send({ id: item.id, done: true });
      return 7;
    }
    async function main(): i32 {
      const ch = new Channel<Pair>(1);
      const task = echo(new Job(8), ch);
      const pair = await ch.receive();
      if (pair.done) print(pair.id);
      return await task;
    }`);
  const bitcode = join(dir, "async.bc");
  const build = paper("build", path, "--emit", "llvm-bc", "-O2", "-o", bitcode);
  assert.equal(build.status, 0, build.stderr);
  const executable = join(dir, "async-native");
  const link = spawnSync(process.env.PAPER_CLANG ?? "clang", [
    bitcode, "runtime/async.c", "runtime/memory.c", "-lm", "-o", executable,
  ], { encoding: "utf8" });
  if (link.error) throw link.error;
  assert.equal(link.status, 0, link.stderr);
  const run = spawnSync(executable, [], { encoding: "utf8", timeout: 5000 });
  if (run.error) throw run.error;
  assert.equal(run.status, 7, run.stderr);
  assert.equal(run.stdout, "8\n8\n8\n");
});

test("effects reach a fixed point across modules and through implicit drops", () => {
  source("library", `
    export local function observe(n: i32): void { print(n); }
    export function first(n: i32): void { if (n > 0) second(n - 1); }
    function second(n: i32): void { observe(n); first(n); }
  `);
  const path = source("effects", `
    import { first } from "./library.paper";
    pure function twice(n: i32): i32 { return n + n; }
    function main(): void { first(twice(2)); }
  `);
  for (const stage of ["hir", "mir"]) {
    const dump = paper("emit-ir", path, "--stage", stage);
    assert.equal(dump.status, 0, dump.stderr);
    const { functions } = JSON.parse(dump.stdout);
    assert.deepEqual(functions.find(fn => fn.name === "twice").effects, []);
    const exported = functions.find(fn => fn.name === "first");
    assert.equal(exported.exported, true);
    assert.deepEqual(exported.effects, ["io", "local"]);
    assert.deepEqual(functions.find(fn => fn.name === "main").effects, ["io", "local"]);
  }

  const hidden = source("effect-drop", job + `
    pure function discard(move item: Job): void {}
    function main(): void {}
  `);
  const result = paper("check", hidden);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pure function 'discard' has effects: io/);
});

test("async checking rejects shared mutation, live loans, wrong messages and repeated consumption", () => {
  const cases = [
    ["", "const ch = new Channel<i32>(1); await ch.send(true);", /expected i32, got bool/],
    ["", "const ch = new Channel<Job>(1); const job = new Job(1); await ch.send(job);", /send requires an owned/],
    ["", "const ch = new Channel<Job>(1); const job = new Job(1); await ch.send(move job); print(job.id);", /already moved/],
    ["async function work(item: Job): void { item.id = 1; }", "", /cannot capture borrowed parameters/],
    ["", "const job = new Job(1); const view = job; await yieldNow(); print(view.id);", /cannot cross await/],
    ["async function work(): void {}", "const task = work(); await task; cancel(task);", /already moved/],
    ["async function work(): void {}", "const task = work(); const clone = copy task;", /cannot copy a task/],
    ["", "const m = new ArenaMemory(); memory (m) { await yieldNow(); }", /explicit memory scope/],
    ["", "const ch = new Channel<i32>(1); ch.receive();", /receive requires await/],
  ];
  for (const [index, [prelude, body, diagnostic]] of cases.entries()) {
    const path = source("invalid-" + index, job + prelude + " async function main(): void { " + body + " }");
    const result = paper("check", path);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  }
  const synchronous = paper("check", source("sync-await", "function main(): void { await yieldNow(); }"));
  assert.equal(synchronous.status, 1);
  assert.match(synchronous.stderr, /await requires an async function/);
});
