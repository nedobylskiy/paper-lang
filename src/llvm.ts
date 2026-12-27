import { intRange, Int, managed, Managed, Type, u8 } from "./hir.js";
import { Address, Domain, MFunction, MProgram, Op, Value } from "./mir.js";
import { bytesOf, NativeMemory, recordLayout, sequenceLayout } from "./native-memory.js";
import { managers, memoryAbiVersion, memoryCounters } from "./memory-contract.js";
import { Span } from "./syntax.js";

export const target = "x86_64-unknown-linux-gnu";

function llvmType(type: Type): string {
  switch (type.kind) {
    case "int": return "i" + type.bits;
    case "float": return type.bits === 32 ? "float" : "double";
    case "bool": return "i1";
    case "void": return "void";
    case "array": return "[" + type.length + " x " + llvmType(type.element) + "]";
    case "struct": return recordLayout(type);
    case "class": case "dynamic": case "string": case "manager": return "ptr";
  }
}

function floatConstant(value: number): string {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return "0x" + bytes.toString("hex").toUpperCase();
}

const compare = new Map([
  ["==", ["eq", "oeq"]], ["===", ["eq", "oeq"]], ["!=", ["ne", "une"]], ["!==", ["ne", "une"]],
  ["<", ["lt", "olt"]], ["<=", ["le", "ole"]], [">", ["gt", "ogt"]], [">=", ["ge", "oge"]],
]);
const arithmetic = new Map([["+", "add"], ["-", "sub"], ["*", "mul"], ["/", "div"], ["%", "rem"]]);

class LLVM {
  private readonly strings = new Map<string, { name: string; size: number; definition: string }>();
  readonly declarations = new Set<string>();
  readonly memory: NativeMemory;

  constructor(private readonly program: MProgram) {
    this.memory = new NativeMemory(program.structs, llvmType, this.declarations, program.domains);
  }

  get domains(): boolean { return this.program.domains; }

  string(text: string): { name: string; size: number } {
    const existing = this.strings.get(text);
    if (existing) return existing;
    const bytes = Buffer.from(text + "\0", "utf8");
    const name = "@.paper.str." + this.strings.size;
    const size = bytes.length;
    const escaped = Array.from(bytes, byte => "\\" + byte.toString(16).padStart(2, "0")).join("");
    const definition = name + " = private unnamed_addr constant [" + size + ' x i8] c"' + escaped + '"';
    const value = { name, size, definition };
    this.strings.set(text, value);
    return value;
  }

  module(): string {
    const program = this.program;
    const structs = program.structs.map(record =>
      recordLayout(record.type) + " = type { " + record.fields.map(field => llvmType(field.type)).join(", ") + " }");
    const functions = program.functions.map(fn => new FunctionLLVM(this, fn).run());
    const runtime = this.memory.definitions();
    const main = program.functions[program.entry];
    const fn = "@paper.fn." + main.id + (program.domains ? "(ptr null)" : "()");
    const wrapper = main.result.kind === "void"
      ? "define i32 @main() {\n  call void " + fn + "\n  ret i32 0\n}"
      : "define i32 @main() {\n  %status = call i32 " + fn + "\n  ret i32 %status\n}";
    return ['target triple = "' + target + '"', ...structs, ...runtime.layouts,
      ...Array.from(this.strings.values(), s => s.definition),
      ...this.declarations, ...runtime.functions, ...functions, wrapper].join("\n\n") + "\n";
  }
}

interface BufferAddress { handle: string; home: string; offset: string; direct: boolean }

class FunctionLLVM {
  private readonly lines: string[] = [];
  private readonly inline = new Map<number, string>();
  private readonly mapped = new Map<number, BufferAddress>();
  private readonly stack: string[] = [];
  private readonly scratchSlots = new Map<string, string>();
  private next = 0;

  constructor(private readonly module: LLVM, private readonly fn: MFunction) {}

