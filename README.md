# Paper

**Memory safety. Programmable memory. Scalability by design.**

Paper is a proposed native, statically typed systems programming language inspired by TypeScript's syntax and ergonomics. Paper separates ownership from physical storage: safe programs work with typed values and objects, while programmable memory managers determine where and how their managed data lives.

## Design goals

- Memory safety and deterministic resource destruction without a mandatory garbage collector.
- Inferred ownership, borrowing, lifetimes and effects; explicit moves and deep copies where required.
- Safe concurrency through asynchronous, typed messages and ownership transfer.
- Programmable memory domains, which may implement RAM, persistent storage, encryption, snapshots, tiered storage or remote memory.
- Optional, library-defined distributed execution and GPU integration; no compulsory distributed runtime.
- One language specification, with a minimal native runtime and optional libraries.
- A Node.js/TypeScript compiler with its own typed intermediate representation and an LLVM bitcode backend.

```typescript
// Illustrative proposed Paper syntax
const storage = new HeapMemory();

memory (storage) {
    const user = new User("Andrew");
    const worker = new Thread<User>(async inbox => {
        for await (const user of inbox) {
            print(user.name);
        }
    });
    // Transfer a value into the receiving domain explicitly.
    await worker.send(copy user);
}
```

Paper is **not** a JavaScript runtime or a promise of full TypeScript source compatibility. Its native data model, safety rules, and library ecosystem are independent.

## Specification

- [Paper Language and Runtime Specification (draft 0.1)](docs/SPECIFICATION.md)

The specification describes the full language and its roadmap. This repository includes the Stage A compiler baseline, Stage B ownership and deterministic destruction, the Stage C memory-domain prototype, and a Stage D prototype for effects and cooperative concurrency.

## Quick start

Use Node.js 20+ and Clang 17+ with a C toolchain for the target. Native targets are Linux x86-64 and Windows x86-64 with MinGW. The CLI defaults to the host target. Set `PAPER_CLANG` to a versioned Clang or a target-specific Clang driver, such as the one supplied by LLVM-MinGW.

```sh
npm ci
npm run build
npm run paper -- run examples/points.paper
npm run paper -- check examples/modules/main.paper
npm run paper -- emit-ir examples/points.paper --stage mir
npm run paper -- build examples/points.paper --emit llvm-bc -o points.bc
npm run paper -- build examples/points.paper -O2 -o points
./points
```

`emit-ir` accepts `hir`, `mir` and `llvm`. HIR and MIR are readable JSON dumps with source positions. Use `build --emit llvm-ir` to write the LLVM text to a file. Build and run default to `-O0`. Use `--target x86_64-unknown-linux-gnu` or `--target x86_64-w64-windows-gnu` with `build` or `emit-ir`. `run` builds and executes for the host.

## Supported language subset

- Each `.paper` file is a module containing declarations and named imports from relative modules or the standard library. Declarations must be exported to be visible to another module. The entry file defines `main(): void` or `main(): i32`. The latter returns the process exit status.
- Functions support calls and recursion. Annotate parameter types and use an explicit return type when recursive return inference cannot resolve a signature. Local bindings support `let`, `const` and inferred types, including `auto`. A `let` with an explicit type can omit its initializer. The compiler checks that an assignment precedes every read on every reachable path.
- Scalars are `bool`, `i8` through `i64`, `u8` through `u64`, `isize`, `usize`, `f32` and `f64`. Target-sized integers are 64-bit. A numeric literal can take the expected type. Without context, integer literals use `i32` when they fit and otherwise `i64`. Fractional and exponent literals use `f64`. Numeric operands must have the same type after contextual typing. Use `as` for checked integer conversions and for integer-to-float or float-to-float conversions. Parenthesize a cast when it is an operand of arithmetic.
- Integers trap on overflow, division or remainder by zero, and signed minimum divided by or taken modulo `-1`. Floating-point operations use IEEE values, including infinities and NaNs, without fast-math flags. Comparisons, Boolean short-circuiting, `if`, `while`, C-style `for`, `break` and `continue` are supported. Conditions require `bool`. Simple statements end in semicolons.
- Structs and fixed arrays are copied by value. Initialize them using literals or `zero()` with a known destination type. Field and element writes mutate the containing value, including through a `const` binding. Rebinding a `const` is an error. Each integer index is checked at runtime. An individual aggregate is limited to 1 MiB in this compiler. Array dimensions are written inside-out, for example `i32[4][3]` is three rows of four integers.
- `print(value)` prints a numeric or Boolean scalar or a UTF-8 string with a newline. `writeByte(value)` writes a single `u8` to standard output.

## Ownership and cleanup

