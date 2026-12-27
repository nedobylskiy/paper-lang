#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "./hir.js";
import { emitLLVM, linuxTarget, Target, windowsTarget } from "./llvm.js";
import { lower, MProgram, Op } from "./mir.js";
import { PaperError } from "./syntax.js";

const hostTarget = process.platform === "win32" ? windowsTarget : linuxTarget;

const help = [
  "Usage:",
  "  paper check <source.paper>",
  "  paper emit-ir <source.paper> [--stage hir|mir|llvm] [--target triple]",
  "  paper build <source.paper> [--emit native|llvm-ir|llvm-bc] [--target triple] [-O0|-O2] [-o output]",
  "  paper run <source.paper> [-O0|-O2]",
  "",
  "  Native targets: " + linuxTarget + ", " + windowsTarget,
  "  PAPER_CLANG overrides the clang executable.",
].join("\n");

type Command = "check" | "emit-ir" | "build" | "run";
type Options = {
  command: Command; file: string; stage: string; emit: string; optimize: string; target: Target; output?: string;
};

function options(args: string[]): Options {
  const [command, file, ...flags] = args;
  if (command !== "check" && command !== "emit-ir" && command !== "build" && command !== "run") {
    throw new Error("expected check, emit-ir, build or run; see paper --help");
  }
  if (!file || extname(file) !== ".paper") throw new Error("expected a .paper source file");
  const opts: Options = { command, file, stage: "mir", emit: "native", optimize: "-O0", target: hostTarget };
  while (flags.length) {
    const flag = flags.shift();
    if (flag === "--stage" && command === "emit-ir") {
      const stage = flags.shift();
      if (stage !== "hir" && stage !== "mir" && stage !== "llvm") throw new Error("expected --stage hir, mir or llvm");
      opts.stage = stage;
    } else if (flag === "--emit" && command === "build") {
      const emit = flags.shift();
      if (emit !== "native" && emit !== "llvm-ir" && emit !== "llvm-bc") throw new Error("expected --emit native, llvm-ir or llvm-bc");
      opts.emit = emit;
    } else if (flag === "-o" && command === "build") {
      opts.output = flags.shift();
      if (!opts.output) throw new Error("expected an output path after -o");
    } else if (flag === "--target" && (command === "build" || command === "emit-ir")) {
      const requested = flags.shift();
      if (requested !== linuxTarget && requested !== windowsTarget) {
        throw new Error("supported targets are " + linuxTarget + " and " + windowsTarget);
      }
      opts.target = requested;
    } else if ((flag === "-O0" || flag === "-O2") && (command === "build" || command === "run")) {
      opts.optimize = flag;
    } else {
      throw new Error("unsupported option '" + flag + "' for " + command);
    }
  }
  return opts;
}

function assemble(ir: string, dir: string, output: string, opts: Options, program: MProgram): void {
  if (opts.emit === "llvm-ir") {
    writeFileSync(output, ir);
    return;
  }
  const input = join(dir, "source.ll");
  writeFileSync(input, ir);
  const clang = process.env.PAPER_CLANG ?? "clang";
  const args = ["--target=" + opts.target, opts.optimize, "-Xclang", "-llvm-verify-each", "-x", "ir", input, "-o", output];
  if (opts.emit === "llvm-bc") args.push("-emit-llvm", "-c");
  else {
    const windows = opts.target === windowsTarget;
    const uses = (kind: Op["kind"]) => program.functions.some(fn => fn.blocks.some(block => block.ops.some(op => op.kind === kind)));
    const foreign = uses("foreign");
    const runtime = [];
    if (program.domains) runtime.push("memory.c");
    if (program.async) runtime.push("async.c");
    if (program.synchronization) runtime.push("synchronization.c");
    if (uses("time.now")) runtime.push("time.c");
    if (uses("json") || uses("json.stringify")) runtime.push("json.c");
    if (windows || foreign) runtime.push("platform.c");
    for (const file of runtime) args.push("-x", "c", fileURLToPath(new URL("../runtime/" + file, import.meta.url)));
    if (foreign && !windows) args.push("-ldl");
    if (program.synchronization && !windows) args.push("-pthread");
    args.push("-lm");
  }
  const result = spawnSync(clang, args, { stdio: "inherit" });
  if (result.error) {
    throw new Error("cannot run " + clang + "; install Clang 17+ or set PAPER_CLANG (" + result.error.message + ")");
  }
  if (result.status !== 0) throw new Error(clang + " failed" + (result.signal ? " with " + result.signal : " with exit code " + result.status));
}

function main(args: string[]): number {
  if (!args.length || (args.length === 1 && ["--help", "-h"].includes(args[0]))) {
    console.log(help);
    return 0;
  }
  const opts = options(args);
  const hir = check(opts.file);
  const mir = lower(hir);
  if (opts.command === "check") return 0;
  if (opts.command === "emit-ir" && opts.stage === "hir") {
    console.log(JSON.stringify(hir, null, 2));
    return 0;
  }
  if (opts.command === "emit-ir" && opts.stage === "mir") {
    console.log(JSON.stringify(mir, null, 2));
    return 0;
  }
  const ir = emitLLVM(mir, opts.target);
  if (opts.command === "emit-ir") {
    process.stdout.write(ir);
    return 0;
  }
  if (opts.command === "run") {
    const dir = mkdtempSync(join(tmpdir(), "paper-run-"));
    try {
      const executable = join(dir, opts.target === windowsTarget ? "program.exe" : "program");
      assemble(ir, dir, executable, opts, mir);
      const result = spawnSync(executable, [], { stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.signal) throw new Error("program terminated with " + result.signal);
      return result.status ?? 1;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const extension = opts.emit === "llvm-ir" ? ".ll" : opts.emit === "llvm-bc" ? ".bc"
    : opts.target === windowsTarget ? ".exe" : "";
  const output = resolve(opts.output ?? basename(opts.file, ".paper") + extension);
  if (extname(output) === ".paper") throw new Error("refusing to overwrite a Paper source file with a build artifact");
  mkdirSync(dirname(output), { recursive: true });
  const dir = mkdtempSync(join(dirname(output), ".paper-build-"));
  try {
    const staging = join(dir, "artifact" + extension);
    assemble(ir, dir, staging, opts, mir);
    renameSync(staging, output);
    console.log(relative(process.cwd(), output));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof PaperError ? error.toString() : "paper: " + (error as Error).message);
  process.exitCode = 1;
}