  run(): string {
    const params = this.fn.params.map(value => this.typed(value));
    if (this.module.domains) params.unshift("ptr %paper.ambient");
    this.lines.push("define internal " + llvmType(this.fn.result) + " @paper.fn." + this.fn.id + "(" + params.join(", ") + ") {");
    for (const block of this.fn.blocks) {
      this.lines.push("bb" + block.id + ":");
      if (block.id === 0) {
        for (const slot of this.fn.slots) {
          this.emit(this.reg(slot) + " = alloca " + llvmType(slot.type));
          if (managed(slot.type) || slot.type.kind === "manager") this.emit("store ptr null, ptr " + this.reg(slot));
        }
      }
      for (const op of block.ops) this.operation(op);
      const term = block.term!;
      switch (term.kind) {
        case "goto": this.emit("br label %bb" + term.to); break;
        case "branch":
          this.emit("br " + this.typed(term.condition) + ", label %bb" + term.yes + ", label %bb" + term.no);
          break;
        case "return": this.emit("ret " + (term.value ? this.typed(term.value) : "void")); break;
        case "unreachable": this.emit("unreachable"); break;
      }
    }
    this.lines.push("}");
    this.lines.splice(2, 0, ...this.stack);
    return this.lines.join("\n");
  }

  private reg(value: { id: number }): string { return this.inline.get(value.id) ?? "%v" + value.id; }
  private tmp(): string { return "%t" + this.next++; }
  private typed(value: Value): string { return llvmType(value.type) + " " + this.reg(value); }
  private emit(line: string): void { this.lines.push("  " + line); }

  private guard(invalid: string, at: Span, message: string): void {
    const id = this.next++;
    const bad = "fail" + id;
    const good = "ok" + id;
    const str = this.module.string(at.file + ":" + at.line + ":" + at.column + ": runtime error: " + message + "\n");
    this.module.declarations.add("declare i64 @write(i32, ptr, i64)");
    this.module.declarations.add("declare void @exit(i32) noreturn");
    this.emit("br i1 " + invalid + ", label %" + bad + ", label %" + good);
    this.lines.push(bad + ":");
    this.emit("call i64 @write(i32 2, ptr " + str.name + ", i64 " + (str.size - 1) + ")");
    this.emit("call void @exit(i32 1)");
    this.emit("unreachable");
    this.lines.push(good + ":");
  }

