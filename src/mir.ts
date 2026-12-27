import { inferEffects } from "./effects.js";
import { bool, HBlock, HExpr, HFunction, HProgram, HStmt, Local, managed, origin, ownsValue, Place, Projection, Type, unit } from "./hir.js";
import { ManagerKind, managers, MemoryCounter } from "./memory-contract.js";
import { Span } from "./syntax.js";
import { verifyOwnership } from "./ownership.js";

export interface Value { id: number; type: Type }
export interface Address { id: number; type: Type }
export interface Slot { id: number; type: Type; name: string; at: Span }
export type Domain = { kind: "ambient" } | { kind: "manager" | "owner"; value: Value };
const functionDomain: Domain = { kind: "ambient" };
export type AccessMode = "read" | "write" | { callee: number; parameter: number };
export type Lifetime =
  | { action: "initialize" | "forget" | "use"; local: Local }
  | { action: "access"; root: Local; mode: AccessMode }
  | { action: "begin"; loan: number; root: Local; mode: AccessMode }
  | { action: "keep"; loan: number };
export type Op = { at: Span } & (
  | ({ kind: "lifetime" } & Lifetime)
  | { kind: "constant"; out: Value; value: string | number | boolean }
  | { kind: "zero"; out: Value }
  | { kind: "load"; out: Value; from: Address }
  | { kind: "store"; to: Address; value: Value }
  | { kind: "field"; out: Address; base: Address | Value; field: number }
  | { kind: "index"; out: Address; base: Address | Value; index: Value; length?: number; direct?: boolean }
  | { kind: "insert"; out: Value; base: Value; index: number; value: Value }
  | { kind: "unary"; out: Value; op: string; value: Value }
  | { kind: "binary"; out: Value; op: string; left: Value; right: Value }
  | { kind: "cast"; out: Value; value: Value }
  | { kind: "allocate"; out: Value; count?: number; domain: Domain }
  | { kind: "text"; out: Value; text: string; domain: Domain }
  | { kind: "length"; out: Value; base: Value }
  | { kind: "push"; base: Value; value: Value }
  | { kind: "copy"; out: Value; value: Value; domain: Domain }
  | { kind: "drop"; place: Address }
  | { kind: "channel.new"; out: Value; capacity: Value; element: Type }
  | { kind: "channel.close"; channel: Value }
  | { kind: "channel.release"; place: Address }
  | { kind: "call"; out?: Value; callee: number | "print" | "writeByte"; args: Value[]; domain: Domain; async?: boolean }
  | { kind: "domain.open"; out: Value; manager: ManagerKind; budget?: Value; exportable?: Value }
  | { kind: "domain.close"; place: Address }
  | { kind: "domain.enter" | "domain.leave"; manager: Value }
  | { kind: "domain.check"; expected: Domain; value: Value }
  | { kind: "domain.counter"; out: Value; manager: Value; counter: MemoryCounter }
);
export type Term =
  | { kind: "goto"; to: number }
  | { kind: "branch"; condition: Value; yes: number; no: number }
  | { kind: "return"; value?: Value }
  | { kind: "unreachable" }
  | { kind: "cancelled" }
  | { kind: "suspend"; operation: "task" | "send" | "receive" | "yield"; at: Span;
      handle?: Address; message?: Address; result?: Address; resume: number; ready: number; cancel: number };
export interface BasicBlock { id: number; ops: Op[]; term?: Term }
export interface MFunction {
  id: number; name: string; result: Type; at: Span; params: Value[]; parameters: Local[];
  slots: Slot[]; blocks: BasicBlock[]; exclusive: number[];
  effects: string[]; async: boolean; exported: boolean; pure: boolean; local: boolean;
  cancelStart?: number;
}
export interface MProgram { structs: HProgram["structs"]; functions: MFunction[]; entry: number; domains: boolean; async: boolean }

