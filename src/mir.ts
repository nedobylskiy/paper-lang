import { bool, HExpr, HFunction, HProgram, HStmt, Local, Place, Projection, Type, unit } from "./hir.js";
import { Span } from "./syntax.js";

export interface Value { id: number; type: Type }
export interface Address { id: number; type: Type }
export interface Slot { id: number; type: Type; name: string; at: Span }
export type Op = { at: Span } & (
  | { kind: "constant"; out: Value; value: string | number | boolean }
  | { kind: "zero"; out: Value }
  | { kind: "load"; out: Value; from: Address }
  | { kind: "store"; to: Address; value: Value }
  | { kind: "field"; out: Address; base: Address; field: number }
  | { kind: "index"; out: Address; base: Address; index: Value; length: number }
  | { kind: "insert"; out: Value; base: Value; index: number; value: Value }
  | { kind: "unary"; out: Value; op: string; value: Value }
  | { kind: "binary"; out: Value; op: string; left: Value; right: Value }
  | { kind: "cast"; out: Value; value: Value }
  | { kind: "call"; out?: Value; callee: number | "print" | "writeByte"; args: Value[] }
);
export type Term =
  | { kind: "goto"; to: number }
  | { kind: "branch"; condition: Value; yes: number; no: number }
  | { kind: "return"; value?: Value }
  | { kind: "unreachable" };
export interface BasicBlock { id: number; ops: Op[]; term?: Term }
export interface MFunction {
  id: number; name: string; result: Type; at: Span; params: Value[]; slots: Slot[]; blocks: BasicBlock[];
}
export interface MProgram { structs: HProgram["structs"]; functions: MFunction[]; entry: number }

class Lower {
  private next = 0;
  private readonly locals = new Map<number, Address>();
  private readonly slots: Slot[] = [];
  private readonly blocks: BasicBlock[] = [];
  private readonly loops: { breakTo: number; continueTo: number }[] = [];
  private current = this.block();

  constructor(private readonly source: HFunction) {}

  run(): MFunction {
    const params = this.source.params.map(local => {
      const arg = this.value(local.type);
      this.store(this.local(local), arg, local.at);
      return arg;
    });
    this.stmt(this.source.body);
    if (!this.current.term) this.current.term = { kind: "return" };
    for (const block of this.blocks) {
      if (!block.term) throw new Error("unterminated Paper MIR block in " + this.source.name);
    }
    const { id, name, result, at } = this.source;
    return { id, name, result, at, params, slots: this.slots, blocks: this.blocks };
  }

  private value(type: Type): Value { return { id: this.next++, type }; }

  private slot(type: Type, name: string, at: Span): Address {
    const address = this.value(type);
    this.slots.push({ ...address, name, at });
    return address;
  }

  private local(local: Local): Address {
    const address = this.slot(local.type, local.name, local.at);
    this.locals.set(local.id, address);
    return address;
  }

  private block(): BasicBlock {
    const block: BasicBlock = { id: this.blocks.length, ops: [] };
    this.blocks.push(block);
    return block;
  }

  private emit(op: Op): void { this.current.ops.push(op); }

  private go(to: BasicBlock): void { this.current.term = { kind: "goto", to: to.id }; }

  private branch(condition: Value, yes: BasicBlock, no: BasicBlock): void {
    this.current.term = { kind: "branch", condition, yes: yes.id, no: no.id };
  }

  private constant(type: Type, value: string | number | boolean, at: Span): Value {
    const out = this.value(type);
    this.emit({ kind: "constant", out, value, at });
    return out;
  }

  private load(from: Address, at: Span): Value {
    const out = this.value(from.type);
    this.emit({ kind: "load", out, from, at });
    return out;
  }

  private store(to: Address, value: Value, at: Span): void {
    this.emit({ kind: "store", to, value, at });
  }

  private binary(type: Type, op: string, left: Value, right: Value, at: Span): Value {
    const out = this.value(type);
    this.emit({ kind: "binary", out, op, left, right, at });
    return out;
  }

  private project(base: Address, projection: Projection, type: Type, at: Span): Address {
    const out = this.value(type);
    if (projection.kind === "field") {
      this.emit({ kind: "field", base, out, field: projection.field, at });
    } else {
      const index = this.expr(projection.index);
      this.emit({ kind: "index", base, out, index, length: projection.length, at });
    }
    return out;
  }

  private place(node: Place): Address {
    if (node.kind === "local") return this.locals.get(node.id)!;
    return this.project(this.place(node.base), node.projection, node.type, node.at);
  }

