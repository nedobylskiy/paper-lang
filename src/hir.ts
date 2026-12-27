import { atomicMethods, AtomicMethod, SharedKind, sharedKinds } from "./synchronization.js";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { managerKind, ManagerKind, managers, memoryCounters, MemoryCounter } from "./memory-contract.js";
import { consoleStreams, ConsoleStream, jsonKinds, jsonMethods, JsonMethod, mathConstants, mathFunctions, standardModules, timeFunctions, TimeOperation, TimeValue } from "./stdlib.js";
import { Block, Decl, Expr, Extern, Func, PaperError, parse, Span, Stmt, Struct, TypeSyntax } from "./syntax.js";

export type Int = { kind: "int"; name: string; bits: number; signed: boolean };
export type Float = { kind: "float"; bits: 32 | 64 };
export type Numeric = Int | Float;
export type RecordKind = { kind: "struct"; id: number; name: string } | { kind: "class"; id: number; name: string };
export type Sequence = { kind: "dynamic"; element: Type } | { kind: "string" };
export type Managed = Extract<RecordKind, { kind: "class" }> | Sequence;
export type ManagerType = { kind: "manager"; manager: ManagerKind };
export type StaticDomain = number | "ambient" | "borrowed";
export type Type = Numeric | { kind: "bool" | "void" | "instant" | "duration" }
  | { kind: "array"; element: Type; length: number }
  | RecordKind | Sequence | ManagerType | AsyncHandle | SharedHandle | ThreadHandle;
export type SharedHandle = { kind: SharedKind; element: Type };
export type ThreadHandle = { kind: "thread"; element: Type };
export function shared(t: Type): t is SharedHandle {
  return t.kind === "mutex" || t.kind === "rwlock" || t.kind === "atomic";
}
export function linearHandle(t: Type): boolean { return t.kind === "promise" || t.kind === "thread"; }
export function handle(t: Type): t is AsyncHandle | SharedHandle | ThreadHandle {
  return asyncHandle(t) || shared(t) || t.kind === "thread";
}
export type AsyncHandle = { kind: "promise" | "channel"; element: Type };
export function asyncHandle(t: Type): t is AsyncHandle { return t.kind === "promise" || t.kind === "channel"; }

export const bool: Type = { kind: "bool" };
export const unit: Type = { kind: "void" };
export const i32: Int = { kind: "int", name: "i32", bits: 32, signed: true };
const i64: Int = { kind: "int", name: "i64", bits: 64, signed: true };
export const u64: Int = { kind: "int", name: "u64", bits: 64, signed: false };
export const u8: Int = { kind: "int", name: "u8", bits: 8, signed: false };
export const usize: Int = { kind: "int", name: "usize", bits: 64, signed: false };
const textType: Type = { kind: "string" };
const f64: Float = { kind: "float", bits: 64 };
const timeTypes: Record<TimeValue, Type> = { instant: { kind: "instant" }, duration: { kind: "duration" }, u64, f64 };
const builtTypes = new Map<string, Type>([
  ["bool", bool], ["void", unit], ["i32", i32], ["i64", i64], ["u8", u8], ["u64", u64], ["f64", f64],
  ["f32", { kind: "float", bits: 32 }],
  ["usize", usize], ["string", textType],
  ["isize", { kind: "int", name: "isize", bits: 64, signed: true }],
]);
for (const bits of [8, 16, 32, 64]) {
  for (const prefix of ["i", "u"]) {
    const name = prefix + bits;
    if (!builtTypes.has(name)) builtTypes.set(name, { kind: "int", name, bits, signed: prefix === "i" });
  }
}

export function sameType(a: Type, b: Type): boolean {
  if (a.kind === "int" && b.kind === "int") return a.name === b.name;
  if (a.kind === "float" && b.kind === "float") return a.bits === b.bits;
  if (a.kind === "struct" && b.kind === "struct") return a.id === b.id;
  if (a.kind === "class" && b.kind === "class") return a.id === b.id;
  if (handle(a) && handle(b)) return a.kind === b.kind && sameType(a.element, b.element);
  if (a.kind === "dynamic" && b.kind === "dynamic") return sameType(a.element, b.element);
  if (a.kind === "array" && b.kind === "array") return a.length === b.length && sameType(a.element, b.element);
  return a.kind === b.kind && (a.kind === "bool" || a.kind === "void" || a.kind === "string" || temporal(a));
}

export function typeName(t: Type): string {
  switch (t.kind) {
    case "struct": case "class": case "int": return t.name;
    case "float": return "f" + t.bits;
    case "instant": return "Instant";
    case "duration": return "Duration";
    case "array": return typeName(t.element) + "[" + t.length + "]";
    case "dynamic": return typeName(t.element) + "[]";
    case "manager": return t.manager;
    case "mutex": case "rwlock": case "atomic": case "thread":
      return ({ mutex: "Mutex", rwlock: "RwLock", atomic: "Atomic", thread: "Thread" })[t.kind] + "<" + typeName(t.element) + ">";
    case "promise": return "Promise<" + typeName(t.element) + ">";
    case "channel": return "Channel<" + typeName(t.element) + ">";
    default: return t.kind;
  }
}

export function temporal(t: Type): boolean { return t.kind === "instant" || t.kind === "duration"; }
export function numeric(t: Type): t is Numeric { return t.kind === "int" || t.kind === "float"; }
export function managed(t: Type): t is Managed { return t.kind === "class" || t.kind === "dynamic" || t.kind === "string"; }

export function intRange(t: Int): [bigint, bigint] {
  const high = 1n << BigInt(t.bits - Number(t.signed));
  return [t.signed ? -high : 0n, high - 1n];
}

export interface Local {
  id: number; name: string; type: Type; mutable: boolean; at: Span;
  storage: "value" | "owner" | "parameter" | "alias" | "shared-parameter"; root: number;
  readGuard?: boolean;
  domain?: StaticDomain;
}
export interface RecordType {
  type: RecordKind;
  native?: "jsonValue" | "jsonResult";
  fields: { name: string; type: Type; at: Span }[];
  drop?: number;
  at: Span;
}
export interface HFunction {
  id: number;
  name: string;
  at: Span;
  params: Local[];
  result: Type;
  body: HBlock;
  falls: boolean;
  async: boolean;
  thread: boolean;
  pure: boolean;
  local: boolean;
  exported: boolean;
  effects: string[];
  exclusive: number[];
}
export interface HProgram { structs: RecordType[]; functions: HFunction[]; entry: number; domains: boolean }
export interface HBlock { kind: "block"; at: Span; body: HStmt[]; falls: boolean }
export type HStmt = HBlock | ({ at: Span; falls: boolean } & (
  | { kind: "local"; local: Local; init?: HExpr }
  | { kind: "if"; test: HExpr; yes: HBlock; no?: HBlock }
  | { kind: "loop"; init?: HStmt; test?: HExpr; step?: HStmt; body: HBlock }
  | { kind: "memory"; manager: Local; body: HBlock }
  | { kind: "lock"; lock: HExpr; read: boolean; binding: Local; body: HBlock }
  | { kind: "return"; value?: HExpr }
  | { kind: "break" | "continue" }
  | { kind: "assign"; target: Place; op: string; value: HExpr }
  | { kind: "expr"; value: HExpr }
));
export type Projection = { kind: "field"; field: number } | { kind: "index"; index: HExpr; length?: number };
export type Place = { type: Type; at: Span } & (
  | { kind: "local"; local: Local }
  | { kind: "projection"; base: Place; projection: Projection }
);
export interface ForeignBinding {
  id: number; library: string; symbol: string; params: Type[]; result: Type;
}