  private operation(op: Op): void {
    switch (op.kind) {
      case "lifetime": break;
      case "domain.enter": case "domain.leave": break;
      case "domain.open": {
        const budget = op.budget ? this.reg(op.budget) : "0";
        const policy = op.exportable ? this.reg(op.exportable) : "true";
        this.emit(this.reg(op.out) + " = call ptr @paper_domain_open(i32 " + memoryAbiVersion + ", i32 "
          + managers[op.manager].id + ", i64 " + budget + ", i1 zeroext " + policy + ", ptr " + this.site(op.at) + ")");
        break;
      }
      case "domain.close": {
        const token = this.tmp();
        this.emit(token + " = load ptr, ptr " + this.reg(op.place));
        this.emit("call void @paper_domain_close(ptr " + token + ", ptr " + this.site(op.at) + ")");
        this.emit("store ptr null, ptr " + this.reg(op.place));
        break;
      }
      case "domain.counter":
        this.emit(this.reg(op.out) + " = call i64 @paper_domain_counter(" + this.typed(op.manager) + ", i32 "
          + memoryCounters[op.counter] + ", ptr " + this.site(op.at) + ")");
        break;
      case "domain.check":
        if (this.module.domains) {
          this.emit("call void @paper_domain_require(" + this.typed(op.value) + ", ptr "
            + this.domain(op.expected) + ", ptr " + this.site(op.at) + ")");
        }
        break;
      case "allocate":
        this.allocate(op.out, op.out.type as Managed, op.domain, op.count ?? 0, op.at);
        break;
      case "text": {
        const literal = this.module.string(op.text);
        const length = literal.size - 1;
        this.allocate(op.out, op.out.type as Managed, op.domain, length, op.at);
        if (length) {
          if (this.module.domains) {
            const data = this.bufferAddress(this.reg(op.out), "0");
            this.emit("call void @paper_buffer_write(" + this.bufferArgs(data) + ", ptr " + literal.name
              + ", i64 " + length + ", ptr " + this.site(op.at) + ")");
          } else {
            const bytes = this.buffer(this.reg(op.out));
            this.emit("call void @llvm.memcpy.p0.p0.i64(ptr " + bytes + ", ptr " + literal.name + ", i64 " + length + ", i1 false)");
          }
          this.emit("store i64 " + length + ", ptr " + this.reg(op.out));
        }
        break;
      }
      case "length":
        this.emit(this.reg(op.out) + " = load i64, ptr " + this.reg(op.base));
        break;
      case "push": {
        this.module.memory.useSequence();
        const slot = this.tmp();
        const size = this.module.memory.elementSize(op.value.type);
        if (this.module.domains) {
          this.emit(slot + " = call i64 @paper_sequence_push(" + this.typed(op.base)
            + ", i64 " + size + ", ptr " + this.site(op.at) + ")");
          const offset = this.scale(slot, size);
          this.mappedStore(this.bufferAddress(this.reg(op.base), offset), op.value.type, this.reg(op.value), op.at);
        } else {
          this.emit(slot + " = call ptr @paper.sequence.push(" + this.typed(op.base)
            + ", i64 " + size + ", " + this.allocationMessage(op.at) + ")");
          this.emit("store " + this.typed(op.value) + ", ptr " + slot);
        }
        break;
      }
      case "copy": {
        const destination = this.module.domains
          ? "ptr " + this.domain(op.domain) + ", ptr " + this.site(op.at) : this.allocationMessage(op.at);
        this.emit(this.reg(op.out) + " = call ptr " + this.module.memory.copy(op.out.type as Managed)
          + "(" + this.typed(op.value) + ", " + destination + ")");
        break;
      }
      case "drop": {
        const value = this.tmp();
        this.load(op.place, value, op.at);
        this.store(op.place, "null", op.at);
        this.emit("call void " + this.module.memory.drop(op.place.type as Managed) + "(ptr " + value + ")");
        break;
      }
      case "constant":
        this.inline.set(op.out.id, op.out.type.kind === "float" ? floatConstant(Number(op.value)) : String(op.value));
        break;
      case "zero":
        this.inline.set(op.out.id, "zeroinitializer");
        break;
      case "load":
        this.load(op.from, this.reg(op.out), op.at);
        break;
      case "store": {
        const type = op.value.type;
        if (!this.mapped.has(op.to.id) && (type.kind === "array" || type.kind === "struct") && this.reg(op.value) === "zeroinitializer") {
          this.module.declarations.add("declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)");
          const bytes = "ptrtoint (ptr getelementptr (" + llvmType(type) + ", ptr null, i64 1) to i64)";
          this.emit("call void @llvm.memset.p0.i64(ptr " + this.reg(op.to) + ", i8 0, i64 " + bytes + ", i1 false)");
        } else {
          this.store(op.to, this.reg(op.value), op.at);
        }
        break;
      }
      case "field": {
        const type = op.base.type;
        if (type.kind !== "struct" && type.kind !== "class") throw new Error("expected record MIR base");
        const layout = recordLayout(type);
        const mapped = this.mapped.get(op.base.id);
        if (mapped) {
          const field = "ptrtoint (ptr getelementptr (" + layout + ", ptr null, i32 0, i32 " + op.field + ") to i64)";
          this.mapped.set(op.out.id, { ...mapped, offset: this.sum(mapped.offset, field) });
        } else {
          this.emit(this.reg(op.out) + " = getelementptr " + layout + ", ptr " + this.reg(op.base) + ", i32 0, i32 " + op.field);
        }
        break;
      }
      case "index": {
        const index = this.extend(op.index, 64);
        const invalid = this.tmp();
        const base = this.reg(op.base);
        let length = String(op.length);
        const mapped = this.mapped.get(op.base.id);
        if (op.length === undefined) {
          length = this.tmp();
          this.emit(length + " = load i64, ptr " + base);
        }
        this.emit(invalid + " = icmp uge i64 " + index + ", " + length);
        this.guard(invalid, op.at, "array index out of bounds");
        if (op.length === undefined && this.module.domains) {
          const offset = this.scale(index, this.module.memory.elementSize(op.out.type));
          this.mapped.set(op.out.id, this.bufferAddress(base, offset, op.direct));
        } else if (op.length === undefined) {
          const data = this.buffer(base);
          this.emit(this.reg(op.out) + " = getelementptr " + llvmType(op.out.type) + ", ptr " + data + ", i64 " + index);
        } else if (mapped) {
          const relative = this.scale(index, bytesOf(llvmType(op.out.type)));
          this.mapped.set(op.out.id, { ...mapped, offset: this.sum(mapped.offset, relative) });
        } else {
          this.emit(this.reg(op.out) + " = getelementptr " + llvmType(op.base.type) + ", ptr " + base + ", i64 0, i64 " + index);
        }
        break;
      }
      case "insert":
        this.emit(this.reg(op.out) + " = insertvalue " + this.typed(op.base) + ", " + this.typed(op.value) + ", " + op.index);
        break;
      case "unary":
        if (op.op === "+") {
          this.inline.set(op.out.id, this.reg(op.value));
        } else if (op.op === "!") {
          this.emit(this.reg(op.out) + " = xor " + this.typed(op.value) + ", true");
        } else if (op.value.type.kind === "float") {
          this.emit(this.reg(op.out) + " = fneg " + this.typed(op.value));
        } else {
          this.checkedArithmetic(op.out, "sub", op.value.type as Int, "0", this.reg(op.value), op.at);
        }
        break;
      case "binary": this.binary(op); break;
      case "cast": this.cast(op.out, op.value, op.at); break;
      case "call": this.call(op); break;
    }
  }

