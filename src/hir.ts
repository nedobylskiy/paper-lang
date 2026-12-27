import { readFileSync, realpathSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { managerKind, ManagerKind, managers, memoryCounters, MemoryCounter } from "./memory-contract.js";
import { Block, Decl, Expr, Func, PaperError, parse, Span, Stmt, Struct, TypeSyntax } from "./syntax.js";

export type Int = { kind: "int"; name: string; bits: number; signed: boolean };
export type Float = { kind: "float"; bits: 32 | 64 };
export type Numeric = Int | Float;
export type RecordKind = { kind: "struct"; id: number; name: string } | { kind: "class"; id: number; name: string };
export type Sequence = { kind: "dynamic"; element: Type } | { kind: "string" };
export type Managed = Extract<RecordKind, { kind: "class" }> | Sequence;
export type ManagerType = { kind: "manager"; manager: ManagerKind };
export type StaticDomain = number | "ambient" | "borrowed";
export type Type = Numeric | { kind: "bool" | "void" }
  | { kind: "array"; element: Type; length: number }
  | RecordKind | Sequence | ManagerType | AsyncHandle;
export type AsyncHandle = { kind: "promise" | "channel"; element: Type };
export function asyncHandle(t: Type): t is AsyncHandle { return t.kind === "promise" || t.kind === "channel"; }

export const bool: Type = { kind: "bool" };
export const unit: Type = { kind: "void" };
export const i32: Int = { kind: "int", name: "i32", bits: 32, signed: true };
const i64: Int = { kind: "int", name: "i64", bits: 64, signed: true };
export const u8: Int = { kind: "int", name: "u8", bits: 8, signed: false };
export const usize: Int = { kind: "int", name: "usize", bits: 64, signed: false };
const textType: Type = { kind: "string" };
const f64: Float = { kind: "float", bits: 64 };
const builtTypes = new Map<string, Type>([
  ["bool", bool], ["void", unit], ["i32", i32], ["i64", i64], ["u8", u8], ["f64", f64],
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
  if (asyncHandle(a) && asyncHandle(b)) return a.kind === b.kind && sameType(a.element, b.element);
  if (a.kind === "dynamic" && b.kind === "dynamic") return sameType(a.element, b.element);
  if (a.kind === "array" && b.kind === "array") return a.length === b.length && sameType(a.element, b.element);
  return a.kind === b.kind && (a.kind === "bool" || a.kind === "void" || a.kind === "string");
}

export function typeName(t: Type): string {
  switch (t.kind) {
    case "struct": case "class": case "int": return t.name;
    case "float": return "f" + t.bits;
    case "array": return typeName(t.element) + "[" + t.length + "]";
    case "dynamic": return typeName(t.element) + "[]";
    case "manager": return t.manager;
    case "promise": return "Promise<" + typeName(t.element) + ">";
    case "channel": return "Channel<" + typeName(t.element) + ">";
    default: return t.kind;
  }
}

export function numeric(t: Type): t is Numeric { return t.kind === "int" || t.kind === "float"; }
export function managed(t: Type): t is Managed { return t.kind === "class" || t.kind === "dynamic" || t.kind === "string"; }

export function intRange(t: Int): [bigint, bigint] {
  const high = 1n << BigInt(t.bits - Number(t.signed));
  return [t.signed ? -high : 0n, high - 1n];
}

export interface Local {
  id: number; name: string; type: Type; mutable: boolean; at: Span;
  storage: "value" | "owner" | "parameter" | "alias"; root: number;
  domain?: StaticDomain;
}
export interface RecordType {
  type: RecordKind;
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
export type HExpr = { type: Type; at: Span; domain?: StaticDomain } & (
  | { kind: "literal"; value: string | number | boolean }
  | { kind: "zero" }
  | { kind: "local"; local: Local }
  | { kind: "unary"; op: string; value: HExpr }
  | { kind: "binary"; op: string; left: HExpr; right: HExpr }
  | { kind: "cast"; value: HExpr }
  | { kind: "call"; callee: number | "print" | "writeByte"; args: HExpr[]; async?: boolean }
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
  return (managed(node.type) || node.type.kind === "promise") && node.kind !== "local" && node.kind !== "projection" && node.kind !== "borrow";
}

interface Module { file: string; decls: Decl[]; names: Map<string, Symbol> }
type Symbol = RecordSymbol | FunctionSymbol;
interface Layout { size: number; alignment: number }
interface RecordSymbol {
  kind: "struct"; module: Module; syntax: Struct; record: RecordType; state: State; layout?: Layout;
}
interface FunctionSymbol {
  kind: "function"; module: Module; syntax: Func; id: number; params: Local[]; result?: Type;
  state: State; checked?: HFunction;
}
type State = "new" | "active" | "done";
const intrinsics = new Set(["zero", "print", "writeByte", "Channel", "Promise", "cancel", "yieldNow", ...Object.keys(memoryCounters)]);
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
  private readonly modules = new Map<string, Module>();
  domains = false;

  check(file: string): HProgram {
    const entryModule = this.load(file);
    for (const symbol of this.records) this.record(symbol);
    for (const symbol of this.functions) this.signature(symbol);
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
      } else if (decl.kind === "function") {
        const symbol: FunctionSymbol = { kind: "function", syntax: decl, module, id: this.functions.length,
          params: [], state: "new" };
        this.bind(module, decl.name, symbol, decl.at);
        this.functions.push(symbol);
      }
    }
    for (const decl of module.decls) {
      if (decl.kind !== "import") continue;
      if (!decl.path.startsWith("./") && !decl.path.startsWith("../")) fail(decl.at, "expected a relative Paper module path");
      const suffix = extname(decl.path);
      if (suffix && suffix !== ".paper") fail(decl.at, "expected a .paper module path");
      const dependency = this.load(resolve(dirname(path), suffix ? decl.path : decl.path + ".paper"), decl.at);
      for (const { name, alias } of decl.names) {
        const symbol = dependency.names.get(name);
        if (!symbol || symbol.module !== dependency || !symbol.syntax.exported) {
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
    if (managed(type)) return { size: 8, alignment: 8 };
    if (type.kind === "struct") return this.records[type.id].layout!;
    if (type.kind === "array") {
      const element = this.layout(type.element);
      return { size: element.size * type.length, alignment: element.alignment };
    }
    const bytes = numeric(type) ? type.bits / 8 : 1;
    return { size: bytes, alignment: bytes };
  }

  array(element: Type, length: number, at: Span): Type {
    if (managed(element) || asyncHandle(element)) fail(at, "fixed arrays require copyable elements; use a dynamic array T[] for owners");
    if (Math.max(1, this.layout(element).size) * length > maxValueBytes) {
      fail(at, "fixed array exceeds the 1 MiB value limit");
    }
    return { kind: "array", element, length };
  }

  type(module: Module, syntax: TypeSyntax, allowVoid = false, allowHandle = false): Type {
    if ("generic" in syntax) {
      if (!allowHandle) fail(syntax.at, "task and channel handles are only valid as local bindings or channel parameters");
      const element = this.type(module, syntax.argument, syntax.generic === "Promise");
      return { kind: syntax.generic === "Promise" ? "promise" : "channel", element };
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
    if (symbol?.kind !== "struct") fail(syntax.at, "unknown or unsupported type '" + syntax.name + "'");
    this.record(symbol);
    return symbol.record.type;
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

  private signature(symbol: FunctionSymbol): void {
    const names = new Set<string>();
    symbol.params = symbol.syntax.params.map((param, id) => {
      if (names.has(param.name) || intrinsics.has(param.name)) fail(param.at, "duplicate or reserved parameter '" + param.name + "'");
      names.add(param.name);
      const type = this.type(symbol.module, param.type, false, !!symbol.syntax.async);
      if (type.kind === "promise") fail(param.at, "tasks cannot be passed as arguments");
      if (type.kind === "channel" && param.moved) fail(param.at, "channel parameters retain their own endpoint reference");
      if (symbol.syntax.async && managed(type) && !param.moved) {
        fail(param.at, "async functions cannot capture borrowed parameters; use a move parameter");
      }
      const storage = managed(type) ? (param.moved ? "owner" : "parameter") : "value";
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
  private ambient: StaticDomain = "ambient";

  constructor(private readonly checker: Checker, private readonly symbol: FunctionSymbol) {
    this.nextLocal = symbol.params.length;
    this.result = symbol.result;
  }

  check(): HFunction {
    this.scope.push(new Map(this.symbol.params.map(param => [param.name, param])));
    const body = this.block(this.symbol.syntax.body, false);
    const result = this.result ?? unit;
    if (result.kind !== "void" && body.falls) fail(body.at, "function can reach its end without returning " + typeName(result));
    return { id: this.symbol.id, name: this.symbol.syntax.name, at: this.symbol.syntax.at,
      params: this.symbol.params, result, body, falls: body.falls, async: !!this.symbol.syntax.async,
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
      case "local": {
        const scope = this.scope[this.scope.length - 1];
        if (scope.has(node.name) || intrinsics.has(node.name)) fail(at, "duplicate or reserved local '" + node.name + "'");
        const annotation = auto(node.annotation) ? undefined : this.checker.type(this.symbol.module, node.annotation!, false, !!this.symbol.syntax.async);
        const manager = node.init?.kind === "new" && managerKind(node.init.name);
        if (manager && (node.mutable || annotation)) fail(at, "declare a memory manager with an inferred const initializer");
        let init: HExpr | undefined;
        if (manager && node.init?.kind === "new") {
          init = this.manager(node.init, manager);
        } else if (node.init?.kind === "new" && node.init.argument) {
          this.requireAsync(at, "channel construction");
          const element = this.checker.type(this.symbol.module, node.init.argument);
          if (node.init.args.length !== 1) fail(at, "Channel expects one positive capacity");
          init = { kind: "channel", at, type: { kind: "channel", element }, capacity: this.expr(node.init.args[0], usize) };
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
        if (type.kind === "promise" && init) this.requireOwner(init, "task binding");
        const id = this.nextLocal++;
        const local: Local = { id, root: id, name: node.name, mutable: node.mutable,
          type, at, storage: managed(type) || type.kind === "promise" ? "owner" : "value" };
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
        if (value && asyncHandle(value.type)) fail(at, "task and channel handles cannot be returned");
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
        if (node.op !== "=" && !numeric(target.type)) fail(at, "compound assignment requires a numeric place");
        const domain = origin(target)?.domain ?? this.ambient;
        const value = this.expr(node.value, target.type, domain, target.kind === "local" && node.op === "=");
        if (target.type.kind === "promise") this.requireOwner(value, "task assignment");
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
      if (local.storage === "alias") fail(node.at, "cannot write through or rebind a read-only alias");
      if (rebind && !local.mutable) fail(node.at, "cannot rebind const '" + node.text + "'");
      return { kind: "local", local, at: node.at, type: local.type };
    }
    if (node.kind === "field" || node.kind === "index") {
      const base = this.place(node.base, false);
      if (base.type.kind === "string") fail(node.at, "string bytes and length are immutable");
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
        if (node.argument) fail(at, "declare a channel with a const initializer");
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
        if (value.type.kind === "channel") fail(at, "channel references are retained through async parameters");
        if (value.type.kind === "promise" && node.op === "copy") fail(at, "cannot copy a task");
        if (!managed(value.type) && value.type.kind !== "promise") return value;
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
    if (!logical && !numeric(left.type) && !(equality && left.type.kind === "bool")) {
      fail(at, "operator '" + op + "' requires numeric operands" + (equality ? " or booleans" : ""));
    }
    return { kind: "binary", type: logical || comparison ? bool : left.type, at, op, left, right };
  }

  private call(node: Extract<Expr, { kind: "call" }>, hint?: Type): HExpr {
    const { at } = node;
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
      if (managed(hint) || asyncHandle(hint)) fail(at, "use a constructor, string literal or array literal for a managed value");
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
    const async = !!callee.syntax.async;
    return { kind: "call", at, type: async ? { kind: "promise", element: result } : result, callee: callee.id, args, async };
  }
}

export function check(file: string): HProgram { return new Checker().check(file); }