export type HExpr = { type: Type; at: Span; domain?: StaticDomain } & (
  | { kind: "literal"; value: string | number | boolean }
  | { kind: "zero" }
  | { kind: "local"; local: Local }
  | { kind: "unary"; op: string; value: HExpr }
  | { kind: "binary"; op: string; left: HExpr; right: HExpr }
  | { kind: "cast"; value: HExpr }
  | { kind: "call"; callee: number | "print" | "writeByte"; args: HExpr[]; async?: boolean }
  | { kind: "shared"; value: HExpr }
  | { kind: "atomic"; operation: AtomicMethod; object: HExpr; args: HExpr[] }
  | { kind: "spawn"; callee: number; args: HExpr[] }
  | { kind: "join"; thread: HExpr }
  | { kind: "threadYield" }
  | { kind: "foreign"; binding: ForeignBinding; args: HExpr[] }
  | { kind: "json"; method: JsonMethod | "stringify"; args: HExpr[] }
  | { kind: "time"; operation: TimeOperation; args: HExpr[] }
  | { kind: "math"; symbol: string; args: HExpr[] }
  | { kind: "console"; stream: ConsoleStream; args: HExpr[] }
  | { kind: "channel"; capacity: HExpr }
  | { kind: "close"; channel: HExpr }
  | { kind: "cancel"; task: HExpr }
  | { kind: "await"; operation: "task" | "send" | "receive" | "yield"; handle?: HExpr; message?: HExpr }
  | { kind: "borrow"; value: HExpr; callee: number; parameter: number }
  | { kind: "move"; local: Local }
  | { kind: "copy"; value: HExpr }
  | { kind: "text"; text: string }
  | { kind: "length"; base: HExpr }
  | { kind: "manager"; budget?: HExpr; exportable?: HExpr }
  | { kind: "counter"; manager: Local; counter: MemoryCounter }
  | { kind: "push"; base: HExpr; value: HExpr }
  | { kind: "aggregate"; items: { index: number; value: HExpr }[] }
  | { kind: "projection"; base: HExpr; projection: Projection }
);

export function origin(node: HExpr | Place): Local | undefined {
  if (node.kind === "local") return node.local;
  if (node.kind === "projection") return origin(node.base);
  return undefined;
}

export function ownsValue(node: HExpr): boolean {
  return (managed(node.type) || linearHandle(node.type)) && node.kind !== "local" && node.kind !== "projection" && node.kind !== "borrow";
}

interface Module { file: string; decls: Decl[]; names: Map<string, Symbol> }
type Symbol = RecordSymbol | FunctionSymbol | ForeignSymbol | StandardSymbol;
interface StandardSymbol { kind: "standard"; name: string }
interface ForeignSymbol { kind: "extern"; module: Module; syntax: Extern; binding: ForeignBinding }
interface Layout { size: number; alignment: number }
interface RecordSymbol {
  kind: "struct"; module: Module; syntax: Struct; record: RecordType; state: State; layout?: Layout;
}
interface FunctionSymbol {
  kind: "function"; module: Module; syntax: Func; id: number; params: Local[]; result?: Type;
  state: State; checked?: HFunction;
}
type State = "new" | "active" | "done";
const intrinsics = new Set(["zero", "print", "writeByte", "Channel", "Promise", "cancel", "yieldNow", "Thread", "spawn", "join", "yieldThread", ...Object.keys(sharedKinds), ...Object.keys(memoryCounters)]);
const maxValueBytes = 1024 * 1024;

function fail(at: Span, message: string): never { throw new PaperError(at, message); }
function expect(actual: Type, wanted: Type, at: Span): void {
  if (!sameType(actual, wanted)) fail(at, "expected " + typeName(wanted) + ", got " + typeName(actual));
}
function auto(syntax: TypeSyntax | undefined): boolean {
  return syntax === undefined || ("name" in syntax && syntax.name === "auto");
}

class Checker {
  readonly records: RecordSymbol[] = [];
  readonly functions: FunctionSymbol[] = [];
  private jsonRecords?: { value: RecordKind; result: RecordKind };
  private readonly externs: ForeignSymbol[] = [];
  private readonly modules = new Map<string, Module>();
  domains = false;

  check(file: string): HProgram {
    const entryModule = this.load(file);
    for (const symbol of this.records) this.record(symbol);
    for (const symbol of this.functions) this.signature(symbol);
    for (const symbol of this.externs) this.foreignSignature(symbol);
    for (const symbol of this.functions) this.functionBody(symbol);
    const entry = entryModule.names.get("main");
    const start = { file: entryModule.file, line: 1, column: 1 };
    if (entry?.kind !== "function" || entry.module !== entryModule) fail(start, "entry module must define function main()");
    if (entry.params.length || ![unit, i32].some(t => sameType(entry.result!, t))) {
      fail(entry.syntax.at, "main must take no parameters and return void or i32");
    }
    return { structs: this.records.map(symbol => symbol.record), domains: this.domains,
      functions: this.functions.map(symbol => symbol.checked!), entry: entry.id };
  }

  private load(file: string, from?: Span): Module {
    let path: string;
    try {
      path = realpathSync(file);
    } catch (error) {
      return fail(from ?? { file, line: 1, column: 1 }, "cannot resolve source file: " + (error as Error).message);
    }
    const cached = this.modules.get(path);
    if (cached) return cached;
    const module: Module = { file: path, decls: parse(path, readFileSync(path, "utf8")), names: new Map() };
    this.modules.set(path, module);
    for (const decl of module.decls) {
      if (decl.kind === "struct" || decl.kind === "class") {
        const record: RecordType = { type: { kind: decl.kind, id: this.records.length, name: decl.name },
          fields: [], at: decl.at };
        const symbol: RecordSymbol = { kind: "struct", syntax: decl, module, record, state: "new" };
        this.bind(module, decl.name, symbol, decl.at);
        this.records.push(symbol);
        if (decl.drop) {
          record.drop = this.functions.length;
          const syntax: Func = { kind: "function", name: decl.name + ".drop", exported: false,
            at: decl.drop.at, body: decl.drop, result: { name: "void", at: decl.drop.at },
            params: [{ name: "this", at: decl.drop.at, type: { name: decl.name, at: decl.at } }] };
          this.functions.push({ kind: "function", syntax, module, id: record.drop, params: [], state: "new" });
        }
      } else if (decl.kind === "extern") {
        const binding = { id: this.externs.length, library: decl.library, symbol: decl.symbol, params: [], result: unit };
        const symbol: ForeignSymbol = { kind: "extern", module, syntax: decl, binding };
        this.bind(module, decl.name, symbol, decl.at);
        this.externs.push(symbol);
      } else if (decl.kind === "function") {
        const symbol: FunctionSymbol = { kind: "function", syntax: decl, module, id: this.functions.length,
          params: [], state: "new" };
        this.bind(module, decl.name, symbol, decl.at);
        this.functions.push(symbol);
      }
    }
    for (const decl of module.decls) {
      if (decl.kind !== "import") continue;
      if (Object.hasOwn(standardModules, decl.path)) {
        const exports = standardModules[decl.path];
        for (const { name, alias } of decl.names) {
          if (!exports.includes(name)) fail(decl.at, "'" + name + "' is not exported by " + decl.path);
          this.bind(module, alias, { kind: "standard", name }, decl.at);
        }
        continue;
      }
      if (decl.path.startsWith("std:")) fail(decl.at, "unknown standard module '" + decl.path + "'");
      if (!decl.path.startsWith("./") && !decl.path.startsWith("../")) fail(decl.at, "expected a relative Paper module path");
      const suffix = extname(decl.path);
      if (suffix && suffix !== ".paper") fail(decl.at, "expected a .paper module path");
      const dependency = this.load(resolve(dirname(path), suffix ? decl.path : decl.path + ".paper"), decl.at);
      for (const { name, alias } of decl.names) {
        const symbol = dependency.names.get(name);
        if (!symbol || symbol.kind === "standard" || symbol.module !== dependency || !symbol.syntax.exported) {
          fail(decl.at, "'" + name + "' is not exported by " + decl.path);
        }
        this.bind(module, alias, symbol, decl.at);
      }
    }
    return module;
  }

