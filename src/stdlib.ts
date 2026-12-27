export type ConsoleStream = "stdout" | "stderr";

export const standardModules: Readonly<Record<string, readonly string[]>> = {
  "std": ["Math", "console", "Time", "Instant", "Duration", "JSON", "JsonValue", "JsonParseResult"],
  "std:math": ["Math"],
  "std:console": ["console"],
  "std:time": ["Time", "Instant", "Duration"],
  "std:json": ["JSON", "JsonValue", "JsonParseResult"],
};

export const consoleStreams: Readonly<Record<string, ConsoleStream>> = {
  log: "stdout", info: "stdout", warn: "stderr", error: "stderr",
};

export const mathConstants: Readonly<Record<string, number>> = {
  E: Math.E, LN2: Math.LN2, LN10: Math.LN10, LOG2E: Math.LOG2E, LOG10E: Math.LOG10E,
  PI: Math.PI, SQRT1_2: Math.SQRT1_2, SQRT2: Math.SQRT2,
};

export interface MathFunction { symbol: string; arity: number }

export const mathFunctions: Readonly<Record<string, MathFunction>> = {
  abs: { symbol: "fabs", arity: 1 },
  acos: { symbol: "acos", arity: 1 },
  asin: { symbol: "asin", arity: 1 },
  atan: { symbol: "atan", arity: 1 },
  atan2: { symbol: "atan2", arity: 2 },
  ceil: { symbol: "ceil", arity: 1 },
  cos: { symbol: "cos", arity: 1 },
  exp: { symbol: "exp", arity: 1 },
  floor: { symbol: "floor", arity: 1 },
  log: { symbol: "log", arity: 1 },
  log2: { symbol: "log2", arity: 1 },
  log10: { symbol: "log10", arity: 1 },
  max: { symbol: "llvm.maximum.f64", arity: 2 },
  min: { symbol: "llvm.minimum.f64", arity: 2 },
  pow: { symbol: "pow", arity: 2 },
  round: { symbol: "paper.math.round", arity: 1 },
  sin: { symbol: "sin", arity: 1 },
  sqrt: { symbol: "sqrt", arity: 1 },
  tan: { symbol: "tan", arity: 1 },
  trunc: { symbol: "trunc", arity: 1 },
};

export type TimeValue = "instant" | "duration" | "u64" | "f64";
export type TimeOperation =
  | { kind: "now" | "elapsed" | "between" | "nanoseconds" }
  | { kind: "from"; nanosecondsPerUnit: number }
  | { kind: "to"; nanosecondsPerUnit: number };

interface TimeFunction {
  params: TimeValue[];
  result: TimeValue;
  operation: TimeOperation;
}

export const timeFunctions: Readonly<Record<"Time" | "Duration", Readonly<Record<string, TimeFunction>>>> = {
  Time: {
    now: { params: [], result: "instant", operation: { kind: "now" } },
    elapsed: { params: ["instant"], result: "duration", operation: { kind: "elapsed" } },
    between: { params: ["instant", "instant"], result: "duration", operation: { kind: "between" } },
  },
  Duration: {
    fromNanoseconds: { params: ["u64"], result: "duration", operation: { kind: "from", nanosecondsPerUnit: 1 } },
    fromMilliseconds: { params: ["u64"], result: "duration", operation: { kind: "from", nanosecondsPerUnit: 1_000_000 } },
    fromSeconds: { params: ["u64"], result: "duration", operation: { kind: "from", nanosecondsPerUnit: 1_000_000_000 } },
    toNanoseconds: { params: ["duration"], result: "u64", operation: { kind: "nanoseconds" } },
    toMilliseconds: { params: ["duration"], result: "f64", operation: { kind: "to", nanosecondsPerUnit: 1_000_000 } },
    toSeconds: { params: ["duration"], result: "f64", operation: { kind: "to", nanosecondsPerUnit: 1_000_000_000 } },
  },
};

export const jsonKinds = { Null: 0, Boolean: 1, Number: 2, String: 3, Array: 4, Object: 5 } as const;

export const jsonMethods = {
  parse: { params: ["string"], result: "result" },
  kind: { params: ["value"], result: "i32" },
  get: { params: ["value", "string"], result: "value" },
  has: { params: ["value", "string"], result: "bool" },
  at: { params: ["value", "usize"], result: "value" },
  length: { params: ["value"], result: "usize" },
  asString: { params: ["value"], result: "string" },
  asBool: { params: ["value"], result: "bool" },
  numberText: { params: ["value"], result: "string" },
} as const;

export type JsonMethod = keyof typeof jsonMethods;

export const jsonShape = {
  bool: 0, signed: 1, unsigned: 2, float: 3, string: 4, value: 5, record: 6, array: 7, dynamic: 8,
} as const;
