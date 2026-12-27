import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "paper-domains-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(executable, args) {
  const result = spawnSync(executable, args, { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

function paper(...args) {
  return invoke(process.execPath, ["dist/cli.js", ...args]);
}

function file(name, text) {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

test("ambient allocation and targeted copy preserve domains across nested scopes and calls", () => {
  const expected = "100\narena document\n1\narena document\n4\n0\n0\narena document\n";
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("run", "examples/domains.paper", opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, expected);
  }

  const bitcode = join(dir, "domains.bc");
  const assembled = paper("build", "examples/domains.paper", "--emit", "llvm-bc", "-o", bitcode);
  assert.equal(assembled.status, 0, assembled.stderr);
  const executable = join(dir, "bitcode");
  const linked = invoke(process.env.PAPER_CLANG ?? "clang", [bitcode, "runtime/memory.c", "-o", executable]);
  assert.equal(linked.status, 0, linked.stderr);
  assert.equal(invoke(executable, []).stdout, expected);

  const ir = paper("emit-ir", "examples/domains.paper", "--stage", "llvm");
  assert.equal(ir.status, 0, ir.stderr);
  assert.match(ir.stdout, /call ptr @paper_buffer_direct/);
});

test("copies into borrowed fields and pushed elements use the destination's domain", () => {
  const source = file("destinations.paper", `
class Item { value: i32; }
class Box { field: Item; data: Item[]; }
function replace(box: Box, move item: Item): void {
    box.field = copy item;
    box.data.push(copy item);
}
function main(): void {
    const first = new HeapMemory();
    const second = new OpaqueMemory();
    memory (first) {
        const box = new Box(new Item(1), []);
        memory (second) {
            replace(box, new Item(9));
            print(memoryLogical(second));
        }
        print(box.field.value);
        print(box.data[0].value);
        let retained: Item;
        memory (first) { const item = new Item(20); retained = move item; }
        print(retained.value);
    }
    print(memoryLogical(first));
    print(memoryLogical(second));
}
`);
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("run", source, opt);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "0\n9\n9\n20\n0\n0\n");
  }
});

test("managed allocations clean up across return, break and continue inside memory blocks", () => {
  const source = file("exits.paper", `
class Resource { id: i32; drop(): void { print(this.id); } }
function early(): string {
    const manager = new ArenaMemory();
    memory (manager) {
        const scope = new Resource(5);
        return copy "outside";
    }
    return "unreachable";
}
function main(): void {
    print(early());
    const manager = new OpaqueMemory();
    for (let i = 0; i < 3; i++) {
        memory (manager) {
            const scope = new Resource(i);
            if (i == 0) continue;
            break;
        }
    }
    print(memoryLogical(manager));
}
`);
  const run = paper("run", source, "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "5\noutside\n0\n1\n0\n");
});

test("known cross-domain moves and escaping aliases are rejected statically", () => {
  const prefix = "class Value { data: i32; }\nfunction take(move v: Value): void {}\n";
  const invalid = [
    ["let result: Value; const arena = new ArenaMemory(); memory (arena) { result = move (new Value(1)); }", /move requires an owning local/],
    ["let result: Value; const arena = new ArenaMemory(); memory (arena) { const v = new Value(1); result = move v; }", /crosses memory domains/],
    ["let result: Value; const arena = new ArenaMemory(); memory (arena) { const v = new Value(1); result = v; }", /requires an owned value/],
    ["const a = new HeapMemory(); const b = new HeapMemory(); memory (a) { const v = new Value(1); memory (b) { take(move v); } }", /crosses memory domains/],
    ["let manager = new HeapMemory();", /inferred const initializer/],
    ["const manager = new HeapMemory(); const alias = manager;", /can only select a memory block/],
    ["const manager = new HeapMemory(); const values: Value[] = []; memory (manager) { values.push(new Value(1)); }", /crosses memory domains/],
  ];
  for (const [index, [body, expected]] of invalid.entries()) {
    const source = file("invalid-" + index + ".paper", prefix + "function main(): void { " + body + " }");
    const result = paper("check", source);
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, expected);
  }
  const returning = file("escaping-return.paper", prefix + `
    function escape(): Value { const a = new ArenaMemory(); memory (a) { const v = new Value(1); return move v; } }
    function main(): void {}
  `);
  assert.match(paper("check", returning).stderr, /crosses memory domains/);
});