  private bind(module: Module, name: string, symbol: Symbol, at: Span): void {
    if (module.names.has(name) || builtTypes.has(name) || intrinsics.has(name) || managerKind(name)) {
      fail(at, "duplicate or reserved name '" + name + "'");
    }
    module.names.set(name, symbol);
  }

  private layout(type: Type): Layout {
    if (managed(type) || temporal(type)) return { size: 8, alignment: 8 };
    if (type.kind === "struct") return this.records[type.id].layout!;
    if (type.kind === "array") {
      const element = this.layout(type.element);
      return { size: element.size * type.length, alignment: element.alignment };
    }
    const bytes = numeric(type) ? type.bits / 8 : 1;
    return { size: bytes, alignment: bytes };
  }

  array(element: Type, length: number, at: Span): Type {
    if (managed(element) || handle(element)) fail(at, "fixed arrays require copyable elements; use a dynamic array T[] for owners");
    if (Math.max(1, this.layout(element).size) * length > maxValueBytes) {
      fail(at, "fixed array exceeds the 1 MiB value limit");
    }
    return { kind: "array", element, length };
  }

  type(module: Module, syntax: TypeSyntax, allowVoid = false, allowHandle = false): Type {
    if ("generic" in syntax) {
      if (!allowHandle) fail(syntax.at, "task and synchronization handles are only valid as local bindings or permitted parameters");
      const element = this.type(module, syntax.argument, syntax.generic === "Promise" || syntax.generic === "Thread");
      if (syntax.generic === "Promise" || syntax.generic === "Channel" || syntax.generic === "Thread") {
        const kind = { Promise: "promise", Channel: "channel", Thread: "thread" } as const;
        return { kind: kind[syntax.generic], element };
      }
      return this.sharedType(sharedKinds[syntax.generic], element, syntax.at);
    }
    if ("element" in syntax) {
      if (syntax.length === undefined) return { kind: "dynamic", element: this.type(module, syntax.element) };
      const length = Number(syntax.length.replaceAll("_", ""));
      if (!Number.isSafeInteger(length) || length < 1 || length > 2_147_483_647) {
        fail(syntax.at, "fixed array length must fit in a positive i32");
      }
      return this.array(this.type(module, syntax.element), length, syntax.at);
    }
    const builtin = builtTypes.get(syntax.name);
    if (builtin) {
      if (builtin.kind === "void" && !allowVoid) fail(syntax.at, "void is only valid as a function result");
      return builtin;
    }
    const symbol = module.names.get(syntax.name);
    if (symbol?.kind === "standard") {
      if (symbol.name === "Instant") return timeTypes.instant;
      if (symbol.name === "Duration") return timeTypes.duration;
      if (symbol.name === "JsonValue" || symbol.name === "JsonParseResult") {
        const types = this.jsonTypes(module, syntax.at);
        return symbol.name === "JsonValue" ? types.value : types.result;
      }
    }
    if (symbol?.kind !== "struct") fail(syntax.at, "unknown or unsupported type '" + syntax.name + "'");
    this.record(symbol);
    return symbol.record.type;
  }

  jsonTypes(module: Module, at: Span): { value: RecordKind; result: RecordKind } {
    if (this.jsonRecords) return this.jsonRecords;
    this.domains = true;
    const value = this.nativeJsonRecord(module, at, "JsonValue", "jsonValue", [["$text", textType]], 8);
    const result = this.nativeJsonRecord(module, at, "JsonParseResult", "jsonResult",
      [["value", value], ["message", textType], ["offset", usize], ["line", usize], ["column", usize], ["ok", bool]], 48);
    return this.jsonRecords = { value, result };
  }

  private nativeJsonRecord(module: Module, at: Span, name: string, native: RecordType["native"],
                           fields: [string, Type][], size: number): RecordKind {
    const type: RecordKind = { kind: "class", id: this.records.length, name };
    const record = { type, native, at, fields: fields.map(([name, type]) => ({ name, type, at })) };
    const syntax: Struct = { kind: "class", name, exported: false, fields: [], at };
    this.records.push({ kind: "struct", module, syntax, record, state: "done", layout: { size, alignment: 8 } });
    return type;
  }

  jsonSerializable(type: Type, seen = new Set<number>()): boolean {
    switch (type.kind) {
      case "bool": case "int": case "float": case "string": return true;
      case "array": case "dynamic": return this.jsonSerializable(type.element, seen);
      // Struct fields can only contain fixed-layout values. Validate time types and nested structs.
      case "struct":
        if (seen.has(type.id)) return true;
        seen.add(type.id);
        return this.records[type.id].record.fields.every(field => this.jsonSerializable(field.type, seen));
      case "class": return this.records[type.id].record.native === "jsonValue";
      default: return false;
    }
  }

  containsInstant(type: Type, seen = new Set<number>()): boolean {
    if (type.kind === "instant") return true;
    if (type.kind === "array") return this.containsInstant(type.element, seen);
    if (type.kind !== "struct" || seen.has(type.id)) return false;
    seen.add(type.id);
    return this.records[type.id].record.fields.some(field => this.containsInstant(field.type, seen));
  }

  private record(symbol: RecordSymbol): void {
    if (symbol.state === "done") return;
    if (symbol.state === "active") {
      const rule = symbol.syntax.kind === "class" ? "recursive ownership layout" : "recursive fixed layout";
      fail(symbol.syntax.at, rule + " for '" + symbol.syntax.name + "'");
    }
    symbol.state = "active";
    const names = new Set<string>();
    let size = 0;
    let alignment = 1;
    for (const field of symbol.syntax.fields) {
      if (names.has(field.name)) fail(field.at, "duplicate field '" + field.name + "'");
      names.add(field.name);
      const type = this.type(symbol.module, field.type);
      if (symbol.syntax.kind === "struct" && managed(type)) {
        fail(field.at, "managed fields require a class");
      }
      const layout = this.layout(type);
      alignment = Math.max(alignment, layout.alignment);
      size = Math.ceil(size / layout.alignment) * layout.alignment + layout.size;
      if (size > maxValueBytes) fail(field.at, "struct exceeds the 1 MiB value limit");
      symbol.record.fields.push({ ...field, type });
    }
    symbol.layout = { size: Math.ceil(size / alignment) * alignment, alignment };
    symbol.state = "done";
  }

