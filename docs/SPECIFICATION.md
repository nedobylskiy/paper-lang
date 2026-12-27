# Paper Language and Runtime Specification

**Version:** 0.1 — design draft  
**Status:** Proposed language; no released compiler or conformance claim  
**Date:** 2026-12-27  
**Repository:** [nedobylskiy/paper-lang](https://github.com/nedobylskiy/paper-lang)

> Memory safety. Programmable memory. Scalability by design.

## Reading this document

This specification records the design agreed for Paper and proposes concrete semantics for the initial implementation. The words MUST, MUST NOT, SHOULD and MAY express intended requirements within this draft; they do not imply that a compiler already implements those requirements. Code samples are prospective Paper code unless marked as LLVM, TypeScript implementation code, pseudocode or future library API. Names, exact grammar, binary formats and the initial ABI remain subject to revision. The design deliberately distinguishes language guarantees from optional runtime capabilities and library policies. A conforming implementation cannot claim support for a feature it has not implemented.

## Contents

1. [Vision and scope](#1-vision-and-scope)
2. [Language foundation](#2-language-foundation)
3. [Type system and inference](#3-type-system-and-inference)
4. [Ownership, access and lifetime](#4-ownership-access-and-lifetime)
5. [Resource destruction and errors](#5-resource-destruction-and-errors)
6. [Effects and asynchronous execution](#6-effects-and-asynchronous-execution)
7. [Programmable memory domains](#7-programmable-memory-domains)
8. [Memory-manager contract](#8-memory-manager-contract)
9. [Persistence, snapshots and migration](#9-persistence-snapshots-and-migration)
10. [Concurrency and message passing](#10-concurrency-and-message-passing)
11. [Distribution and compute libraries](#11-distribution-and-compute-libraries)
12. [Unsafe operations and security](#12-unsafe-operations-and-security)
13. [Compiler architecture](#13-compiler-architecture)
14. [Intermediate representation](#14-intermediate-representation)
15. [Lowering to LLVM](#15-lowering-to-llvm)
16. [Runtime and ABI](#16-runtime-and-abi)
17. [Modules, packages and tooling](#17-modules-packages-and-tooling)
18. [Implementation roadmap](#18-implementation-roadmap)
19. [Conformance and benchmarks](#19-conformance-and-benchmarks)
20. [Open decisions](#20-open-decisions)
21. [Reference material](#21-reference-material)

## 1. Vision and scope

Paper is a native systems language that adopts the familiar surface syntax of TypeScript, inferred ownership and deterministic destruction, and typed asynchronous message passing. Its main innovation is to make the physical location and storage policy of application data programmable without weakening the type system. A managed object is a typed logical entity whose representation and placement are chosen by a memory manager. Access to that entity remains subject to ownership, lifetime, bounds and domain rules.

The intended result is a language suitable for embedded systems, services, computational workloads and, through optional libraries, distributed workloads. Code should express what it computes, not hardwire a physical topology. A dataset can live in RAM today, in a tiered RAM/SSD manager tomorrow, or in a separately installed distributed memory implementation. This is placement independence, not a promise that every topology has equal latency, reliability or throughput.

### 1.1 Agreed architectural decisions

| Area | Decision |
|---|---|
| Surface syntax | TypeScript-inspired, without mandatory ECMAScript compatibility |
| Execution | Statically typed, compiled to LLVM IR/bitcode and native code |
| Compiler implementation | Node.js and TypeScript initially; reuse maintained libraries where appropriate |
| Memory safety | Enforced by compilation plus narrowly scoped dynamic checks |
| Memory management | Deterministic lifetime and destruction; no mandatory tracing GC |
| Access | Inferred borrowing and lifetime; no public reference/pointer syntax in safe code |
| Explicit operations | Ownership transfer (`move`) and independent duplication (`copy`) |
| Effects | Automatically inferred; explicit effect constraints are permitted |
| Type inference | Conventional inference plus a proposed static `auto` placeholder |
| Concurrency | Isolated tasks/threads, typed asynchronous messages, optional synchronization primitives |
| Memory | Explicit, programmable memory domains; managed objects cannot escape as owned aliases |
| Managers | Compile-time description and runtime implementation; composability is optional |
| External resources | Location-bound types and transient fields with lifecycle hooks |
| Distribution | External libraries; no mandatory cluster scheduler or distributed runtime in the language |
| Language profile | One language and one set of semantic rules; target/runtime/library availability may vary |
| Intermediate representation | Dedicated Paper IR, not generated Rust/C++ source |

### 1.2 Non-goals

- Full JavaScript compatibility, Node.js interoperability by default, dynamic code evaluation or a drop-in replacement for `tsc`.
- A hidden GC, arbitrary implicit deep copies, unbounded asynchronous queues or unrestricted shared mutable memory.
- A single universal object representation for every memory manager.
- Transparent remote execution that hides network failure or guarantees speedup for arbitrary code.
- Automatic migration of arbitrary native stacks, open OS descriptors or external side effects.
- A requirement for every manager to offer relocation, persistence, encryption, thread safety or nesting.
- A requirement for all targets to provide operating-system, networking or GPU services. Absence of such services is a target/library availability issue, not a different Paper language profile.

### 1.3 Layers and trust

```mermaid
flowchart TD
  A[Paper source] --> B[Compiler: types, ownership, effects, domains]
  B --> C[LLVM native implementation]
  C --> D[Minimal runtime and manager ABI]
  D --> E[Local memory managers]
  D --> F[Optional external libraries]
  F --> G[Persistent, encrypted, distributed, GPU policies]
```

Correctness of the compiler, generated code, trusted runtime contracts, allocator and foreign implementations is part of the trusted computing base. An unsafe or malicious manager can invalidate memory safety; declaring a capability is not proof that its implementation is correct. Manager authors are responsible for honoring the contract, while the implementation SHOULD minimize this trusted code and make compliance testable.

## 2. Language foundation

### 2.1 Surface language

Paper retains familiar `const`, `let`, `function`, `class`, `interface`, `struct`, `type`, `import`, `export`, `if`, `switch`, `for`, `while`, `return`, closures, generics, optional chaining and `async`/`await`. It adds contextual or reserved words such as `memory`, `move`, `copy`, `auto`, `local`, `transient`, `pure` and `unsafe`. The final keyword strategy MUST avoid silently changing the meaning of identifiers in supported TypeScript-like syntax.

```typescript
struct Point {
    x: f32;
    y: f32;
}

function distanceSquared(a: Point, b: Point): f32 {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return dx * dx + dy * dy;
}
```

A source file is a module. Imports, declarations and executable entry points are resolved statically; the compiler reports unresolved symbols and cyclic initialization dependencies. Initial source encoding is UTF-8. Initial lexical grammar follows a well-defined TypeScript-compatible subset, with line comments, block comments, string literals, numeric literals, operators and deterministic precedence. Identifier normalization, automatic semicolon insertion, full Unicode identifiers and decorators are deferred grammar decisions rather than implicit ECMAScript adoption.

### 2.2 Native execution semantics

`const` prevents rebinding a local binding; it does not necessarily mean the object is deeply immutable. Deep immutability is a separately checked property. `let` permits rebinding with the same static type. Mutation is governed by inferred access and ownership; assigning to a field through a read-only access is an error. Initial implementation SHOULD define explicit evaluation order (left to right for evaluated arguments and operands; short-circuit logical operations), avoiding evaluation-order-dependent ownership bugs.

Fixed fields on structures/classes have declared types. Arbitrary new properties, prototype mutation, `eval`, `with`, unchecked coercions and dynamic `any` are not part of safe Paper. Dynamic dictionaries exist as typed libraries such as `Map<K,V>`. Runtime type inspection, if provided, exposes checked metadata and cannot forge typed identities or bypass ownership.

### 2.3 Illustrative grammar fragments

This is a non-exhaustive grammar sketch, not a parser-ready full grammar. `TypeScriptSubset` is the documented subset selected during parser implementation; these productions augment it rather than implement all JavaScript.

```ebnf
MemoryStatement  = "memory" "(" Expression ")" Block ;
UnsafeStatement  = "unsafe" Block ;
TransferExpr     = ("move" | "copy") AssignableExpr ;
AutoType         = "auto" ;
Parameter        = ["move"] Identifier ":" Type ;
FieldDecl        = ["transient"] Identifier ":" Type ["=" Expression] ";" ;
LocalTypeDecl    = "local" "type" Identifier ["=" Type] ";" ;
EffectModifier   = "pure" | "local" ;
FunctionDecl     = {EffectModifier} ["async"] "function" Identifier
                   [TypeParameters] "(" [ParameterList] ")" ":" Type Block ;
```

The syntax for compound effect declarations, explicit domain parameters, implementation contracts and opaque resource definitions is intentionally left open. Initial implementation MUST fail clearly on unsupported constructs rather than parse them with unintended TypeScript semantics.

## 3. Type system and inference

### 3.1 Built-in types

| Family | Proposed types | Notes |
|---|---|---|
| Signed integers | `i8`, `i16`, `i32`, `i64` | Fixed-width two's-complement values |
| Unsigned integers | `u8`, `u16`, `u32`, `u64` | Fixed-width |
| Target-sized values | `usize`, `isize` | Sized by target; portable formats specify explicit width |
| Floating point | `f32`, `f64` | IEEE-oriented semantics; no silent reassociation by default |
| Boolean | `bool` | No automatic truthiness for arbitrary objects |
| Text | `string` | Immutable UTF-8-oriented abstraction; byte and character operations distinguished |
| Unit and bottom | `void`, `never` | No normal return for `never` |
| Optional | `T?` | Tagged absence, proposed equivalent to `T | null` |
| Arrays | `T[N]`, `T[]` | Fixed inline storage vs managed dynamic collection |
| Records | `struct`, `class` | Value aggregates vs identity-bearing objects |
| Unions | `A | B` | Statically known alternatives; tagged layout by default |
| Generics | `T`, constraints | Compile-time checked; initial implementation monomorphizes |

The type `number` from JavaScript is not a necessary primitive. A possible TS-compatibility alias `number = f64` remains an explicit design decision; integer widths and conversions must not depend accidentally on JS numeric representation. Integer literal inference uses a documented default (proposed `i32` when representable) and contextual typing when available. Constant conversion must be checked. Overflow policy in safe code is proposed to be checked arithmetic with explicit wrapping/saturating operations; failure semantics must be defined before implementation. Floating-point exceptional values and conversion to integers need specified behavior. There is no implicit narrowing, pointer-to-integer casting or unchecked reinterpretation in safe source.

### 3.2 Static `auto`

`auto` instructs the compiler to solve a static type, not to postpone checking until execution. It can occur in type annotations and inferred result types:

```typescript
const x: auto = 100;
const user: auto = new User("Andrew");
function getUser(): auto { return new User("Andrew"); }
```

A proposed extension permits `Promise<auto>` and other solvable nested placeholders. Unresolved or ambiguous constraints are errors. Recursive signatures may need explicit annotations when inference cannot find a unique result. A public inferred type is written into module metadata; a later change is an API change. `auto` cannot erase effects, domain identity, ownership, mutability, or location restrictions. Ordinary TS-like inference without writing `auto` remains supported.

### 3.3 Values, objects and conformance

`struct` defines a value aggregate with fields; it is copyable only if all fields meet copy rules. A `class` defines an identity-bearing, normally owned object. A value may contain an owner; then copying is not an implicit bitwise operation. The compiler tracks separate properties such as trivially copyable, deep-copyable, transferable, shareable, local and snapshot-compatible. These are proposed internal traits, not forgeable empty interfaces. Implementations of unsafe intrinsic traits need trusted validation.

Structural interfaces are supported for ordinary method/field compatibility, but semantic contracts (ownership effects, domain relationships, resource locality and ABI identity) cannot be erased by casting to a structurally compatible record. Mutable generic fields must obey sound variance rules. Generic substitutions and dynamic interface dispatch preserve all checked contracts. Discriminated unions are narrowed by checked tags and exhaustive pattern/discriminant analysis, not by unsound assertions. A type assertion `as` may express a proven relation or a checked conversion, never bypass lifetime or memory safety.

### 3.4 Collections and strings

Dynamic `T[]`, strings, maps and slices are library-backed or compiler-known managed abstractions. A dynamic array owns its allocated buffer and any owned elements. Array indexing checks bounds unless the compiler proves the check redundant. Slicing produces a safe, scoped view or an independently owned copy; no view may survive reallocation, destruction or conflicting access. Iteration over mutable collections must not invalidate active views. Strings do not expose mutable bytes unless there is a distinct, checked buffer API. `string.length` semantics (byte length versus Unicode scalar count) must be decided and documented rather than inherited accidentally from JavaScript's UTF-16 model.

## 4. Ownership, access and lifetime

### 4.1 Invariants

For exclusive owned memory, each live owned allocation has one logical owner; an object can be a root or a child owned by another object. Ownership is affine: consuming an owner invalidates the source, and unused owned values are destroyed. A borrowed view permits an access but never becomes an independent owner. A moved or destroyed place is uninitialized until a valid new value is assigned. Trivially copyable scalars have value semantics. Explicit shared types are exceptions to exclusive ownership and implement their own checked sharing contracts.

No safe constructs can create a use-after-free, double destruction, out-of-bounds access, forged handle or conflicting mutable aliases, assuming a correct compiler and compatible trusted runtime. Memory safety does not imply absence of deadlocks, algorithmic races, resource exhaustion or application logic bugs.

### 4.2 Source-level rules

```typescript
const user = new User("Andrew");
print(user);                  // inferred read access
rename(user);                 // inferred exclusive access if body writes
const cloned = copy user;     // independent duplication
const owner = move user;      // consumes the owner
print(user);                  // ERROR: use after move
```

The initial rule for an ordinary declaration `const b = a` when `a` is a non-copyable object is a scoped, non-owning alias (not a silent move or clone). This draft choice keeps move costs explicit; if alias escapes or conflicts, compilation fails. A new allocation or an owned return binds its produced owner normally. A scalar assignment copies the value. An owning field initialization, collection insertion or by-value consuming parameter requires a fresh owned expression or explicit `move`/`copy`. `move` cannot consume a borrowed alias. Temporary borrowing through function arguments or field access is implicit; all such operations are explicit in IR.

`copy` must create an independent value. For trivially copyable types it is a value copy; for composed exclusive objects it duplicates the owned graph in the destination domain. A type with external resources or sharing may refuse deep copy or define an explicit checked clone contract; Paper must not silently duplicate file descriptors or preserve cross-domain aliases. Copies must respect export/import policies and allocation failure. Cyclic graphs, back-references and explicitly shared nodes need defined copy semantics or must be rejected in the initial subset.

### 4.3 Inferred access and function contracts

A function parameter of non-copyable type without `move` is a non-owning use. A body that reads a parameter requires read access; a body that modifies it requires exclusive access to the relevant place; a body that stores the parameter in an owning field without explicit ownership transfer is rejected. A consuming signature is explicit:

```typescript
function register(move user: User): void {
    records.push(move user);
}
```

Returning an independent owned result must consume an owned value or produce a fresh result. Returning an inferred borrowed view is permissible only when its origin is a parameter or other provably longer-lived place and the interface records that relationship; returning a view into a local allocation is rejected. For the first implementation, restricting borrowed returns to obvious single-origin access is appropriate; ambiguous signatures should fail with actionable diagnostics. The language does not require user-written reference or lifetime syntax.

Within one place, many simultaneous read accesses or one exclusive write access are allowed, not both. Disjoint fields and proven non-overlapping slices may be accessed independently. An access ends after last use along a control-flow path, not necessarily at lexical block end. Moving/destroying a place, replacing its owner, reallocating a collection or relocating affected storage while an access is live is prohibited or coordinated by the manager. Branches, loops, matches, early returns, closures and exceptions require flow-sensitive analysis. Generic constraints and exported metadata record read/write/access-origin and ownership behavior. A separately compiled callee cannot strengthen an access effect invisibly.

### 4.4 Example diagnostics

```typescript
function bad(): auto {
    const localUser = new User("A");
    return localUser.profile;  // ERROR if result is a borrowed local view
}

function conflict(a: User): void {
    const view = a.profile;
    a.replaceProfile(new Profile());
    print(view);               // ERROR: invalidated view is still live
}
```

The diagnostic SHOULD point at the origin of the access, the conflicting operation and the later use, and suggest an explicit copy, a shorter scope or ownership transfer when appropriate. Escaping closures have inferred capture modes; capture by move must be explicit, captured borrowed data cannot outlive its owner, and async/task captures have additional transferability restrictions.

### 4.5 Cycles and shared ownership

Exclusive ownership must not create self-owning or mutually owning cycles. The first implementation can restrict unsafe recursive graph construction: non-owning links are lifetime-scoped, or represented via checked logical IDs whose resolution may fail. Optional library types `Rc<T>`, `Arc<T>`, `Weak<T>`, immutable shared values and synchronization-backed handles may be added. Reference counting is explicit and may leak if strong cycles are permitted; there is no tracing collector required to recover them. Generational handles into an arena are an alternative for graphs. Domain destruction may free all arena storage, but must not silently skip required resource finalization.

## 5. Resource destruction and errors

Objects are destroyed at deterministic points dictated by ownership and control flow. Destruction calls an optional `drop()` method and recursively releases owned fields according to documented order, including unwinding or early completion paths supported by the runtime. Compiler-generated drop flags prevent destruction of moved or partially initialized fields. Proposed initial order is reverse initialization for locals and owned fields, with the object's `drop()` invoked before field destruction; exact rules must be frozen with the exception model. `drop()` must not resurrect the object, leak a borrowed view, move out fields unsafely or throw new exceptions while unwinding. Destructors are synchronous by default; resource APIs requiring asynchronous shutdown use explicit `close()`/scope protocols.

```typescript
class Connection {
    private transient socket: SocketDescriptor?;
    drop(): void {
        if (this.socket != null) {
            this.socket.close();
        }
    }
}
```

The primary recovery mechanism is a typed union or `Result<T,E>` library abstraction. `try`/`catch`/exceptions may be introduced only with a defined unwinding and cancellation policy; initial builds can support typed results plus abort-on-unrecoverable-panic. A bounds failure, integer overflow or allocation failure must not continue with invalid data. Recoverable errors should be documented in signatures/contracts; failure of a migration or external operation must not masquerade as success. Normal returns and supported unwind paths run required drops. Process kill, power loss and abort do not guarantee destructor completion; durable resources need explicit transactions or recovery logs.

## 6. Effects and asynchronous execution

### 6.1 Effects as inferred contracts

Effects express observable actions in addition to the value type. A function's effects are inferred from its body, calls, declared foreign behavior, captures and the selected memory-manager contract. The analysis computes a conservative fixed point over recursive call-graph components. Exported functions and dynamic calls carry checked summaries. Unknown foreign code is never assumed pure. Explicit annotations restrict a function, and violations are compile errors. The exact syntax for an effect set remains open; `pure` and `local` below are illustrative.

| Effect | Meaning |
|---|---|
| `pure` | No externally observable effects beyond its result; local temporaries may be permitted if unobservable |
| `memory.read(D)` | Reads managed state of domain D |
| `memory.write(D)` | Mutates managed state of domain D |
| `memory.allocate(D)` | Allocates managed data in D |
| `io` | External resource interactions, including network, OS, file or environment |
| `local` | Requires a particular execution context/device |
| `async` | May suspend and resume |
| `unsafe` | Performs operations outside safe semantics |
| `fail` (proposed) | May report a specified recoverable failure |

```typescript
pure function square(x: f32): f32 { return x * x; }
local function sensorValue(): f32 { return device.sensor.read(); }
function load(path: string): auto { return File.read(path); } // inferred I/O
```

Effects are not authorization tokens. An effect-free function with capture data that cannot leave a domain is not automatically transferable. A pure function must not be assumed deterministic across floating-point implementations unless numerical semantics and inputs guarantee it; the scheduler may not duplicate or reorder computations in ways that change observables. Access effects and error effects are relevant for specialization, reordering and remote library dispatch. An async/remote manager cannot silently strengthen a synchronously checked interface: either the type contract allows suspension, a blocking adapter is explicitly chosen, or compilation fails.

### 6.2 `async` and `await`

An async function lowers to a state machine with owned frame fields for values that survive suspension. The type checker rejects captures and live accesses that cannot safely cross suspension or change of thread; scoped local tasks may permit additional accesses when exclusivity is proven. Awaiting a value does not imply moving to a different operating-system thread. Futures/tasks own unfinished work and their cancellation policy must be defined, including dropping active frames exactly once. Structured concurrency is preferred: task scopes join or cancel children before captured state can disappear. An explicitly detached task must own its transferable inputs and cannot borrow enclosing locals.

Scheduling, timers, event loops and I/O executors are replaceable runtime/library services. The language only requires the async semantic contract used by that program; a target without an executor cannot link code requiring it rather than quietly reinterpret semantics.

## 7. Programmable memory domains

### 7.1 Domain identity and boundaries

A memory domain is a logical allocation and access scope managed by a particular manager instance. Domain identity is distinct from manager type: two `HeapMemory` instances are different domains unless explicitly constructed as views of the same domain. The type checker tracks the lifetime and identity of domains, and the runtime enforces instance identity where it cannot be proved statically. Internal objects carry domain affiliation in type/IR metadata or a validated runtime handle as required by the representation.

```typescript
const secure = new EncryptedMemory({ capacity: 1 * MB });

memory (secure) {
    const key = new PrivateKey();
    const wallet = new Wallet(move key);
    wallet.sign(transaction);
}
```

A `memory (manager) { ... }` scope sets the ambient domain for new managed allocations. Allocation context propagates through constructors, collections, nested calls and generic code unless a function explicitly selects a different authorized domain. Stack/register scalars and inline value fields do not automatically become separately allocated objects; the language must distinguish the domain of managed backing storage from temporary computation. A strict isolation/encryption manager might require an additional policy for spills, stack temporaries, register contents and scratch buffers; encrypted storage alone does not provide complete plaintext isolation.

Memory scopes and manager lifetimes are not the same: exiting an allocation-selection scope restores the previous allocation context, while the domain remains alive as long as its valid owning handle and required roots exist. Locals are destroyed according to ownership. Persistent roots owned by a manager may survive the block and can be reopened through a manager API; they do not become free-floating outside owners. Destroying a domain must not invalidate live borrowed access without a checked transition.

### 7.2 No owned escape across domains

Objects remain owned within the domain to which they belong. There must not be a persistent external owner or ordinary field alias into another independent domain. A scoped use from outside may be possible through a manager-authorized borrow/access mechanism with sufficient lifetime and policy checks; it is not external ownership. The initial checker should err on the conservative side and reject arbitrary cross-domain access or storing addresses from different domains.

```typescript
let outside: User;
const arena = new ArenaMemory();

memory (arena) {
    const user = new User("Andrew");
    outside = user;       // ERROR: borrowed alias escapes allocation domain
    outside = move user;  // ERROR: owning move crosses domain boundary
    outside = copy user;  // copies into the destination domain, if policy permits
}
```

The destination domain of a copy must be determined unambiguously from the owning place or an explicit manager context, not inadvertently from the source allocation scope. If it cannot be inferred, a checked library operation such as `destination.copyFrom(source, value)` is more appropriate. A copy must maintain the internal topology of supported owned graphs without preserving unapproved cross-domain links. Local resource, non-exportable, non-copyable and incompatible-layout objects reject copying. Failure must not partially publish the destination or corrupt the source. A manager may permit narrower export transformations, e.g. export a signature but never a private key, through its API.

Moving the owner of an entire domain is different from moving one of its objects outside the domain. A transferable domain may be moved as a unit after active accesses and affine handles have been settled; the objects remain affiliated with the same logical domain. A runtime may change its physical location without changing domain identity, provided the manager supports relocation and the operation is synchronized. A domain manager that does not support transfer, relocation or persistence is still valid.

### 7.3 Logical object identity

Safe Paper does not surface raw addresses as references. An identity-bearing object may have an opaque logical identity understood by its manager. Managers choose direct address representation, relative offsets, index/generation handles, persistent IDs or remote identifiers. A safe program cannot construct or arithmetically modify these internal identities. A relocatable manager can maintain a table like the following (illustrative, not a normative wire format):

```text
Domain identity: D7
Opaque object:   slot 42 / generation 9
Entry:           state=live, type=User, location=RAM/page12/offset128
                 size=48, alignment=8, access_state=exclusive
After eviction:  location=SSD/block31/offset128; logical identity unchanged
```

Bounds, generation, type, domain identity, initialization and access rights must be validated wherever not proven statically. Stale handles are rejected, not rebound to a different object after slot reuse. Generation wrap and handle reuse must have a defined safety strategy. Relative offsets do not eliminate the need for bounds and provenance checks. Internal identities are not general business identifiers; external references such as database primary keys use application-defined stable IDs resolved through manager APIs.

### 7.4 Placement and access leases

Relocation must not invalidate an active native access. A manager can provide a scoped access lease/pin, scoped mapping, or bounded read/write operations. During a mapped lease the manager guarantees that the relevant storage stays valid and that no conflicting access, eviction or reclamation occurs. On release the manager may write back modified data or move it. Native access addresses must never leak to safe source or outlive the lease. A lease spanning an `await`, reentrant callback, external call or relocation barrier is prohibited unless a precise contract makes it safe; first implementation SHOULD prohibit it.

Managers with stable direct addresses may optimize these operations to ordinary machine loads/stores when the compiler proves the conditions. Managers without direct mappings use read/write primitives or batches. A manager can allocate in RAM, on disk, in device memory or on a remote node, but physical placement has different cost and failure modes. Async access and blocking behavior must be declared in its effect contract. Lexical code should acquire contiguous spans for arrays and tensors instead of performing one RPC for each element. The compiler must not reorder or coalesce writes that are observable or cross transactional boundaries.

### 7.5 Candidate library implementations

| Manager | Placement/representation | Optional capabilities |
|---|---|---|
| `HeapMemory` | Native dynamic allocations | Direct stable access, local ownership |
| `ArenaMemory` | Contiguous or segmented arena | Bulk release; deterministic drops where required |
| `PortableMemory` | Relative offsets or logical handles | Relocation, explicit portable snapshots |
| `EncryptedMemory` | Encrypted blocks, controlled plaintext windows | No-export policies, zeroization, authenticated backing |
| `PersistentMemory` | Durable records, pages or mapped file | Commit/rollback, crash recovery, schema upgrades |
| `SnapshotMemory` | Versioned state / copy-on-write pages | Consistent snapshots, rollback |
| `TieredMemory` | RAM plus additional tiers | Admission, eviction, prefetch, capacity quotas |
| `RemoteMemory` | Opaque remote object IDs | Async access, remotely managed lifetimes |
| `ClusterMemory` | Distribution across authorized nodes | Placement, migration, optional replication |

These are example implementations, not mandatory classes in the core standard library. Composition is optional: `EncryptedMemory(new PersistentMemory(...))` is valid only if both implementations declare and uphold the required contract. Some managers cannot be nested, some cannot offer synchronous access, and some cannot be transferred. Every operation must respect all active domain policies; wrapping a non-exportable manager must not make its contents exportable by accident.

### 7.6 Worked tiered-memory example

A manager can enforce a RAM budget, evict unpinned data to a disk-backed store and fault it back into memory when accessed. It can use whole-page or whole-object storage with batching for larger contiguous spans. Candidate eviction algorithms include LRU, frequency/size-aware cost and application hints. Before evicting, the implementation must serialize a consistent state or write dirty pages and handle I/O errors; no access may use the evicted address. It should report physical usage, logical bytes, dirty bytes, hits, misses, bytes transferred and latency. Under pressure it may refuse allocations rather than silently violate a capacity or security limit. The same manager code can treat remote placement as another tier if its valid operation contract supports it; it cannot conceal network failures behind a guarantee of ordinary RAM behavior.

## 8. Memory-manager contract

### 8.1 Compile-time description and runtime implementation

Each manager has a compile-time contract (representation, capabilities, operations, effects, locality, ownership and export policy) plus a runtime realization that manages actual storage and dynamically checks unresolved properties. Static manager selection permits specialization and potentially inlining; dynamic selection requires a common ABI or vtable/dispatch representation with capability checks. A compatible runtime implementation may choose placement at runtime without recompilation as long as it does not change the declared representation or effects. Runtime configuration cannot silently replace a direct synchronous contract with an async, fallible or incompatible one. Dynamic capabilities must be negotiated/validated before operations whose semantics depend on them.

Potential declarative metadata (illustrative JSON):

```json
{
  "name": "portable-memory",
  "managerAbiVersion": 1,
  "representation": "opaque-handle",
  "access": "synchronous",
  "capabilities": {
    "stableMapping": false,
    "scopedMapping": true,
    "relocation": true,
    "snapshot": true,
    "domainTransfer": true,
    "composable": false,
    "threadSafe": false
  },
  "effects": {
    "alloc": ["memory.allocate", "fail"],
    "map": ["memory.read", "fail"],
    "write": ["memory.write", "fail"]
  }
}
```

The compiler must not execute arbitrary untrusted user-supplied code during compilation merely to obtain a layout. Initial contracts should be declarative and checked. A capability declaration states a required behavior, not a cryptographic proof. Trusted primitives or unsafe manager modules are audited and verified through conformance tests. A manager is not necessarily a conventional malloc/free allocator; it may be an object store or virtual address space. The contract still preserves Paper's lifetime invariants.

### 8.2 Proposed logical API

The API below is a design sketch, not the final ABI. Typed `Allocation<T>` and `Field<T,V>` descriptors are compiler-issued or validated opaque values. Field descriptors carry layout/type provenance; managers must not accept arbitrary byte offsets as typed safe field accesses. Native implementations may use byte ranges only through checked intrinsics or `unsafe`.

```typescript
interface MemoryManager {
    allocate<T>(layout: TypeLayout<T>): Result<Allocation<T>, MemoryError>;
    release<T>(move allocation: Allocation<T>): void;
    read<T,V>(object: AllocationView<T>, field: Field<T,V>): Result<V, MemoryError>;
    write<T,V>(object: ExclusiveView<T>, field: Field<T,V>, move value: V): Result<void, MemoryError>;
}
```

Ownership-bearing field reads cannot produce a second owner; the final API distinguishes scoped access, trivial copy, explicit deep copy and removal/move. Likewise replacing a field atomically transfers the new owner and destroys or returns the old one exactly once; on failure the API must define ownership of the supplied value. The generic read/write sketch above stands for those separate checked operations; it is not a license to copy arbitrary `V`. Compiler-issued access views are internal protocol values, not public unsafe reference syntax. A safe manager implementation can delegate to bounded storage primitives, while raw address operations require a trusted native implementation.

Optional interfaces include `ScopedMapping`, `RelocatableMemory`, `SnapshotMemory`, `TransferableDomain`, `ExportableMemory`, `AsyncMemory` and `ThreadSafeMemory`. No manager must implement all of them. Separate async signatures express suspension and explicit failure. Runtime policy can reject operations even when a manager type supports them (e.g. a configured no-export domain). On release, a manager must reject double release, cannot leave a live allocation mapping dangling, and must preserve destruction order. Deallocation generally must be reliable at the logical level; delayed storage reclamation and durable-write failures need explicit policy rather than making an already dropped owner reappear.

### 8.3 Required access modes

- **Read:** validate an initialized place, permit concurrent read access only if contract allows it, produce a scoped view or trivial value.
- **Exclusive mutation:** prevent conflicting readers/writers and any incompatible relocation; preserve type/layout and ownership of fields.
- **Move out:** invalidate the source place and transfer the owner when both domain and type permit it; partial moves require drop flags.
- **Independent copy:** allocate in destination, duplicate allowed state without illicit aliasing, roll back on failure.
- **Release:** consume an owner once and reclaim or retire backing storage according to manager policy.
- **Bulk access:** efficiently expose a bounded span/batch under a valid lease or a block I/O API; it must not return an unchecked raw pointer to safe Paper code.

Synchronization and relocation rules must cover concurrent calls, reentrancy, panics, cancellation and nested scopes. An instance that is not thread safe may only be accessed by its owning execution context or after safe transfer. Adding a thread-safe wrapper is conditional on the inner manager's allowed usage. A manager's physical placement decisions cannot circumvent lexical borrowing or the domain's export restrictions.

### 8.4 Compile-time and runtime decision matrix

| Known at compilation | Runtime choice | Expected lowering |
|---|---|---|
| Stable direct `HeapMemory` contract | Actual allocator addresses | Native layout + direct memory operations after proof/checks |
| Opaque relocatable manager type | RAM or disk location | Handle lookup and scoped map / bulk operations |
| Generic manager parameter | Concrete implementation linked | Monomorphized version or checked generic ABI |
| Dynamic interchangeable manager | Instance selection or placement | Capability-compatible dispatch table |
| Async remote manager | Network routing and availability | Async calls, explicit status, transferable batches |

Two manager-specific instantiations of a function may have different layout and ABI. Cross-manager linkage uses a common representation or explicit conversion, never reinterpretation. Version target layout, descriptor schema and manager ABI. Specialization must preserve the same observable semantics and failure modes as the generic contract; no optimizer can eliminate required policy checks just because storage is local.

## 9. Persistence, snapshots and migration

### 9.1 State versus environment binding

Native descriptors, sockets, thread handles, process-local locks, external pointers, GPU contexts and similar resources are not ordinary portable data. Paper introduces location-bound type declarations and transient fields:

```typescript
local type FileDescriptor;
local type SocketDescriptor;
local type ThreadHandle;

class PortableFile {
    path: string;
    offset: u64;
    mode: FileMode;
    transient fd: FileDescriptor?;

    async suspend(): void {
        if (this.fd != null) {
            await this.fd.flush();
            this.offset = this.fd.position();
            this.fd.close();
            this.fd = null;
        }
    }

    async resume(): void {
        this.fd = await File.openExisting(this.path, this.mode);
        this.fd.seek(this.offset);
    }
}
```

`local` propagates through containing types and generics unless excluded by a valid transient contract. Such values cannot be sent or stored in portable state directly. A transient field belongs to runtime/environment binding, never to the portable snapshot or transfer format. It must start in a defined empty/uninitialized state after restore, and code must not access it before lifecycle readiness. A manager can implement transient storage separately from its portable backing. The file wrapper is illustrative: a production implementation verifies file identity/version, prevents destructive reopen, handles missing files and permissions, and defines concurrent modification semantics. A TCP socket ordinarily cannot be resumed on another machine merely by restoring a descriptor; a protocol-aware client may reconnect and reconcile its session.

### 9.2 Optional lifecycle hooks

| Hook | Meaning |
|---|---|
| `constructor()` | Create fresh application state |
| `beforeSnapshot()` | Prepare a coherent representation; does not necessarily release resources |
| `suspend()` | Quiesce an object, detach environment-bound resources and persist recovery metadata |
| `resume()` | Reacquire declared external resources and establish a new binding |
| `afterRestore()` | Perform validation or post-restore actions after relevant graph/resources are ready |
| `drop()` | Final destruction of an owned live object |

A possible protocol also supports a snapshot-specific completion hook and explicit state codecs/restore adapters when a type cannot use default field serialization. Hooks declare effects, error behavior, dependencies and retry/cleanup policy. The compiler can identify statically known dependencies; runtime object graphs require runtime traversal or registered dependency metadata. Restore uses at least two phases: create identities/initialize portable fields, then reconnect bindings in a valid dependency order. Cycles require a defined multi-phase strategy or rejection. Constructors are not automatically rerun on restored objects; they may cause duplicate allocation or external effects.

### 9.3 Snapshot format and consistency

Portable snapshots include a format/version identifier, domain description, schema/type IDs and versions, object table, stable logical IDs, field encodings, roots and the required graph relationships. Native pointers, virtual addresses, padding, uninitialized bytes, transient fields and arbitrary execution stacks are not serialized as canonical state. Fixed widths and endianness must be specified. A compact same-target image may be an optional separate format only when its layout/ABI contract is compatible. Parsing untrusted snapshots requires limits, type/tag and graph validation, duplicate-ID checks, integrity verification where specified, and rejection of forged external handles. Snapshots of secret domains must honor export policy and may require encryption/authentication; do not assume storage encryption automatically protects snapshot exports.

Quiescent snapshotting is the safe initial strategy: suspend mutating tasks, end outstanding access leases, capture roots and a consistent graph, write output atomically, then resume if required. Copy-on-write or transactional snapshots may allow live mutation as a manager-specific feature with well-defined guarantees. Persistent managers need explicit durability semantics, e.g. acknowledged commits survive supported crash conditions, not just memory writes. Object destruction while a snapshot is active must preserve required historical data or be coordinated. Snapshot and migration are different: creation of a backup does not transfer ownership or require dropping live resources.

### 9.4 Migration protocol

A transferable domain has a state machine such as `active → quiescing → suspended → exporting → imported → ready/active` with failure/rollback paths. To move it to a new process or machine, the implementation coordinates active accesses, stops relevant tasks at supported boundaries, captures state, transmits validated bytes or transfers logical authority, restores the destination, and commits the transfer. There must not be two active exclusive owners after migration. Network partitions require a library-defined authority/epoch/fencing or equivalent protocol; a lost acknowledgment cannot justify the source and destination both resuming. External effects may need idempotency, compensation or a user-visible unresolved state. Migration failure must define whether local authority remains, is released, or requires recovery.

```typescript
const snapshot = await portable.snapshot();
await transport.send(move snapshot); // sends a copy/snapshot, not necessarily authority
// Library-managed migration may transfer the entire domain authority instead.
await migrationService.migrate(move domain, targetNode);
```

A snapshot stores state, not arbitrary suspended machine code, native stacks, open connections or pending RPCs. To migrate computation, a library can schedule restartable tasks or explicit serializable continuations whose code/version and state schema are available on the target. Cross-architecture execution requires target-compatible compiled code and a portable data representation. This is possible by design but not provided automatically for every function.

## 10. Concurrency and message passing

### 10.1 Tasks, threads and messages

Paper's primary concurrency abstraction is asynchronous typed messaging between isolated execution contexts, borrowing the ergonomics of event-driven runtimes without shared-memory-by-default semantics. An OS thread, executor task, process or external worker may implement the endpoint contract. These are not necessarily equivalent in failure, locality or latency; the public implementation declares its behavior.

```typescript
type WorkerMessage =
    | { type: "process"; data: Buffer }
    | { type: "shutdown" };

const worker = new Thread<WorkerMessage>(async inbox => {
    for await (const message of inbox) {
        switch (message.type) {
            case "process":
                process(message.data);
                break;
            case "shutdown":
                return;
        }
    }
});

await worker.send({ type: "process", data: move buffer });
```

This example assumes the endpoint's channel can accept ownership in the source domain or a compatible domain transfer. Cross-domain copy/import is required when the channel cannot adopt the original domain. A `move` between threads does not erase the domain identity. Zero-copy messaging is possible only when the allocation can remain valid in an admitted shared address space or transferable domain, the sender relinquishes all relevant ownership/access, and the receiver can safely accept it. Across a network a transport may copy bytes or transfer a remote authority/handle; it does not magically preserve a physical address.

### 10.2 Transfer properties

The compiler derives properties analogous to Send and Sync from fields, captures, manager contracts and resource locality. These are trusted constraints, not empty user-implementable structural interfaces. A uniquely owned value may be transferable but not safe to access concurrently. An immutable shareable value still requires an appropriate lifetime protocol. A local native descriptor is not transferable unless a trusted explicit capability implements a valid handoff. A domain with non-thread-safe internals can be moved to another context only if its thread-affinity contract allows that transition and it is not actively used elsewhere.

### 10.3 Channels and failure

A channel declares message schema, capacity, send semantics, receiver ownership and closure behavior. Bounded queues and backpressure are preferred; an unbounded policy is explicit and may run out of memory. Once an ownership-consuming send begins, it must be clear when the transfer commits. A failed enqueue should return the undelivered owner or explicitly drop it according to a documented API; cancellation cannot leave two owners or leak the value. On successful send the endpoint owns the message until delivery or destruction. Closing an endpoint resolves pending send/receive operations and destroys or returns queued owners according to its contract. Ordering and parallel receiver semantics are specified by the channel implementation. Request/response can be library sugar using correlation IDs and typed reply channels; timeouts and cancellation are explicit.

### 10.4 Shared memory

Optional library types include `Atomic<T>`, `Mutex<T>`, `RwLock<T>`, `Rc<T>`, `Arc<T>`, `Weak<T>` and `Channel<T>`. The compiler verifies their safe interfaces and enforces that protected data access cannot escape a guard's lifetime. Atomic ordering (e.g. relaxed, acquire, release and sequentially consistent) must map correctly to LLVM and target behavior; a documented safe default is required. Higher-level locks may deadlock; memory safety does not guarantee deadlock freedom or eliminate logical race conditions. Ordinary non-atomic shared mutable access is rejected. Lock guards must not cross suspension or thread boundaries unless their contract permits it. Distributed shared state is not implicitly made atomic by a local mutex; use a library-provided distributed protocol.

## 11. Distribution and compute libraries

### 11.1 No built-in distributed runtime

The core language provides memory domains, manager contracts, typed ownership transfer, effects, portable state hooks, async and a task/message model. Cluster membership, placement, scheduling, consensus, protocol negotiation, replication, retries, remote object lifetime, GPU code deployment and failure recovery belong to external libraries. There is no required `compute` statement or core cluster manager. A future language extension is considered only when the necessary safety or expressiveness cannot be provided through the existing primitives.

```typescript
import { ClusterMemory, ClusterCompute } from "@distributed/runtime";

const memory = new ClusterMemory(config.nodes);
const cluster = new ClusterCompute(config.nodes);

memory (memory) {
    const task = new TransformTask(input);
    const result = await cluster.execute(move task);
    print(result);
}
```

This example is a possible library interface: cluster and manager ownership/export contracts must be compatible. Libraries should ship target-compatible kernels or compiled task implementations, not arbitrary native pointers. A task may need explicitly declared capture/input schemas, allowed effects, required accelerators and code IDs. A compiler-generated descriptor for a transferable closure or function can enable this without prescribing a scheduler. `pure` alone does not imply remote portability, replay safety, ability to access a domain or deterministic results across targets.

### 11.2 Data and compute placement

A library may choose to move data to computation, move computation to data, or implement a hybrid policy based on data sizes, compute cost, available RAM/VRAM, communication cost and topology. For managed arrays, batched spans or tensor kernels are essential to avoid a remote lookup per scalar access. Remote functions need authorized data, compatible versions and explicit error/retry semantics. A library may transparently page between RAM and disk within a declared blocking contract; async network access needs corresponding async effects and cannot silently turn every local read into a suspension. The type system must prevent migrating a `local` resource or consuming a value with a live incompatible access.

### 11.3 Inference and numerical workloads

The motivating workload is neural-network inference on heterogeneous nodes. A library can place weights and KV cache in RAM, VRAM, disk or multiple machines. It may group layers, ship activations between nodes, prefetch weights, and schedule matrix multiplication near resident tensors. A neutral source program can retain the same algorithm while configuration changes placement:

```yaml
# Hypothetical external runtime configuration; not Paper language syntax.
memory:
  policy: hierarchical
  tiers:
    - type: vram
    - type: ram
      limit: 32GB
    - type: ssd
      limit: 500GB
    - type: cluster
compute:
  policy: prefer_data_locality
  devices: [node-1/gpu-0, node-2/gpu-0, node-3/gpu-0]
```

Pipeline parallelism splits layers; tensor parallelism splits operations and needs communication primitives; data parallelism distributes independent inputs and may replicate weights. None is automatically derivable from arbitrary scalar code. High-performance inference requires efficient tensor layouts, specialized kernels, prefetching, batching, synchronization, accelerator code generation or external libraries. Paper's role is to make the necessary storage and execution abstractions expressible safely and independently of the algorithm. The example is not a claim that inference on a cluster always outperforms a single machine, or that SSD bandwidth can substitute for VRAM without latency cost.

### 11.4 Failure model

Distributed memory is not reliable local memory. Libraries must define partial failure, network partitions, loss of a node, remote object expiry, timeout, retries, consistency and authority revocation. A failed write may have an uncertain outcome. Retrying external side effects is not safe unless operation is idempotent or coordinated. Exactly-once execution is not an implicit language guarantee. A snapshot of state is not a complete recovery guarantee when external dependencies are missing. Configuration must enforce export restrictions and data residency when required; an execution scheduler cannot move secrets merely for convenience. Resource quotas, authentication and encrypted transport are library/runtime responsibilities, while Paper ownership/effects constrain legal code-level access.

## 12. Unsafe operations and security

Raw machine pointers (normally virtual addresses on hosted targets), pointer arithmetic, unchecked memory interpretation, arbitrary MMIO, foreign ABI calls and trusted manager internals are available only in explicitly marked `unsafe` code or compiler-provided trusted intrinsics. No source-level pointer or reference operator is needed in ordinary safe Paper. Passing through `unsafe` does not suspend unrelated type or ownership checks; unsafe operations have specific preconditions the author must uphold. Safe wrappers validate bounds, alignment, lifetimes, initialized bytes, transferability and any foreign behavior. A safe public wrapper must not leak raw pointer authority even if it internally uses it.

```typescript
unsafe {
    const ptr = Pointer.fromAddress<u32>(address);
    ptr.write(0xFF);
}
```

On an MMIO/embedded target, physical address access is available only through target-specific primitives and appropriate hardware rules; host virtual addresses are not interchangeable with physical locations. Foreign C ABI calls require explicit ownership conventions for borrowed/owned inputs, callbacks and return values, allocator pairing, nullability and thread guarantees. Untrusted plugins are not automatically sandboxed. Compiler/runtime verification and external process isolation are separate mechanisms.

An encrypted memory manager can encrypt at rest and restrict plaintext windows; an active calculation normally needs plaintext or specialized hardware/cryptographic computation. Claims about secrecy must consider CPU registers, stack spills, cached pages, debugger/crash dumps, swapping, copies, side channels, keys, authenticated encryption and nonce correctness. Zero-on-release requires a suitable non-elidable clearing primitive and a threat model; it does not erase every historical copy or prove protection against hardware attacks. Manager policy should allow denying export, snapshots, transfer and logging. Secret-bearing objects must not be inadvertently placed in unprotected domains by copy or nested allocations. A validated safe wrapper for a trusted manager is not a proof of cryptographic security.

## 13. Compiler architecture

### 13.1 Toolchain decision

The first compiler is a Node.js/TypeScript application. It may use libraries for lexical/parsing infrastructure, diagnostics, graph traversal, CLI, testing and tooling. The initial prototype can parse a strict common subset with the TypeScript Compiler API, then introduce the required grammar extensions using a maintained fork or a dedicated parser. Do not rely on regex substitutions that change tokenization or diagnostics. The TypeScript type checker may assist the supported syntax, but cannot be the authoritative checker for Paper ownership, effects, domain identity, layout and resource locality. Unsupported constructs must be errors. There is no generated Rust or C++ intermediate source; use explicit Paper IR and LLVM IR directly. Node.js is a compiler host, not a dependency of generated native programs.

```mermaid
flowchart TD
  A[Source files] --> B[Lexer / parser / AST]
  B --> C[HIR: names, types, declarations]
  C --> D[MIR: typed control flow and accesses]
  D --> E[Ownership / domains / lifetimes / effects]
  E --> F[MIR drop elaboration and transformations]
  F --> G[LIR: layouts, ABI, manager specialization, SSA]
  G --> H[LLVM IR .ll]
  H --> I[LLVM bitcode .bc]
  I --> J[Optimizer / machine code / linker]
  J --> K[Native binary + selected runtime libraries]
```

### 13.2 Passes and invariants

| Pass | Input → output | Key invariant |
|---|---|---|
| Parse | Text → AST | Full source spans, no silent reinterpretation |
| Resolve | AST → bound AST/HIR | Every name resolves to a declaration or diagnostic |
| Type checking | HIR → typed HIR | All concrete types/constraints resolved, no dynamic `any` |
| Desugar | typed HIR → MIR | Explicit evaluation order, control-flow blocks, places and operations |
| Ownership and domains | MIR → checked MIR | Every owner/access valid, no illegal escape/transfer |
| Effects | MIR/summary graph → checked MIR | Callee/capture/manager effects conservatively represented |
| Async/closure transforms | checked MIR → checked MIR | Frame/capture lifetimes, cancellation and ownership retained |
| Drop elaboration | checked MIR → elaborated MIR | Exactly-once destruction on supported control paths |
| Specialization | MIR → specialized MIR/LIR | Manager and generic contracts preserved |
| Layout and lowering | checked MIR → LIR | ABI, object representation and checks fully specified |
| Codegen | LIR → LLVM IR | No undefined operations for valid inputs, valid LLVM IR |
| Link | Objects + runtime → artifact | Compatible ABI, target and required symbols/capabilities |

Type and effect inference may need a joint constraint fixed point before final checking. The pipeline is conceptual rather than hardcoding one pass for each concern. IR-changing transformations must be verified, and some analyses must be rerun after inlining, async lowering or specialization. Cross-module checks read verified interface metadata; public dependencies must not bypass ownership checks. Compiler diagnostics should retain source mappings through HIR/MIR/LIR.

### 13.3 Repository structure (proposed)

```text
paper-lang/
  docs/                     # specification, design notes, RFCs
  packages/
    parser/                 # parser + source locations
    ast/
    hir/
    type-checker/
    mir/
    ownership/              # access and lifetime analyses
    effects/
    memory-model/           # manager contracts, domains
    lir/
    llvm-backend/
    cli/
    language-server/        # after syntax and diagnostics stabilize
  runtime/
    core/                   # native minimal ABI and intrinsics
    heap/
    arena/
    threading/
  stdlib/
    collections/
    io/
    async/
    sync/
  examples/
  benchmarks/
  tests/
    syntax/
    compile-pass/
    compile-fail/
    execution/
    ir/
    manager-contracts/
    integration/
```

Start with a small monorepo or even fewer packages while iterating; directory separation is an architectural guide, not mandatory modularity on day one. Distributed runtime and GPU integration are independent libraries/repos. Avoid requiring a separate service to compile or run a minimal program. A native runtime can be bootstrapped in a small trusted implementation language (e.g. C with an explicit ABI or low-level LLVM) and migrated to Paper where feasible; that is distinct from generating another source language as the compiler backend.

## 14. Intermediate representation

### 14.1 Why a Paper IR is required

LLVM IR models low-level operations, but does not know Paper's owner graphs, domain-bound identity, language-level lifetimes, effect contracts or resource migration rules. Emitting LLVM directly from AST would lose those semantics before they can be checked and transformed. Paper should implement a typed IR in TypeScript with explicit discriminated unions and verifier functions. Initially it is an in-memory data structure, with a human-readable dump and deterministic JSON/debug serialization; do not prematurely stabilize a binary IR format. Every IR node carries or maps to a source position. IDs should be deterministic within a compilation unit; persistent public interface/schema IDs need a separately versioned definition.

### 14.2 HIR (High-level Intermediate Representation)

HIR preserves semantic structure: resolved modules, symbol IDs, generic parameters, instantiated or abstract types, classes/fields, functions, effect constraints and lexical allocation-context nodes. It removes parsing ambiguity. It should retain enough information to diagnose inferred `auto` and to show why a function became mutating or effectful. Source syntax sugar (e.g. optional chaining) is elaborated before MIR. A class method is resolved to the applicable implementation or checked dispatch contract. HIR does not contain physical addresses.

### 14.3 MIR (Mid-level Intermediate Representation)

MIR is a typed control-flow graph. It explicitly represents values, places, projections, owners, domain affiliations, access tokens, effects, allocation operations, calls and terminators. Use a simple mutable-local CFG initially, rather than forcing all addressable places into SSA before ownership analysis. SSA can be used for temporaries where convenient and promoted after checks. A place denotes an addressable logical location (local, owned field, indexed element); it is not a source-level or machine pointer.

Illustrative instruction vocabulary:

| Category | Operations |
|---|---|
| Locals | `local.declare`, `init`, `assign`, `invalidate` |
| Domain | `domain.enter`, `domain.leave`, `domain.create`, `domain.transfer` |
| Ownership | `alloc`, `move`, `copy`, `drop`, `drop_if_initialized` |
| Access | `access.begin.read`, `access.begin.exclusive`, `access.end`, `project` |
| Data | `load`, `store`, `replace`, `bounds.check`, `tag.check` |
| Calls | `call`, `invoke`, `call.indirect` |
| Control flow | `goto`, `branch`, `switch`, `return`, `fail`, `unreachable` |
| Async | `await`, `suspend`, `resume`, `cancel.cleanup` |
| Transfer | `message.send`, `message.receive`, domain-aware import/export contracts |

Not every library operation needs a dedicated opcode. For example, message send/receive may initially be ordinary checked calls carrying transfer and async effects. Use intrinsic instructions only for semantics that require verifier participation. Memory domain identity and owner relationships must survive lowering into the verifier's checked form. Effect and access metadata are internal facts, not user-writeable optimization promises.

Example lower-level flow for a write function (schematic):

```text
func @rename(user: place<User>, name: place<string>) -> void
  contract: user=exclusive, name=read; effects={memory.write, memory.read, memory.allocate, fail}
  bb0:
    %a = access.begin.exclusive user, field=name
    %b = access.begin.read name
    %tmp = copy %b into domain(user)     ; fallible owned result
    access.end %b
    replace %a, move %tmp               ; drop old string exactly once
    access.end %a
    return
  ; failure path must end both accesses and drop any initialized temporary
```

### 14.4 TypeScript implementation sketch

The below describes *compiler implementation data*, not Paper surface syntax. Use typed IDs or branded numbers, arrays/maps, explicit tagged unions and diagnostics rather than dynamic class hierarchies. Refactor once the verifier grows.

```typescript
type Id<K extends string> = number & { readonly __kind: K };
type TypeId = Id<"type">;
type LocalId = Id<"local">;
type BlockId = Id<"block">;
type DomainId = Id<"domain">;
type AccessId = Id<"access">;

type Projection =
  | { kind: "field"; index: number }
  | { kind: "index"; local: LocalId };

interface Place {
  root: LocalId;
  path: readonly Projection[];
}

interface Local {
  id: LocalId;
  type: TypeId;
  domain?: DomainId;
  sourceSpan: number;
}

type Operation =
  | { op: "move"; from: Place; to: Place }
  | { op: "copy"; from: Place; to: Place; domain: DomainId }
  | { op: "borrow"; place: Place; access: AccessId; exclusive: boolean }
  | { op: "endAccess"; access: AccessId }
  | { op: "drop"; place: Place };

type Terminator =
  | { op: "goto"; target: BlockId }
  | { op: "branch"; condition: LocalId; yes: BlockId; no: BlockId }
  | { op: "return"; value?: LocalId };

interface BasicBlock {
  id: BlockId;
  operations: Operation[];
  terminator: Terminator;
}
```

A real IR needs call/exception/failure edges, constants, allocation, typed values, layout-independent projections, dynamic domain parameters, suspension and access provenance. The example is deliberately small. The final IR verifier should be able to consume an IR fixture independently of the parser, report invalid moves/accesses and produce reproducible snapshots for tests.

### 14.5 Ownership/lifetime algorithm for the initial checker

1. Construct CFGs and identify places and projection overlap. Treat unknown indices as potentially aliasing; prove disjointness only with sufficient information.
2. Compute forward definite/maybe initialization and move state with a worklist; branch joins preserve safety (a place is definitely initialized only on all incoming reachable paths). Track partial moves where supported; initially reject overly complex partial move cases.
3. Build read/exclusive access constraints from calls, aliases and projections. Associate each access token with an origin and region/domain. Infer lifetimes over control-flow points using backward liveness and constraint propagation; a view must not outlive or cross invalidation of its origin.
4. Check accesses, writes, moves, frees, reallocation and domain transitions against live constraints; enforce manager locality and effect summaries.
5. Infer function contracts and propagate through strongly connected call-graph components, widening conservatively or require annotations for unsolved cases. Public exported functions use stable summaries.
6. Elaborate destruction using move state, initialized-field masks, and explicit cleanup blocks on early return/error/cancellation paths. Check every reachable exit.
7. Verify MIR invariants again after transforms; prohibit lowering to native code if checks fail.

Borrow inference is not trivial or unconstrained: some safe programs will be rejected until the checker can prove them. The appropriate failure is a diagnostic requiring a clearer access pattern, explicit duplication or a constrained API — not automatically introducing reference counting or relaxing safety. Formalizing the core subset and constructing adversarial negative tests are more important than quickly accepting every TypeScript idiom.

### 14.6 LIR (Low-level Intermediate Representation)

LIR lowers manager-aware operations to concrete ABI operations, data layout and checked memory access. It can use SSA registers and explicit blocks, block arguments or phi nodes. It contains fixed integer/floating types, addresses internal to code generation, explicit size/alignment, call conventions, checked arithmetic, panic/error edges and concrete dispatch. For direct memory, a proven access lowers to pointer/load/store; for opaque manager memory, operations lower to resolve/map/unmap or runtime calls. For dynamic dispatch, use a versioned compatible interface. LIR verifier must ensure every access requiring a lease is dominated by acquiring it, lease release occurs on every exit, and no internal pointer survives an invalidating operation. It must not reintroduce raw pointer access bypassing effects. LLVM-specific machine-independent optimizations follow after language invariants are preserved.

### 14.7 Specialization and separate compilation

Generic functions can be monomorphized over ordinary types and manager contracts when known, then optimized using layout/capability information. Avoid combinatorial growth with deduplicated instantiations and a generic dispatch path where valid. Interface metadata records generic constraints, effects, domain parameters, access origins, transfer behavior, ABI and schema versions. Cross-module optimization must respect these contracts; an implementation change that adds effects or changes an exported layout can require recompilation. Debug IR is not a stable portable artifact until a versioning specification is written; source or versioned interface artifacts are authoritative.

## 15. Lowering to LLVM

### 15.1 Initial backend

Generate textual LLVM IR (`.ll`) for easy inspection and assemble to LLVM bitcode (`.bc`) with the LLVM tools. This avoids native Node.js bindings in the first compiler. Later the backend can use maintained bindings or other suitable LLVM frontend APIs, provided the same verified Paper IR is the input. No intermediate Rust/C++ source is necessary. A tiny example (unchecked modular integer addition at LLVM level; a safe checked Paper addition may require overflow checks):

```llvm
define i32 @add_unchecked_wrapping(i32 %a, i32 %b) {
entry:
  %result = add i32 %a, %b
  ret i32 %result
}
```

Example tool invocations with a compatible LLVM/Clang installation:

```bash
llvm-as program.ll -o program.bc
opt -passes='default<O2>' program.bc -o optimized.bc
llc -filetype=obj optimized.bc -o program.o
clang program.o -o program # link required Paper runtime libraries when used
```

Pin a tested LLVM version and target triple, use supported tool invocations, verify emitted modules, run tests at multiple optimization levels. The target data layout specifies widths, alignment and byte ordering; LLVM bitcode can include target-dependent assumptions and is not guaranteed to be an architecture-neutral portable executable format. Recompile from Paper source or an explicitly supported neutral Paper IR for other targets. The language permits targets such as x86-64, ARM/AArch64, RISC-V and WebAssembly where LLVM/toolchain/runtime support exists; initial development should pick one known target and expand systematically. A freestanding target uses the same language with only its available libraries and target facilities, not a separate profile.

### 15.2 Safety-preserving code generation

- Arithmetic overflow checks, array bounds, union tags, nullability and initialization checks must be implemented or removed only with a valid proof. LLVM poison/undefined behavior must not be used as a safe-language result. For checked arithmetic, use overflow intrinsics or an equivalent verified sequence.
- Emit pointer attributes, alias scopes, `noalias`, alignment, `inbounds`, and optimizer promises only when their precise LLVM preconditions are established. Ownership source rules alone are not blanket permission to add every aliasing attribute.
- Native object layout is a target property; portable state encoding is separate. Zero-size types, over-aligned structs, padding and object identity need documented rules.
- Generic or managed accesses may require runtime checks. Specialization may eliminate redundant checks, not export policies or observable failure behavior.
- Threading/atomics must follow a defined memory model with correct lowering; volatile or MMIO semantics are separate from atomics.
- Async frames are emitted with explicit states, owned fields and cleanup; native unwind/personality or abort policy must be selected rather than mixing incompatible models.

An optional later tensor library can target specialized kernel code or MLIR/tensor lowering independently of the core scalar backend. The language does not require MLIR or a GPU compiler for ordinary programs.

## 16. Runtime and ABI

### 16.1 Minimal required contract

The runtime supplies only operations a program needs: native allocation/free, fatal diagnostics or failure handling, basic initialization, manager-dispatch ABI and checked helpers as appropriate. Async/thread/channel, files, network, snapshots and compute scheduling may be linked library features. A program that only manipulates native values need not depend on heap allocation or an async executor. A toolchain may provide target-specific startup glue. Link-time dead stripping/specialization should remove unused facilities, but the project should measure rather than promise zero overhead in every configuration.

There is one universal Paper language profile. Target data layout/CPU features, supported platform facilities and chosen libraries are configuration. If an operation is not supported on a target, compilation/linkage must report the missing capability or dependency rather than silently switch to a different source semantics. Distributions or optional language extensions should be versioned separately and must not weaken base-language safety.

### 16.2 Manager ABI principles

Define a versioned native ABI (e.g. C-compatible vtable for dynamic managers) for allocation/read/write/map/unmap/drop/copy plus optional capability tables. Context pointers and raw mapped spans are internal to the trusted ABI. The checked runtime handle includes enough provenance to resolve/validate the correct domain, type and generation where needed. Operation result/ownership conventions are explicit. Native representation cannot be guessed from the public type name; it depends on target and manager contract. Do not encode host addresses in portable formats. Runtime callbacks must preserve reentrancy rules, thread restrictions, lease lifetime, and error behavior. The final ABI layout, stable module metadata format, allocation identifiers and padding are deliberately unresolved until proof-of-concept benchmarks.

### 16.3 Faults and memory accounting

The runtime/manager reports allocation failure, invalid manager/version, capacity limit, failed import/export, unsupported operation, closed domain and asynchronous I/O failure through defined paths. Use a coherent convention (typed status/result or fatal path for invariant violation) and never return dangling references. For performance observability, optional instrumentation should count allocations/releases, retained bytes, live roots, mapped/pinned bytes, residency by tier, copies/moves, queues, and time/bytes for transport. Instrumentation must not leak sensitive state. Debug builds can add generation, domain and access assertions while optimized builds elide statically redundant checks. Resource limits are not automatically enforced by memory safety; managers and applications must support appropriate limits.

## 17. Modules, packages and tooling

Use an explicit static module graph and package metadata. Proposed compiler CLI (not implemented):

```bash
paper check src/main.paper
paper emit-ir src/main.paper --stage mir
paper build src/main.paper --emit llvm-bc
paper build src/main.paper --target x86_64-unknown-linux-gnu -O2
paper run src/main.paper
paper test
```

The `.paper` extension, command names and manifest format are provisional. A package manifest should eventually identify compiler compatibility, dependencies, native runtime requirements, target capabilities, manager contracts and external linkage. An interface artifact (provisional `.pmi`) can expose exported types, effects, ownership, domain/access contracts and ABI/schema versions without shipping implementation source. Build caches include compiler/LLVM versions, target, flags and dependency interface hashes. A separate compilation cache cannot ignore manager specialization inputs. Reproducible builds, source maps/debug info, human-readable HIR/MIR/LIR dumps, diagnostics with suggested fixes, formatter and language server are valuable after the grammar stabilizes. Package management should initially reuse the host build ecosystem for compiler dependencies, while compiled Paper libraries use native/static artifacts rather than require npm at runtime.

## 18. Implementation roadmap

### Stage A — semantics and native compiler baseline

- Freeze a small source subset: modules/functions, integer and boolean values, arithmetic, conditionals, loops, struct fields and fixed arrays.
- Implement parser, type checker, HIR, CFG MIR and testable textual IR dumps.
- Implement LIR/LLVM textual generation, assembler/optimizer integration, link/run on one target, source diagnostics.
- Establish spec-based compile-pass and compile-fail tests before expanding syntax.
- Exit test: identical result in checked debug and optimized native builds for generated arithmetic/control-flow cases, including defined failure on invalid operations.

### Stage B — ownership and deterministic destruction

- Choose and test alias/assignment semantics, explicit `move`/`copy`, value classes, strings and dynamic arrays.
- Implement definite initialization and move analysis, conservative access/lifetime constraints, explicit destruction and cleanup paths.
- Test nested objects, early returns, branch joins, loops, partial initialization, failed allocations and illegal accesses.
- Exit test: native program with nested allocations and deterministic destructor log; compiler rejects deliberate use-after-move, invalidated aliases and double-owner creation.

### Stage C — programmable memory (signature feature)

- Implement domain identity, ambient allocation context and cross-domain escape checks.
- Establish minimal versioned manager contract and compile-time descriptions. Implement `HeapMemory`, `ArenaMemory` and an opaque handle test manager.
- Implement manager specialization and a generic compatible dispatch path; explicit cross-domain copies, direct and mapped access contracts.
- Add budgeted RAM/SSD prototype and stable logical identity through relocation; start with quiescent or scoped mapping, not fully concurrent compaction.
- Exit test: same algorithm runs with direct heap and a manager under a strict measured RAM budget; fault-in/eviction and invalid handle tests pass.

### Stage D — effects and concurrency

- Infer/export effects and access summaries; explicit `pure` checks, external-call contracts.
- Implement async state machines, cancellation/drop behavior, bounded typed channels and safe ownership transfer.
- Add thread portability/shareability checks and minimal atomic/synchronization libraries.
- Exit test: typed producer/consumer pipeline with exact resource cleanup; illegal captures and shared mutation rejected; failure/cancellation tests pass.

### Stage E — persistence and portable state

- Define portable encoding and type/resource locality; `local`, `transient`, lifecycle hooks, root graph handling.
- Implement coherent snapshot/restore; optional persistent manager with durable commit policy and crash tests.
- Test round-trip graphs, invalid input, schema/version rejection, domain transfer and external resource restore failures.
- Exit test: process restart restores a dataset from persisted state while explicit location-bound resources are reconstructed; stale ID or incompatible schema fails safely.

### Stage F — external distributed libraries

- Separate repository/library: remote/cluster manager, typed transport, distributed ownership authority, cancellation and recovery.
- Execute explicitly transferable tasks close to data, batch remote operations, validate effects and code/schema versions.
- Demonstrate a numerical workload over two local processes and then two nodes. Simulate disconnect/failure, avoid duplicate ownership.
- Optional tensor library: layer placement, weight offloading, device-aware buffers and GPU kernels. Compare to a relevant baseline; report throughput and traffic rather than promise linear scaling.
- Exit test: one algorithm runs with local and distributed placement policies, with explicit correct failure semantics. The core compiler does not need a cluster scheduler.

Stages are dependency milestones rather than date promises. Early prototypes of domains and effects should inform the design of core ownership types even if full implementations come later. Do not claim production memory safety or distributed persistence based on a single demo.

## 19. Conformance and benchmarks

### 19.1 Acceptance matrix

| Category | Positive test | Negative/failure test |
|---|---|---|
| Types | Inferred `auto`, union narrowing, generic instantiation | Ambiguous auto, invalid conversion, unsupported dynamic JS |
| Ownership | Valid move/copy, read/exclusive calls | Use after move, two owners, conflicting mutable access |
| Lifetime | Short non-owning alias, returned parameter view | Return local view, escaping capture, invalidated slice |
| Initialization | Full and valid conditional initialization | Read uninitialized value, partial move misuse or double drop |
| Domain | Local allocation, authorized deep copy, whole domain move | External owned alias, wrong-domain handle, no-export copy |
| Manager | Static and dynamic compatible dispatch | Incompatible capabilities, missing ABI, stale generation |
| Relocation | Unpinned data moves, pinned access remains valid | Evict during active lease, pointer escape, concurrent reclaim |
| Async | Owned frame/cancellation cleanup | Borrow across prohibited suspension, invalid task capture |
| Threading | Bounded channel move, synchronized shared object | Unapproved local resource send, conflicting shared mutation |
| Snapshot | Valid round-trip and resource resume | Malformed data, transient handle present, unsupported schema |
| Persistence | Durable acknowledged commit and recovery | Interrupted write, full disk, corrupted journal |
| Distribution | One authority after successful migration | Lost acknowledgment, partition, interrupted restore |
| Native safety | Correct code at -O0 and -O2 | Out of bounds, overflow, invalid tag, allocation failure |

### 19.2 Testing methodology

Use unit tests for compiler data structures, IR verification and individual analyses; golden diagnostics and IR dumps; compile-fail tests; execution tests; allocation/drop counters; property-based generation of small programs; randomized copy/transfer/move/access graphs; fuzz parser and snapshot decoder with malformed input; verify LLVM modules and exercise optimized code. Compare a simple reference interpreter of the checked IR against native execution on the supported subset if feasible. Native sanitizers and allocator instrumentation provide complementary evidence, not proof of language safety. Manager contract tests must cover failures, partial initialization and concurrency; distributed library tests must simulate delays, disconnects, duplicate messages and recovery. Public guarantees should be narrowed to the implemented/tested subset until stronger validation exists.

### 19.3 First meaningful demonstration

Use a deterministic dataset processing or tiled numeric workload. Run the identical pure calculation with a native heap manager and a tiered RAM/SSD manager under a budget below the dataset size. Include a persistent snapshot/restore demonstration. Illustrative source:

```typescript
function sum(data: i64[]): i64 {
    let total: i64 = 0;
    for (const value of data) {
        total += value;
    }
    return total;
}
```

A benchmark needs an implementation that obtains bounded bulk access spans; an iteration over a managed vector must not allocate the full dataset on heap by accident. Record correctness, target, compiler flags, dataset size, logical/physical resident bytes (including overhead), allocations, copy volume, native overhead relative to direct memory, disk/remote bytes, cache hit/miss counts, wall time and throughput. Compare estimates with actual peak RSS, not only manager-reported capacity. Run multiple repetitions and disclose hardware. A later compute demo partitions an operation graph across two nodes and evaluates latency, transfer costs and fault behavior. Benchmarks are planned, not measured in this draft.

## 20. Open decisions

The following are deliberately not silently fixed by this draft. Resolve them in small RFCs and tests while implementing the initial subset.

| Topic | Question / proposed starting point |
|---|---|
| Grammar | Extend subset/fork vs dedicated grammar; contextual keyword policy; exact source extension |
| Alias semantics | Scoped non-owning aliases by default; borrowed return syntax/diagnostic when inference is ambiguous |
| Deep copy | Exact rules for graph cycles, shared values, anchors/IDs and resource-specific clone contracts |
| Class semantics | Layout, methods/inheritance, virtual calls; begin with non-inheriting classes and structural interfaces |
| Type inference | Integer default, numeric widening, `number` alias, `auto` in generic and recursive signatures |
| Strings | UTF-8 byte/scalar indexing and `length` semantics |
| Arithmetic | Checked integer failures, explicit wrapping/saturation, float environment |
| Domain tracking | Static generative identity versus runtime identity checks; precise cross-domain scoped access |
| Manager ABI | Handle layout, capability metadata, dynamic dispatch, typed field and bulk lease representation |
| Failure | Result/error ABI, allocation failure, panic and optional exception/unwind semantics |
| Effects | Explicit syntax for sets, polymorphic summaries, locality and effect interaction with generic managers |
| Async | Executor integration, cancellation, structured scopes, lease/lock restrictions across suspension |
| Persistence | Canonical type/schema IDs, snapshot encoding, migration adapters, identity and atomic commit semantics |
| Transient storage | How managers physically separate bindings; hook order, retry, failure and cleanup |
| Runtime implementation | Minimal trusted implementation and bootstrap/self-hosting strategy |
| Package ABI | Module format, symbol/version compatibility, target and manager specialization hashes |
| Distribution | External library's authority protocol, transport, restartable tasks, accelerator compatibility |
| Formal safety | A precise core operational semantics, proof/test boundary for compiler and trusted manager code |

## 21. Reference material

These are implementation references, not dependencies on the language semantics of another project:

- TypeScript Compiler API: [Using the Compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API) — parser/AST tooling and compiler API reference.
- LLVM: [Language Reference](https://llvm.org/docs/LangRef.html), [LLVM Assembler](https://llvm.org/docs/CommandGuide/llvm-as.html), [Static Compiler](https://llvm.org/docs/CommandGuide/llc.html), [LLVM Bitcode format](https://llvm.org/docs/BitCodeFormat.html), [Opt](https://llvm.org/docs/CommandGuide/opt.html) — target IR and toolchain.
- Rust Compiler Development Guide: [MIR borrow check](https://rustc-dev-guide.rust-lang.org/borrow_check.html) — relevant flow-sensitive analysis reference; Paper is not a Rust transpiler.
- MLIR: [Bufferization dialect](https://mlir.llvm.org/docs/Dialects/BufferizationOps/) — optional future reference for specialized tensor compilation, not a mandatory core dependency.

---

Paper should stay small at its core: define typed values, safe ownership, programmable domain boundaries and inferred effects. Let library authors decide how physical memory, storage, devices and clusters implement those abstractions. The success criterion is not that every computation can be moved without constraints, but that safe, portable computations can be expressed once and executed under different compatible placement policies without rewriting their business logic.
