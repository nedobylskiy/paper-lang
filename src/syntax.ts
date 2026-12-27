import ts from "typescript";

export interface Source {
  file: string;
  text: string;
  lines: number[];
}

export interface Span {
  file: string;
  line: number;
  column: number;
}

export class PaperError extends Error {
  constructor(public readonly span: Span, message: string) {
    super(message);
  }

  override toString(): string {
    return this.span.file + ":" + this.span.line + ":" + this.span.column + ": error: " + this.message;
  }
}

export interface Node { at: Span }
const sharedNames = ["Mutex", "RwLock", "Atomic"] as const;
const genericNames = ["Promise", "Channel", "Thread", ...sharedNames] as const;
export type GenericName = typeof genericNames[number];

export type TypeSyntax = Node & ({ name: string } | { element: TypeSyntax; length?: string } | { generic: GenericName; argument: TypeSyntax });
export interface Field extends Node { name: string; type: TypeSyntax; moved?: boolean }
export interface Struct extends Node {
  kind: "struct" | "class"; name: string; exported: boolean; fields: Field[]; drop?: Block;
}
export interface Func extends Node {
  kind: "function"; name: string; exported: boolean; params: Field[]; result?: TypeSyntax; body: Block; async?: boolean; thread?: boolean; pure?: boolean; local?: boolean;
}
export interface Import extends Node { kind: "import"; names: { name: string; alias: string }[]; path: string }
export interface Extern extends Node {
  kind: "extern"; name: string; exported: boolean; params: Field[]; result: TypeSyntax;
  library: string; symbol: string;
}
export type Decl = Struct | Func | Import | Extern;
export interface Block extends Node { kind: "block"; body: Stmt[] }

export type Stmt = Block | (Node & (
  | { kind: "local"; mutable: boolean; name: string; annotation?: TypeSyntax; init?: Expr }
  | { kind: "if"; test: Expr; yes: Stmt; no?: Stmt }
  | { kind: "while"; test: Expr; body: Stmt }
  | { kind: "memory"; manager: Expr; body: Block }
  | { kind: "unsafe"; body: Block }
  | { kind: "lock"; lock: Expr; read: boolean; binding: string; body: Block }
  | { kind: "for"; init?: Stmt; test?: Expr; step?: Stmt; body: Stmt }
  | { kind: "return"; value?: Expr }
  | { kind: "break" | "continue" }
  | { kind: "assign"; target: Expr; op: string; value: Expr }
  | { kind: "expr"; value: Expr }
));

export type Expr = Node & (
  | { kind: "name" | "number" | "string"; text: string }
  | { kind: "bool"; value: boolean }
  | { kind: "unary"; op: string; value: Expr }
  | { kind: "transfer"; op: "move" | "copy"; value: Expr }
  | { kind: "new"; name: string; args: Expr[]; argument?: TypeSyntax }
  | { kind: "await"; value: Expr }
  | { kind: "binary"; op: string; left: Expr; right: Expr }
  | { kind: "cast"; value: Expr; target: TypeSyntax }
  | { kind: "call"; callee: Expr; args: Expr[] }
  | { kind: "field"; base: Expr; name: string }
  | { kind: "index"; base: Expr; index: Expr }
  | { kind: "array"; items: Expr[] }
  | { kind: "record"; fields: { name: string; value: Expr; at: Span }[] }
);

const precedence = new Map([
  ["||", 1], ["&&", 2], ["==", 3], ["!=", 3], ["===", 3], ["!==", 3],
  ["<", 4], ["<=", 4], [">", 4], [">=", 4], ["as", 5],
  ["+", 6], ["-", 6], ["*", 7], ["/", 7], ["%", 7],
]);

const reserved = new Set([
  "struct", "auto", "memory", "unsafe", "pure", "local", "move", "copy", "transient", "lock",
]);

interface Token { kind: ts.SyntaxKind; text: string; value: string; at: Span }

class Parser {
  private readonly scanner: ts.Scanner;
  private token: Token;

