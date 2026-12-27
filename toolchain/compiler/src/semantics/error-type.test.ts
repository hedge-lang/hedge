import { describe, expect, it } from "vitest";

import { messageOf } from "../diagnostics/index.js";
import { diagnoseWithPrelude } from "../testing/analysis.js";

const PREAMBLE = `
struct P { x: i32 }
fn nop() {}
fn take(n: i32) -> i32 { n }
fn same<T>(a: T, b: T) -> T { a }
fn only<T>(a: T) -> T { a }
`;

function messages(body: string): readonly string[] {
  return diagnoseWithPrelude(PREAMBLE + body).diagnostics.map((diagnostic) =>
    messageOf(diagnostic),
  );
}

const UNKNOWN_TYPE = "cannot find type `Typo` in this scope";
const UNKNOWN_NAME = 'Cannot find name "y" in this scope.';

describe("a type that failed to resolve", (): void => {
  it.each([
    ["a let annotation", "fn main() { let x: Typo = 1; }"],
    ["a parameter", "fn f(a: Typo) {} fn main() { f(1); }"],
    ["a return type", "fn f() -> Typo { 1 } fn main() { let z: i32 = f(); }"],
    ["a return type with no value", "fn f() -> Typo {}"],
    [
      "a struct field",
      "struct Q { a: Typo } fn main() { let q = Q { a: 1 }; let z: i32 = q.a; }",
    ],
    ["an array element", "fn main() { let x: [Typo; 1] = [1]; }"],
    ["a type argument", "fn main() { let x: Option<Typo> = Option::Some(1); }"],
    ["the target of a trait impl", "trait T {} impl T for Typo {}"],
    ["the target of an inherent impl", "impl Typo { fn m(&self) { self.x; } }"],
    ["a turbofish", "fn main() { let x = same::<Typo>(1, 2); }"],
    [
      "an if with an else",
      "fn main() { let x: Typo = if true { 1 } else { 2 }; }",
    ],
  ])("reports one error when it is used as %s", (_position, source): void => {
    expect(messages(source)).toEqual([UNKNOWN_TYPE]);
  });
});

describe("an expression that failed to resolve", (): void => {
  it.each([
    ["a let initializer", "let x: i32 = y;"],
    ["a block value", "let x: i32 = { y };"],
    ["a callee", "let x: i32 = y(1);"],
    ["the first array element", "let x = [y, 1];"],
    ["a later array element", "let x = [1, y];"],
    ["a repeated array element", "let x: [i32; 2] = [y; 2];"],
    ["a generic argument", "let x: i32 = same(y, 1);"],
    ["the only binding of a type parameter", "let x = only(y);"],
    ["a branch", "let x = if true { y } else { 1 }; take(x);"],
    ["a match arm", "let x = match 1 { 1 => y, _ => 2 }; take(x);"],
    ["the head of a chain", "let x: i32 = y.a.b(1)[0] + 1;"],
    ["a borrowed argument", "take(*&y);"],
    ["a match scrutinee", "match y { Option::Some(v) => { v; }, _ => {} }"],
    ["a struct-matched scrutinee", "match y { P { x } => { x; } }"],
    ["a slice-matched scrutinee", "match y { [a, b] => { a; b; } }"],
    ["a unit-variant scrutinee", "match y { Option::None => {}, _ => {} }"],
    [
      "a binding that later code uses",
      "let a = y; let b: i32 = a; take(a); a.foo; a[0]; *a; -a; !a; a + 1; a == 1; a < 1; a && true; a << 1; if a {}",
    ],
  ])("reports one error when it is %s", (_position, body): void => {
    expect(messages(`fn main() { ${body} }`)).toEqual([UNKNOWN_NAME]);
  });

  it("reports only the pattern error when a match on it gives the return value", (): void => {
    expect(
      messages(
        "struct R { x: i32 } fn f(p: P) -> i32 { match p { R { x } => x } }",
      ),
    ).toEqual(["expected struct `P`, found `R`"]);
  });

  it("reports one error for an empty array with no element type", (): void => {
    expect(messages("fn main() { let a = []; let b: i32 = a; }")).toEqual([
      "cannot infer element type of an empty array literal without an explicit type annotation",
    ]);
  });

  it("still reports an unrelated error in the same function", (): void => {
    expect(
      messages("fn main() { let x: i32 = y; let z: i32 = true; }"),
    ).toEqual([
      UNKNOWN_NAME,
      "type mismatch: explicit annotation does not match initializer type",
    ]);
  });
});

