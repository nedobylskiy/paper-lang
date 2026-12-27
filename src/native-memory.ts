import { Managed, managed, RecordKind, RecordType, Type, u8 } from "./hir.js";

export const sequenceLayout = "%paper.sequence";

export function recordLayout(type: RecordKind): string {
  return "%paper." + type.kind + "." + type.id;
}

export function bytesOf(layout: string): string {
  return "ptrtoint (ptr getelementptr (" + layout + ", ptr null, i64 1) to i64)";
}

const allocation = `define internal ptr @paper.alloc(i64 %count, i64 %size, ptr %message, i64 %messageLen) {
entry:
  %ptr = call ptr @calloc(i64 %count, i64 %size)
  %failed = icmp eq ptr %ptr, null
  br i1 %failed, label %fail, label %ok
fail:
  call void @paper.alloc.fail(ptr %message, i64 %messageLen)
  unreachable
ok:
  ret ptr %ptr
}

define internal void @paper.alloc.fail(ptr %message, i64 %messageLen) noreturn {
entry:
  call i64 @write(i32 2, ptr %message, i64 %messageLen)
  call void @exit(i32 1)
  unreachable
}`;

const sequences = `define internal ptr @paper.sequence.new(i64 %capacity, i64 %size, ptr %msg, i64 %msgLen) {
entry:
  %header = call ptr @paper.alloc(i64 1, i64 ${bytesOf(sequenceLayout)}, ptr %msg, i64 %msgLen)
  %empty = icmp eq i64 %capacity, 0
  br i1 %empty, label %done, label %reserve
reserve:
  %buffer = call ptr @paper.alloc(i64 %capacity, i64 %size, ptr %msg, i64 %msgLen)
  %cap = getelementptr ${sequenceLayout}, ptr %header, i32 0, i32 1
  %data = getelementptr ${sequenceLayout}, ptr %header, i32 0, i32 2
  store i64 %capacity, ptr %cap
  store ptr %buffer, ptr %data
  br label %done
done:
  ret ptr %header
}

define internal ptr @paper.sequence.push(ptr %header, i64 %size, ptr %msg, i64 %msgLen) {
entry:
  %cap = getelementptr ${sequenceLayout}, ptr %header, i32 0, i32 1
  %data = getelementptr ${sequenceLayout}, ptr %header, i32 0, i32 2
  %length = load i64, ptr %header
  %capacity = load i64, ptr %cap
  %old = load ptr, ptr %data
  %full = icmp eq i64 %length, %capacity
  br i1 %full, label %check, label %append
check:
  %limit = icmp ugt i64 %capacity, 4611686018427387903
  br i1 %limit, label %fail, label %grow
fail:
  call void @paper.alloc.fail(ptr %msg, i64 %msgLen)
  unreachable
grow:
  %empty = icmp eq i64 %capacity, 0
  %twice = mul i64 %capacity, 2
  %next = select i1 %empty, i64 4, i64 %twice
  %new = call ptr @paper.alloc(i64 %next, i64 %size, ptr %msg, i64 %msgLen)
  br i1 %empty, label %publish, label %relocate
relocate:
  %extent = mul i64 %length, %size
  call void @llvm.memcpy.p0.p0.i64(ptr %new, ptr %old, i64 %extent, i1 false)
  call void @free(ptr %old)
  br label %publish
publish:
  store i64 %next, ptr %cap
  store ptr %new, ptr %data
  br label %append
append:
  %buffer = phi ptr [ %old, %entry ], [ %new, %publish ]
  %offset = mul i64 %length, %size
  %element = getelementptr i8, ptr %buffer, i64 %offset
  %increased = add i64 %length, 1
  store i64 %increased, ptr %header
  ret ptr %element
}`;

export class NativeMemory {
  private used = false;
  private sequence = false;
  private readonly generated = new Map<string, string>();

  constructor(
    private readonly records: RecordType[],
    private readonly llvmType: (type: Type) => string,
    private readonly declarations: Set<string>,
  ) {}

  allocate(type: Managed): string {
    this.used = true;
    if (type.kind === "class") return "@paper.alloc";
    this.useSequence();
    return "@paper.sequence.new";
  }

  useSequence(): void {
    this.used = true;
    this.sequence = true;
  }

  elementSize(type: Type): string {
    // LLVM gives empty inline records zero stride. Reserve backing space for their logical elements.
    return this.empty(type) ? "1" : bytesOf(this.llvmType(type));
  }

  classSize(type: Extract<RecordKind, { kind: "class" }>): string {
    return this.records[type.id].fields.every(field => this.empty(field.type)) ? "1" : bytesOf(recordLayout(type));
  }

  private empty(type: Type): boolean {
    if (type.kind === "struct") return this.records[type.id].fields.every(field => this.empty(field.type));
    if (type.kind === "array") return this.empty(type.element);
    return false;
  }

  private key(type: Type): string {
    switch (type.kind) {
      case "int": return type.name;
      case "float": return "f" + type.bits;
      case "struct": case "class": return type.kind + "." + type.id;
      case "dynamic": return "seq." + this.key(type.element);
      case "array": return "fixed." + type.length + "." + this.key(type.element);
      default: return type.kind;
    }
  }