  sharedType(kind: SharedKind, element: Type, at: Span): SharedHandle {
    if (managed(element)) fail(at, "synchronization requires a copyable payload");
    if (kind === "atomic" && element.kind !== "int" && element.kind !== "bool") {
      fail(at, "Atomic requires an integer or bool");
    }
    return { kind, element };
  }

  private foreignSignature({ binding, module, syntax }: ForeignSymbol): void {
    if (!binding.library || binding.library.includes("\0") || !/\.(?:so(?:\.[^/\\]+)?|dll)$/i.test(binding.library)) {
      fail(syntax.at, "expected a .so or .dll shared library path");
    }
    if (!binding.symbol || binding.symbol.includes("\0")) fail(syntax.at, "invalid native symbol");
    const names = new Set<string>();
    binding.params = syntax.params.map(param => {
      if (names.has(param.name)) fail(param.at, "duplicate foreign parameter '" + param.name + "'");
      names.add(param.name);
      const type = this.type(module, param.type);
      if (!numeric(type) && type.kind !== "bool") fail(param.at, "foreign parameters require C ABI scalars");
      return type;
    });
    binding.result = this.type(module, syntax.result, true);
    if (!numeric(binding.result) && binding.result.kind !== "bool" && binding.result.kind !== "void") {
      fail(syntax.result.at, "foreign results require a C ABI scalar or void");
    }
  }

  private signature(symbol: FunctionSymbol): void {
    if (symbol.syntax.thread && symbol.syntax.async) fail(symbol.syntax.at, "thread functions must be synchronous");
    const names = new Set<string>();
    symbol.params = symbol.syntax.params.map((param, id) => {
      if (names.has(param.name) || intrinsics.has(param.name)) fail(param.at, "duplicate or reserved parameter '" + param.name + "'");
      names.add(param.name);
      const type = this.type(symbol.module, param.type, false, true);
      if (linearHandle(type)) fail(param.at, "task and thread handles cannot be passed as arguments");
      if (type.kind === "channel" && !symbol.syntax.async) fail(param.at, "channel parameters require an async function");
      if (shared(type) && param.moved) fail(param.at, "synchronization parameters share their handle");
      if (symbol.syntax.thread && managed(type)) fail(param.at, "thread parameters require copyable data or synchronization handles");
      if (type.kind === "channel" && param.moved) fail(param.at, "channel parameters retain their own endpoint reference");
      if (symbol.syntax.async && managed(type) && !param.moved) {
        fail(param.at, "async functions cannot capture borrowed parameters; use a move parameter");
      }
      const storage = managed(type) ? (param.moved ? "owner" : "parameter")
        : (shared(type) && !symbol.syntax.async ? "shared-parameter" : "value");
      const domain = managed(type) ? (param.moved ? "ambient" : "borrowed") : undefined;
      return { at: param.at, root: id, id, name: param.name, type, storage, domain, mutable: false };
    });
    const annotation = symbol.syntax.result;
    if (annotation && !auto(annotation)) {
      const result = symbol.syntax.async && "generic" in annotation && annotation.generic === "Promise"
        ? annotation.argument : annotation;
      symbol.result = this.type(symbol.module, result, true);
    }
  }

  result(symbol: FunctionSymbol, at: Span): Type {
    if (symbol.result) return symbol.result;
    if (symbol.state === "active") fail(at, "recursive call to '" + symbol.syntax.name + "' needs an explicit return type");
    this.functionBody(symbol);
    return symbol.result!;
  }

  private functionBody(symbol: FunctionSymbol): void {
    if (symbol.state === "done") return;
    symbol.state = "active";
    const body = new BodyChecker(this, symbol).check();
    symbol.checked = body;
    symbol.result = body.result;
    symbol.state = "done";
  }
}

function literalLike(node: Expr): boolean {
  if (node.kind === "number") return true;
  if (node.kind === "unary" && (node.op === "+" || node.op === "-")) return literalLike(node.value);
  return node.kind === "binary" && ["+", "-", "*", "/", "%"].includes(node.op)
    && literalLike(node.left) && literalLike(node.right);
}

function numberLiteral(text: string, negative: boolean, at: Span, hint?: Type): HExpr {
  const clean = text.replaceAll("_", "");
  const radix = /^0[xob]/i.test(clean);
  if (!radix && /^0[0-9]/.test(clean)) fail(at, "use an explicit base prefix or remove leading zeros");
  const fractional = !radix && /[.e]/i.test(clean);
  if (hint?.kind === "float" || fractional) {
    let value = Number(clean);
    if (negative) value = -value;
    const type = hint?.kind === "float" ? hint : f64;
    if (type.bits === 32) value = Math.fround(value);
    if (!Number.isFinite(value)) fail(at, "floating-point literal is out of range for " + typeName(type));
    return { kind: "literal", type, value: Object.is(value, -0) ? "-0.0" : value, at };
  }
  let value = BigInt(clean);
  if (negative) value = -value;
  const [min32, max32] = intRange(i32);
  const type = hint?.kind === "int" ? hint : (value >= min32 && value <= max32 ? i32 : i64);
  const [min, max] = intRange(type);
  if (value < min || value > max) fail(at, "integer literal is out of range for " + type.name);
  return { kind: "literal", type, value: value.toString(), at };
}

class BodyChecker {
  private scope: Map<string, Local>[] = [];
  private nextLocal: number;
  private result?: Type;
  private loop = 0;
  private unsafe = 0;
  private locks = 0;
  private ambient: StaticDomain = "ambient";

  constructor(private readonly checker: Checker, private readonly symbol: FunctionSymbol) {
    this.nextLocal = symbol.params.length;
    this.result = symbol.result;
  }

  check(): HFunction {
    this.scope.push(new Map(this.symbol.params.map(param => [param.name, param])));
    const body = this.block(this.symbol.syntax.body, false);
    const result = this.result ?? unit;
    if (this.symbol.syntax.thread && managed(result)) fail(body.at, "thread results require copyable data");
    if (result.kind !== "void" && body.falls) fail(body.at, "function can reach its end without returning " + typeName(result));
    return { id: this.symbol.id, name: this.symbol.syntax.name, at: this.symbol.syntax.at,
      params: this.symbol.params, result, body, falls: body.falls, async: !!this.symbol.syntax.async, thread: !!this.symbol.syntax.thread,
      pure: !!this.symbol.syntax.pure, local: !!this.symbol.syntax.local, exported: this.symbol.syntax.exported,
      effects: [], exclusive: [] };
  }

  private local(name: string): Local | undefined {
    for (let index = this.scope.length - 1; index >= 0; index--) {
      const found = this.scope[index].get(name);
      if (found) return found;
    }
    return undefined;
  }

  private block(block: Block, nested = true): HBlock {
    if (nested) this.scope.push(new Map());
    const body: HStmt[] = [];
    let falls = true;
    for (const node of block.body) {
      const stmt = this.stmt(node);
      body.push(stmt);
      falls &&= stmt.falls;
    }
    if (nested) this.scope.pop();
    return { kind: "block", at: block.at, body, falls };
  }

