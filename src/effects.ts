import { managed, Type } from "./hir.js";
import type { Domain, MFunction, MProgram, Op } from "./mir.js";
import { activeBlocks } from "./ownership.js";
import { PaperError } from "./syntax.js";

interface Dependency { callee: number; domain: string }
interface Summary { direct: Set<string>; calls: Dependency[] }

// Contracts for the legacy output intrinsics.
const nativeContracts = { print: ["io"], writeByte: ["io"] } as const;

function context(domain: Domain): string {
  return domain.kind === "manager" ? "selected" : domain.kind;
}

function destructors(program: MProgram, type: Type, calls: Dependency[]): void {
  if (type.kind === "class") {
    const record = program.structs[type.id];
    if (record.drop !== undefined) calls.push({ callee: record.drop, domain: "owner" });
    for (const field of record.fields) destructors(program, field.type, calls);
  } else if (type.kind === "dynamic" || type.kind === "channel" || type.kind === "promise") {
    destructors(program, type.element, calls);
  }
}

function collect(program: MProgram, fn: MFunction): Summary {
  const direct = new Set<string>();
  const calls: Dependency[] = [];
  if (fn.async) direct.add("async");
  if (fn.local) direct.add("local");

  const memory = (operation: "read" | "write" | "allocate", domain: string) => {
    direct.add("memory." + operation + "(" + domain + ")");
  };
  const drop = (type: Type) => {
    if (managed(type)) memory("write", "owner");
    if (type.kind === "promise") direct.add("async");
    if (type.kind === "channel") direct.add("channel");
    if (type.kind === "thread") direct.add("thread");
    destructors(program, type, calls);
  };

  function operation(op: Op): void {
    switch (op.kind) {
      case "lifetime":
        if (op.action === "access" || op.action === "begin") {
          const domain = op.root.domain;
          const access = typeof op.mode === "string" ? op.mode :
            (program.functions[op.mode.callee].exclusive.includes(op.mode.parameter) ? "write" : "read");
          memory(access, typeof domain === "number" ? "selected" : domain ?? "owner");
        }
        break;
      case "allocate": case "text": case "copy":
        memory("allocate", context(op.domain));
        if (op.kind === "copy") memory("read", "owner");
        break;
      case "push": memory("write", "owner"); break;
      case "length": memory("read", "owner"); break;
      case "index":
        if (op.length === undefined) memory("read", "owner");
        break;
      case "domain.open":
        memory("allocate", "selected");
        if (op.manager === "TieredMemory") direct.add("io");
        break;
      case "domain.counter": memory("read", "selected"); break;
      case "domain.close": memory("write", "selected"); break;
      case "drop": case "channel.release": drop(op.place.type); break;
      case "channel.new": case "channel.close": direct.add("channel"); break;
      case "lock.acquire": case "lock.release": case "shared.new": case "shared.drop": case "atomic":
        direct.add("sync");
        break;
      case "thread.start":
        calls.push({ callee: op.callee, domain: "ambient" });
        direct.add("thread");
        break;
      case "thread.join": case "thread.yield": direct.add("thread"); break;
      case "json": case "json.stringify":
        if (managed(op.out.type)) memory("allocate", context(op.domain));
        if (op.kind === "json" || managed(op.input.type)) memory("read", "owner");
        break;
      case "time.now": direct.add("time"); break;
      case "console": direct.add("io"); break;
      case "foreign":
        direct.add("unsafe");
        direct.add("io");
        break;
      case "call":
        if (typeof op.callee === "number") calls.push({ callee: op.callee, domain: context(op.domain) });
        else for (const effect of nativeContracts[op.callee]) direct.add(effect);
        break;
    }
  }

  for (const id of activeBlocks(fn)) {
    const block = fn.blocks[id];
    for (const op of block.ops) operation(op);
    if (block.term?.kind === "suspend") {
      const term = block.term;
      if (term.operation === "receive" || term.operation === "send") direct.add("channel");
      if (term.message) drop(term.message.type);
      for (const op of fn.blocks[term.cancel].ops) operation(op);
    }
  }
  if (fn.cancelStart !== undefined) {
    for (const op of fn.blocks[fn.cancelStart].ops) operation(op);
  }
  if (fn.async) drop(fn.result);
  return { direct, calls };
}

export function inferEffects(program: MProgram): void {
  const summaries = program.functions.map(fn => collect(program, fn));
  const pending = new Set(program.functions.map(fn => fn.id));
  const callers = program.functions.map(() => new Set<number>());
  for (const fn of program.functions) {
    for (const dependency of summaries[fn.id].calls) callers[dependency.callee].add(fn.id);
  }

  for (const id of pending) {
    pending.delete(id);
    const { direct, calls } = summaries[id];
    const previous = direct.size;
    for (const { callee, domain } of calls) {
      for (const effect of summaries[callee].direct) {
        direct.add(effect.endsWith("(ambient)") ? effect.replace("(ambient)", "(" + domain + ")") : effect);
      }
    }
    if (direct.size !== previous) {
      for (const caller of callers[id]) pending.add(caller);
    }
  }

  for (const fn of program.functions) {
    fn.effects = [...summaries[fn.id].direct].sort();
    if (fn.thread) {
      const incompatible = fn.effects.filter(effect =>
        effect === "async" || effect === "local" || effect === "channel" || effect.startsWith("memory."));
      if (incompatible.length) throw new PaperError(fn.at, "thread function '" + fn.name
        + "' uses thread-local effects: " + incompatible.join(", "));
    }
    if (fn.pure && fn.effects.length) {
      throw new PaperError(fn.at, "pure function '" + fn.name + "' has effects: " + fn.effects.join(", "));
    }
  }
}