  constructor(private readonly source: Source) {
    this.scanner = ts.createScanner(ts.ScriptTarget.ESNext, true, ts.LanguageVariant.Standard, source.text,
      error => {
        throw new PaperError(this.position(this.scanner.getTextPos()), error.message);
      });
    this.token = this.scan();
  }

  private position(offset: number): Span {
    let low = 0;
    let high = this.source.lines.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.source.lines[middle] <= offset) low = middle;
      else high = middle;
    }
    return { file: this.source.file, line: low + 1, column: offset - this.source.lines[low] + 1 };
  }

  private scan(): Token {
    return this.scannerToken(this.scanner.scan());
  }

  private scannerToken(kind: ts.SyntaxKind): Token {
    return { kind, text: this.scanner.getTokenText(), value: this.scanner.getTokenValue(),
      at: this.position(this.scanner.getTokenStart()) };
  }

  private take(): Token {
    const old = this.token;
    this.token = this.scan();
    return old;
  }

  private is(text: string): boolean { return this.token.text === text; }

  private accept(text: string): boolean {
    if (!this.is(text)) return false;
    this.take();
    return true;
  }

  private expect(text: string): Token {
    if (!this.is(text)) this.error("expected '" + text + "'");
    return this.take();
  }

  private error(message: string): never {
    const near = this.token.text ? " near " + JSON.stringify(this.token.text) : " at end of file";
    throw new PaperError(this.token.at, message + near);
  }

  private name(): Token {
    if (this.token.kind !== ts.SyntaxKind.Identifier || reserved.has(this.token.text) ||
        !/^[A-Za-z_][A-Za-z_0-9]*$/.test(this.token.text)) this.error("expected an ASCII identifier");
    return this.take();
  }

  private string(message: string): string {
    if (this.token.kind !== ts.SyntaxKind.StringLiteral) this.error(message);
    return this.take().value;
  }

  private list<T>(end: string, item: () => T): T[] {
    const values: T[] = [];
    while (!this.is(end)) {
      values.push(item());
      if (!this.accept(",")) break;
    }
    this.expect(end);
    return values;
  }

  module(): Decl[] {
    const decls: Decl[] = [];
    while (this.token.kind !== ts.SyntaxKind.EndOfFileToken) {
      const at = this.token.at;
      if (this.accept("import")) {
        this.expect("{");
        const names = this.list("}", () => {
          const name = this.name().text;
          return { name, alias: this.accept("as") ? this.name().text : name };
        });
        this.expect("from");
        const path = this.string("expected a module path string");
        this.expect(";");
        decls.push({ kind: "import", at, names, path });
        continue;
      }
      const exported = this.accept("export");
      if (this.accept("extern")) {
        this.expect("function");
        const name = this.name().text;
        this.expect("(");
        const params = this.list(")", () => this.field());
        this.expect(":");
        const result = this.type();
        this.expect("from");
        const library = this.string("expected a shared library path string");
        const symbol = this.accept("as") ? this.string("expected a native symbol string") : name;
        this.expect(";");
        decls.push({ kind: "extern", at, name, exported, params, result, library, symbol });
        continue;
      }
      const modifiers = new Set<string>();
      while (["async", "pure", "local", "thread"].includes(this.token.text)) {
        const modifier = this.take();
        if (modifiers.has(modifier.text)) throw new PaperError(modifier.at, "duplicate " + modifier.text + " modifier");
        modifiers.add(modifier.text);
      }
      if (this.accept("function")) {
        const name = this.name().text;
        this.expect("(");
        const params = this.list(")", () => {
          const moved = this.accept("move");
          return { ...this.field(), moved };
        });
        const result = this.accept(":") ? this.type() : undefined;
        decls.push({ kind: "function", at, name, exported, params, result, body: this.block(),
          async: modifiers.has("async"), thread: modifiers.has("thread"), pure: modifiers.has("pure"), local: modifiers.has("local") });
      } else if (modifiers.size) {
        this.error("expected function after modifiers");
      } else if (this.is("struct") || this.is("class")) {
        const kind = this.take().text as Struct["kind"];
        const name = this.name().text;
        this.expect("{");
        const fields: Field[] = [];
        let drop: Block | undefined;
        while (!this.accept("}")) {
          const field = this.name();
          if (kind === "class" && field.text === "drop" && this.accept("(")) {
            if (drop) throw new PaperError(field.at, "duplicate drop() method");
            this.expect(")");
            this.expect(":");
            this.expect("void");
            drop = this.block();
          } else {
            this.expect(":");
            fields.push({ name: field.text, at: field.at, type: this.type() });
            this.expect(";");
          }
        }
        decls.push({ kind, at, name, exported, fields, drop });
      } else {
        this.error("unsupported module syntax; expected a function, struct, class or named import");
      }
    }
    return decls;
  }

  private field(): Field {
    const { text: name, at } = this.name();
    this.expect(":");
    return { at, name, type: this.type() };
  }

  private type(): TypeSyntax {
    const name = this.is("void") || this.is("auto") || this.is("string") ? this.take() : this.name();
    let type: TypeSyntax = { name: name.text, at: name.at };
    if (genericNames.includes(name.text as GenericName)) {
      this.expect("<");
      type = { generic: name.text as GenericName, argument: this.type(), at: name.at };
      this.expect(">");
    }
    while (this.accept("[")) {
      if (this.accept("]")) {
        type = { element: type, at: name.at };
        continue;
      }
      if (this.token.kind !== ts.SyntaxKind.NumericLiteral || !/^[0-9][0-9_]*$/.test(this.token.text)) {
        this.error("expected a decimal fixed array length");
      }
      type = { element: type, length: this.take().text, at: name.at };
      this.expect("]");
    }
    return type;
  }

  private block(): Block {
    const at = this.expect("{").at;
    const body: Stmt[] = [];
    while (!this.accept("}")) body.push(this.statement());
    return { kind: "block", at, body };
  }

  private statement(): Stmt {
    const at = this.token.at;
    if (this.is("{")) return this.block();
    if (this.accept("lock")) {
      const read = this.accept("read");
      this.expect("(");
      const lock = this.expr();
      this.expect(")");
      this.expect("as");
      const binding = this.name().text;
      return { kind: "lock", at, lock, read, binding, body: this.block() };
    }
    if (this.accept("unsafe")) return { kind: "unsafe", at, body: this.block() };
    if (this.accept("if")) {
      this.expect("(");
      const test = this.expr();
      this.expect(")");
      const yes = this.statement();
      const no = this.accept("else") ? this.statement() : undefined;
      return { kind: "if", at, test, yes, no };
    }
    if (this.accept("while")) {
      this.expect("(");
      const test = this.expr();
      this.expect(")");
      return { kind: "while", at, test, body: this.statement() };
    }
    if (this.accept("memory")) {
      this.expect("(");
      const manager = this.expr();
      this.expect(")");
      return { kind: "memory", at, manager, body: this.block() };
    }
    if (this.accept("for")) {
      this.expect("(");
      const init = this.is(";") ? undefined : this.simple(true);
      this.expect(";");
      const test = this.is(";") ? undefined : this.expr();
      this.expect(";");
      const step = this.is(")") ? undefined : this.simple(false);
      this.expect(")");
      return { kind: "for", at, init, test, step, body: this.statement() };
    }
    if (this.accept("return")) {
      const value = this.is(";") ? undefined : this.expr();
      this.expect(";");
      return { kind: "return", at, value };
    }
    if (this.is("break") || this.is("continue")) {
      const kind = this.take().text as "break" | "continue";
      this.expect(";");
      return { kind, at };
    }
    const result = this.simple(true);
    this.expect(";");
    return result;
  }

  private simple(allowLocal: boolean): Stmt {
    const at = this.token.at;
    if (allowLocal && (this.is("let") || this.is("const"))) {
      const mutable = this.take().text === "let";
      const name = this.name().text;
      const annotation = this.accept(":") ? this.type() : undefined;
      const init = this.accept("=") ? this.expr() : undefined;
      if (!init && (!mutable || !annotation)) this.error("declaration requires an initializer or a typed let");
      return { kind: "local", at, mutable, name, annotation, init };
    }
    const lhs = this.expr();
    if (["=", "+=", "-=", "*=", "/=", "%="].includes(this.token.text)) {
      const op = this.take().text;
      return { kind: "assign", at, target: lhs, op, value: this.expr() };
    }
    if (this.is("++") || this.is("--")) {
      const op = this.take().text === "++" ? "+=" : "-=";
      return { kind: "assign", at, target: lhs, op, value: { kind: "number", text: "1", at } };
    }
    return { kind: "expr", at, value: lhs };
  }

  private expr(min = 1): Expr {
    let left = this.prefix();
    for (;;) {
      // The TypeScript scanner keeps closing angle brackets separate until expression parsing.
      if (this.is(">")) this.token = this.scannerToken(this.scanner.reScanGreaterToken());
      const operator = this.token;
      const rank = precedence.get(operator.text);
      if (rank === undefined || rank < min) return left;
      this.take();
      left = operator.text === "as"
        ? { kind: "cast", at: operator.at, value: left, target: this.type() }
        : { kind: "binary", at: operator.at, op: operator.text, left, right: this.expr(rank + 1) };
    }
  }

  private prefix(): Expr {
    if (this.is("await")) {
      const { at } = this.take();
      return { kind: "await", at, value: this.prefix() };
    }
    if (["-", "+", "!"].includes(this.token.text)) {
      const { at, text: op } = this.take();
      return { kind: "unary", at, op, value: this.prefix() };
    }
    if (this.is("move") || this.is("copy")) {
      const { at, text } = this.take();
      return { kind: "transfer", op: text as "move" | "copy", at, value: this.prefix() };
    }
    let base = this.primary();
    for (;;) {
      const at = this.token.at;
      if (this.accept("(")) {
        base = { kind: "call", at, callee: base, args: this.list(")", () => this.expr()) };
      } else if (this.accept(".")) {
        const name = this.token.kind === ts.SyntaxKind.GetKeyword ? this.take() : this.name();
        base = { kind: "field", at, base, name: name.text };
      } else if (this.accept("[")) {
        const index = this.expr();
        this.expect("]");
        base = { kind: "index", at, base, index };
      } else {
        return base;
      }
    }
  }

  private primary(): Expr {
    const { at, kind, text } = this.token;
    if (this.accept("(")) {
      const value = this.expr();
      this.expect(")");
      return value;
    }
    if (this.accept("[")) return { kind: "array", at, items: this.list("]", () => this.expr()) };
    if (this.accept("{")) {
      const fields = this.list("}", () => {
        const name = this.name();
        this.expect(":");
        return { name: name.text, at: name.at, value: this.expr() };
      });
      return { kind: "record", at, fields };
    }
    if (kind === ts.SyntaxKind.NumericLiteral) {
      this.take();
      return { kind: "number", at, text };
    }
    if (kind === ts.SyntaxKind.StringLiteral) return { kind: "string", at, text: this.take().value };
    if (this.accept("this")) return { kind: "name", at, text };
    if (this.accept("new")) {
      const name = this.name().text;
      let argument: TypeSyntax | undefined;
      if (name === "Channel" || sharedNames.includes(name as typeof sharedNames[number])) {
        this.expect("<");
        argument = this.type();
        this.expect(">");
      }
      this.expect("(");
      return { kind: "new", at, name, argument, args: this.list(")", () => this.expr()) };
    }
    if (this.accept("true")) return { kind: "bool", at, value: true };
    if (this.accept("false")) return { kind: "bool", at, value: false };
    if (kind === ts.SyntaxKind.Identifier) return { kind: "name", at, text: this.name().text };
    return this.error("unsupported expression");
  }
}

export function parse(file: string, text: string): Decl[] {
  const lines = [0];
  for (const newline of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    lines.push(newline.index + newline[0].length);
  }
  return new Parser({ file, text, lines }).module();
}
