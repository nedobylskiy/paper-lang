import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "paper-sync-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function paper(command, file, ...args) {
  const result = spawnSync(process.execPath, ["dist/cli.js", command, file, ...args], { encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function source(name, text) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, text);
  return path;
}

test("OS threads share locks and drop joins an unconsumed thread", () => {
  const path = source("workers", `
    struct State { slots: i32[2]; }
    thread function worker(state: Mutex<State>, gate: Atomic<i32>, index: usize): i32 {
      let entered = false;
      while (!entered) {
        const previous = gate.load();
        entered = gate.compareExchange(previous, previous + 1);
      }
      while (gate.load() < 2) yieldThread();
      for (let i = 0; i < 5000; i++) {
        lock (state) as record {
          record.slots[index] += 1;
          record.slots[1 - index] += 1;
        }
      }
      return 123;
    }
    function main(): void {
      const state = new Mutex<State>(zero());
      const gate = new Atomic<i32>(0);
      const first = spawn(worker(state, gate, 0));
      { const second = spawn(worker(state, gate, 1)); }
      print(join(first));
      lock (state) as record { print(record.slots[0]); print(record.slots[1]); }
    }
  `);
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("run", path, opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replaceAll("\r\n", "\n"), "123\n10000\n10000\n");
  }
});

test("RwLock admits simultaneous readers and lexical exits release guards", () => {
  const path = source("rwlock", `
    thread function reader(value: RwLock<i32>, barrier: Atomic<i32>): i32 {
      lock read (value) as current {
        let entered = false;
        while (!entered) {
          const previous = barrier.load();
          entered = barrier.compareExchange(previous, previous + 1);
        }
        while (barrier.load() != 2) yieldThread();
        return current;
      }
    }
    function main(): void {
      const value = new RwLock<i32>(5);
      const barrier = new Atomic<i32>(0);
      const a = spawn(reader(value, barrier));
      const b = spawn(reader(value, barrier));
      print(join(a) + join(b));
      for (let i = 0; i < 5; i++) {
        lock (value) as current {
          current += 1;
          if (i == 0) continue;
          break;
        }
      }
      lock read (value) as current { print(current); }
    }
  `);
  const run = paper("run", path, "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "10\n7\n");
});

test("synchronization handles stay live across async suspension and atomic operations preserve scalar types", () => {
  const path = source("atomic", `
    async function worker(state: Mutex<i32>, n: Atomic<i8>, flag: Atomic<bool>): void {
      await yieldNow();
      lock (state) as value { value += 1; }
      print(n.swap(-7));
      print(n.compareExchange(-7, -128));
      print(n.load());
      print(flag.compareExchange(false, true));
      flag.store(false);
      print(flag.load());
    }
    async function main(): void {
      const state = new Mutex<i32>(9);
      const n = new Atomic<i8>(-1);
      const flag = new Atomic<bool>(false);
      await worker(state, n, flag);
      lock (state) as value { print(value); }
    }
  `);
  const run = paper("run", path, "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.replaceAll("\r\n", "\n"), "-1\ntrue\n-128\ntrue\nfalse\n10\n");
});

test("the checker enforces thread portability, guard scopes and linear joins", () => {
  const cases = [
    ["function ordinary(): void {} function main(): void { spawn(ordinary()); }", /spawn expects.*thread function/],
    ["thread function f(x: string): void {} function main(): void {}", /thread parameters require copyable data/],
    ["function f(): void { print(\"local heap\"); } thread function worker(): void { f(); } function main(): void {}", /thread-local effects.*memory/],
    ["local function f(): void {} thread function worker(): void { f(); } function main(): void {}", /thread-local effects: local/],
    ["function main(): void { const q = new Mutex<string>(\"hi\"); }", /requires a copyable payload/],
    ["function main(): void { const q = new Atomic<f64>(0); }", /Atomic requires an integer or bool/],
    [`struct Item { value: i32; }
      function main(): void { const q = new RwLock<Item>(zero()); lock read (q) as item { item.value = 2; } }`,
      /cannot write through a read lock/],
    [`async function main(): void { const q = new Mutex<i32>(0); lock (q) as value { await yieldNow(); } }`,
      /lock guard cannot cross await/],
    [`thread function work(): void {}
      function main(): void { const t = spawn(work()); join(t); join(t); }`, /already moved/],
    ["pure function main(): void { const x = new Atomic<i32>(1); x.load(); }", /has effects: sync/],
  ];
  for (const [index, [content, diagnostic]] of cases.entries()) {
    const result = paper("check", source("invalid-sync-" + index, content));
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
  }
});
