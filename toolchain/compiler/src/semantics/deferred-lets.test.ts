import { describe, expect, it } from "vitest";
import { assert } from "../assert.js";
import { messageOf } from "../diagnostics/index.js";
import { buildMir } from "../mir/build.js";
import { dumpMir } from "../mir/dump.js";
import { isSome } from "../option.js";
import { assembleProgram } from "../prelude.js";
import { diagnose } from "../testing/analysis.js";
import { analyzeSource } from "../testing/analyze-source.js";
import { analyze } from "./analyzer.js";

function errors(source: string): readonly string[] {
  return diagnose(source)
    .diagnostics.filter((each) => each.severity === "error")
    .map((each) => messageOf(each));
}

const NEEDS_TYPE = "type annotation needed for `x`";

function mirOfF(source: string): string {
  const { program, prelude, tokens } = assembleProgram(source);
  assert(isSome(program), "Expected a program");
  const {
    program: analyzed,
    facts,
    dropImplApplies,
    typeDecls,
  } = analyze(program.value, tokens, prelude);
  const { bodies } = buildMir(analyzed, facts, dropImplApplies, typeDecls);
  const body = bodies.find((each) => each.name === "f");
  assert(body !== undefined, "Expected fn f");
  return dumpMir(body);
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

  it.each([
    { holding: "a Copy value", type: "i32", uses: "x = 1;" },
    { holding: "a value with a Drop impl", type: "L", uses: "x = L {};" },
    { holding: "an array", type: "[L; 1]", uses: "x = [L {}];" },
    {
      holding: "a value assigned in a branch",
      type: "L",
      uses: "if c { x = L {}; }",
    },
    {
      holding: "a value assigned in an inner block",
      type: "L",
      uses: "{ x = L {}; }",
    },
  ])(
    "lowers one holding $holding to the same MIR as the annotated form",
    ({ type, uses }) => {
      const source = (declaration: string): string =>
        `struct L {} impl Drop for L { fn drop(&mut self) {} } fn f(c: bool) { ${declaration} ${uses} }`;

      expect(mirOfF(source("let mut x;"))).toBe(
        mirOfF(source(`let mut x: ${type};`)),
      );
    },
  );

  it.each([
    { binding: "a mut one", source: "fn main() { let mut x; }" },
    { binding: "one without mut", source: "fn main() { let x; }" },
    {
      binding: "one that is read",
      source: "fn main() { let mut x; print(x); }",
    },
    {
      binding: "one that only a shadow of it is assigned",
      source: "fn main() { let mut x; { let mut x; x = 1; } }",
    },
  ])("asks for a type on $binding that is never assigned", ({ source }) => {
    expect(errors(source)).toEqual([NEEDS_TYPE]);
  });

  it("asks for a type only once when the assigned value is already wrong", (): void => {
    expect(errors("fn main() { let mut x; x = missing; }")).toEqual([
      'Cannot find name "missing" in this scope.',
    ]);
  });

  it("rejects an empty array as the first value, as an initializer would be", (): void => {
    expect(errors("fn main() { let mut x; x = []; }")).toEqual(
      errors("fn main() { let x = []; }"),
    );
  });
});