  private allocationMessage(at: Span): string {
    const message = this.module.string(at.file + ":" + at.line + ":" + at.column + ": runtime error: allocation failed\n");
    return "ptr " + message.name + ", i64 " + (message.size - 1);
  }

  private site(at: Span): string {
    return this.module.string(at.file + ":" + at.line + ":" + at.column).name;
  }

  private domain(domain: Domain): string {
    if (domain.kind === "ambient") return "%paper.ambient";
    if (domain.kind === "manager") return this.reg(domain.value);
    return this.ownerDomain(this.reg(domain.value));
  }

  private ownerDomain(pointer: string): string {
    const home = this.tmp();
    this.emit(home + " = call ptr @paper_domain_of(ptr " + pointer + ")");
    return home;
  }

  private allocate(out: Value, type: Managed, domain: Domain, capacity: number, at: Span): void {
    const allocator = this.module.memory.allocate(type);
    const size = type.kind === "class"
      ? this.module.memory.classSize(type)
      : this.module.memory.elementSize(type.kind === "string" ? u8 : type.element);
    const count = type.kind === "class" ? 1 : capacity;
    let args: string;
    if (this.module.domains) {
      const capacity = type.kind === "class" ? "" : "i64 " + count + ", ";
      args = "ptr " + this.domain(domain) + ", " + capacity + "i64 " + size + ", ptr " + this.site(at);
    } else {
      args = "i64 " + count + ", i64 " + size + ", " + this.allocationMessage(at);
    }
    this.emit(this.reg(out) + " = call ptr " + allocator + "(" + args + ")");
  }

  private scale(index: string, stride: string): string {
    const offset = this.tmp();
    this.emit(offset + " = mul i64 " + index + ", " + stride);
    return offset;
  }

  private sum(offset: string, relative: string): string {
    const projected = this.tmp();
    this.emit(projected + " = add i64 " + offset + ", " + relative);
    return projected;
  }

  private bufferAddress(base: string, offset: string, direct = false): BufferAddress {
    const slot = this.tmp();
    const handle = this.tmp();
    this.emit(slot + " = getelementptr " + sequenceLayout + ", ptr " + base + ", i32 0, i32 2");
    this.emit(handle + " = load i64, ptr " + slot);
    return { handle, home: this.ownerDomain(base), offset, direct };
  }

  private bufferArgs(address: BufferAddress): string {
    return "i64 " + address.handle + ", ptr " + address.home + ", i64 " + address.offset;
  }

  private scratch(type: Type): string {
    const layout = llvmType(type);
    const existing = this.scratchSlots.get(layout);
    if (existing) return existing;
    const name = this.tmp();
    this.stack.push("  " + name + " = alloca " + layout);
    this.scratchSlots.set(layout, name);
    return name;
  }

  private direct(address: BufferAddress, type: Type, at: Span): string {
    const pointer = this.tmp();
    this.emit(pointer + " = call ptr @paper_buffer_direct(" + this.bufferArgs(address)
      + ", i64 " + bytesOf(llvmType(type)) + ", ptr " + this.site(at) + ")");
    return pointer;
  }

  private load(address: Address, out: string, at: Span): void {
    const type = llvmType(address.type);
    const mapped = this.mapped.get(address.id);
    if (!mapped) {
      this.emit(out + " = load " + type + ", ptr " + this.reg(address));
    } else if (mapped.direct) {
      const pointer = this.direct(mapped, address.type, at);
      this.emit(out + " = load " + type + ", ptr " + pointer + ", align 1");
    } else {
      const scratch = this.scratch(address.type);
      this.emit("call void @paper_buffer_read(" + this.bufferArgs(mapped) + ", ptr " + scratch
        + ", i64 " + bytesOf(type) + ", ptr " + this.site(at) + ")");
      this.emit(out + " = load " + type + ", ptr " + scratch);
    }
  }

