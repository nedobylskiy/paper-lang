import { Managed, managed, RecordKind, RecordType, Type, u8 } from "./hir.js";

export const sequenceLayout = "%paper.sequence";

export function recordLayout(type: RecordKind): string {
  return "%paper." + type.kind + "." + type.id;
}

export function bytesOf(layout: string): string {
  return "ptrtoint (ptr getelementptr (" + layout + ", ptr null, i64 1) to i64)";
}

const allocation = (write: { signature: string; args: string }) => `define internal ptr @paper.alloc(i64 %count, i64 %size, ptr %message, i64 %messageLen) {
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
  call ${write.signature}(${write.args}ptr %message, i64 %messageLen)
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

const domainDeclarations = [
  "declare ptr @paper_domain_open(i32, i32, i64, i1 zeroext, ptr)",
  "declare void @paper_domain_close(ptr, ptr)",
  "declare i64 @paper_domain_counter(ptr, i32, ptr)",
  "declare ptr @paper_domain_of(ptr)",
  "declare void @paper_domain_require(ptr, ptr, ptr)",
  "declare void @paper_domain_export(ptr, ptr, ptr)",
  "declare ptr @paper_domain_alloc(ptr, i64, ptr)",
  "declare void @paper_domain_free(ptr)",
  "declare void @paper_buffer_release(i64, ptr, ptr)",
  "declare void @paper_buffer_read(i64, ptr, i64, ptr, i64, ptr)",
  "declare void @paper_buffer_write(i64, ptr, i64, ptr, i64, ptr)",
  "declare void @paper_buffer_copy(i64, ptr, i64, ptr, i64, ptr)",
  "declare ptr @paper_buffer_direct(i64, ptr, i64, i64, ptr)",
  "declare ptr @paper_sequence_new(ptr, i64, i64, ptr)",
  "declare i64 @paper_sequence_push(ptr, i64, ptr)",
  "declare void @paper_sequence_print(ptr, ptr)",
];

const runtimeLocation = "@paper.memory.location";

export class NativeMemory {
  private used = false;
  private sequence = false;
  private readonly generated = new Map<string, string>();

  constructor(
    private readonly records: RecordType[],
    private readonly llvmType: (type: Type) => string,
    private readonly declarations: Set<string>,
    private readonly domains: boolean,
    private readonly errorWrite: { declaration: string; signature: string; args: string },
  ) {}

  allocate(type: Managed): string {
    this.used = true;
    if (type.kind === "class") return this.domains ? "@paper_domain_alloc" : "@paper.alloc";
    this.useSequence();
    return this.domains ? "@paper_sequence_new" : "@paper.sequence.new";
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
    if (this.domains) return this.domainDrop(name, type);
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
    if (this.domains) return this.domainCopy(name, type);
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

  private domainDrop(name: string, type: Managed): string {
    const body: string[] = [];
    if (type.kind === "class") {
      const record = this.records[type.id];
      if (record.drop !== undefined) {
        body.push("  %home = call ptr @paper_domain_of(ptr %object)",
          "  call void @paper.fn." + record.drop + "(ptr %home, ptr %object)");
      }
      for (let index = record.fields.length - 1; index >= 0; index--) {
        const field = record.fields[index].type;
        if (!managed(field)) continue;
        body.push("  %field" + index + " = getelementptr " + recordLayout(type) + ", ptr %object, i32 0, i32 " + index,
          "  %owned" + index + " = load ptr, ptr %field" + index,
          "  call void " + this.drop(field) + "(ptr %owned" + index + ")");
      }
    } else {
      this.useSequence();
      body.push("  %home = call ptr @paper_domain_of(ptr %object)",
        "  %data = getelementptr " + sequenceLayout + ", ptr %object, i32 0, i32 2",
        "  %buffer = load i64, ptr %data");
      const element = type.kind === "string" ? u8 : type.element;
      if (managed(element)) {
        body.push("  %scratch = alloca ptr", "  %length = load i64, ptr %object", "  br label %test", "test:",
          "  %left = phi i64 [ %length, %release ], [ %index, %item ]",
          "  %empty = icmp eq i64 %left, 0", "  br i1 %empty, label %buffer.free, label %item",
          "item:", "  %index = sub i64 %left, 1", "  %offset = mul i64 %index, 8",
          "  call void @paper_buffer_read(i64 %buffer, ptr %home, i64 %offset, ptr %scratch, i64 8, ptr " + runtimeLocation + ")",
          "  %owned = load ptr, ptr %scratch", "  call void " + this.drop(element) + "(ptr %owned)",
          "  br label %test", "buffer.free:");
      }
      body.push("  call void @paper_buffer_release(i64 %buffer, ptr %home, ptr " + runtimeLocation + ")");
    }
    this.generated.set(name, [
      "define internal void " + name + "(ptr %object) {", "entry:", "  %null = icmp eq ptr %object, null",
      "  br i1 %null, label %done, label %release", "release:", ...body,
      "  call void @paper_domain_free(ptr %object)", "  br label %done", "done:", "  ret void", "}",
    ].join("\n"));
    return name;
  }

  private domainCopy(name: string, type: Managed): string {
    const body = ["  call void @paper_domain_export(ptr %original, ptr %home, ptr %at)"];
    if (type.kind === "class") {
      const layout = recordLayout(type);
      body.push("  %clone = call ptr @paper_domain_alloc(ptr %home, i64 " + this.classSize(type) + ", ptr %at)");
      this.records[type.id].fields.forEach((field, index) => {
        const t = this.llvmType(field.type);
        body.push("  %source" + index + " = getelementptr " + layout + ", ptr %original, i32 0, i32 " + index,
          "  %dest" + index + " = getelementptr " + layout + ", ptr %clone, i32 0, i32 " + index,
          "  %value" + index + " = load " + t + ", ptr %source" + index);
        let value = "%value" + index;
        if (managed(field.type)) {
          body.push("  %owned" + index + " = call ptr " + this.copy(field.type) + "(ptr " + value + ", ptr %home, ptr %at)");
          value = "%owned" + index;
        }
        body.push("  store " + t + " " + value + ", ptr %dest" + index);
      });
    } else {
      const element = type.kind === "string" ? u8 : type.element;
      body.push("  %length = load i64, ptr %original",
        "  %clone = call ptr @paper_sequence_new(ptr %home, i64 %length, i64 " + this.elementSize(element) + ", ptr %at)",
        "  %sourceHome = call ptr @paper_domain_of(ptr %original)",
        "  %from = getelementptr " + sequenceLayout + ", ptr %original, i32 0, i32 2",
        "  %to = getelementptr " + sequenceLayout + ", ptr %clone, i32 0, i32 2",
        "  %source = load i64, ptr %from", "  %dest = load i64, ptr %to");
      if (managed(element)) {
        body.push("  %scratch = alloca ptr", "  %empty = icmp eq i64 %length, 0",
          "  br i1 %empty, label %done, label %item", "item:",
          "  %index = phi i64 [ 0, %entry ], [ %next, %item ]", "  %offset = mul i64 %index, 8",
          "  call void @paper_buffer_read(i64 %source, ptr %sourceHome, i64 %offset, ptr %scratch, i64 8, ptr %at)",
          "  %value = load ptr, ptr %scratch",
          "  %owned = call ptr " + this.copy(element) + "(ptr %value, ptr %home, ptr %at)",
          "  store ptr %owned, ptr %scratch",
          "  call void @paper_buffer_write(i64 %dest, ptr %home, i64 %offset, ptr %scratch, i64 8, ptr %at)",
          "  %next = add i64 %index, 1", "  %finished = icmp eq i64 %next, %length",
          "  br i1 %finished, label %done, label %item", "done:");
      } else {
        body.push("  %extent = mul i64 %length, " + this.elementSize(element),
          "  call void @paper_buffer_copy(i64 %source, ptr %sourceHome, i64 %dest, ptr %home, i64 %extent, ptr %at)");
      }
      body.push("  store i64 %length, ptr %clone");
    }
    this.generated.set(name, ["define internal ptr " + name + "(ptr %original, ptr %home, ptr %at) {",
      "entry:", ...body, "  ret ptr %clone", "}"].join("\n"));
    return name;
  }

  definitions(): { layouts: string[]; functions: string[] } {
    if (this.domains) {
      for (const declaration of domainDeclarations) this.declarations.add(declaration);
      return { layouts: [sequenceLayout + " = type { i64, i64, i64 }",
        runtimeLocation + ' = private constant [21 x i8] c"Paper memory runtime\\00"'],
        functions: [...this.generated.values()] };
    }
    if (!this.used) return { layouts: [], functions: [] };
    this.declarations.add("declare ptr @calloc(i64, i64)");
    this.declarations.add("declare void @free(ptr)");
    this.declarations.add(this.errorWrite.declaration);
    this.declarations.add("declare void @exit(i32) noreturn");
    if (this.sequence) this.declarations.add("declare void @llvm.memcpy.p0.p0.i64(ptr, ptr, i64, i1)");
    return { layouts: this.sequence ? [sequenceLayout + " = type { i64, i64, ptr }"] : [],
      functions: [allocation(this.errorWrite), ...(this.sequence ? [sequences] : []), ...this.generated.values()] };
  }
}
