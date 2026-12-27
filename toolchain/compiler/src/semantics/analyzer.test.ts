import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { tokenize } from "../lexer/lexer.js";
import { isSome, none } from "../option.js";
import { parse } from "../parser/parser.js";
import {
  mainLetType,
  analyzeWithTokens,
  diagnose,
} from "../testing/analysis.js";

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