- Classes, `string` values and dynamic `T[]` arrays are managed owners. A class can own other managed values. Construct it with `new ClassName(...)`, supplying one argument per field in declaration order. A value struct and a fixed array contain copyable values in this implementation. Dynamic arrays accept contextual literals, checked indexing, `length: usize` and `push(value)`. An immutable string exposes its UTF-8 bytes through checked indexing and reports its byte count as `length: usize`.
- `move` consumes an owning local or consuming parameter. `copy` makes an independent deep copy. A bare binding such as `const view = object.field;` creates a read-only alias for a managed field. Owning assignments, managed returns, consuming arguments and element insertion require a fresh result, `move` or `copy`. Copyable values keep value semantics.
- A managed parameter borrows by default. Write `move value: T` for a consuming parameter. The compiler infers exclusive access from writes and from calls to functions that require exclusive access. Alias lifetimes follow their last use along the control-flow graph. Conflict checks operate on whole owners, including their projections. Borrowed returns, moves out of fields or array elements, cyclic owned type layouts and custom constructors are outside this prototype.
- A class can define `drop(): void` with access to `this`. On scope exit, live owners are dropped in reverse declaration order, followed by any consuming parameters in reverse parameter order. A class runs `drop()` before dropping its owned fields in reverse declaration order. Arrays drop owned elements from last to first. Reassignment drops the previous owner after evaluating the replacement. Return, break and continue run cleanup for exited scopes. Panic terminates the process with a source diagnostic and status 1.

The [ownership example](examples/ownership.paper) shows borrowed access, deep copying, transfer to a consuming function and destruction of nested allocations.

## Memory domains

Declare a manager with an inferred `const` and select it with `memory (manager) { ... }`. New class instances, strings and dynamic arrays allocated in the block or in functions called from it belong to that manager instance. Nested blocks select their own context and restore the enclosing context on exit. Each manager outlives its selected blocks and closes when its binding goes out of scope. Programs that use no explicit managers continue to use the default heap.

- `new HeapMemory()` allocates stable storage and reclaims it as owners are dropped.
- `new ArenaMemory()` allocates storage in segments. It runs destructors on scope exit and reclaims the segments when the manager closes.
- `new OpaqueMemory()` accesses collection buffers through domain-checked generational handles.
- `new TieredMemory(budget)` takes a `usize` budget in bytes. It keeps class storage and collection headers in RAM and backs collection buffers with a temporary file. The runtime keeps a bounded cache of 4 KiB pages and writes dirty pages before eviction. Active buffers keep the same handles when their pages move. Each constructor accepts a trailing Boolean that controls cross-domain deep copies and defaults to `true`.

Owned graphs stay within one domain. Independent instances of the same manager type are separate domains. A `move` across domains is rejected. A `copy` in an owning assignment uses the destination's domain, including for fields and array insertion. A `return copy ...` uses the caller's allocation context. Temporary borrows and scalar observations can cross domains while their owners remain live. A manager's export flag governs deep copies to other domains.

The compiler emits direct buffer accesses for statically known heap and arena domains, and uses checked bulk access for opaque or dynamically selected domains. The [native runtime](runtime/memory.h) validates the memory ABI version, domain membership, handle generation and byte bounds. The tiered budget covers tracked manager metadata, live handle entries, resident pages, direct allocations and bulk-copy scratch. Process RSS also includes the stack, allocator overhead, the global handle table's spare capacity and OS page cache. The prototype uses synchronous local managers and temporary backing files. User-defined managers, whole-domain transfer, concurrent relocation and persistent reopening are later work.

The counters `memoryResident`, `memoryPeak`, `memoryLogical`, `memoryFaults`, `memoryEvictions`, `memoryReadBytes`, `memoryWriteBytes` and `memoryBudget` take a manager binding. For a runnable example, use `npm run paper -- run examples/domains.paper -O2`. Native builds link the runtime automatically. When linking emitted LLVM text or bitcode yourself, include `runtime/memory.c`, for example `clang domains.bc runtime/memory.c -lm -o domains`.

## Effects and cooperative concurrency

