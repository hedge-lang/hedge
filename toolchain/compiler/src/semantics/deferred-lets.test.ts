import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { diagnose } from "../testing/analysis.js";
import { analyzeSource } from "../testing/analyze-source.js";

function errors(source: string): readonly string[] {
  return diagnose(source)
    .diagnostics.filter((each) => each.severity === "error")
    .map((each) => messageOf(each));
}

const MISMATCH = "type mismatch: expected `i32`, found `str`";

describe("a let with no value and no type", (): void => {
  it.each([
    {
      where: "in the same block",
      source: 'fn main() { let mut x; x = 1; x = "a"; }',
    },
    {
      where: "in the other branch of an if",
      source:
        'fn f(c: bool) { let mut x; if c { x = 1; } else { x = "a"; } } fn main() {}',
    },
    {
      where: "after a first one inside a branch",
      source:
        'fn f(c: bool) { let mut x; if c { x = 1; } x = "a"; } fn main() {}',
    },
    {
      where: "in a match arm",
      source:
        'fn f(n: i32) { let mut x; match n { 0 => { x = 1; } _ => { x = "a"; } } } fn main() {}',
    },
  ])(
    "rejects an assignment of another type than the first, $where",
    ({ source }) => {
      expect(errors(source)).toEqual([MISMATCH]);
    },
  );

  it.each([
    {
      shape: "assignments that agree",
      source: "fn main() { let mut x; x = 1; x = 2; }",
    },
    {
      shape: "a shadowing binding that takes another type",
      source: 'fn main() { let mut x; x = 1; { let mut x; x = "a"; } }',
    },
    {
      shape: "two bindings that take different types",
      source: 'fn main() { let mut x; let mut y; x = 1; y = "a"; }',
    },
  ])("accepts $shape", ({ source }) => {
    expect(errors(source)).toEqual([]);
  });

  it.each([
    {
      use: "a field it does not have",
      source:
        "struct C { v: i32 } fn main() { let mut c; c = C { v: 1 }; print(c.nope); }",
      message: "no field `nope` on struct `C`",
    },
    {
      use: "a method it does not have",
      source:
        "struct C { v: i32 } fn main() { let mut c; c = C { v: 1 }; c.nope(); }",
      message: "no method `nope` found for type `C`",
    },
    {
      use: "a parameter of another type",
      source: "fn take(n: i32) {} fn main() { let mut x; x = true; take(x); }",
      message:
        "argument 1 to function `take` type mismatch: expected `i32`, found `bool`",
    },
  ])("rejects passing or reading it as $use", ({ source, message }) => {
    expect(errors(source)).toEqual([message]);
  });

  it("builds the MIR of a method call on it", (): void => {
    const source =
      "struct C { v: i32 } impl C { fn add(&mut self, n: i32) {} } fn f() { let mut c; c = C { v: 1 }; c.add(2); }";

    expect(() => analyzeSource(source)).not.toThrow();
  });
});
