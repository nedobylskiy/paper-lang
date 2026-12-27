import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "paper-owners-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(executable, args, env = process.env) {
  const result = spawnSync(executable, args, { cwd: root, env, encoding: "utf8" });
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

const scopeSource = `
class Ticket {
    id: i32;
    drop(): void { print(this.id); }
}
function make(choose: bool): Ticket {
    let item: Ticket;
    if (choose) item = new Ticket(100);
    else item = new Ticket(101);
    return move item;
}
function main(): void {
    let outer = make(true);
    let unused: Ticket;
    if (false) unused = new Ticket(77);
    {
        const older = new Ticket(200);
        for (let control = new Ticket(300); control.id < 303; control.id++) {
            const row = new Ticket(control.id + 10);
            if (control.id == 300) continue;
            if (control.id == 301) break;
        }
    }
    outer = make(false);
    const last = new Ticket(400);
    return;
}
`;

test("owned scopes and nested destructors run in the same order at -O0 and -O2", () => {
  const scenarios = [
    ["examples/ownership.paper", "original\nclone\n1\nclone\n2\nsecond\nfirst\n1\noriginal\n"],
    [file("scopes.paper", scopeSource), "310\n311\n301\n200\n100\n400\n101\n"],
    [file("conditional-move.paper", `
      class Item { id: i32; drop(): void { print(this.id); } }
      function take(move item: Item): bool { return item.id == 1; }
      function main(): void {
        let a = new Item(1);
        print(true || take(move a));
        a = new Item(2);
        let b = new Item(3);
        print(false || take(move b));
        b = new Item(4);
      }`), "true\n1\n3\nfalse\n4\n2\n"],
  ];
  for (const [source, expected] of scenarios) {
    for (const opt of ["-O0", "-O2"]) {
      const result = paper("run", source, opt);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expected);
    }
  }
});

test("deep copies survive array growth, nested writes and moves", () => {
  const source = file("sequences.paper", `
class Item { value: i32; drop(): void { print(this.value); } }
function change(items: Item[], value: i32): void { items[0].value = value; }
function forward(items: Item[], value: i32): void { change(items, value); }
function main(): void {
    let rows: Item[][] = [[new Item(1)]];
    let replica = copy rows;
    forward(replica[0], 10);
    const view = rows[0][0];
    print(view.value);
    for (let i = 0; i < 7; i++) rows[0].push(new Item(20 + i));
    print(rows[0].length);
    print(replica[0].length);
    const phrase: string = "é\\0漢";
    const duplicated = copy phrase;
    print(duplicated.length);
    print(duplicated[0]);
    print(duplicated);
    print("");
}
`);
  const expected = "1\n8\n1\n6\n195\né\0漢\n\n10\n26\n25\n24\n23\n22\n21\n20\n1\n";
  for (const opt of ["-O0", "-O2"]) {
    const result = paper("run", source, opt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  }
  const dump = paper("emit-ir", source, "--stage", "mir");
  assert.equal(dump.status, 0, dump.stderr);
  const mir = JSON.parse(dump.stdout);
  assert.deepEqual(mir.functions.find(fn => fn.name === "forward").exclusive, [0]);
  assert.ok(mir.functions.some(fn => fn.blocks.some(block => block.ops.some(op => op.kind === "drop"))));
});

test("owners cannot escape through a borrowed view or be duplicated by assignment", () => {
  const prelude = `
class Item { value: i32; }
class Box { item: Item; }
function take(move x: Item): void {}
function read(x: Item): i32 { return x.value; }
function write(x: Item): void { x.value = 9; }
function mutate(a: Item, b: Item): void { b.value = a.value; }
function detach(move a: Item[]): i32 { return 0; }
`;
  const cases = [
    ["const x = new Item(1); take(move x); print(x.value);", /already moved/],
    ["let x: Item; if (true) x = new Item(1); print(x.value);", /uninitialized/],
    ["let x: Item; x.value = 1;", /uninitialized/],
    ["const x = new Item(1); while (x.value == 1) take(move x);", /already moved/],
    ["const x = new Item(1); const y = x; take(move x); print(y.value);", /conflicting access/],
    ["const x = new Item(1); const y = x; write(x); print(y.value);", /conflicting access/],
    ["const x = new Item(1); const y = x; write(y);", /cannot supply exclusive access/],
    ["const x = new Item(1); const y = x; y.value = 0;", /read-only alias/],
    ["const x = new Item(1); const y = x; take(move y);", /move requires an owning local/],
    ["const x = new Item(1); take(x);", /consuming parameter.*requires an owned value/],
    ["const x = new Item(1); const box = new Box(x);", /field initialization requires an owned value/],
    ["const x = new Item(1); const a: Item[] = []; a.push(x);", /push requires an owned value/],
    ["let a = new Item(1); let b = new Item(2); a = b;", /assignment requires an owned value/],
    ["const x = new Item(1); mutate(x, x);", /conflicting access/],
    ["let a: Item[] = [new Item(1)]; print(a[detach(move a)].value);", /conflicting access/],
    ["let a: Item[] = [new Item(1)]; a[0].value = detach(move a);", /conflicting access/],
    ["const view = new Box(new Item(1)).item;", /borrow of a temporary/],
    ["const x = new Box(new Item(1)); take(move x.item);", /partial moves/],
    ['const s = "hello"; s[0] = 0;', /immutable/],
  ];
  for (const [index, [body, diagnostic]] of cases.entries()) {
    const source = file("invalid-" + index + ".paper", prelude + "function main(): void { " + body + " }");
    const result = paper("check", source);
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, diagnostic);
    assert.match(result.stderr, /\.paper:\d+:\d+: error:/);
  }

  const returns = file("borrowed-result.paper", prelude + `
    function leak(a: Box): Item { return a.item; }
    function main(): void {}
  `);
  const rejected = paper("check", returns);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /return requires an owned value/);
});