  private body(node: Stmt): HBlock {
    return this.block(node.kind === "block" ? node : { kind: "block", at: node.at, body: [node] });
  }

  private stmt(node: Stmt): HStmt {
    const { at } = node;
    switch (node.kind) {
      case "block": return this.block(node);
      case "unsafe": {
        this.unsafe++;
        const body = this.block(node.body);
        this.unsafe--;
        return body;
      }
      case "local": {
        const scope = this.scope[this.scope.length - 1];
        if (scope.has(node.name) || intrinsics.has(node.name)) fail(at, "duplicate or reserved local '" + node.name + "'");
        const annotation = auto(node.annotation) ? undefined : this.checker.type(this.symbol.module, node.annotation!, false, true);
        const manager = node.init?.kind === "new" && managerKind(node.init.name);
        if (manager && (node.mutable || annotation)) fail(at, "declare a memory manager with an inferred const initializer");
        let init: HExpr | undefined;
        if (manager && node.init?.kind === "new") {
          init = this.manager(node.init, manager);
        } else if (node.init?.kind === "new" && node.init.argument) {
          const element = this.checker.type(this.symbol.module, node.init.argument);
          if (node.init.name === "Channel") {
            this.requireAsync(at, "channel construction");
            if (node.init.args.length !== 1) fail(at, "Channel expects one positive capacity");
            init = { kind: "channel", at, type: { kind: "channel", element }, capacity: this.expr(node.init.args[0], usize) };
          } else {
            if (node.init.args.length !== 1) fail(at, node.init.name + " expects one initial value");
            const kind = sharedKinds[node.init.name as keyof typeof sharedKinds];
            const type = this.checker.sharedType(kind, element, at);
            init = { kind: "shared", at, type, value: this.expr(node.init.args[0], element) };
          }
          if (annotation) expect(init.type, annotation, at);
        } else if (node.init) {
          init = this.expr(node.init, annotation, this.ambient, true);
        }
        const type = init?.type ?? annotation;
        if (!type) fail(at, "uninitialized let requires a concrete type");
        if (type.kind === "void") fail(at, "cannot store a void result");
        if (type.kind === "channel" && (node.mutable || init?.kind !== "channel")) {
          fail(at, "declare a channel with a const and a new Channel<T>(capacity) initializer");
        }
        if (shared(type) && (node.mutable || init?.kind !== "shared")) {
          fail(at, "declare synchronization handles with a const and a constructor initializer");
        }
        if (linearHandle(type) && init) this.requireOwner(init, "handle binding");
        const id = this.nextLocal++;
        const local: Local = { id, root: id, name: node.name, mutable: node.mutable,
          type, at, storage: managed(type) || linearHandle(type) ? "owner" : "value" };
        if (managed(type)) local.domain = this.ambient;
        if (init && managed(type) && !ownsValue(init)) {
          const base = origin(init);
          if (!base) fail(init.at, "borrow of a temporary cannot be bound; use copy");
          local.storage = "alias";
          local.root = base.root;
          local.domain = base.domain;
        } else if (init && managed(type)) {
          this.requireDomain(init, this.ambient);
        }
        scope.set(local.name, local);
        return { kind: "local", at, local, init, falls: true };
      }
      case "if": {
        const test = this.expr(node.test, bool);
        const yes = this.body(node.yes);
        const no = node.no && this.body(node.no);
        return { kind: "if", at, test, yes, no, falls: yes.falls || !no || no.falls };
      }
      case "lock": {
        const lock = this.expr(node.lock);
        if (lock.type.kind !== "mutex" && lock.type.kind !== "rwlock") fail(at, "lock requires a Mutex or RwLock");
        if (node.read && lock.type.kind !== "rwlock") fail(at, "a read lock requires a RwLock");
        if (intrinsics.has(node.binding)) fail(at, "reserved lock binding '" + node.binding + "'");
        const id = this.nextLocal++;
        const binding: Local = { id, root: id, name: node.binding, at, type: lock.type.element,
          mutable: !node.read, readGuard: node.read, storage: "value" };
        this.scope.push(new Map([[binding.name, binding]]));
        this.locks++;
        const body = this.block(node.body, false);
        this.locks--;
        this.scope.pop();
        return { kind: "lock", lock, read: node.read, binding, body, at, falls: body.falls };
      }
      case "memory": {
        const manager = this.memoryPlace(node.manager);
        const previous = this.ambient;
        this.ambient = manager.id;
        const body = this.block(node.body);
        this.ambient = previous;
        return { kind: "memory", at, manager, body, falls: body.falls };
      }
      case "while": case "for": {
        this.scope.push(new Map());
        const init = node.kind === "for" && node.init ? this.stmt(node.init) : undefined;
        const test = node.test && this.expr(node.test, bool);
        const step = node.kind === "for" && node.step ? this.stmt(node.step) : undefined;
        this.loop++;
        const body = this.body(node.body);
        this.loop--;
        this.scope.pop();
        return { kind: "loop", at, init, test, step, body, falls: true };
      }
      case "break": case "continue":
        if (!this.loop) fail(at, node.kind + " requires an enclosing loop");
        return { kind: node.kind, at, falls: false };
      case "return": {
        const value = node.value && this.expr(node.value, this.result, "ambient", true);
        if (value && handle(value.type)) fail(at, "task and synchronization handles cannot be returned");
        if (value?.type.kind === "void") fail(at, "use a bare return in a void function");
        if (value && managed(value.type)) {
          this.requireOwner(value, "return");
          this.requireDomain(value, "ambient");
        }
        const type = value?.type ?? unit;
        if (!this.result) this.result = type;
        expect(type, this.result, at);
        return { kind: "return", at, value, falls: false };
      }
      case "expr": return { kind: "expr", at, value: this.expr(node.value, undefined, this.ambient, true), falls: true };
      case "assign": {
        const target = this.place(node.target);
        const durationChange = target.type.kind === "duration" && (node.op === "+=" || node.op === "-=");
        if (node.op !== "=" && !numeric(target.type) && !durationChange) {
          fail(at, "compound assignment requires a number or duration addition/subtraction");
        }
        const domain = origin(target)?.domain ?? this.ambient;
        const value = this.expr(node.value, target.type, domain, target.kind === "local" && node.op === "=");
        if (linearHandle(target.type)) this.requireOwner(value, "handle assignment");
        if (managed(target.type)) {
          this.requireOwner(value, "assignment");
          this.requireDomain(value, domain);
        }
        return { kind: "assign", at, target, op: node.op, value, falls: true };
      }
    }
  }

  private projection(node: Extract<Expr, { kind: "field" | "index" }>, base: Type): { type: Type; projection: Projection } {
    if (node.kind === "index") {
      if (base.kind !== "array" && base.kind !== "dynamic" && base.kind !== "string") {
        fail(node.at, "indexing requires an array or string");
      }
      const index = this.expr(node.index);
      if (index.type.kind !== "int") fail(node.index.at, "array index must be an integer");
      return { type: base.kind === "string" ? u8 : base.element,
        projection: { kind: "index", index, length: base.kind === "array" ? base.length : undefined } };
    }
    if (base.kind !== "struct" && base.kind !== "class") fail(node.at, "field access requires a struct or class");
    const fields = this.checker.records[base.id].record.fields;
    const field = fields.findIndex(field => field.name === node.name);
    if (field < 0) fail(node.at, "unknown field '" + node.name + "' on " + base.name);
    return { type: fields[field].type, projection: { kind: "field", field } };
  }