  private mappedStore(mapped: BufferAddress, type: Type, value: string, at: Span): void {
    if (mapped.direct) {
      const pointer = this.direct(mapped, type, at);
      this.emit("store " + llvmType(type) + " " + value + ", ptr " + pointer + ", align 1");
    } else {
      const scratch = this.scratch(type);
      this.emit("store " + llvmType(type) + " " + value + ", ptr " + scratch);
      this.emit("call void @paper_buffer_write(" + this.bufferArgs(mapped) + ", ptr " + scratch
        + ", i64 " + bytesOf(llvmType(type)) + ", ptr " + this.site(at) + ")");
    }
  }

  private store(address: Address, value: string, at: Span): void {
    const mapped = this.mapped.get(address.id);
    if (mapped) this.mappedStore(mapped, address.type, value, at);
    else this.emit("store " + llvmType(address.type) + " " + value + ", ptr " + this.reg(address));
  }

  private buffer(base: string): string {
    this.module.memory.useSequence();
    const address = this.tmp();
    const data = this.tmp();
    this.emit(address + " = getelementptr " + sequenceLayout + ", ptr " + base + ", i32 0, i32 2");
    this.emit(data + " = load ptr, ptr " + address);
    return data;
  }

  private extend(value: Value, bits: number): string {
    const type = value.type;
    if (type.kind !== "int") throw new Error("expected an integer MIR operand");
    if (type.bits === bits) return this.reg(value);
    const out = this.tmp();
    this.emit(out + " = " + (type.signed ? "sext " : "zext ") + this.typed(value) + " to i" + bits);
    return out;
  }

  private binary(op: Extract<Op, { kind: "binary" }>): void {
    const type = op.left.type;
    const t = llvmType(type);
    const lhs = this.reg(op.left);
    const rhs = this.reg(op.right);
    const dest = this.reg(op.out);
    const predicate = compare.get(op.op);
    if (predicate) {
      if (type.kind === "float") {
        this.emit(dest + " = fcmp " + predicate[1] + " " + t + " " + lhs + ", " + rhs);
      } else {
        const relational = predicate[0] !== "eq" && predicate[0] !== "ne";
        const prefix = relational ? (type.kind === "int" && type.signed ? "s" : "u") : "";
        this.emit(dest + " = icmp " + prefix + predicate[0] + " " + t + " " + lhs + ", " + rhs);
      }
      return;
    }
    const name = arithmetic.get(op.op)!;
    if (type.kind === "float") {
      this.emit(dest + " = f" + name + " " + t + " " + lhs + ", " + rhs);
      return;
    }
    if (type.kind !== "int") throw new Error("expected numeric MIR operands");
    if (name === "div" || name === "rem") {
      const zero = this.tmp();
      this.emit(zero + " = icmp eq " + t + " " + rhs + ", 0");
      this.guard(zero, op.at, "integer division by zero");
      if (type.signed) {
        const minimum = this.tmp();
        const minusOne = this.tmp();
        const overflow = this.tmp();
        this.emit(minimum + " = icmp eq " + t + " " + lhs + ", " + intRange(type)[0]);
        this.emit(minusOne + " = icmp eq " + t + " " + rhs + ", -1");
        this.emit(overflow + " = and i1 " + minimum + ", " + minusOne);
        this.guard(overflow, op.at, "integer overflow");
      }
      this.emit(dest + " = " + (type.signed ? "s" : "u") + name + " " + t + " " + lhs + ", " + rhs);
    } else {
      this.checkedArithmetic(op.out, name, type, lhs, rhs, op.at);
    }
  }

  private checkedArithmetic(out: Value, op: string, type: Int, lhs: string, rhs: string, at: Span): void {
    const t = llvmType(type);
    const signature = "{ " + t + ", i1 }";
    const intrinsic = "@llvm." + (type.signed ? "s" : "u") + op + ".with.overflow." + t;
    const pair = this.tmp();
    const invalid = this.tmp();
    this.module.declarations.add("declare " + signature + " " + intrinsic + "(" + t + ", " + t + ")");
    this.emit(pair + " = call " + signature + " " + intrinsic + "(" + t + " " + lhs + ", " + t + " " + rhs + ")");
    this.emit(invalid + " = extractvalue " + signature + " " + pair + ", 1");
    this.guard(invalid, at, "integer overflow");
    this.emit(this.reg(out) + " = extractvalue " + signature + " " + pair + ", 0");
  }

