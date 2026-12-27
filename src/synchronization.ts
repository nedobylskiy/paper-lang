export const sharedKinds = { Mutex: "mutex", RwLock: "rwlock", Atomic: "atomic" } as const;
export type SharedKind = typeof sharedKinds[keyof typeof sharedKinds];

export const sharedAbi = { mutex: 0, rwlock: 1, atomic: 2 } as const;
export const atomicMethods = { load: 0, store: 1, swap: 1, compareExchange: 2 } as const;
export type AtomicMethod = keyof typeof atomicMethods;