- `pure function` requires an empty inferred effect set. `local function` marks a function as execution-context-bound. The compiler propagates effects through recursive calls, imports and implicit destructors. Summaries in `emit-ir --stage hir` and `emit-ir --stage mir` include managed-memory reads, writes and allocations, `io`, `local`, `async`, and `channel` where applicable. The `exclusive` field identifies borrowed parameter positions that require write access. The runtime I/O built-ins have explicit compiler contracts.
- Calling an `async function` from another async function schedules a task and returns a linear `Promise<T>`. The function can annotate the result as `T` or `Promise<T>`. `await task` consumes the handle and returns the result. `await yieldNow()` yields to other tasks. An await can stand alone or provide the entire initializer, simple local assignment value, or return value. The native entry point can be async and return `void` or `i32`. The executor runs tasks cooperatively on one OS thread.
- An async function can take values by copy, managed arguments by explicit ownership transfer, and channel arguments by a retained endpoint reference. Live borrows and explicit memory selections cannot cross suspension. Tasks and channels stay in the default heap context. A task handle cannot be copied, passed as an argument or returned. `cancel(task)` consumes the handle and cancels unfinished work. Scope exit cancels unfinished tasks automatically and destroys completed results that were never awaited. Cancellation drops pending values and active owners in reverse scope order.
- Declare a bounded FIFO with `const queue = new Channel<T>(capacity);`. The capacity is a positive `usize`. `await queue.send(value)` waits for space and returns `true` after enqueueing. A managed message must be fresh, moved or copied. A closed channel rejects a send, destroys its undelivered message and returns `false`. `await queue.receive()` waits for a message and takes ownership on delivery. `queue.close()` allows queued messages to drain. Receiving from a closed, empty queue or reaching executor deadlock cancels the task tree and exits with status 1. Dropping the last endpoint destroys any remaining messages.
- Native builds link the executor automatically. When linking emitted LLVM text or bitcode yourself, include `runtime/async.c` for programs with async functions and `runtime/memory.c` when they also use explicit memory domains.

Run the ownership-transferring [producer/consumer example](examples/pipeline.paper) with `npm run paper -- run examples/pipeline.paper -O2`.

## OS threads and synchronization

Use `spawn(worker(args))` to run a `thread function` on an OS thread. The result is a linear `Thread<T>`. `join(thread)` consumes the handle and returns the worker's result. Scope exit joins any remaining handles and discards their results. `yieldThread()` yields the current OS thread. Thread entry points and their callees can work on copyable data and shared synchronization handles. The compiler rejects code that would access a managed memory domain, invoke a local function, or use the cooperative executor. Foreign functions called in an `unsafe` block must uphold the caller's thread-safety requirements.

```typescript
thread function add(counter: Mutex<i32>): void {
    lock (counter) as value {
        value += 1;
    }
}

function main(): void {
    const counter = new Mutex<i32>(0);
    const first = spawn(add(counter));
    const second = spawn(add(counter));
    join(first);
    join(second);
    lock (counter) as value {
        print(value);
    }
}
```

- `Mutex<T>` and `RwLock<T>` hold a copyable value. `lock (handle) as value { ... }` grants exclusive access. `lock read (handle) as value { ... }` grants shared read access to an `RwLock<T>`. Scope exit releases the lock, including on return, break, or continue. Guard bindings are lexical and cannot cross `await`. Lock acquisition and join can block the calling OS thread.
- `Atomic<T>` supports integers and `bool`. Its `load()`, `store(value)`, `swap(value)` and `compareExchange(expected, replacement)` are sequentially consistent. `swap` returns the previous value. `compareExchange` returns whether the exchange took place.
- A synchronization handle uses a `const` constructor binding. Passing it to an OS thread or an async task retains a reference for that worker. Operations infer `sync` or `thread` effects. Linux uses POSIX threads, mutexes and read/write locks. Windows uses CRT threads and SRW locks.

Native builds link the synchronization runtime automatically. For manually linked IR or bitcode, include `runtime/synchronization.c` and use `-pthread` on Linux.

## Standard library

Use `import { Math, console } from "std";` to import these namespaces. `std:math` exports `Math` and `std:console` exports `console`. Imports support aliases.

- `Math` exposes the constants `PI`, `E`, `LN2`, `LN10`, `LOG2E`, `LOG10E`, `SQRT1_2` and `SQRT2`. Functions take and return `f64`, so use an explicit cast for integer variables. Available functions are `abs`, `sqrt`, `pow`, `exp`, `log`, `log2`, `log10`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `floor`, `ceil`, `trunc`, `round`, `min` and `max`. `round` breaks ties toward positive infinity and preserves negative zero. `min` and `max` accept two arguments and propagate NaN. Math functions can be called from `pure` functions.
- `console.log(...)` and `console.info(...)` write to stdout. `console.warn(...)` and `console.error(...)` write to stderr. Each accepts zero or more scalar or string arguments, writes single spaces between arguments, and ends with a newline. Calls infer the `io` effect.

Run the [standard library example](examples/stdlib.paper) with `npm run paper -- run examples/stdlib.paper`.

### Monotonic time

