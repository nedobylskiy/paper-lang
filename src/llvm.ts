import { intRange, Int, Type } from "./hir.js";
import { MFunction, MProgram, Op, Value } from "./mir.js";
import { Span } from "./syntax.js";

export const target = "x86_64-unknown-linux-gnu";

function llvmType(type: Type): string {
  switch (type.kind) {
    case "int": return "i" + type.bits;
    case "float": return type.bits === 32 ? "float" : "double";
    case "bool": return "i1";
    case "void": return "void";
    case "array": return "[" + type.length + " x " + llvmType(type.element) + "]";
    case "struct": return "%paper.struct." + type.id;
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

  module(program: MProgram): string {
    const structs = program.structs.map(record =>
      llvmType(record.type) + " = type { " + record.fields.map(field => llvmType(field.type)).join(", ") + " }");
    const functions = program.functions.map(fn => new FunctionLLVM(this, fn).run());
    const main = program.functions[program.entry];
    const fn = "@paper.fn." + main.id + "()";
    const wrapper = main.result.kind === "void"
      ? "define i32 @main() {\n  call void " + fn + "\n  ret i32 0\n}"
      : "define i32 @main() {\n  %status = call i32 " + fn + "\n  ret i32 %status\n}";
    return ['target triple = "' + target + '"', ...structs, ...Array.from(this.strings.values(), s => s.definition),
      ...this.declarations, ...functions, wrapper].join("\n\n") + "\n";
  }
}

class FunctionLLVM {
  private readonly lines: string[] = [];
  private readonly inline = new Map<number, string>();
  private next = 0;

  constructor(private readonly module: LLVM, private readonly fn: MFunction) {}

  run(): string {
    const params = this.fn.params.map(value => this.typed(value)).join(", ");
    this.lines.push("define internal " + llvmType(this.fn.result) + " @paper.fn." + this.fn.id + "(" + params + ") {");
    for (const block of this.fn.blocks) {
      this.lines.push("bb" + block.id + ":");
      if (block.id === 0) {
        for (const slot of this.fn.slots) this.emit(this.reg(slot) + " = alloca " + llvmType(slot.type));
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
      case "constant":
        this.inline.set(op.out.id, op.out.type.kind === "float" ? floatConstant(Number(op.value)) : String(op.value));
        break;
      case "zero":
        this.inline.set(op.out.id, "zeroinitializer");
        break;
      case "load":
        this.emit(this.reg(op.out) + " = load " + llvmType(op.out.type) + ", ptr " + this.reg(op.from));
        break;
      case "store": {
        const type = op.value.type;
        if ((type.kind === "array" || type.kind === "struct") && this.reg(op.value) === "zeroinitializer") {
          this.module.declarations.add("declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)");
          const bytes = "ptrtoint (ptr getelementptr (" + llvmType(type) + ", ptr null, i64 1) to i64)";
          this.emit("call void @llvm.memset.p0.i64(ptr " + this.reg(op.to) + ", i8 0, i64 " + bytes + ", i1 false)");
        } else {
          this.emit("store " + this.typed(op.value) + ", ptr " + this.reg(op.to));
        }
        break;
      }
      case "field":
        this.emit(this.reg(op.out) + " = getelementptr " + llvmType(op.base.type) + ", ptr " + this.reg(op.base)
          + ", i32 0, i32 " + op.field);
        break;
      case "index": {
        const index = this.extend(op.index, 64);
        const invalid = this.tmp();
        this.emit(invalid + " = icmp uge i64 " + index + ", " + op.length);
        this.guard(invalid, op.at, "array index out of bounds");
        this.emit(this.reg(op.out) + " = getelementptr " + llvmType(op.base.type) + ", ptr " + this.reg(op.base)
          + ", i64 0, i64 " + index);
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
      this.emit(result + "call " + type + " @paper.fn." + op.callee + "(" + op.args.map(arg => this.typed(arg)).join(", ") + ")");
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

export function emitLLVM(program: MProgram): string { return new LLVM().module(program); }