  drop(type: Managed): string {
    this.used = true;
    const name = "@paper.drop." + this.key(type);
    if (this.generated.has(name)) return name;
    const release: string[] = [];
    if (type.kind === "class") {
      const record = this.records[type.id];
      if (record.drop !== undefined) release.push("  call void @paper.fn." + record.drop + "(ptr %object)");
      for (let index = record.fields.length - 1; index >= 0; index--) {
        const field = record.fields[index].type;
        if (!managed(field)) continue;
        release.push("  %field" + index + " = getelementptr " + recordLayout(type) + ", ptr %object, i32 0, i32 " + index,
          "  %owned" + index + " = load ptr, ptr %field" + index,
          "  call void " + this.drop(field) + "(ptr %owned" + index + ")");
      }
    } else {
      this.sequence = true;
      release.push("  %data = getelementptr " + sequenceLayout + ", ptr %object, i32 0, i32 2",
        "  %buffer = load ptr, ptr %data");
      const element = type.kind === "string" ? u8 : type.element;
      if (managed(element)) {
        release.push("  %length = load i64, ptr %object", "  br label %test", "test:",
          "  %left = phi i64 [ %length, %release ], [ %index, %item ]",
          "  %empty = icmp eq i64 %left, 0", "  br i1 %empty, label %buffer.free, label %item",
          "item:", "  %index = sub i64 %left, 1",
          "  %slot = getelementptr ptr, ptr %buffer, i64 %index",
          "  %owned = load ptr, ptr %slot", "  call void " + this.drop(element) + "(ptr %owned)",
          "  br label %test", "buffer.free:");
      }
      release.push("  call void @free(ptr %buffer)");
    }
    this.generated.set(name, [
      "define internal void " + name + "(ptr %object) {",
      "entry:", "  %null = icmp eq ptr %object, null", "  br i1 %null, label %done, label %release",
      "release:", ...release, "  call void @free(ptr %object)", "  br label %done", "done:", "  ret void", "}",
    ].join("\n"));
    return name;
  }

  copy(type: Managed): string {
    const allocator = this.allocate(type);
    const name = "@paper.copy." + this.key(type);
    if (this.generated.has(name)) return name;
    const message = ", ptr %msg, i64 %msgLen)";
    const body: string[] = [];
    if (type.kind === "class") {
      const layout = recordLayout(type);
      body.push("  %clone = call ptr " + allocator + "(i64 1, i64 " + this.classSize(type) + message);
      this.records[type.id].fields.forEach((field, index) => {
        const t = this.llvmType(field.type);
        body.push("  %source" + index + " = getelementptr " + layout + ", ptr %original, i32 0, i32 " + index,
          "  %dest" + index + " = getelementptr " + layout + ", ptr %clone, i32 0, i32 " + index,
          "  %value" + index + " = load " + t + ", ptr %source" + index);
        let value = "%value" + index;
        if (managed(field.type)) {
          body.push("  %owned" + index + " = call ptr " + this.copy(field.type) + "(ptr " + value + message);
          value = "%owned" + index;
        }
        body.push("  store " + t + " " + value + ", ptr %dest" + index);
      });
    } else {
      const element = type.kind === "string" ? u8 : type.element;
      body.push("  %length = load i64, ptr %original",
        "  %clone = call ptr " + allocator + "(i64 %length, i64 " + this.elementSize(element) + message,
        "  %empty = icmp eq i64 %length, 0", "  br i1 %empty, label %done, label %buffers",
        "buffers:", "  %from = getelementptr " + sequenceLayout + ", ptr %original, i32 0, i32 2",
        "  %to = getelementptr " + sequenceLayout + ", ptr %clone, i32 0, i32 2",
        "  %source = load ptr, ptr %from", "  %dest = load ptr, ptr %to");
      if (managed(element)) {
        body.push("  br label %item", "item:", "  %index = phi i64 [ 0, %buffers ], [ %next, %item ]",
          "  %old = getelementptr ptr, ptr %source, i64 %index",
          "  %new = getelementptr ptr, ptr %dest, i64 %index",
          "  %value = load ptr, ptr %old",
          "  %owned = call ptr " + this.copy(element) + "(ptr %value" + message,
          "  store ptr %owned, ptr %new", "  %next = add i64 %index, 1", "  %finished = icmp eq i64 %next, %length",
          "  br i1 %finished, label %done, label %item");
      } else {
        body.push("  %extent = mul i64 %length, " + this.elementSize(element),
          "  call void @llvm.memcpy.p0.p0.i64(ptr %dest, ptr %source, i64 %extent, i1 false)", "  br label %done");
      }
      body.push("done:", "  store i64 %length, ptr %clone");
    }
    this.generated.set(name, ["define internal ptr " + name + "(ptr %original, ptr %msg, i64 %msgLen) {",
      "entry:", ...body, "  ret ptr %clone", "}"].join("\n"));
    return name;
  }

  definitions(): { layouts: string[]; functions: string[] } {
    if (!this.used) return { layouts: [], functions: [] };
    this.declarations.add("declare ptr @calloc(i64, i64)");
    this.declarations.add("declare void @free(ptr)");
    this.declarations.add("declare i64 @write(i32, ptr, i64)");
    this.declarations.add("declare void @exit(i32) noreturn");
    if (this.sequence) this.declarations.add("declare void @llvm.memcpy.p0.p0.i64(ptr, ptr, i64, i1)");
    return { layouts: this.sequence ? [sequenceLayout + " = type { i64, i64, ptr }"] : [],
      functions: [allocation, ...(this.sequence ? [sequences] : []), ...this.generated.values()] };
  }
}
