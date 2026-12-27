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

The specification describes the full language and its roadmap. This repository implements the Stage A native compiler baseline.

## Quick start

Use Node.js 20+ and Clang 17+ with a Linux x86-64 C toolchain. The compiler runs on Node.js and the generated binaries use the native system libraries. The compiler was tested with Node.js 24 and Clang 19. Set `PAPER_CLANG` if Clang is installed under a versioned name or outside `PATH`.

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

`emit-ir` accepts `hir`, `mir` and `llvm`. HIR and MIR are readable JSON dumps with source positions. Use `build --emit llvm-ir` to write the LLVM text to a file. Build and run default to `-O0`. The current target is `x86_64-unknown-linux-gnu`.

## Supported language subset

- Each `.paper` file is a module containing functions, structs and named relative imports. Declarations must be exported to be visible to another module. The entry file defines `main(): void` or `main(): i32`. The latter returns the process exit status.
- Functions support calls and recursion. Annotate parameter types and use an explicit return type when recursive return inference cannot resolve a signature. Local bindings support `let`, `const` and inferred types, including `auto`. Every local declaration requires an initializer.
- Scalars are `bool`, `i8` through `i64`, `u8` through `u64`, `isize`, `usize`, `f32` and `f64`. Target-sized integers are 64-bit. A numeric literal can take the expected type. Without context, integer literals use `i32` when they fit and otherwise `i64`. Fractional and exponent literals use `f64`. Numeric operands must have the same type after contextual typing. Use `as` for checked integer conversions and for integer-to-float or float-to-float conversions. Parenthesize a cast when it is an operand of arithmetic.
- Integers trap on overflow, division or remainder by zero, and signed minimum divided by or taken modulo `-1`. Floating-point operations use IEEE values, including infinities and NaNs, without fast-math flags. Comparisons, Boolean short-circuiting, `if`, `while`, C-style `for`, `break` and `continue` are supported. Conditions require `bool`. Simple statements end in semicolons.
- Structs and fixed arrays are copied by value. Initialize them using literals or `zero()` with a known destination type. Field and element writes mutate the containing value, including through a `const` binding. Rebinding a `const` is an error. Each integer index is checked at runtime. An individual aggregate is limited to 1 MiB in this compiler. Array dimensions are written inside-out, for example `i32[4][3]` is three rows of four integers.
- `print(value)` prints a numeric or Boolean scalar with a newline. `writeByte(value)` writes a single `u8` to standard output.

Later stages of the draft cover ownership and borrowing, heap objects, programmable memory, effects, asynchronous execution and persistence. The current compiler reports unsupported syntax with its source location.

## Examples and benchmarks

The [examples](examples/) cover arithmetic and control flow, structs and fixed arrays, and named module imports.

```sh
npm test
npm run bench
npm run bench -- 5
```

The [benchmark runner](benchmarks/run.mjs) builds each program once at `-O0` and once at `-O2`. It validates each run and reports the median wall-clock time, including process startup and stdout capture. The default is three runs per build. Workloads are recursive Fibonacci at 36, a spigot calculation of π to 1,000 digits after the decimal point, and multiplication of two 192 × 192 integer matrices. The runner compares π with a fixed-point BigInt implementation of Machin’s formula and checks the matrix sum using a factorized reference formula.
