import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";

import { tokenize } from "../lexer/lexer.js";
import { isSome, none, some } from "../option.js";
import { parse } from "../parser/parser.js";
import { isPreludeToken } from "../lexer/synthetic-span.js";
import { assembleProgram } from "../prelude.js";
import type { AnalysisResult } from "./analyzer.js";
import { analyze } from "./analyzer.js";
import type {
  FunctionDef as SemanticsFunctionDef,
  ImplDecl as SemanticsImplDecl,
  Type as SemanticsType,
} from "./ast.js";

/** The scope-qualified `traitRegistry` key of the named trait declared at
 * top level in `result`'s program - the value a `DynType.traitId` or a
 * `Projection.traitName` resolving to that trait must equal exactly. */
function traitIdOf(result: AnalysisResult, name: string): string {
  const trait = result.program.items.find(
    (item) => item.kind === "Trait" && item.name === name,
  );
  assert(trait?.kind === "Trait", `expected a top-level trait named ${name}`);
  return trait.traitId;
}

/** The inferred type of `let <bindingName> = ...;` in `fn main`. */
function mainLetType(
  result: AnalysisResult,
  bindingName: string,
): SemanticsType {
  const main = result.program.items.find(
    (item) => item.kind === "Function" && item.signature.name.text === "main",
  );
  assert(main?.kind === "Function", "expected a `main` function");
  const letStmt = main.body.statements.find(
    (s) =>
      s.kind === "LetStatement" &&
      s.pattern.kind === "BindingPattern" &&
      s.pattern.name.text === bindingName,
  );
  assert(letStmt?.kind === "LetStatement", `expected \`let ${bindingName}\``);
  assert(isSome(letStmt.initializer), "expected an initializer");
  return letStmt.initializer.value.type;
}

function analyzeWithTokens(source: string): {
  result: AnalysisResult;
  tokens: ReturnType<typeof tokenize>["tokens"];
} {
  const { tokens } = tokenize(source);
  const { program, diagnostics } = parse(tokens);
  assert(isSome(program), messageOf(diagnostics[0], "Parse failed"));
  return { result: analyze(program.value, tokens), tokens };
}

function diagnose(source: string): AnalysisResult {
  const { tokens } = tokenize(source);
  const { program, diagnostics } = parse(tokens);
  assert(isSome(program), messageOf(diagnostics[0], "Parse failed"));
  return analyze(program.value, tokens);
}

/** `diagnose`, but with the std prelude compiled in front of `source` -
 * the same assembly `driver.ts` does, so a bare `impl Clone for X` here
 * resolves against the real prelude declaration. */
function diagnoseWithPrelude(source: string): AnalysisResult {
  const { program, tokens, parseDiagnostics } = assembleProgram(source);
  assert(isSome(program), messageOf(parseDiagnostics[0], "Parse failed"));
  return analyze(program.value, tokens);
}

/** A keyword token's own text, for asserting that a `tokenId` points at a
 * specific keyword - `none()` for a token kind with no `text` field. */
function keywordTextAt(
  tokens: ReturnType<typeof tokenize>["tokens"],
  tokenId: number,
): string | undefined {
  const token = tokens[tokenId];
  return token?.kind === "keyword" ? token.text : undefined;
}