  private cast(out: Value, value: Value, at: Span): void {
    const from = value.type;
    const to = out.type;
    const dest = this.reg(out);
    if (from.kind === "int" && to.kind === "int") {
      const [sourceMin, sourceMax] = intRange(from);
      const [targetMin, targetMax] = intRange(to);
      const checks = [["slt", targetMin, sourceMin < targetMin], ["sgt", targetMax, sourceMax > targetMax]] as const;
      if (checks.some(check => check[2])) {
        const wide = this.extend(value, 65);
        for (const [predicate, limit, required] of checks) {
          if (!required) continue;
          const invalid = this.tmp();
          this.emit(invalid + " = icmp " + predicate + " i65 " + wide + ", " + limit);
          this.guard(invalid, at, "integer conversion out of range");
        }
      }
      if (from.bits < to.bits) {
        this.inline.set(out.id, this.extend(value, to.bits));
      } else if (from.bits > to.bits) {
        this.emit(dest + " = trunc " + this.typed(value) + " to " + llvmType(to));
      } else {
        this.inline.set(out.id, this.reg(value));
      }
      return;
    }
    if (to.kind !== "float") throw new Error("expected a floating-point cast destination");
    if (from.kind === "float" && from.bits === to.bits) {
      this.inline.set(out.id, this.reg(value));
      return;
    }
    const inst = from.kind === "int" ? (from.signed ? "sitofp" : "uitofp") : (to.bits === 64 ? "fpext" : "fptrunc");
    this.emit(dest + " = " + inst + " " + this.typed(value) + " to " + llvmType(to));
  }

  private call(op: Extract<Op, { kind: "call" }>): void {
    if (typeof op.callee === "number") {
      const result = op.out ? this.reg(op.out) + " = " : "";
      const type = op.out ? llvmType(op.out.type) : "void";
      const args = op.args.map(arg => this.typed(arg));
      if (this.module.domains) args.unshift("ptr " + this.domain(op.domain));
      this.emit(result + "call " + type + " @paper.fn." + op.callee + "(" + args.join(", ") + ")");
      return;
    }
    const value = op.args[0];
    const type = value.type;
    if (op.callee === "writeByte") {
      this.module.declarations.add("declare i32 @putchar(i32)");
      this.emit("call i32 @putchar(i32 " + this.extend(value, 32) + ")");
      return;
    }
    if (type.kind === "bool") {
      this.module.declarations.add("declare i32 @puts(ptr)");
      const yes = this.module.string("true").name;
      const no = this.module.string("false").name;
      const text = this.tmp();
      this.emit(text + " = select " + this.typed(value) + ", ptr " + yes + ", ptr " + no);
      this.emit("call i32 @puts(ptr " + text + ")");
      return;
    }
    if (type.kind === "string") {
      if (this.module.domains) {
        this.emit("call void @paper_sequence_print(" + this.typed(value) + ", ptr " + this.site(op.at) + ")");
        return;
      }
      this.module.declarations.add("@stdout = external global ptr");
      this.module.declarations.add("declare i64 @fwrite(ptr, i64, i64, ptr)");
      this.module.declarations.add("declare i32 @putchar(i32)");
      const empty = this.module.string("").name;
      const length = this.tmp();
      const zero = this.tmp();
      const stream = this.tmp();
      const bytes = this.buffer(this.reg(value));
      const text = this.tmp();
      this.emit(length + " = load i64, ptr " + this.reg(value));
      this.emit(zero + " = icmp eq i64 " + length + ", 0");
      this.emit(text + " = select i1 " + zero + ", ptr " + empty + ", ptr " + bytes);
      this.emit(stream + " = load ptr, ptr @stdout");
      this.emit("call i64 @fwrite(ptr " + text + ", i64 1, i64 " + length + ", ptr " + stream + ")");
      this.emit("call i32 @putchar(i32 10)");
      return;
    }
    this.module.declarations.add("declare i32 @printf(ptr, ...)");
    if (type.kind === "int") {
      const format = this.module.string(type.signed ? "%lld\n" : "%llu\n").name;
      this.emit("call i32 (ptr, ...) @printf(ptr " + format + ", i64 " + this.extend(value, 64) + ")");
    } else if (type.kind === "float") {
      const format = this.module.string(type.bits === 32 ? "%.9g\n" : "%.17g\n").name;
      let passed = this.reg(value);
      if (type.bits === 32) {
        passed = this.tmp();
        this.emit(passed + " = fpext " + this.typed(value) + " to double");
      }
      this.emit("call i32 (ptr, ...) @printf(ptr " + format + ", double " + passed + ")");
    }
  }
}

export function emitLLVM(program: MProgram): string { return new LLVM(program).module(); }
