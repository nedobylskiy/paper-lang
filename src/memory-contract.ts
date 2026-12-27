export const memoryAbiVersion = 1;

export const managers = {
  HeapMemory: { id: 0, storage: "direct", budgeted: false },
  ArenaMemory: { id: 1, storage: "direct", budgeted: false },
  OpaqueMemory: { id: 2, storage: "checked-buffer", budgeted: false },
  TieredMemory: { id: 3, storage: "paged-buffer", budgeted: true },
} as const;

export type ManagerKind = keyof typeof managers;

export function managerKind(name: string): ManagerKind | undefined {
  return Object.hasOwn(managers, name) ? name as ManagerKind : undefined;
}

export const memoryCounters = {
  memoryResident: 0,
  memoryPeak: 1,
  memoryLogical: 2,
  memoryFaults: 3,
  memoryEvictions: 4,
  memoryReadBytes: 5,
  memoryWriteBytes: 6,
  memoryBudget: 7,
} as const;

export type MemoryCounter = keyof typeof memoryCounters;