const ANNOTATION_MISMATCH =
  "type mismatch: explicit annotation does not match initializer type";

describe("a real unit value", (): void => {
  it.each([
    [
      "a unit literal annotated as i32",
      "let x: i32 = ();",
      ANNOTATION_MISMATCH,
    ],
    [
      "a unit variable annotated as i32",
      "let u = nop(); let x: i32 = u;",
      ANNOTATION_MISMATCH,
    ],
    [
      "a unit argument to an i32 parameter",
      "take(());",
      "argument 1 to function `take` type mismatch: expected `i32`, found `()`",
    ],
    ["a unit if condition", "if nop() {}", "if condition must be `bool`"],
    ["a field access on unit", "nop().foo;", "field access on non-struct type"],
    [
      "an index into unit",
      "nop()[0];",
      "cannot index into non-array type `()`",
    ],
    [
      "an integer pattern against unit",
      "match nop() { 1 => {}, _ => {} }",
      "expected `()`, found `i32`",
    ],
    [
      "a unit arm beside an integer arm",
      "let x = match 1 { 1 => 5, _ => nop() };",
      "match arms have incompatible types",
    ],
  ])("rejects %s", (_name, body, message): void => {
    expect(messages(`fn main() { ${body} }`)).toEqual([message]);
  });

  it("rejects a unit return value for an i32 function", (): void => {
    expect(messages("fn f() -> i32 { nop() }")).toEqual([
      "return type mismatch: expected `i32`, found `()`",
    ]);
  });

  it("accepts a unit value where unit is expected", (): void => {
    expect(
      messages("fn main() { let u: () = nop(); let v: () = (); u == v; }"),
    ).toEqual([]);
  });
});

describe("a tuple, which has no type of its own yet", (): void => {
  it.each([
    [
      "a tuple variant pattern",
      "match (1, 2) { Option::Some(x) => {}, _ => {} }",
    ],
    ["a unit variant pattern", "match (1, 2) { Option::None => {}, _ => {} }"],
    ["a struct pattern", "match (1, 2) { P { x } => {} }"],
    ["a slice pattern", "let [a, b] = (1, 2);"],
    [
      "a pattern on a method result",
      "match (1, 2).m() { Option::Some(x) => {}, _ => {} }",
    ],
    [
      "a pattern on a call result",
      "let t = (1, 2); match t() { Option::Some(x) => {}, _ => {} }",
    ],
  ])("rejects %s against it", (_name, body): void => {
    expect(messages(`fn main() { ${body} }`)).toEqual([
      "this pattern kind is not yet supported",
    ]);
  });
});

describe("a call to something that is not a function", (): void => {
  it("rejects a call to an integer", (): void => {
    expect(messages("fn main() { let f = 5; let x: i32 = f(); }")).toEqual([
      "cannot call a value of type `i32`",
    ]);
  });
});

describe("a path with more than two segments", (): void => {
  it.each([
    ["a value", "let x: i32 = a::b::c;"],
    ["a callee", "let x: i32 = a::b::c();"],
    ["a struct literal", "let x: i32 = a::b::C { x: 1 };"],
  ])("rejects it once when it is %s", (_position, body): void => {
    expect(messages(`fn main() { ${body} }`)).toEqual([
      "paths with more than two segments are not supported yet",
    ]);
  });
});

describe("a const whose declared type failed to resolve", (): void => {
  it.each([
    ["a top-level const", "const X: Typo = 1; fn main() {}"],
    ["an associated const", "impl P { const X: Typo = 1; } fn main() {}"],
  ])("reports only the type for %s", (_: string, source: string): void => {
    expect(messages(source)).toEqual([UNKNOWN_TYPE]);
  });
});