class Lower {
  private next = 0;
  private readonly locals = new Map<number, Address>();
  private readonly slots: Slot[] = [];
  private readonly blocks: BasicBlock[] = [];
  private readonly loops: { breakTo: number; continueTo: number; depth: number }[] = [];
  private readonly scopes: { locals: Local[]; selection?: { manager: Value; at: Span } }[] = [{ locals: [] }];
  private ambient: Domain = functionDomain;
  private readonly temporaries: Address[] = [];
  private nextLoan = -1;
  private current = this.block();

  constructor(private readonly source: HFunction) {}

  run(): MFunction {
    const params = this.source.params.map(local => {
      const arg = this.value(local.type);
      const slot = this.local(local);
      if (local.storage === "owner" && managed(local.type)) {
        const input = this.source.async ? this.load(slot, local.at) : arg;
        this.checkDomain(input, functionDomain, local.at);
      }
      if (!this.source.async) this.store(slot, arg, local.at);
      this.life(local.at, { action: "initialize", local });
      return arg;
    });
    let cancelStart: number | undefined;
    if (this.source.async) {
      const initial = this.current;
      const cancel = this.block();
      this.current = cancel;
      this.cleanup(0);
      cancel.term = { kind: "cancelled" };
      cancelStart = cancel.id;
      this.current = initial;
    }
    this.stmt(this.source.body);
    if (!this.current.term) {
      this.cleanup(0);
      this.current.term = { kind: "return" };
    }
    for (const block of this.blocks) {
      if (!block.term) throw new Error("unterminated Paper MIR block in " + this.source.name);
    }
    const { id, name, result, at, async, pure, local, exported } = this.source;
    return { id, name, result, at, params, parameters: this.source.params, slots: this.slots,
      blocks: this.blocks, exclusive: [], effects: [], async, pure, local, exported, cancelStart };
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
    this.scopes[this.scopes.length - 1].locals.push(local);
    return address;
  }

  private block(): BasicBlock {
    const block: BasicBlock = { id: this.blocks.length, ops: [] };
    this.blocks.push(block);
    return block;
  }

  private emit(op: Op): void { this.current.ops.push(op); }

  private life(at: Span, event: Lifetime): void { this.emit({ kind: "lifetime", at, ...event }); }

  private access(root: Local | undefined, at: Span, mode: AccessMode): void {
    if (root && managed(root.type)) this.life(at, { action: "access", root, mode });
  }

  private begin(root: Local | undefined, at: Span, mode: AccessMode, loan = this.nextLoan--): number | undefined {
    if (!root || !managed(root.type)) return undefined;
    this.life(at, { action: "begin", loan, root, mode });
    return loan;
  }

  private keep(loan: number | undefined, at: Span): void {
    if (loan !== undefined) this.life(at, { action: "keep", loan });
  }

  private use(local: Local, at: Span): Address {
    this.life(at, { action: "use", local });
    this.keep(local.storage === "alias" ? local.id : undefined, at);
    this.access(local, at, "read");
    return this.locals.get(local.id)!;
  }

  private stash(value: Value, at: Span): Address {
    const temporary = this.slot(value.type, "temporary", at);
    this.store(temporary, value, at);
    if (managed(value.type) || value.type.kind === "promise") this.temporaries.push(temporary);
    return temporary;
  }

  private flush(at: Span): void {
    while (this.temporaries.length) this.emit({ kind: "drop", place: this.temporaries.pop()!, at });
  }

  private cleanup(depth: number): void {
    for (let frame = this.scopes.length - 1; frame >= depth; frame--) {
      const { locals, selection } = this.scopes[frame];
      for (const local of locals.slice().reverse()) {
        if (local.storage === "owner") {
          this.access(local, local.at, "write");
          this.emit({ kind: "drop", at: local.at, place: this.locals.get(local.id)! });
        }
        if (local.type.kind === "channel") {
          this.emit({ kind: "channel.release", at: local.at, place: this.locals.get(local.id)! });
        }
        if (local.type.kind === "manager") {
          this.emit({ kind: "domain.close", at: local.at, place: this.locals.get(local.id)! });
        }
      }
      if (selection) this.emit({ kind: "domain.leave", ...selection });
    }
  }