describe("semantic analysis", (): void => {
  it("accepts the tracer bullet with no diagnostics", (): void => {
    const result = diagnose(`
      fn main() {
        let greeting = "Hello, world!";
        print(greeting);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports an undefined name", (): void => {
    const result = diagnose("fn main() { print(missing); }");
    expect(result.diagnostics).toHaveLength(1);
    const first = result.diagnostics[0];
    expect(first?.severity).toBe("error");
    expect(messageOf(first)).toContain("missing");
  });

  it("resolves a let binding within its block", (): void => {
    const result = diagnose('fn main() { let x = "a"; print(x); }');
    expect(result.diagnostics).toEqual([]);
  });

  it("does not resolve a name used before its let binding", (): void => {
    const result = diagnose('fn main() { print(x); let x = "a"; }');
    expect(result.diagnostics).toHaveLength(1);
    const first = result.diagnostics[0];
    expect(messageOf(first)).toContain("x");
  });

  it("resolves a function parameter name inside the function body", (): void => {
    const result = diagnose("fn f(x: i32) { print(x); }");
    expect(result.diagnostics).toEqual([]);
  });

  it("reports an error for a name that does not match any parameter", (): void => {
    const result = diagnose("fn f(x: i32) { print(y); }");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("y");
  });

  describe("top-level function resolution", () => {
    it("resolves a call to a top-level function from another top-level function", (): void => {
      const result = diagnose(
        "fn add(a: i32, b: i32) -> i32 { a + b } fn main() { print(add(1, 2)); }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a call to a top-level function declared later in the file", (): void => {
      const result = diagnose(
        "fn main() { print(later(3)); } fn later(x: i32) -> i32 { x + 1 }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a genuinely undefined top-level function call", (): void => {
      const result = diagnose("fn main() { print(missing_fn(1)); }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("missing_fn");
    });

    it("rejects a duplicate top-level function declaration", (): void => {
      const result = diagnose(
        "fn add(a: i32) -> i32 { a } fn add(b: i32) -> i32 { b } fn main() {}",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "defined more than once",
      );
    });

    it("does not flag a top-level function named the same as a builtin as a duplicate", (): void => {
      const result = diagnose("fn print() {} fn main() {}");
      expect(result.diagnostics).toEqual([]);
    });
  });

  it("struct declaration does not crash the analyzer", (): void => {
    const result = diagnose("struct Foo;");
    expect(result.diagnostics).toEqual([]);
  });

  describe("shift operand types", () => {
    it("accepts a shift amount whose type differs from the shifted value", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 1; let n: u8 = 2u8; let y: i32 = x << n; }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a non-bigint shift amount against a bigint value", () => {
      const result = diagnose(
        "fn main() { let x: i64 = 1i64; let n: i32 = 2; let y: i64 = x << n; }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a non-integer shift amount", () => {
      const result = diagnose(
        'fn main() { let x: i32 = 1; let s: str = "a"; let y: i32 = x << s; }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "the shift amount must be an integer",
      );
    });

    it("still requires matching operand types for a non-shift bitwise operator", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 1; let n: u8 = 2u8; let y: i32 = x & n; }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "bitwise operands must have the same type",
      );
    });

    it("rejects shifting a non-integer value", () => {
      const result = diagnose("fn main() { let y = 1.5 << 2; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `f64: Shl` is not satisfied",
      );
    });
  });

  describe("binary operator type checking", () => {
    it("rejects an equality comparison on a struct type, which has no equality capability", () => {
      const result = diagnose(`
        struct P { x: i32 }
        fn main() { let a: P = P { x: 1 }; let b: P = P { x: 2 }; let c = a == b; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "type does not support equality comparison",
      );
    });

    it("rejects an equality comparison between two individually-comparable but differently-typed operands", () => {
      const result = diagnose('fn main() { let x = 1 == "a"; }');
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "comparison operands must have the same type",
      );
    });

    it("rejects an ordering comparison between two individually-ordered but differently-typed operands", () => {
      const result = diagnose("fn main() { let x = 'a' < 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "comparison operands must have the same type",
      );
    });

    it("does not cascade a capability diagnostic when a comparison operand is an unresolved name", () => {
      const result = diagnose("fn main() { let x = missing_name == 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "missing_name" in this scope.',
      );
    });

    it("rejects a logical operator with a non-bool left operand", () => {
      const result = diagnose("fn main() { let x = 1 && true; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "logical operator operands must be `bool`",
      );
    });

    it("rejects a logical operator with a non-bool right operand", () => {
      const result = diagnose("fn main() { let x = true && 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "logical operator operands must be `bool`",
      );
    });

    it("reports both operands independently when neither side of a logical operator is bool", () => {
      const result = diagnose('fn main() { let x = 1 && "a"; }');
      expect(result.diagnostics).toHaveLength(2);
      for (const diagnostic of result.diagnostics) {
        expect(messageOf(diagnostic)).toBe(
          "logical operator operands must be `bool`",
        );
      }
    });

    it("rejects arithmetic between two individually-numeric but differently-typed operands", () => {
      const result = diagnose("fn main() { let x = 1 + 1.5; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "arithmetic operands must have the same type",
      );
    });

    it("rejects a bitwise operator on a non-integer operand, alongside the resulting type mismatch", () => {
      // The capability check and the same-type check are independent, not
      // an if/else-if - both fire here since `f64`/`i32` are also
      // different types, unlike the comparison operators above.
      const result = diagnose("fn main() { let x = 1.5 & 2; }");
      expect(result.diagnostics).toHaveLength(2);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `f64: BitAnd` is not satisfied",
      );
      expect(messageOf(result.diagnostics[1])).toBe(
        "bitwise operands must have the same type",
      );
    });

    it("rejects a bitwise operator on two same-typed non-integer operands, isolating the capability check", () => {
      const result = diagnose("fn main() { let x = 1.5 & 2.5; }");
      expect(result.diagnostics).toHaveLength(2);
      for (const diagnostic of result.diagnostics) {
        expect(messageOf(diagnostic)).toBe(
          "the trait bound `f64: BitAnd` is not satisfied",
        );
      }
    });
  });

  describe("method call and tuple expressions", () => {
    it("still resolves an undeclared name inside a method call's receiver", () => {
      const result = diagnose("fn main() { missing.foo(); }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "missing" in this scope.',
      );
    });

    it("still resolves an undeclared name inside a method call's arguments", () => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn foo(&self, x: i32) {} }
        fn main() { let p = P { v: 1 }; p.foo(missing_arg); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "missing_arg" in this scope.',
      );
    });

    it("accepts a resolvable method call with no diagnostics", () => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn foo(&self) {} }
        fn main() { let p = P { v: 1 }; p.foo(); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a non-empty tuple literal with no diagnostics, since tuple types aren't checked yet", () => {
      const result = diagnose("fn main() { let x = (1, 2); }");
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("array length bound", () => {
    it("accepts an array length equal to the maximum a usize index can hold", () => {
      const result = diagnose("fn f(arr: [i32; 4294967295]) { }");
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an array length one past that maximum", () => {
      const result = diagnose("fn f(arr: [i32; 4294967296]) { }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("exceeds the maximum");
    });
  });

  describe("unary `!`", () => {
    it("keeps `bool` for a logical negation", () => {
      const result = diagnose(
        "fn main() { let b: bool = true; let c: bool = !b; }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("yields the operand's integer type for a bitwise negation", () => {
      const result = diagnose("fn main() { let x: i32 = 5; let y: i32 = !x; }");
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects binding a negated integer to bool", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 5; let b: bool = !x; }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("type mismatch");
    });

    it("rejects negating a string", () => {
      const result = diagnose(
        'fn main() { let s: str = "a"; let b: bool = !s; }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "`!` requires `bool` or an integer, found `str`",
      );
    });

    it("rejects negating a float, which has no bitwise meaning", () => {
      const result = diagnose(
        "fn main() { let f: f64 = 1.0; let b: bool = !f; }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("found `f64`");
    });
  });

  describe("unary `-`", () => {
    it("rejects negating a struct with no Neg impl", () => {
      const result = diagnose(`
        struct Point { x: i32 }
        fn main() {
          let p = Point { x: 1 };
          let q = -p;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Neg` is not satisfied",
      );
    });

    it("does not cascade a second diagnostic when a negated struct with no Neg impl is checked against an annotation", () => {
      const result = diagnose(`
        struct Point { x: i32 }
        fn main() {
          let p = Point { x: 1 };
          let q: Point = -p;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
    });
  });

  describe("if expression branch types", () => {
    it("rejects an empty else branch against a value-producing then branch", () => {
      const result = diagnose(
        "fn main() { let c: bool = true; let x: i32 = if c { 1 } else { }; }",
      );
      // The `i32` annotation is checked into each branch, so the empty `else`
      // is reported against the expectation, not against the `then` branch.
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `i32`, found `()`",
      );
    });

    it("rejects branches of differing value types", () => {
      const result = diagnose(
        'fn main() { let c: bool = true; let x: i32 = if c { 1 } else { "a" }; }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `i32`, found `str`",
      );
    });

    it("still rejects branches that disagree with each other when there is no annotation", () => {
      const result = diagnose(
        'fn main() { let c: bool = true; let x = if c { 1 } else { "a" }; print(x); }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "if expression branches have incompatible types",
      );
    });

    it("accepts a statement-position if whose branches both produce no value", () => {
      const result = diagnose(
        'fn main() { let c: bool = true; if c { print("a"); } else { print("b"); } }',
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("does not add a branch-type error when a branch's own analysis already failed", () => {
      const result = diagnose(
        "fn main() { let c: bool = true; let x: i32 = if c { nope } else { 2 }; }",
      );
      expect(
        result.diagnostics.filter((d) =>
          messageOf(d).includes("if expression branches"),
        ),
      ).toEqual([]);
    });
  });

  describe("pattern type checking", () => {
    it("rejects a string-literal pattern against an integer scrutinee", () => {
      const result = diagnose(
        'fn main() { let x: i32 = 1; match x { "hello" => {}, _ => {} } }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `i32`, found `str`",
      );
    });

    it("rejects an integer-literal pattern against a string scrutinee", () => {
      const result = diagnose(
        'fn main() { let x: str = "a"; match x { 1 => {}, _ => {} } }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `str`, found `i32`",
      );
    });

    it("rejects a literal pattern against an enum scrutinee instead of crashing in lowering", () => {
      const result = diagnose(
        "enum E { A(i32) } fn main() { let e = E::A(1); match e { 7 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("expected `E`");
    });

    it("rejects a range pattern whose bounds disagree with the scrutinee", () => {
      const result = diagnose(
        "fn main() { let x: char = 'a'; match x { 1..=5 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `char`, found `i32`",
      );
    });

    it("rejects a range pattern whose two bounds have different types", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 1; match x { 1..='z' => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "range bounds must have the same type",
      );
    });

    it("rejects a range whose lower bound exceeds its upper bound", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 1; match x { 10..=2 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("matches nothing");
    });

    it("rejects a mistyped pattern in an if let scrutinee too", () => {
      const result = diagnose(
        'fn main() { let x: i32 = 1; if let "s" = x { } }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `i32`, found `str`",
      );
    });

    it("coerces an unsuffixed integer-literal pattern to the scrutinee's type", () => {
      const result = diagnose(
        "fn main() { let x: u8 = 1; match x { 1 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("range-checks a coerced literal pattern against the scrutinee's type", () => {
      const result = diagnose(
        "fn main() { let x: u8 = 1; match x { 300 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("out of range for u8");
    });

    it("accepts a negative range against a signed scrutinee", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 1; match x { -5..=-1 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("call argument checking", () => {
    it("rejects a call with too few arguments", () => {
      const result = diagnose("fn f(a: i32, b: str) {} fn main() { f(); }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "takes 2 argument(s), but 0 were supplied",
      );
    });

    it("rejects a call with too many arguments", () => {
      const result = diagnose("fn f(a: i32) {} fn main() { f(1, 2); }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "takes 1 argument(s), but 2 were supplied",
      );
    });

    it("rejects an argument whose type does not match the parameter", () => {
      const result = diagnose("fn f(a: i32) {} fn main() { f(true); }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "argument 1 to function `f` type mismatch: expected `i32`, found `bool`",
      );
    });

    it("reports each mismatched argument separately", () => {
      const result = diagnose(
        'fn f(a: i32, b: str) {} fn main() { f("x", 1); }',
      );
      expect(result.diagnostics).toHaveLength(2);
    });

    it("resolves a user-declared struct in a parameter type so a matching argument is accepted", () => {
      const result = diagnose(
        "struct P { x: i32 } fn f(p: P) {} fn main() { f(P { x: 1 }); }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a struct argument of the wrong struct type", () => {
      const result = diagnose(
        "struct P { x: i32 } struct Q { x: i32 } fn f(p: P) {} fn main() { f(Q { x: 1 }); }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("argument 1");
    });

    it("coerces an unsuffixed literal argument to the parameter type", () => {
      const result = diagnose("fn f(a: i8) {} fn main() { f(1 + 1); }");
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a string literal for a str parameter, like any other primitive", () => {
      const result = diagnose(
        'fn first(s: str) -> str { s } fn main() { print(first("hello")); }',
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a string literal for a shared-reference parameter, since a literal is not a reference", () => {
      const result = diagnose(
        'fn first(s: &str) -> &str { s } fn main() { print(first("hello")); }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `&str`, found `str`",
      );
    });

    it("rejects an integer literal for a shared-reference parameter, the same way", () => {
      const result = diagnose("fn f(r: &i32) {} fn main() { f(5); }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `&i32`, found `i32`",
      );
    });

    it("still requires an explicit borrow when passing a binding to a reference parameter", () => {
      const result = diagnose(
        'fn f(s: &str) {} fn main() { let s = "a"; f(s); }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `&str`, found `str`",
      );
    });

    it("accepts an explicit borrow of a binding for a reference parameter", () => {
      const result = diagnose(
        'fn f(s: &str) {} fn main() { let s = "a"; f(&s); }',
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("does not argument-check a builtin whose parameter list is a placeholder", () => {
      const result = diagnose("fn main() { print(42); }");
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("type scoping and declaration order", () => {
    it("resolves a struct field typed as an enum declared later in the file", () => {
      const result = diagnose("struct S { e: E } enum E { A } fn main() {}");
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a struct field typed as a struct declared later in the file", () => {
      const result = diagnose(
        "struct A { b: B } struct B { x: i32 } fn main() {}",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts two mutually recursive struct declarations", () => {
      const result = diagnose(
        "struct A { b: B } struct B { a: A } fn main() {}",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a forward type reference between two structs declared inside a block", () => {
      const result = diagnose(
        "fn main() { struct A { b: B } struct B { x: i32 } }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("lets a block-local struct shadow an outer one without disturbing the outer declaration, but warns about the shadowing", () => {
      const result = diagnose(
        "struct P { a: i32 } fn main() { { struct P { b: i32 } } let p: P = P { a: 1 }; }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `P` shadows an outer declaration of the same name",
      );
    });

    it("lets a block-local enum shadow an outer one without disturbing the outer declaration, but warns about the shadowing", () => {
      const result = diagnose(
        "enum E { A } fn main() { { enum E { B } } let e: E = E::A; }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "enum `E` shadows an outer declaration of the same name",
      );
    });

    it("still rejects two structs with the same name in the same scope", () => {
      const result = diagnose(
        "struct P { a: i32 } struct P { b: i32 } fn main() {}",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "struct `P` is defined more than once",
      );
    });

    it("still rejects two enums with the same name in the same scope", () => {
      const result = diagnose("enum E { A } enum E { B } fn main() {}");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "enum `E` is defined more than once",
      );
    });
  });

  describe("enum declarations (semantically analyzed)", () => {
    it("analyzes a unit-variant enum declaration cleanly", () => {
      const result = diagnose("enum Message { Quit } fn main() {}");
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a local (in-block) unit-variant enum declaration cleanly via analyzeStatement", () => {
      const result = diagnose("fn main() { enum Local { A, B } }");
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a tuple-variant enum declaration cleanly", () => {
      const result = diagnose("enum Message { Move(i32, i32) } fn main() {}");
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes an enum mixing unit, tuple, and struct variants cleanly", () => {
      const result = diagnose(
        `enum Message { Quit, Move(i32, i32), Write { text: str } } fn main() {}`,
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an unsupported field type inside a tuple variant", () => {
      const result = diagnose(
        "enum Message { Move(i32, UnknownType) } fn main() {}",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `UnknownType` in this scope",
      );
    });

    it("rejects an unsupported field type inside a struct variant", () => {
      const result = diagnose(
        "enum Message { Write { text: UnknownType } } fn main() {}",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `UnknownType` in this scope",
      );
    });

    it("accepts an enum type as a function parameter type", () => {
      const result = diagnose(`
        enum Message { Quit }
        fn take(m: Message) {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts an enum type as a function return type", () => {
      const result = diagnose(`
        enum Message { Quit }
        fn identity(m: Message) -> Message { m }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a function parameter typed as an enum declared later in the file", () => {
      const result = diagnose(`
        fn take(m: Message) {}
        enum Message { Quit }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an enum with two variants sharing the same name", () => {
      const result = diagnose("enum Message { Quit, Quit } fn main() {}");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "variant `Quit` is defined more than once",
      );
    });
  });

  describe("enum variant construction (semantically analyzed)", () => {
    it("accepts a unit variant assigned to a let bound to its own enum type", () => {
      const result = diagnose(`
        enum Message { Quit }
        fn main() { let m: Message = Message::Quit; }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a unit variant construction to its enum's real type, not an ambiguous placeholder", () => {
      const result = diagnose(`
        enum Message { Quit }
        fn main() { let m: i32 = Message::Quit; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "type mismatch: explicit annotation does not match initializer type",
      );
    });

    it("rejects passing arguments to a unit variant", () => {
      const result = diagnose(`
        enum Message { Quit, Move(i32, i32) }
        fn main() { let m = Message::Quit(1); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "variant `Quit` takes no arguments, but 1 was supplied",
      );
    });

    it("propagates an expected type's own type argument to a called unit variant of a generic enum", () => {
      const result = diagnose(`
        enum Maybe<T> { None, Some(T) }
        fn main() { let m: Maybe<i32> = Maybe::None(); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "m")).toMatchObject({
        kind: "EnumType",
        typeArguments: [{ kind: "PrimitiveI32Type" }],
      });
    });

    it("propagates a turbofish's own type argument to a called unit variant of a generic enum", () => {
      const result = diagnose(`
        enum Maybe<T> { None, Some(T) }
        fn main() { let m = Maybe::None::<i32>(); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "m")).toMatchObject({
        kind: "EnumType",
        typeArguments: [{ kind: "PrimitiveI32Type" }],
      });
    });

    it("accepts a tuple variant called with the correct arity and types", () => {
      const result = diagnose(`
        enum Message { Move(i32, i32) }
        fn main() { let m: Message = Message::Move(1, 2); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a tuple variant called with too few arguments", () => {
      const result = diagnose(`
        enum Message { Move(i32, i32) }
        fn main() { let m = Message::Move(1); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "variant `Move` takes 2 argument(s), but 1 was supplied",
      );
    });

    it("rejects a tuple variant called with a mismatched argument type", () => {
      const result = diagnose(`
        enum Message { Move(i32, i32) }
        fn main() { let m = Message::Move(1, true); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "argument 2 to variant `Move` type mismatch: expected `i32`, found `bool`",
      );
    });

    it("rejects calling a struct variant with parens instead of braces", () => {
      const result = diagnose(`
        enum Message { Write { text: str } }
        fn main() { let m = Message::Write(1); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "variant `Write` has named fields; use `Write { ... }`",
      );
    });

    it("accepts a struct variant constructed with braces and the correct fields", () => {
      const result = diagnose(`
        enum Message { Write { text: str } }
        fn main() { let m: Message = Message::Write { text: "hi" }; }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a struct variant construction to its enum's real type, not an ambiguous placeholder", () => {
      const result = diagnose(`
        enum Message { Write { text: str } }
        fn main() { let m: i32 = Message::Write { text: "hi" }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "type mismatch: explicit annotation does not match initializer type",
      );
    });

    it("rejects a struct variant construction missing a required field", () => {
      const result = diagnose(`
        enum Message { Write { text: str, urgent: bool } }
        fn main() { let m = Message::Write { text: "hi" }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "missing required field `urgent` in struct literal of type `Write`",
      );
    });

    it("rejects a struct variant construction with an unknown field", () => {
      const result = diagnose(`
        enum Message { Write { text: str } }
        fn main() { let m = Message::Write { text: "hi", bogus: 1 }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "unknown field `bogus` for struct `Write`",
      );
    });

    it("rejects a bare unit-variant-shaped path naming an enum that doesn't exist", () => {
      const result = diagnose(`fn main() { let m = NotAnEnum::Variant; }`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find enum `NotAnEnum` in this scope",
      );
    });

    it("rejects a call-shaped construction naming an enum that doesn't exist", () => {
      const result = diagnose(`fn main() { let m = NotAnEnum::Variant(1); }`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find enum `NotAnEnum` in this scope",
      );
    });

    it("rejects a struct-literal-shaped construction naming an enum that doesn't exist", () => {
      const result = diagnose(
        `fn main() { let m = NotAnEnum::Variant { a: 1 }; }`,
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find enum `NotAnEnum` in this scope",
      );
    });
  });

  describe("match expressions (semantically analyzed)", () => {
    it("analyzes a match with a single plain-binding arm cleanly", () => {
      const result = diagnose("fn main() { match 1 { x => x }; }");
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a zero-arm match as non-exhaustive", () => {
      const result = diagnose("fn main() { match 1 {}; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "non-exhaustive patterns",
      );
    });

    it("analyzes a match used as an if-condition cleanly, since its own type comes from the arm bodies", () => {
      const result = diagnose("fn main() { if match 1 { x => true } { } }");
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a match with a single wildcard arm cleanly as a function's return value", () => {
      const result = diagnose("fn f(x: i32) -> i32 { match x { _ => 0 } }");
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a match used as a let initializer cleanly", () => {
      const result = diagnose(
        "fn f(x: i32) -> i32 { let y = match x { _ => 1 }; y }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a match whose only arm is a bare literal pattern as non-exhaustive", () => {
      const result = diagnose("fn f(x: i32) -> i32 { match x { 1 => 0 } }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "non-exhaustive patterns",
      );
    });
  });

  describe("match expressions over enum scrutinees (exhaustiveness)", () => {
    it("rejects a two-variant enum match covering only one variant, naming the missing one", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 { match m { Message::Quit => 0 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("Move");
    });

    it("rejects a three-variant enum match missing two variants, naming both", () => {
      const result = diagnose(`
        enum Message { Quit, Move, Stop }
        fn f(m: Message) -> i32 { match m { Message::Quit => 0 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("Move");
      expect(messageOf(result.diagnostics[0])).toContain("Stop");
    });

    it("analyzes a match covering both variants of a two-variant unit enum cleanly", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { Message::Quit => 0, Message::Move => 1 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a wildcard arm as satisfying enum exhaustiveness regardless of missing variants", () => {
      const result = diagnose(`
        enum Message { Quit, Move, Stop }
        fn f(m: Message) -> i32 {
          match m { Message::Quit => 0, _ => 1 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("binds a tuple variant's fields with their declared types, usable in the arm body", () => {
      const result = diagnose(`
        enum Message { Quit, Move(i32, i32) }
        fn f(m: Message) -> i32 {
          match m { Message::Quit => 0, Message::Move(a, b) => a + b }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("shorthand-binds a struct variant's field with its declared type, usable in the arm body", () => {
      const result = diagnose(`
        enum Message { Quit, Write { text: str } }
        fn f(m: Message) -> str {
          match m { Message::Quit => "", Message::Write { text } => text }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes an exhaustive match mixing unit, tuple, and struct variants cleanly", () => {
      const result = diagnose(`
        enum Message { Quit, Move(i32, i32), Write { text: str } }
        fn f(m: Message) -> i32 {
          match m {
            Message::Quit => 0,
            Message::Move(a, b) => a + b,
            Message::Write { text } => 0,
          }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not let an unrelated sibling enum's variants satisfy the scrutinee enum's own exhaustiveness", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        enum Other { A, B }
        fn f(m: Message) -> i32 { match m { Message::Quit => 0 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("Move");
    });
  });

  describe("match expressions over plain (non-enum) struct scrutinees", () => {
    it("analyzes a struct pattern over a plain struct scrutinee cleanly, binding fields with their declared types", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { match p { Point { x, y } => x + y } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a tuple-struct pattern over a plain tuple-struct scrutinee cleanly", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        fn f(p: Pair) -> i32 { match p { Pair(a, b) => a + b } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still resolves a struct pattern's fields when a trailing `..` omits the rest", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { match p { Point { x, .. } => x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an unknown field name in a plain struct pattern, naming the struct", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { match p { Point { x, z } => x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no field `z` on struct `Point`",
      );
    });

    it("rejects a tuple-struct pattern whose element count does not match the struct's own field count", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        fn f(p: Pair) -> i32 { match p { Pair(a) => a } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `Pair` has 2 field(s), but the pattern has 1",
      );
    });

    it("resolves a nested struct pattern reached through an outer struct field", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        struct Line { start: Point, end: Point }
        fn f(l: Line) -> i32 {
          match l { Line { start: Point { x, y }, end } => x + y }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a tuple-struct pattern used against a struct declared with named fields", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) { match p { Point(a, b) => a }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `Point` is not a tuple struct",
      );
    });

    it("rejects a struct pattern used against a struct declared with tuple fields", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        fn f(p: Pair) { match p { Pair { a } => a }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `Pair` does not have named fields",
      );
    });

    it("rejects a struct pattern naming a different struct than the scrutinee's own type", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        struct Other { x: i32, y: i32 }
        fn f(p: Point) { match p { Other { x, y } => x + y }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "expected struct `Point`, found `Other`",
      );
    });

    it("rejects a tuple-struct pattern naming a different struct than the scrutinee's own type", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        struct Duo(i32, i32);
        fn f(p: Pair) { match p { Duo(a, b) => a }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "expected struct `Pair`, found `Duo`",
      );
    });
  });

  describe("match expressions: struct/enum-variant pattern irrefutability", () => {
    it("treats a single struct-pattern arm over a plain struct as exhaustive with no other arms", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { match p { Point { x, y } => x + y } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("treats a single tuple-struct-pattern arm over a single-variant enum as exhaustive with no other arms", () => {
      const result = diagnose(`
        enum Wrapper { Only(i32) }
        fn f(w: Wrapper) -> i32 { match w { Wrapper::Only(x) => x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects a single tuple-struct-pattern arm over a multi-variant enum as non-exhaustive", () => {
      const result = diagnose(`
        enum Wrapper { Only(i32), Empty }
        fn f(w: Wrapper) -> i32 { match w { Wrapper::Only(x) => x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("Empty");
    });
  });

  describe("match expressions over bool scrutinees (exhaustiveness)", () => {
    it("rejects a bool match covering only true", () => {
      const result = diagnose("fn f(x: bool) -> i32 { match x { true => 0 } }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("false");
    });

    it("rejects a bool match covering only false", () => {
      const result = diagnose(
        "fn f(x: bool) -> i32 { match x { false => 0 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("true");
    });

    it("analyzes a bool match covering both true and false cleanly", () => {
      const result = diagnose(
        "fn f(x: bool) -> i32 { match x { true => 0, false => 1 } }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a bool match with one literal arm plus a wildcard cleanly", () => {
      const result = diagnose(
        "fn f(x: bool) -> i32 { match x { true => 0, _ => 1 } }",
      );
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("match expressions: unreachable-arm detection", () => {
    it("rejects a duplicate bool literal arm as unreachable", () => {
      const result = diagnose(
        "fn f(x: bool) -> i32 { match x { true => 0, true => 1, false => 2 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("rejects a duplicate enum-variant arm as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m {
            Message::Quit => 0,
            Message::Quit => 1,
            Message::Move => 2,
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("rejects an arm following an unconditional wildcard as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { _ => 0, Message::Quit => 1 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("rejects an arm fully subsumed by an earlier or-pattern as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m {
            Message::Quit | Message::Move => 0,
            Message::Quit => 1,
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("treats an or-pattern with a wildcard alternative as irrefutable, satisfying exhaustiveness alone", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { Message::Quit | _ => 0 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an or-pattern alternative following an already-irrefutable earlier one as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { _ | Message::Quit => 0 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("rejects an arm following an irrefutable or-pattern as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { Message::Quit | _ => 0, Message::Move => 1 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("points each unreachable-arm diagnostic at its own arm, not always the last one", () => {
      const source = `
        enum Message { A, B, C }
        fn f(m: Message) -> i32 {
          match m { _ => 0, Message::A => 1, Message::B => 2 }
        }
      `;
      const { result } = analyzeWithTokens(source);
      expect(result.diagnostics).toHaveLength(2);
      const [first, second] = result.diagnostics;
      assert(first !== undefined, "Expected first diagnostic");
      assert(second !== undefined, "Expected second diagnostic");
      assert(isSome(first.span), "Expected first span");
      assert(isSome(second.span), "Expected second span");
      expect(first.span.value.start).toBe(source.indexOf("Message::A"));
      expect(second.span.value.start).toBe(source.indexOf("Message::B"));
    });
  });

  describe("match expressions: guards and exhaustiveness", () => {
    it("does not let a guarded arm covering the only gap satisfy exhaustiveness", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message, cond: bool) -> i32 {
          match m {
            Message::Quit => 0,
            Message::Move if cond => 1,
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("Move");
    });

    it("does not let a guarded arm make a later identical unguarded arm unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message, cond: bool) -> i32 {
          match m {
            Message::Quit if cond => 0,
            Message::Quit => 1,
            Message::Move => 2,
          }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not flag a bare wildcard as unreachable when only a guarded wildcard precedes it", () => {
      const result = diagnose(`
        fn f(x: i32, cond: bool) -> i32 {
          match x { _ if cond => 0, _ => 1 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("match expressions over a #[non_exhaustive] enum", () => {
    it("analyzes an exhaustive match with no wildcard cleanly within the enum's own defining scope", () => {
      // TODO(Hedge-222): cross-package enforcement (a foreign match
      // needing `_`) has no referent yet - there's no module/package
      // system (ROADMAP Slice 7). Every match the compiler can analyze
      // today is "within the defining package", so #[non_exhaustive] is a
      // real no-op pre-Slice-7, not an oversight.
      const result = diagnose(`
        #[non_exhaustive]
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { Message::Quit => 0, Message::Move => 1 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("match expressions over other scrutinee types (general coverage rule)", () => {
    it("rejects an i32 match covering only literal arms, with no wildcard or binding", () => {
      const result = diagnose(
        "fn f(x: i32) -> i32 { match x { 1 => 0, 2 => 1 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
    });

    it("accepts an i32 match with a final bare-binding arm (not `_`) as exhaustive", () => {
      const result = diagnose(
        "fn f(x: i32) -> i32 { match x { 1 => 0, n => n } }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a str match covering only literal arms, with no wildcard or binding", () => {
      const result = diagnose(
        `fn f(x: str) -> i32 { match x { "a" => 0, "b" => 1 } }`,
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
    });

    it("rejects a char match covering only literal arms, with no wildcard or binding", () => {
      const result = diagnose(
        "fn f(x: char) -> i32 { match x { 'a' => 0, 'b' => 1 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
    });
  });

  describe("match expressions: cascade hygiene", () => {
    it("does not cascade a non-exhaustive diagnostic when the scrutinee name is unresolved", () => {
      const result = diagnose(
        "fn f() -> i32 { match undefined_var { 1 => 0 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("Cannot find name");
    });

    it("does not cascade a non-exhaustive diagnostic when the scrutinee's own type is already erroneous", () => {
      const result = diagnose(
        "fn f(x: i32) -> i32 { match x.nonexistent { 1 => 0 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "field access on non-struct type",
      );
    });
  });

  describe("while let (parsed, not yet semantically analyzed)", () => {
    it("rejects a while-let with a clean 'not yet supported' diagnostic", () => {
      const result = diagnose("fn main() { while let y = opt { } }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "not yet supported by semantic analysis",
      );
    });
  });

  describe("if let (semantically analyzed)", () => {
    it("analyzes an if-let with a valid enum scrutinee and pattern cleanly", () => {
      const result = diagnose(`
        enum Maybe { Some(i32), None }
        fn main() {
          let opt = Maybe::Some(1);
          if let Maybe::Some(x) = opt {
            print(x);
          }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a refutable multi-variant enum pattern, unlike let position", () => {
      const result = diagnose(`
        enum Message { Quit, Move(i32) }
        fn main() {
          let m = Message::Quit;
          if let Message::Move(x) = m {
            print(x);
          }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a reference to the if-let pattern's bound name from the else branch", () => {
      const result = diagnose(`
        enum Maybe { Some(i32), None }
        fn main() {
          let opt = Maybe::Some(1);
          if let Maybe::Some(x) = opt {
          } else {
            print(x);
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "x" in this scope.',
      );
    });

    it("rejects a reference to the if-let pattern's bound name after the whole if", () => {
      const result = diagnose(`
        enum Maybe { Some(i32), None }
        fn main() {
          let opt = Maybe::Some(1);
          if let Maybe::Some(x) = opt {
          }
          print(x);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "x" in this scope.',
      );
    });

    it("reports exactly one diagnostic for an undefined scrutinee, no cascade", () => {
      const result = diagnose("fn main() { if let y = opt { } }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "opt" in this scope.',
      );
    });
  });

  describe("Slice 3 pattern kinds in let position (parser accepts, semantic analysis rejects)", () => {
    it("rejects a bare literal pattern in a let statement as refutable", () => {
      const result = diagnose("fn main() { let 1 = 5; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toBe(
        "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
      );
    });

    it("rejects a range pattern in a let statement as refutable", () => {
      const result = diagnose("fn main() { let 1..=5 = 3; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toBe(
        "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
      );
    });

    it("rejects an or-pattern of two refutable literals in a let statement as refutable", () => {
      const result = diagnose("fn main() { let 1 | 2 = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toBe(
        "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
      );
    });

    it("rejects a tuple pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let (a, b) = (1, 2); }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a struct pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let Point { x, y } = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a tuple-struct pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let Some(x) = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a bare path pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let Message::Quit = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a slice pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let [a, ..tail] = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a destructuring pattern in function-parameter position too, not just let", () => {
      const result = diagnose("fn f(Point { x, y }: i32) {}");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects an @-binding with a subpattern in a let statement instead of silently dropping the constraint", () => {
      const result = diagnose("fn main() { let n @ 1..=5 = 3; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });
  });

  describe("irrefutable destructuring in let/parameter position", () => {
    it("destructures a struct pattern in a let statement, binding every field", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { let Point { x, y } = p; x + y }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("destructures a struct pattern in function-parameter position, binding every field", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(Point { x, y }: Point) -> i32 { x + y }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("destructures a tuple-struct pattern in a let statement", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        fn f(pair: Pair) -> i32 { let Pair(a, b) = pair; a + b }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("destructures a nested struct pattern in a let statement, binding names at every depth", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        struct Line { start: Point, end: Point }
        fn f(l: Line) -> i32 {
          let Line { start: Point { x, y }, end } = l;
          x + y
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("binds only the named fields when a let-position struct pattern has a trailing `..`", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { let Point { x, .. } = p; x + y }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("y");
    });

    it("destructures a single-variant enum's tuple pattern in a let statement", () => {
      const result = diagnose(`
        enum Wrapper { Only(i32) }
        fn f(w: Wrapper) -> i32 { let Wrapper::Only(x) = w; x }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("honors a per-field `mut` sigil in a let-position struct pattern, allowing that field alone to be reassigned", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { let Point { x: mut x, y } = p; x = 5; x + y }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects reassigning a let-position struct pattern field with no `mut` sigil", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { let Point { x, y } = p; y = 5; x + y }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot assign to immutable binding",
      );
    });

    it("rejects a refutable multi-variant enum-variant pattern in a let statement, naming `if let`", () => {
      const result = diagnose(`
        enum MyOption { MySome(i32), MyNone }
        fn f(opt: MyOption) { let MyOption::MySome(v) = opt; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
      );
    });
  });

  describe("top-level item restriction", () => {
    it("bare expression at top level is an error", () => {
      const result = diagnose("x + y;");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "only function, struct, enum, const, and static declarations are allowed at the top level",
      );
    });

    it("let statement at top level is an error", () => {
      const result = diagnose("let x = 1;");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "only function, struct, enum, const, and static declarations are allowed at the top level",
      );
    });

    it("block at top level is an error", () => {
      const result = diagnose("{ 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "only function, struct, enum, const, and static declarations are allowed at the top level",
      );
    });

    it("function declaration at top level is accepted", () => {
      const result = diagnose("fn f() {}");
      expect(result.diagnostics).toEqual([]);
    });

    it("struct declaration at top level is accepted", () => {
      const result = diagnose("struct Foo;");
      expect(result.diagnostics).toEqual([]);
    });

    it("names enum among the allowed top-level declarations in the restriction message", () => {
      const result = diagnose("x + y;");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("enum");
    });

    it("const declaration at top level is accepted", () => {
      const result = diagnose("const N: usize = 3;");
      expect(result.diagnostics).toEqual([]);
    });

    it("static declaration at top level is accepted", () => {
      const result = diagnose("static COUNT: i32 = 0;");
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("const declarations", () => {
    it.each([
      "const N: i32 = 3;",
      "const N: i32 = -3;",
      "const N: bool = true;",
      "const N: char = 'x';",
      "const N: f64 = 1.5;",
      'const N: str = "hello";',
    ])("folds a %s literal initializer with no diagnostics", (source) => {
      const result = diagnose(source);
      expect(result.diagnostics).toEqual([]);
    });

    it("folds the boundary values i32::MIN and i32::MAX", () => {
      const result = diagnose(
        "const MIN: i32 = -2147483648; const MAX: i32 = 2147483647;",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("folds zero", () => {
      const result = diagnose("const ZERO: i32 = 0;");
      expect(result.diagnostics).toEqual([]);
    });

    it("inlines a const's folded value at its reference site", () => {
      const { result } = analyzeWithTokens(
        "const MAX: i32 = 100; fn f() -> i32 { MAX }",
      );
      expect(result.diagnostics).toEqual([]);
      const fn = result.program.items.find((item) => item.kind === "Function");
      assert(fn?.kind === "Function", "expected a Function item");
      const trailing = fn.body.trailingExpression;
      assert(
        isSome(trailing),
        "expected the function body to have a trailing expression",
      );
      expect(trailing.value).toMatchObject({
        kind: "IntLiteral",
        value: "100",
      });
    });

    describe("operator coverage", () => {
      it.each([
        ["const N: i32 = 1 + 2;"],
        ["const N: i32 = 5 - 2;"],
        ["const N: i32 = 3 * 4;"],
        ["const N: i32 = 7 / 2;"],
        ["const N: i32 = 7 % 2;"],
        ["const N: i32 = 1 & 3;"],
        ["const N: i32 = 1 | 2;"],
        ["const N: i32 = 1 ^ 3;"],
        ["const N: i32 = 1 << 2;"],
        ["const N: i32 = 8 >> 2;"],
        ["const N: bool = 1 < 2;"],
        ["const N: bool = 2 > 1;"],
        ["const N: bool = 1 <= 1;"],
        ["const N: bool = 1 >= 1;"],
        ["const N: bool = 1 == 1;"],
        ["const N: bool = 1 != 2;"],
        ["const N: bool = true && false;"],
        ["const N: bool = true || false;"],
        ["const N: i32 = -5;"],
        ["const N: bool = !true;"],
        ['const N: bool = "a" == "a";'],
        ['const N: bool = "a" != "b";'],
        ['const N: bool = "a" < "b";'],
        ["const N: f64 = 1.5 + 2.5;"],
        ["const N: f64 = 5.5 - 2.5;"],
        ["const N: f64 = 2.0 * 3.5;"],
        ["const N: f64 = 7.0 % 2.0;"],
        ["const N: bool = 1.5 < 2.5;"],
        ["const N: bool = 2.5 > 1.5;"],
        ["const N: bool = 1.5 == 1.5;"],
        ["const N: bool = 'a' < 'b';"],
        ["const N: bool = 'a' == 'a';"],
        ["const N: bool = 'b' != 'a';"],
      ])("folds %s with no diagnostics", (source) => {
        const result = diagnose(source);
        expect(result.diagnostics).toEqual([]);
      });
    });

    describe("settled-semantics interactions", () => {
      it("wraps on integer overflow (two's complement), matching runtime i32 arithmetic", () => {
        const { result } = analyzeWithTokens(
          "const N: i32 = 2147483647 + 1; fn f() -> i32 { N }",
        );
        expect(result.diagnostics).toEqual([]);
        const fn = result.program.items.find(
          (item) => item.kind === "Function",
        );
        assert(fn !== undefined, "expected a Function item");
        const trailing = fn.body.trailingExpression;
        assert(isSome(trailing), "expected a trailing expression");
        expect(trailing.value).toMatchObject({
          kind: "UnaryExpression",
          operator: "Neg",
          operand: { kind: "IntLiteral", value: "2147483648" },
        });
      });

      it("truncates negative division toward zero", () => {
        const { result } = analyzeWithTokens(
          "const N: i32 = -7 / 2; fn f() -> i32 { N }",
        );
        expect(result.diagnostics).toEqual([]);
        const fn = result.program.items.find(
          (item) => item.kind === "Function",
        );
        assert(fn?.kind === "Function", "expected a Function item");
        const trailing = fn.body.trailingExpression;
        assert(isSome(trailing), "expected a trailing expression");
        expect(trailing.value).toMatchObject({
          kind: "UnaryExpression",
          operator: "Neg",
          operand: { kind: "IntLiteral", value: "3" },
        });
      });

      it("folds float division by zero to Infinity with no zero-guard diagnostic", () => {
        const { result } = analyzeWithTokens(
          "const N: f64 = 1.0 / 0.0; fn f() -> f64 { N }",
        );
        expect(result.diagnostics).toEqual([]);
        const fn = result.program.items.find(
          (item) => item.kind === "Function",
        );
        assert(fn?.kind === "Function", "expected a Function item");
        const trailing = fn.body.trailingExpression;
        assert(isSome(trailing), "expected a trailing expression");
        expect(trailing.value).toMatchObject({
          kind: "FloatLiteral",
          value: "Infinity",
        });
      });
    });

    describe("chaining and forward references", () => {
      it("resolves a const initializer that references another const", () => {
        const result = diagnose("const A: i32 = 1; const B: i32 = A + 1;");
        expect(result.diagnostics).toEqual([]);
      });

      it("resolves a const initializer that forward-references a const declared later in the file", () => {
        const result = diagnose("const B: i32 = A + 1; const A: i32 = 1;");
        expect(result.diagnostics).toEqual([]);
      });
    });

    describe("malformed and adversarial initializers", () => {
      it("rejects a self-referencing const as a cycle, not a stack overflow", () => {
        const result = diagnose("const A: i32 = A;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("itself");
      });

      it("rejects a mutually cyclic pair of consts with exactly one diagnostic", () => {
        const result = diagnose("const A: i32 = B; const B: i32 = A;");
        expect(result.diagnostics).toHaveLength(1);
      });

      it("rejects a call to a non-const function as a non-const-foldable initializer", () => {
        const result = diagnose("fn one() -> i32 { 1 } const N: i32 = one();");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain(
          "compile-time constant expression",
        );
      });

      it("rejects a reference to a static in a const initializer as non-const-foldable", () => {
        const result = diagnose("static COUNT: i32 = 0; const N: i32 = COUNT;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain(
          "compile-time constant expression",
        );
      });

      it("rejects a reference to an undeclared name in a const initializer", () => {
        const result = diagnose("const N: i32 = MISSING;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("MISSING");
      });

      it("rejects string concatenation as non-const-foldable, since it is not primitive arithmetic", () => {
        const result = diagnose('const N: str = "a" + "b";');
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain(
          "compile-time constant expression",
        );
      });

      it("rejects a const whose folded value doesn't match its declared type", () => {
        const result = diagnose("const N: bool = 1 + 2;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("declared type");
      });

      it("rejects division by zero in a const initializer as a diagnostic, not a crash", () => {
        const result = diagnose("const N: i32 = 1 / 0;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("divide by zero");
      });

      it("rejects a negative shift amount in a const initializer as a diagnostic, not a crash", () => {
        const result = diagnose("const N: i32 = 1 << -1;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("shift");
      });

      it("rejects an excessively large shift amount in a const initializer as a diagnostic, not a crash", () => {
        // A raw BigInt `<<` with a huge positive shift tries to allocate an
        // astronomically large value before any wrapping ever gets a chance
        // to run - this must be rejected before the shift is attempted, not
        // after, or it throws instead of diagnosing.
        const result = diagnose("const N: i32 = 1 << 100000000000;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("shift");
      });

      it("rejects an out-of-range shift amount via >> the same way as <<", () => {
        const result = diagnose("const N: i32 = 1 >> 100000000000;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("shift");
      });

      it("accepts a shift amount at the boundary of a 64-bit width", () => {
        const result = diagnose("const N: i64 = 1 << 63;");
        expect(result.diagnostics).toEqual([]);
      });

      it("rejects a shift amount within [0, 64) but past a narrower declared width's own bit count", () => {
        // Regression: the shift-amount bound must track the const's actual
        // declared width, not a flat 64 - a runtime (non-const) i32 shift
        // lowers to JS's native `<<`, which masks the shift count to 5 bits
        // (mod 32). A const fold using full-precision BigInt shift + 32-bit
        // wrap would otherwise silently disagree with that: `1 << 40` folds
        // to 0 at compile time but runs to 256, a real determinism break.
        const result = diagnose("const N: i32 = 1 << 40;");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("shift");
      });

      it("does not cascade past the one diagnostic for a broken const referenced elsewhere", () => {
        const result = diagnose(
          "const A: i32 = MISSING; const B: i32 = A + 1; fn f() -> i32 { A + B }",
        );
        expect(result.diagnostics).toHaveLength(1);
      });

      it("rejects a const whose name collides with an existing top-level function", () => {
        // A reference to the shared name always tries the const first (see
        // `analyzeExpression`'s "PathExpression" case), so `X()` against a
        // same-named function would otherwise try to call the const's
        // inlined literal value instead of the function - a real miscompile,
        // not just shadowing.
        const result = diagnose("const X: i32 = 100; fn X() -> i32 { 1 }");
        expect(result.diagnostics).toHaveLength(1);
        assert(result.diagnostics[0] !== undefined, "Expected diagnostics");
        expect(messageOf(result.diagnostics[0])).toContain("collides");
      });

      it("rejects a const/static name collision with exactly one correctly-labeled diagnostic, const declared first", () => {
        const result = diagnose("const X: i32 = 1; static X: i32 = 0;");
        expect(result.diagnostics).toHaveLength(1);
        assert(result.diagnostics[0] !== undefined, "Expected diagnostics");
        expect(messageOf(result.diagnostics[0])).toContain("collides");
        expect(messageOf(result.diagnostics[0])).not.toContain("function");
      });

      it("rejects a const/static name collision with exactly one correctly-labeled diagnostic, static declared first", () => {
        // Regression: statics get `bind()`-registered into scope as
        // `registerConstsAndStatics`'s loop runs, so a naive same-scope
        // check against that scope map is order-dependent - this ordering
        // used to produce a misleading "collides with an existing function
        // name" diagnostic instead of correctly naming the static.
        const result = diagnose("static X: i32 = 0; const X: i32 = 1;");
        expect(result.diagnostics).toHaveLength(1);
        assert(result.diagnostics[0] !== undefined, "Expected diagnostics");
        expect(messageOf(result.diagnostics[0])).toContain("collides");
        expect(messageOf(result.diagnostics[0])).not.toContain("function");
      });
    });
  });

  describe("static declarations", () => {
    it("accepts a static with a literal initializer, with no diagnostics", () => {
      const result = diagnose("static COUNT: i32 = 0;");
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a static whose initializer calls an ordinary (non-const) function", () => {
      const result = diagnose(
        "fn make() -> i32 { 42 } static X: i32 = make();",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a reference to an undeclared name in a static initializer", () => {
      const result = diagnose("static X: i32 = MISSING;");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("MISSING");
    });

    it("rejects a static whose initializer doesn't match its declared type", () => {
      const result = diagnose("static X: bool = 1;");
      expect(result.diagnostics).toHaveLength(1);
    });

    it("rejects pub on a static declaration", () => {
      const result = diagnose("pub static X: i32 = 0;");
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain("pub");
    });

    it("rejects a static whose name collides with an existing top-level function", () => {
      const result = diagnose("fn foo() {} static foo: i32 = 0;");
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(result.diagnostics[0])).toContain("collides");
    });

    it("a reference to a static lowers to a zero-argument call to its own name", () => {
      const { result } = analyzeWithTokens(
        "static COUNT: i32 = 0; fn f() -> i32 { COUNT }",
      );
      expect(result.diagnostics).toEqual([]);
      const fn = result.program.items.find((item) => item.kind === "Function");
      assert(fn !== undefined, "expected a Function item");
      const trailing = fn.body.trailingExpression;
      assert(isSome(trailing), "expected a trailing expression");
      expect(trailing.value).toMatchObject({
        kind: "CallExpression",
        callee: { kind: "PathExpression" },
        arguments: [],
      });
    });
  });

  describe("function-local const and static", () => {
    it.each([
      {
        description: "a const declared inside a function body",
        source: "fn f() -> i32 { const N: i32 = 3; N }",
      },
      {
        description:
          "a function-local const that forward-references another local const",
        source: "fn f() -> i32 { const B: i32 = A + 1; const A: i32 = 1; B }",
      },
      {
        description:
          "a block-local const sharing a name with a function declared outside its block",
        source: "fn X() -> i32 { 2 } fn f() -> i32 { const X: i32 = 1; X }",
      },
      {
        description: "a let shadowing a const declared in the same block",
        source: "fn f() -> i32 { const X: i32 = 1; let X = 2; X }",
      },
    ])("accepts $description with no diagnostics", ({ source }) => {
      const result = diagnose(source);
      expect(result.diagnostics).toEqual([]);
    });

    it("lets a block-local const shadow an outer const of the same name", () => {
      const { result } = analyzeWithTokens(
        "const N: i32 = 1; fn f() -> i32 { const N: i32 = 2; N }",
      );
      expect(result.diagnostics).toEqual([]);
      const fn = result.program.items.find((item) => item.kind === "Function");
      assert(fn !== undefined, "expected a Function item");
      const trailing = fn.body.trailingExpression;
      assert(isSome(trailing), "expected a trailing expression");
      expect(trailing.value).toMatchObject({ kind: "IntLiteral", value: "2" });
    });

    it("rejects redefining a const twice in the same block", () => {
      const result = diagnose(
        "fn f() -> i32 { const N: i32 = 1; const N: i32 = 2; N }",
      );
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain(
        "defined more than once",
      );
    });

    it("rejects a block-local const declared before a function of the same name", () => {
      const result = diagnose(
        "fn f() -> i32 { const X: i32 = 1; fn X() -> i32 { 2 } 3 }",
      );
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "const `X` collides with an existing function name",
      ]);
    });

    it("rejects a block-local const declared after a function of the same name", () => {
      const result = diagnose(
        "fn f() -> i32 { fn X() -> i32 { 2 } const X: i32 = 1; 3 }",
      );
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "const `X` collides with an existing function name",
      ]);
    });

    it("rejects a static declared inside a function body", () => {
      const result = parse(tokenize("fn f() { static X: i32 = 0; }").tokens);
      expect(result.program).toEqual(none());
      assert(result.diagnostics[0] !== undefined, "expected a diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain("Static");
    });

    it("lets a function parameter shadow an outer const of the same name", () => {
      const { result } = analyzeWithTokens(
        "const X: i32 = 100; fn f(X: i32) -> i32 { X }",
      );
      expect(result.diagnostics).toEqual([]);
      const fn = result.program.items.find((item) => item.kind === "Function");
      assert(fn !== undefined, "expected a Function item");
      const trailing = fn.body.trailingExpression;
      assert(isSome(trailing), "expected a trailing expression");
      // The parameter, not the const's inlined value - a genuine
      // PathExpression reading the parameter, not an IntLiteral.
      expect(trailing.value).toMatchObject({ kind: "PathExpression" });
    });

    it("lets a local let binding shadow an outer const of the same name", () => {
      const { result } = analyzeWithTokens(
        "const X: i32 = 100; fn f() -> i32 { let X = 7; X }",
      );
      expect(result.diagnostics).toEqual([]);
      const fn = result.program.items.find((item) => item.kind === "Function");
      assert(fn !== undefined, "expected a Function item");
      const trailing = fn.body.trailingExpression;
      assert(isSome(trailing), "expected a trailing expression");
      expect(trailing.value).toMatchObject({ kind: "PathExpression" });
    });

    it("lets a let binding shadow a const declared in the same block", () => {
      const { result } = analyzeWithTokens(
        "fn f() -> i32 { const X: i32 = 100; let X = 7; X }",
      );
      expect(result.diagnostics).toEqual([]);
      const fn = result.program.items.find((item) => item.kind === "Function");
      assert(fn !== undefined, "expected a Function item");
      const trailing = fn.body.trailingExpression;
      assert(isSome(trailing), "expected a trailing expression");
      expect(trailing.value).toMatchObject({ kind: "PathExpression" });
    });

    it("rejects a repeat count naming a let that shadows a same-block const", () => {
      const result = diagnose(
        "fn main() { const N: i32 = 3; let N = 1; let a = [0; N]; print(N); }",
      );
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "array length must be a compile-time constant expression",
      ]);
    });

    it("rejects an array length naming a let that shadows a same-block const", () => {
      const result = diagnose(
        "fn main() { const N: usize = 3; let N = 1; let a: [i32; N] = [1, 2, 3]; print(a); }",
      );
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "array length must be a compile-time constant expression",
        "type mismatch: explicit annotation does not match initializer type",
      ]);
    });

    it("still folds a repeat count that precedes a let shadowing the same-block const", () => {
      const result = diagnose(
        "fn main() { const N: i32 = 3; let a = [0; N]; let N = 1; print(a); print(N); }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("folds a const initializer to the same-block const, not a let shadowing it", () => {
      const { result } = analyzeWithTokens(
        "fn f() -> i32 { const N: i32 = 3; let N = 1; const M: i32 = N; M }",
      );
      expect(result.diagnostics).toEqual([]);
      const fn = result.program.items.find((item) => item.kind === "Function");
      assert(fn !== undefined, "expected a Function item");
      const trailing = fn.body.trailingExpression;
      assert(isSome(trailing), "expected a trailing expression");
      expect(trailing.value).toMatchObject({ kind: "IntLiteral", value: "3" });
    });

    it("rejects a const initializer referencing a name shadowed by an outer function's parameter", () => {
      const result = diagnose(
        "const X: i32 = 100; fn f(X: i32) -> i32 { const Y: i32 = X + 1; Y }",
      );
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain(
        "compile-time constant expression",
      );
    });

    it("resolves a const array length correctly even from inside a function whose parameter shadows the const's name elsewhere", () => {
      // Regression check for the scope-stack alignment `analyzeFunctionDecl`
      // and `analyzeBlock` must share: a same-named parameter in a sibling
      // function must not desync const/static frame indices for this one.
      const result = diagnose(`
        const N: usize = 3;
        fn g(N: i32) -> i32 { N }
        fn f() {
          let arr: [i32; N] = [1, 2, 3];
          print(arr);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  it("accepts &x as a shared borrow of a parameter, with no diagnostics", (): void => {
    const result = diagnose("fn f(x: i32) { &x; }");
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an unsupported param type naming an undeclared type", (): void => {
    const result = diagnose("fn f(x: UnknownType) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.severity).toBe("error");
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot find type `UnknownType` in this scope",
    );
  });

  it("rejects a qualified type in a param position as not yet supported", (): void => {
    const result = diagnose("fn f(x: i32::Foo) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.severity).toBe("error");
    expect(messageOf(result.diagnostics[0])).toBe(
      "qualified type paths are not supported yet",
    );
  });

  it("distinguishes a name that never resolves from a recognized-but-unbuilt construct, by both wording and code", (): void => {
    const undeclared = diagnose("fn f(x: UnknownType) {}").diagnostics[0];
    const unbuilt = diagnose("fn f(x: i32::Foo) {}").diagnostics[0];
    expect(undeclared?.code).toBe("HEDGE-NAME-001");
    expect(messageOf(undeclared)).toBe(
      "cannot find type `UnknownType` in this scope",
    );
    expect(unbuilt?.code).toBe("HEDGE-UNSUPPORTED-001");
    expect(messageOf(unbuilt)).toBe(
      "qualified type paths are not supported yet",
    );
  });

  it("unsupported param type diagnostic span points at the type token", (): void => {
    const source = "fn f(x: UnknownType) {}";
    const { result } = analyzeWithTokens(source);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected diagnostics");
    const span = result.diagnostics[0].span;
    assert(isSome(span), "Expected span");
    expect(span.value.start).toBe(source.indexOf("UnknownType"));
  });

  it("accepts a struct type as a function parameter type", (): void => {
    const result = diagnose(`
      struct Boxed { value: i32 }
      fn take(v: Boxed) { print(v.value); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a struct type as a function return type", (): void => {
    const result = diagnose(`
      struct Boxed { value: i32 }
      fn make() -> Boxed { Boxed { value: 1 } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  describe("integer literal range validation", () => {
    describe("negated literal in binary expression", () => {
      it("rejects a negated literal below i8 min in a comparison", () => {
        const result = diagnose("fn f(x: i8) { print(-0x81 == x); }");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain(
          "out of range for i8",
        );
      });

      it("accepts a negated literal at exactly i8 min in a comparison", () => {
        const result = diagnose("fn f(x: i8) { print(-0x80 == x); }");
        expect(result.diagnostics).toEqual([]);
      });
    });
  });

  it("rejects comparisons with right-side boolean", (): void => {
    const result = diagnose("fn main() { let x = 1 < (2 < 3); }");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.severity).toBe("error");
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("rejects comparisons with left-side boolean", (): void => {
    const result = diagnose("fn main() { let x = (1 < 2) < 3; }");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.severity).toBe("error");
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("rejects ordering comparison between two booleans", (): void => {
    const result = diagnose("fn main() { let x = true < false; }");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.severity).toBe("error");
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("rejects arithmetic on unit-typed operands", (): void => {
    const result = diagnose('fn main() { let x = print("hi") + 1; }');
    const traitBoundError = result.diagnostics.find((d) =>
      messageOf(d).includes("trait bound"),
    );
    assert(traitBoundError !== undefined, "Expected a trait-bound error");
    expect(traitBoundError.severity).toBe("error");
    expect(messageOf(traitBoundError)).toContain("()");
  });

  it.each(["=", "+=", "-=", "*=", "/=", "%=", "<<=", ">>="])(
    "rejects `%s` assignment to immutable let binding",
    (op): void => {
      const result = diagnose(`fn main() { let x = 1; x ${op} 1; print(x); }`);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot assign to immutable binding",
      );
    },
  );

  it("rejects field assignment to immutable binding (inherited mutability)", (): void => {
    const result = diagnose("fn f(s: Point) { s.x = 1; }");
    expect(
      result.diagnostics.some(
        (d) =>
          d.severity === "error" &&
          messageOf(d) === "cannot assign to immutable binding",
      ),
    ).toBe(true);
  });

  it.each(["=", "+="])(
    "rejects `%s` on a non-place left-hand side, with one diagnostic and no follow-on operand check",
    (op): void => {
      const result = diagnose(`fn main() { let x: i32 = 1; (x + 1) ${op} 2; }`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "only a local binding, a parameter, or a field, index, or dereference of one can be assigned to directly",
      );
    },
  );

  it("emits exactly one diagnostic for an unsupported param type on a block-local fn", (): void => {
    const result = diagnose("fn main() { fn f(x: unknownType) {} }");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot find type `unknownType` in this scope",
    );
  });

  it("struct defined in one function body does not leak into a sibling function", (): void => {
    const result = diagnose(`
      fn first() { struct Foo { x: i32 } }
      fn second() { struct Foo { x: i32 } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("does not cascade a type-mismatch diagnostic for an unresolved let initializer", (): void => {
    const { diagnostics } = diagnose("fn main() { let x: i32 = missing_var; }");
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected diagnostics");
    expect(messageOf(diagnostics[0])).toContain("missing_var");
  });

  it("rejects a genuinely unit-typed let initializer against a non-unit annotation", (): void => {
    const { diagnostics } = diagnose("fn main() { let x: i32 = {}; }");
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected diagnostics");
    expect(diagnostics[0].severity).toBe("error");
    expect(messageOf(diagnostics[0])).toContain("type mismatch");
  });

  describe("range expression analysis", () => {
    it("recurses into both operands, reporting each unresolved name once", (): void => {
      const { diagnostics } = diagnose(
        "fn main() { let x = missing_start..missing_end; }",
      );
      expect(diagnostics).toHaveLength(2);
      expect(messageOf(diagnostics[0])).toContain("missing_start");
      expect(messageOf(diagnostics[1])).toContain("missing_end");
    });

    it("does not cascade a spurious type-mismatch when used as a mismatched-type let initializer (UnitType is ambiguous, not genuine)", (): void => {
      const { diagnostics } = diagnose("fn main() { let x: i32 = 1..2; }");
      expect(diagnostics).toEqual([]);
    });
  });

  describe("function return type", () => {
    it("rejects a body whose trailing expression does not match the declared return type", (): void => {
      const { diagnostics } = diagnose('fn bad() -> i32 { "x" }');
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].severity).toBe("error");
      expect(messageOf(diagnostics[0])).toContain("return type mismatch");
      expect(messageOf(diagnostics[0])).toContain("i32");
      expect(messageOf(diagnostics[0])).toContain("str");
    });

    it("return type mismatch diagnostic span points at the trailing expression", (): void => {
      const source = 'fn bad() -> i32 { "x" }';
      const { result } = analyzeWithTokens(source);
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected diagnostics");
      const span = result.diagnostics[0].span;
      assert(isSome(span), "Expected span");
      expect(span.value.start).toBe(source.indexOf('"x"'));
    });

    it("accepts a matching i32 return type", (): void => {
      const result = diagnose("fn f() -> i32 { 5 }");
      expect(result.diagnostics).toEqual([]);
    });

    it("coerces an unsuffixed literal trailing expression to the declared return type", (): void => {
      const result = diagnose("fn f() -> u8 { 5 }");
      expect(result.diagnostics).toEqual([]);
    });

    describe("literal coercion through a binary expression", () => {
      it("coerces both operands of an arithmetic expression to the annotated type", () => {
        const result = diagnose("fn main() { let v: i8 = 1 + 1; }");
        expect(result.diagnostics).toEqual([]);
      });

      it("coerces both operands to a bigint-backed annotated type", () => {
        const result = diagnose("fn main() { let v: i64 = 1 + 1; }");
        expect(result.diagnostics).toEqual([]);
      });

      it("coerces through a nested arithmetic expression", () => {
        const result = diagnose("fn main() { let v: i8 = (1 + 2) * 3; }");
        expect(result.diagnostics).toEqual([]);
      });

      it("coerces through a bitwise expression", () => {
        const result = diagnose("fn main() { let v: i8 = 1 & 2; }");
        expect(result.diagnostics).toEqual([]);
      });

      it("coerces a negated operand alongside a plain one", () => {
        const result = diagnose("fn main() { let v: i8 = -1 + 2; }");
        expect(result.diagnostics).toEqual([]);
      });

      it("range-checks each operand against the coerced type", () => {
        const result = diagnose("fn main() { let v: i8 = 200 + 1; }");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain(
          "out of range for i8",
        );
      });

      it("does not coerce through a comparison operator, whose result is always bool", () => {
        const result = diagnose("fn main() { let v: i8 = 1 < 2; }");
        expect(result.diagnostics).toHaveLength(1);
        expect(messageOf(result.diagnostics[0])).toContain("type mismatch");
      });

      it("still accepts a comparison expression bound to bool", () => {
        const result = diagnose("fn main() { let b: bool = 1 < 2; }");
        expect(result.diagnostics).toEqual([]);
      });
    });

    it("rejects a coerced literal trailing expression that is out of range for the return type", (): void => {
      const { diagnostics } = diagnose("fn f() -> u8 { 300 }");
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(diagnostics[0])).toContain("out of range for u8");
    });

    it("accepts a negated literal at exactly i8 min as the return value", (): void => {
      const { diagnostics } = diagnose("fn f() -> i8 { -0x80 }");
      expect(diagnostics).toEqual([]);
    });

    it("rejects a negated literal below i8 min as the return value", (): void => {
      const { diagnostics } = diagnose("fn f() -> i8 { -0x81 }");
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(diagnostics[0])).toContain("out of range for i8");
    });

    it("does not cascade a return-type-mismatch diagnostic for an unresolved trailing name", (): void => {
      const { diagnostics } = diagnose("fn bad() -> i32 { unknown_name }");
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(diagnostics[0])).toContain("unknown_name");
    });

    it("rejects a genuinely unit-typed trailing expression against a non-unit return type", (): void => {
      const { diagnostics } = diagnose('fn f() -> i32 { print("hi") }');
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].severity).toBe("error");
      expect(messageOf(diagnostics[0])).toContain("return type mismatch");
      expect(messageOf(diagnostics[0])).toContain("i32");
      expect(messageOf(diagnostics[0])).toContain("()");
    });

    it("accepts a body with no trailing expression when the return type is implicit unit", (): void => {
      const { diagnostics } = diagnose("fn f() {}");
      expect(diagnostics).toEqual([]);
    });

    it("rejects a declared non-unit return type with no trailing expression", (): void => {
      const { diagnostics } = diagnose("fn f() -> i32 {}");
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].severity).toBe("error");
      expect(messageOf(diagnostics[0])).toContain("missing return value");
      expect(messageOf(diagnostics[0])).toContain("i32");
    });

    it("accepts a matching if/else trailing expression as the return value", (): void => {
      const { diagnostics } = diagnose(
        "fn f() -> i32 { if true { 1 } else { 2 } }",
      );
      expect(diagnostics).toEqual([]);
    });

    it("rejects a mismatching if/else trailing expression as the return value", (): void => {
      const { diagnostics } = diagnose(
        "fn f() -> bool { if true { 1 } else { 2 } }",
      );
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      // The `bool` return type is checked into the branches, so the report
      // points at the first branch that can't produce it.
      expect(messageOf(diagnostics[0])).toContain(
        "expected `bool`, found `i32`",
      );
    });

    it("checks the return type of a block-local function", (): void => {
      const { diagnostics } = diagnose('fn main() { fn bad() -> i32 { "x" } }');
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(diagnostics[0])).toContain("return type mismatch");
    });
  });

  describe("borrow outliving referent (HEDGE-LIFETIME-002)", () => {
    it("rejects a bare returned reference to a let-local declared in the function body", (): void => {
      const { diagnostics } = diagnose(
        "fn confusing(y: &i32) -> &i32 { let x = 5; &x }",
      );
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].code).toBe("HEDGE-LIFETIME-002");
      expect(messageOf(diagnostics[0])).toContain("x");
    });

    it("rejects a bare returned reference to a fresh borrow of a by-value parameter", (): void => {
      const { diagnostics } = diagnose("fn f(x: i32) -> &i32 { &x }");
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].code).toBe("HEDGE-LIFETIME-002");
    });

    it("rejects a struct literal field that borrows a let-local, when the struct instance is returned", (): void => {
      const { diagnostics } = diagnose(`
        struct Cursor<'a> { source: &'a str, pos: i32 }
        fn make() -> Cursor {
          let s = "hello";
          Cursor { source: &s, pos: 0 }
        }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].code).toBe("HEDGE-LIFETIME-002");
      expect(messageOf(diagnostics[0])).toContain("s");
    });

    it("accepts a bare parameter of reference type passed straight through, since no fresh borrow is taken", (): void => {
      const { diagnostics } = diagnose("fn first(s: &str) -> &str { s }");
      expect(diagnostics).toEqual([]);
    });

    it("accepts a reborrow through a dereference of a reference parameter", (): void => {
      const { diagnostics } = diagnose("fn peek(x: &i32) -> &i32 { &*x }");
      expect(diagnostics).toEqual([]);
    });

    it("rejects a dangling reference returned from one branch of an if/else trailing expression", (): void => {
      const { diagnostics } = diagnose(`
        fn confusing(cond: bool, y: &i32) -> &i32 {
          if cond {
            let x = 5;
            &x
          } else {
            y
          }
        }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].code).toBe("HEDGE-LIFETIME-002");
      expect(messageOf(diagnostics[0])).toContain("x");
    });

    it("rejects a dangling reference in the final else of an if/else-if/else chain", (): void => {
      const { diagnostics } = diagnose(`
        fn confusing(a: bool, b: bool, y: &i32) -> &i32 {
          if a {
            y
          } else if b {
            y
          } else {
            let x = 5;
            &x
          }
        }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].code).toBe("HEDGE-LIFETIME-002");
      expect(messageOf(diagnostics[0])).toContain("x");
    });

    it("rejects a dangling reference returned through a nested block's own trailing expression", (): void => {
      const { diagnostics } = diagnose(`
        fn confusing() -> &i32 {
          {
            let x = 5;
            &x
          }
        }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].code).toBe("HEDGE-LIFETIME-002");
      expect(messageOf(diagnostics[0])).toContain("x");
    });

    it("accepts an if/else trailing expression when both branches pass a reference parameter through cleanly", (): void => {
      const { diagnostics } = diagnose(`
        fn safe(cond: bool, y: &i32) -> &i32 {
          if cond {
            y
          } else {
            y
          }
        }
      `);
      expect(diagnostics).toEqual([]);
    });

    it("does not cascade into a second diagnostic when the borrowed name is itself unresolved and the reconciled return type happens to match (no independent type-mismatch diagnostic to mask the check)", (): void => {
      const { diagnostics } = diagnose("fn f() -> &() { &missing_name }");
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(diagnostics[0])).toContain("missing_name");
      expect(diagnostics[0].code).toBe("HEDGE-NAME-001");
    });

    it("does not cascade into a third diagnostic when a struct field borrows an unresolved name, on top of the name-resolution and field-type-mismatch diagnostics", (): void => {
      const { diagnostics } = diagnose(`
        struct S { f: &i32 }
        fn make() -> S { S { f: &missing_name } }
      `);
      expect(diagnostics).toHaveLength(2);
      expect(diagnostics.every((d) => d.code !== "HEDGE-LIFETIME-002")).toBe(
        true,
      );
    });

    it.fails(
      "rejects a returned reference to a let-local laundered through an intermediate alias binding, a known gap since the check is single-hop and does not trace through `let r = &x; r`",
      (): void => {
        const { diagnostics } = diagnose(
          "fn confusing() -> &i32 { let x = 5; let r = &x; r }",
        );
        expect(diagnostics).toHaveLength(1);
        assert(diagnostics[0] !== undefined, "Expected diagnostics");
        expect(diagnostics[0].code).toBe("HEDGE-LIFETIME-002");
      },
    );
  });

  describe("struct field type", () => {
    it("rejects a field value whose type does not match the declared field type", (): void => {
      const { diagnostics } = diagnose(`
        struct Point { x: i32 }
        fn main() { let p = Point { x: "bad" }; print(p.x); }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].severity).toBe("error");
      expect(messageOf(diagnostics[0])).toContain("x");
      expect(messageOf(diagnostics[0])).toContain("i32");
      expect(messageOf(diagnostics[0])).toContain("str");
    });

    it("field type mismatch diagnostic span points at the field value", (): void => {
      const source =
        'struct Point { x: i32 } fn main() { let p = Point { x: "bad" }; }';
      const { result } = analyzeWithTokens(source);
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected diagnostics");
      const span = result.diagnostics[0].span;
      assert(isSome(span), "Expected span");
      expect(span.value.start).toBe(source.indexOf('"bad"'));
    });

    it("accepts a matching field value", (): void => {
      const { diagnostics } = diagnose(`
        struct Point { x: i32 }
        fn main() { let p = Point { x: 1 }; print(p.x); }
      `);
      expect(diagnostics).toEqual([]);
    });

    it("coerces an unsuffixed literal field value to the declared field type", (): void => {
      const { diagnostics } = diagnose(`
        struct Point { x: u8 }
        fn main() { let p = Point { x: 5 }; print(p.x); }
      `);
      expect(diagnostics).toEqual([]);
    });

    it("rejects a coerced literal field value that is out of range for the field type", (): void => {
      const { diagnostics } = diagnose(`
        struct Point { x: u8 }
        fn main() { let p = Point { x: 300 }; print(p.x); }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(diagnostics[0])).toContain("out of range for u8");
    });

    it("reports each mismatched field independently", (): void => {
      const { diagnostics } = diagnose(`
        struct P { x: i32, y: bool }
        fn main() { let p = P { x: "a", y: 1 }; }
      `);
      expect(diagnostics).toHaveLength(2);
    });

    it("does not cascade a field-type-mismatch diagnostic for an unresolved field value", (): void => {
      const { diagnostics } = diagnose(`
        struct P { x: i32 }
        fn main() { let p = P { x: unknown_name }; }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(diagnostics[0])).toContain("unknown_name");
    });

    it("rejects a genuinely unit-typed field value against a non-unit field type", (): void => {
      const { diagnostics } = diagnose(`
        struct P { x: i32 }
        fn main() { let p = P { x: print("hi") }; }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].severity).toBe("error");
      expect(messageOf(diagnostics[0])).toContain("type mismatch");
    });

    it("accepts a shorthand field whose in-scope binding type matches the declared field type", (): void => {
      const { diagnostics } = diagnose(`
        struct P { x: i32 }
        fn main() { let x: i32 = 1; let p = P { x }; print(p.x); }
      `);
      expect(diagnostics).toEqual([]);
    });

    it("rejects a shorthand field naming a binding not in scope", (): void => {
      const { diagnostics } = diagnose(`
        struct P { x: i32 }
        fn main() { let p = P { x }; print(p.x); }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].code).toBe("HEDGE-NAME-001");
      expect(messageOf(diagnostics[0])).toContain("x");
    });

    it("rejects a shorthand field whose in-scope binding type mismatches the declared field type", (): void => {
      const { diagnostics } = diagnose(`
        struct P { x: i32 }
        fn main() { let x = "bad"; let p = P { x }; print(p.x); }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(diagnostics[0].severity).toBe("error");
      expect(messageOf(diagnostics[0])).toBe(
        "field `x` type mismatch: expected `i32`, found `str`",
      );
    });

    it("still checks field types when a struct-update base is present", (): void => {
      const { diagnostics } = diagnose(`
        struct P { x: i32, y: i32 }
        fn main() {
          let base = P { x: 1, y: 2 };
          let p = P { x: "bad", ..base };
        }
      `);
      expect(diagnostics).toHaveLength(1);
      assert(diagnostics[0] !== undefined, "Expected diagnostics");
      expect(messageOf(diagnostics[0])).toContain("x");
    });
  });

  it.fails.each(["loop", "while", "for x in [1, 2, 3]"])(
    "%s statement at top level is an error",
    (stmt) => {
      const result = diagnose(`${stmt}; fn main() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "only function, struct, enum, const, and static declarations are allowed at the top level",
      );
    },
  );
});

describe("reference types", (): void => {
  it("type-checks a function returning its own reference-typed parameter with no diagnostics, since the body never uses a &/* operator", (): void => {
    const result = diagnose("fn first(s: &str) -> &str { s }");
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks a signature with fully explicit lifetime annotations with no diagnostics", (): void => {
    const result = diagnose(
      "fn longest<'a>(a: &'a str, b: &'a str) -> &'a str { a }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a mutability mismatch between a &i32 parameter and a &mut i32 return type", (): void => {
    const result = diagnose("fn f(x: &'a i32) -> &'a mut i32 { x }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("return type mismatch");
    expect(messageOf(result.diagnostics[0])).toContain("&mut i32");
    expect(messageOf(result.diagnostics[0])).toContain("&i32");
  });

  it("rejects a referent-type mismatch between a &i32 parameter and a &str return type", (): void => {
    const result = diagnose("fn f(x: &'a i32) -> &'a str { x }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("return type mismatch");
  });

  it("accepts a & expression operator borrowing a bare local, with no diagnostics", (): void => {
    const result = diagnose("fn f(x: i32) { let r = &x; print(r); }");
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator borrowing a field place, with no diagnostics", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(mut foo: Foo) { let r = &mut foo.value; print(r); }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator borrowing a nested field chain, with no diagnostics", (): void => {
    const result = diagnose(
      `struct Inner { v: i32 }
       struct Outer { inner: Inner }
       fn f(mut o: Outer) { let r = &mut o.inner.v; print(r); }`,
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator borrowing an index place, with no diagnostics", (): void => {
    const result = diagnose(
      "fn f(mut x: [i32; 3]) { let r = &mut x[0]; print(r); }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator reborrowing a dereferenced place, with no diagnostics", (): void => {
    const result = diagnose(
      "fn f(r: &'a mut i32) { let rr = &mut *r; print(rr); }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator borrowing a field reached through a dereference, with no diagnostics", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(r: &'a mut Foo) { let rr = &mut (*r).value; print(rr); }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a &mut expression operator borrowing an absolute path, since it isn't a bare local", (): void => {
    const result = diagnose(
      "fn f() { let mut x = 1; let r = &mut ::x; print(r); }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "only a local binding, a parameter, or a field, index, or dereference of one can be borrowed directly",
    );
  });

  it("rejects a &mut expression operator borrowing a non-place expression, without misnaming it as a field or index place", (): void => {
    const result = diagnose(
      "fn f() { let mut x = 1; let r = &mut (x + 1); print(r); }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "only a local binding, a parameter, or a field, index, or dereference of one can be borrowed directly",
    );
    expect(messageOf(result.diagnostics[0])).not.toContain(
      "field or index place",
    );
  });

  it("type-checks *x as the referent type of a &i32 parameter, with no diagnostics", (): void => {
    const result = diagnose("fn f(x: &'a i32) -> i32 { *x }");
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts assignment through a &mut i32 parameter, with no diagnostics", (): void => {
    const result = diagnose("fn f(x: &'a mut i32) { *x = 1; }");
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects assignment through a shared &i32 parameter", (): void => {
    const result = diagnose("fn f(x: &'a i32) { *x = 1; }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a shared reference",
    );
  });

  it("rejects dereferencing a non-reference type", (): void => {
    const result = diagnose("fn f(x: i32) { *x; }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot dereference a non-reference type",
    );
  });

  it("does not cascade a second dereference diagnostic for an unresolved operand", (): void => {
    const result = diagnose("fn f() { *missing; }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("missing");
  });

  it("resolves a field read through a shared reference to the referent struct's field type", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(r: &Foo) -> i32 { r.value }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a field read through a mutable reference to the referent struct's field type", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(r: &mut Foo) -> i32 { r.value }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts field assignment through a &mut reference even though the reference binding itself isn't `let mut`", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(mut foo: Foo) { let r = &mut foo; r.value = 2; }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects field assignment through a shared reference even when the reference binding itself is `let mut`", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(foo: Foo) { let mut r = &foo; r.value = 1; }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a shared reference",
    );
  });

  it("rejects field assignment through a parenthesized dereference of a shared reference", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(foo: Foo) { let r = &foo; (*r).value = 1; }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a shared reference",
    );
  });

  it("accepts field assignment through a parenthesized dereference of a mutable reference", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(mut foo: Foo) { let r = &mut foo; (*r).value = 1; }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts writing through a struct field that itself holds a &mut reference, regardless of the containing binding's own mutability", (): void => {
    const result = diagnose(`
      struct Bar { value: i32 }
      struct Foo<'a> { b: &'a mut Bar }
      fn f(foo: Foo) { foo.b.value = 2; }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects writing through a struct field that holds a shared & reference, even when the containing binding is mut", (): void => {
    const result = diagnose(`
      struct Bar { value: i32 }
      struct Foo<'a> { b: &'a Bar }
      fn f(mut foo: Foo) { foo.b.value = 2; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a shared reference",
    );
  });
});

describe("match binding modes over a reference scrutinee", () => {
  it("binds a plain name as a shared reference when the scrutinee is &x", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match &x { name => *name } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("still binds a plain name by value (not a reference) when the scrutinee is owned", () => {
    const result = diagnose("fn f(x: i32) { match x { name => *name }; }");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot dereference a non-reference type",
    );
  });

  it("binds a plain name as a mutable reference when the scrutinee is &mut x", () => {
    const result = diagnose(
      "fn f(mut x: i32) -> i32 { match &mut x { name => *name } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("keeps a &name override binding as a shared reference when it merely matches the scrutinee's own default", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match &x { &name => *name } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("honors a &name override binding as a shared reference even when the scrutinee is owned", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match x { &name => *name } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("inherits the scrutinee's shared-reference default for every field of a destructured struct pattern", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(p: Point) -> i32 { match &p { Point { x, y } => *x + *y } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("lets one struct field override to a borrow while another inherits the owned scrutinee's move default", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(p: Point) -> i32 { match p { Point { x: &bx, y } => *bx + y } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("treats `mut name` as a reassignable local binding without turning it into a reference", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match x { mut name => { name = name + 1; name } } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects reassigning a plain (non-mut) match binding", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match x { name => { name = name + 1; name } } }",
    );
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot assign to immutable binding",
    );
  });
});

describe("binding-mode &mut-override legality", () => {
  it("rejects a &mut field override under a shared-reference (&x) scrutinee", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(p: Point) { match &p { Point { x: &mut bx, y } => { *bx; y } }; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot bind `bx` as `&mut` through a shared reference",
    );
  });

  it("accepts a &mut field override under a mutable-reference (&mut x) scrutinee", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(mut p: Point) { match &mut p { Point { x: &mut bx, y } => { *bx; y } }; }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a &mut field override under an owned scrutinee whose root place is not mut", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(p: Point) { match p { Point { x: &mut bx, y } => { *bx; y } }; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot bind `bx` as `&mut` because the underlying place is not mutable",
    );
  });

  it("accepts a &mut field override in a let-position destructuring pattern whose initializer's root place is mut", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(mut p: Point) -> i32 { let Point { x: &mut bx, y } = p; *bx + y }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a &mut field override on a destructured parameter with no mut marker", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(Point { x: &mut bx, y }: Point) -> i32 { *bx + y }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot bind `bx` as `&mut` because the underlying place is not mutable",
    );
  });

  it("accepts a &mut field override on a destructured parameter marked mut", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(mut Point { x: &mut bx, y }: Point) -> i32 { *bx + y }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut field override reached only through a nested mut-marked struct pattern, regardless of the outer scrutinee's own mutability", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      struct Line { start: Point, end: Point }
      fn f(l: Line) -> i32 {
        match l { Line { start: mut Point { x: &mut bx, y }, end } => *bx + y + end.x }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("slice patterns over fixed-length arrays", () => {
  it("destructures a slice pattern whose element count exactly matches a fixed-length array", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) -> i32 { let [a, b, c] = arr; a + b + c }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a slice pattern with no rest whose element count does not match the array's length, also naming it refutable", () => {
    // An arity-mismatched slice pattern is refutable in the strongest sense
    // (it never matches), so it's correctly rejected in let position for
    // that reason too, alongside the specific arity diagnostic - the same
    // two-independently-true-facts shape as the match/exhaustiveness case
    // above, and matches rustc's own behavior of reporting both.
    const result = diagnose(`
      fn f(arr: [i32; 3]) { let [a, b] = arr; }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "array has 3 element(s), but the pattern requires exactly 2",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
    );
  });

  it("rejects a slice pattern with a rest whose required minimum exceeds the array's length, also naming it refutable", () => {
    const result = diagnose(`
      fn f(arr: [i32; 2]) { let [a, b, c, ..rest] = arr; }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "array has 2 element(s), but the pattern requires at least 3",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
    );
  });

  it("clamps the rest binding's array length to zero, not negative, when the pattern's non-rest elements already exceed the array's length", () => {
    const result = diagnose(`
      fn f(arr: [i32; 2]) { let [a, b, c, ..rest] = arr; }
    `);
    const fn = result.program.items.find((item) => item.kind === "Function");
    assert(fn !== undefined, "Expected a function declaration");
    const letStmt = fn.body.statements[0];
    assert(letStmt?.kind === "LetStatement", "Expected a let statement");
    assert(letStmt.pattern.kind === "SlicePattern", "Expected a slice pattern");
    const restElement = letStmt.pattern.elements.at(-1);
    assert(
      restElement?.kind === "RestPattern",
      "Expected the last element to be a rest pattern",
    );
    assert(
      isSome(restElement.name),
      "Expected the rest binding to have a name",
    );
    expect(restElement.name.value.type).toMatchObject({
      kind: "ArrayType",
      length: 0,
    });
  });

  it("destructures a slice pattern with a rest binding, computing its fixed-length array type", () => {
    const result = diagnose(`
      fn f(arr: [i32; 5]) {
        let [first, ..rest] = arr;
        let check: [i32; 4] = rest;
        print(first);
        print(check);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a slice pattern with more than one `..` rest", () => {
    const result = diagnose(`
      fn f(arr: [i32; 5]) { let [a, .., b, .., c] = arr; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "a slice pattern can have at most one `..` rest, but this one has 2",
    );
  });

  it("treats a single slice-pattern match arm alone as exhaustive when its length matches the array", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) -> i32 { match arr { [a, b, c] => a + b + c } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("also reports non-exhaustive when an arity-mismatched slice pattern is the only arm, since it can never match anything", () => {
    // An arity mismatch isn't "assume best case, treat as covering
    // everything" the way a malformed struct pattern is - this pattern
    // genuinely can never match, so the match genuinely doesn't cover
    // `arr` either. Both diagnostics are independently true, not a
    // cascade to suppress.
    const result = diagnose(`
      fn f(arr: [i32; 3]) { match arr { [a, b] => { print(a); print(b); } }; }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "array has 3 element(s), but the pattern requires exactly 2",
    );
    expect(messageOf(result.diagnostics[1])).toContain("non-exhaustive");
  });

  it("does not treat an arity-mismatched slice-pattern arm as a catch-all that suppresses a later, correctly-shaped arm", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) -> i32 { match arr { [a, b] => 1, [c, d, e] => 2 } }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "array has 3 element(s), but the pattern requires exactly 2",
    );
  });

  it("binds a `&rest` sigil as a shared reference to the computed rest sub-array", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) { let [first, ..&rest] = arr; print(*rest); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a `&mut rest` override through a shared-reference scrutinee", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) {
        match &arr { [first, ..&mut rest] => { print(*rest); } };
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot bind `rest` as `&mut` through a shared reference",
    );
  });
});

describe("or-pattern binding consistency", () => {
  it("analyzes an or-pattern whose alternatives bind the same name with the same type cleanly", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) -> i32 { match r { Res::Ok(x) | Res::Err(x) => x } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts differing byRef sigils across alternatives when they produce the same resulting type and local mutability", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) { match &r { Res::Ok(name) | Res::Err(&name) => print(*name) } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an or-pattern whose alternatives bind different names", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) { match r { Res::Ok(a) | Res::Err(b) => { print(a); print(b); } }; }
    `);
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(
      result.diagnostics.some((d) =>
        messageOf(d).startsWith(
          "or-pattern alternatives must bind the same names",
        ),
      ),
    ).toBe(true);
  });

  it("rejects an or-pattern whose alternatives bind the same name with different types", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(str) }
      fn f(r: Res) { match r { Res::Ok(x) | Res::Err(x) => { print(x); } }; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "or-pattern alternatives must bind `x` with the same type and mode in every alternative",
    );
  });

  it("rejects an or-pattern whose alternatives bind the same name with different modes", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) { match r { Res::Ok(x) | Res::Err(mut x) => { print(x); } }; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "or-pattern alternatives must bind `x` with the same type and mode in every alternative",
    );
  });

  it("still analyzes an or-pattern where every alternative binds no names at all cleanly", () => {
    const result = diagnose(`
      enum Message { Quit, Move }
      fn f(m: Message) -> i32 { match m { Message::Quit | _ => 0 } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an or-pattern mixing a wildcard alternative with a binding alternative", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) { match r { _ | Res::Ok(x) => { print(x); } }; }
    `);
    expect(
      result.diagnostics.some((d) =>
        messageOf(d).startsWith(
          "or-pattern alternatives must bind the same names",
        ),
      ),
    ).toBe(true);
  });
});

describe("array types", (): void => {
  it("type-checks a [i32; 3] annotation against a matching array literal", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an array literal whose element count does not match the declared length", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("type mismatch");
  });

  it("rejects an array literal whose element type does not match the declared element type", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, true];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("infers [i32; 3] from an array literal with no explicit annotation", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [1, 2, 3];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks the repeat-form array literal [0; 5]", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [0; 5];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a repeat-form array literal whose element type is not Copy", (): void => {
    // Unlike the list form (each element is its own expression), a repeat
    // form's single value expression is evaluated once and its result
    // reused for every slot - codegen lowers this to `.fill(value)`, which
    // would put the exact same JS object reference in every element rather
    // than a distinct value per slot. Matches Rust's own rule that `[expr; N]`
    // requires `expr: Copy` (a struct-typed const isn't in this ticket's
    // const-eval scope, so still hits this check the same as any other
    // non-Copy value).
    const result = diagnose(`
      struct Boxed { value: i32 }
      fn main() {
        let arr = [Boxed { value: 1 }; 3];
        print(arr[0].value);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("Copy");
  });

  it("rejects a repeat-form count that is a runtime variable, not a compile-time constant", (): void => {
    const result = diagnose(`
      fn main() {
        let n = 5;
        let arr = [0; n];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    // `n` is a real, declared local shadowing nothing - `resolveConstRef`'s
    // shadow check (see `types/validate.ts`) resolves it to an ordinary binding
    // and reports the generic "not a constant expression" message, which
    // never actually names `n`. Assert the real message text, not a
    // substring that happens to match by coincidence (a prior version of
    // this assertion checked for the literal character "n", which passes
    // against "consta**n**t" regardless of what the diagnostic says).
    expect(messageOf(result.diagnostics[0])).toBe(
      "array length must be a compile-time constant expression",
    );
  });

  it("rejects a repeat-form count larger than the maximum array length", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [1; 99999999999999999999999999];
        print(arr[0]);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("exceeds the maximum");
  });

  it("rejects an array type annotation whose length exceeds the maximum", (): void => {
    // Uses a function parameter's type, not a `let` annotation, so the only
    // diagnostic in play is the length check itself - a `let` annotation
    // this invalid would independently trigger a second, pre-existing
    // "type mismatch" diagnostic against its initializer (unrelated to this
    // check), the same cascade an unresolved struct-name annotation already
    // produces today.
    const result = diagnose(`
      fn f(arr: [i32; 99999999999999999999999999]) { print(arr); }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("exceeds the maximum");
  });

  describe("const-length arrays", (): void => {
    it("resolves a [T; N] array type whose length is a const", (): void => {
      const result = diagnose(`
        const N: usize = 3;
        fn main() {
          let arr: [i32; N] = [1, 2, 3];
          print(arr);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a [value; N] repeat-form array whose count is a const", (): void => {
      const result = diagnose(`
        const N: usize = 3;
        fn main() {
          let arr = [0; N];
          print(arr);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a const array length that is itself a const arithmetic expression", (): void => {
      const result = diagnose(`
        const N: usize = 1 + 2;
        fn main() {
          let arr: [i32; N] = [1, 2, 3];
          print(arr);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a zero-length const array", (): void => {
      const result = diagnose(`
        const N: usize = 0;
        fn f(arr: [i32; N]) { print(arr); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a const array length that references a const of a non-integer type", (): void => {
      const result = diagnose(`
        const N: bool = true;
        fn f(arr: [i32; N]) { print(arr); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain("integer");
    });

    it("rejects a negative const array length", (): void => {
      const result = diagnose(`
        const N: i32 = -1;
        fn f(arr: [i32; N]) { print(arr); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain("negative");
    });

    it("rejects a [T; N] array length referencing an undeclared name", (): void => {
      const result = diagnose(`
        fn f(arr: [i32; MISSING]) { print(arr); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain("MISSING");
    });
  });

  it("rejects list-literal elements that do not all share the same type", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [1, true, "x"];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "array elements must all have the same type",
    );
  });

  it("rejects an empty array literal with no explicit annotation, since the element type can't be inferred", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("infer");
  });

  it("accepts an empty array literal with an explicit [i32; 0] annotation", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 0] = [];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks indexing an array with a literal in-range index", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x: i32 = arr[0];
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks indexing an array with a usize-typed variable index", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let i: usize = 1;
        let x: i32 = arr[i];
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a non-integer array index", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x = arr[true];
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("usize");
  });

  it("rejects an i32-typed variable index, since indices must specifically be usize, not just any integer type", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let i: i32 = 1;
        let x = arr[i];
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("usize");
  });

  it("rejects indexing a non-array type", (): void => {
    const result = diagnose(`
      fn main() {
        let x: i32 = 1;
        let y = x[0];
        print(y);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("cannot index");
  });

  it("accepts a literal index equal to the last valid position (length - 1)", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x: i32 = arr[2];
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a literal index one past the end (length) as a compile-time out-of-bounds error", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x: i32 = arr[3];
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("out of bounds");
  });

  it("rejects a literal negative index as a compile-time error", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x: i32 = arr[-1];
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("type-checks binding an array's own value to a second let, regardless of move-checking (a separate pass)", (): void => {
    const result = diagnose(`
      fn main() {
        let a: [i32; 3] = [1, 2, 3];
        let b = a;
        print(b);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks a non-Copy struct element type inferred from an array literal", (): void => {
    const result = diagnose(`
      struct Boxed { value: i32 }
      fn main() {
        let arr = [Boxed { value: 1 }, Boxed { value: 2 }];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks a non-Copy struct element type in an explicit array type annotation", (): void => {
    const result = diagnose(`
      struct Boxed { value: i32 }
      fn f(arr: [Boxed; 2]) { print(arr); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts writing through an index on a mut array binding", (): void => {
    const result = diagnose(`
      fn main() {
        let mut arr: [i32; 3] = [1, 2, 3];
        arr[0] = 99;
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects writing through an index on a non-mut array binding", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        arr[0] = 99;
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("immutable");
  });
});

describe("expected-type threading into a let initializer / trailing expression", (): void => {
  it("coerces each element of an array literal to a declared non-default element type", (): void => {
    const result = diagnose(`
      fn main() {
        let xs: [i64; 3] = [1, 2, 3];
        print(xs);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "xs")).toEqual({
      kind: "ArrayType",
      elementType: { kind: "PrimitiveI64Type" },
      length: 3,
    });
  });

  it("coerces each branch of an `if` expression to the declared binding type", (): void => {
    const result = diagnose(`
      fn main() {
        let cond = true;
        let x: i64 = if cond { 1 } else { 2 };
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI64Type" });
  });

  it("coerces each arm of a `match` expression to the declared binding type", (): void => {
    const result = diagnose(`
      fn main() {
        let n = 0;
        let x: i64 = match n { 0 => 1, _ => 2 };
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI64Type" });
  });

  it("threads the expectation through a nested array literal", (): void => {
    const result = diagnose(`
      fn main() {
        let xs: [[i64; 2]; 2] = [[1, 2], [3, 4]];
        print(xs);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "xs")).toEqual({
      kind: "ArrayType",
      elementType: {
        kind: "ArrayType",
        elementType: { kind: "PrimitiveI64Type" },
        length: 2,
      },
      length: 2,
    });
  });

  it("threads the expectation through an `else if` chain", (): void => {
    const result = diagnose(`
      fn main() {
        let a = true;
        let b = false;
        let x: i64 = if a { 1 } else if b { 2 } else { 3 };
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI64Type" });
  });

  it("threads the declared return type through a trailing `if` expression", (): void => {
    const result = diagnose(`
      fn pick(c: bool) -> i64 { if c { 1 } else { 2 } }
      fn main() { print(pick(true)); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("threads the expectation through a bare block whose trailing is an `if`", (): void => {
    const result = diagnose(`
      fn main() {
        let c = true;
        let x: i64 = { if c { 1 } else { 2 } };
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI64Type" });
  });

  it("reports one mismatch on the offending `if` branch, without cascading", (): void => {
    const result = diagnose(`
      fn main() {
        let c = true;
        let x: i64 = if c { 1 } else { true };
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("reports one mismatch on the offending array element, without cascading", (): void => {
    const result = diagnose(`
      fn main() {
        let xs: [i64; 2] = [1, true];
        print(xs);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("names the declared element type and the offending element when an annotated array element does not fit", (): void => {
    const result = diagnose(`
      fn main() {
        let xs: [i64; 2] = [1, true];
        print(xs);
      }
    `);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toBe(
      "array element type mismatch: expected `i64`, found `bool`",
    );
  });

  it("reports one mismatch on the offending `match` arm, without cascading", (): void => {
    const result = diagnose(`
      fn main() {
        let n = 0;
        let x: i64 = match n { 0 => 1, _ => "s" };
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("still requires the branches of an unannotated `if` to agree with each other", (): void => {
    const result = diagnose(`
      fn main() {
        let c = true;
        let x = if c { 1i32 } else { 2i64 };
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("rejects an `if` with no `else` against a non-unit binding type", (): void => {
    const result = diagnose(`
      fn main() {
        let a = true;
        let b = false;
        let x: i64 = if a { 1 } else if b { 2 };
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain(
      "expected `i64`, found `()`",
    );
  });
});

describe("Self as a type", (): void => {
  it("rejects `Self::Item` outside a trait or impl block", (): void => {
    const result = diagnose("fn f() -> Self::Item { }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toBe(
      "`Self` can only be used inside a trait or impl block",
    );
  });

  it("rejects bare `Self` outside a trait or impl block", (): void => {
    const result = diagnose("fn f() -> Self { }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toBe(
      "`Self` can only be used inside a trait or impl block",
    );
  });
});

describe("associated types and trait projections", (): void => {
  describe("a trait's own declaration", (): void => {
    it("type-checks a required associated type used as Self::Item in a method's return type", (): void => {
      const result = diagnose(`
        enum Maybe<T> { Some(T), None }
        trait Iterator {
          type Item;
          fn next(&mut self) -> Maybe<Self::Item>;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("type-checks Self::Item used as a method's own parameter type", (): void => {
      const result = diagnose(`
        trait Sink {
          type Item;
          fn accept(&mut self, x: Self::Item);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("type-checks Self::Item used inside a default (bodied) method's own signature", (): void => {
      const result = diagnose(`
        trait Peekable {
          type Item;
          fn peek(&self) -> Self::Item { 0 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects Self::Bogus when the trait declares no associated type named Bogus", (): void => {
      const result = diagnose(`
        enum Maybe<T> { Some(T), None }
        trait Iterator {
          type Item;
          fn next(&mut self) -> Maybe<Self::Bogus>;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find associated type `Bogus` on trait `Iterator`",
      );
    });

    it("type-checks bare Self used as a method's return type", (): void => {
      const result = diagnose(`
        trait Cloneable {
          fn clone_it(&self) -> Self;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("type-checks two required associated types both referenced in the same trait", (): void => {
      const result = diagnose(`
        trait Map {
          type Key;
          type Value;
          fn get(&self, k: Self::Key) -> Self::Value;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("type-checks Self::Item nested inside a reference and an array in a method signature", (): void => {
      const result = diagnose(`
        trait Batch {
          type Item;
          fn peek_ref(&self) -> &Self::Item;
          fn fill(&self, out: [Self::Item; 3]);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a trait method's own generic parameter, not just the trait's own generics", (): void => {
      const result = diagnose(`
        trait Mapper {
          fn map<U>(&self, value: U);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a trait method's own bound referencing a sibling generic parameter, not persisting it as an unresolved unit type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Foo { fn use_it<V: Convert<W>, W>(&self, x: V) -> W; }
      `);
      expect(result.diagnostics).toEqual([]);
      const trait = result.program.items.find(
        (item) => item.kind === "Trait" && item.name === "Foo",
      );
      assert(trait?.kind === "Trait", "expected a top-level trait named Foo");
      const method = trait.methods.find((m) => m.name === "use_it");
      assert(method !== undefined, "expected a use_it method");
      const bounds = method.genericParamBounds.get("V") ?? [];
      expect(bounds).toHaveLength(1);
      expect(bounds[0]?.name).toBe(traitIdOf(result, "Convert"));
      const arg = bounds[0]?.typeArguments[0];
      assert(arg?.kind === "NamedType", "expected W to resolve as a NamedType");
      expect(arg.path.segments).toEqual(["W"]);
    });
  });

  describe("an impl missing a required associated type", (): void => {
    it("rejects an impl that omits the trait's own required associated type", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; fn next(&mut self) -> i32; }
        struct Counter { n: i32 }
        impl Iterator for Counter { fn next(&mut self) -> i32 { 0 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Iterator` for `Counter` is missing associated type `Item`",
      );
    });

    it("reports each missing required associated type separately when a trait declares two", (): void => {
      const result = diagnose(`
        trait Map { type Key; type Value; }
        struct Dict { n: i32 }
        impl Map for Dict {}
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "impl of trait `Map` for `Dict` is missing associated type `Key`",
        "impl of trait `Map` for `Dict` is missing associated type `Value`",
      ]);
    });

    it("rejects a blanket impl that omits the trait's own required associated type", (): void => {
      const result = diagnose(`
        trait A {}
        trait Iterator { type Item; }
        impl<T: A> Iterator for T {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Iterator` for `T` is missing associated type `Item`",
      );
    });

    it("accepts an impl that defines every required associated type", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; fn next(&mut self) -> i32; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          fn next(&mut self) -> i32 { 0 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still reports the defined associated type's own bad value type, with no duplicate diagnostic", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter { type Item = Bogus; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `Bogus` in this scope",
      );
    });

    it("rejects an impl-defined associated type the trait doesn't declare", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          type Bogus = i32;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Iterator` for `Counter` defines associated type `Bogus`, which trait `Iterator` does not declare",
      );
    });

    it("still rejects Self::Bogus when the impl defines it but the trait doesn't declare it", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          type Bogus = i32;
          fn peek(&self) -> Self::Bogus { 0 }
        }
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "impl of trait `Iterator` for `Counter` defines associated type `Bogus`, which trait `Iterator` does not declare",
        "cannot find associated type `Bogus` on `Counter`",
      ]);
    });

    it("reports a missing associated type alongside an independently missing required method, not just one", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; fn next(&mut self) -> i32; }
        struct Counter { n: i32 }
        impl Iterator for Counter {}
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d)).sort()).toEqual([
        "impl of trait `Iterator` for `Counter` is missing associated type `Item`",
        "impl of trait `Iterator` for `Counter` is missing method `next`",
      ]);
    });
  });

  describe("Self::Item inside a concrete impl resolves to the defined type", (): void => {
    function findImpl(result: AnalysisResult): SemanticsImplDecl {
      const impl = result.program.items.find((item) => item.kind === "Impl");
      assert(impl?.kind === "Impl", "expected an Impl item");
      return impl;
    }

    it("resolves Self::Item in a method's return type to the impl's own defined type", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; fn next(&mut self) -> i32; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          fn next(&mut self) -> Self::Item { 0 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = findImpl(result);
      const next = impl.resolvedMethods.find((m) => m.name === "next");
      assert(next !== undefined, "expected a resolved `next` method");
      expect(next.returnType).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves Self::Item in a method's own parameter type the same way", (): void => {
      const result = diagnose(`
        trait Sink { type Item; }
        struct Counter { n: i32 }
        impl Sink for Counter {
          type Item = i32;
          fn accept(&mut self, x: Self::Item) {}
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = findImpl(result);
      const accept = impl.resolvedMethods.find((m) => m.name === "accept");
      assert(accept !== undefined, "expected a resolved `accept` method");
      expect(accept.params).toEqual([{ kind: "PrimitiveI32Type" }]);
    });

    it("resolves Self::Item to a struct type, not just a primitive", (): void => {
      const result = diagnose(`
        trait Sink { type Item; }
        struct Point { x: i32, y: i32 }
        struct Counter { n: i32 }
        impl Sink for Counter {
          type Item = Point;
          fn accept(&mut self, x: Self::Item) {}
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = findImpl(result);
      const accept = impl.resolvedMethods.find((m) => m.name === "accept");
      assert(accept !== undefined, "expected a resolved `accept` method");
      assert(accept.params[0]?.kind === "StructType", "expected a StructType");
      expect(accept.params[0].name.split("::").pop()).toBe("Point");
    });

    it("rejects Self::Bogus inside an impl when the trait declares no such associated type", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          fn peek(&self) -> Self::Bogus { 0 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find associated type `Bogus` on `Counter`",
      );
    });

    it("resolves Self::Item through a supertrait's own separate impl for the same target type", (): void => {
      const result = diagnose(`
        trait Base { type Item; }
        trait Sub: Base {}
        struct X { n: i32 }
        impl Base for X { type Item = i32; }
        impl Sub for X { fn f(&self) -> Self::Item { 0 } }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = result.program.items.find(
        (item) =>
          item.kind === "Impl" &&
          isSome(item.traitRef) &&
          item.traitRef.value.name === "Sub",
      );
      assert(impl?.kind === "Impl", "expected an Impl item");
      const f = impl.resolvedMethods.find((m) => m.name === "f");
      assert(f !== undefined, "expected a resolved `f` method");
      expect(f.returnType).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves bare Self in a method's return type to the impl's own concrete target type", (): void => {
      const result = diagnose(`
        trait Cloneable {}
        struct Counter { n: i32 }
        impl Cloneable for Counter {
          fn clone_it(&self) -> Self { Counter { n: 0 } }
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = findImpl(result);
      const cloneIt = impl.resolvedMethods.find((m) => m.name === "clone_it");
      assert(cloneIt !== undefined, "expected a resolved `clone_it` method");
      assert(cloneIt.returnType.kind === "StructType", "expected a StructType");
      expect(cloneIt.returnType.name.split("::").pop()).toBe("Counter");
    });

    it("resolves an impl method's own generic parameter, not just the impl's own generics", (): void => {
      const result = diagnose(`
        trait Mapper { fn map<U>(&self, value: U); }
        struct Counter { n: i32 }
        impl Mapper for Counter {
          fn map<U>(&self, value: U) {}
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("resolved method signatures carry the receiver form", (): void => {
    function inherentMethodReceiver(
      source: string,
      methodName: string,
    ): unknown {
      const result = diagnose(source);
      expect(result.diagnostics).toEqual([]);
      const impl = result.program.items.find((item) => item.kind === "Impl");
      assert(impl?.kind === "Impl", "expected an Impl item");
      const method = impl.resolvedMethods.find((m) => m.name === methodName);
      assert(method !== undefined, `expected a resolved \`${methodName}\``);
      return method.receiver;
    }

    it("records a shared-borrow `&self` receiver", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn m(&self) -> i32 { 0 } }",
          "m",
        ),
      ).toEqual(some({ byRef: true, mutable: false }));
    });

    it("records a mutable-borrow `&mut self` receiver", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn m(&mut self) -> i32 { 0 } }",
          "m",
        ),
      ).toEqual(some({ byRef: true, mutable: true }));
    });

    it("records a by-value `self` receiver", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn m(self) -> i32 { 0 } }",
          "m",
        ),
      ).toEqual(some({ byRef: false, mutable: false }));
    });

    it("records a by-value `mut self` receiver", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn m(mut self) -> i32 { 0 } }",
          "m",
        ),
      ).toEqual(some({ byRef: false, mutable: true }));
    });

    it("records no receiver for an associated function", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn make() -> i32 { 0 } }",
          "make",
        ),
      ).toEqual(none());
    });

    it("records the receiver form on a trait's own required method", (): void => {
      const result = diagnose("trait T { fn m(&self) -> str; }");
      expect(result.diagnostics).toEqual([]);
      const trait = result.program.items.find((item) => item.kind === "Trait");
      assert(trait?.kind === "Trait", "expected a Trait item");
      const method = trait.methods.find((m) => m.name === "m");
      assert(method !== undefined, "expected a resolved `m`");
      expect(method.receiver).toEqual(some({ byRef: true, mutable: false }));
    });

    it("records the receiver form on a trait's own default method", (): void => {
      const result = diagnose("trait T { fn c(self) -> i32 { 0 } }");
      expect(result.diagnostics).toEqual([]);
      const trait = result.program.items.find((item) => item.kind === "Trait");
      assert(trait?.kind === "Trait", "expected a Trait item");
      const method = trait.methods.find((m) => m.name === "c");
      assert(method !== undefined, "expected a resolved `c`");
      expect(method.receiver).toEqual(some({ byRef: false, mutable: false }));
    });
  });

  describe("method-call resolution", (): void => {
    it("resolves an inherent method and takes its return type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.get();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves an inherent method that takes an argument", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(&self, other: i32) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.add(2);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a method from a trait the receiver's type implements", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { v: i32 }
        impl Draw for P { fn draw(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.draw();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveStringType" });
    });

    it("resolves a supertrait method through the supertrait's own separate impl", (): void => {
      const result = diagnose(`
        trait A { fn a(&self) -> i32; }
        trait B: A { fn b(&self) -> i32; }
        struct X { n: i32 }
        impl A for X { fn a(&self) -> i32 { 0 } }
        impl B for X { fn b(&self) -> i32 { 0 } }
        fn main() {
          let x = X { n: 1 };
          let r = x.a();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("instantiates a trait method's `-> Self::Assoc` return to the impl's own definition", (): void => {
      const result = diagnose(`
        trait It { type Item; fn first(&self) -> Self::Item; }
        struct P { v: i32 }
        impl It for P {
          type Item = i32;
          fn first(&self) -> Self::Item { 0 }
        }
        fn main() {
          let p = P { v: 1 };
          let x = p.first();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("instantiates a trait method's `-> Self` return to the concrete impl target", (): void => {
      const result = diagnose(`
        trait Dup { fn dup(&self) -> Self; }
        struct P { v: i32 }
        impl Dup for P { fn dup(&self) -> Self { P { v: 0 } } }
        fn main() {
          let p = P { v: 1 };
          let c = p.dup();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const cType = mainLetType(result, "c");
      assert(cType.kind === "StructType", "expected `c` to be a struct type");
      expect(cType.name.split("::").pop()).toBe("P");
    });

    it("resolves a method on a `dyn Trait` receiver against the trait's method set", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn main(d: &dyn Draw) {
          let r = d.draw();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveStringType" });
    });

    it("resolves a supertrait method on a `dyn Trait` receiver", (): void => {
      const result = diagnose(`
        trait A { fn a(&self) -> i32; }
        trait B: A { fn b(&self) -> i32; }
        fn main(d: &dyn B) {
          let r = d.a();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a method on a generic parameter through its trait bound", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn render<T: Draw>(x: T) -> str { x.draw() }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("takes the bound method's real return type for a generic-parameter receiver", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn render<T: Draw>(x: T) -> i32 { x.draw() }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "return type mismatch: expected `i32`, found `str`",
      );
    });

    it("rejects a method call on an unbounded generic parameter as not found", (): void => {
      const result = diagnose("fn f<T>(x: T) -> i32 { x.draw() }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `draw` found for type `T`",
      );
    });

    it("does not cascade a not-found diagnostic on top of a wrong-arity one", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.get(1, 2, 3);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `get` takes 0 argument(s), but 3 were supplied",
      );
    });

    it("rejects a call to a method that does not exist on the receiver's type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.nope();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `nope` found for type `P`",
      );
    });

    it("rejects a bare-primitive receiver method call as not found", (): void => {
      const result = diagnose(`
        fn main() {
          let r = 5.foo();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `foo` found for type `i32`",
      );
    });

    it("rejects a dot-call to a receiverless associated function", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn make() -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.make();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `make` found for type `P`",
      );
    });

    it("resolves a call to a sibling method through an abstract `self` in a trait default body", (): void => {
      const result = diagnose(`
        trait Counter {
          fn base(&self) -> i32;
          fn doubled(&self) -> i32 { self.base() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a method call with too many arguments", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.get(1);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `get` takes 0 argument(s), but 1 was supplied",
      );
    });

    it("rejects a method call with too few arguments", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(&self, other: i32) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.add();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `add` takes 1 argument(s), but 0 were supplied",
      );
    });

    it("rejects a method call whose argument type does not match", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(&self, other: i32) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.add("x");
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "argument 1 to method `add` type mismatch: expected `i32`, found `str`",
      );
    });

    it("resolves an inherent method in preference to a same-named trait method", (): void => {
      const result = diagnose(`
        trait Draw { fn m(&self) -> str; }
        struct P { v: i32 }
        impl P { fn m(&self) -> i32 { 0 } }
        impl Draw for P { fn m(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("rejects an ambiguous method name shared by two implemented traits", (): void => {
      const result = diagnose(`
        trait A { fn m(&self) -> i32; }
        trait B { fn m(&self) -> str; }
        struct P { v: i32 }
        impl A for P { fn m(&self) -> i32 { 0 } }
        impl B for P { fn m(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `m` on `P` is ambiguous between traits `A` and `B`",
      );
    });

    it("rejects an ambiguous method name shared by a concrete impl and a blanket-satisfied trait", (): void => {
      const result = diagnose(`
        trait Marker {}
        trait A { fn m(&self) -> i32; }
        trait C { fn m(&self) -> i32; }
        struct P { v: i32 }
        impl Marker for P {}
        impl A for P { fn m(&self) -> i32 { 0 } }
        impl<T: Marker> C for T { fn m(&self) -> i32 { 1 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `m` on `P` is ambiguous between traits `A` and `C`",
      );
    });

    it("rejects a method call ambiguous between two instantiations of the same parameterized trait", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
        impl Tag<str> for P { fn tag(&self) -> str { "string" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `tag` on `P` is ambiguous between multiple instantiations of trait `Tag`",
      );
    });

    it("resolves a method call unambiguously when only one instantiation of a parameterized trait targets the receiver", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a method call unambiguously when only one of two generic-target instantiations has its own bound satisfied", (): void => {
      const result = diagnose(`
        trait A { fn a(&self) -> i32; }
        trait B { fn b(&self) -> i32; }
        trait Tag<T> { fn tag(&self) -> T; }
        struct Wrapper<T> { value: T }
        impl<T: A> Tag<i32> for Wrapper<T> { fn tag(&self) -> i32 { 1 } }
        impl<T: B> Tag<str> for Wrapper<T> { fn tag(&self) -> str { "s" } }
        struct X { v: i32 }
        impl A for X { fn a(&self) -> i32 { self.v } }
        fn main() {
          let w = Wrapper { value: X { v: 1 } };
          w.tag();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes the trait's own generic parameter with the impl's requested instantiation in an indexed method's return type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { v: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.v } }
        fn main() {
          let r: i32 = P { v: 1 }.convert();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes Self nested inside a struct type argument in an indexed trait method's return type", (): void => {
      const result = diagnose(`
        struct Box<T> { value: T }
        trait Wrap { fn wrap(&self) -> Box<Self>; }
        struct P { v: i32 }
        impl Wrap for P { fn wrap(&self) -> Box<P> { Box { value: P { v: self.v } } } }
        fn main() {
          let p = P { v: 1 };
          let b: Box<P> = p.wrap();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes Self nested inside a fixed-size array nested inside a struct type argument", (): void => {
      const result = diagnose(`
        struct Box<T> { value: T }
        trait Wrap { fn wrap(&self) -> Box<[Self; 1]>; }
        struct P { v: i32 }
        impl Wrap for P { fn wrap(&self) -> Box<[P; 1]> { Box { value: [P { v: self.v }] } } }
        fn main() {
          let p = P { v: 1 };
          let b: Box<[P; 1]> = p.wrap();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes a parameterized trait bound's own type arguments into an abstract receiver's method return type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { v: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.v } }
        fn f<U: Convert<i32>>(u: &U) -> i32 { u.convert() }
        fn main() {
          let p = P { v: 1 };
          f(&p);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a method call ambiguous between two instantiations of a parameterized trait both bounding an abstract receiver", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
        impl Tag<str> for P { fn tag(&self) -> str { "string" } }
        fn f<U: Tag<i32> + Tag<str>>(u: &U) -> str { u.tag() }
        fn main() {
          let p = P { v: 1 };
          f(&p);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `tag` on `U` is ambiguous between multiple instantiations of trait `Tag`",
      );
    });

    it("does not flag two instantiations of a parameterized trait targeting different structs as ambiguous", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        struct Q { v: i32 }
        impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
        impl Tag<str> for Q { fn tag(&self) -> str { "string" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a method call ambiguous between two unconstrained blanket impls of different instantiations of the same parameterized trait", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl<T> Tag<i32> for T { fn tag(&self) -> str { "int" } }
        impl<T> Tag<str> for T { fn tag(&self) -> str { "string" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `tag` on `P` is ambiguous between multiple instantiations of trait `Tag`",
      );
    });

    it("does not flag two blanket impls of different instantiations of the same trait as ambiguous when their bounds are mutually exclusive for the receiver", (): void => {
      const result = diagnose(`
        trait Marker {}
        trait OtherMarker {}
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl Marker for P {}
        impl<T: Marker> Tag<i32> for T { fn tag(&self) -> str { "int" } }
        impl<T: OtherMarker> Tag<str> for T { fn tag(&self) -> str { "string" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("auto-borrows a by-value receiver for a `&self` method", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn take(p: P) -> i32 { p.get() }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a `&self` method called on a reference receiver", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn take(p: &P) -> i32 { p.get() }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a chained method call", (): void => {
      const result = diagnose(`
        struct A { n: i32 }
        struct B { n: i32 }
        impl A { fn to_b(&self) -> B { B { n: 0 } } }
        impl B { fn val(&self) -> i32 { 0 } }
        fn main() {
          let a = A { n: 1 };
          let r = a.to_b().val();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a method call on a block-local struct", (): void => {
      const result = diagnose(`
        fn f() -> i32 {
          struct P { v: i32 }
          impl P { fn m(&self) -> i32 { 0 } }
          let p = P { v: 1 };
          p.m()
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a trait method on a block-local struct and trait", (): void => {
      const result = diagnose(`
        fn f() -> i32 {
          trait Get { fn get(&self) -> i32; }
          struct P { v: i32 }
          impl Get for P { fn get(&self) -> i32 { 0 } }
          let p = P { v: 1 };
          p.get()
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a `-> Self` method on a block-local impl to the concrete target", (): void => {
      const result = diagnose(`
        fn main() {
          struct P { v: i32 }
          impl P { fn dup(&self) -> Self { P { v: 0 } } }
          let p = P { v: 1 };
          let d = p.dup();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "d").kind).toBe("StructType");
    });

    it("does not cascade a second diagnostic onto a let annotation when the method is not found", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r: i32 = p.nope();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `nope` found for type `P`",
      );
    });

    it("coerces an unsuffixed integer-literal argument to the parameter type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(&self, other: i32) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.add(2);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not type-check an argument passed for a method's own generic parameter", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn m<U>(&self, u: U) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m(5);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not type-check an argument passed for an impl-level generic parameter", (): void => {
      const result = diagnose(`
        struct Wrapper<T> { inner: T }
        impl<T> Wrapper<T> { fn set(&self, value: T) {} }
        fn use_it(w: Wrapper<i32>) { w.set(5); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still checks arity for a generic method", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn m<U>(&self, u: U) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `m` takes 1 argument(s), but 0 were supplied",
      );
    });

    it("does not type-check an argument passed for a trait method's own generic parameter", (): void => {
      const result = diagnose(`
        trait Mapper { fn map<U>(&self, value: U); }
        struct P { v: i32 }
        impl Mapper for P { fn map<U>(&self, value: U) {} }
        fn main() {
          let p = P { v: 1 };
          p.map(1);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still checks arity for a trait method with its own generic parameter", (): void => {
      const result = diagnose(`
        trait Mapper { fn map<U>(&self, value: U); }
        struct P { v: i32 }
        impl Mapper for P { fn map<U>(&self, value: U) {} }
        fn main() {
          let p = P { v: 1 };
          p.map();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `map` takes 1 argument(s), but 0 were supplied",
      );
    });

    it("rejects calling an `&mut self` method through a shared reference", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn bump(&mut self) {} }
        fn poke(p: &P) { p.bump(); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot call `&mut self` method `bump` through a shared reference",
      );
    });

    it("accepts calling an `&mut self` method through a mutable reference", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn bump(&mut self) {} }
        fn poke(p: &mut P) { p.bump(); }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("method-body analysis: self and Self in expression position", (): void => {
    it("resolves a bare `self` and its field to the receiver's field type", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves `self.field` through a by-value receiver", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn into_x(self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("reports a return-type mismatch when `self.field` has the wrong type", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> str { self.x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "return type mismatch: expected `str`, found `i32`",
      );
    });

    it("rejects an unknown field on `self`", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { self.y } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no field `y` on struct `P`",
      );
    });

    it("reports a return-type mismatch on a concrete `-> Self` method body", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn bad(&self) -> Self { 1 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "return type mismatch: expected `P`, found `i32`",
      );
    });

    it("suppresses the return check for a `-> Self` body in a trait default method", (): void => {
      const result = diagnose(`
        trait Dup { fn dup(&self) -> Self { self.dup() } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("reports a return-type mismatch on a `-> Self::Assoc` body when the impl defines the projection as `()`", (): void => {
      const result = diagnose(`
        trait It { type Item; fn first(&self) -> Self::Item; }
        struct P { v: i32 }
        impl It for P {
          type Item = ();
          fn first(&self) -> Self::Item { 1 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "return type mismatch: expected `()`, found `i32`",
      );
    });

    it("accepts a `-> Self::Assoc` body that matches an impl's `type Item = ();`", (): void => {
      const result = diagnose(`
        trait It { type Item; fn first(&self) -> Self::Item; }
        struct P { v: i32 }
        impl It for P {
          type Item = ();
          fn first(&self) -> Self::Item {}
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still suppresses the cascade for a `-> Self::Bogus` method whose projection does not resolve", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          fn peek(&self) -> Self::Bogus { 0 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find associated type `Bogus` on `Counter`",
      );
    });

    it("resolves a `Self { .. }` struct literal to the impl target type", (): void => {
      const result = diagnose(`
        struct P { x: i32, y: i32 }
        impl P { fn origin(&self) -> P { Self { x: 0, y: 0 } } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an unknown field in a `Self { .. }` literal", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn bad(&self) -> P { Self { z: 0 } } }
      `);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "unknown field `z` for struct `P`",
        "missing required field `x` in struct literal of type `P`",
      ]);
    });

    it("resolves a `Self(..)` tuple-struct literal to the impl target type", (): void => {
      const result = diagnose(`
        struct Pair(i32, i32);
        impl Pair { fn zero(&self) -> Pair { Self(0, 0) } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a `Self(..)` literal with the wrong arity", (): void => {
      const result = diagnose(`
        struct Pair(i32, i32);
        impl Pair { fn bad(&self) -> Pair { Self(0) } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `Pair` takes 2 argument(s), but 1 was supplied",
      );
    });

    it("analyzes a method-local `let` binding normally", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { let n = self.x; n } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves `self` referenced from a nested block in the body", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { if true { self.x } else { 0 } } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects `self` in a method that has no receiver", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn make() -> i32 { self.x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "`self` is only valid in a method that has a `self` receiver",
      );
    });

    it("analyzes a trait default-method body with an abstract Self", (): void => {
      const result = diagnose(`
        trait Counter { fn base(&self) -> i32 { 0 } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects `self.field` in a trait default-method body (abstract Self has no fields)", (): void => {
      const result = diagnose(`
        trait Counter { fn peek(&self) -> i32 { self.n } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "field access on non-struct type",
      );
    });

    it("does not misreport `Self::` in a trait default-method body as a missing enum", (): void => {
      const result = diagnose(`
        trait Counter { fn make(&self) -> i32 { Self::zero() } }
      `);
      expect(
        result.diagnostics.some((d) =>
          messageOf(d).includes("cannot find enum"),
        ),
      ).toBe(false);
    });

    it("still resolves a method call on `self` inside a method body", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P {
          fn a(&self) -> i32 { 0 }
          fn b(&self) -> i32 { self.a() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not cascade a second diagnostic when a `self` field is unknown", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { self.missing } }
      `);
      expect(result.diagnostics).toHaveLength(1);
    });
  });

  describe("associated-function and associated-const calls", (): void => {
    it("resolves a concrete `Type::assoc()` call and takes its return type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn make() -> i32 { 0 } }
        fn main() { let r = P::make(); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves `Self::assoc()` inside a method body", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P {
          fn zero() -> i32 { 0 }
          fn get(&self) -> i32 { Self::zero() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves an associated function that takes arguments", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(a: i32, b: i32) -> i32 { 0 } }
        fn main() { let r = P::add(1, 2); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a concrete `Enum::assoc()` call", (): void => {
      const result = diagnose(`
        enum E { A, B }
        impl E { fn make() -> i32 { 0 } }
        fn main() { let r = E::make(); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("still resolves an enum variant path when the enum also has associated functions", (): void => {
      const result = diagnose(`
        enum E { A, B }
        impl E { fn make() -> i32 { 0 } }
        fn main() { let x = E::A; }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves `Self::assoc()` inside an enum impl method body", (): void => {
      const result = diagnose(`
        enum E { A, B }
        impl E {
          fn zero() -> i32 { 0 }
          fn get(&self) -> i32 { Self::zero() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves `Self::assoc()` inside a trait default-method body", (): void => {
      const result = diagnose(`
        trait Factory {
          fn zero() -> i32;
          fn doubled() -> i32 { Self::zero() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a call to an associated item that does not exist", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn make() -> i32 { 0 } }
        fn main() { let r = P::nope(); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no associated item `nope` found for `P`",
      );
    });

    it("rejects an associated-function call with the wrong arity", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn make() -> i32 { 0 } }
        fn main() { let r = P::make(1); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `make` takes 0 argument(s), but 1 was supplied",
      );
    });

    it("resolves a `Trait::method(receiver)` UFCS call", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { v: i32 }
        impl Draw for P { fn draw(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = Draw::draw(p);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveStringType" });
    });

    it("rejects a `Trait::method()` UFCS call with no receiver argument", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { v: i32 }
        impl Draw for P { fn draw(&self) -> str { "" } }
        fn main() { let r = Draw::draw(); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `draw` takes 1 argument(s), but 0 were supplied",
      );
    });

    it("resolves a receiverless `Trait::assoc()` call without demanding a receiver argument", (): void => {
      const result = diagnose(`
        trait Factory { fn zero() -> i32; }
        fn main() { let r = Factory::zero(); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("stores the coerced arguments on an associated-call node", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn take(a: i64) -> i32 { 0 } }
        fn main() { let r = P::take(2); }
      `);
      expect(result.diagnostics).toEqual([]);
      const main = result.program.items.find(
        (item) =>
          item.kind === "Function" && item.signature.name.text === "main",
      );
      assert(main?.kind === "Function", "expected a `main` function");
      const letStmt = main.body.statements[0];
      assert(letStmt?.kind === "LetStatement", "expected a let statement");
      assert(isSome(letStmt.initializer), "expected an initializer");
      const call = letStmt.initializer.value;
      assert(call.kind === "CallExpression", "expected a call expression");
      expect(call.arguments[0]?.type).toEqual({ kind: "PrimitiveI64Type" });
    });

    it("coerces a UFCS call's rest argument, leaving the receiver slot untouched", (): void => {
      const result = diagnose(`
        trait Adder { fn add(&self, x: i64) -> i32; }
        struct P { v: i32 }
        impl Adder for P { fn add(&self, x: i64) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = Adder::add(p, 2);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const main = result.program.items.find(
        (item) =>
          item.kind === "Function" && item.signature.name.text === "main",
      );
      assert(main?.kind === "Function", "expected a `main` function");
      const letStmt = main.body.statements[1];
      assert(letStmt?.kind === "LetStatement", "expected a let statement");
      assert(isSome(letStmt.initializer), "expected an initializer");
      const call = letStmt.initializer.value;
      assert(call.kind === "CallExpression", "expected a call expression");
      expect(call.arguments[1]?.type).toEqual({ kind: "PrimitiveI64Type" });
    });

    it("rejects a `Trait::method(x)` UFCS call whose receiver does not implement the trait", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { v: i32 }
        impl Draw for P { fn draw(&self) -> str { "" } }
        struct Q { v: i32 }
        fn main() {
          let q = Q { v: 1 };
          let r = Draw::draw(q);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Q: Draw` is not satisfied",
      );
    });

    it("resolves `Trait::method(x)` where a plain `x.method()` would be ambiguous", (): void => {
      const result = diagnose(`
        trait A { fn m(&self) -> i32; }
        trait B { fn m(&self) -> str; }
        struct P { v: i32 }
        impl A for P { fn m(&self) -> i32 { 0 } }
        impl B for P { fn m(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = A::m(p);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a concrete `Type::CONST` associated constant", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { const N: i32 = 5; }
        fn main() { let r = P::N; }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("rejects an associated constant whose initializer does not match its type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { const N: i32 = "x"; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "const `N`'s initializer does not match its declared type i32",
      );
    });

    it.each([
      [
        "impl P",
        "i32 = 1i64",
        "const `N`'s initializer does not match its declared type i32",
      ],
      [
        "trait Q",
        "i32 = 1i64",
        "const `N`'s initializer does not match its declared type i32",
      ],
      ["impl P", "u8 = 256u8", "out of range for u8"],
      ["trait Q", "u8 = 256u8", "out of range for u8"],
    ])(
      "rejects a constant initializer of the wrong width or range in `%s` (%s)",
      (owner: string, declaration: string, message: string): void => {
        const result = diagnose(`
        struct P { v: i32 }
        ${owner} { const N: ${declaration}; }
      `);
        expect(result.diagnostics.map((found) => messageOf(found))).toEqual([
          message,
        ]);
      },
    );

    it("resolves `Self::CONST` inside a method body", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P {
          const N: i32 = 5;
          fn get(&self) -> i32 { Self::N }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a reference to an associated constant that does not exist", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { const N: i32 = 5; }
        fn main() { let r = P::MISSING; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no associated item `MISSING` found for `P`",
      );
    });
  });

  describe("an ordinary generic function's own projection", (): void => {
    function findFn(
      result: AnalysisResult,
      name: string,
    ): SemanticsFunctionDef {
      const fn = result.program.items.find(
        (item) => item.kind === "Function" && item.signature.name.text === name,
      );
      assert(fn?.kind === "Function", `expected a Function item named ${name}`);
      return fn;
    }

    function expectItemProjection(
      type: SemanticsType,
      expectedTraitId: string,
    ): void {
      assert(type.kind === "Projection", "expected a Projection type");
      expect(type.traitName).toBe(expectedTraitId);
      expect(type.assocName).toBe("Item");
      assert(
        type.selfType.kind === "NamedType",
        "expected an abstract NamedType selfType",
      );
      expect(type.selfType.path.segments).toEqual(["T"]);
    }

    it("type-checks a bound generic parameter's own projection used as a param type, return type, and let annotation", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        fn describe<T: Iterator>(item: T::Item) -> T::Item {
          let x: T::Item = item;
          x
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const fn = findFn(result, "describe");
      const paramType = fn.signature.params[0]?.type;
      assert(paramType !== undefined, "expected a resolved param type");
      const iteratorId = traitIdOf(result, "Iterator");
      expectItemProjection(paramType, iteratorId);
      const returnType = fn.signature.returnType;
      assert(isSome(returnType), "expected a resolved return type");
      expectItemProjection(returnType.value, iteratorId);
    });

    it("rejects binding one bound parameter's projection to a different bound parameter's own projection", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        fn mix<T: Iterator, U: Iterator>(a: T::Item, b: U::Item) {
          let x: T::Item = b;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "type mismatch: explicit annotation does not match initializer type",
      );
    });

    it("rejects a projection on a generic parameter with no trait bound at all", (): void => {
      const result = diagnose(`
        fn f<T>(x: T::Item) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "qualified type paths are not supported yet",
      );
    });

    it("rejects a projection whose bound trait declares no associated type of that name", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn f<T: Draw>(x: T::Item) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find associated type `Item` among the trait bounds of `T`",
      );
    });

    it("rejects a projection ambiguous between two bound traits that each declare the same associated type name", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        trait OtherIter { type Item; }
        fn f<T: Iterator + OtherIter>(x: T::Item) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "associated type `Item` is ambiguous between traits `Iterator`, `OtherIter`",
      );
    });

    it("resolves a projection through a supertrait, not just a directly declared bound", (): void => {
      const result = diagnose(`
        trait Base { type Item; }
        trait Sub: Base {}
        fn f<T: Sub>(x: T::Item) -> T::Item { x }
      `);
      expect(result.diagnostics).toEqual([]);
      const fn = findFn(result, "f");
      const paramType = fn.signature.params[0]?.type;
      assert(paramType !== undefined, "expected a resolved param type");
      expectItemProjection(paramType, traitIdOf(result, "Base"));
    });

    it("resolves Self::Item against the trait's own associated type, not an unrelated same-named top-level struct", (): void => {
      const result = diagnose(`
        struct Item { x: i32 }
        trait Iterator {
          type Item;
          fn next(&mut self) -> Self::Item;
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const trait = result.program.items.find((item) => item.kind === "Trait");
      assert(trait?.kind === "Trait", "expected a Trait item");
      const next = trait.methods.find((m) => m.name === "next");
      assert(next !== undefined, "expected a resolved `next` method");
      assert(
        next.returnType.kind === "Projection",
        "expected a Projection type",
      );
      expect(next.returnType.traitName).toBe(traitIdOf(result, "Iterator"));
    });
  });
});

describe("dyn Trait as a type", (): void => {
  function expectUnknownTrait(
    diagnostics: AnalysisResult["diagnostics"],
    traitName: string,
  ): void {
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(diagnostics[0].code).toBe("HEDGE-NAME-001");
    expect(messageOf(diagnostics[0])).toBe(
      `cannot find trait \`${traitName}\` in this scope`,
    );
  }

  it("rejects dyn Draw naming no declared trait, as a function parameter type, with no cascade", (): void => {
    const result = diagnose("fn f(x: dyn Draw) {}");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("rejects dyn Draw naming no declared trait, as a function return type, with no cascade", (): void => {
    const result = diagnose("fn f() -> dyn Draw {}");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("rejects dyn Draw naming no declared trait, as a struct field type, with no cascade", (): void => {
    const result = diagnose("struct S { d: dyn Draw }");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("rejects dyn Draw naming no declared trait, as a let type annotation, with no cascade", (): void => {
    const result = diagnose("fn f() { let mut x: dyn Draw; }");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("counts a generic parameter used only inside a dyn bound's type arguments as used", (): void => {
    const result = diagnose("struct S<T> { d: dyn From<T> }");
    // Only the unknown-trait diagnostic itself - no HEDGE-TYPE-009 "declared
    // but never used" for `T`, since it's genuinely mentioned in the field's
    // own type.
    expectUnknownTrait(result.diagnostics, "From");
  });

  it("resolves a dyn-typed param's pre-registered signature without emitting twice or crashing", (): void => {
    // Referencing `f` by name before its own declaration is analyzed
    // (`let g = f;`) forces its signature through `resolveSlice1Type`,
    // a separate code path from `validateSlice1Type`.
    const result = diagnose(`
      fn f(x: dyn Draw) {}
      fn main() {
        let g = f;
      }
    `);
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("resolves dyn Draw against a declared trait to a DynType naming that trait", (): void => {
    const result = diagnose("trait Draw {} fn f(x: dyn Draw) {}");
    expect(result.diagnostics).toEqual([]);
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item named f");
    const paramType = fn.signature.params[0]?.type;
    assert(paramType?.kind === "DynType", "expected a DynType param");
    expect(paramType.traitId).toBe(traitIdOf(result, "Draw"));
  });

  it.each([
    {
      order: "before",
      source: "trait Draw {} struct Holder { shape: dyn Draw }",
    },
    {
      order: "after",
      source: "struct Holder { shape: dyn Draw } trait Draw {}",
    },
  ])(
    "resolves a top-level struct field typed dyn Draw when the trait is declared $order it",
    ({ source }) => {
      const result = diagnose(source);
      expect(result.diagnostics).toEqual([]);
      const holder = result.program.items.find(
        (item) => item.kind === "Struct",
      );
      assert(holder?.kind === "Struct", "expected a Struct item");
      assert(
        holder.body.kind === "NamedFields",
        "expected a struct with named fields",
      );
      const fieldType = holder.body.fields[0]?.type;
      assert(fieldType?.kind === "DynType", "expected a DynType field");
      expect(fieldType.traitId).toBe(traitIdOf(result, "Draw"));
    },
  );

  it.each([
    {
      order: "before",
      source: "trait Draw {} enum Shape { Boxed(dyn Draw), Empty }",
    },
    {
      order: "after",
      source: "enum Shape { Boxed(dyn Draw), Empty } trait Draw {}",
    },
  ])(
    "resolves a top-level enum variant carrying dyn Draw when the trait is declared $order it",
    ({ source }) => {
      const result = diagnose(source);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it("rejects a top-level struct field typed dyn of a trait that is not object-safe", (): void => {
    const result = diagnose(
      "trait Combine { fn combine(&self, other: Self); } struct Holder { shape: dyn Combine }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(result.diagnostics[0].code).toBe("HEDGE-TRAIT-008");
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Combine` cannot be made into a `dyn` object: method `combine` takes `Self` as a non-receiver argument",
    );
  });

  it("rejects a top-level enum variant carrying dyn of a trait that does not exist, once", (): void => {
    const result = diagnose("enum Shape { Boxed(dyn Missing) }");
    expectUnknownTrait(result.diagnostics, "Missing");
  });

  function expectNotATrait(
    diagnostics: AnalysisResult["diagnostics"],
    name: string,
  ): void {
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(diagnostics[0].code).toBe("HEDGE-NAME-001");
    expect(messageOf(diagnostics[0])).toBe(`\`${name}\` is not a trait`);
  }

  it("rejects dyn Draw naming a struct, with no cascade", (): void => {
    const result = diagnose("struct Draw {} fn f(x: dyn Draw) {}");
    expectNotATrait(result.diagnostics, "Draw");
  });

  it("rejects dyn Color naming an enum, with no cascade", (): void => {
    const result = diagnose("enum Color { Red } fn f(x: dyn Color) {}");
    expectNotATrait(result.diagnostics, "Color");
  });

  it("rejects dyn i32 naming a primitive, with no cascade", (): void => {
    const result = diagnose("fn f(x: dyn i32) {}");
    expectNotATrait(result.diagnostics, "i32");
  });

  it("resolves dyn Draw behind a shared reference", (): void => {
    const result = diagnose("trait Draw {} fn f(x: &dyn Draw) {}");
    expect(result.diagnostics).toEqual([]);
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item named f");
    const paramType = fn.signature.params[0]?.type;
    assert(paramType?.kind === "ReferenceType", "expected a ReferenceType");
    assert(
      paramType.referent.kind === "DynType",
      "expected a DynType referent",
    );
    expect(paramType.referent.traitId).toBe(traitIdOf(result, "Draw"));
  });

  it("resolves dyn Draw as a fixed-size array element type", (): void => {
    const result = diagnose("trait Draw {} fn f(xs: [dyn Draw; 3]) {}");
    expect(result.diagnostics).toEqual([]);
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item named f");
    const paramType = fn.signature.params[0]?.type;
    assert(paramType?.kind === "ArrayType", "expected an ArrayType");
    assert(
      paramType.elementType.kind === "DynType",
      "expected a DynType element",
    );
    expect(paramType.elementType.traitId).toBe(traitIdOf(result, "Draw"));
  });

  it("resolves dyn Draw as a generic type argument", (): void => {
    const result = diagnose(
      "trait Draw {} struct Box<T>(T); fn f(b: Box<dyn Draw>) {}",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an unknown trait named only inside a nested dyn position, with no cascade", (): void => {
    const result = diagnose("fn f(x: &dyn Draw) {}");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("treats two dyn types naming the same trait as equal", (): void => {
    const result = diagnose(
      "trait Draw {} fn f(x: dyn Draw) -> dyn Draw { x }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("treats two dyn types naming different traits as unequal, describing each as `dyn Trait`", (): void => {
    const result = diagnose(
      "trait Draw {} trait Paint {} fn f(x: dyn Draw) -> dyn Paint { x }",
    );
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "return type mismatch: expected `dyn Paint`, found `dyn Draw`",
    );
  });

  it("resolves a dyn param through the pre-registration path to the same DynType", (): void => {
    // `let g = f;` reads `f`'s forward-registered signature, resolved by
    // `resolveSlice1Type` rather than `validateSlice1Type`.
    const result = diagnose(`
      trait Draw {}
      fn f(x: dyn Draw) {}
      fn main() {
        let g = f;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const main = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "main",
    );
    assert(main?.kind === "Function", "expected a Function item named main");
    const letStmt = main.body.statements.find((s) => s.kind === "LetStatement");
    assert(letStmt?.kind === "LetStatement", "expected a let statement");
    const initType = letStmt.initializer;
    assert(isSome(initType), "expected an initializer");
    assert(
      initType.value.type.kind === "FunctionType",
      "expected f to have a FunctionType",
    );
    expect(initType.value.type.params[0]?.kind).toBe("DynType");
  });
});

describe("dyn Trait object safety", (): void => {
  function expectNotObjectSafe(
    diagnostics: AnalysisResult["diagnostics"],
    traitName: string,
    methodName: string,
  ): void {
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(diagnostics[0].code).toBe("HEDGE-TRAIT-008");
    expect(messageOf(diagnostics[0])).toBe(
      `trait \`${traitName}\` cannot be made into a \`dyn\` object: method \`${methodName}\` takes \`Self\` as a non-receiver argument`,
    );
  }

  it("rejects dyn of a trait whose method takes Self by value as a non-receiver argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("rejects dyn of a trait whose method takes &Self as a non-receiver argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: &Self);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("rejects dyn of a trait whose method takes &mut Self as a non-receiver argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: &mut Self);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("rejects dyn of a trait whose method takes a fixed-size array of Self as an argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, others: [Self; 2]);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("rejects dyn of a trait whose method takes Self as a generic type argument", (): void => {
    const result = diagnose(`
      struct Box<T>(T);
      trait Combine {
        fn combine(&self, other: Box<Self>);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("accepts dyn of a trait whose only Self mentions are the receiver and the return type", (): void => {
    const result = diagnose(`
      trait Builder {
        fn dup(&self) -> Self;
        fn size(&self) -> i32;
      }
      fn f(x: dyn Builder) {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts dyn of a trait with a generic method", (): void => {
    const result = diagnose(`
      trait Visitor {
        fn accept<T>(&self, value: T) -> i32;
      }
      fn f(x: dyn Visitor) {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("does not flag a non-object-safe trait declared on its own or used only as a bound", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
      }
      fn g<T: Combine>(x: T) {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports one diagnostic for a trait with more than one Self-argument method", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
        fn merge(&self, other: Self);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  function expectNotObjectSafeViaSupertrait(
    diagnostics: AnalysisResult["diagnostics"],
    traitName: string,
    supertraitName: string,
    methodName: string,
  ): void {
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(diagnostics[0].code).toBe("HEDGE-TRAIT-008");
    expect(messageOf(diagnostics[0])).toBe(
      `trait \`${traitName}\` cannot be made into a \`dyn\` object: supertrait \`${supertraitName}\`'s method \`${methodName}\` takes \`Self\` as a non-receiver argument`,
    );
  }

  it("rejects dyn of a trait whose supertrait is not object-safe", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
      }
      trait Extended: Combine {
        fn describe(&self) -> i32;
      }
      fn f(x: dyn Extended) {}
    `);
    expectNotObjectSafeViaSupertrait(
      result.diagnostics,
      "Extended",
      "Combine",
      "combine",
    );
  });

  it("rejects dyn of a trait whose non-object-safe supertrait is reached transitively", (): void => {
    const result = diagnose(`
      trait Base {
        fn take(&self, other: Self);
      }
      trait Middle: Base {}
      trait Top: Middle {}
      fn f(x: dyn Top) {}
    `);
    expectNotObjectSafeViaSupertrait(result.diagnostics, "Top", "Base", "take");
  });

  it("accepts dyn of a trait whose supertraits are all object-safe", (): void => {
    const result = diagnose(`
      trait Base {
        fn size(&self) -> i32;
      }
      trait Extended: Base {
        fn describe(&self) -> i32;
      }
      fn f(x: dyn Extended) {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports one diagnostic when a trait and its supertrait both take a Self argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
      }
      trait Extended: Combine {
        fn merge(&self, other: Self);
      }
      fn f(x: dyn Extended) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Extended", "merge");
  });
});

describe("dyn Trait unsize coercion", (): void => {
  const draw = `
    trait Draw { fn draw(&self) -> i32; }
    struct Point { x: i32 }
    impl Draw for Point { fn draw(&self) -> i32 { self.x } }
  `;

  it("accepts a concrete value where `dyn Trait` is expected (by value)", (): void => {
    const result = diagnose(`
      ${draw}
      fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() { print(render(Point { x: 1 })); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `&T` where `&dyn Trait` is expected", (): void => {
    const result = diagnose(`
      ${draw}
      fn render(d: &dyn Draw) -> i32 { d.draw() }
      fn main() { let p = Point { x: 2 }; print(render(&p)); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `&mut T` where `&mut dyn Trait` is expected", (): void => {
    const result = diagnose(`
      ${draw}
      fn render(d: &mut dyn Draw) -> i32 { d.draw() }
      fn main() { let mut p = Point { x: 3 }; print(render(&mut p)); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a shared borrow where `&mut dyn Trait` is expected", (): void => {
    const result = diagnose(`
      ${draw}
      fn render(d: &mut dyn Draw) -> i32 { d.draw() }
      fn main() { let p = Point { x: 3 }; print(render(&p)); }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("coerces a concrete value in `dyn` return position", (): void => {
    const result = diagnose(`
      ${draw}
      fn make() -> dyn Draw { Point { x: 4 } }
      fn main() { print(make().draw()); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("coerces a concrete value in a `let: dyn Trait` binding", (): void => {
    const result = diagnose(`
      ${draw}
      fn main() {
        let d: dyn Draw = Point { x: 5 };
        print(d.draw());
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("coerces each element of a `[dyn Trait; N]` literal independently", (): void => {
    const result = diagnose(`
      ${draw}
      struct Square { s: i32 }
      impl Draw for Square { fn draw(&self) -> i32 { self.s } }
      fn main() {
        let xs: [dyn Draw; 2] = [Point { x: 1 }, Square { s: 2 }];
        print(xs[0].draw());
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const xsType = mainLetType(result, "xs");
    assert(xsType.kind === "ArrayType", "expected an array type");
    expect(xsType.elementType.kind).toBe("DynType");
  });

  it("still rejects a concrete value whose type does not implement the trait", (): void => {
    const result = diagnose(`
      ${draw}
      struct Other { y: i32 }
      fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() { print(render(Other { y: 1 })); }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("accepts a `dyn` coercion satisfied only by a blanket impl, composing a real witness for it", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> i32; }
      trait Marker {}
      impl<T: Marker> Draw for T { fn draw(&self) -> i32 { 0 } }
      struct Point { x: i32 }
      impl Marker for Point {}
      fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() { print(render(Point { x: 1 })); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("coerces a bounded generic parameter to `dyn Trait`, forwarding the caller's witness", (): void => {
    const result = diagnose(`
      ${draw}
      fn erase<T: Draw>(x: T) -> dyn Draw { x }
      fn main() { print(erase(Point { x: 1 }).draw()); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects assigning through a dereferenced `dyn Trait` place", (): void => {
    const result = diagnose(`
      ${draw}
      fn swap_in(r: &mut dyn Draw, v: dyn Draw) { *r = v; }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a `dyn Draw` place",
    );
  });

  it("reports only the dyn-place diagnostic when the RHS also has the wrong type, without cascading a type mismatch", (): void => {
    const result = diagnose(`
      ${draw}
      fn swap_in(r: &mut dyn Draw, v: i32) { *r = v; }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a `dyn Draw` place",
    );
  });

  it("rejects assigning a value of the wrong type to an existing binding", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: i32 = 1;
        x = "wrong";
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type mismatch: expected `i32`, found `str`",
    );
  });

  it("reports only the unresolved-name diagnostic for an assignment to an undeclared binding, without cascading a type mismatch", (): void => {
    const result = diagnose(`
      fn main() {
        nonexistent = 5;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("still allows rebinding a `dyn Trait` variable directly", (): void => {
    const result = diagnose(`
      ${draw}
      struct Square { s: i32 }
      impl Draw for Square { fn draw(&self) -> i32 { self.s } }
      fn main() {
        let mut d: dyn Draw = Point { x: 1 };
        d = Square { s: 2 };
        print(d.draw());
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("prelude Option and Result names", (): void => {
  it("rejects a user enum named Option as defined more than once", (): void => {
    const result = diagnoseWithPrelude(`
      enum Option { A, B }
      fn main() {}
    `);
    expect(messageOf(result.diagnostics[0])).toBe(
      "enum `Option` is defined more than once",
    );
  });

  it("rejects a user enum named Result as defined more than once", (): void => {
    const result = diagnoseWithPrelude(`
      enum Result { A, B }
      fn main() {}
    `);
    expect(messageOf(result.diagnostics[0])).toBe(
      "enum `Result` is defined more than once",
    );
  });
});

describe("prelude Option and Result trait impls", (): void => {
  const num = `
    struct Num { n: i32 }
    impl Clone for Num {
      fn clone(&self) -> Num { Num { n: self.n } }
    }
    impl PartialEq for Num {
      fn eq(&self, other: &Num) -> bool { self.n == other.n }
    }
    impl Eq for Num {}
  `;

  it("analyzes Option<Num>.clone() cleanly when Num implements Clone", (): void => {
    const result = diagnoseWithPrelude(`
      ${num}
      fn main() {
        let a = Option::Some(Num { n: 1 });
        let b = a.clone();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes == on Option<Num> cleanly when Num implements PartialEq", (): void => {
    const result = diagnoseWithPrelude(`
      ${num}
      fn main() {
        let a = Option::Some(Num { n: 1 });
        let b = Option::Some(Num { n: 1 });
        print(a == b);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes Result<Num, Num>.clone() and == cleanly when Num implements Clone and PartialEq", (): void => {
    const result = diagnoseWithPrelude(`
      ${num}
      fn main() {
        let a: Result<Num, Num> = Result::Ok(Num { n: 1 });
        let b = a.clone();
        print(a == b);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes Option<Num>.clone() cleanly on a None binding", (): void => {
    const result = diagnoseWithPrelude(`
      ${num}
      fn main() {
        let a: Option<Num> = Option::None;
        let b = a.clone();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("prelude Option and Result methods", (): void => {
  it("analyzes an Option<Num> against a T: Eq bound when Num implements Eq", (): void => {
    const result = diagnoseWithPrelude(`
      struct Num { n: i32 }
      impl PartialEq for Num { fn eq(&self, other: &Num) -> bool { self.n == other.n } }
      impl Eq for Num {}
      fn needs_eq<T: Eq>(x: T) {}
      fn main() { needs_eq(Option::Some(Num { n: 1 })); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes is_some and is_none on an Option as bool", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Option<i32> = Option::Some(1);
        let some: bool = a.is_some();
        let none: bool = a.is_none();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes unwrap_or on an Option as its payload type", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Option<i32> = Option::Some(1);
        let v: i32 = a.unwrap_or(0);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes is_ok, is_err and unwrap_or on a Result", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Result<i32, str> = Result::Ok(1);
        let ok: bool = a.is_ok();
        let err: bool = a.is_err();
        let v: i32 = a.unwrap_or(0);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects unwrap_or with a default of the wrong type", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Option<i32> = Option::Some(1);
        let v = a.unwrap_or("x");
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 1 to method `unwrap_or` type mismatch: expected `i32`, found `str`",
    );
  });
});

describe("prelude primitive Clone and Default", (): void => {
  it("analyzes .clone() on Option<i32> cleanly", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Option<i32> = Option::Some(1);
        let b = a.clone();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes .clone() on a bare i32 cleanly", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: i32 = 1;
        let b: i32 = a.clone();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it.each([
    "i8",
    "i16",
    "i32",
    "i64",
    "isize",
    "u8",
    "u16",
    "u32",
    "u64",
    "usize",
    "f32",
    "f64",
    "bool",
    "char",
  ])(
    "satisfies a T: Clone and T: Default bound with %s",
    (name: string): void => {
      const result = diagnoseWithPrelude(`
        fn needs<T: Clone + Default>(x: T) {}
        fn make(x: ${name}) { needs(x); }
        fn main() {}
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it("satisfies a T: Default bound with Option<i32>", (): void => {
    const result = diagnoseWithPrelude(`
      fn needs<T: Default>(x: T) {}
      fn main() { needs(Option::Some(1)); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a T: Clone bound for a struct with no Clone impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct P { x: i32 }
      fn needs<T: Clone>(x: T) {}
      fn main() { needs(P { x: 1 }); }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `P: Clone` is not satisfied",
    );
  });

  it("rejects a user impl Clone for i32 as a duplicate of the prelude's", (): void => {
    const result = diagnoseWithPrelude(`
      impl Clone for i32 {
        fn clone(&self) -> i32 { *self }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Clone` is already implemented for type `i32`",
    );
  });

  it("rejects an inherent impl on a primitive type in user code", (): void => {
    const result = diagnoseWithPrelude(`
      impl i32 {
        fn triple(&self) -> i32 { *self * 3 }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot define inherent methods on primitive type `i32`",
    );
  });

  it("accepts an inherent impl on a primitive type declared by the prelude", (): void => {
    const { tokens } = tokenize(`
      impl i32 {
        fn triple(&self) -> i32 { *self * 3 }
      }
      fn main() {}
    `);
    const { program } = parse(tokens);
    assert(isSome(program), "Parse failed");
    const preludeSpanBase = 1_000_000_000;
    const asPrelude = tokens.map((token) => ({
      ...token,
      span: {
        start: token.span.start + preludeSpanBase,
        end: token.span.end + preludeSpanBase,
      },
    }));
    expect(analyze(program.value, asPrelude).diagnostics).toEqual([]);
  });

  it("still accepts a user trait implemented for a primitive type", (): void => {
    const result = diagnoseWithPrelude(`
      trait Double { fn double(&self) -> i32; }
      impl Double for i32 {
        fn double(&self) -> i32 { *self * 2 }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("attaches no related note when the first impl is the prelude's own", (): void => {
    const result = diagnoseWithPrelude(`
      impl Clone for i32 {
        fn clone(&self) -> i32 { *self }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.relatedSpans).toEqual([]);
  });
});

describe("supertrait completeness for generic impls", (): void => {
  it("accepts a generic impl of Eq whose PartialEq impl carries the same bound", (): void => {
    const result = diagnoseWithPrelude(`
      struct Wrap<T> { value: T }
      impl<T: PartialEq> PartialEq for Wrap<T> {
        fn eq(&self, other: &Wrap<T>) -> bool { self.value == other.value }
      }
      impl<T: PartialEq + Eq> Eq for Wrap<T> {}
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a generic impl of Eq with no PartialEq impl for the type", (): void => {
    const result = diagnoseWithPrelude(`
      struct Wrap<T> { value: T }
      impl<T: PartialEq + Eq> Eq for Wrap<T> {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `Wrap: PartialEq` is not satisfied",
    );
  });

  it("rejects a generic impl of Eq whose PartialEq impl demands a bound the Eq impl lacks", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct Wrap<T> { value: T }
      impl<T: Marker> PartialEq for Wrap<T> {
        fn eq(&self, other: &Wrap<T>) -> bool { true }
      }
      impl<T> Eq for Wrap<T> {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `Wrap: PartialEq` is not satisfied",
    );
  });
});

describe("bound-aware blanket impl overlap", (): void => {
  it("accepts a bounded blanket PartialEq impl next to the prelude's Option impl when Option never satisfies the bound", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a bounded blanket impl overlapping a concrete impl whose target satisfies the bound", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl PartialEq for W { fn eq(&self, other: &W) -> bool { true } }
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "conflicting implementations of trait `PartialEq` for type `W`",
    );
  });

  it("rejects the same overlap when the blanket impl is declared before the concrete one", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialEq for W { fn eq(&self, other: &W) -> bool { true } }
      impl Marker for W {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "conflicting implementations of trait `PartialEq` for type `W`",
    );
  });

  it("accepts the overlapping pair when the bound is only satisfied by an unrelated type", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      struct V { n: i32 }
      impl Marker for V {}
      impl PartialEq for W { fn eq(&self, other: &W) -> bool { true } }
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("Drop impl indexing", (): void => {
  it("keys `dropImpls` by the struct's scope-qualified type id", (): void => {
    const result = diagnoseWithPrelude(`
      struct Handle { fd: i32 }
      impl Drop for Handle { fn drop(&mut self) {} }
      struct Plain { x: i32 }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
    const handle = result.program.items.find(
      (i) => i.kind === "Struct" && i.name.text === "Handle",
    );
    assert(handle?.kind === "Struct", "expected the Handle struct");
    assert(handle.type.kind === "StructType", "expected a StructType");
    expect([...result.facts.dropImpls.keys()]).toEqual([handle.type.name]);
  });

  it("rejects an `impl Drop` for an enum, recording nothing", (): void => {
    const result = diagnoseWithPrelude(`
      enum State { On, Off }
      impl Drop for State { fn drop(&mut self) {} }
      fn main() {}
    `);
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => messageOf(d)),
    ).toEqual(["`Drop` for an enum is not yet supported"]);
    expect(result.facts.dropImpls.size).toBe(0);
  });
});

describe("generic parameter shadowing an outer type of the same name", (): void => {
  it("resolves a function's own type parameter over an outer struct of the same name, with a warning", (): void => {
    const result = diagnose("struct T {} fn f<T>(x: T) {}");
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(errors).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("HEDGE-LINT-002");
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item");
    expect(fn.signature.params[0]?.type.kind).toBe("NamedType");
  });

  it("resolves a function's own type parameter over an outer enum of the same name, with a warning", (): void => {
    const result = diagnose("enum T {} fn f<T>(x: T) {}");
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(errors).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("HEDGE-LINT-002");
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item");
    expect(fn.signature.params[0]?.type.kind).toBe("NamedType");
  });

  it("warns once per occurrence when a shadowing type parameter is used more than once in a signature", (): void => {
    const result = diagnose("struct T {} fn f<T>(x: T) -> T { x }");
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(warnings).toHaveLength(2);
    expect(warnings.every((w) => w.code === "HEDGE-LINT-002")).toBe(true);
  });

  it("resolves a struct's own type parameter over an outer struct of the same name, with a warning", (): void => {
    const result = diagnose("struct T {} struct Pair<T> { a: T }");
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(errors).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("HEDGE-LINT-002");
    const pair = result.program.items.find(
      (item) => item.kind === "Struct" && item.name.text === "Pair",
    );
    assert(pair?.kind === "Struct", "expected a Struct item");
    assert(pair.body.kind === "NamedFields", "expected named fields");
    expect(pair.body.fields[0]?.type.kind).toBe("NamedType");
  });

  it("does not warn when a generic parameter does not collide with any outer type", (): void => {
    const result = diagnose("fn f<T>(x: T) -> T { x }");
    expect(result.diagnostics).toEqual([]);
  });
});

describe("generic struct/enum instantiation identity", (): void => {
  it("reports a conflict when a generic parameter is bound to two differently-instantiated arguments of the same generic struct", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn same<T>(a: T, b: T) {}
      fn main() {
        same(Wrapper { value: 1 }, Wrapper { value: "s" });
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 2 to function `same` type mismatch: expected `Wrapper<i32>`, found `Wrapper<str>`",
    );
  });

  it("does not report a conflict when a generic parameter is bound to the same instantiation from two separate construction sites", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn same<T>(a: T, b: T) {}
      fn main() {
        same(Wrapper { value: 1 }, Wrapper { value: 2 });
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a nominal type reference supplying more type arguments than the struct declares", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn f(x: Wrapper<i32, str>) {}
      fn main() { print(0); }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type `Wrapper` declares 1 generic parameter(s), but 2 were supplied",
    );
  });

  it("accepts a nominal type reference omitting a trailing generic parameter that has a default", (): void => {
    const result = diagnose(`
      struct Marker<T = i32> { value: T }
      fn f(x: Marker) {}
      fn main() { print(0); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("materializes a nominal type reference's omitted default so it matches an explicit spelling of the same instantiation", (): void => {
    const result = diagnose(`
      struct Marker<T = i32> { value: T }
      fn want_i32(m: Marker<i32>) {}
      fn main() { let m: Marker = Marker { value: 1 }; want_i32(m); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  const defaultedReturnCases: readonly {
    readonly name: string;
    readonly type: string;
    readonly trait: string;
    readonly fn: string;
    readonly typeFirst: boolean;
  }[] = [
    {
      name: "a struct declared before the trait",
      type: "struct Marker<T = i32>(T);",
      trait: "trait Make { fn make(&self) -> Marker; }",
      fn: "fn f<M: Make>(m: M) -> Marker<i32> { m.make() }",
      typeFirst: true,
    },
    {
      name: "a struct declared after the trait",
      type: "struct Marker<T = i32>(T);",
      trait: "trait Make { fn make(&self) -> Marker; }",
      fn: "fn f<M: Make>(m: M) -> Marker<i32> { m.make() }",
      typeFirst: false,
    },
    {
      name: "a struct whose default names a later defaulted struct, bare on both sides",
      type: "struct Outer<T = Inner>(T); struct Inner<U = i32>(U);",
      trait: "trait Make { fn make(&self) -> Outer; }",
      fn: "fn f<M: Make>(m: M) -> Outer { m.make() }",
      typeFirst: true,
    },
    {
      name: "a struct whose default names a later defaulted struct, against its full spelling",
      type: "struct Outer<T = Inner>(T); struct Inner<U = i32>(U);",
      trait: "trait Make { fn make(&self) -> Outer; }",
      fn: "fn f<M: Make>(m: M) -> Outer<Inner<i32>> { m.make() }",
      typeFirst: true,
    },
    {
      name: "a struct whose default is a dyn trait, bare on both sides",
      type: "trait Draw { fn d(&self); } struct Holder<T = dyn Draw>(T);",
      trait: "trait Make { fn make(&self) -> Holder; }",
      fn: "fn f<M: Make>(m: M) -> Holder { m.make() }",
      typeFirst: true,
    },
    {
      name: "an enum declared before the trait",
      type: "enum Slot<T = i32> { Full(T), Empty }",
      trait: "trait Make { fn make(&self) -> Slot; }",
      fn: "fn f<M: Make>(m: M) -> Slot<i32> { m.make() }",
      typeFirst: true,
    },
    {
      name: "an enum declared after the trait",
      type: "enum Slot<T = i32> { Full(T), Empty }",
      trait: "trait Make { fn make(&self) -> Slot; }",
      fn: "fn f<M: Make>(m: M) -> Slot<i32> { m.make() }",
      typeFirst: false,
    },
  ];

  it.each(defaultedReturnCases)(
    "materializes an omitted default in a trait method's return type naming $name",
    ({ type, trait, fn, typeFirst }): void => {
      const declarations = typeFirst ? [type, trait] : [trait, type];
      const result = diagnose(`
        ${declarations.join("\n")}
        ${fn}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "a default naming a later defaulted struct",
      types: "struct Outer<T = Inner>(T); struct Inner<U = i32>(U);",
      bare: "Outer",
      full: "Outer<Inner<i32>>",
    },
    {
      name: "a default naming an earlier defaulted struct",
      types: "struct Inner<U = i32>(U); struct Outer<T = Inner>(T);",
      bare: "Outer",
      full: "Outer<Inner<i32>>",
    },
    {
      name: "a chain of three defaults declared outermost first",
      types: "struct A<T = B>(T); struct B<U = C>(U); struct C<V = i32>(V);",
      bare: "A",
      full: "A<B<C<i32>>>",
    },
    {
      name: "a chain of three defaults declared innermost first",
      types: "struct C<V = i32>(V); struct B<U = C>(U); struct A<T = B>(T);",
      bare: "A",
      full: "A<B<C<i32>>>",
    },
    {
      name: "a chain of three defaults declared middle first",
      types: "struct B<U = C>(U); struct A<T = B>(T); struct C<V = i32>(V);",
      bare: "A",
      full: "A<B<C<i32>>>",
    },
    {
      name: "an enum default naming a later defaulted struct",
      types:
        "enum Slot<T = Inner> { Full(T), Empty } struct Inner<U = i32>(U);",
      bare: "Slot",
      full: "Slot<Inner<i32>>",
    },
  ])(
    "accepts a bare type as its fully spelled-out instantiation in a function signature ($name)",
    ({ types, bare, full }): void => {
      const result = diagnose(`
        ${types}
        fn widen(x: ${bare}) -> ${full} { x }
        fn narrow(x: ${full}) -> ${bare} { x }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "a struct field",
      types:
        "struct A<T = B>(T); struct C<V = i32>(V); struct B<U = i32> { value: U, other: C }",
    },
    {
      name: "an enum variant field",
      types:
        "struct A<T = B>(T); struct C<V = i32>(V); enum B<U = i32> { Full(U, C), Empty }",
    },
  ])(
    "accepts a field omitting a default when an earlier default reorders its owner ($name)",
    ({ types }): void => {
      const result = diagnose(`
        ${types}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "two structs whose defaults name each other with explicit arguments",
      types: "struct A<T = B<i32>>(T); struct B<U = A<i32>>(U);",
    },
    {
      name: "a struct whose default names itself with an explicit argument",
      types: "struct A<T = A<i32>>(T);",
    },
    {
      name: "a default consuming another whose own default is fully explicit",
      types: "struct A<T = B>(T); struct B<U = A<i32>>(U);",
    },
    {
      name: "a struct reference supplying the parameter whose default names the owner",
      types:
        "struct A<T = B<i32, i32>>(T); struct B<U, V = A, W = i32>(U, V, W);",
    },
    {
      name: "an enum reference supplying the parameter whose default names the owner",
      types:
        "struct A<T = E<i32, i32>>(T); enum E<U, V = A, W = i32> { Full(U, V, W), Empty }",
    },
    {
      name: "an enum default naming a name whose struct resolves first",
      types: "struct A<T = i32>(T); enum A<U = A> { V(U) }",
    },
    {
      name: "an enum declared before the struct that resolves first",
      types: "enum A<U = A> { V(U) } struct A<T = i32>(T);",
    },
  ])(
    "accepts defaults that only name each other with their arguments supplied ($name)",
    ({ types }): void => {
      const result = diagnose(`
        ${types}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "a struct",
      types: "struct A<T = i32>(T); struct i32<U = A>(U);",
    },
    {
      name: "a struct defaulting to its own name",
      types: "struct i32<T = i32>(T);",
    },
    {
      name: "an enum",
      types: "struct A<T = bool>(T); enum bool<U = A> { V(U) }",
    },
  ])(
    "accepts a default naming a primitive beside a declaration of the same name ($name)",
    ({ types }): void => {
      const result = diagnose(`
        ${types}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "two structs whose defaults name each other",
      types: "struct A<T = B>(T); struct B<U = A>(U);",
      message: "the generic parameter defaults of `A` form a cycle through `B`",
    },
    {
      name: "a struct whose default names itself",
      types: "struct A<T = A>(T);",
      message: "the generic parameter defaults of `A` form a cycle through `A`",
    },
    {
      name: "a cycle reached through another type's explicit argument",
      types: "struct A<T = Wrap<B>>(T); struct Wrap<X>(X); struct B<U = A>(U);",
      message: "the generic parameter defaults of `A` form a cycle through `B`",
    },
    {
      name: "a reference omitting the one parameter whose default names the owner",
      types: "struct A<T = B<i32>>(T); struct B<U, V = A>(U, V);",
      message: "the generic parameter defaults of `A` form a cycle through `B`",
    },
    {
      name: "a reference omitting only the trailing parameter whose default names the owner",
      types:
        "struct A<T = B<i32, i32>>(T); struct B<U, V = i32, W = A>(U, V, W);",
      message: "the generic parameter defaults of `A` form a cycle through `B`",
    },
    {
      name: "a struct default naming itself while an enum shares its name",
      types: "struct A<T = A>(T); enum A { V }",
      message: "the generic parameter defaults of `A` form a cycle through `A`",
    },
    {
      name: "a struct default naming itself while a later enum with defaults shares its name",
      types: "struct A<T = A>(T); enum A<U = i32> { V(U) }",
      message: "the generic parameter defaults of `A` form a cycle through `A`",
    },
    {
      name: "a struct and an enum whose defaults name each other",
      types: "struct A<T = E>(T); enum E<U = A> { V(U) }",
      message: "the generic parameter defaults of `A` form a cycle through `E`",
    },
  ])(
    "rejects a cycle of generic defaults once ($name)",
    ({ types, message }): void => {
      const result = diagnose(`
        ${types}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(message);
    },
  );

  it.each([
    { kind: "struct", type: "struct Marker<T = i32>(T);", name: "Marker" },
    {
      kind: "enum",
      type: "enum Marker<T = i32> { Full(T), Empty }",
      name: "Marker",
    },
  ])(
    "accepts a supertrait argument naming a defaulted $kind that omits its default",
    ({ type, name }): void => {
      const result = diagnose(`
        ${type}
        trait Base<T> {}
        trait Child: Base<${name}> {}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it("compares nested generic instantiations structurally", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn same<T>(a: T, b: T) {}
      fn main() {
        same(
          Wrapper { value: Wrapper { value: 1 } },
          Wrapper { value: Wrapper { value: "s" } },
        );
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 2 to function `same` type mismatch: expected `Wrapper<Wrapper<i32>>`, found `Wrapper<Wrapper<str>>`",
    );
  });

  it("distinguishes two differently-instantiated enum values the same way it does for structs", (): void => {
    const result = diagnose(`
      enum GenericBox<T> { Has(T) }
      fn same<T>(a: T, b: T) {}
      fn main() {
        same(GenericBox::Has(1), GenericBox::Has("s"));
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 2 to function `same` type mismatch: expected `GenericBox<i32>`, found `GenericBox<str>`",
    );
  });

  it("enforces a concrete generic instantiation declared on a function parameter", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn take(w: Wrapper<i32>) {}
      fn main() {
        take(Wrapper { value: "s" });
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 1 to function `take` type mismatch: expected `Wrapper<i32>`, found `Wrapper<str>`",
    );
  });

  it("constructs a named-field struct against an outer expected instantiation instead of defaulting the field independently", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w: Wrapper<i64> = Wrapper { value: 1 };
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const type = mainLetType(result, "w");
    assert(type.kind === "StructType", "expected a StructType");
    expect(type.typeArguments).toEqual([{ kind: "PrimitiveI64Type" }]);
  });

  it("constructs a named-field enum variant against an outer expected instantiation instead of defaulting the field independently", (): void => {
    const result = diagnose(`
      enum Wrapper<T> { Has { value: T } }
      fn main() {
        let w: Wrapper<i64> = Wrapper::Has { value: 1 };
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const type = mainLetType(result, "w");
    assert(type.kind === "EnumType", "expected an EnumType");
    expect(type.typeArguments).toEqual([{ kind: "PrimitiveI64Type" }]);
  });

  it("reports exactly one diagnostic when a named-field struct construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w: Wrapper<str> = Wrapper::<i32> { value: 1 };
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Wrapper` type mismatch: expected `Wrapper<i32>`, found `Wrapper<str>`",
    );
  });

  it("reports exactly one diagnostic when a named-field enum-variant construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      enum Wrapper<T> { Has { value: T } }
      fn main() {
        let w: Wrapper<str> = Wrapper::Has::<i32> { value: 1 };
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Has` type mismatch: expected `Wrapper<i32>`, found `Wrapper<str>`",
    );
  });

  it("reports exactly one diagnostic when a tuple-struct construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      struct Pair<T>(T);
      fn main() {
        let p: Pair<str> = Pair::<i32>(5);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Pair` type mismatch: expected `Pair<i32>`, found `Pair<str>`",
    );
  });

  it("reports exactly one diagnostic when an enum-variant construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      enum Pair<T> { Has(T) }
      fn main() {
        let p: Pair<str> = Pair::Has::<i32>(5);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Pair::Has` type mismatch: expected `Pair<i32>`, found `Pair<str>`",
    );
  });

  it("reports exactly one diagnostic when a unit-variant construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      enum Pair<T> { Has, Other(T) }
      fn main() {
        let p: Pair<str> = Pair::Has::<i32>();
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Pair::Has` type mismatch: expected `Pair<i32>`, found `Pair<str>`",
    );
  });
});

describe("bare unit-variant path construction (no call syntax) for a generic enum", (): void => {
  it("resolves a generic enum's unit variant referenced bare against a let annotation", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let a: Maybe<i32> = Maybe::None;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant referenced bare against an enclosing function's declared return type", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn make_none() -> Maybe<i32> {
        Maybe::None
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant produced by a match arm, checked against an enclosing let annotation", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let flag = true;
        let a: Maybe<i32> = match flag {
          true => Maybe::Some(5),
          false => Maybe::None,
        };
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant produced by a match arm, checked against an enclosing function's return type", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn pick(flag: bool) -> Maybe<i32> {
        match flag {
          true => Maybe::Some(5),
          false => Maybe::None,
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant produced by an if/else branch, checked against an enclosing let annotation", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let flag = true;
        let a: Maybe<i32> = if flag { Maybe::Some(5) } else { Maybe::None };
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports exactly one cannot-infer diagnostic for a generic enum's unit variant referenced with no resolvable context anywhere", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let a = Maybe::None;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot infer type of generic parameter `T` without an explicit type annotation or turbofish",
    );
  });

  it("reports one cannot-infer diagnostic per unresolved parameter for a two-parameter unit variant with no resolvable context", (): void => {
    const result = diagnose(`
      enum Pair<A, B> { First(A), Second(B), Empty }
      fn main() {
        let a = Pair::Empty;
      }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot infer type of generic parameter `A` without an explicit type annotation or turbofish",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "cannot infer type of generic parameter `B` without an explicit type annotation or turbofish",
    );
  });

  it("leaves a non-generic enum's unit variant unaffected", (): void => {
    const result = diagnose(`
      enum Maybe { Some(i32), None }
      fn main() {
        let a = Maybe::None;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves Self's own abstract type parameter for a unit variant constructed inside a generic impl's method body", (): void => {
    const result = diagnoseWithPrelude(`
      enum Maybe<T> { Some(T), None }
      impl<T: Clone> Clone for Maybe<T> {
        fn clone(&self) -> Self {
          match self {
            Maybe::Some(x) => Maybe::Some(x.clone()),
            Maybe::None => Maybe::None,
          }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant from its own explicit turbofish, with no other context", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let a = Maybe::None::<i32>;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports a conflict when a unit variant's own explicit turbofish disagrees with an outer expected type", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let a: Maybe<i32> = Maybe::None::<str>;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Maybe::None` type mismatch: expected `Maybe<str>`, found `Maybe<i32>`",
    );
  });
});

describe("generic substitution through a nominal type's own type arguments", (): void => {
  it("substitutes a generic function's return type when it names a generic struct instantiated by the call's own binding", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn wrap<T>(x: T) -> Wrapper<T> { Wrapper { value: x } }
      fn main() {
        let a: Wrapper<i32> = wrap(1);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("substitutes a struct field's declared generic type against the object's own resolved instantiation", (): void => {
    const result = diagnose(`
      struct Pair<T> { a: T }
      fn get_a(p: Pair<i32>) -> i32 { p.a }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects a field access whose substituted type disagrees with the declared return type", (): void => {
    const result = diagnose(`
      struct Pair<T> { a: T }
      fn get_a(p: Pair<i32>) -> str { p.a }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "return type mismatch: expected `str`, found `i32`",
    );
  });

  it("substitutes a field's declared type against the receiver's own instantiation inside a method body", (): void => {
    const result = diagnose(`
      struct Pair<T> { a: T }
      impl Pair<i32> {
        fn get_a(&self) -> i32 { self.a }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("nested generic field validation at construction, when a turbofish already fixes it", (): void => {
  it("reconciles a named field's nested generic type once a turbofish already resolves it", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      struct Outer<T> { inner: Wrapper<T> }
      fn main() {
        let o = Outer::<i32> { inner: Wrapper { value: "s" } };
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    // The nested `Wrapper { value: "s" }` now checks against the outer
    // turbofish's own expected instantiation (`Wrapper<i32>`), so the
    // mismatch is reported at its own innermost offending field, not
    // re-derived one level up as a whole-type mismatch on `inner`.
    expect(messageOf(result.diagnostics[0])).toBe(
      "field `value` type mismatch: expected `i32`, found `str`",
    );
  });

  it("reconciles a positional field's nested generic type once a turbofish already resolves it", (): void => {
    const result = diagnose(`
      struct Wrapper<T>(T);
      struct Outer<T>(Wrapper<T>);
      fn main() {
        let o = Outer::<i32>(Wrapper("s"));
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 1 to struct `Wrapper` type mismatch: expected `i32`, found `str`",
    );
  });
});

describe("match-pattern generic field-type substitution", (): void => {
  it("binds a destructured named field to its real concrete type, not the bare declared parameter", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w = Wrapper { value: 5 };
        match w {
          Wrapper { value } => { print(value + 1); }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("binds a destructured tuple-variant field to its real concrete type", (): void => {
    const result = diagnose(`
      enum Box<T> { Has(T) }
      fn main() {
        let b = Box::Has(5);
        match b {
          Box::Has(x) => { print(x + 1); }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("substitutes a nested generic field's own type parameter, not just the outer one", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w = Wrapper { value: Wrapper { value: 5 } };
        match w {
          Wrapper { value } => {
            match value {
              Wrapper { value: inner } => { print(inner + 1); }
            }
          }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("substitutes a field declared as a different generic struct's own instantiation, not just a bare type parameter", (): void => {
    const result = diagnose(`
      struct Inner<T> { value: T }
      struct Outer<T> { inner: Inner<T> }
      fn main() {
        let o = Outer::<i32> { inner: Inner { value: 5 } };
        match o {
          Outer { inner } => {
            match inner {
              Inner { value } => { print(value + 1); }
            }
          }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects a genuine type mismatch on a substituted field", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w = Wrapper { value: 5 };
        match w {
          Wrapper { value } => { print(value + "x"); }
        }
      }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `str: Add` is not satisfied",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "arithmetic operands must have the same type",
    );
  });
});

describe("generic parameter used as a fixed-size array's element type", (): void => {
  it.each([
    [
      "resolves a struct field typed as a fixed-size array of its own declared type parameter",
      "struct Container<T> { items: [T; 3] }",
    ],
    [
      "resolves an enum tuple-variant field typed as a fixed-size array of its own declared type parameter",
      "enum Wrap<T> { V([T; 2]) }",
    ],
    [
      "resolves an empty fixed-size array of a declared generic type parameter",
      "fn f<T>(x: [T; 0]) {}",
    ],
  ])("%s", (_title, source): void => {
    const result = diagnose(source);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a generic type parameter used with a type-argument list inside an array's element-type position", (): void => {
    const result = diagnose("fn f<T>(x: [T<i32>; 3]) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-UNSUPPORTED-001");
  });

  it("reports the type-argument-list diagnostic, not the behind-reference rejection, for a generic type parameter with type arguments inside an array element type behind a reference", (): void => {
    const result = diagnose("fn f<T>(x: &[T<i32>; 3]) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "generic type parameter `T` does not accept type arguments",
    );
  });

  it("reports the array's own undeclared length name, not the behind-reference rejection, for a generic array element behind a reference with an invalid length", (): void => {
    const result = diagnose("fn f<T>(x: &[T; MISSING]) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      'Cannot find name "MISSING" in this scope.',
    );
  });

  it("rejects an undeclared name used as an array's element type, with no generics involved", (): void => {
    const result = diagnose("fn f(x: [Bogus; 3]) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-NAME-001");
  });
});

describe("declared generic parameter names survive onto a resolved signature", (): void => {
  it("carries a generic function's declared type-parameter name onto its resolved FunctionType", (): void => {
    const result = diagnose(`
      fn identity<T>(x: T) -> T { x }
      fn main() {
        let f = identity;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const mainFn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "main",
    );
    assert(mainFn?.kind === "Function", "expected a Function item");
    const letStatement = mainFn.body.statements.find(
      (s) => s.kind === "LetStatement",
    );
    assert(letStatement?.kind === "LetStatement", "expected a LetStatement");
    assert(isSome(letStatement.initializer), "expected an initializer");
    const initType = letStatement.initializer.value.type;
    assert(initType.kind === "FunctionType", "expected a FunctionType");
    expect(initType.genericParams).toEqual(["T"]);
  });

  it("carries a generic function's declared type-parameter name onto its own FunctionDecl", (): void => {
    const result = diagnose("fn identity<T>(x: T) -> T { x }");
    expect(result.diagnostics).toEqual([]);
    const identity = result.program.items.find(
      (item) =>
        item.kind === "Function" && item.signature.name.text === "identity",
    );
    assert(identity?.kind === "Function", "expected a Function item");
    expect(identity.signature.generics).toEqual(["T"]);
  });

  it("leaves generics empty for a non-generic function's FunctionDecl and resolved FunctionType", (): void => {
    const result = diagnose(`
      fn f(x: i32) -> i32 { x }
      fn main() {
        let g = f;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const fDecl = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fDecl?.kind === "Function", "expected a Function item");
    expect(fDecl.signature.generics).toEqual([]);

    const mainFn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "main",
    );
    assert(mainFn?.kind === "Function", "expected a Function item");
    const letStatement = mainFn.body.statements.find(
      (s) => s.kind === "LetStatement",
    );
    assert(letStatement?.kind === "LetStatement", "expected a LetStatement");
    assert(isSome(letStatement.initializer), "expected an initializer");
    const initType = letStatement.initializer.value.type;
    assert(initType.kind === "FunctionType", "expected a FunctionType");
    expect(initType.genericParams).toEqual([]);
  });

  it("carries a generic struct's declared type-parameter name onto its own StructDecl", (): void => {
    const result = diagnose("struct Wrapper<T> { value: T }");
    expect(result.diagnostics).toEqual([]);
    const wrapper = result.program.items.find(
      (item) => item.kind === "Struct" && item.name.text === "Wrapper",
    );
    assert(wrapper?.kind === "Struct", "expected a Struct item");
    expect(wrapper.generics).toEqual(["T"]);
  });

  it("carries a generic enum's declared type-parameter name onto its own EnumDecl", (): void => {
    const result = diagnose("enum Container<T> { Has(T), Empty }");
    expect(result.diagnostics).toEqual([]);
    const container = result.program.items.find(
      (item) => item.kind === "Enum" && item.name.text === "Container",
    );
    assert(container?.kind === "Enum", "expected an Enum item");
    expect(container.generics).toEqual(["T"]);
  });

  it("leaves generics empty for a non-generic struct and enum", (): void => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      enum Color { Red, Green, Blue }
    `);
    expect(result.diagnostics).toEqual([]);
    const point = result.program.items.find(
      (item) => item.kind === "Struct" && item.name.text === "Point",
    );
    assert(point?.kind === "Struct", "expected a Struct item");
    expect(point.generics).toEqual([]);

    const color = result.program.items.find(
      (item) => item.kind === "Enum" && item.name.text === "Color",
    );
    assert(color?.kind === "Enum", "expected an Enum item");
    expect(color.generics).toEqual([]);
  });

  it("preserves declaration order for multiple generic parameters", (): void => {
    const result = diagnose("fn pair<T, U>(a: T, b: U) -> T { a }");
    expect(result.diagnostics).toEqual([]);
    const pair = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "pair",
    );
    assert(pair?.kind === "Function", "expected a Function item");
    expect(pair.signature.generics).toEqual(["T", "U"]);
  });

  it("lists a generic parameter only ever used through a reference hop", (): void => {
    const result = diagnose("fn f<T>(x: &T) {}");
    expect(result.diagnostics).toEqual([]);
    const f = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(f?.kind === "Function", "expected a Function item");
    expect(f.signature.generics).toEqual(["T"]);
  });

  it("leaves generics empty for a lifetime-only parameter list", (): void => {
    const result = diagnose("fn f<'a>(x: &'a i32) -> &'a i32 { x }");
    expect(result.diagnostics).toEqual([]);
    const f = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(f?.kind === "Function", "expected a Function item");
    expect(f.signature.generics).toEqual([]);
  });
});

describe("bodiless function signatures", (): void => {
  it("rejects a top-level bodiless function signature, since extern/trait are its only legal containers and neither parses yet", (): void => {
    const result = diagnose("fn f();");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "a function signature with no body is not allowed as a top-level item",
    );
    expect(result.diagnostics[0]?.code).toBe("HEDGE-ITEM-001");
  });

  it("rejects a block-local bodiless function signature the same way, with context-specific wording", (): void => {
    const result = diagnose("fn main() { fn f(); }");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "a function signature with no body is not allowed inside a block",
    );
    expect(result.diagnostics[0]?.code).toBe("HEDGE-ITEM-001");
  });

  it("still reports a bad parameter type on a bodiless signature, alongside the position restriction", (): void => {
    const result = diagnose("fn f(x: NotAType);");
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "a function signature with no body is not allowed as a top-level item",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "cannot find type `NotAType` in this scope",
    );
  });

  it("still skips the missing-return-value check for a bodiless signature with a non-unit return type, alongside the position restriction", (): void => {
    const result = diagnose("fn f() -> i32;");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "a function signature with no body is not allowed as a top-level item",
    );
  });

  it("still rejects the equivalent bodied function for missing return value, unaffected", (): void => {
    const result = diagnose("fn f() -> i32 {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "missing return value: expected `i32`",
    );
  });

  it("reports both the position restriction (once per declaration) and the duplicate-name diagnostic for two same-named bodiless signatures", (): void => {
    const result = diagnose("fn f(); fn f();");
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "function `f` is defined more than once",
      "a function signature with no body is not allowed as a top-level item",
      "a function signature with no body is not allowed as a top-level item",
    ]);
  });
});

describe("trait and impl declarations", (): void => {
  it("analyzes an empty inherent impl with no diagnostics", (): void => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      impl Point {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects two impls of the same trait for the exact same concrete type", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> str; }
      struct Point { x: i32, y: i32 }
      impl Draw for Point { fn draw(&self) -> str { "a" } }
      impl Draw for Point { fn draw(&self) -> str { "b" } }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Draw` is already implemented for type `Point`",
    );
  });

  it("rejects two blanket impls of the same trait", (): void => {
    const result = diagnose(`
      trait A {}
      trait B { fn f(&self) -> str; }
      impl<T: A> B for T { fn f(&self) -> str { "a" } }
      impl<T: A> B for T { fn f(&self) -> str { "b" } }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "conflicting implementations of trait `B`",
    );
  });

  it("rejects a blanket impl and a concrete impl of the same trait", (): void => {
    const result = diagnose(`
      trait A {}
      trait B { fn f(&self) -> str; }
      struct Point { x: i32, y: i32 }
      impl A for Point {}
      impl<T: A> B for T { fn f(&self) -> str { "a" } }
      impl B for Point { fn f(&self) -> str { "a" } }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "conflicting implementations of trait `B` for type `Point`",
    );
  });

  it("accepts two impls of different traits for the same type", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> str; }
      trait Describe { fn describe(&self) -> str; }
      struct Point { x: i32, y: i32 }
      impl Draw for Point { fn draw(&self) -> str { "a" } }
      impl Describe for Point { fn describe(&self) -> str { "b" } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts two impls of the same trait for different types", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> str; }
      struct Point { x: i32, y: i32 }
      struct Circle { r: i32 }
      impl Draw for Point { fn draw(&self) -> str { "a" } }
      impl Draw for Circle { fn draw(&self) -> str { "b" } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts an inherent impl alongside a trait impl for the same type", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> str; }
      struct Point { x: i32, y: i32 }
      impl Point {}
      impl Draw for Point { fn draw(&self) -> str { "a" } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  describe("generic impl-target instantiation coherence", (): void => {
    it("accepts two impls of the same trait for different concrete instantiations of a generic struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T> { a: T, b: T }
        impl Draw for Pair<i32> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<str> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects two impls of the same trait for the identical concrete instantiation", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T> { a: T, b: T }
        impl Draw for Pair<i32> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<i32> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("rejects a fully generic impl target alongside a concrete instantiation of the same struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T> { a: T, b: T }
        impl<T> Draw for Pair<T> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<i32> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("rejects two fully generic impl targets of the same struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T> { a: T, b: T }
        impl<T> Draw for Pair<T> { fn draw(&self) -> str { "a" } }
        impl<T> Draw for Pair<T> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("leaves a fully blanket impl's own overlap behavior unaffected", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        impl<T: A> B for T { fn f(&self) -> str { "a" } }
        impl<T: A> B for T { fn f(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "conflicting implementations of trait `B`",
      );
    });

    it("rejects a nested generic impl target that structurally overlaps a concrete instantiation nested the same way", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Wrapper<T> { value: T }
        struct Pair<T> { a: T, b: T }
        impl<T> Draw for Pair<Wrapper<T>> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<Wrapper<i32>> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("rejects a generic impl target nested inside a fixed-size array that structurally overlaps a concrete instantiation nested the same way", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Box<T> { value: T }
        impl<T> Draw for Box<[T; 1]> { fn draw(&self) -> str { "a" } }
        impl Draw for Box<[i32; 1]> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Box`",
      );
    });

    it("resolves a method call against a generic impl target nested inside a fixed-size array", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        struct Box<T> { v: T }
        impl<T> Draw for Box<[T; 1]> { fn draw(&self) -> i32 { 42 } }
        fn main() {
          let b = Box { v: [1] };
          b.draw();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes a generic inherent impl's own matched target-argument bindings into an indexed method's return type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct Pair<A, B> { a: A, b: B }
        struct P { n: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.n } }
        impl<A: Convert<B>, B> Pair<A, B> { fn first(&self) -> B { self.a.convert() } }
        fn main() {
          let pair = Pair { a: P { n: 1 }, b: 0 };
          let x: i32 = pair.first();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not substitute a generic impl's own matched binding into a method's own generic parameter of the same name", (): void => {
      const result = diagnose(`
        struct Pair<T> { v: T }
        impl<T> Pair<T> { fn get<T>(&self, x: T) -> T { x } }
        fn main() {
          let p = Pair { v: "hello" };
          p.get(5);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a method call on a generic impl whose own bound the receiver's concrete type argument does not satisfy", (): void => {
      const result = diagnose(`
        trait Marker { fn mark(&self) -> i32; }
        struct Plain { v: i32 }
        struct Wrapper<T> { value: T }
        impl<T: Marker> Wrapper<T> {
          fn touch(&self) -> i32 { self.value.mark() }
        }
        fn main() {
          let w = Wrapper { value: Plain { v: 1 } };
          w.touch();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `touch` found for type `Wrapper`",
      );
    });

    it("rejects a generic call's trait bound satisfied only by a target impl whose own bound the receiver's concrete argument does not satisfy", (): void => {
      const result = diagnose(`
        trait Marker { fn mark(&self) -> i32; }
        trait Show { fn show(&self) -> i32; }
        struct Plain { v: i32 }
        struct Wrapper<T> { value: T }
        impl<T: Marker> Show for Wrapper<T> { fn show(&self) -> i32 { self.value.mark() } }
        fn needs<U: Show>(u: U) -> i32 { u.show() }
        fn main() {
          let w = Wrapper { value: Plain { v: 1 } };
          needs(w);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Wrapper<Plain>: Show` is not satisfied",
      );
    });

    it("does not substitute a trait bound's own type argument into a bounded receiver's method's own generic parameter of the same name", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn get<T>(&self, x: T) -> T; }
        fn use_it<R: Convert<str>>(r: &R, x: i32) {
          r.get(x);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not substitute a trait impl's own trait-argument binding into a concrete receiver's method's own generic parameter of the same name", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn get<T>(&self, x: T) -> T; }
        struct P { n: i32 }
        impl Convert<str> for P { fn get<T>(&self, x: T) -> T { x } }
        fn main() {
          let p = P { n: 1 };
          p.get(5);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still accepts two nested generic impl targets whose nested nominal shapes differ", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Wrapper<T> { value: T }
        struct Other<T> { value: T }
        struct Pair<T> { a: T, b: T }
        impl Draw for Pair<Wrapper<i32>> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<Other<i32>> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts impl<T> Draw for Pair<T, T> alongside impl Draw for Pair<i32, str>, since no single T satisfies both positions", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T, U> { a: T, b: U }
        impl<T> Draw for Pair<T, T> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<i32, str> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects impl<T> Draw for Pair<T, T> alongside impl Draw for Pair<i32, i32>, a real overlap", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T, U> { a: T, b: U }
        impl<T> Draw for Pair<T, T> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<i32, i32> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("does not let impl<T> Draw for Pair<T, T>'s method match a Pair<i32, str> receiver whose positions disagree", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T, U> { a: T, b: U }
        impl<T> Draw for Pair<T, T> { fn draw(&self) -> str { "a" } }
        fn main() {
          let p = Pair { a: 1, b: "s" };
          p.draw();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `draw` found for type `Pair`",
      );
    });

    it("still lets impl<T> Draw for Pair<T, T>'s method match a Pair<i32, i32> receiver whose positions agree", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T, U> { a: T, b: U }
        impl<T> Draw for Pair<T, T> { fn draw(&self) -> str { "a" } }
        fn main() {
          let p = Pair { a: 1, b: 2 };
          p.draw();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not falsely report overlap when both impl patterns have their own repeated wildcards whose equations disagree", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Triple<A, B, C> { a: A, b: B, c: C }
        impl<T> Draw for Triple<T, T, i32> { fn draw(&self) -> str { "a" } }
        impl<U> Draw for Triple<U, str, U> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects two impl patterns whose repeated wildcards jointly overlap across both sides", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Triple<A, B, C> { a: A, b: B, c: C }
        impl<T> Draw for Triple<T, T, i32> { fn draw(&self) -> str { "a" } }
        impl<U> Draw for Triple<U, i32, U> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Triple`",
      );
    });

    it("rejects two impl patterns whose own wildcard is repeated at every position on both sides, without recursing forever", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Triple<A, B, C> { a: A, b: B, c: C }
        impl<T> Draw for Triple<T, T, T> { fn draw(&self) -> str { "a" } }
        impl<U> Draw for Triple<U, U, U> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Triple`",
      );
    });

    it("does not falsely conflict when a shared impl-level parameter's trait argument and target argument disagree", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct Box<T> { value: T }
        impl<T> Convert<T> for Box<T> { fn convert(&self) -> T { self.value } }
        impl Convert<i32> for Box<str> { fn convert(&self) -> i32 { 0 } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("checks a blanket impl's own trait argument before assuming it conflicts with everything", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl<T> Convert<str> for T { fn convert(&self) -> str { "s" } }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not falsely conflict when the blanket's own target parameter, bound by its trait argument, disagrees with the other impl's concrete target", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> bool; }
        struct P { x: i32 }
        impl<T> Convert<T> for T { fn convert(&self) -> bool { true } }
        impl Convert<i32> for P { fn convert(&self) -> bool { true } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects a blanket impl whose own target parameter, bound by its trait argument, agrees with the other impl's concrete target", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> bool; }
        struct P { x: i32 }
        impl<T> Convert<T> for T { fn convert(&self) -> bool { true } }
        impl Convert<P> for P { fn convert(&self) -> bool { true } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "conflicting implementations of trait `Convert` for type `P`",
      );
    });

    it("resolves a blanket impl's own self-referential bound by substituting the concrete receiver, not the impl's own abstract parameter", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Show { fn show(&self) -> bool; }
        struct P { v: i32 }
        impl Convert<P> for P { fn convert(&self) -> P { P { v: self.v } } }
        impl<T: Convert<T>> Show for T { fn show(&self) -> bool { true } }
        fn main() {
          let p = P { v: 1 };
          p.show();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a blanket impl's reflexive bound at a call site whose requested instantiation disagrees with the receiver", (): void => {
      const result = diagnose(`
        trait Convert<T> {}
        impl<T> Convert<T> for T {}
        struct P { v: i32 }
        fn needs<X: Convert<i32>>(x: &X) {}
        fn main() {
          let p = P { v: 1 };
          needs(&p);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `P: Convert<i32>` is not satisfied",
      );
    });

    it("carries a blanket bound's own trait-argument binding into its recursively-checked bound", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Show<T> {}
        struct P { v: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.v } }
        impl<T: Convert<U>, U> Show<U> for T {}
        fn needs<X: Show<i32>>(x: &X) {}
        fn main() {
          let p = P { v: 1 };
          needs(&p);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("parameterized trait-bound instantiation coherence and selection", (): void => {
    it("accepts two impls of a parameterized trait for different type arguments", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        impl Convert<str> for P { fn convert(&self) -> str { "s" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects two impls of a parameterized trait for the identical type argument", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Convert` is already implemented for type `P`",
      );
    });

    it("selects the impl matching a bound's own requested type argument, not any impl of the trait", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        impl Convert<str> for P { fn convert(&self) -> str { "s" } }
        fn use_it<T: Convert<i32>>(x: T) {}
        fn main() { use_it(P { x: 1 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a bound against an impl whose own trait argument and target argument, matched to the same shared parameter, disagree", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct Box<T> { value: T }
        impl<T> Convert<T> for Box<T> { fn convert(&self) -> T { self.value } }
        fn use_it<U: Convert<i32>>(x: U) {}
        fn main() { use_it(Box { value: "s" }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Box<str>: Convert<i32>` is not satisfied",
      );
    });

    it("still accepts a bound when the shared parameter's trait argument and target argument agree", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct Box<T> { value: T }
        impl<T> Convert<T> for Box<T> { fn convert(&self) -> T { self.value } }
        fn use_it<U: Convert<i32>>(x: U) {}
        fn main() { use_it(Box { value: 5 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a bound whose specific requested instantiation has no matching impl, even though the trait itself is implemented", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        fn use_it<T: Convert<bool>>(x: T) {}
        fn main() { use_it(P { x: 1 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `P: Convert<bool>` is not satisfied",
      );
    });

    it("does not falsely conflict two shadowed same-named traits, each impl'd for the same concrete type", (): void => {
      const result = diagnose(`
        trait Convert { fn convert(&self) -> i32; }
        struct P { x: i32 }
        impl Convert for P { fn convert(&self) -> i32 { self.x } }
        fn scoped() {
          trait Convert { fn convert(&self) -> str; }
          impl Convert for P { fn convert(&self) -> str { "s" } }
        }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toEqual([]);
    });

    it("does not let a shadowed trait's own required methods corrupt an outer same-named trait's completeness checking", (): void => {
      const result = diagnose(`
        trait Convert { fn convert(&self) -> i32; }
        struct P { x: i32 }
        fn scoped() {
          trait Convert { fn convert(&self) -> i32; fn other(&self); }
        }
        impl Convert for P { fn convert(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes the call's own completed bindings into a bound's own requested type argument before resolving it", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { n: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.n } }
        fn f<T: Convert<U>, U>(x: T, y: U) {}
        fn main() {
          let p = P { n: 1 };
          f(p, 1);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("parameterized blanket-impl bounds", (): void => {
    it("rejects a receiver satisfying only a different instantiation of a blanket impl's own parameterized bound", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Show { fn show(&self) -> str; }
        struct P { x: i32 }
        impl Convert<str> for P { fn convert(&self) -> str { "s" } }
        impl<T: Convert<i32>> Show for T { fn show(&self) -> str { "shown" } }
        fn main() {
          let p = P { x: 1 };
          p.show();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `show` found for type `P`",
      );
    });

    it("accepts a receiver satisfying a blanket impl's own parameterized bound", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Show { fn show(&self) -> str; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        impl<T: Convert<i32>> Show for T { fn show(&self) -> str { "shown" } }
        fn main() {
          let p = P { x: 1 };
          p.show();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a blanket impl's own bound through a different instantiation of the same trait, not a false cycle", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<str> for P { fn convert(&self) -> str { "s" } }
        impl<T: Convert<str>> Convert<i32> for T { fn convert(&self) -> i32 { 0 } }
        fn use_it<U: Convert<i32>>(x: U) {}
        fn main() { use_it(P { x: 1 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("orphan rule", (): void => {
    it("analyzes an impl declared in the same package as both its trait and its type with no diagnostics", (): void => {
      // TODO(Hedge-264): cross-package enforcement (an impl written where
      // neither the trait nor the type is defined) has no referent yet -
      // there's no module/package system (ROADMAP Slice 7). Every impl the
      // compiler can analyze today is "within the defining package", so the
      // orphan rule is a real no-op pre-Slice-7, not an oversight.
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("generic bound checking at call sites", (): void => {
    it("rejects a generic call whose concrete type has no impl of the bound trait", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn draw_all<T: Draw>(x: T) {}
        fn main() { draw_all(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Draw` is not satisfied",
      );
    });

    it("accepts a generic call whose concrete type has a matching impl", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        fn draw_all<T: Draw>(x: T) {}
        fn main() { draw_all(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects when one of two bounds on the same param is unsatisfied, naming only the missing one", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        fn show<T: Draw + Describe>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Describe` is not satisfied",
      );
    });

    it("accepts when all bounds on one param are satisfied", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        impl Describe for Point { fn describe(&self) -> str { "b" } }
        fn show<T: Draw + Describe>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("reports each of two independently-unsatisfied bounds on two different generic params", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        struct Circle { r: i32 }
        fn pair<T: Draw, U: Describe>(a: T, b: U) {}
        fn main() { pair(Point { x: 0, y: 0 }, Circle { r: 1 }); }
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "the trait bound `Point: Draw` is not satisfied",
        "the trait bound `Circle: Describe` is not satisfied",
      ]);
    });

    it("does not cascade a second diagnostic beyond the missing-impl error itself", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn draw_all<T: Draw>(x: T) -> T { x }
        fn main() {
          let p = draw_all(Point { x: 0, y: 0 });
          print(p.x);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Draw` is not satisfied",
      );
    });

    it("propagates bound satisfaction through an enclosing generic function's own abstract type parameter", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn inner<U: Draw>(x: U) {}
        fn outer<T: Draw>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects when an enclosing generic function's own abstract type parameter lacks the callee's required bound", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        fn inner<U: Draw>(x: U) {}
        fn outer<T: Describe>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `T: Draw` is not satisfied",
      );
    });

    it("propagates bound satisfaction through a transitive supertrait on the enclosing declaration's own bound", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        fn inner<U: Eq>(x: U) {}
        fn outer<T: Ord>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("propagates bound satisfaction through a two-level transitive supertrait chain", (): void => {
      const result = diagnose(`
        trait A {}
        trait B: A {}
        trait C: B {}
        fn inner<U: A>(x: U) {}
        fn outer<T: C>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("checks a where-clause bound the same as an inline one, not just inline bounds", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn needs_draw<T>(x: T) where T: Draw {}
        fn main() { needs_draw(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Draw` is not satisfied",
      );
    });
  });

  describe("generic parameter default: forward-reference validation", (): void => {
    it("rejects a function generic default that references a later-declared parameter", (): void => {
      const result = diagnose(`fn f<T = U, U>() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("rejects a struct generic default that references a later-declared parameter", (): void => {
      const result = diagnose(`struct Pair<T = U, U>(T, U);`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("rejects an enum generic default that references a later-declared parameter", (): void => {
      const result = diagnose(`enum E<T = U, U> { A(T, U) }`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("rejects a trait generic default that references a later-declared parameter", (): void => {
      const result = diagnose(`trait Convert<T = U, U> {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("rejects a generic default that references itself", (): void => {
      const result = diagnose(`fn f<T = T>() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `T`, which is not declared earlier in this parameter list",
      );
    });

    it("reports only the first violation on a mutual forward reference", (): void => {
      const result = diagnose(`fn f<T = U, U = T>() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("accepts a default referencing an earlier-declared parameter, no cascade", (): void => {
      const result = diagnose(`fn f<T, U = T>() {}`);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a default referencing a name nested inside a compound default type", (): void => {
      const result = diagnose(`
        struct Box<T>(T);
        fn f<T, U = Box<T>>() {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a forward reference nested inside a compound default type", (): void => {
      const result = diagnose(`
        struct Box<T>(T);
        fn f<T = Box<U>, U>() {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("does not reject Self as a trait generic default (not one of the trait's own declared parameters)", (): void => {
      const result = diagnose(`trait Add<Rhs = Self> {}`);
      expect(result.diagnostics).toEqual([]);
    });

    it("compiles a struct with an inert, unconsulted default cleanly", (): void => {
      const result = diagnose(`struct Ring<T = i32>(T);`);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("generic parameter default: type-name validation", (): void => {
    it("rejects a function generic default naming a type that does not exist", (): void => {
      const result = diagnose(`fn f<T = Bogus>() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `Bogus` in this scope",
      );
    });

    it("rejects an impl generic default naming a type that does not exist", (): void => {
      const result = diagnose(`struct Bar; impl<T = Bogus> Bar {}`);
      expect(
        result.diagnostics.filter((d) => d.severity === "error"),
      ).toHaveLength(1);
      expect(
        messageOf(result.diagnostics.filter((d) => d.severity === "error")[0]),
      ).toBe("cannot find type `Bogus` in this scope");
    });

    it("does not validate a struct generic default's type name yet, matching the same pre-existing gap in bound-name validation", (): void => {
      // `validateGenericParamBounds` (the equivalent check for `T: Bogus`
      // bound names) is only ever called for fn signatures and impls, never
      // for struct/enum generics - this mirrors that same asymmetry rather
      // than introducing a new, narrower one just for defaults.
      const result = diagnose(`struct Ring<T = Bogus>(T);`);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("blanket impls and supertraits", (): void => {
    it("accepts a generic bound satisfied only by a blanket impl, composing a real witness for it", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl A for Point {}
        impl<T: A> B for T { fn f(&self) -> str { "a" } }
        fn needs_b<U: B>(x: U) -> str { x.f() }
        fn main() { print(needs_b(Point { x: 0, y: 0 })); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects calling a function requiring a blanket-implemented trait for a concrete type that does not implement the blanket's own bound", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl<T: A> B for T { fn f(&self) -> str { "a" } }
        fn needs_b<U: B>(x: U) {}
        fn main() { needs_b(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: B` is not satisfied",
      );
    });

    it("accepts registering a trait impl whose supertrait is also implemented for the same type", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        struct Point { x: i32, y: i32 }
        impl Eq for Point {}
        impl Ord for Point {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects registering a trait impl missing its supertrait's own implementation, naming the missing supertrait", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        struct Point { x: i32, y: i32 }
        impl Ord for Point {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Eq` is not satisfied",
      );
    });

    it("rejects a supertrait impl satisfied only for a different instantiation of the same generic struct", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        struct Pair<T> { a: T }
        impl Eq for Pair<str> {}
        impl Ord for Pair<i32> {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Pair: Eq` is not satisfied",
      );
    });

    it("accepts a supertrait impl satisfied for the matching instantiation of a generic struct", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        struct Pair<T> { a: T }
        impl Eq for Pair<i32> {}
        impl Ord for Pair<i32> {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a parameterized supertrait bound satisfied only by an impl of a different instantiation of that supertrait", (): void => {
      const result = diagnose(`
        trait Measure<T> {}
        trait Rank: Measure<i32> {}
        struct Pair { a: i32 }
        impl Measure<str> for Pair {}
        impl Rank for Pair {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Pair: Measure` is not satisfied",
      );
    });

    it("accepts a parameterized supertrait bound satisfied by an impl of the matching instantiation of that supertrait", (): void => {
      const result = diagnose(`
        trait Measure<T> {}
        trait Rank: Measure<i32> {}
        struct Pair { a: i32 }
        impl Measure<i32> for Pair {}
        impl Rank for Pair {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a two-level supertrait chain, each impl already requiring the level below it", (): void => {
      const result = diagnose(`
        trait A {}
        trait B: A {}
        trait C: B {}
        struct Point { x: i32, y: i32 }
        impl A for Point {}
        impl B for Point {}
        impl C for Point {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("checks a blanket impl's where-clause bound the same as an inline one, not just inline bounds", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl<T> B for T where T: A { fn f(&self) -> str { "a" } }
        fn needs_b<U: B>(x: U) {}
        fn main() { needs_b(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: B` is not satisfied",
      );
    });
  });

  describe("trait completeness", (): void => {
    it("rejects an impl missing a required (non-default) trait method, naming the missing method", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Draw` for `Point` is missing method `draw`",
      );
    });

    it("reports each missing required method separately", (): void => {
      const result = diagnose(`
        trait Shape { fn draw(&self) -> str; fn area(&self) -> i32; }
        struct Point { x: i32, y: i32 }
        impl Shape for Point {}
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "impl of trait `Shape` for `Point` is missing method `draw`",
        "impl of trait `Shape` for `Point` is missing method `area`",
      ]);
    });

    it("accepts an impl providing every required method while omitting a default method", (): void => {
      const result = diagnose(`
        trait Shape {
          fn draw(&self) -> str;
          fn describe(&self) -> str { "a shape" }
        }
        struct Point { x: i32, y: i32 }
        impl Shape for Point { fn draw(&self) -> str { "a" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts an impl that also overrides a default method", (): void => {
      const result = diagnose(`
        trait Shape {
          fn draw(&self) -> str;
          fn describe(&self) -> str { "a shape" }
        }
        struct Point { x: i32, y: i32 }
        impl Shape for Point {
          fn draw(&self) -> str { "a" }
          fn describe(&self) -> str { "a point" }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("witness construction", (): void => {
    it("records a witness naming the resolving impl for a satisfied generic call bound", (): void => {
      const { result, tokens } = analyzeWithTokens(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        fn draw_all<T: Draw>(x: T) {}
        fn main() { draw_all(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toHaveLength(1);
      const witness = witnesses?.[0];
      expect(witness).toMatchObject({
        kind: "Impl",
        traitName: "Draw",
        typeName: "Point",
        methods: [{ name: "draw", source: "impl" }],
      });
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(keywordTextAt(tokens, witness.implTokenId)).toBe("impl");
    });

    it("records two witness entries for two independently-satisfied bounds on one call", (): void => {
      const { result } = analyzeWithTokens(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        impl Describe for Point { fn describe(&self) -> str { "b" } }
        fn show<T: Draw + Describe>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(
        witnesses?.map((w) => (w.kind === "Impl" ? w.traitName : w.kind)),
      ).toEqual(["Draw", "Describe"]);
    });

    it("marks a default method not overridden by the impl as default-sourced, and an overridden one as impl-sourced", (): void => {
      const { result } = analyzeWithTokens(`
        trait Shape {
          fn draw(&self) -> str;
          fn describe(&self) -> str { "a shape" }
        }
        struct Point { x: i32, y: i32 }
        impl Shape for Point { fn draw(&self) -> str { "a" } }
        fn show<T: Shape>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      const witness = witnesses?.[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      const shapeId = traitIdOf(result, "Shape");
      expect(witness.methods).toEqual([
        {
          name: "draw",
          source: "impl",
          definingTrait: "Shape",
          definingTraitId: shapeId,
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(`${witness.typeId}#${witness.traitId}`),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
        {
          name: "describe",
          source: "default",
          definingTrait: "Shape",
          definingTraitId: shapeId,
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: none(),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
      ]);
    });

    it("flattens supertrait methods into one witness, each tagged with its defining trait", (): void => {
      const { result } = analyzeWithTokens(`
        trait Base { fn base(&self) -> i32; }
        trait Ext: Base { fn ext(&self) -> i32; }
        struct S { n: i32 }
        impl Base for S { fn base(&self) -> i32 { self.n } }
        impl Ext for S { fn ext(&self) -> i32 { self.n } }
        fn run<T: Ext>(x: T) {}
        fn main() { run(S { n: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      const witness = witnesses?.[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.methods).toEqual([
        {
          name: "ext",
          source: "impl",
          definingTrait: "Ext",
          definingTraitId: traitIdOf(result, "Ext"),
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(`${witness.typeId}#${witness.traitId}`),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
        {
          name: "base",
          source: "impl",
          definingTrait: "Base",
          definingTraitId: traitIdOf(result, "Base"),
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(
            `${witness.typeId}#${traitIdOf(result, "Base")}`,
          ),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
      ]);
    });

    it("records a diamond supertrait's shared ancestor method once in the witness", (): void => {
      const { result } = analyzeWithTokens(`
        trait A { fn a(&self) -> i32; }
        trait B: A { fn b(&self) -> i32; }
        trait C: A { fn c(&self) -> i32; }
        trait D: B + C {}
        struct S { n: i32 }
        impl A for S { fn a(&self) -> i32 { self.n } }
        impl B for S { fn b(&self) -> i32 { self.n } }
        impl C for S { fn c(&self) -> i32 { self.n } }
        impl D for S {}
        fn run<T: D>(x: T) {}
        fn main() { run(S { n: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      const witness = witnesses?.[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.methods.filter((m) => m.name === "a")).toEqual([
        {
          name: "a",
          source: "impl",
          definingTrait: "A",
          definingTraitId: traitIdOf(result, "A"),
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(
            `${witness.typeId}#${traitIdOf(result, "A")}`,
          ),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
      ]);
    });

    it("preserves a trait's own interleaved declaration order in the witness method list, not a required-then-default order", (): void => {
      const { result } = analyzeWithTokens(`
        trait Shape {
          fn describe(&self) -> str { "a shape" }
          fn draw(&self) -> str;
        }
        struct Point { x: i32, y: i32 }
        impl Shape for Point { fn draw(&self) -> str { "a" } }
        fn show<T: Shape>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      const witness = witnesses?.[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      const shapeId = traitIdOf(result, "Shape");
      expect(witness.methods).toEqual([
        {
          name: "describe",
          source: "default",
          definingTrait: "Shape",
          definingTraitId: shapeId,
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: none(),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
        {
          name: "draw",
          source: "impl",
          definingTrait: "Shape",
          definingTraitId: shapeId,
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(`${witness.typeId}#${witness.traitId}`),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
      ]);
    });

    it("does not record any witnesses for a call when only some of its bounds are satisfied", (): void => {
      const { result } = analyzeWithTokens(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        fn show<T: Draw + Describe>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Describe` is not satisfied",
      );
      expect(result.facts.witnesses.size).toBe(0);
    });

    it("records a forwarded witness when the bound is satisfied through an enclosing function's own abstract type parameter", (): void => {
      const { result } = analyzeWithTokens(`
        trait Draw { fn draw(&self) -> str; }
        fn inner<U: Draw>(x: U) {}
        fn outer<T: Draw>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        {
          kind: "Forwarded",
          traitName: "Draw",
          paramName: "T",
          typeArguments: [],
        },
      ]);
    });

    it("rejects forwarding a parameterized bound whose declared type argument doesn't match the request", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        fn inner<U: Convert<i32>>(x: U) {}
        fn outer<T: Convert<str>>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `T: Convert<i32>` is not satisfied",
      );
    });

    it("records a forwarded witness when a parameterized bound's declared type argument matches the request", (): void => {
      const { result } = analyzeWithTokens(`
        trait Convert<T> { fn convert(&self) -> T; }
        fn inner<U: Convert<i32>>(x: U) {}
        fn outer<T: Convert<i32>>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        {
          kind: "Forwarded",
          traitName: "Convert",
          paramName: "T",
          typeArguments: [{ kind: "PrimitiveI32Type" }],
        },
      ]);
    });
  });

  describe("witness parameters", (): void => {
    it("records one witness parameter per trait bound, in declaration order", (): void => {
      const result = diagnose(`
        trait A { fn a(&self) -> i32; }
        trait B { fn b(&self) -> i32; }
        fn f<T: A + B, U: A>(t: &T, u: &U) -> i32 { t.a() }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [params] = [...result.facts.witnessParams.values()];
      expect(params).toEqual([
        { name: "_witness_T_A", paramName: "T", traitName: "A" },
        { name: "_witness_T_B", paramName: "T", traitName: "B" },
        { name: "_witness_U_A", paramName: "U", traitName: "A" },
      ]);
    });

    it("records no witness parameters for a function with no bounded type parameter", (): void => {
      const result = diagnose(`
        fn id<T>(x: T) -> T { x }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(result.facts.witnessParams.size).toBe(0);
    });
  });

  describe("primitive trait bounds", (): void => {
    it("resolves a `T: PartialEq` bound satisfied by a primitive argument", (): void => {
      const result = diagnoseWithPrelude(`
        fn eq_check<T: PartialEq>(a: T, b: T) -> bool { a == b }
        fn main() { if eq_check(1, 2) { print(1); } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("records a synthesized `Primitive` witness for the satisfied `PartialEq` bound", (): void => {
      const result = diagnoseWithPrelude(`
        fn eq_check<T: PartialEq>(a: T, b: T) -> bool { a == b }
        fn main() { let ok = eq_check(1, 2); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        { kind: "Primitive", traitName: "PartialEq" },
      ]);
    });

    it.each([
      ["fn use_bool<T: PartialEq>(x: T) {} fn main() { use_bool(true); }"],
      ["fn use_char<T: PartialEq>(x: T) {} fn main() { use_char('c'); }"],
      ['fn use_str<T: PartialEq>(x: T) {} fn main() { use_str("s"); }'],
      ["fn use_f64<T: PartialEq>(x: T) {} fn main() { use_f64(1.5); }"],
    ])(
      "resolves a `PartialEq` bound for every equality-capable primitive (%s)",
      (source): void => {
        const result = diagnoseWithPrelude(source);
        expect(result.diagnostics).toEqual([]);
        const [witnesses] = [...result.facts.witnesses.values()];
        expect(witnesses).toEqual([
          { kind: "Primitive", traitName: "PartialEq" },
        ]);
      },
    );

    it("resolves a `T: Eq` bound for a non-float primitive and records an `Eq` witness", (): void => {
      const result = diagnoseWithPrelude(`
        fn total<T: Eq>(x: T) {}
        fn main() { total(1); total(true); total('c'); total("s"); }
      `);
      expect(result.diagnostics).toEqual([]);
      const all = [...result.facts.witnesses.values()].flat();
      expect(all).toEqual([
        { kind: "Primitive", traitName: "Eq" },
        { kind: "Primitive", traitName: "Eq" },
        { kind: "Primitive", traitName: "Eq" },
        { kind: "Primitive", traitName: "Eq" },
      ]);
    });

    it("rejects a `T: Eq` bound for a float argument, since a raw float is only `PartialEq`", (): void => {
      const result = diagnoseWithPrelude(`
        fn total<T: Eq>(x: T) {}
        fn main() { total(1.5); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });

    it("still resolves a `T: PartialEq` bound for a float argument", (): void => {
      const result = diagnoseWithPrelude(`
        fn cmp<T: PartialEq>(x: T) {}
        fn main() { cmp(1.5); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("records one `Primitive` witness per bound for a `T: PartialEq + Eq` parameter", (): void => {
      const result = diagnoseWithPrelude(`
        fn both<T: PartialEq + Eq>(x: T) {}
        fn main() { both(1); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        { kind: "Primitive", traitName: "PartialEq" },
        { kind: "Primitive", traitName: "Eq" },
      ]);
    });

    it("still rejects a `T: PartialEq` bound for a struct with no `PartialEq` impl", (): void => {
      const result = diagnoseWithPrelude(`
        struct P { x: i32 }
        fn eq_check<T: PartialEq>(x: T) {}
        fn main() { eq_check(P { x: 1 }); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });

    it("still rejects a `T: PartialEq` bound for a reference to a primitive", (): void => {
      const result = diagnoseWithPrelude(`
        fn eq_check<T: PartialEq>(x: T) {}
        fn main() { let n = 1; eq_check(&n); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });

    it("does not add a spurious trait-bound error when the argument name is undefined", (): void => {
      const result = diagnoseWithPrelude(`
        fn eq_check<T: PartialEq>(x: T) {}
        fn main() { eq_check(missing); }
      `);
      const codes = result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => d.code);
      expect(codes).not.toContain("HEDGE-TRAIT-002");
      expect(codes).toContain("HEDGE-NAME-001");
    });

    it("resolves a `T: PartialOrd` bound satisfied by a primitive argument", (): void => {
      const result = diagnoseWithPrelude(`
        fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
        fn main() { if less(1, 2) { print(1); } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("records a synthesized `Primitive` witness for the satisfied `PartialOrd` bound", (): void => {
      const result = diagnoseWithPrelude(`
        fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
        fn main() { let ok = less(1, 2); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        { kind: "Primitive", traitName: "PartialOrd" },
      ]);
    });

    it.each([
      "fn use_char<T: PartialOrd>(x: T) {} fn main() { use_char('c'); }",
      "fn use_f64<T: PartialOrd>(x: T) {} fn main() { use_f64(1.5); }",
      "fn use_i32<T: PartialOrd>(x: T) {} fn main() { use_i32(1); }",
    ])(
      "resolves a `PartialOrd` bound for every ordering-capable primitive (%s)",
      (source): void => {
        const result = diagnoseWithPrelude(source);
        expect(result.diagnostics).toEqual([]);
        const [witnesses] = [...result.facts.witnesses.values()];
        expect(witnesses).toEqual([
          { kind: "Primitive", traitName: "PartialOrd" },
        ]);
      },
    );

    it("resolves a `T: Ord` bound for a non-float ordering-capable primitive and records an `Ord` witness", (): void => {
      const result = diagnoseWithPrelude(`
        fn total<T: Ord>(x: T) {}
        fn main() { total(1); total('c'); }
      `);
      expect(result.diagnostics).toEqual([]);
      const all = [...result.facts.witnesses.values()].flat();
      expect(all).toEqual([
        { kind: "Primitive", traitName: "Ord" },
        { kind: "Primitive", traitName: "Ord" },
      ]);
    });

    it("rejects a `T: Ord` bound for a float argument, since a raw float is only `PartialOrd`", (): void => {
      const result = diagnoseWithPrelude(`
        fn total<T: Ord>(x: T) {}
        fn main() { total(1.5); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });

    it("still resolves a `T: PartialOrd` bound for a float argument", (): void => {
      const result = diagnoseWithPrelude(`
        fn less<T: PartialOrd>(x: T) {}
        fn main() { less(1.5); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it.each([
      "fn less<T: PartialOrd>(x: T) {} fn main() { less(true); }",
      'fn less<T: PartialOrd>(x: T) {} fn main() { less("s"); }',
    ])(
      "rejects a `T: PartialOrd` bound for `bool`/`str`, neither of which is ordering-capable (%s)",
      (source): void => {
        const result = diagnoseWithPrelude(source);
        const errors = result.diagnostics.filter((d) => d.severity === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
      },
    );

    it("still rejects a `T: PartialOrd` bound for a struct with no `PartialOrd` impl", (): void => {
      const result = diagnoseWithPrelude(`
        struct P { x: i32 }
        fn less<T: PartialOrd>(x: T) {}
        fn main() { less(P { x: 1 }); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });
  });

  describe("method-call targets", (): void => {
    it("records an inherent method call's resolved type and method, and no trait", (): void => {
      const result = diagnose(`
        struct Point { x: i32 }
        impl Point { fn get(&self) -> i32 { self.x } }
        fn main() { let p = Point { x: 1 }; print(p.get()); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [target] = [...result.facts.methodTargets.values()];
      assert(target?.kind === "free", "expected a free method target");
      expect(target).toMatchObject({
        typeName: "Point",
        traitName: none(),
        methodName: "get",
      });
      expect(target.typeId).toContain("Point");
    });

    it("records the trait for a trait-impl method call", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        struct Point { x: i32 }
        impl Draw for Point { fn draw(&self) -> i32 { self.x } }
        fn main() { let p = Point { x: 1 }; print(p.draw()); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [target] = [...result.facts.methodTargets.values()];
      expect(target).toMatchObject({
        typeName: "Point",
        traitName: some("Draw"),
        methodName: "draw",
      });
    });

    it("records a `PartialEq`-dispatched `==` against the operator token", (): void => {
      const { program, tokens } = assembleProgram(`
        struct P { x: i32 }
        impl PartialEq for P { fn eq(&self, other: &Self) -> bool { true } }
        fn main() {
          let a = P { x: 1 };
          let b = P { x: 2 };
          if a == b { print(1); }
        }
      `);
      assert(isSome(program), "Parse failed");
      const result = analyze(program.value, tokens);
      expect(result.diagnostics).toEqual([]);
      const entry = [...result.facts.methodTargets.entries()].find(
        ([tokenId]) => !isPreludeToken(tokens, tokenId),
      );
      assert(entry !== undefined, "expected one method target");
      const [tokenId, target] = entry;
      expect(tokens[tokenId]?.kind).toBe("eq_eq");
      expect(target).toMatchObject({
        typeName: "P",
        traitName: some("PartialEq"),
        methodName: "eq",
      });
    });

    it("records a witness target for a method call on a bound generic parameter", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        fn run<T: Draw>(t: &T) -> i32 { t.draw() }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [target] = [...result.facts.methodTargets.values()];
      expect(target).toEqual({
        kind: "witness",
        witnessName: "_witness_T_Draw",
        methodName: "draw",
      });
    });

    it("records no target for a method call on an unbounded generic parameter", (): void => {
      const result = diagnose(`
        fn run<T>(t: &T) { }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(result.facts.methodTargets.size).toBe(0);
    });

    it("records an impl-level bound's witness when the bound parameter is nested inside the impl target's own type argument", (): void => {
      const result = diagnoseWithPrelude(`
        trait Marker { fn mark(&self) -> i32; }
        struct Num { v: i32 }
        impl Marker for Num { fn mark(&self) -> i32 { self.v } }
        struct Wrapper<T> { value: T }
        struct Outer<T> { inner: T }
        impl<T: Marker> Outer<Wrapper<T>> {
          fn touch(&self) -> i32 { 0 }
        }
        fn main() {
          let o = Outer { inner: Wrapper { value: Num { v: 1 } } };
          let x = o.touch();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.methodCallWitnesses.values()];
      assert(
        witnesses !== undefined,
        "expected a recorded method-call witness",
      );
      expect(witnesses).toHaveLength(1);
      const witness = witnesses[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.traitName).toBe("Marker");
      expect(witness.typeName).toBe("Num");
    });

    it("records an impl-level bound's witness when the bound parameter is nested inside the impl target's own fixed-size array argument", (): void => {
      const result = diagnoseWithPrelude(`
        trait Marker { fn mark(&self) -> i32; }
        struct Num { v: i32 }
        impl Marker for Num { fn mark(&self) -> i32 { self.v } }
        struct Outer<U> { inner: U }
        impl<T: Marker> Outer<[T; 1]> {
          fn touch(&self) -> i32 { 0 }
        }
        fn main() {
          let o = Outer { inner: [Num { v: 1 }] };
          let x = o.touch();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.methodCallWitnesses.values()];
      assert(
        witnesses !== undefined,
        "expected a recorded method-call witness",
      );
      expect(witnesses).toHaveLength(1);
      const witness = witnesses[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.traitName).toBe("Marker");
      expect(witness.typeName).toBe("Num");
    });

    it("does not conflate a trait impl's own bound with a shadowing method-level bound of the same parameter name", (): void => {
      const result = diagnoseWithPrelude(`
        trait Marker { fn mark(&self) -> i32; }
        struct X { v: i32 }
        impl Marker for X { fn mark(&self) -> i32 { self.v } }
        trait Printable { fn label(&self) -> i32; }
        struct Y { v: i32 }
        impl Printable for Y { fn label(&self) -> i32 { self.v } }

        trait Greet { fn f<T: Printable>(&self, x: T) -> i32; }
        struct Wrapper<T> { value: T }
        impl<T: Marker> Greet for Wrapper<T> {
          fn f<T: Printable>(&self, x: T) -> i32 { x.label() }
        }
        fn main() {
          let w = Wrapper { value: X { v: 1 } };
          w.f(Y { v: 2 });
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.methodCallWitnesses.values()];
      assert(
        witnesses !== undefined,
        "expected a recorded method-call witness",
      );
      expect(witnesses).toHaveLength(1);
      const witness = witnesses[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.traitName).toBe("Printable");
      expect(witness.typeName).toBe("Y");
    });

    it("instantiates a method-level bound's own trait argument from the abstract receiver's own bound type argument", (): void => {
      const result = diagnoseWithPrelude(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct X { v: i32 }
        impl Convert<i32> for X { fn convert(&self) -> i32 { self.v } }
        trait Factory<T> {
          fn make<U: Convert<T>>(&self, u: U) -> T;
        }
        fn use_factory<R: Factory<i32>>(r: &R, x: X) -> i32 {
          r.make(x)
        }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.methodCallWitnesses.values()];
      assert(
        witnesses !== undefined,
        "expected a recorded method-call witness",
      );
      expect(witnesses).toHaveLength(1);
      const witness = witnesses[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.traitName).toBe("Convert");
      expect(witness.typeName).toBe("X");
    });
  });

  describe("nested impl registration and visibility", (): void => {
    it("resolves a generic call against an impl declared inside another function's body", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn draw_all<T: Draw>(x: T) {}
        fn helper() {
          impl Draw for Point { fn draw(&self) -> str { "a" } }
          draw_all(Point { x: 0, y: 0 });
        }
        fn main() { draw_all(Point { x: 0, y: 0 }); }
      `);
      // The impl targets Point, a top-level struct, so it also trips the
      // visibility lint below - expected here, not a resolution failure.
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Draw` for `Point` takes effect everywhere in the program, not just this scope",
      );
    });

    it("does not warn on a top-level impl", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("warns on an impl declared inside a function that targets a top-level struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn helper() {
          impl Draw for Point { fn draw(&self) -> str { "a" } }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Draw` for `Point` takes effect everywhere in the program, not just this scope",
      );
    });

    it("warns on a nested blanket impl regardless of its target", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        fn helper() {
          impl<T: A> B for T { fn f(&self) -> str { "a" } }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "blanket impl of trait `B` takes effect everywhere in the program, not just this scope",
      );
    });

    it("does not warn when both the struct and its impl are declared inside the same function", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn helper() {
          struct Point { x: i32, y: i32 }
          impl Draw for Point { fn draw(&self) -> str { "a" } }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("warns on an impl nested inside an if-branch that targets a top-level struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn helper(cond: bool) {
          if cond {
            impl Draw for Point { fn draw(&self) -> str { "a" } }
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Draw` for `Point` takes effect everywhere in the program, not just this scope",
      );
    });
  });

  describe("cyclic blanket bounds", (): void => {
    it("does not overflow the stack when a blanket impl's own bound is the same trait it implements", (): void => {
      const result = diagnose(`
        trait A {}
        impl<T: A> A for T {}
        struct Point { x: i32, y: i32 }
        fn needs_a<U: A>(x: U) {}
        fn main() { needs_a(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: A` is not satisfied",
      );
    });

    it("does not overflow the stack on a longer blanket-bound cycle", (): void => {
      const result = diagnose(`
        trait A {}
        trait B {}
        impl<T: B> A for T {}
        impl<T: A> B for T {}
        struct Point { x: i32, y: i32 }
        fn needs_a<U: A>(x: U) {}
        fn main() { needs_a(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: A` is not satisfied",
      );
    });
  });

  describe("impl target and trait identity under shadowing", (): void => {
    it("does not report a false coherence conflict between impls of two shadowed same-named local structs", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { a: i32 }
        impl Draw for P { fn draw(&self) -> str { "outer" } }
        fn main() {
          struct P { b: i32 }
          impl Draw for P { fn draw(&self) -> str { "inner" } }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(result.diagnostics[0]?.code).toBe("HEDGE-LINT-004");
    });

    it("resolves a shadowed local struct's own impl without leaking onto an outer same-named struct lacking one", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { a: i32 }
        fn outer() {
          struct P { b: i32 }
          impl Draw for P { fn draw(&self) -> str { "inner" } }
        }
        fn needs_draw<T: Draw>(x: T) {}
        fn caller() { needs_draw(P { a: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-LINT-004");
      expect(messageOf(result.diagnostics[1])).toBe(
        "the trait bound `P: Draw` is not satisfied",
      );
    });

    it("warns about the struct shadowing but not the impl visibility lint, for a nested impl targeting a nested shadowed struct with no impl-carrying top-level namesake", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { a: i32 }
        fn main() {
          struct P { b: i32 }
          impl Draw for P { fn draw(&self) -> str { "inner" } }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-LINT-004");
    });
  });

  describe("impl trait reference validation", (): void => {
    it("rejects an impl whose trait reference names an undeclared trait", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl Missing for P {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("does not let a generic call resolve against an impl of an undeclared trait", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl Missing for P {}
        trait Missing2 {}
        fn needs<T: Missing2>(x: T) {}
        fn main() { needs(P { x: 0 }); }
      `);
      expect(result.diagnostics.map((d) => messageOf(d))).toContain(
        "cannot find trait `Missing` in this scope",
      );
      expect(result.diagnostics.map((d) => messageOf(d))).toContain(
        "the trait bound `P: Missing2` is not satisfied",
      );
    });

    it("rejects a blanket impl bound naming an undeclared trait", (): void => {
      const result = diagnose(`
        trait B { fn f(&self) -> str; }
        impl<T: Missing> B for T { fn f(&self) -> str { "a" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("rejects a trait's own supertrait naming an undeclared trait", (): void => {
      const result = diagnose(`
        trait B: Missing {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("resolves a trait's own supertrait declared later in the same scope, without a false undeclared-trait error", (): void => {
      const result = diagnose(`
        trait A: B {}
        trait B {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an ordinary generic function's inline bound naming an undeclared trait", (): void => {
      const result = diagnose(`
        fn f<T: Missing>(x: T) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("rejects a generic function's bound naming a trait declared in an unrelated, inaccessible nested scope", (): void => {
      const result = diagnose(`
        fn outer() {
          trait Local { fn mark(&self) -> i32; }
        }
        fn f<T: Local>(t: &T) -> i32 { 0 }
        fn main() { print(0); }
      `);
      expect(result.diagnostics.map((d) => messageOf(d))).toContain(
        "cannot find trait `Local` in this scope",
      );
    });

    it("rejects a generic bound supplying more type arguments than the trait declares", (): void => {
      const result = diagnose(`
        trait Convert<U> { fn convert(&self) -> U; }
        fn f<T: Convert<i32, str>>(t: T) {}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Convert` declares 1 generic parameter(s), but 2 were supplied",
      );
    });

    it("rejects an impl's own trait reference supplying more type arguments than the trait declares", (): void => {
      const result = diagnose(`
        trait Convert<U> { fn convert(&self) -> U; }
        struct P { x: i32 }
        impl Convert<i32, str> for P { fn convert(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Convert` declares 1 generic parameter(s), but 2 were supplied",
      );
    });

    it("accepts a trait reference omitting a trailing generic parameter that has a default", (): void => {
      const result = diagnose(`
        trait Thing<T = i32> { fn get(&self) -> T; }
        struct P { x: i32 }
        impl Thing for P { fn get(&self) -> i32 { self.x } }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("satisfies a bound requesting a trait's default instantiation against an impl that omitted the trait argument", (): void => {
      const result = diagnose(`
        trait Thing<T = i32> { fn get(&self) -> T; }
        struct P { x: i32 }
        impl Thing for P { fn get(&self) -> i32 { self.x } }
        fn use_thing<U: Thing<i32>>(u: U) -> i32 { u.get() }
        fn main() { print(use_thing(P { x: 7 })); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes a declared bound's own defaulted trait argument into a method called through it", (): void => {
      const result = diagnose(`
        trait Thing<T = i32> { fn get(&self) -> T; }
        struct Q { v: i32 }
        impl Thing<i32> for Q { fn get(&self) -> i32 { self.v } }
        fn f<U: Thing>(u: U) -> i32 { u.get() }
        fn main() { print(f(Q { v: 7 })); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a declared bound's own defaulted trait argument when the receiver only implements a different instantiation", (): void => {
      const result = diagnose(`
        trait Thing<T = i32> { fn get(&self) -> T; }
        struct Q { v: str }
        impl Thing<str> for Q { fn get(&self) -> str { self.v } }
        fn f<U: Thing>(u: U) {}
        fn main() { f(Q { v: "x" }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Q: Thing<i32>` is not satisfied",
      );
    });

    it("reports an impl's own generic bound arity mismatch exactly once, not once per pass that resolves it", (): void => {
      const result = diagnose(`
        trait Convert<U> { fn convert(&self) -> U; }
        struct Wrapper<T> { value: T }
        impl<T: Convert<i32, str>> Wrapper<T> { fn touch(&self) {} }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Convert` declares 1 generic parameter(s), but 2 were supplied",
      );
    });

    it("rejects an ordinary generic function's where-clause bound naming an undeclared trait", (): void => {
      const result = diagnose(`
        fn f<T>(x: T) where T: Missing {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("rejects a bound's own type argument naming an unknown type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        fn f<T: Convert<Missing>>(x: T) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `Missing` in this scope",
      );
    });

    it("resolves a bound's own type argument naming a sibling generic parameter", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        fn f<T: Convert<U>, U>(x: T) {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an impl bound's own type argument naming an unknown type", (): void => {
      const result = diagnose(`
        trait Marker {}
        trait Convert<T> { fn convert(&self) -> T; }
        impl<T: Convert<Missing>> Marker for T {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `Missing` in this scope",
      );
    });

    it("resolves an impl bound's own type argument naming a sibling generic parameter", (): void => {
      const result = diagnose(`
        trait Marker {}
        trait Convert<T> { fn convert(&self) -> T; }
        impl<T: Convert<U>, U> Marker for T {}
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("duplicate trait declarations", (): void => {
    it("rejects two top-level traits declared with the same name", (): void => {
      const result = diagnose(`
        trait Draw {}
        trait Draw {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is defined more than once",
      );
    });

    it("rejects three top-level traits declared with the same name, once per duplicate", (): void => {
      const result = diagnose(`
        trait Draw {}
        trait Draw {}
        trait Draw {}
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is defined more than once",
      );
      expect(messageOf(result.diagnostics[1])).toBe(
        "trait `Draw` is defined more than once",
      );
    });

    it("rejects two same-named traits declared inside the same function body", (): void => {
      const result = diagnose(`
        fn f() {
          trait Draw {}
          trait Draw {}
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is defined more than once",
      );
    });

    it("lets a block-local trait shadow an outer trait of the same name without a duplicate-definition error", (): void => {
      const result = diagnose(`
        trait Draw {}
        fn f() {
          trait Draw {}
        }
      `);
      expect(
        result.diagnostics.filter(
          (d) => messageOf(d) === "trait `Draw` is defined more than once",
        ),
      ).toHaveLength(0);
    });

    it("does not let a block-local non-object-safe trait taint an outer same-named dyn Trait", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        fn outer(x: dyn Draw) {
          trait Draw { fn combine(&self, other: Self); }
          let z = 1;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a dyn of the inner non-object-safe trait while the outer stays fine", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        fn outer() {
          trait Draw { fn combine(&self, other: Self); }
          fn inner(x: dyn Draw) {}
          let z = 1;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-TRAIT-008");
    });

    it("treats a dyn of a shadowing inner trait as a different type from the outer one", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        fn f(x: dyn Draw) {
          trait Draw { fn draw(&self) -> i32; }
          let y: dyn Draw = x;
          let z = 1;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-TYPE-001");
      expect(messageOf(result.diagnostics[0])).toBe(
        "type mismatch: explicit annotation does not match initializer type",
      );
    });

    it("does not satisfy an outer trait's bound with an impl of a shadowing inner trait", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Circle {}
        fn wants_draw<T: Draw>(x: T) {}
        fn outer() {
          trait Draw { fn paint(&self); }
          impl Draw for Circle { fn paint(&self) {} }
          wants_draw(Circle {});
        }
      `);
      // The impl is of the inner `Draw`; `wants_draw`'s bound is the outer
      // `Draw`, which `Circle` does not implement. The impl visibility lint
      // fires alongside it.
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-LINT-003");
      expect(result.diagnostics[1]?.code).toBe("HEDGE-TRAIT-002");
      expect(messageOf(result.diagnostics[1])).toBe(
        "the trait bound `Circle: Draw` is not satisfied",
      );
    });
  });
});

describe("std prelude traits", (): void => {
  it("registers Clone, PartialEq, Eq, PartialOrd, Ord, Default, Drop, Neg, Not, the ten Assign traits, and the ten arithmetic/bitwise/shift traits ahead of user code", (): void => {
    const result = diagnoseWithPrelude("fn main() {}");
    expect(result.diagnostics).toEqual([]);
    const traitNames = result.program.items
      .filter((item) => item.kind === "Trait")
      .map((item) => item.name);
    expect(traitNames).toEqual([
      "Clone",
      "PartialEq",
      "Eq",
      "PartialOrd",
      "Ord",
      "Default",
      "Drop",
      "Neg",
      "Not",
      "AddAssign",
      "SubAssign",
      "MulAssign",
      "DivAssign",
      "RemAssign",
      "BitAndAssign",
      "BitOrAssign",
      "BitXorAssign",
      "ShlAssign",
      "ShrAssign",
      "Add",
      "Sub",
      "Mul",
      "Div",
      "Rem",
      "BitAnd",
      "BitOr",
      "BitXor",
      "Shl",
      "Shr",
    ]);
  });

  it("resolves a complete `impl Clone for X` against the prelude declaration", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Clone for Counter { fn clone(&self) -> Self { Counter { n: 0 } } }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a complete `impl Default for X` against the prelude declaration", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Default for Counter { fn default() -> Counter { Counter { n: 0 } } }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a complete `impl Drop for X` against the prelude declaration", (): void => {
    const result = diagnoseWithPrelude(`
      struct Handle { fd: i32 }
      impl Drop for Handle { fn drop(&mut self) {} }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `impl Eq for X` when `impl PartialEq for X` is also present", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl PartialEq for Counter { fn eq(&self, other: &Self) -> bool { true } }
      impl Eq for Counter {}
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `impl Clone for X` with no `clone` method, naming the method", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Clone for Counter {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-TRAIT-003");
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Clone` for `Counter` is missing method `clone`",
    );
  });

  it("rejects `impl Default for X` with no `default` method", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Default for Counter {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Default` for `Counter` is missing method `default`",
    );
  });

  it("rejects `impl Drop for X` with no `drop` method", (): void => {
    const result = diagnoseWithPrelude(`
      struct Handle { fd: i32 }
      impl Drop for Handle {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Drop` for `Handle` is missing method `drop`",
    );
  });

  it("rejects `impl Eq for X` when `PartialEq` is not implemented for X", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Eq for Counter {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-TRAIT-002");
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `Counter: PartialEq` is not satisfied",
    );
  });

  it("rejects two `impl Clone for X` as a coherence conflict", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Clone for Counter { fn clone(&self) -> Self { Counter { n: 0 } } }
      impl Clone for Counter { fn clone(&self) -> Self { Counter { n: 1 } } }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-TRAIT-001");
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Clone` is already implemented for type `Counter`",
    );
  });

  it("reports a user trait colliding with a prelude trait as a duplicate", (): void => {
    const result = diagnoseWithPrelude(`
      trait Clone {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Clone` is defined more than once",
    );
  });
});

describe("== / != resolving through a PartialEq/Eq impl", (): void => {
  it("accepts `==` on a struct with a hand-written `impl PartialEq`, typing the result `bool`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
  });

  it("accepts `==` on an enum with a hand-written `impl PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      enum Dir { N, S }
      impl PartialEq for Dir { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Dir::N;
        let b = Dir::S;
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
  });

  it("accepts `!=` on a struct with a hand-written `impl PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a != b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
  });

  it("accepts `==` with only `impl PartialEq` present and no `impl Eq`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 1 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `==` on a generic parameter bound by `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      fn same<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `==` on a generic parameter bound by `Eq`, via the `Eq: PartialEq` supertrait", (): void => {
    const result = diagnoseWithPrelude(`
      fn same<T: Eq>(a: T, b: T) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `*self == *other` in a trait default body when the trait's supertrait chain implies `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      trait Same: PartialEq {
        fn same_as(&self, other: &Self) -> bool { *self == *other }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects `*self == *other` in a trait default body when the trait does not imply `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      trait Plain {
        fn same_as(&self, other: &Self) -> bool { *self == *other }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("still rejects `==` on a struct with no `PartialEq` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("still rejects `!=` on a struct with no `PartialEq` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a != b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("still rejects `==` on an unbounded generic parameter", (): void => {
    const result = diagnoseWithPrelude(`
      fn same<T>(a: T, b: T) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("reports differently-typed struct operands as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct A { x: i32 }
      struct B { y: i32 }
      impl PartialEq for A { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialEq for B { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = A { x: 1 };
        let b = B { y: 2 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "comparison operands must have the same type",
    );
  });

  it("does not extend the fallback to ordering: `<` on a struct with `impl PartialEq` is still rejected", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a < b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("leaves primitive equality unaffected", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = 1 == 2;
        let b = true == false;
        let c = 'x' == 'y';
        let d = 1.5 == 2.5;
        let e = "s" == "t";
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("emits exactly one diagnostic for a rejected struct `==` used downstream", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
        let d = c;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("accepts `==` on `&Point` operands when `Point` implements `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn eq_refs(a: &Point, b: &Point) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `==` on `&mut Point` operands when `Point` implements `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn eq_refs(a: &mut Point, b: &mut Point) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports `&Point == Point` as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn cmp(a: &Point) -> bool {
        let b = Point { x: 1 };
        a == b
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "comparison operands must have the same type",
    );
  });

  it("still rejects `==` on `&Point` operands when `Point` has no `PartialEq` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn eq_refs(a: &Point, b: &Point) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("accepts a struct `==` as an `if` condition", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        if a == b { let done = true; }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `==` on a struct whose only `PartialEq` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        trait PartialEq {}
        impl PartialEq for Point {}
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `PartialEq` `==` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(messageOf(errors[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("accepts `==` on a struct with a top-level `impl PartialEq` even when a block-local `PartialEq` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        trait PartialEq {}
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("ordering operators resolving through a PartialOrd/Ord impl", (): void => {
  it.each(["<", ">", "<=", ">="])(
    "accepts `%s` on a struct with a hand-written `impl PartialOrd`, typing the result `bool`",
    (operator) => {
      const result = diagnoseWithPrelude(`
        struct Point { x: i32 }
        impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
        impl PartialOrd for Point {
          fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
        }
        fn main() {
          let a = Point { x: 1 };
          let b = Point { x: 2 };
          let c = a ${operator} b;
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
    },
  );

  it.each(["<", ">", "<=", ">="])(
    "accepts `%s` on an enum with a hand-written `impl PartialOrd`",
    (operator) => {
      const result = diagnoseWithPrelude(`
        enum Dir { N, S }
        impl PartialEq for Dir { fn eq(&self, other: &Self) -> bool { true } }
        impl PartialOrd for Dir {
          fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Equal }
        }
        fn main() {
          let a = Dir::N;
          let b = Dir::S;
          let c = a ${operator} b;
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
    },
  );

  it.each(["<", ">", "<=", ">="])(
    "still rejects `%s` on a struct with no `PartialOrd` impl",
    (operator) => {
      const result = diagnoseWithPrelude(`
        struct Point { x: i32 }
        fn main() {
          let a = Point { x: 1 };
          let b = Point { x: 2 };
          let c = a ${operator} b;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "type does not support ordering comparison",
      );
    },
  );

  it("still rejects `<` on a struct with only `impl PartialEq` (not `PartialOrd`)", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a < b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("accepts `<` on a generic parameter bound by `PartialOrd`", (): void => {
    const result = diagnoseWithPrelude(`
      fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `<` on a generic parameter bound by `Ord`, via the `Ord: PartialOrd` supertrait", (): void => {
    const result = diagnoseWithPrelude(`
      fn less<T: Ord>(a: T, b: T) -> bool { a < b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects `<` on an unbounded generic parameter", (): void => {
    const result = diagnoseWithPrelude(`
      fn less<T>(a: T, b: T) -> bool { a < b }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("accepts `<` on `&Point` operands when `Point` implements `PartialOrd`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for Point {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn less_refs(a: &Point, b: &Point) -> bool { a < b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports differently-typed struct operands under `<` as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct A { x: i32 }
      struct B { y: i32 }
      impl PartialEq for A { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for A {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      impl PartialEq for B { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for B {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn main() {
        let a = A { x: 1 };
        let b = B { y: 2 };
        let c = a < b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "comparison operands must have the same type",
    );
  });

  it("rejects `impl Ord for X` with no `impl PartialOrd for X`, resolving one of Ord's supertraits from the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl PartialEq for Counter { fn eq(&self, other: &Self) -> bool { true } }
      impl Eq for Counter {}
      impl Ord for Counter { fn cmp(&self, other: &Self) -> Ordering { Ordering::Equal } }
      fn main() {
        let c = Counter { n: 0 };
        print(c.n);
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    expect(messageOf(errors[0])).toBe(
      "the trait bound `Counter: PartialOrd` is not satisfied",
    );
  });

  it("rejects `impl Ord for X` with no `impl Eq for X`, resolving Ord's other supertrait from the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl PartialEq for Counter { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for Counter {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Equal }
      }
      impl Ord for Counter { fn cmp(&self, other: &Self) -> Ordering { Ordering::Equal } }
      fn main() {
        let c = Counter { n: 0 };
        print(c.n);
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    expect(messageOf(errors[0])).toBe(
      "the trait bound `Counter: Eq` is not satisfied",
    );
  });

  it("rejects `impl Ord for X` that omits the required `cmp` method, even with both supertraits satisfied", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl PartialEq for Counter { fn eq(&self, other: &Self) -> bool { true } }
      impl Eq for Counter {}
      impl PartialOrd for Counter {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Equal }
      }
      impl Ord for Counter {}
      fn main() {
        let c = Counter { n: 0 };
        print(c.n);
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TRAIT-003");
  });

  it("leaves primitive and reference ordering unaffected", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = 1 < 2;
        let b = 1.5 > 2.5;
        let c = 'x' <= 'y';
        let d = 1 >= 2;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `<` on `&i32` operands through the same primitive `PartialOrd` fallback `&i32 == &i32` already uses", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = 1;
        let b = 2;
        let c = &a < &b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects `<` on `&bool` operands, since `bool` has no native ordering and no `PartialOrd` impl", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = true;
        let b = false;
        let c = &a < &b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("records a `PartialOrd`-dispatched `<` against the operator token", (): void => {
    const { program, tokens } = assembleProgram(`
      struct P { x: i32 }
      impl PartialEq for P { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for P {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn main() {
        let a = P { x: 1 };
        let b = P { x: 2 };
        if a < b { print(1); }
      }
    `);
    assert(isSome(program), "Parse failed");
    const result = analyze(program.value, tokens);
    expect(result.diagnostics).toEqual([]);
    const entry = [...result.facts.methodTargets.entries()].find(
      ([tokenId]) => !isPreludeToken(tokens, tokenId),
    );
    assert(entry !== undefined, "expected one method target");
    const [tokenId, target] = entry;
    expect(tokens[tokenId]?.kind).toBe("lt");
    expect(target).toMatchObject({
      typeName: "P",
      traitName: some("PartialOrd"),
      methodName: "partial_cmp",
    });
  });

  it("records a witness target for `<` on a generic parameter bound by `PartialOrd`", (): void => {
    const { program, tokens } = assembleProgram(`
      fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
      fn main() { print(0); }
    `);
    assert(isSome(program), "Parse failed");
    const result = analyze(program.value, tokens);
    expect(result.diagnostics).toEqual([]);
    const [target] = [...result.facts.methodTargets.entries()]
      .filter(([tokenId]) => !isPreludeToken(tokens, tokenId))
      .map(([, found]) => found);
    expect(target).toEqual({
      kind: "witness",
      witnessName: "_witness_T_PartialOrd",
      methodName: "partial_cmp",
    });
  });

  it("accepts `<` on a type whose `PartialOrd` comes only from a blanket impl, dispatching to the trait-scoped blanket free function", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      impl<T: Marker> PartialOrd for T {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn main() {
        let a = W { n: 1 };
        let b = W { n: 2 };
        if a < b { print(0); }
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(
      [...result.facts.methodTargets.values()].filter(
        (target) => target.kind === "free" && target.emitKind === "blanket",
      ),
    ).toEqual([expect.objectContaining({ kind: "free", emitKind: "blanket" })]);
  });
});

describe("unary `-` / `!` resolving through a Neg/Not impl", (): void => {
  it("accepts `-` on a struct with a hand-written `impl Neg`, typing the result `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn main() {
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "q").kind).toBe("StructType");
  });

  it("accepts `-` on an enum with a hand-written `impl Neg`", (): void => {
    const result = diagnoseWithPrelude(`
      enum Sign { Pos, Neg }
      impl Neg for Sign {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn main() {
        let s = Sign::Pos;
        let t = -s;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "t").kind).toBe("EnumType");
  });

  it("accepts `!` on a struct with a hand-written `impl Not`, typing the result `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Flag { on: bool }
      impl Not for Flag {
        type Output = Self;
        fn not(self) -> Self::Output { self }
      }
      fn main() {
        let f = Flag { on: true };
        let g = !f;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "g").kind).toBe("StructType");
  });

  it("accepts `-` on a generic parameter bound by `Neg`", (): void => {
    const result = diagnoseWithPrelude(`
      fn negate<T: Neg>(x: T) -> T { -x }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `!` on a generic parameter bound by `Not`", (): void => {
    const result = diagnoseWithPrelude(`
      fn invert<T: Not>(x: T) -> T { !x }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `-` on a `&Point` operand when `Point` implements `Neg`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn negate(a: &Point) -> Point { -a }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects `-` on a struct with no `Neg` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `Point: Neg` is not satisfied",
    );
  });

  it("still rejects `!` on a struct with no `Not` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let p = Point { x: 1 };
        let q = !p;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "`!` requires `bool` or an integer, found `Point`",
    );
  });

  it("rejects a `Neg` impl that omits the required `Output` associated type", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point { fn neg(self) -> Point { self } }
      fn main() {
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Neg` for `Point` is missing associated type `Output`",
    );
  });

  it("rejects a `Neg` impl whose `Output` is not `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = bool;
        fn neg(self) -> Self::Output { true }
      }
      fn main() {
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "associated type `Output` on this `Neg` impl must resolve to `Self`; a different `Output` is not supported yet",
    );
  });

  it("rejects a `Not` impl whose `Output` is not `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Flag { on: bool }
      impl Not for Flag {
        type Output = i32;
        fn not(self) -> Self::Output { 0 }
      }
      fn main() {
        let f = Flag { on: true };
        let g = !f;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "associated type `Output` on this `Not` impl must resolve to `Self`; a different `Output` is not supported yet",
    );
  });

  it("rejects `-` on a struct whose only `Neg` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        trait Neg {}
        impl Neg for Point {}
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `Neg` `-` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(messageOf(errors[0])).toBe(
      "the trait bound `Point: Neg` is not satisfied",
    );
  });

  it("accepts `-` on a struct with a top-level `impl Neg` even when a block-local `Neg` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn main() {
        trait Neg {}
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `!` on a struct whose only `Not` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        trait Not {}
        impl Not for Point {}
        let p = Point { x: 1 };
        let q = !p;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `Not` `!` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(messageOf(errors[0])).toBe(
      "`!` requires `bool` or an integer, found `Point`",
    );
  });

  it("accepts `!` on a struct with a top-level `impl Not` even when a block-local `Not` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Not for Point {
        type Output = Self;
        fn not(self) -> Self::Output { self }
      }
      fn main() {
        trait Not {}
        let p = Point { x: 1 };
        let q = !p;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("compound-assignment operators resolving through an Assign-family impl", (): void => {
  it.each([
    ["+=", "AddAssign", "add_assign"],
    ["-=", "SubAssign", "sub_assign"],
    ["*=", "MulAssign", "mul_assign"],
    ["/=", "DivAssign", "div_assign"],
    ["%=", "RemAssign", "rem_assign"],
    ["&=", "BitAndAssign", "bitand_assign"],
    ["|=", "BitOrAssign", "bitor_assign"],
    ["^=", "BitXorAssign", "bitxor_assign"],
    ["<<=", "ShlAssign", "shl_assign"],
    [">>=", "ShrAssign", "shr_assign"],
  ])(
    "accepts `a %s b` on a struct with a hand-written `impl %s`",
    (op, trait, method): void => {
      const result = diagnoseWithPrelude(`
        struct V { x: i32 }
        impl ${trait} for V {
          fn ${method}(&mut self, rhs: Self) {}
        }
        fn main() {
          let mut a = V { x: 1 };
          let b = V { x: 2 };
          a ${op} b;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it("accepts `a += b` on an enum with a hand-written `impl AddAssign`", (): void => {
    const result = diagnoseWithPrelude(`
      enum Counter { Zero, One }
      impl AddAssign for Counter {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let mut a = Counter::Zero;
        let b = Counter::One;
        a += b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `a += b` on a generic parameter bound by `AddAssign`", (): void => {
    const result = diagnoseWithPrelude(`
      fn add_into<T: AddAssign>(mut a: T, b: T) { a += b; }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `v += true` where `v: V` has a valid `AddAssign` impl but `true` does not match `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl AddAssign for V {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let mut v = V { x: 1 };
        v += true;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 1 to method `add_assign` type mismatch: expected `V`, found `bool`",
    );
  });

  it("rejects `a += b` on a struct with an `Add` impl but no `AddAssign` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add for V {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `V: AddAssign` is not satisfied",
    );
  });

  it("rejects an `AddAssign` impl declaring a non-`Self` `Rhs` type argument", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl AddAssign<bool> for V {
        fn add_assign(&mut self, rhs: bool) {}
      }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the `Rhs` type argument on this `AddAssign` impl must be `Self`; a different `Rhs` is not supported yet",
    );
  });

  it("rejects `a += b` on a struct with neither an `arithmetic` capability nor an `AddAssign` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `V: AddAssign` is not satisfied",
    );
  });

  it("rejects `a += b` where `a` is not a mutable place, with exactly one diagnostic even though `V` has a valid `AddAssign` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl AddAssign for V {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot assign to immutable binding",
    );
  });

  it("rejects `a += b` on a struct whose only `AddAssign` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      fn main() {
        trait AddAssign {}
        impl AddAssign for V {}
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `AddAssign` `+=` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(messageOf(errors[0])).toBe(
      "the trait bound `V: AddAssign` is not satisfied",
    );
  });

  it("accepts `a += b` on a struct with a top-level `impl AddAssign` even when a block-local `AddAssign` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl AddAssign for V {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        trait AddAssign {}
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `x += y` where `y` is a different (non-numeric) type from a numeric `x`, matching binary `+`'s own two-diagnostic shape", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: i32 = 1;
        x += true;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "the trait bound `bool: Add` is not satisfied",
      "arithmetic operands must have the same type",
    ]);
  });

  it("accepts `x += y` on plain `i32` operands (native path unaffected)", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: i32 = 1;
        x += 2;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("coerces an unsuffixed integer literal RHS to the LHS's narrower type instead of rejecting it as a same-type mismatch", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: u8 = 1;
        x |= 1;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("range-checks a coerced literal RHS against the LHS's narrower type", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: u8 = 1;
        x |= 999;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe("out of range for u8");
  });

  it("does not cascade a second diagnostic onto an unresolved compound-assignment target", (): void => {
    const result = diagnose("fn main() { undefined_var += 1; }");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("undefined_var");
  });

  it("does not cascade a second diagnostic onto an unresolved compound-assignment RHS", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: i32 = 1;
        x += undefined_var;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("undefined_var");
  });
});

/** The two diagnostics a struct/enum operand with no native capability and
 * no operator-trait impl still gets under `op` - same shape (one message
 * per invalid side) as before this trait fallback existed, since neither
 * side ever resolves; each now names `trait` directly (`SemTraitBoundNotSatisfied`)
 * rather than the operator's family, since a struct can implement `Add`
 * without `Sub`. Only the shift-amount message is untouched by this ticket's
 * wording pass, since the shift amount never gets a trait fallback at all. */
function operandNotResolvedMessages(
  op: string,
  trait: string,
): readonly string[] {
  if (op === "<<" || op === ">>") {
    return [
      `the trait bound \`V: ${trait}\` is not satisfied`,
      "the shift amount must be an integer",
    ];
  }
  return [
    `the trait bound \`V: ${trait}\` is not satisfied`,
    `the trait bound \`V: ${trait}\` is not satisfied`,
  ];
}

describe("arithmetic/bitwise/shift operators resolving through an operator-trait impl", (): void => {
  const OPERATORS: readonly [string, string, string][] = [
    ["+", "Add", "add"],
    ["-", "Sub", "sub"],
    ["*", "Mul", "mul"],
    ["/", "Div", "div"],
    ["%", "Rem", "rem"],
    ["&", "BitAnd", "bitand"],
    ["|", "BitOr", "bitor"],
    ["^", "BitXor", "bitxor"],
    ["<<", "Shl", "shl"],
    [">>", "Shr", "shr"],
  ];

  it.each(OPERATORS)(
    "accepts `a %s b` on a struct with a hand-written `impl %s`, typing the result `Self`",
    (op, trait, method): void => {
      const result = diagnoseWithPrelude(`
        struct V { x: i32 }
        impl ${trait} for V {
          type Output = Self;
          fn ${method}(self, rhs: Self) -> Self::Output { self }
        }
        fn main() {
          let a = V { x: 1 };
          let b = V { x: 2 };
          let c = a ${op} b;
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "c").kind).toBe("StructType");
    },
  );

  it.each(OPERATORS)(
    "still rejects `a %s b` on a struct with no `%s` impl, with no additional cascade beyond today",
    (op, trait): void => {
      const result = diagnoseWithPrelude(`
        struct V { x: i32 }
        fn main() {
          let a = V { x: 1 };
          let b = V { x: 2 };
          let c = a ${op} b;
        }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors.map((d) => messageOf(d))).toEqual(
        operandNotResolvedMessages(op, trait),
      );
    },
  );

  it("accepts `a + b` on an enum with a hand-written `impl Add`", (): void => {
    const result = diagnoseWithPrelude(`
      enum Counter { Zero, One }
      impl Add for Counter {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = Counter::Zero;
        let b = Counter::One;
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "c").kind).toBe("EnumType");
  });

  it("accepts `a + b` on a generic parameter bound by `Add`", (): void => {
    const result = diagnoseWithPrelude(`
      fn combine<T: Add>(a: T, b: T) -> T { a + b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `a + b` on `&Point` operands when `Point` implements `Add`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Add for Point {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn combine_refs(a: &Point, b: &Point) -> Point { a + b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports differently-typed struct operands under `+` as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct A { x: i32 }
      struct B { y: i32 }
      impl Add for A {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      impl Add for B {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = A { x: 1 };
        let b = B { y: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "arithmetic operands must have the same type",
    );
  });

  it("reports differently-typed struct operands under `&` as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct A { x: i32 }
      struct B { y: i32 }
      impl BitAnd for A {
        type Output = Self;
        fn bitand(self, rhs: Self) -> Self::Output { self }
      }
      impl BitAnd for B {
        type Output = Self;
        fn bitand(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = A { x: 1 };
        let b = B { y: 2 };
        let c = a & b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "bitwise operands must have the same type",
    );
  });

  it("accepts `+` on a type whose `Add` comes only from a blanket impl, dispatching to the trait-scoped blanket free function", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl<T: Marker> Add for T {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = W { n: 1 };
        let b = W { n: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(
      [...result.facts.methodTargets.values()].filter(
        (target) => target.kind === "free" && target.emitKind === "blanket",
      ),
    ).toEqual([expect.objectContaining({ kind: "free", emitKind: "blanket" })]);
  });

  it("rejects `a + b` on a struct whose only `Add` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      fn main() {
        trait Add {}
        impl Add for V {}
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `Add` `+` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.map((d) => messageOf(d))).toEqual(
      operandNotResolvedMessages("+", "Add"),
    );
  });

  it("accepts `a + b` on a struct with a top-level `impl Add` even when a block-local `Add` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add for V {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        trait Add {}
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an `Add` impl that omits the required `Output` associated type", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add for V { fn add(self, rhs: Self) -> V { self } }
      fn main() {
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Add` for `V` is missing associated type `Output`",
    );
  });

  it("rejects an `Add` impl whose `Output` is not `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add for V {
        type Output = bool;
        fn add(self, rhs: Self) -> Self::Output { true }
      }
      fn main() {
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "associated type `Output` on this `Add` impl must resolve to `Self`; a different `Output` is not supported yet",
    );
  });

  it("rejects an `Add` impl declaring a non-`Self` `Rhs` type argument", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add<bool> for V {
        type Output = Self;
        fn add(self, rhs: bool) -> Self::Output { self }
      }
      fn main() {
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the `Rhs` type argument on this `Add` impl must be `Self`; a different `Rhs` is not supported yet",
    );
  });

  it("records an `Add`-dispatched `+` against the operator token", (): void => {
    const { program, tokens } = assembleProgram(`
      struct P { x: i32 }
      impl Add for P {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = P { x: 1 };
        let b = P { x: 2 };
        let c = a + b;
        print(c.x);
      }
    `);
    assert(isSome(program), "Parse failed");
    const result = analyze(program.value, tokens);
    expect(result.diagnostics).toEqual([]);
    const entry = [...result.facts.methodTargets.entries()].find(
      ([tokenId]) => !isPreludeToken(tokens, tokenId),
    );
    assert(entry !== undefined, "expected one method target");
    const [tokenId, target] = entry;
    expect(tokens[tokenId]?.kind).toBe("plus");
    expect(target).toMatchObject({
      typeName: "P",
      traitName: some("Add"),
      methodName: "add",
    });
  });

  it("records a witness target for `+` on a generic parameter bound by `Add`", (): void => {
    const { program, tokens } = assembleProgram(`
      fn combine<T: Add>(a: T, b: T) -> T { a + b }
      fn main() { print(0); }
    `);
    assert(isSome(program), "Parse failed");
    const result = analyze(program.value, tokens);
    expect(result.diagnostics).toEqual([]);
    const [target] = [...result.facts.methodTargets.entries()]
      .filter(([tokenId]) => !isPreludeToken(tokens, tokenId))
      .map(([, found]) => found);
    expect(target).toEqual({
      kind: "witness",
      witnessName: "_witness_T_Add",
      methodName: "add",
    });
  });

  it("records the generic Add impl's own bound witness for `+`, not an unrelated same-named inherent method's", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker { fn mark(&self) -> i32; }
      struct Num { v: i32 }
      impl Marker for Num { fn mark(&self) -> i32 { self.v } }
      struct Wrapper<T> { value: T }
      impl<T> Wrapper<T> {
        fn add(&self) -> i32 { 0 }
      }
      impl<T: Marker> Add for Wrapper<T> {
        type Output = Self;
        fn add(self, rhs: Self) -> Self { self }
      }
      fn main() {
        let a = Wrapper { value: Num { v: 1 } };
        let b = Wrapper { value: Num { v: 2 } };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const [witnesses] = [...result.facts.methodCallWitnesses.values()];
    assert(witnesses !== undefined, "expected a recorded method-call witness");
    expect(witnesses).toHaveLength(1);
    const witness = witnesses[0];
    assert(witness?.kind === "Impl", "expected an Impl witness");
    expect(witness.traitName).toBe("Marker");
    expect(witness.typeName).toBe("Num");
  });

  it("does not validate the shift amount's type at all once the shifted value resolves through a `Shl` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Shl for V {
        type Output = Self;
        fn shl(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = V { x: 1 };
        let c = a << true;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("leaves primitive arithmetic, bitwise, and shift unaffected", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = 1 + 2;
        let b = 3 - 1;
        let c = 2 * 3;
        let d = 7 / 2;
        let e = 7 % 2;
        let f = 1 & 2;
        let g = 1 | 2;
        let h = 1 ^ 2;
        let i = 1 << 2;
        let j = 8 >> 2;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("&mut borrow of a binding not declared mut", (): void => {
  const notMut = (name: string): string =>
    `Cannot borrow "${name}" as &mut because it is not declared mut.`;
  const messages = (source: string): string[] =>
    diagnose(source).diagnostics.map((d) => messageOf(d));

  it("rejects a let initializer borrowing a non-mut binding exactly once", (): void => {
    expect(
      messages('fn main() { let x = "a"; let r = &mut x; print(r); }'),
    ).toEqual([notMut("x")]);
  });

  it("tags the rejection with the HEDGE-BORROW-CHECK-002 code", (): void => {
    const codes = diagnose(
      'fn main() { let x = "a"; let r = &mut x; print(r); }',
    ).diagnostics.map((d) => d.code);
    expect(codes).toEqual(["HEDGE-BORROW-CHECK-002"]);
  });

  it("rejects a &mut borrow of a static", (): void => {
    expect(
      messages(
        "static LIMIT: i32 = 3; fn main() { let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([notMut("LIMIT")]);
  });

  it("rejects a &mut borrow of a const", (): void => {
    expect(
      messages(
        "const LIMIT: i32 = 3; fn main() { let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([notMut("LIMIT")]);
  });

  it("rejects a &mut borrow of a field of a static struct", (): void => {
    expect(
      messages(
        "struct P { x: i32 } static ORIGIN: P = P { x: 0 }; fn main() { let r = &mut ORIGIN.x; print(r); }",
      ),
    ).toEqual([notMut("ORIGIN")]);
  });

  it("accepts a &mut borrow of a mut local that shadows a static", (): void => {
    expect(
      messages(
        "static LIMIT: i32 = 3; fn main() { let mut LIMIT = 4; let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([]);
  });

  it("accepts a &mut borrow of a mut local that shadows a const", (): void => {
    expect(
      messages(
        "const LIMIT: i32 = 3; fn main() { let mut LIMIT = 4; let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([]);
  });

  it("accepts a &mut borrow of a mut local that shadows a const declared in the same block", (): void => {
    expect(
      messages(
        "fn main() { const LIMIT: i32 = 3; let mut LIMIT = 4; let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([]);
  });

  it("rejects a &mut borrow of a const declared in the same block as an unrelated let", (): void => {
    expect(
      messages(
        "fn main() { const LIMIT: i32 = 3; let other = 4; let r = &mut LIMIT; print(r); print(other); }",
      ),
    ).toEqual([notMut("LIMIT")]);
  });

  it("rejects a borrow of an immutable function parameter", (): void => {
    expect(messages("fn f(x: str) { let r = &mut x; print(r); }")).toEqual([
      notMut("x"),
    ]);
  });

  it("rejects a borrow passed directly as a call argument", (): void => {
    expect(
      messages(`
        fn poke(b: &mut i32) {}
        fn main() { let x = 1; poke(&mut x); }
      `),
    ).toEqual([notMut("x")]);
  });

  it("rejects a borrow used as a match scrutinee", (): void => {
    expect(
      messages(`
        enum Shape { Solid(i32), Empty }
        fn main() {
          let x = Shape::Solid(1);
          match &mut x { Shape::Solid(b) => {}, Shape::Empty => {} }
        }
      `),
    ).toEqual([notMut("x")]);
  });

  it("rejects a borrow of a field projection of a non-mut binding", (): void => {
    expect(
      messages(`
        struct P { a: i32 }
        fn poke(b: &mut i32) {}
        fn main() { let p = P { a: 1 }; poke(&mut p.a); }
      `),
    ).toEqual([notMut("p")]);
  });

  it("rejects a borrow inside a nested if branch", (): void => {
    expect(
      messages(`
        fn poke(b: &mut i32) {}
        fn main() { let x = 1; if true { poke(&mut x); } }
      `),
    ).toEqual([notMut("x")]);
  });

  it("resolves mutability against the binding in scope, not a same-named one elsewhere", (): void => {
    expect(
      messages(`
        fn poke(b: &mut i32) {}
        fn main() {
          if true { let mut x = 1; poke(&mut x); }
          if true { let x = 2; poke(&mut x); }
        }
      `),
    ).toEqual([notMut("x")]);
  });

  it("accepts a borrow of a mut binding, a mut parameter and a mut match scrutinee", (): void => {
    expect(
      messages(`
        enum Shape { Solid(i32), Empty }
        fn poke(b: &mut i32) {}
        fn f(mut y: i32) { poke(&mut y); }
        fn main() {
          let mut x = 1;
          poke(&mut x);
          let mut s = Shape::Solid(1);
          match &mut s { Shape::Solid(b) => {}, Shape::Empty => {} }
        }
      `),
    ).toEqual([]);
  });

  it("accepts a reborrow through an immutable binding that holds a mutable reference", (): void => {
    expect(
      messages(`
        struct P { a: i32 }
        fn poke(b: &mut i32) {}
        fn f(p: &mut P) { poke(&mut p.a); let q = &mut *p; }
        fn main() {}
      `),
    ).toEqual([]);
  });

  it("leaves a borrow through a shared reference to the borrow checker", (): void => {
    expect(
      messages(`
        struct P { a: i32 }
        fn poke(b: &mut i32) {}
        fn f(p: &P) { poke(&mut p.a); }
        fn main() {}
      `),
    ).toEqual([]);
  });

  it("still accepts a shared borrow of a non-mut binding", (): void => {
    expect(
      messages(`
        fn peek(b: &i32) {}
        fn main() { let x = 1; peek(&x); let r = &x; print(r); }
      `),
    ).toEqual([]);
  });
});

describe("match through a reference scrutinee", (): void => {
  const decls = `
    struct Boxed { v: i32 }
    enum Shape { Solid(Boxed), Empty }
  `;
  const messages = (source: string): string[] =>
    diagnose(decls + source).diagnostics.map((d) => messageOf(d));

  it("accepts an exhaustive match through a shared reference parameter", (): void => {
    expect(
      messages(`
        fn f(s: &Shape) { match s { Shape::Solid(b) => {}, Shape::Empty => {} } }
      `),
    ).toEqual([]);
  });

  it("accepts an exhaustive match through a mutable reference parameter", (): void => {
    expect(
      messages(`
        fn f(s: &mut Shape) { match s { Shape::Solid(b) => {}, Shape::Empty => {} } }
      `),
    ).toEqual([]);
  });

  it("checks exhaustiveness through a reference instead of hitting the pattern guardrail", (): void => {
    const found = messages(`
      fn f(s: &Shape) { match s { Shape::Solid(b) => {} } }
    `);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("non-exhaustive");
  });

  it("checks reachability through a reference scrutinee", (): void => {
    const found = messages(`
      fn f(s: &Shape) {
        match s { _ => {}, Shape::Empty => {} }
      }
    `);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("unreachable");
  });
});
