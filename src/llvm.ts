import { sharedAbi } from "./synchronization.js";
import { handle, intRange, Int, managed, Managed, shared, temporal, Type, u64, u8 } from "./hir.js";
import { Address, Domain, MFunction, MProgram, Op, Term, Value } from "./mir.js";
import { bytesOf, NativeMemory, recordLayout, sequenceLayout } from "./native-memory.js";
import { managers, memoryAbiVersion, memoryCounters } from "./memory-contract.js";
import { ConsoleStream, jsonShape } from "./stdlib.js";
import { Span } from "./syntax.js";

export const linuxTarget = "x86_64-unknown-linux-gnu";
export const windowsTarget = "x86_64-w64-windows-gnu";
export type Target = typeof linuxTarget | typeof windowsTarget;

function errorWrite(windows: boolean): { declaration: string; args: string; signature: string } {
  return windows
    ? { declaration: "declare void @paper_write_error(ptr, i64)", args: "", signature: "void @paper_write_error" }
    : { declaration: "declare i64 @write(i32, ptr, i64)", args: "i32 2, ", signature: "i64 @write" };
}

function llvmType(type: Type): string {
  switch (type.kind) {
    case "int": return "i" + type.bits;
    case "instant": case "duration": return "i64";
    case "float": return type.bits === 32 ? "float" : "double";
    case "bool": return "i1";
    case "void": return "void";
    case "array": return "[" + type.length + " x " + llvmType(type.element) + "]";
    case "struct": return recordLayout(type);
    case "class": case "dynamic": case "string": case "manager": case "promise": case "channel": case "thread":
    case "mutex": case "rwlock": case "atomic": return "ptr";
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

const asyncDeclarations = [
  "declare ptr @paper_task_start(i64, i64, i64, ptr, ptr, ptr)",
  "declare ptr @paper_task_frame(ptr)",
  "declare void @paper_task_drop(ptr)",
  "declare i32 @paper_task_take(ptr, ptr)",
  "declare i32 @paper_task_run(ptr, ptr, ptr)",
  "declare ptr @paper_channel_new(i64, i64, ptr, ptr)",
  "declare void @paper_channel_retain(ptr)",
  "declare void @paper_channel_release(ptr)",
  "declare void @paper_channel_close(ptr)",
  "declare i32 @paper_channel_send(ptr, ptr)",
  "declare i32 @paper_channel_receive(ptr, ptr, ptr)",
];

const synchronizationDeclarations = [
  "declare ptr @paper_lock_new(i32, i64, ptr, ptr)",
  "declare ptr @paper_lock_acquire(ptr, i32, ptr)",
  "declare void @paper_lock_release(ptr, i32, ptr)",
  "declare ptr @paper_atomic_new(i64, ptr)",
  "declare i64 @paper_atomic_load(ptr)",
  "declare void @paper_atomic_store(ptr, i64)",
  "declare i64 @paper_atomic_swap(ptr, i64)",
  "declare i32 @paper_atomic_compareExchange(ptr, i64, i64)",
  "declare void @paper_shared_retain(ptr)",
  "declare void @paper_shared_release(ptr)",
  "declare ptr @paper_thread_frame_new(i64, ptr)",
  "declare ptr @paper_thread_start(ptr, ptr, i64, ptr)",
  "declare void @paper_thread_join(ptr, ptr, ptr)",
  "declare void @paper_thread_yield()",
];

class LLVM {
  private readonly strings = new Map<string, { name: string; size: number; definition: string }>();
  readonly declarations = new Set<string>();
  readonly memory: NativeMemory;
  private readonly jsonDescriptors = new Map<Type, string>();
  private readonly dropCallbacks = new Map<string, string>();

  constructor(private readonly program: MProgram, private readonly target: Target) {
    this.memory = new NativeMemory(program.structs, llvmType, this.declarations, program.domains, errorWrite(this.windows));
  }

  get windows(): boolean { return this.target === windowsTarget; }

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

  dropCallback(type: Type): string {
    if (!managed(type)) return "null";
    const drop = this.memory.drop(type);
    const cached = this.dropCallbacks.get(drop);
    if (cached) return cached;
    const name = "@paper.async.drop." + this.dropCallbacks.size;
    this.dropCallbacks.set(drop, name);
    return name;
  }

  jsonDescriptor(type: Type): string {
    const cached = this.jsonDescriptors.get(type);
    if (cached) return cached;
    const name = "@paper.json.shape." + this.jsonDescriptors.size;
    this.jsonDescriptors.set(type, name);
    this.declarations.add("%paper.json.shape = type { i32, i32, i64, i64, ptr }");
    let kind: keyof typeof jsonShape;
    let bits = 0;
    let count = 0;
    let stride = "0";
    let data = "null";
    switch (type.kind) {
      case "bool": case "string": kind = type.kind; break;
      case "int":
        kind = type.signed ? "signed" : "unsigned";
        bits = type.bits;
        break;
      case "float":
        kind = "float";
        bits = type.bits;
        break;
      case "class": kind = "value"; break;
      case "array": case "dynamic":
        kind = type.kind;
        count = type.kind === "array" ? type.length : 0;
        stride = type.kind === "array" ? bytesOf(llvmType(type.element)) : this.memory.elementSize(type.element);
        data = this.jsonDescriptor(type.element);
        break;
      case "struct": {
        kind = "record";
        const fields = this.program.structs[type.id].fields;
        count = fields.length;
        if (count) {
          const fieldType = "{ ptr, i64, ptr }";
          data = name + ".fields";
          const entries = fields.map((field, index) => {
            const offset = "ptrtoint (ptr getelementptr (" + llvmType(type) + ", ptr null, i32 0, i32 " + index + ") to i64)";
            return fieldType + " { ptr " + this.string(field.name).name + ", i64 " + offset
              + ", ptr " + this.jsonDescriptor(field.type) + " }";
          });
          this.declarations.add(data + " = private constant [" + count + " x " + fieldType + "] [" + entries.join(", ") + "]");
        }
        break;
      }
      default: throw new Error("unsupported JSON descriptor");
    }
    this.declarations.add(name + " = private constant %paper.json.shape { i32 " + jsonShape[kind]
      + ", i32 " + bits + ", i64 " + count + ", i64 " + stride + ", ptr " + data + " }");
    return name;
  }

  private asyncMain(main: MFunction, fn: string): string {
    const site = this.string(main.at.file + ":" + main.at.line + ":" + main.at.column).name;
    const returnsInt = main.result.kind !== "void";
    return ["define i32 @main() {",
      "  %root = call ptr " + fn,
      ...(returnsInt ? ["  %result = alloca i32", "  store i32 0, ptr %result"] : []),
      "  %run = call i32 @paper_task_run(ptr %root, ptr " + (returnsInt ? "%result" : "null") + ", ptr " + site + ")",
      ...(returnsInt ? ["  %value = load i32, ptr %result", "  %ok = icmp eq i32 %run, 0",
        "  %exit = select i1 %ok, i32 %value, i32 %run"] : []),
      "  ret i32 " + (returnsInt ? "%exit" : "%run"), "}"].join("\n");
  }

  private threadFunctions(fn: MFunction): string {
    const frame = "%paper.thread.frame." + fn.id;
    const start = "@paper.thread.start." + fn.id;
    const step = "@paper.thread.run." + fn.id;
    const voidResult = fn.result.kind === "void";
    const result = voidResult ? "i8" : llvmType(fn.result);
    const parameters = fn.params.map(arg => llvmType(arg.type));
    const signature = parameters.map((type, index) => type + " %arg" + index);
    const startLines = [
      frame + " = type { " + [result, ...parameters].join(", ") + " }",
      "define internal ptr " + start + "(ptr %site" + (signature.length ? ", " + signature.join(", ") : "") + ") {",
      "  %frame = call ptr @paper_thread_frame_new(i64 " + bytesOf(frame) + ", ptr %site)",
    ];
    const stepLines = ["define internal void " + step + "(ptr %frame) {"];
    fn.params.forEach((value, index) => {
      const field = "  %slot" + index + " = getelementptr " + frame + ", ptr %frame, i32 0, i32 " + (index + 1);
      const arg = "%arg" + index;
      if (shared(value.type)) startLines.push("  call void @paper_shared_retain(ptr " + arg + ")");
      startLines.push(field, "  store " + signature[index] + ", ptr %slot" + index);
      stepLines.push(field, "  " + arg + " = load " + parameters[index] + ", ptr %slot" + index);
    });
    startLines.push("  %thread = call ptr @paper_thread_start(ptr %frame, ptr " + step + ", i64 "
        + (voidResult ? "0" : bytesOf(result)) + ", ptr %site)",
      "  ret ptr %thread", "}");
    const args = this.domains ? ["ptr null", ...signature] : signature;
    stepLines.push("  " + (voidResult ? "call void" : "%result = call " + result)
      + " @paper.fn." + fn.id + "(" + args.join(", ") + ")");
    if (!voidResult) stepLines.push("  store " + result + " %result, ptr %frame");
    fn.params.forEach((value, index) => {
      if (shared(value.type)) stepLines.push("  call void @paper_shared_release(ptr %arg" + index + ")");
    });
    stepLines.push("  ret void", "}");
    return [...startLines, "", ...stepLines].join("\n");
  }

  module(): string {
    const program = this.program;
    const structs = program.structs.map(record =>
      recordLayout(record.type) + " = type { " + record.fields.map(field => llvmType(field.type)).join(", ") + " }");
    const functions = program.functions.map(fn => new FunctionLLVM(this, fn).run());
    const threads = program.functions.filter(fn => fn.thread).map(fn => this.threadFunctions(fn));
    const runtime = this.memory.definitions();
    const main = program.functions[program.entry];
    const fn = "@paper.fn." + main.id + (program.domains ? "(ptr null)" : "()");
    const wrapper = main.async ? this.asyncMain(main, fn) : main.result.kind === "void"
      ? "define i32 @main() {\n  call void " + fn + "\n  ret i32 0\n}"
      : "define i32 @main() {\n  %status = call i32 " + fn + "\n  ret i32 %status\n}";
    return ['target triple = "' + this.target + '"', ...structs, ...runtime.layouts,
      ...Array.from(this.strings.values(), s => s.definition),
      ...(program.async ? asyncDeclarations : []), ...(program.synchronization ? synchronizationDeclarations : []),
      ...this.declarations, ...runtime.functions,
      ...Array.from(this.dropCallbacks, ([drop, name]) =>
        "define internal void " + name + "(ptr %slot) {\n  %value = load ptr, ptr %slot\n"
        + "  store ptr null, ptr %slot\n  call void " + drop + "(ptr %value)\n  ret void\n}"),
      ...functions, ...threads, wrapper].join("\n\n") + "\n";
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
    const name = "@paper.fn." + this.fn.id;
    if (this.fn.async) {
      this.lines.push("define internal i32 " + name + ".step(ptr %frame, i32 %cancel) {", "entry:");
      this.dispatch();
    } else {
      this.lines.push("define internal " + llvmType(this.fn.result) + " " + name + "(" + params.join(", ") + ") {");
    }
    for (const block of this.fn.blocks) {
      this.lines.push("bb" + block.id + ":");
      if (block.id === 0 && !this.fn.async) {
        for (const slot of this.fn.slots) {
          this.emit(this.reg(slot) + " = alloca " + llvmType(slot.type));
          if (managed(slot.type) || slot.type.kind === "manager" || handle(slot.type)) {
            this.emit("store ptr null, ptr " + this.reg(slot));
          }
        }
      }
      for (const op of block.ops) this.operation(op);
      this.terminate(block.term!);
    }
    this.lines.push("}");
    this.lines.splice(2, 0, ...this.stack);
    const body = this.lines.join("\n");
    return this.fn.async ? this.constructorIR(name, params) + "\n\n" + body : body;
  }

  private get frameType(): string { return "%paper.frame." + this.fn.id; }

  private field(index: number, base = "%frame"): string {
    return "getelementptr " + this.frameType + ", ptr " + base + ", i32 0, i32 " + index;
  }

  private constructorIR(name: string, params: string[]): string {
    const result = this.fn.result.kind === "void" ? "i8" : llvmType(this.fn.result);
    const fields = ["i32", result, ...this.fn.slots.map(slot => llvmType(slot.type))];
    const offset = "ptrtoint (ptr getelementptr (" + this.frameType + ", ptr null, i32 0, i32 1) to i64)";
    const size = this.fn.result.kind === "void" ? "0" : bytesOf(result);
    const drop = this.module.dropCallback(this.fn.result);
    const lines = [
      this.frameType + " = type { " + fields.join(", ") + " }",
      "define internal ptr " + name + "(" + params.join(", ") + ") {",
      "  %task = call ptr @paper_task_start(i64 " + bytesOf(this.frameType) + ", i64 " + offset
        + ", i64 " + size + ", ptr " + name + ".step, ptr " + drop + ", ptr " + this.site(this.fn.at) + ")",
      "  %frame = call ptr @paper_task_frame(ptr %task)",
    ];
    // Parameter slots are the first frame slots, in declaration order.
    this.fn.params.forEach((value, index) => {
      if (value.type.kind === "channel") lines.push("  call void @paper_channel_retain(" + this.typed(value) + ")");
      if (shared(value.type)) lines.push("  call void @paper_shared_retain(" + this.typed(value) + ")");
      lines.push("  %param" + index + " = " + this.field(index + 2),
        "  store " + this.typed(value) + ", ptr %param" + index);
    });
    lines.push("  ret ptr %task", "}");
    return lines.join("\n");
  }

  private dispatch(): void {
    this.emit("%state = " + this.field(0));
    this.emit("%result = " + this.field(1));
    this.fn.slots.forEach((slot, index) => this.emit(this.reg(slot) + " = " + this.field(index + 2)));
    this.emit("%pc = load i32, ptr %state");
    this.emit("%stopping = icmp ne i32 %cancel, 0");
    this.emit("br i1 %stopping, label %cancel.dispatch, label %resume.dispatch");
    const suspension = this.fn.blocks.flatMap(block => block.term?.kind === "suspend" ? [block.term] : []);
    this.lines.push("resume.dispatch:");
    this.emit("switch i32 %pc, label %invalid [i32 0, label %bb0");
    for (const term of suspension) {
      this.emit("  i32 " + term.resume + ", label %bb" + (term.operation === "yield" ? term.ready : term.resume));
    }
    this.emit("]");
    this.lines.push("cancel.dispatch:");
    this.emit("switch i32 %pc, label %invalid [i32 0, label %bb" + this.fn.cancelStart);
    for (const term of suspension) this.emit("  i32 " + term.resume + ", label %bb" + term.cancel);
    this.emit("]");
    this.lines.push("invalid:");
    this.emit("unreachable");
  }

  private terminate(term: Term): void {
    switch (term.kind) {
      case "goto": this.emit("br label %bb" + term.to); break;
      case "branch":
        this.emit("br " + this.typed(term.condition) + ", label %bb" + term.yes + ", label %bb" + term.no);
        break;
      case "return":
        if (this.fn.async) {
          if (term.value) this.emit("store " + this.typed(term.value) + ", ptr %result");
          this.emit("ret i32 1");
        } else {
          this.emit("ret " + (term.value ? this.typed(term.value) : "void"));
        }
        break;
      case "unreachable": this.emit("unreachable"); break;
      case "cancelled": this.emit("ret i32 1"); break;
      case "suspend": this.suspend(term); break;
    }
  }

  private suspend(term: Extract<Term, { kind: "suspend" }>): void {
    this.emit("store i32 " + term.resume + ", ptr %state");
    if (term.operation === "yield") {
      this.emit("ret i32 2");
      return;
    }
    const status = this.tmp();
    const result = term.result ? this.reg(term.result) : "null";
    if (term.operation === "task") {
      this.emit(status + " = call i32 @paper_task_take(ptr " + this.reg(term.handle!) + ", ptr " + result + ")");
    } else {
      const channel = this.tmp();
      this.emit(channel + " = load ptr, ptr " + this.reg(term.handle!));
      if (term.operation === "send") {
        this.emit(status + " = call i32 @paper_channel_send(ptr " + channel + ", ptr " + this.reg(term.message!) + ")");
        const sent = this.tmp();
        this.emit(sent + " = icmp eq i32 " + status + ", 1");
        this.emit("store i1 " + sent + ", ptr " + result);
      } else {
        this.emit(status + " = call i32 @paper_channel_receive(ptr " + channel + ", ptr " + result
          + ", ptr " + this.site(term.at) + ")");
      }
    }
    const ready = this.tmp();
    this.emit(ready + " = icmp ne i32 " + status + ", 0");
    this.emit("br i1 " + ready + ", label %bb" + term.ready + ", label %pending" + term.resume);
    this.lines.push("pending" + term.resume + ":");
    this.emit("ret i32 0");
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
    const write = errorWrite(this.module.windows);
    this.module.declarations.add(write.declaration);
    this.module.declarations.add("declare void @exit(i32) noreturn");
    this.emit("br i1 " + invalid + ", label %" + bad + ", label %" + good);
    this.lines.push(bad + ":");
    this.emit("call " + write.signature + "(" + write.args + "ptr " + str.name + ", i64 " + (str.size - 1) + ")");
    this.emit("call void @exit(i32 1)");
    this.emit("unreachable");
    this.lines.push(good + ":");
  }

  private operation(op: Op): void {
    switch (op.kind) {
      case "lifetime": break;
      case "lock.acquire":
        this.emit(this.reg(op.out) + " = call ptr @paper_lock_acquire(" + this.typed(op.lock)
          + ", i32 " + Number(op.read) + ", ptr " + this.site(op.at) + ")");
        break;
      case "lock.release":
        this.emit("call void @paper_lock_release(" + this.typed(op.lock)
          + ", i32 " + Number(op.read) + ", ptr " + this.site(op.at) + ")");
        break;
      case "shared.new": {
        if (op.sharedKind === "atomic") {
          const loaded = this.tmp();
          this.load(op.initial, loaded, op.at);
          const initial = this.atomicBits(loaded, op.initial.type);
          this.emit(this.reg(op.out) + " = call ptr @paper_atomic_new(i64 " + initial + ", ptr " + this.site(op.at) + ")");
        } else {
          this.emit(this.reg(op.out) + " = call ptr @paper_lock_new(i32 " + sharedAbi[op.sharedKind]
            + ", i64 " + bytesOf(llvmType(op.initial.type)) + ", ptr " + this.reg(op.initial) + ", ptr " + this.site(op.at) + ")");
        }
        break;
      }
      case "shared.drop": {
        const value = this.tmp();
        this.load(op.place, value, op.at);
        this.store(op.place, "null", op.at);
        this.emit("call void @paper_shared_release(ptr " + value + ")");
        break;
      }
      case "atomic": this.atomic(op); break;
      case "thread.start": {
        const args = ["ptr " + this.site(op.at), ...op.args.map(arg => this.typed(arg))];
        this.emit(this.reg(op.out) + " = call ptr @paper.thread.start." + op.callee + "(" + args.join(", ") + ")");
        break;
      }
      case "thread.join":
        this.emit("call void @paper_thread_join(" + this.typed(op.handle) + ", ptr "
          + (op.result ? this.reg(op.result) : "null") + ", ptr " + this.site(op.at) + ")");
        break;
      case "thread.yield": this.emit("call void @paper_thread_yield()"); break;
      case "channel.new":
        this.emit(this.reg(op.out) + " = call ptr @paper_channel_new(" + this.typed(op.capacity) + ", i64 "
          + bytesOf(llvmType(op.element)) + ", ptr " + this.module.dropCallback(op.element)
          + ", ptr " + this.site(op.at) + ")");
        break;
      case "channel.close":
        this.emit("call void @paper_channel_close(" + this.typed(op.channel) + ")");
        break;
      case "channel.release": {
        const channel = this.tmp();
        this.load(op.place, channel, op.at);
        this.store(op.place, "null", op.at);
        this.emit("call void @paper_channel_release(ptr " + channel + ")");
        break;
      }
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
        switch (op.place.type.kind) {
          case "promise": this.emit("call void @paper_task_drop(ptr " + value + ")"); break;
          case "thread":
            this.emit("call void @paper_thread_join(ptr " + value + ", ptr null, ptr " + this.site(op.at) + ")");
            break;
          default:
            this.emit("call void " + this.module.memory.drop(op.place.type as Managed) + "(ptr " + value + ")");
        }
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
      case "math": this.math(op); break;
      case "json": this.json(op); break;
      case "json.stringify":
        this.module.declarations.add("declare ptr @paper_json_stringify(ptr, ptr, ptr, ptr)");
        this.emit(this.reg(op.out) + " = call ptr @paper_json_stringify(ptr " + this.reg(op.input) + ", ptr "
          + this.module.jsonDescriptor(op.input.type) + ", ptr " + this.domain(op.domain) + ", ptr " + this.site(op.at) + ")");
        break;
      case "time.now":
        this.module.declarations.add("declare i64 @paper_monotonic_now(ptr)");
        this.emit(this.reg(op.out) + " = call i64 @paper_monotonic_now(ptr " + this.site(op.at) + ")");
        break;
      case "foreign": this.foreign(op); break;
      case "console": this.console(op.stream, op.args, op.at); break;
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
    if (domain.kind === "ambient") return this.fn.async ? "null" : "%paper.ambient";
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
    const type = temporal(op.left.type) ? u64 : op.left.type;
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
    if (op.callee === "writeByte") {
      this.module.declarations.add("declare i32 @putchar(i32)");
      this.emit("call i32 @putchar(i32 " + this.extend(op.args[0], 32) + ")");
      return;
    }
    if (this.module.domains && op.args[0].type.kind === "string") {
      this.emit("call void @paper_sequence_print(" + this.typed(op.args[0]) + ", ptr " + this.site(op.at) + ")");
      return;
    }
    this.console("stdout", op.args, op.at);
  }

  private atomicBits(value: string, type: Type): string {
    if (llvmType(type) === "i64") return value;
    const wide = this.tmp();
    this.emit(wide + " = zext " + llvmType(type) + " " + value + " to i64");
    return wide;
  }

  private atomic(op: Extract<Op, { kind: "atomic" }>): void {
    const args = [this.typed(op.object), ...op.args.map(arg => "i64 " + this.atomicBits(this.reg(arg), arg.type))];
    const fn = "@paper_atomic_" + op.operation + "(" + args.join(", ") + ")";
    if (op.operation === "store") {
      this.emit("call void " + fn);
      return;
    }
    const wide = this.tmp();
    const out = op.out!;
    if (op.operation === "compareExchange") {
      this.emit(wide + " = call i32 " + fn);
      this.emit(this.reg(out) + " = icmp ne i32 " + wide + ", 0");
    } else if (llvmType(out.type) === "i64") {
      this.emit(this.reg(out) + " = call i64 " + fn);
    } else {
      this.emit(wide + " = call i64 " + fn);
      this.emit(this.reg(out) + " = trunc i64 " + wide + " to " + llvmType(out.type));
    }
  }

  private json(op: Extract<Op, { kind: "json" }>): void {
    const method = op.method.replace(/[A-Z]/g, c => "_" + c.toLowerCase());
    const name = "@paper_json_" + method;
    const args = op.args.map(arg => this.typed(arg));
    const parameterTypes = op.args.map(arg => llvmType(arg.type));
    if (managed(op.out.type)) {
      args.push("ptr " + this.domain(op.domain));
      parameterTypes.push("ptr");
    }
    args.push("ptr " + this.site(op.at));
    parameterTypes.push("ptr");
    const isBool = op.out.type.kind === "bool";
    const type = isBool ? "i32" : llvmType(op.out.type);
    const out = isBool ? this.tmp() : this.reg(op.out);
    this.module.declarations.add("declare " + type + " " + name + "(" + parameterTypes.join(", ") + ")");
    this.emit(out + " = call " + type + " " + name + "(" + args.join(", ") + ")");
    if (isBool) this.emit(this.reg(op.out) + " = icmp ne i32 " + out + ", 0");
  }

  private math(op: Extract<Op, { kind: "math" }>): void {
    if (op.symbol === "paper.math.round") {
      // Floor plus a half-step implements ties toward +infinity, even just below 0.5.
      const base = this.tmp();
      const fraction = this.tmp();
      const up = this.tmp();
      const next = this.tmp();
      const rounded = this.tmp();
      const input = this.typed(op.args[0]);
      this.module.declarations.add("declare double @llvm.floor.f64(double)");
      this.module.declarations.add("declare double @llvm.copysign.f64(double, double)");
      this.emit(base + " = call double @llvm.floor.f64(" + input + ")");
      this.emit(fraction + " = fsub " + input + ", " + base);
      this.emit(up + " = fcmp oge double " + fraction + ", 5.000000e-01");
      this.emit(next + " = fadd double " + base + ", 1.000000e+00");
      this.emit(rounded + " = select i1 " + up + ", double " + next + ", double " + base);
      this.emit(this.reg(op.out) + " = call double @llvm.copysign.f64(double " + rounded + ", " + input + ")");
      return;
    }
    this.module.declarations.add("declare double @" + op.symbol + "(" + op.args.map(() => "double").join(", ") + ")");
    this.emit(this.reg(op.out) + " = call double @" + op.symbol + "(" + op.args.map(arg => this.typed(arg)).join(", ") + ")");
  }

  private cExtension(type: Type): string {
    if (type.kind === "bool") return "zeroext ";
    if (!this.module.windows && type.kind === "int" && type.bits < 32) return type.signed ? "signext " : "zeroext ";
    return "";
  }

  private foreign(op: Extract<Op, { kind: "foreign" }>): void {
    const { binding, at } = op;
    const cache = "@paper.extern." + binding.id;
    this.module.declarations.add(cache + " = internal global ptr null, align 8");
    this.module.declarations.add("declare ptr @paper_foreign_symbol(ptr, ptr, ptr, ptr)");
    const pointer = this.tmp();
    this.emit(pointer + " = call ptr @paper_foreign_symbol(ptr " + cache
      + ", ptr " + this.module.string(binding.library).name + ", ptr " + this.module.string(binding.symbol).name
      + ", ptr " + this.site(at) + ")");
    const args = op.args.map(arg => llvmType(arg.type) + " " + this.cExtension(arg.type) + this.reg(arg));
    const result = op.out ? this.reg(op.out) + " = " : "";
    this.emit(result + "call " + this.cExtension(binding.result) + llvmType(binding.result)
      + " " + pointer + "(" + args.join(", ") + ")");
  }

  private console(stream: ConsoleStream, args: Value[], at: Span): void {
    const file = this.tmp();
    if (this.module.windows) {
      this.module.declarations.add("declare ptr @paper_console_stream(i32)");
      this.emit(file + " = call ptr @paper_console_stream(i32 " + (stream === "stderr" ? 1 : 0) + ")");
    } else {
      this.module.declarations.add("@" + stream + " = external global ptr");
      this.emit(file + " = load ptr, ptr @" + stream);
    }
    this.module.declarations.add("declare i32 @fputc(i32, ptr)");
    args.forEach((value, index) => {
      if (index) this.emit("call i32 @fputc(i32 32, ptr " + file + ")");
      this.printValue(file, value, at);
    });
    this.emit("call i32 @fputc(i32 10, ptr " + file + ")");
  }

  private printValue(stream: string, value: Value, at: Span): void {
    const type = value.type;
    if (type.kind === "bool") {
      this.module.declarations.add("declare i32 @fputs(ptr, ptr)");
      const yes = this.module.string("true").name;
      const no = this.module.string("false").name;
      const text = this.tmp();
      this.emit(text + " = select " + this.typed(value) + ", ptr " + yes + ", ptr " + no);
      this.emit("call i32 @fputs(ptr " + text + ", ptr " + stream + ")");
      return;
    }
    if (type.kind === "string") {
      if (this.module.domains) {
        this.module.declarations.add("declare void @paper_sequence_write(ptr, ptr, ptr)");
        this.emit("call void @paper_sequence_write(" + this.typed(value) + ", ptr " + stream + ", ptr " + this.site(at) + ")");
        return;
      }
      this.module.declarations.add("declare i64 @fwrite(ptr, i64, i64, ptr)");
      const empty = this.module.string("").name;
      const length = this.tmp();
      const zero = this.tmp();
      const bytes = this.buffer(this.reg(value));
      const text = this.tmp();
      this.emit(length + " = load i64, ptr " + this.reg(value));
      this.emit(zero + " = icmp eq i64 " + length + ", 0");
      this.emit(text + " = select i1 " + zero + ", ptr " + empty + ", ptr " + bytes);
      this.emit("call i64 @fwrite(ptr " + text + ", i64 1, i64 " + length + ", ptr " + stream + ")");
      return;
    }
    this.module.declarations.add("declare i32 @fprintf(ptr, ptr, ...)");
    if (type.kind === "int") {
      const format = this.module.string(type.signed ? "%lld" : "%llu").name;
      this.emit("call i32 (ptr, ptr, ...) @fprintf(ptr " + stream + ", ptr " + format + ", i64 " + this.extend(value, 64) + ")");
    } else if (type.kind === "float") {
      const format = this.module.string(type.bits === 32 ? "%.9g" : "%.17g").name;
      let passed = this.reg(value);
      if (type.bits === 32) {
        passed = this.tmp();
        this.emit(passed + " = fpext " + this.typed(value) + " to double");
      }
      this.emit("call i32 (ptr, ptr, ...) @fprintf(ptr " + stream + ", ptr " + format + ", double " + passed + ")");
    }
  }
}

export function emitLLVM(program: MProgram, target: Target = linuxTarget): string { return new LLVM(program, target).module(); }