test("empty, past-end and negative indexes are checked on managed sequences", () => {
  for (const [index, body] of [
    ["empty", "let a: i32[] = []; print(a[0]);"],
    ["past-end", 'const s = "é"; print(s[2]);'],
    ["negative", "let a: i32[] = [1]; a[-1] = 0;"],
  ]) {
    const source = file(index + ".paper", "function main(): void { " + body + " }");
    for (const opt of ["-O0", "-O2"]) {
      const result = paper("run", source, opt);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /runtime error: array index out of bounds/);
    }
  }
});

test("native allocation accounting balances and allocation failure reports its source", () => {
  const source = file("allocations.paper", `
class Tag { label: string; }
function main(): void {
    let tags: Tag[] = [];
    tags.push(new Tag("first"));
    tags.push(new Tag("second"));
    const copies = copy tags;
    tags[0] = new Tag("changed");
    print(copies[1].label);
}
`);
  const ir = join(dir, "allocations.ll");
  const artifact = paper("build", source, "--emit", "llvm-ir", "-o", ir);
  assert.equal(artifact.status, 0, artifact.stderr);

  const shim = file("allocator.c", `
extern void *__real_calloc(unsigned long, unsigned long);
extern void __real_free(void *);
extern int __real_main(void);
extern char *getenv(const char *);
static int attempts;
static int live;
void *__wrap_calloc(unsigned long count, unsigned long size) {
    ++attempts;
    if (attempts == 5 && getenv("PAPER_TEST_FAIL_ALLOC")) return (void *)0;
    void *result = __real_calloc(count, size);
    if (result) ++live;
    return result;
}
void __wrap_free(void *memory) {
    if (memory) --live;
    __real_free(memory);
}
int __wrap_main(void) {
    int result = __real_main();
    return live == 0 ? result : 91;
}
`);
  for (const opt of ["-O0", "-O2"]) {
    const executable = join(dir, "allocations" + opt);
    const link = invoke(process.env.PAPER_CLANG ?? "clang", [opt, ir, shim,
      "-Wl,--wrap=calloc", "-Wl,--wrap=free", "-Wl,--wrap=main", "-o", executable]);
    assert.equal(link.status, 0, link.stderr);
    const valid = invoke(executable, []);
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.stdout, "second\n");
    const failing = invoke(executable, [], { ...process.env, PAPER_TEST_FAIL_ALLOC: "1" });
    assert.equal(failing.status, 1, failing.stderr);
    assert.match(failing.stderr, /allocations\.paper:\d+:\d+: runtime error: allocation failed/);
  }
});