  private place(node: Expr, rebind = true): Place {
    if (node.kind === "name") {
      const local = this.local(node.text);
      if (!local) fail(node.at, "unknown local '" + node.text + "'");
      if (local.readGuard) fail(node.at, "cannot write through a read lock");
      if (local.storage === "alias") fail(node.at, "cannot write through or rebind a read-only alias");
      if (rebind && !local.mutable) fail(node.at, "cannot rebind const '" + node.text + "'");
      return { kind: "local", local, at: node.at, type: local.type };
    }
    if (node.kind === "field" || node.kind === "index") {
      const base = this.place(node.base, false);
      if (base.type.kind === "string") fail(node.at, "string bytes and length are immutable");
      if (base.type.kind === "class" && this.checker.records[base.type.id].record.native) {
        fail(node.at, "JSON values and parse results are read-only");
      }
      return { kind: "projection", base, at: node.at, ...this.projection(node, base.type) };
    }
    return fail(node.at, "assignment requires a local, struct field or array element");
  }

  private expr(node: Expr, hint?: Type, destination = this.ambient, suspension = false): HExpr {
    if (node.kind === "await" && !suspension) {
      fail(node.at, "bind the await result in a separate statement before using it here");
    }
    const checked = this.expression(node, hint);
    if (hint) expect(checked.type, hint, node.at);
    if (managed(checked.type)) {
      switch (checked.kind) {
        case "copy": checked.domain = destination; break;
        case "move": checked.domain = checked.local.domain; break;
        case "local": checked.domain = checked.local.domain; break;
        case "projection": checked.domain = checked.base.domain ?? origin(checked)?.domain ?? this.ambient; break;
        default: checked.domain = this.ambient;
      }
    } else {
      // Copyable projections can still lead to a managed location deeper in a graph.
      if (checked.kind === "projection") checked.domain = checked.base.domain;
    }
    return checked;
  }

  private requireDomain(value: HExpr, destination: StaticDomain): void {
    if (value.domain !== destination && value.domain !== "borrowed" && destination !== "borrowed") {
      fail(value.at, "owned value crosses memory domains; use copy into the destination");
    }
  }

  private memoryPlace(expr: Expr): Local {
    const local = expr.kind === "name" ? this.local(expr.text) : undefined;
    if (local?.type.kind !== "manager") fail(expr.at, "expected a local memory manager");
    return local;
  }

  private manager(node: Extract<Expr, { kind: "new" }>, kind: ManagerKind): HExpr {
    const { at, args } = node;
    const budgeted = managers[kind].budgeted;
    const count = Number(budgeted);
    if (args.length < count || args.length > count + 1) {
      fail(at, kind + (budgeted ? " expects a byte budget and optional export flag" : " expects an optional export flag"));
    }
    this.checker.domains = true;
    const budget = budgeted ? this.expr(args[0], usize) : undefined;
    const exportable = args[count] && this.expr(args[count], bool);
    return { kind: "manager", type: { kind: "manager", manager: kind }, budget, exportable, at };
  }

  private requireOwner(value: HExpr, context: string): void {
    if (!ownsValue(value)) fail(value.at, context + " requires an owned value; use move or copy");
  }

  private requireAsync(at: Span, operation: string): void {
    if (!this.symbol.syntax.async) fail(at, operation + " requires an async function");
    if (this.ambient !== "ambient") fail(at, operation + " cannot cross an explicit memory scope");
  }

  private takeTask(value: HExpr): HExpr {
    if (value.type.kind !== "promise") fail(value.at, "expected a Promise to await or cancel");
    if (value.kind === "local") return { kind: "move", local: value.local, at: value.at, type: value.type };
    this.requireOwner(value, "task consumption");
    return value;
  }

  private channelCall(node: Extract<Expr, { kind: "call" }>, suspend: boolean): HExpr | undefined {
    const { at, callee, args } = node;
    if (callee.kind !== "field" || !["send", "receive", "close"].includes(callee.name)) return undefined;
    const channel = this.expr(callee.base);
    if (channel.type.kind !== "channel") fail(at, callee.name + " requires a Channel");
    this.requireAsync(at, "channel " + callee.name);
    if (callee.name === "close") {
      if (suspend || args.length) fail(at, "use channel.close() without await or arguments");
      return { kind: "close", channel, at, type: unit };
    }
    if (!suspend) fail(at, "channel " + callee.name + " requires await");
    if (callee.name === "receive") {
      if (args.length) fail(at, "receive takes no arguments");
      return { kind: "await", operation: "receive", handle: channel, at, type: channel.type.element };
    }
    if (args.length !== 1) fail(at, "send takes one message");
    const message = this.expr(args[0], channel.type.element);
    if (managed(message.type)) {
      this.requireOwner(message, "channel send");
      this.requireDomain(message, "ambient");
    }
    return { kind: "await", operation: "send", handle: channel, message, at, type: bool };
  }

  private awaitValue(node: Expr, at: Span): HExpr {
    this.requireAsync(at, "await");
    if (this.locks) fail(at, "a lock guard cannot cross await");
    if (node.kind === "call") {
      const channel = this.channelCall(node, true);
      if (channel) return channel;
      if (node.callee.kind === "name" && node.callee.text === "yieldNow") {
        if (node.args.length) fail(at, "yieldNow takes no arguments");
        return { kind: "await", operation: "yield", at, type: unit };
      }
    }
    const handle = this.takeTask(this.expr(node));
    if (handle.type.kind !== "promise") throw new Error("expected promise");
    return { kind: "await", operation: "task", handle, at, type: handle.type.element };
  }

