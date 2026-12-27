import type { AccessMode, BasicBlock, MFunction, MProgram, Op, Term } from "./mir.js";
import { PaperError, Span } from "./syntax.js";

type Event = Extract<Op, { kind: "lifetime" }>;
type Loan = Extract<Event, { action: "begin" }>;

function events(block: BasicBlock): Event[] {
  return block.ops.filter((op): op is Event => op.kind === "lifetime");
}

function successors(term: Term): number[] {
  if (term.kind === "goto") return [term.to];
  if (term.kind === "branch") return [term.yes, term.no];
  if (term.kind === "suspend") return [term.ready];
  return [];
}

function sameSet(a: Set<number>, b: Set<number>): boolean {
  return a.size === b.size && [...a].every(value => b.has(value));
}

function writes(mode: AccessMode, program: MProgram): boolean {
  if (typeof mode === "string") return mode === "write";
  return program.functions[mode.callee].exclusive.includes(mode.parameter);
}

export function activeBlocks(fn: MFunction): Set<number> {
  const reachable = new Set([0]);
  for (const id of reachable) {
    for (const target of successors(fn.blocks[id].term!)) reachable.add(target);
  }
  return reachable;
}

function inferAccess(program: MProgram, reachable: Set<number>[]): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of program.functions) {
      for (const id of reachable[fn.id]) {
        for (const event of events(fn.blocks[id])) {
          if (event.action !== "access" && event.action !== "begin") continue;
          const root = event.root.root;
          if (fn.parameters[root]?.storage !== "parameter" || fn.exclusive.includes(root)) continue;
          if (writes(event.mode, program)) {
            fn.exclusive.push(root);
            changed = true;
          }
        }
      }
    }
  }
  for (const fn of program.functions) fn.exclusive.sort((a, b) => a - b);
}

function checkInitialization(fn: MFunction, reachable: Set<number>): void {
  const incoming = new Map<number, Set<number>>([[0, new Set()]]);
  const pending = new Set([0]);
  for (const id of pending) {
    pending.delete(id);
    const initialized = new Set(incoming.get(id));
    for (const event of events(fn.blocks[id])) {
      if (event.action === "initialize") initialized.add(event.local.id);
      if (event.action === "forget") initialized.delete(event.local.id);
    }
    for (const target of successors(fn.blocks[id].term!)) {
      const current = incoming.get(target);
      const next = new Set(current ? [...current].filter(local => initialized.has(local)) : initialized);
      if (!current || !sameSet(current, next)) {
        incoming.set(target, next);
        pending.add(target);
      }
    }
  }

  for (const id of reachable) {
    const initialized = new Set(incoming.get(id));
    for (const event of events(fn.blocks[id])) {
      if (event.action === "initialize") initialized.add(event.local.id);
      if (event.action === "forget") initialized.delete(event.local.id);
      if (event.action === "use" && !initialized.has(event.local.id)) {
        throw new PaperError(event.at, "'" + event.local.name + "' may be uninitialized or already moved on this path");
      }
    }
  }
}

function position(at: Span): string {
  return at.file + ":" + at.line + ":" + at.column;
}

function checkLoans(fn: MFunction, program: MProgram, reachable: Set<number>): void {
  const loans = new Map<number, Loan>();
  const liveIn = new Map<number, Set<number>>();
  const byBlock = fn.blocks.map(events);
  for (const id of reachable) {
    for (const event of byBlock[id]) {
      if (event.action === "begin") loans.set(event.loan, event);
    }
  }
  if (loans.size === 0) return;

  const liveOut = (block: BasicBlock): Set<number> => {
    const live = new Set<number>();
    for (const target of successors(block.term!)) {
      for (const loan of liveIn.get(target) ?? []) live.add(loan);
    }
    return live;
  };
  const reverse = [...reachable].reverse();
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of reverse) {
      const live = liveOut(fn.blocks[id]);
      for (const event of byBlock[id].slice().reverse()) {
        if (event.action === "keep") live.add(event.loan);
        if (event.action === "begin") live.delete(event.loan);
      }
      const previous = liveIn.get(id);
      if (!previous || !sameSet(live, previous)) {
        liveIn.set(id, live);
        changed = true;
      }
    }
  }

  for (const id of reachable) {
    const live = liveOut(fn.blocks[id]);
    const term = fn.blocks[id].term!;
    if (term.kind === "suspend" && live.size) {
      const loan = loans.get([...live][0])!;
      throw new PaperError(term.at, "borrow of '" + loan.root.name + "' from " + position(loan.at)
        + " cannot cross await; end the borrow before suspension or use copy");
    }
    for (const event of byBlock[id].slice().reverse()) {
      if (event.action === "keep") live.add(event.loan);
      if (event.action !== "access" && event.action !== "begin") continue;
      if (event.action === "begin") live.delete(event.loan);
      const exclusive = writes(event.mode, program);
      if (exclusive && event.root.storage === "alias") {
        throw new PaperError(event.at, "read-only alias '" + event.root.name + "' cannot supply exclusive access");
      }
      for (const token of live) {
        const loan = loans.get(token)!;
        if (loan.root.root !== event.root.root || (!exclusive && !writes(loan.mode, program))) continue;
        throw new PaperError(event.at, "conflicting access to '" + event.root.name + "' while a borrow from "
          + position(loan.at) + " is live; use copy or end the borrow before this access");
      }
    }
  }
}

export function verifyOwnership(program: MProgram): void {
  const reachable = program.functions.map(activeBlocks);
  inferAccess(program, reachable);
  for (const fn of program.functions) {
    checkInitialization(fn, reachable[fn.id]);
    checkLoans(fn, program, reachable[fn.id]);
  }
}