  private materialize(node: HExpr): Address {
    if (node.kind === "local") return this.locals.get(node.id)!;
    if (node.kind === "projection") {
      return this.project(this.materialize(node.base), node.projection, node.type, node.at);
    }
    const address = this.slot(node.type, "temporary", node.at);
    this.store(address, this.expr(node), node.at);
    return address;
  }

  private stmt(stmt: HStmt): void {
    const { at } = stmt;
    switch (stmt.kind) {
      case "block":
        for (const child of stmt.body) {
          if (this.current.term) break;
          this.stmt(child);
        }
        break;
      case "local":
        this.store(this.local(stmt.local), this.expr(stmt.init), at);
        break;
      case "expr":
        this.expr(stmt.value);
        break;
      case "assign": {
        const to = this.place(stmt.target);
        const old = stmt.op === "=" ? undefined : this.load(to, at);
        const rhs = this.expr(stmt.value);
        this.store(to, old ? this.binary(to.type, stmt.op.slice(0, -1), old, rhs, at) : rhs, at);
        break;
      }
      case "return": {
        const value = stmt.value && this.expr(stmt.value);
        this.current.term = { kind: "return", value };
        break;
      }
      case "if": {
        const test = this.expr(stmt.test);
        const yes = this.block();
        const no = this.block();
        const end = this.block();
        this.branch(test, yes, no);
        this.current = yes;
        this.stmt(stmt.yes);
        if (!this.current.term) this.go(end);
        this.current = no;
        if (stmt.no) this.stmt(stmt.no);
        if (!this.current.term) this.go(end);
        this.current = end;
        if (!stmt.falls) end.term = { kind: "unreachable" };
        break;
      }
      case "loop": {
        if (stmt.init) this.stmt(stmt.init);
        const test = this.block();
        const body = this.block();
        const step = stmt.step ? this.block() : test;
        const end = this.block();
        this.go(test);
        this.current = test;
        if (stmt.test) this.branch(this.expr(stmt.test), body, end);
        else this.go(body);
        this.loops.push({ breakTo: end.id, continueTo: step.id });
        this.current = body;
        this.stmt(stmt.body);
        if (!this.current.term) this.go(step);
        this.loops.pop();
        if (stmt.step) {
          this.current = step;
          this.stmt(stmt.step);
          this.go(test);
        }
        this.current = end;
        break;
      }
      case "break": case "continue": {
        const loop = this.loops[this.loops.length - 1];
        this.current.term = { kind: "goto", to: stmt.kind === "break" ? loop.breakTo : loop.continueTo };
        break;
      }
    }
  }

  private expr(node: HExpr): Value {
    const { at, type } = node;
    switch (node.kind) {
      case "literal": return this.constant(type, node.value, at);
      case "zero": {
        const out = this.value(type);
        this.emit({ kind: "zero", out, at });
        return out;
      }
      case "local": return this.load(this.locals.get(node.id)!, at);
      case "projection": return this.load(this.materialize(node), at);
      case "unary": {
        const value = this.expr(node.value);
        const out = this.value(type);
        this.emit({ kind: "unary", out, op: node.op, value, at });
        return out;
      }
      case "binary": {
        if (node.op !== "&&" && node.op !== "||") {
          return this.binary(type, node.op, this.expr(node.left), this.expr(node.right), at);
        }
        const left = this.expr(node.left);
        const rhs = this.block();
        const short = this.block();
        const end = this.block();
        const to = this.slot(bool, "logical result", at);
        if (node.op === "&&") this.branch(left, rhs, short);
        else this.branch(left, short, rhs);
        this.current = short;
        this.store(to, this.constant(bool, node.op === "||", at), at);
        this.go(end);
        this.current = rhs;
        this.store(to, this.expr(node.right), at);
        this.go(end);
        this.current = end;
        return this.load(to, at);
      }
      case "cast": {
        const value = this.expr(node.value);
        const out = this.value(type);
        this.emit({ kind: "cast", out, value, at });
        return out;
      }
      case "aggregate": {
        let base = this.value(type);
        this.emit({ kind: "zero", out: base, at });
        for (const item of node.items) {
          const value = this.expr(item.value);
          const out = this.value(type);
          this.emit({ kind: "insert", out, base, index: item.index, value, at: item.value.at });
          base = out;
        }
        return base;
      }
      case "call": {
        const args = node.args.map(arg => this.expr(arg));
        const out = type.kind === "void" ? undefined : this.value(type);
        this.emit({ kind: "call", out, callee: node.callee, args, at });
        return out ?? { id: -1, type: unit };
      }
    }
  }
}

export function lower(program: HProgram): MProgram {
  return { structs: program.structs, functions: program.functions.map(fn => new Lower(fn).run()), entry: program.entry };
}