Import `Time`, `Instant` and `Duration` from `std:time` or `std`. Use `Time.now()` to sample a system-wide monotonic clock, `Time.elapsed(start)` to measure from an earlier instant to now, and `Time.between(start, end)` to subtract two samples. `Instant` values from the same clock support comparisons and carry no calendar or wall-clock meaning. Clock reads infer the `time` effect. `Time.between` and duration arithmetic work in `pure` functions. Subtracting a later instant from an earlier one traps on underflow.

A `Duration` is a nonnegative interval stored in nanoseconds. Construct one with `Duration.fromNanoseconds(n)`, `fromMilliseconds(n)` or `fromSeconds(n)`, each taking a `u64`. Durations support comparisons and checked addition and subtraction. `Duration.toNanoseconds(d)` returns an exact `u64`. `toMilliseconds(d)` and `toSeconds(d)` return fractional `f64` values.

Run the [timing example](examples/time.paper) with `npm run paper -- run examples/time.paper -O2`. When manually linking IR or bitcode containing clock reads, include `runtime/time.c`.

### JSON

Import `JSON`, `JsonValue` and `JsonParseResult` from `std:json` or `std`. `JSON.parse(text)` returns a `JsonParseResult`. Check `ok` before using its `value`. A failure carries a message, a zero-based UTF-8 byte `offset`, and one-based `line` and byte `column` values. Parsing validates number syntax, UTF-8 and Unicode escapes and accepts up to 128 levels of nesting.

```typescript
import { JSON } from "std:json";
import { console } from "std";

function main(): void {
    const parsed = JSON.parse("{\"name\": \"Paper\"}");
    if (parsed.ok) {
        console.log(JSON.asString(JSON.get(parsed.value, "name")));
    } else {
        console.error(parsed.line, parsed.column, parsed.message);
    }
}
```

- `JSON.kind(value)` returns one of `JSON.Null`, `Boolean`, `Number`, `String`, `Array` or `Object` in the `JSON` namespace. Use `get` and `has` for object keys, and `at` and `length` for arrays. `get` and `at` return JSON null for missing entries. For repeated keys, `get` uses the last occurrence. `asString` and `asBool` extract scalar values, and `numberText` gives the original spelling, including integers larger than a double can represent exactly.
- `JSON.stringify` produces compact JSON from a `JsonValue`, a Paper string, a Boolean, a number, a supported struct, or an array of supported values. Parsed values preserve number spelling and object key order. Paper integer values serialize exactly and nonfinite floats serialize as JSON null.
- JSON values own their text in the active memory domain. Copying content to another domain follows the source domain's export policy. When manually linking IR or bitcode containing JSON operations, include `runtime/json.c` and `runtime/memory.c`.

Run the [JSON example](examples/json.paper) with `npm run paper -- run examples/json.paper`.

## Native shared libraries

Declare a function using its C ABI signature and the shared library that exports it. An optional `as` clause sets the native symbol name.

```typescript
import { console } from "std";
extern function add(a: i32, b: i32): i32 from "./libcalc.so" as "calc_add";

function main(): void {
    unsafe {
        console.log(add(20, 22));
    }
}
```

For Windows use a DLL exporting the same C ABI, for example `from "./calc.dll" as "calc_add"`. To cross-compile from Linux, use the LLVM-MinGW driver with `PAPER_CLANG=/path/to/x86_64-w64-mingw32-clang npm run paper -- build example.paper --target x86_64-w64-windows-gnu`.

The loader resolves symbols on first call and keeps loaded libraries until process exit. Explicit relative paths are resolved from the executable's working directory. Bare library names use the OS loader's search path. A missing library or symbol reports a source location and exits with status 1. `export extern function` lets other Paper modules import the declaration.

The FFI supports fixed C signatures with `bool` (C `_Bool`), fixed-width integers, `isize`/`usize`, `f32`, and `f64`. Results may also be `void`. For C++ libraries, export a C ABI wrapper. The author of the Paper declaration is responsible for matching the actual ABI. Foreign calls require an `unsafe` block and carry both `io` and `unsafe` effects. When linking emitted LLVM text or bitcode yourself, include `runtime/platform.c` for FFI or a Windows build, plus `-ldl` for FFI on Linux and the usual `-lm`.

## Examples and benchmarks

The [examples](examples/) cover arithmetic, structs and arrays, modules, ownership and memory domains.

```sh
npm test
npm run bench
npm run bench -- 5
```

The [benchmark runner](benchmarks/run.mjs) builds each program once at `-O0` and once at `-O2`. It validates each run and reports the median wall-clock time, including process startup and stdout capture. The default is three runs per build. Workloads include recursive Fibonacci at 36, π to 1,000 decimal places, two 192 × 192 integer matrices, and a checksum over 16,384 integers in all four memory managers. The memory benchmark verifies the same checksum on every manager and reports managed peak RAM, page faults and evictions for a 16 KiB tiered budget.