test("runtime guards enforce argument-derived destination identity and export policy", () => {
  const scenarios = [
    [`
      class Value { data: i32; }
      class Box { field: Value; }
      function replace(box: Box, move v: Value): void { box.field = move v; }
      function main(): void {
        const a = new HeapMemory(); const b = new HeapMemory();
        memory (a) { const box = new Box(new Value(1)); memory (b) { replace(box, new Value(2)); } }
      }`, /owned value crosses memory domains/],
    [`
      function main(): void {
        const privateMemory = new OpaqueMemory(false);
        let escaped: string;
        memory (privateMemory) {
          const value = "same domain";
          print(copy value);
          escaped = copy value;
        }
      }`, /source memory domain forbids export/],
    [`
      class Big { values: i32[2048]; }
      function main(): void {
        const tiny = new TieredMemory(8192);
        memory (tiny) { const values = new Big(zero()); print(values.values[0]); }
      }`, /memory domain RAM budget exceeded/],
  ];
  for (const [index, [body, expected]] of scenarios.entries()) {
    const source = file("runtime-fail-" + index + ".paper", body);
    assert.equal(paper("check", source).status, 0);
    for (const opt of ["-O0", "-O2"]) {
      const result = paper("run", source, opt);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, expected);
      assert.match(result.stderr, /runtime-fail-\d+\.paper:\d+:\d+: runtime error:/);
    }
  }
});

test("all four managers give the same checksum under a measured 16 KiB page budget", () => {
  const sum = Array.from({ length: 16384 }, (_, i) => i % 113).reduce((a, b) => a + b, 0);
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", "benchmarks/memory-domains.paper", opt);
    assert.equal(result.status, 0, result.stderr);
    const values = result.stdout.trim().split("\n").map(Number);
    assert.deepEqual(values.slice(0, 4), [sum, sum, sum, sum]);
    const [logical, peak, budget, faults, evictions, bytesRead, bytesWritten, remaining] = values.slice(4);
    assert.equal(budget, 16384);
    assert.ok(logical >= 65536 && logical > budget);
    assert.ok(peak >= 4096 && peak <= budget);
    assert.ok(faults > 0 && evictions > 0);
    assert.ok(bytesRead > 0 && bytesWritten > 0);
    assert.equal(remaining, 0);
  }
});

test("a mapped inline struct can cross pages and retain field offsets after deep copy", () => {
  const source = file("cross-pages.paper", `
struct Row { values: i32[1100]; code: i32; }
function main(): void {
    const tier = new TieredMemory(12288);
    let cloned: Row[];
    memory (tier) {
        const rows: Row[] = [];
        const row: Row = zero();
        rows.push(row);
        rows.push(row);
        rows[0].values[1099] = 51;
        rows[1].values[0] = 13;
        rows[1].code = 42;
        cloned = copy rows;
        rows[0].values[1099] = 99;
    }
    print(cloned[0].values[1099]);
    print(cloned[1].values[0]);
    print(cloned[1].code);
}
`);
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", source, opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "51\n13\n42\n");
  }
});

test("ABI validates versions, generations, domain membership, bounds and access capabilities", () => {
  const harness = file("memory-abi.c", `
#include "memory.h"
#include <string.h>
int main(int argc, char **argv) {
    if (argc != 2) return 2;
    const char *at = "ABI conformance";
    if (!strcmp(argv[1], "version")) paper_domain_open(PAPER_MEMORY_ABI + 1, PAPER_HEAP, 0, true, at);
    PaperDomain *first = paper_domain_open(PAPER_MEMORY_ABI, PAPER_OPAQUE, 0, true, at);
    PaperDomain *second = paper_domain_open(PAPER_MEMORY_ABI, PAPER_HEAP, 0, true, at);
    PaperBuffer old = paper_buffer_new(first, 4, at);
    paper_buffer_release(old, first, at);
    PaperBuffer live = paper_buffer_new(first, 4, at);
    uint32_t write = 345;
    uint32_t read = 0;
    if ((uint32_t)old != (uint32_t)live || old == live) return 3;
    if (!strcmp(argv[1], "stale")) paper_buffer_read(old, first, 0, &read, sizeof(read), at);
    if (!strcmp(argv[1], "wrong-domain")) paper_buffer_read(live, second, 0, &read, sizeof(read), at);
    if (!strcmp(argv[1], "bounds")) paper_buffer_read(live, first, 1, &read, sizeof(read), at);
    if (!strcmp(argv[1], "direct")) paper_buffer_direct(live, first, 0, sizeof(read), at);
    if (!strcmp(argv[1], "live-close")) paper_domain_close(first, at);
    paper_buffer_write(live, first, 0, &write, sizeof(write), at);
    paper_buffer_read(live, first, 0, &read, sizeof(read), at);
    paper_buffer_release(live, first, at);
    paper_domain_close(second, at);
    paper_domain_close(first, at);
    return read == write ? 0 : 4;
}
`);
  const executable = join(dir, "memory-abi");
  const built = invoke(process.env.PAPER_CLANG ?? "clang", ["-std=c17", "-Wall", "-Wextra", "-Werror",
    "-I", "runtime", harness, "runtime/memory.c", "-o", executable]);
  assert.equal(built.status, 0, built.stderr);
  assert.equal(invoke(executable, ["valid"]).status, 0);
  for (const [mode, expected] of [
    ["version", /incompatible memory manager ABI/], ["stale", /invalid or stale memory handle/],
    ["wrong-domain", /belongs to another domain/], ["bounds", /outside buffer/],
    ["direct", /does not provide direct access/], ["live-close", /closed with live allocations/],
  ]) {
    const result = invoke(executable, [mode]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
  }
});