  private loadLocal(local: Local, at: Span): Value { return this.load(this.use(local, at), at); }

  private home(local: Local, at: Span): Domain {
    if (local.domain === "borrowed") return { kind: "owner", value: this.loadLocal(local, at) };
    if (typeof local.domain === "number") {
      return { kind: "manager", value: this.load(this.locals.get(local.domain)!, at) };
    }
    return functionDomain;
  }

  private checkDomain(value: Value, expected: Domain, at: Span): void {
    if (managed(value.type)) this.emit({ kind: "domain.check", at, expected, value });
  }

  private blockScope(body: HBlock, manager?: Value): void {
    this.scopes.push({ locals: [], selection: manager && { manager, at: body.at } });
    for (const child of body.body) {
      if (this.current.term) break;
      this.stmt(child);
    }
    if (!this.current.term) this.cleanup(this.scopes.length - 1);
    this.scopes.pop();
  }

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

  private project(base: Address, projection: Projection, type: Type, at: Span, root?: Local): Address {
    const out = this.value(type);
    const pointer = managed(base.type) ? this.load(base, at) : base;
    if (projection.kind === "field") {
      this.emit({ kind: "field", base: pointer, out, field: projection.field, at });
    } else {
      const loan = this.begin(root, at, "read");
      const index = this.expr(projection.index);
      this.keep(loan, at);
      const contract = typeof root?.domain === "number" ? this.locals.get(root.domain)?.type : undefined;
      const direct = contract?.kind === "manager" && managers[contract.manager].storage === "direct";
      this.emit({ kind: "index", base: pointer, out, index, length: projection.length, direct, at });
    }
    return out;
  }

  private place(node: Place, read = false): Address {
    if (node.kind === "local") return read ? this.use(node.local, node.at) : this.locals.get(node.local.id)!;
    return this.project(this.place(node.base, true), node.projection, node.type, node.at, origin(node));
  }

  private materialize(node: HExpr): Address {
    if (node.kind === "local") return this.use(node.local, node.at);
    if (node.kind === "projection") {
      return this.project(this.materialize(node.base), node.projection, node.type, node.at, origin(node));
    }
    return this.stash(this.expr(node), node.at);
  }

  private borrowed(node: HExpr): Value {
    const value = this.expr(node);
    if (ownsValue(node)) this.stash(value, node.at);
    return value;
  }

