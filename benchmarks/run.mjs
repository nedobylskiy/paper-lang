import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const root = fileURLToPath(new URL("../", import.meta.url));
const repetitions = Number(process.argv[2] ?? 3);
if (!Number.isSafeInteger(repetitions) || repetitions < 1 || process.argv.length > 3) {
  throw new Error("Usage: npm run bench -- [positive repetition count]");
}

function piReference(digits) {
  const scale = 10n ** BigInt(digits + 20);
  function arctan(inverse) {
    const square = inverse ** 2n;
    let power = scale / inverse;
    let total = 0n;
    for (let n = 1n, sign = 1n; power / n !== 0n; n += 2n, sign = -sign) {
      total += sign * (power / n);
      power /= square;
    }
    return total;
  }
  const significant = (16n * arctan(5n) - 4n * arctan(239n)).toString().slice(0, digits + 1);
  return significant[0] + "." + significant.slice(1);
}

function matrixReference(size) {
  const n = BigInt(size);
  const indexSum = n * (n - 1n) / 2n;
  let sum = 0n;
  for (let k = 0n; k < n; k++) sum += (indexSum + n * k) * (n * k - indexSum);
  return sum.toString();
}

function validateMemory(output) {
  const expected = Array.from({ length: 16384 }, (_, i) => i % 113).reduce((sum, n) => sum + n, 0);
  const values = output.trim().split("\n").map(Number);
  assert.equal(values.length, 12);
  assert.deepEqual(values.slice(0, 4), Array(4).fill(expected));
  const [logical, peak, budget, faults, evictions, read, written, remaining] = values.slice(4);
  assert.equal(budget, 16384);
  assert.ok(logical > budget && peak > 0 && peak <= budget);
  assert.ok(faults > 0 && evictions > 0 && read > 0 && written > 0);
  assert.equal(remaining, 0);
  return "  tiered: " + logical + " B logical, " + peak + "/" + budget + " B peak managed RAM, "
    + faults + " faults, " + evictions + " evictions, " + read + " B read, " + written + " B written";
}

const workloads = [
  { file: "fibonacci", description: "fib(36)", expected: "14930352" },
  { file: "pi", description: "π to 1000 decimal places", expected: piReference(1000) },
  { file: "matrix", description: "192 × 192 matrix product", expected: matrixReference(192) },
  { file: "memory-domains", description: "16,384 integers across four memory managers", validate: validateMemory },
];
const temp = mkdtempSync(join(tmpdir(), "paper-bench-"));
try {
  const clang = process.env.PAPER_CLANG ?? "clang";
  const version = execFileSync(clang, ["--version"], { encoding: "utf8" }).split("\n")[0];
  console.log(platform() + "/" + arch() + " | " + cpus()[0]?.model + " | " + version);
  console.log("Elapsed time includes native process startup and stdout capture. Compilation is excluded.");
  for (const optimization of ["-O0", "-O2"]) {
    for (const workload of workloads) {
      const file = join(temp, workload.file);
      execFileSync(process.execPath, ["dist/cli.js", "build", "benchmarks/" + workload.file + ".paper", optimization, "-o", file],
        { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
      const times = [];
      let details;
      for (let run = 0; run < repetitions; run++) {
        const start = performance.now();
        const actual = execFileSync(file, { encoding: "utf8" });
        times.push(performance.now() - start);
        if (workload.validate) details = workload.validate(actual);
        else assert.equal(actual, workload.expected + "\n", workload.file + " result at " + optimization);
      }
      times.sort((a, b) => a - b);
      const middle = Math.floor(times.length / 2);
      const median = times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2;
      console.log(optimization + "  " + workload.description + "  " + median.toFixed(2) + " ms median (" + repetitions + " runs)");
      if (details) console.log(details);
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
