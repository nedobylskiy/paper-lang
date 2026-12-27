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

The specification is a design document, not a claim that the compiler or runtime already exists. Syntax, ABI, safety analysis and performance must be validated by implementation and tests. The document identifies open design questions and a staged implementation plan.