  private expression(node: Expr, hint?: Type): HExpr {
    const { at } = node;
    switch (node.kind) {
      case "name": {
        const local = this.local(node.text);
        if (!local) fail(at, "unknown value '" + node.text + "'");
        if (local.type.kind === "manager") fail(at, "memory managers can only select a memory block or be read by a memory counter");
        return { kind: "local", local, type: local.type, at };
      }
      case "string": return { kind: "text", type: textType, text: node.text, at };
      case "await": return this.awaitValue(node.value, at);
      case "new": {
        if (node.argument) fail(at, "declare this handle with a const initializer");
        if (managerKind(node.name)) fail(at, "declare a memory manager with an inferred const initializer");
        const symbol = this.symbol.module.names.get(node.name);
        if (symbol?.kind !== "struct" || symbol.record.type.kind !== "class") fail(at, "new requires a class name");
        const { type, fields } = symbol.record;
        if (node.args.length !== fields.length) fail(at, "new " + node.name + " expects " + fields.length + " field values");
        const items = node.args.map((arg, index) => {
          const value = this.expr(arg, fields[index].type);
          if (managed(value.type)) {
            this.requireOwner(value, "class field initialization");
            this.requireDomain(value, this.ambient);
          }
          return { index, value };
        });
        return { kind: "aggregate", type, at, items };
      }
      case "transfer": {
        const value = this.expr(node.value, hint);
        if (value.type.kind === "void") fail(at, "cannot " + node.op + " void");
        if (value.type.kind === "channel" || shared(value.type)) fail(at, "shared handles are retained through parameters");
        if (value.type.kind === "promise" && node.op === "copy") fail(at, "cannot copy a task");
        if (value.type.kind === "thread" && node.op === "copy") fail(at, "cannot copy a thread");
        if (!managed(value.type) && !linearHandle(value.type)) return value;
        if (node.op === "copy") return { kind: "copy", value, at, type: value.type };
        if (value.kind !== "local" || value.local.storage !== "owner") {
          fail(at, "move requires an owning local; partial moves and moves from borrows are unsupported");
        }
        return { kind: "move", local: value.local, at, type: value.type };
      }
      case "number": return numberLiteral(node.text, false, at, hint);
      case "bool": return { kind: "literal", value: node.value, type: bool, at };
      case "unary": {
        if (node.op === "!") return { kind: "unary", at, type: bool, op: node.op, value: this.expr(node.value, bool) };
        if (node.value.kind === "number") return numberLiteral(node.value.text, node.op === "-", at, hint);
        const value = this.expr(node.value, hint && numeric(hint) ? hint : undefined);
        if (!numeric(value.type)) fail(at, "unary " + node.op + " requires a number");
        if (node.op === "-" && value.type.kind === "int" && !value.type.signed) fail(at, "unsigned values cannot be negated");
        return { kind: "unary", at, type: value.type, op: node.op, value };
      }
      case "binary": return this.binary(node, hint);
      case "cast": {
        const type = this.checker.type(this.symbol.module, node.target);
        const value = this.expr(node.value);
        if (!numeric(type) || !numeric(value.type) || (type.kind === "int" && value.type.kind === "float")) {
          fail(at, "supported casts are integer-to-integer, integer-to-float and float-to-float");
        }
        return { kind: "cast", type, at, value };
      }
      case "call": return this.call(node, hint);
      case "field": case "index": {
        const namespace = this.standardName(node.base);
        if (node.kind === "field" && namespace) {
          if (namespace === "Math" && Object.hasOwn(mathConstants, node.name)) {
            return { kind: "literal", type: f64, value: mathConstants[node.name], at };
          }
          if (namespace === "JSON" && Object.hasOwn(jsonKinds, node.name)) {
            return { kind: "literal", type: i32, value: String(jsonKinds[node.name as keyof typeof jsonKinds]), at };
          }
          fail(at, namespace + "." + node.name + " is not a standard constant");
        }
        const base = this.expr(node.base);
        if (node.kind === "field" && node.name === "length" && (base.type.kind === "dynamic" || base.type.kind === "string")) {
          return { kind: "length", base, at, type: usize };
        }
        return { kind: "projection", base, at, ...this.projection(node, base.type) };
      }
      case "array": {
        if (hint?.kind === "dynamic") {
          const items = node.items.map((item, index) => {
            const value = this.expr(item, hint.element);
            if (managed(value.type)) {
              this.requireOwner(value, "array element initialization");
              this.requireDomain(value, this.ambient);
            }
            return { index, value };
          });
          return { kind: "aggregate", type: hint, at, items };
        }
        if (hint?.kind === "array" && node.items.length !== hint.length) fail(at, "array literal length must be " + hint.length);
        if (!node.items.length) fail(at, "cannot infer an empty fixed array");
        const first = this.expr(node.items[0], hint?.kind === "array" ? hint.element : undefined);
        if (first.type.kind === "void") fail(at, "cannot store void in an array");
        const items = [{ index: 0, value: first }];
        for (let index = 1; index < node.items.length; index++) {
          items.push({ index, value: this.expr(node.items[index], first.type) });
        }
        return { kind: "aggregate", at, type: this.checker.array(first.type, items.length, at), items };
      }
      case "record": {
        if (hint?.kind !== "struct") fail(at, "struct literal requires a concrete struct type");
        const fields = this.checker.records[hint.id].record.fields;
        const seen = new Set<number>();
        const items = node.fields.map(field => {
          const index = fields.findIndex(declared => declared.name === field.name);
          if (index < 0) fail(field.at, "unknown field '" + field.name + "' on " + hint.name);
          if (seen.has(index)) fail(field.at, "duplicate initializer for '" + field.name + "'");
          seen.add(index);
          return { index, value: this.expr(field.value, fields[index].type) };
        });
        if (seen.size !== fields.length) {
          const missing = fields.filter((_, index) => !seen.has(index)).map(field => field.name);
          fail(at, "missing fields: " + missing.join(", "));
        }
        return { kind: "aggregate", type: hint, at, items };
      }
    }
  }

  private binary(node: Extract<Expr, { kind: "binary" }>, hint?: Type): HExpr {
    const { at, op } = node;
    const logical = op === "&&" || op === "||";
    const equality = ["==", "!=", "===", "!=="].includes(op);
    const comparison = equality || ["<", "<=", ">", ">="].includes(op);
    const operandHint = logical ? bool : (!comparison && hint && numeric(hint) ? hint : undefined);
    let left: HExpr;
    let right: HExpr;
    if (!operandHint && literalLike(node.left) && !literalLike(node.right)) {
      right = this.expr(node.right);
      left = this.expr(node.left, right.type);
    } else {
      left = this.expr(node.left, operandHint);
      right = this.expr(node.right, left.type);
    }
    const timeOperation = (comparison && temporal(left.type)) ||
      (left.type.kind === "duration" && (op === "+" || op === "-"));
    if (!logical && !numeric(left.type) && !timeOperation && !(equality && left.type.kind === "bool")) {
      fail(at, "operator '" + op + "' requires numeric operands" + (equality ? " or booleans" : ""));
    }
    return { kind: "binary", type: logical || comparison ? bool : left.type, at, op, left, right };
  }

  private standardName(node: Expr): string | undefined {
    if (node.kind !== "name" || this.local(node.text)) return undefined;
    const symbol = this.symbol.module.names.get(node.text);
    return symbol?.kind === "standard" ? symbol.name : undefined;
  }