  private stmt(stmt: HStmt): void {
    const { at } = stmt;
    switch (stmt.kind) {
      case "block":
        this.blockScope(stmt);
        break;
      case "memory": {
        const manager = this.loadLocal(stmt.manager, at);
        const previous = this.ambient;
        this.emit({ kind: "domain.enter", at, manager });
        this.ambient = { kind: "manager", value: manager };
        this.blockScope(stmt.body, manager);
        this.ambient = previous;
        break;
      }
      case "local": {
        const to = this.local(stmt.local);
        this.life(at, { action: "forget", local: stmt.local });
        if (stmt.init) {
          const value = this.expr(stmt.init);
          if (stmt.local.storage === "alias") this.begin(origin(stmt.init), at, "read", stmt.local.id);
          if (stmt.local.storage === "owner") this.checkDomain(value, this.ambient, at);
          this.store(to, value, at);
          this.life(at, { action: "initialize", local: stmt.local });
          this.flush(at);
        }
        break;
      }
      case "expr":
        this.borrowed(stmt.value);
        this.flush(at);
        break;
      case "assign": {
        const root = origin(stmt.target);
        const to = this.place(stmt.target, stmt.op !== "=");
        const protect = this.begin(stmt.target.kind === "projection" ? root : undefined, at, "read");
        const old = stmt.op === "=" ? undefined : this.load(to, at);
        const destination = root && managed(to.type) ? this.home(root, at) : this.ambient;
        const rhs = this.expr(stmt.value, destination);
        this.checkDomain(rhs, destination, at);
        this.keep(protect, at);
        this.access(root, at, "write");
        if (managed(to.type) || to.type.kind === "promise") this.emit({ kind: "drop", at, place: to });
        this.store(to, old ? this.binary(to.type, stmt.op.slice(0, -1), old, rhs, at) : rhs, at);
        if (stmt.target.kind === "local") this.life(at, { action: "initialize", local: stmt.target.local });
        this.flush(at);
        break;
      }
      case "return": {
        const value = stmt.value && this.expr(stmt.value, functionDomain);
        if (value) this.checkDomain(value, functionDomain, at);
        this.flush(at);
        this.cleanup(0);
        this.current.term = { kind: "return", value };
        break;
      }
      case "if": {
        const test = this.expr(stmt.test);
        this.flush(at);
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
        this.scopes.push({ locals: [] });
        if (stmt.init) this.stmt(stmt.init);
        const test = this.block();
        const body = this.block();
        const step = stmt.step ? this.block() : test;
        const end = this.block();
        this.go(test);
        this.current = test;
        if (stmt.test) {
          const condition = this.expr(stmt.test);
          this.flush(at);
          this.branch(condition, body, end);
        } else this.go(body);
        this.loops.push({ breakTo: end.id, continueTo: step.id, depth: this.scopes.length });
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
        this.cleanup(this.scopes.length - 1);
        this.scopes.pop();
        break;
      }
      case "break": case "continue": {
        const loop = this.loops[this.loops.length - 1];
        this.cleanup(loop.depth);
        this.current.term = { kind: "goto", to: stmt.kind === "break" ? loop.breakTo : loop.continueTo };
        break;
      }
    }
  }

