import { describe, expect, it } from "vitest";

import { assert } from "../assert.js";
import { messageOf } from "../diagnostics/index.js";
import { analyzeWithTokens, diagnose } from "../testing/analysis.js";

/** Every recorded use as `name@<use> -> name@<declaration>`, numbering the
 * occurrences of each name in `source` from 1. */
function resolutions(source: string): string[] {
  const { result, tokens } = analyzeWithTokens(source);
  const seen = new Map<string, number>();
  const labels = tokens.map((token) => {
    if (token.kind !== "ident" && token.kind !== "keyword") return "";
    const count = (seen.get(token.text) ?? 0) + 1;
    seen.set(token.text, count);
    return `${token.text}@${count}`;
  });
  return [...result.facts.bindings]
    .sort(([a], [b]) => a - b)
    .map(([use, declaration]) => {
      const from = labels[use];
      const to = labels[declaration];
      assert(from !== undefined && to !== undefined, "token out of range");
      return `${from} -> ${to}`;
    });
}

describe("recorded binding resolutions", (): void => {
  it("points a use at the innermost declaration that shadows its name", (): void => {
    expect(
      resolutions(
        "fn f() { let x = 1; { let x = 2; print(x); } print(x); let x = x; print(x); }",
      ),
    ).toEqual(["x@3 -> x@2", "x@4 -> x@1", "x@6 -> x@1", "x@7 -> x@5"]);
  });

  it("keeps an if let binding out of the else branch", (): void => {
    expect(
      resolutions(
        "enum E { V(i32), N } fn f(e: E) { let x = 0; if let E::V(x) = e { print(x); } else { print(x); } }",
      ),
    ).toEqual(["e@2 -> e@1", "x@3 -> x@2", "x@4 -> x@1"]);
  });

  it("resolves a match guard and arm body to that arm's binding", (): void => {
    expect(
      resolutions(
        "fn f(n: i32) { match n { m if m > 0 => print(m), m => print(m) } }",
      ),
    ).toEqual(["n@2 -> n@1", "m@2 -> m@1", "m@3 -> m@1", "m@5 -> m@4"]);
  });

  it("resolves a name bound by several or-pattern alternatives to the last one", (): void => {
    expect(
      resolutions(
        "enum E { A(i32), B(i32) } fn f(e: E) { match e { E::A(x) | E::B(x) => print(x) } }",
      ),
    ).toEqual(["e@2 -> e@1", "x@3 -> x@2"]);
  });

  it("records shorthand struct fields in both patterns and expressions", (): void => {
    expect(
      resolutions(
        "struct P { x: i32 } fn f(p: P) { let P { x } = p; let q = P { x }; }",
      ),
    ).toEqual(["p@2 -> p@1", "x@3 -> x@2"]);
  });

  it("resolves array, rest and reference pattern bindings", (): void => {
    expect(
      resolutions(
        "fn f() { let mut n = 1; let &mut m = &mut n; let [a, ..rest] = [1, 2]; print(m); print(a); print(rest); }",
      ),
    ).toEqual(["n@2 -> n@1", "m@2 -> m@1", "a@2 -> a@1", "rest@2 -> rest@1"]);
  });

  it("resolves self to the method's receiver", (): void => {
    expect(
      resolutions(
        "struct P { x: i32 } impl P { fn get(&self) -> i32 { self.x } }",
      ),
    ).toEqual(["self@2 -> fn@1"]);
  });

  it("records the targets of assignments and compound assignments", (): void => {
    expect(resolutions("fn f() { let mut x = 0; x = 1; x += x; }")).toEqual([
      "x@2 -> x@1",
      "x@3 -> x@1",
      "x@4 -> x@1",
    ]);
  });

  it("records nothing for functions, constants, statics or unknown names", (): void => {
    expect(
      resolutions(
        "const C: i32 = 1; static S: i32 = 2; fn g() {} fn f() { g(); print(C); print(S); print(missing); }",
      ),
    ).toEqual([]);
  });

  it("records nothing for a use of an enclosing function's local", (): void => {
    expect(
      resolutions(
        "struct P {} fn main() { let n = 1; fn g() { print(n); } impl P { fn get(&self) -> i32 { n } } }",
      ),
    ).toEqual([]);
  });
});

describe("captures in a nested function", (): void => {
  const rejection = (name: string): string =>
    `\`${name}\` belongs to an enclosing function, which a nested \`fn\` cannot use`;
  const messages = (source: string): string[] =>
    diagnose(source).diagnostics.map((diagnostic) => messageOf(diagnostic));

  it("rejects a read of an enclosing function's parameter", (): void => {
    expect(messages("fn f(n: i32) { fn g() -> i32 { n } }")).toEqual([
      rejection("n"),
    ]);
  });

  it("rejects an assignment to an enclosing function's local", (): void => {
    expect(messages("fn f() { let mut n = 1; fn g() { n = 2; } }")).toEqual([
      rejection("n"),
    ]);
  });

  it("rejects a call through an enclosing local that holds a function", (): void => {
    expect(
      messages("fn one() {} fn f() { let h = one; fn g() { h(); } }"),
    ).toEqual([rejection("h")]);
  });

  it("accepts calls to sibling and recursive local functions and reads of enclosing constants", (): void => {
    expect(
      messages(
        "fn f() { const C: i32 = 1; fn a() -> i32 { C } fn b() -> i32 { a() + b() } }",
      ),
    ).toEqual([]);
  });
});