  private standardCall(namespace: string, method: string, args: Expr[], at: Span): HExpr {
    const name = namespace + "." + method;
    if (namespace === "JSON") {
      const types = this.checker.jsonTypes(this.symbol.module, at);
      if (method === "stringify") {
        if (args.length !== 1) fail(at, name + " expects 1 argument");
        const value = this.expr(args[0]);
        if (!this.checker.jsonSerializable(value.type)) fail(value.at, "cannot stringify " + typeName(value.type));
        return { kind: "json", method, at, args: [value], type: textType };
      }
      if (!Object.hasOwn(jsonMethods, method)) fail(at, "unknown standard function " + name);
      const key = method as JsonMethod;
      const signature = jsonMethods[key];
      const mapped = { ...types, string: textType, i32, usize, bool };
      if (args.length !== signature.params.length) fail(at, name + " expects " + signature.params.length + " arguments");
      return { kind: "json", method: key, at, type: mapped[signature.result],
        args: args.map((arg, index) => this.expr(arg, mapped[signature.params[index]])) };
    }
    if (namespace === "Math") {
      if (!Object.hasOwn(mathFunctions, method)) fail(at, "unknown standard function " + name);
      const fn = mathFunctions[method];
      if (args.length !== fn.arity) fail(at, name + " expects " + fn.arity + " arguments");
      return { kind: "math", at, type: f64, symbol: fn.symbol, args: args.map(arg => this.expr(arg, f64)) };
    }
    if (namespace === "Time" || namespace === "Duration") {
      const members = timeFunctions[namespace];
      if (!Object.hasOwn(members, method)) fail(at, "unknown standard function " + name);
      const fn = members[method];
      if (args.length !== fn.params.length) fail(at, name + " expects " + fn.params.length + " arguments");
      return { kind: "time", at, type: timeTypes[fn.result], operation: fn.operation,
        args: args.map((arg, index) => this.expr(arg, timeTypes[fn.params[index]])) };
    }
    if (namespace !== "console" || !Object.hasOwn(consoleStreams, method)) fail(at, "unknown standard function " + name);
    const values = args.map(arg => {
      const value = this.expr(arg);
      if (!numeric(value.type) && value.type.kind !== "bool" && value.type.kind !== "string") {
        fail(arg.at, name + " requires scalar or string arguments");
      }
      return value;
    });
    return { kind: "console", at, type: unit, stream: consoleStreams[method], args: values };
  }

  private call(node: Extract<Expr, { kind: "call" }>, hint?: Type, spawn = false): HExpr {
    const { at } = node;
    if (node.callee.kind === "field") {
      const namespace = this.standardName(node.callee.base);
      if (namespace && !spawn) return this.standardCall(namespace, node.callee.name, node.args, at);
      if (Object.hasOwn(atomicMethods, node.callee.name) && !spawn) {
        const object = this.expr(node.callee.base);
        if (object.type.kind !== "atomic") fail(at, node.callee.name + " requires an Atomic");
        const element = object.type.element;
        const operation = node.callee.name as AtomicMethod;
        if (node.args.length !== atomicMethods[operation]) fail(at, operation + " expects " + atomicMethods[operation] + " arguments");
        const type = operation === "store" ? unit : operation === "compareExchange" ? bool : element;
        return { kind: "atomic", operation, object, at, type, args: node.args.map(arg => this.expr(arg, element)) };
      }
    }
    const channel = this.channelCall(node, false);
    if (channel) return channel;
    if (node.callee.kind === "field" && node.callee.name === "push") {
      const base = this.expr(node.callee.base);
      if (base.type.kind !== "dynamic") fail(at, "push requires a dynamic array");
      if (origin(base)?.storage === "alias") fail(at, "cannot mutate a dynamic array through a read-only alias");
      if (node.args.length !== 1) fail(at, "push takes one argument");
      const domain = base.domain ?? this.ambient;
      const value = this.expr(node.args[0], base.type.element, domain);
      if (managed(value.type)) {
        this.requireOwner(value, "push");
        this.requireDomain(value, domain);
      }
      return { kind: "push", base, value, at, type: unit };
    }
    if (node.callee.kind !== "name" || this.local(node.callee.text)) fail(at, "only calls to named functions are supported");
    const name = node.callee.text;
    if (spawn && !this.symbol.module.names.get(name)) fail(at, "spawn expects a call to a thread function");
    if (!spawn && name === "spawn") {
      const child = node.args[0];
      if (node.args.length !== 1 || child.kind !== "call" || child.callee.kind !== "name") {
        fail(at, "spawn expects a call to a thread function");
      }
      return this.call(child, undefined, true);
    }
    if (!spawn && name === "join") {
      if (node.args.length !== 1) fail(at, "join takes one thread");
      const value = this.expr(node.args[0]);
      if (value.type.kind !== "thread") fail(at, "join requires a Thread");
      const thread = value.kind === "local"
        ? { kind: "move" as const, local: value.local, at: value.at, type: value.type } : value;
      this.requireOwner(thread, "join");
      return { kind: "join", at, type: value.type.element, thread };
    }
    if (!spawn && name === "yieldThread") {
      if (node.args.length) fail(at, "yieldThread takes no arguments");
      return { kind: "threadYield", type: unit, at };
    }
    if (name === "cancel") {
      this.requireAsync(at, "cancel");
      if (node.args.length !== 1) fail(at, "cancel takes one task");
      return { kind: "cancel", task: this.takeTask(this.expr(node.args[0])), at, type: unit };
    }
    if (name === "yieldNow") fail(at, "use await yieldNow()");
    if (Object.hasOwn(memoryCounters, name)) {
      if (node.args.length !== 1) fail(at, name + " takes one memory manager");
      return { kind: "counter", manager: this.memoryPlace(node.args[0]), counter: name as MemoryCounter, at, type: usize };
    }
    if (name === "zero") {
      if (node.args.length) fail(at, "zero() takes no arguments");
      if (!hint || hint.kind === "void") fail(at, "zero() needs a concrete value type");
      if (managed(hint) || handle(hint)) fail(at, "use a constructor, string literal or array literal for a managed value");
      if (this.checker.containsInstant(hint)) fail(at, "zero() cannot create an Instant; use Time.now()");
      return { kind: "zero", type: hint, at };
    }
    if (name === "print" || name === "writeByte") {
      if (node.args.length !== 1) fail(at, name + " takes one argument");
      const value = this.expr(node.args[0], name === "writeByte" ? u8 : undefined);
      if (!numeric(value.type) && value.type.kind !== "bool" && value.type.kind !== "string") {
        fail(at, name + " requires a scalar or string");
      }
      return { kind: "call", type: unit, at, callee: name, args: [value] };
    }
    const callee = this.symbol.module.names.get(name);
    if (spawn && (callee?.kind !== "function" || !callee.syntax.thread)) fail(at, "spawn expects a call to a thread function");
    if (callee?.kind === "extern") {
      const { binding } = callee;
      if (!this.unsafe) fail(at, "foreign call to '" + name + "' requires an unsafe block");
      if (node.args.length !== binding.params.length) fail(at, name + " expects " + binding.params.length + " arguments");
      return { kind: "foreign", at, type: binding.result, binding,
        args: node.args.map((arg, index) => this.expr(arg, binding.params[index])) };
    }
    if (callee?.kind !== "function") fail(at, "unknown function '" + name + "'");
    if (callee.syntax.async) this.requireAsync(at, "async call");
    if (node.args.length !== callee.params.length) fail(at, name + " expects " + callee.params.length + " arguments");
    const args = node.args.map((arg, index): HExpr => {
      const param = callee.params[index];
      const value = this.expr(arg, param.type);
      if (param.storage === "owner") {
        this.requireOwner(value, "consuming parameter '" + param.name + "'");
        this.requireDomain(value, this.ambient);
      }
      if (param.storage === "parameter") {
        return { kind: "borrow", at: value.at, type: value.type, value, callee: callee.id, parameter: index };
      }
      return value;
    });
    const result = this.checker.result(callee, at);
    if (spawn) return { kind: "spawn", at, type: { kind: "thread", element: result }, callee: callee.id, args };
    const async = !!callee.syntax.async;
    return { kind: "call", at, type: async ? { kind: "promise", element: result } : result, callee: callee.id, args, async };
  }
}

export function check(file: string): HProgram { return new Checker().check(file); }