  private expr(node: HExpr, destination = this.ambient): Value {
    const { at, type } = node;
    switch (node.kind) {
      case "channel": {
        if (type.kind !== "channel") throw new Error("expected channel");
        const capacity = this.expr(node.capacity);
        const out = this.value(type);
        this.emit({ kind: "channel.new", at, out, capacity, element: type.element });
        return out;
      }
      case "close":
        this.emit({ kind: "channel.close", at, channel: this.expr(node.channel) });
        return { id: -1, type: unit };
      case "cancel": {
        const task = this.expr(node.task);
        this.emit({ kind: "drop", at, place: this.save(task, "cancelled task", at) });
        return { id: -1, type: unit };
      }
      case "await": return this.suspend(node);
      case "literal": return this.constant(type, node.value, at);
      case "zero": {
        const out = this.value(type);
        this.emit({ kind: "zero", out, at });
        return out;
      }
      case "local": return this.loadLocal(node.local, at);
      case "manager": {
        if (type.kind !== "manager") throw new Error("expected a memory manager");
        const budget = node.budget && this.expr(node.budget);
        const exportable = node.exportable && this.expr(node.exportable);
        const out = this.value(type);
        this.emit({ kind: "domain.open", manager: type.manager, budget, exportable, at, out });
        return out;
      }
      case "counter": {
        const manager = this.loadLocal(node.manager, at);
        const out = this.value(type);
        this.emit({ kind: "domain.counter", manager, counter: node.counter, at, out });
        return out;
      }
      case "move": {
        const from = this.use(node.local, at);
        this.access(node.local, at, "write");
        const value = this.load(from, at);
        const empty = this.value(type);
        this.emit({ kind: "zero", out: empty, at });
        this.store(from, empty, at);
        this.life(at, { action: "forget", local: node.local });
        return value;
      }
      case "copy": {
        const value = this.borrowed(node.value);
        const out = this.value(type);
        this.emit({ kind: "copy", value, out, at, domain: destination });
        return out;
      }
      case "text": {
        const out = this.value(type);
        this.emit({ kind: "text", text: node.text, out, at, domain: this.ambient });
        return out;
      }
      case "length": {
        const base = this.borrowed(node.base);
        const out = this.value(type);
        this.emit({ kind: "length", base, out, at });
        return out;
      }
      case "push": {
        const base = this.borrowed(node.base);
        const root = origin(node.base);
        const protect = this.begin(root, at, "read");
        const home: Domain = { kind: "owner", value: base };
        const value = this.expr(node.value, home);
        this.checkDomain(value, home, at);
        this.keep(protect, at);
        this.access(root, at, "write");
        this.emit({ kind: "push", base, value, at });
        return { id: -1, type: unit };
      }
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
        if (type.kind === "class" || type.kind === "dynamic") {
          const out = this.value(type);
          this.emit({ kind: "allocate", out, count: node.items.length, at, domain: this.ambient });
          for (const item of node.items) {
            const value = this.expr(item.value);
            this.checkDomain(value, this.ambient, item.value.at);
            if (type.kind === "class") {
              const field = this.value(value.type);
              this.emit({ kind: "field", base: out, field: item.index, out: field, at });
              this.store(field, value, at);
            } else {
              this.emit({ kind: "push", base: out, value, at });
            }
          }
          return out;
        }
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
        const loans: (number | undefined)[] = [];
        const args = node.args.map(arg => {
          if (arg.kind !== "borrow") {
            const value = node.callee === "print" && managed(arg.type) ? this.borrowed(arg) : this.expr(arg);
            if (typeof node.callee === "number") this.checkDomain(value, this.ambient, arg.at);
            return value;
          }
          const value = this.borrowed(arg.value);
          loans.push(this.begin(origin(arg.value), arg.at, { callee: arg.callee, parameter: arg.parameter }));
          return value;
        });
        for (const loan of loans) this.keep(loan, at);
        const out = type.kind === "void" ? undefined : this.value(type);
        this.emit({ kind: "call", out, callee: node.callee, args, at, domain: this.ambient, async: node.async });
        return out ?? { id: -1, type: unit };
      }
      case "borrow": throw new Error("borrow argument must be lowered as part of a call");
    }
  }

  private save(value: Value, name: string, at: Span): Address {
    const place = this.slot(value.type, name, at);
    this.store(place, value, at);
    return place;
  }

  private suspend(node: Extract<HExpr, { kind: "await" }>): Value {
    const { at, type, operation } = node;
    const handle = node.handle && this.save(this.expr(node.handle), "pending " + operation, at);
    const message = node.message && this.save(this.expr(node.message), "pending message", at);
    const result = type.kind === "void" ? undefined : this.slot(type, "await result", at);
    this.flush(at);
    const poll = this.block();
    const ready = this.block();
    const cancel = this.block();
    this.go(poll);
    poll.term = { kind: "suspend", operation, at, handle, message, result, resume: poll.id, ready: ready.id, cancel: cancel.id };
    this.current = cancel;
    if (operation === "task") this.emit({ kind: "drop", at, place: handle! });
    if (message && managed(message.type)) this.emit({ kind: "drop", at, place: message });
    this.cleanup(0);
    cancel.term = { kind: "cancelled" };
    this.current = ready;
    return result ? this.load(result, at) : { id: -1, type: unit };
  }

}

export function lower(program: HProgram): MProgram {
  const lowered = { structs: program.structs, functions: program.functions.map(fn => new Lower(fn).run()),
    entry: program.entry, domains: program.domains, async: program.functions.some(fn => fn.async) };
  verifyOwnership(lowered);
  inferEffects(lowered);
  for (const fn of lowered.functions) {
    program.functions[fn.id].effects = fn.effects;
    program.functions[fn.id].exclusive = fn.exclusive;
  }
  return lowered;
}
