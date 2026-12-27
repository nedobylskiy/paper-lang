import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "paper-json-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function invoke(executable, args) {
  const result = spawnSync(executable, args, { encoding: "utf8", timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function source(name, text) {
  const path = join(dir, name + ".paper");
  writeFileSync(path, text);
  return path;
}

function paper(...args) {
  return invoke(process.execPath, ["dist/cli.js", ...args]);
}

function lines(out) {
  return out.replaceAll("\r\n", "\n").trimEnd().split("\n");
}

test("std:json parses nested values and preserves exact number text and Unicode", () => {
  const document = String.raw` {
    "nested": [true, false, null, "é\uD83D\uDE00", 18446744073709551615, -1.250e+04],
    "name": 1,
    "\u006eame": 2,
    "a\u0000": "escaped"
  } `;
  const path = source("document", `
    import { JSON as Json, JsonValue, JsonParseResult } from "std:json";
    import { console } from "std";
    function main(): void {
      const parsed: JsonParseResult = Json.parse(${JSON.stringify(document)});
      const nested: JsonValue = Json.get(parsed.value, "nested");
      console.log(parsed.ok, parsed.message.length, Json.kind(parsed.value) == Json.Object, Json.length(nested));
      console.log(Json.asBool(Json.at(nested, 0)), Json.asBool(Json.at(nested, 1)), Json.kind(Json.at(nested, 2)) == Json.Null);
      console.log(Json.asString(Json.at(nested, 3)), Json.numberText(Json.at(nested, 4)), Json.numberText(Json.at(nested, 5)));
      console.log(Json.has(parsed.value, "name"), Json.numberText(Json.get(parsed.value, "name")));
      console.log(Json.asString(Json.get(parsed.value, "a\\0")), Json.has(parsed.value, "absent"), Json.kind(Json.at(nested, 42)) == Json.Null);
      console.log(Json.stringify(parsed.value));
    }`);
  for (const opt of ["-O0", "-O2"]) {
    const run = paper("run", path, opt);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(lines(run.stdout), [
      "true 0 true 6",
      "true false true",
      "é😀 18446744073709551615 -1.250e+04",
      "true 2",
      "escaped false true",
      String.raw`{"nested":[true,false,null,"é\uD83D\uDE00",18446744073709551615,-1.250e+04],"name":1,"\u006eame":2,"a\u0000":"escaped"}`,
    ]);
  }
});

test("parse failures return a diagnostic with byte offset, line and column", () => {
  const cases = [
    ["", 0, 1, 1, /expected a JSON value/],
    ["[1,]", 3, 1, 4, /expected a JSON value/],
    ["{\r\n \"x\": [1,]}", 12, 2, 10, /expected a JSON value/],
    ["{\"é\" 1}", 6, 1, 7, /expected ':'/],
    ["true false", 5, 1, 6, /unexpected text/],
    ["[01]", 2, 1, 3, /leading zero/],
    ["1e+", 3, 1, 4, /exponent digit/],
    ['"abc', 4, 1, 5, /unterminated string/],
    ['"\u0001"', 1, 1, 2, /unescaped control/],
    [String.raw`"\q"`, 2, 1, 3, /invalid escape/],
    [String.raw`"\uDC00"`, 3, 1, 4, /unpaired low surrogate/],
    [String.raw`"\uD800"`, 7, 1, 8, /expected a low surrogate/],
    ["[".repeat(129) + "]".repeat(129), 128, 1, 129, /nesting exceeds 128/],
  ];
  const path = source("errors", `
    import { JSON, console } from "std";
    function check(text: string): void {
      const parsed = JSON.parse(text);
      console.log(parsed.ok, parsed.offset, parsed.line, parsed.column, parsed.message);
    }
    function main(): void {
      ${cases.map(([text]) => "check(" + JSON.stringify(text) + ");").join("\n")}
    }`);
  const run = paper("run", path, "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  const output = lines(run.stdout);
  assert.equal(output.length, cases.length);
  cases.forEach(([, offset, row, column, diagnostic], index) => {
    const prefix = `false ${offset} ${row} ${column} `;
    assert.ok(output[index].startsWith(prefix), output[index]);
    assert.match(output[index].slice(prefix.length), diagnostic);
  });
});

test("stringify supports Paper scalars, structs, fixed arrays and managed arrays", () => {
  const path = source("stringify", `
    import { JSON, JsonValue } from "std:json";
    struct Point { xy: i16[2]; weight: f64; visible: bool; }
    struct Empty {}
    function main(): void {
      const point: Point = { xy: [-32768, 32767], weight: 1.25, visible: true };
      const points: Point[] = [point, point];
      const strings: string[] = ["hi\\n\\0é", "\\\"\\\\", ""];
      const parsed = JSON.parse("[1, true]");
      const values: JsonValue[] = [copy parsed.value, JSON.at(parsed.value, 1)];
      const empty: Empty[] = [zero(), zero()];
      const matrix: u8[2][2] = [[0, 255], [3, 4]];
      print(JSON.stringify(points));
      print(JSON.stringify(strings));
      print(JSON.stringify(values));
      print(JSON.stringify(empty));
      print(JSON.stringify(matrix));
      print(JSON.stringify(-9223372036854775808));
      print(JSON.stringify(0.0 / 0.0));
    }`);
  const run = paper("run", path, "-O2");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(lines(run.stdout), [
    '[{"xy":[-32768,32767],"weight":1.25,"visible":true},{"xy":[-32768,32767],"weight":1.25,"visible":true}]',
    String.raw`["hi\n\u0000é","\"\\",""]`,
    "[[1,true],true]", "[{},{}]", "[[0,255],[3,4]]", "-9223372036854775808", "null",
  ]);
});

test("JSON values respect memory domains and link from native bitcode", () => {
  const key = "a".repeat(600);
  const text = "é".repeat(2600);
  const path = source("domains", `
    import { JSON } from "std:json";
    function main(): void {
      const storage = new TieredMemory(16384);
      memory (storage) {
        const parsed = JSON.parse(${JSON.stringify(JSON.stringify({ [key]: text }))});
        print(parsed.ok);
        const decoded = JSON.asString(JSON.get(parsed.value, ${JSON.stringify(key)}));
        print(decoded.length);
        print(JSON.stringify(decoded).length);
      }
      print(memoryLogical(storage));
    }`);
  const bitcode = join(dir, "json.bc");
  const windows = process.platform === "win32";
  const binary = join(dir, windows ? "json.exe" : "json-native");
  const compiled = paper("build", path, "--emit", "llvm-bc", "-O2", "-o", bitcode);
  assert.equal(compiled.status, 0, compiled.stderr);
  const linked = invoke(process.env.PAPER_CLANG ?? "clang", [
    bitcode, "runtime/json.c", "runtime/memory.c", "-lm", "-o", binary,
  ]);
  assert.equal(linked.status, 0, linked.stderr);
  const run = invoke(binary, []);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(lines(run.stdout), ["true", "5200", "5202", "0"]);

  const restricted = source("export", `
    import { JSON } from "std:json";
    function main(): void {
      const restricted = new HeapMemory(false);
      const target = new HeapMemory();
      memory (restricted) {
        const text = "[1]";
        memory (target) { JSON.parse(text); }
      }
    }`);
  const denied = paper("run", restricted, "-O2");
  assert.equal(denied.status, 1, denied.stderr);
  assert.match(denied.stderr, /source memory domain forbids export/);
});

test("the checker enforces JSON types, immutable results and effects", () => {
  const cases = [
    ["function main(): void { JSON.parse(7); }", /expected string, got i32/],
    ['function main(): void { const result = JSON.parse("null"); result.ok = false; }', /JSON values and parse results are read-only/],
    ['pure function main(): void { JSON.parse("null"); }', /has effects:.*memory.allocate/],
    ['function main(): void { JSON.get("{}", "x"); }', /expected JsonValue, got string/],
    ['class Box { x: i32; } function main(): void { JSON.stringify(new Box(1)); }', /cannot stringify Box/],
  ];
  for (const [index, [content, diagnostic]] of cases.entries()) {
    const run = paper("check", source("bad-" + index, 'import { JSON } from "std:json";\n' + content));
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, diagnostic);
  }
  const misuse = source("kind", 'import { JSON } from "std:json"; function main(): void { JSON.asBool(JSON.parse("0").value); }');
  const run = paper("run", misuse, "-O2");
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /runtime error: expected a JSON Boolean/);
});
