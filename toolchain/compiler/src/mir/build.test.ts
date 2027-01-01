import { describe, expect, it } from "vitest";

import { assert } from "../assert.js";
import { tokenize } from "../lexer/lexer.js";
import { isSome } from "../option.js";
import { parse } from "../parser/parser.js";
import { analyze } from "../semantics/analyzer.js";
import { analyzeSource } from "../testing/analyze-source.js";
import { buildMir } from "./build.js";
import { dumpMir } from "./dump.js";
import type { Body } from "./ast.js";
import { verifyBody } from "./verify.js";

/** Dumps a body, which the builder should never leave malformed. */
function verified(body: Body): string {
  expect(verifyBody(body)).toEqual([]);
  return dumpMir(body);
}

function mirOf(source: string): string[] {
  const { program, facts, dropImplApplies, typeDecls } = analyzeSource(source);
  return buildMir(program, facts, dropImplApplies, typeDecls).bodies.map(
    verified,
  );
}

function bodyOfF(source: string): string {
  const { program, facts, dropImplApplies, typeDecls } = analyzeSource(source);
  const body = buildMir(program, facts, dropImplApplies, typeDecls).bodies.find(
    (b) => b.name === "f",
  );
  assert(body !== undefined, "Expected a function named f");
  return verified(body);
}

/** The locals dropped on the way out if the first drop of `local` throws. */
function unwoundFrom(dump: string, local: number): string[] {
  const blocks = new Map<string, string>();
  for (const block of dump.split(/\n {2}(?=bb\d+:)/)) {
    blocks.set(block.slice(0, block.indexOf(":")), block);
  }
  const thrown = [
    ...dump.matchAll(/drop _(\d+) -> bb\d+, unwind (bb\d+)/g),
  ].find((match) => match[1] === String(local));
  let at = thrown?.[2];
  const dropped: string[] = [];
  while (at !== undefined) {
    const block: string = blocks.get(at) ?? "";
    const drop = /drop (_\d+) -> (bb\d+)/.exec(block);
    if (drop?.[1] !== undefined) dropped.push(drop[1]);
    at = drop?.[2] ?? /goto -> (bb\d+)/.exec(block)?.[1];
  }
  return dropped;
}

describe("lowering a function to MIR", (): void => {
  it("lowers a straight-line function to assignments into locals", (): void => {
    expect(
      mirOf("fn f(a: i32) -> i32 { let b = a + 1; let b = b * 2; b }"),
    ).toEqual([
      [
        "fn f(_1 a: i32) -> i32",
        "  let _2 b: i32",
        "  let _3 b: i32",
        "  bb0:",
        "    _2 = Add(copy _1, const 1)",
        "    _3 = Mul(copy _2, const 2)",
        "    _0 = copy _3",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    ]);
  });

  it("lowers a function with no result to a body that only returns", (): void => {
    expect(mirOf("fn f() {}")).toEqual([
      ["fn f() -> ()", "  bb0:", "    return"].join("\n"),
    ]);
  });
});

describe("lowering operations that can throw", (): void => {
  it("ends a block at each call, evaluating nested arguments first", (): void => {
    expect(
      bodyOfF(
        "fn g(x: i32, y: i32) -> i32 { x } fn h(x: i32) -> i32 { x } fn f(a: i32) -> i32 { g(h(a), a * 2) }",
      ),
    ).toBe(
      [
        "fn f(_1 a: i32) -> i32",
        "  let _2: i32",
        "  let _3: i32",
        "  bb0:",
        "    _2 = call h(copy _1) -> bb1, unwind bb3",
        "  bb1:",
        "    _3 = Mul(copy _1, const 2)",
        "    _0 = call g(copy _2, copy _3) -> bb2, unwind bb3",
        "  bb2:",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb3:",
        "    resume",
      ].join("\n"),
    );
  });

  it("moves a value that is not Copy into the call that takes it", (): void => {
    expect(
      bodyOfF(
        "struct P { v: i32 } fn take(p: P) {} fn f(p: P) { let q = p; take(q); }",
      ),
    ).toBe(
      [
        "fn f(_1 p: P) -> ()",
        "  let _2 q: P",
        "  let _3: ()",
        "  bb0:",
        "    _2 = move _1",
        "    _3 = call take(move _2) -> bb1, unwind bb2",
        "  bb1:",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it.each([
    { operator: "/", name: "Div" },
    { operator: "%", name: "Rem" },
  ])("ends a block at an integer $name", ({ operator, name }) => {
    expect(bodyOfF(`fn f(a: i32, b: i32) -> i32 { a ${operator} b }`)).toBe(
      [
        "fn f(_1 a: i32, _2 b: i32) -> i32",
        "  bb0:",
        `    _0 = ${name}(copy _1, copy _2) -> bb1, unwind bb2`,
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("keeps a float division inside its block", (): void => {
    expect(bodyOfF("fn f(a: f64, b: f64) -> f64 { a / b }")).toBe(
      [
        "fn f(_1 a: f64, _2 b: f64) -> f64",
        "  bb0:",
        "    _0 = Div(copy _1, copy _2)",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("ends a block at a compound integer division", (): void => {
    expect(bodyOfF("fn f(a: i32) { let mut x = a; x /= 2; }")).toBe(
      [
        "fn f(_1 a: i32) -> ()",
        "  let _2 x: i32",
        "  bb0:",
        "    _2 = copy _1",
        "    _2 = Div(copy _2, const 2) -> bb1, unwind bb2",
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("ends a block at an array read with a dynamic index", (): void => {
    expect(bodyOfF("fn f(a: [i32; 3], i: usize) -> i32 { a[i] }")).toBe(
      [
        "fn f(_1 a: [i32; 3], _2 i: usize) -> i32",
        "  bb0:",
        "    _0 = copy _1[_2] -> bb1, unwind bb2",
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });
});

describe("lowering branches", (): void => {
  it("stores each branch of an if in the same place and joins them", (): void => {
    expect(bodyOfF("fn f(a: i32) -> i32 { if a < 2 { a } else { 0 } }")).toBe(
      [
        "fn f(_1 a: i32) -> i32",
        "  let _2: bool",
        "  bb0:",
        "    _2 = Lt(copy _1, const 2)",
        "    if copy _2 -> bb1, else bb2",
        "  bb1:",
        "    _0 = copy _1",
        "    goto -> bb3",
        "  bb2:",
        "    _0 = const 0",
        "    goto -> bb3",
        "  bb3:",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("ends a binding made in a branch before leaving the branch", (): void => {
    expect(
      bodyOfF(
        "fn f(c: bool, a: i32) -> i32 { let y = if c { let t = a + 1; t } else { 0 }; y }",
      ),
    ).toBe(
      [
        "fn f(_1 c: bool, _2 a: i32) -> i32",
        "  let _3 y: i32",
        "  let _4 t: i32",
        "  bb0:",
        "    if copy _1 -> bb1, else bb2",
        "  bb1:",
        "    _4 = Add(copy _2, const 1)",
        "    _3 = copy _4",
        "    end _4",
        "    goto -> bb3",
        "  bb2:",
        "    _3 = const 0",
        "    goto -> bb3",
        "  bb3:",
        "    _0 = copy _3",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("joins straight from the condition when an if has no else", (): void => {
    expect(bodyOfF("fn g() {} fn f(c: bool) { if c { g(); } }")).toBe(
      [
        "fn f(_1 c: bool) -> ()",
        "  let _2: ()",
        "  bb0:",
        "    if copy _1 -> bb1, else bb3",
        "  bb1:",
        "    _2 = call g() -> bb2, unwind bb4",
        "  bb2:",
        "    end _2",
        "    goto -> bb3",
        "  bb3:",
        "    end _1",
        "    return",
        "  bb4:",
        "    resume",
      ].join("\n"),
    );
  });

  it("lowers an else if as a branch inside the else block", (): void => {
    expect(
      bodyOfF(
        "fn f(a: bool, b: bool) -> i32 { if a { 1 } else if b { 2 } else { 3 } }",
      ),
    ).toBe(
      [
        "fn f(_1 a: bool, _2 b: bool) -> i32",
        "  bb0:",
        "    if copy _1 -> bb1, else bb2",
        "  bb1:",
        "    _0 = const 1",
        "    goto -> bb6",
        "  bb2:",
        "    if copy _2 -> bb3, else bb4",
        "  bb3:",
        "    _0 = const 2",
        "    goto -> bb5",
        "  bb4:",
        "    _0 = const 3",
        "    goto -> bb5",
        "  bb5:",
        "    goto -> bb6",
        "  bb6:",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("evaluates the right side of && only when the left side is true", (): void => {
    expect(bodyOfF("fn f(a: bool, b: bool) -> bool { a && b }")).toBe(
      [
        "fn f(_1 a: bool, _2 b: bool) -> bool",
        "  bb0:",
        "    if copy _1 -> bb1, else bb2",
        "  bb1:",
        "    _0 = copy _2",
        "    goto -> bb3",
        "  bb2:",
        "    _0 = const false",
        "    goto -> bb3",
        "  bb3:",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("evaluates the right side of || only when the left side is false", (): void => {
    expect(bodyOfF("fn f(a: bool, b: bool) -> bool { a || b }")).toBe(
      [
        "fn f(_1 a: bool, _2 b: bool) -> bool",
        "  bb0:",
        "    if copy _1 -> bb1, else bb2",
        "  bb1:",
        "    _0 = const true",
        "    goto -> bb3",
        "  bb2:",
        "    _0 = copy _2",
        "    goto -> bb3",
        "  bb3:",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("keeps a call on the right of && on the path that evaluates it", (): void => {
    expect(
      bodyOfF("fn g() -> bool { true } fn f(a: bool) -> bool { a && g() }"),
    ).toBe(
      [
        "fn f(_1 a: bool) -> bool",
        "  bb0:",
        "    if copy _1 -> bb1, else bb3",
        "  bb1:",
        "    _0 = call g() -> bb2, unwind bb5",
        "  bb2:",
        "    goto -> bb4",
        "  bb3:",
        "    _0 = const false",
        "    goto -> bb4",
        "  bb4:",
        "    end _1",
        "    return",
        "  bb5:",
        "    resume",
      ].join("\n"),
    );
  });
});

describe("lowering places", (): void => {
  it("copies a field reached through other fields", (): void => {
    expect(
      bodyOfF(
        "struct Q { n: i32 } struct P { v: i32, q: Q } fn f(p: P) -> i32 { p.q.n }",
      ),
    ).toBe(
      [
        "fn f(_1 p: P) -> i32",
        "  bb0:",
        "    _0 = copy _1.q.n",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("moves a field whose type is not Copy", (): void => {
    expect(
      bodyOfF(
        "struct Q { n: i32 } struct P { v: i32, q: Q } fn f(p: P) -> Q { p.q }",
      ),
    ).toBe(
      [
        "fn f(_1 p: P) -> Q",
        "  bb0:",
        "    _0 = move _1.q",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("dereferences a reference to reach a field", (): void => {
    expect(
      bodyOfF(
        "struct Q { n: i32 } struct P { v: i32, q: Q } fn f(p: &P) -> i32 { p.v }",
      ),
    ).toBe(
      [
        "fn f(_1 p: &P) -> i32",
        "  bb0:",
        "    _0 = copy (*_1).v",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("reads through an explicit dereference", (): void => {
    expect(bodyOfF("fn f(r: &i32) -> i32 { *r }")).toBe(
      [
        "fn f(_1 r: &i32) -> i32",
        "  bb0:",
        "    _0 = copy (*_1)",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("reads a field of a temporary", (): void => {
    expect(
      bodyOfF(
        "struct Q { n: i32 } struct P { v: i32, q: Q } fn g(p: P) -> P { p } fn f(p: P) -> i32 { g(p).v }",
      ),
    ).toBe(
      [
        "fn f(_1 p: P) -> i32",
        "  let _2: P",
        "  bb0:",
        "    _2 = call g(move _1) -> bb1, unwind bb2",
        "  bb1:",
        "    _0 = copy _2.v",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("reads a constant index of an array without a check", (): void => {
    expect(bodyOfF("fn f(a: [i32; 3]) -> i32 { a[1] }")).toBe(
      [
        "fn f(_1 a: [i32; 3]) -> i32",
        "  bb0:",
        "    _0 = copy _1[1]",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("evaluates a computed index into a temporary", (): void => {
    expect(bodyOfF("fn f(a: [i32; 3], i: usize) -> i32 { a[i + 1] }")).toBe(
      [
        "fn f(_1 a: [i32; 3], _2 i: usize) -> i32",
        "  let _3: usize",
        "  bb0:",
        "    _3 = Add(copy _2, const 1)",
        "    _0 = copy _1[_3] -> bb1, unwind bb2",
        "  bb1:",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("borrows a binding and assigns through the reference", (): void => {
    expect(
      bodyOfF(
        "fn f(a: i32) { let mut x = a; let r = &mut x; *r = 2; let s = &x; }",
      ),
    ).toBe(
      [
        "fn f(_1 a: i32) -> ()",
        "  let _2 x: i32",
        "  let _3 r: &mut i32",
        "  let _4 s: &i32",
        "  bb0:",
        "    _2 = copy _1",
        "    _3 = &mut _2",
        "    into (*_3)",
        "    (*_3) = const 2",
        "    _4 = &_2",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("assigns to a field of a binding", (): void => {
    expect(
      bodyOfF(
        "struct Q { n: i32 } struct P { v: i32, q: Q } fn f(p: P) { let mut r = p; r.q.n = 3; }",
      ),
    ).toBe(
      [
        "fn f(_1 p: P) -> ()",
        "  let _2 r: P",
        "  bb0:",
        "    _2 = move _1",
        "    into _2.q.n",
        "    _2.q.n = const 3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("checks the index of a write before evaluating the value", (): void => {
    expect(
      bodyOfF(
        "fn h(i: usize) -> usize { i } fn g() -> i32 { 1 } fn f(a: &mut [i32; 3], i: usize) { a[h(i)] = g(); }",
      ),
    ).toBe(
      [
        "fn f(_1 a: &mut [i32; 3], _2 i: usize) -> ()",
        "  let _3: usize",
        "  let _4: i32",
        "  bb0:",
        "    _3 = call h(copy _2) -> bb1, unwind bb4",
        "  bb1:",
        "    check (*_1)[_3] -> bb2, unwind bb4",
        "  bb2:",
        "    _4 = call g() -> bb3, unwind bb4",
        "  bb3:",
        "    into (*_1)[_3]",
        "    (*_1)[_3] = copy _4",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb4:",
        "    resume",
      ].join("\n"),
    );
  });

  it("lowers a bare block like any other value", (): void => {
    expect(bodyOfF("fn f(a: i32) -> i32 { let y = { let t = a; t }; y }")).toBe(
      [
        "fn f(_1 a: i32) -> i32",
        "  let _2 y: i32",
        "  let _3 t: i32",
        "  bb0:",
        "    _3 = copy _1",
        "    _2 = copy _3",
        "    end _3",
        "    _0 = copy _2",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });
});

describe("lowering evaluation order and constants", (): void => {
  it("saves the old value of a compound assignment before evaluating the right side", (): void => {
    expect(
      bodyOfF("fn g() -> i32 { 1 } fn f(a: i32) { let mut x = a; x += g(); }"),
    ).toBe(
      [
        "fn f(_1 a: i32) -> ()",
        "  let _2 x: i32",
        "  let _3: i32",
        "  let _4: i32",
        "  bb0:",
        "    _2 = copy _1",
        "    _3 = copy _2",
        "    _4 = call g() -> bb1, unwind bb2",
        "  bb1:",
        "    _2 = Add(copy _3, copy _4)",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("writes an integer constant by its value, not its spelling", (): void => {
    expect(bodyOfF("fn f() -> i32 { 0xFF }")).toBe(
      ["fn f() -> i32", "  bb0:", "    _0 = const 255", "    return"].join(
        "\n",
      ),
    );
  });
});

describe("lowering construction", (): void => {
  it("builds a struct from its fields in the order they are written", (): void => {
    expect(
      bodyOfF(
        "struct C { a: i32, b: i32 } struct S(i32); fn g() -> i32 { 1 } fn f(x: i32) { let c = C { b: g(), a: x }; let s = S(x); }",
      ),
    ).toBe(
      [
        "fn f(_1 x: i32) -> ()",
        "  let _2: i32",
        "  let _3 c: C",
        "  let _4 s: S",
        "  bb0:",
        "    _2 = call g() -> bb1, unwind bb2",
        "  bb1:",
        "    _3 = C { b: copy _2, a: copy _1 }",
        "    end _2",
        "    _4 = S(copy _1)",
        "    end _4",
        "    end _3",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("builds each kind of enum variant", (): void => {
    expect(
      bodyOfF(
        "enum E { U, T(i32), N { v: i32 } } fn f() { let a = E::U; let b = E::T(1); let c = E::N { v: 2 }; }",
      ),
    ).toBe(
      [
        "fn f() -> ()",
        "  let _1 a: E",
        "  let _2 b: E",
        "  let _3 c: E",
        "  bb0:",
        "    _1 = E::U",
        "    _2 = E::T(const 1)",
        "    _3 = E::N { v: const 2 }",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("builds arrays from a list and from a repeated value", (): void => {
    expect(bodyOfF("fn f(x: i32) { let a = [x, 2]; let b = [x; 3]; }")).toBe(
      [
        "fn f(_1 x: i32) -> ()",
        "  let _2 a: [i32; 2]",
        "  let _3 b: [i32; 3]",
        "  bb0:",
        "    _2 = [copy _1, const 2]",
        "    _3 = [copy _1; 3]",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("moves a value that is not Copy into what it builds", (): void => {
    expect(
      bodyOfF(
        "struct P { v: i32 } struct W { p: P } fn f(p: P) -> W { W { p: p } }",
      ),
    ).toBe(
      [
        "fn f(_1 p: P) -> W",
        "  bb0:",
        "    _0 = W { p: move _1 }",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("lowers the unit value and a const as constants", (): void => {
    expect(bodyOfF("const K: i32 = 7; fn f() { let u = (); let k = K; }")).toBe(
      [
        "fn f() -> ()",
        "  let _1 u: ()",
        "  let _2 k: i32",
        "  bb0:",
        "    _1 = const ()",
        "    _2 = const 7",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("reaches a static through a reference that a call returns", (): void => {
    expect(
      bodyOfF("struct S(i32); static Z: S = S(1); fn f() { let z = &Z; }"),
    ).toBe(
      [
        "fn f() -> ()",
        "  let _1: &S",
        "  let _2 z: &S",
        "  bb0:",
        "    _1 = call Z() -> bb1, unwind bb2",
        "  bb1:",
        "    _2 = &(*_1)",
        "    end _1",
        "    end _2",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });
});

describe("lowering method calls and operators", (): void => {
  it("borrows the receiver of a &self method", (): void => {
    expect(
      bodyOfF(
        "struct C { v: i32 } impl C { fn get(&self) -> i32 { self.v } fn add(&mut self, n: i32) {} fn into_v(self) -> i32 { self.v } } fn f(c: C) -> i32 { c.get() }",
      ),
    ).toBe(
      [
        "fn f(_1 c: C) -> i32",
        "  let _2: &C",
        "  bb0:",
        "    _2 = &_1",
        "    _0 = call C::get(copy _2) -> bb1, unwind bb2",
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("borrows a &mut self receiver after evaluating the arguments", (): void => {
    expect(
      bodyOfF(
        "struct C { v: i32 } impl C { fn get(&self) -> i32 { self.v } fn add(&mut self, n: i32) {} fn into_v(self) -> i32 { self.v } } fn f() { let mut c = C { v: 1 }; c.add(c.get()); }",
      ),
    ).toBe(
      [
        "fn f() -> ()",
        "  let _1 c: C",
        "  let _2: ()",
        "  let _3: i32",
        "  let _4: &C",
        "  let _5: &mut C",
        "  bb0:",
        "    _1 = C { v: const 1 }",
        "    _4 = &_1",
        "    _3 = call C::get(copy _4) -> bb1, unwind bb3",
        "  bb1:",
        "    _5 = &mut _1",
        "    _2 = call C::add(copy _5, copy _3) -> bb2, unwind bb3",
        "  bb2:",
        "    end _5",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb3:",
        "    resume",
      ].join("\n"),
    );
  });

  it("moves the receiver of a self method", (): void => {
    expect(
      bodyOfF(
        "struct C { v: i32 } impl C { fn get(&self) -> i32 { self.v } fn add(&mut self, n: i32) {} fn into_v(self) -> i32 { self.v } } fn f(c: C) -> i32 { c.into_v() }",
      ),
    ).toBe(
      [
        "fn f(_1 c: C) -> i32",
        "  bb0:",
        "    _0 = call C::into_v(move _1) -> bb1, unwind bb2",
        "  bb1:",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("reborrows a receiver that is already a reference", (): void => {
    expect(
      bodyOfF(
        "struct C { v: i32 } impl C { fn get(&self) -> i32 { self.v } fn add(&mut self, n: i32) {} fn into_v(self) -> i32 { self.v } } fn f(c: &C) -> i32 { c.get() }",
      ),
    ).toBe(
      [
        "fn f(_1 c: &C) -> i32",
        "  let _2: &C",
        "  bb0:",
        "    _2 = &(*_1)",
        "    _0 = call C::get(copy _2) -> bb1, unwind bb2",
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("names a call on a dyn receiver after the trait object", (): void => {
    expect(
      bodyOfF(
        "trait Tr { fn t(&self) -> i32; } fn f(d: &dyn Tr) -> i32 { d.t() }",
      ),
    ).toBe(
      [
        "fn f(_1 d: &dyn Tr) -> i32",
        "  let _2: &dyn Tr",
        "  bb0:",
        "    _2 = &(*_1)",
        "    _0 = call dyn Tr::t(copy _2) -> bb1, unwind bb2",
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("names a call through a bound after the generic parameter", (): void => {
    expect(
      bodyOfF(
        "trait Tr { fn t(&self) -> i32; } fn f<T: Tr>(d: &T) -> i32 { d.t() }",
      ),
    ).toBe(
      [
        "fn f(_1 d: &T) -> i32",
        "  let _2: &T",
        "  bb0:",
        "    _2 = &(*_1)",
        "    _0 = call T::t(copy _2) -> bb1, unwind bb2",
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("applies a unary operator to its operand", (): void => {
    expect(bodyOfF("fn f(a: i32, b: bool) { let x = -a; let y = !b; }")).toBe(
      [
        "fn f(_1 a: i32, _2 b: bool) -> ()",
        "  let _3 x: i32",
        "  let _4 y: bool",
        "  bb0:",
        "    _3 = Neg(copy _1)",
        "    _4 = Not(copy _2)",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("reads the left operand before evaluating a call on the right", (): void => {
    expect(bodyOfF("fn g() -> i32 { 1 } fn f(a: i32) -> i32 { a + g() }")).toBe(
      [
        "fn f(_1 a: i32) -> i32",
        "  let _2: i32",
        "  let _3: i32",
        "  bb0:",
        "    _2 = copy _1",
        "    _3 = call g() -> bb1, unwind bb2",
        "  bb1:",
        "    _0 = Add(copy _2, copy _3)",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });
});

describe("lowering operators that call an impl", (): void => {
  it("borrows both sides of == and calls eq", (): void => {
    expect(
      bodyOfF(
        "struct P { v: i32 } trait PartialEq { fn eq(&self, other: &Self) -> bool; } impl PartialEq for P { fn eq(&self, other: &P) -> bool { true } } fn f(a: P, b: P) -> bool { a == b }",
      ),
    ).toBe(
      [
        "fn f(_1 a: P, _2 b: P) -> bool",
        "  let _3: &P",
        "  let _4: &P",
        "  bb0:",
        "    _3 = &_1",
        "    _4 = &_2",
        "    _0 = call P::eq(copy _3, copy _4) -> bb1, unwind bb2",
        "  bb1:",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("negates the result of eq for !=", (): void => {
    expect(
      bodyOfF(
        "struct P { v: i32 } trait PartialEq { fn eq(&self, other: &Self) -> bool; } impl PartialEq for P { fn eq(&self, other: &P) -> bool { true } } fn f(a: P, b: P) -> bool { a != b }",
      ),
    ).toBe(
      [
        "fn f(_1 a: P, _2 b: P) -> bool",
        "  let _3: &P",
        "  let _4: &P",
        "  let _5: bool",
        "  bb0:",
        "    _3 = &_1",
        "    _4 = &_2",
        "    _5 = call P::eq(copy _3, copy _4) -> bb1, unwind bb2",
        "  bb1:",
        "    _0 = Not(copy _5)",
        "    end _5",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("tests the ordering that partial_cmp returns", (): void => {
    expect(
      bodyOfF(
        "struct P { v: i32 } trait PartialEq { fn eq(&self, other: &Self) -> bool; } impl PartialEq for P { fn eq(&self, other: &P) -> bool { true } } enum Ordering { Less, Equal, Greater } trait PartialOrd: PartialEq { fn partial_cmp(&self, other: &Self) -> Ordering; } impl PartialOrd for P { fn partial_cmp(&self, other: &P) -> Ordering { Ordering::Less } } fn f(a: P, b: P) -> bool { a < b }",
      ),
    ).toBe(
      [
        "fn f(_1 a: P, _2 b: P) -> bool",
        "  let _3: &P",
        "  let _4: &P",
        "  let _5: Ordering",
        "  bb0:",
        "    _3 = &_1",
        "    _4 = &_2",
        "    _5 = call P::partial_cmp(copy _3, copy _4) -> bb1, unwind bb2",
        "  bb1:",
        "    _0 = Lt(move _5)",
        "    end _5",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("borrows both sides of == through a bound", (): void => {
    expect(
      bodyOfF(
        "trait PartialEq { fn eq(&self, other: &Self) -> bool; } fn f<T: PartialEq>(a: T, b: T) -> bool { a == b }",
      ),
    ).toBe(
      [
        "fn f(_1 a: T, _2 b: T) -> bool",
        "  let _3: &T",
        "  let _4: &T",
        "  bb0:",
        "    _3 = &_1",
        "    _4 = &_2",
        "    _0 = call T::eq(copy _3, copy _4) -> bb1, unwind bb10",
        "  bb1:",
        "    end _4",
        "    end _3",
        "    drop _2 -> bb2, unwind bb11",
        "  bb2:",
        "    end _2",
        "    drop _1 -> bb3, unwind bb4",
        "  bb3:",
        "    end _1",
        "    return",
        "  bb4:",
        "    resume",
        "  bb5:",
        "    drop _1 -> bb6, unwind bb6",
        "  bb6:",
        "    end _1",
        "    goto -> bb4",
        "  bb7:",
        "    drop _2 -> bb8, unwind bb8",
        "  bb8:",
        "    end _2",
        "    goto -> bb5",
        "  bb9:",
        "    end _3",
        "    goto -> bb7",
        "  bb10:",
        "    end _4",
        "    goto -> bb9",
        "  bb11:",
        "    end _2",
        "    goto -> bb5",
      ].join("\n"),
    );
  });

  it("moves both sides of + into add", (): void => {
    expect(
      bodyOfF(
        "struct P { v: i32 } trait Add<Rhs = Self> { type Output; fn add(self, rhs: Rhs) -> Self::Output; } impl Add for P { type Output = P; fn add(self, rhs: P) -> P { rhs } } fn f(a: P, b: P) -> P { a + b }",
      ),
    ).toBe(
      [
        "fn f(_1 a: P, _2 b: P) -> P",
        "  bb0:",
        "    _0 = call P::add(move _1, move _2) -> bb1, unwind bb2",
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("moves the operand of a unary minus into neg", (): void => {
    expect(
      bodyOfF(
        "struct P { v: i32 } trait Neg { type Output; fn neg(self) -> Self::Output; } impl Neg for P { type Output = P; fn neg(self) -> P { self } } fn f(a: P) -> P { -a }",
      ),
    ).toBe(
      [
        "fn f(_1 a: P) -> P",
        "  bb0:",
        "    _0 = call P::neg(move _1) -> bb1, unwind bb2",
        "  bb1:",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("borrows the target of += mutably and calls add_assign", (): void => {
    expect(
      bodyOfF(
        "struct P { v: i32 } trait AddAssign<Rhs = Self> { fn add_assign(&mut self, rhs: Rhs); } impl AddAssign for P { fn add_assign(&mut self, rhs: P) {} } fn f(a: P, b: P) { let mut x = a; x += b; }",
      ),
    ).toBe(
      [
        "fn f(_1 a: P, _2 b: P) -> ()",
        "  let _3 x: P",
        "  let _4: ()",
        "  let _5: &mut P",
        "  bb0:",
        "    _3 = move _1",
        "    _5 = &mut _3",
        "    _4 = call P::add_assign(copy _5, move _2) -> bb1, unwind bb2",
        "  bb1:",
        "    end _5",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });
});

describe("lowering operands that a later one changes", (): void => {
  it("saves an argument before a later argument overwrites it", (): void => {
    expect(
      bodyOfF(
        "fn g(a: i32, b: i32) -> i32 { a } fn f(a: i32) -> i32 { let mut x = a; g(x, { x = 2; x }) }",
      ),
    ).toBe(
      [
        "fn f(_1 a: i32) -> i32",
        "  let _2 x: i32",
        "  let _3: i32",
        "  let _4: i32",
        "  bb0:",
        "    _2 = copy _1",
        "    _3 = copy _2",
        "    _2 = const 2",
        "    _4 = copy _2",
        "    _0 = call g(copy _3, copy _4) -> bb1, unwind bb2",
        "  bb1:",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("saves a struct field before a later field overwrites it", (): void => {
    expect(
      bodyOfF(
        "struct C { a: i32, b: i32 } fn f(a: i32) -> C { let mut x = a; C { a: x, b: { x = 2; x } } }",
      ),
    ).toBe(
      [
        "fn f(_1 a: i32) -> C",
        "  let _2 x: i32",
        "  let _3: i32",
        "  let _4: i32",
        "  bb0:",
        "    _2 = copy _1",
        "    _3 = copy _2",
        "    _2 = const 2",
        "    _4 = copy _2",
        "    _0 = C { a: copy _3, b: copy _4 }",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("saves an element before a later element overwrites it", (): void => {
    expect(
      bodyOfF("fn f(a: i32) -> [i32; 2] { let mut x = a; [x, { x = 2; x }] }"),
    ).toBe(
      [
        "fn f(_1 a: i32) -> [i32; 2]",
        "  let _2 x: i32",
        "  let _3: i32",
        "  let _4: i32",
        "  bb0:",
        "    _2 = copy _1",
        "    _3 = copy _2",
        "    _2 = const 2",
        "    _4 = copy _2",
        "    _0 = [copy _3, copy _4]",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("reads an argument before borrowing the receiver mutably", (): void => {
    expect(
      bodyOfF(
        "struct C { v: i32 } impl C { fn add(&mut self, n: i32) {} } fn f() { let mut c = C { v: 1 }; c.add(c.v); }",
      ),
    ).toBe(
      [
        "fn f() -> ()",
        "  let _1 c: C",
        "  let _2: ()",
        "  let _3: i32",
        "  let _4: &mut C",
        "  bb0:",
        "    _1 = C { v: const 1 }",
        "    _3 = copy _1.v",
        "    _4 = &mut _1",
        "    _2 = call C::add(copy _4, copy _3) -> bb1, unwind bb2",
        "  bb1:",
        "    end _4",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });
});

describe("lowering match and patterns", (): void => {
  it("tests each variant in turn and binds its payload, leaving the last arm untested", (): void => {
    expect(
      bodyOfF(
        "enum E { A(i32), B, R { v: i32 } } fn f(e: E) -> i32 { match e { E::A(n) => n, E::R { v } => v, E::B => 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 e: E) -> i32",
        "  let _2 n: i32",
        "  let _3 v: i32",
        "  bb0:",
        "    read _1",
        "    if _1 is A -> bb1, else bb2",
        "  bb1:",
        "    _2 = copy (_1 as A).0",
        "    _0 = copy _2",
        "    end _2",
        "    goto -> bb5",
        "  bb2:",
        "    if _1 is R -> bb3, else bb4",
        "  bb3:",
        "    _3 = copy (_1 as R).v",
        "    _0 = copy _3",
        "    end _3",
        "    goto -> bb5",
        "  bb4:",
        "    _0 = const 0",
        "    goto -> bb5",
        "  bb5:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("compares a literal, and both ends of a range", (): void => {
    expect(
      bodyOfF(
        "fn f(n: i32) -> i32 { match n { 1 => 10, 2..=5 => 20, _ => 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 n: i32) -> i32",
        "  bb0:",
        "    read _1",
        "    if _1 == const 1 -> bb1, else bb2",
        "  bb1:",
        "    _0 = const 10",
        "    goto -> bb6",
        "  bb2:",
        "    if _1 >= const 2 -> bb3, else bb5",
        "  bb3:",
        "    if _1 <= const 5 -> bb4, else bb5",
        "  bb4:",
        "    _0 = const 20",
        "    goto -> bb6",
        "  bb5:",
        "    _0 = const 0",
        "    goto -> bb6",
        "  bb6:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("runs a guard against the matched place and binds once it passes", (): void => {
    expect(
      bodyOfF(
        "enum E { A(i32), B, R { v: i32 } } fn f(e: E) -> i32 { match e { E::A(n) if n > 0 => n, _ => 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 e: E) -> i32",
        "  let _2: bool",
        "  let _3 n: i32",
        "  bb0:",
        "    read _1",
        "    if _1 is A -> bb1, else bb4",
        "  bb1:",
        "    _2 = Gt(copy (_1 as A).0, const 0)",
        "    if copy _2 -> bb2, else bb3",
        "  bb2:",
        "    end _2",
        "    _3 = copy (_1 as A).0",
        "    _0 = copy _3",
        "    end _3",
        "    goto -> bb5",
        "  bb3:",
        "    end _2",
        "    goto -> bb4",
        "  bb4:",
        "    _0 = const 0",
        "    goto -> bb5",
        "  bb5:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("moves nothing out of the scrutinee when a guard fails", (): void => {
    expect(
      bodyOfF(
        "struct S { n: i32 } enum W { H(S), N } fn f(w: W, c: bool) -> i32 { match w { W::H(s) if c => s.n, _ => 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 w: W, _2 c: bool) -> i32",
        "  let _3 s: S",
        "  bb0:",
        "    read _1",
        "    if _1 is H -> bb1, else bb4",
        "  bb1:",
        "    if copy _2 -> bb2, else bb3",
        "  bb2:",
        "    _3 = move (_1 as H).0",
        "    _0 = copy _3.n",
        "    end _3",
        "    goto -> bb5",
        "  bb3:",
        "    goto -> bb4",
        "  bb4:",
        "    _0 = const 0",
        "    goto -> bb5",
        "  bb5:",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("tries each alternative of an or-pattern before the next arm", (): void => {
    expect(
      bodyOfF("fn f(n: i32) -> i32 { match n { 1 | 2 => 10, _ => 0 } }"),
    ).toBe(
      [
        "fn f(_1 n: i32) -> i32",
        "  bb0:",
        "    read _1",
        "    if _1 == const 1 -> bb1, else bb2",
        "  bb1:",
        "    goto -> bb4",
        "  bb2:",
        "    if _1 == const 2 -> bb3, else bb5",
        "  bb3:",
        "    goto -> bb4",
        "  bb4:",
        "    _0 = const 10",
        "    goto -> bb6",
        "  bb5:",
        "    _0 = const 0",
        "    goto -> bb6",
        "  bb6:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it.each([
    { shape: "literals", type: "i32", place: (): string => "1 | 2" },
    { shape: "variants", type: "E", place: (): string => "E::A | E::B" },
    {
      shape: "alternatives inside one",
      type: "E",
      place: (): string => "E::C(1 | 2) | E::A",
    },
    {
      shape: "bindings",
      type: "E",
      place: (at: number): string => `E::C(x${at}) | E::D(x${at})`,
    },
    {
      shape: "bindings under a guard",
      type: "E",
      place: (at: number): string => `E::C(x${at}) | E::D(x${at})`,
      guard: " if true",
    },
  ])(
    "adds the same blocks for each independent or-pattern of $shape",
    ({ type, place, guard = "" }): void => {
      const blocks = (count: number): number => {
        const places = Array.from({ length: count }, (_, at) => place(at));
        const source = `enum E { A, B, C(i32), D(i32) } fn f(a: [${type}; ${count}]) { match a { [${places.join(", ")}]${guard} => {}, _ => {} } }`;
        return bodyOfF(source).match(/^ {2}bb\d+:/gm)?.length ?? 0;
      };

      expect(blocks(8) - blocks(6)).toBe(blocks(6) - blocks(4));
    },
  );

  it("assigns names bound at different places only after every check passes", (): void => {
    expect(
      bodyOfF(
        "enum E { A(i32), B(i32), C } fn f(a: [E; 2]) { match a { [E::A(x) | E::B(x), E::A(y) | E::B(y)] => {}, _ => {} } }",
      ),
    ).toBe(
      [
        "fn f(_1 a: [E; 2]) -> ()",
        "  let _2: usize",
        "  let _3: usize",
        "  let _4 x: i32",
        "  let _5 y: i32",
        "  bb0:",
        "    read _1",
        "    if _1[0] is A -> bb1, else bb2",
        "  bb1:",
        "    _2 = const 0",
        "    goto -> bb4",
        "  bb2:",
        "    if _1[0] is B -> bb3, else bb15",
        "  bb3:",
        "    _2 = const 1",
        "    goto -> bb4",
        "  bb4:",
        "    if _1[1] is A -> bb5, else bb6",
        "  bb5:",
        "    _3 = const 0",
        "    goto -> bb8",
        "  bb6:",
        "    if _1[1] is B -> bb7, else bb15",
        "  bb7:",
        "    _3 = const 1",
        "    goto -> bb8",
        "  bb8:",
        "    if _2 == const 0 -> bb9, else bb10",
        "  bb9:",
        "    _4 = copy (_1[0] as A).0",
        "    goto -> bb11",
        "  bb10:",
        "    _4 = copy (_1[0] as B).0",
        "    goto -> bb11",
        "  bb11:",
        "    if _3 == const 0 -> bb12, else bb13",
        "  bb12:",
        "    _5 = copy (_1[1] as A).0",
        "    goto -> bb14",
        "  bb13:",
        "    _5 = copy (_1[1] as B).0",
        "    goto -> bb14",
        "  bb14:",
        "    end _5",
        "    end _4",
        "    goto -> bb16",
        "  bb15:",
        "    goto -> bb16",
        "  bb16:",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it.each([
    {
      position: "a let",
      source: (type: string, pattern: string): string =>
        `fn f(a: ${type}) { let ${pattern} = a; }`,
    },
    {
      position: "a parameter",
      source: (type: string, pattern: string): string =>
        `fn f(${pattern}: ${type}) {}`,
    },
  ])(
    "adds the same blocks for each or-pattern of $position",
    ({ source }): void => {
      const blocks = (count: number): number => {
        const places = Array.from(
          { length: count },
          (_, at) => `E::L(x${at}) | E::R(x${at})`,
        );
        const whole = source(`[E; ${count}]`, `[${places.join(", ")}]`);
        const dump = bodyOfF(`enum E { L(i32), R(i32) } ${whole}`);
        return dump.match(/^ {2}bb\d+:/gm)?.length ?? 0;
      };

      expect(blocks(8) - blocks(6)).toBe(blocks(6) - blocks(4));
    },
  );

  it.each([
    {
      position: "an arm",
      body: "match w { W { e: E::A(s, t) | E::B(s, t) } => {} }",
    },
    {
      position: "a guarded arm",
      body: "match w { W { e: E::A(s, t) | E::B(s, t) } if g() => {}, _ => {} }",
    },
    {
      position: "a guarded arm that also borrows",
      body: "match w { W { e: E::A(&s, t) | E::B(&s, t) } if g() => {}, _ => {} }",
    },
    { position: "a let", body: "let W { e: E::A(s, t) | E::B(s, t) } = w;" },
  ])(
    "tells the alternatives apart before any name of $position moves",
    ({ body }): void => {
      const dump = bodyOfF(
        `struct S { v: i32 } enum E { A(S, S), B(S, S) } struct W { e: E } fn g() -> bool { true } fn f(w: W) { ${body} }`,
      );
      const moved = dump.indexOf("move (_1.e");

      expect(moved).toBeGreaterThan(-1);
      expect(dump.lastIndexOf("if _1.e is")).toBeLessThan(moved);
    },
  );

  it.each([
    { position: "an arm", rest: "" },
    { position: "a guarded arm", rest: " if g() => {}, _" },
  ])(
    "tells nested choices apart before their names move in $position",
    ({ rest }): void => {
      const dump = bodyOfF(
        `struct S { v: i32 } enum F { X(S), Y(S) } enum E { A(S, F), B(S, F) } struct W { e: E } fn g() -> bool { true } fn f(w: W) { match w { W { e: E::A(u, F::X(s) | F::Y(s)) | E::B(u, F::X(s) | F::Y(s)) }${rest} => {} } }`,
      );
      // Whether a later line tests the value that `line` moved part of.
      const testedAgain = dump.split("\n").some((line, at, lines) => {
        const moved = /move \((_1\.e as \w\)\.1)/.exec(line)?.[1];
        if (moved === undefined) return false;
        const block = lines.slice(at + 1);
        const end = block.findIndex((each) => each.includes("goto"));
        return block.slice(0, end).some((each) => each.includes(`if ${moved}`));
      });

      expect(dump).toContain("move (");
      expect(testedAgain).toBe(false);
      expect(dump.match(/_\d+ = move \(/g)).toHaveLength(6);
    },
  );

  it("binds after a guard from the alternative that matched, even if the guard changes the matched value", (): void => {
    const dump = bodyOfF(
      "struct W { a: [i32; 4] } fn f(mut w: W) { match w { W { a: [0, &mut d, x, _] | [&mut d, 1, _, x] } if { *d = 0; true } => {}, _ => {} } }",
    );
    const written = dump.search(/\(\*_\d+\) = const 0/);

    expect(written).toBeGreaterThan(-1);
    expect(dump.slice(written)).not.toMatch(/if _1\.a\[/);
  });

  it("binds a name that only some alternatives borrow from the one that matched, ahead of the guard", (): void => {
    expect(
      bodyOfF(
        "enum E<'a> { A(&'a i32), B(i32) } struct W<'a> { e: E<'a> } fn g(x: &i32) -> bool { true } fn f(w: W) { match w { W { e: E::A(x) | E::B(&x) } if g(x) => {}, _ => {} } }",
      ),
    ).toBe(
      [
        "fn f(_1 w: W) -> ()",
        "  let _2: usize",
        "  let _3 x: &i32",
        "  let _4: bool",
        "  bb0:",
        "    read _1",
        "    if _1.e is A -> bb1, else bb2",
        "  bb1:",
        "    _2 = const 0",
        "    goto -> bb4",
        "  bb2:",
        "    if _1.e is B -> bb3, else bb11",
        "  bb3:",
        "    _2 = const 1",
        "    goto -> bb4",
        "  bb4:",
        "    if _2 == const 0 -> bb5, else bb6",
        "  bb5:",
        "    _3 = copy (_1.e as A).0",
        "    goto -> bb7",
        "  bb6:",
        "    _3 = &(_1.e as B).0",
        "    goto -> bb7",
        "  bb7:",
        "    _4 = call g(copy _3) -> bb8, unwind bb13",
        "  bb8:",
        "    if copy _4 -> bb9, else bb10",
        "  bb9:",
        "    end _4",
        "    end _3",
        "    goto -> bb12",
        "  bb10:",
        "    end _4",
        "    end _3",
        "    goto -> bb11",
        "  bb11:",
        "    goto -> bb12",
        "  bb12:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb13:",
        "    resume",
      ].join("\n"),
    );
  });

  it("adds the same blocks for each name of an or-pattern holding others, under a guard", (): void => {
    const blocks = (count: number): number => {
      const inner = Array.from(
        { length: count },
        (_, at) => `F::X(x${at}) | F::Y(x${at})`,
      ).join(", ");
      const dump = bodyOfF(
        `enum F { X(i32), Y(i32) } enum E { A([F; ${count}]), B([F; ${count}]) } struct W { e: E } fn f(w: W) { match w { W { e: E::A([${inner}]) | E::B([${inner}]) } if true => {}, _ => {} } }`,
      );
      return dump.match(/^ {2}bb\d+:/gm)?.length ?? 0;
    };

    expect(blocks(8) - blocks(6)).toBe(blocks(6) - blocks(4));
  });

  it.each([
    { where: "at one place", pattern: "[0, mut x]" },
    { where: "at places that differ", pattern: "[0, mut x] | [mut x, 0]" },
  ])(
    "writes a guard's assignment to a mut Copy name $where into the name, not the matched value",
    ({ pattern }): void => {
      const dump = bodyOfF(
        `struct W { p: [i32; 2] } fn f(w: W) { match w { W { p: ${pattern} } if { x = 9; true } => {}, _ => {} } }`,
      );
      const local = /let (_\d+) x: i32/.exec(dump)?.[1];

      assert(local !== undefined, "Expected a local for x");
      expect(dump).toContain(`${local} = const 9`);
      expect(dump).not.toMatch(/(_1\.p\[\d\]|\(\*_\d+\)) = const 9/);
    },
  );

  it("writes a mut name that moves, at places that differ, through a mutable reference in a guard", (): void => {
    const dump = bodyOfF(
      "struct S { v: i32 } enum E { A(S), B(S) } struct W { e: E } fn f(w: W) { match w { W { e: E::A(mut s) | E::B(mut s) } if { s.v = 9; true } => {}, _ => {} } }",
    );
    const written = /into \(\*(_\d+)\)/.exec(dump)?.[1];

    assert(written !== undefined, "Expected a write through a reference");
    expect(dump).toContain(`let ${written}: &mut S`);
    expect(dump).toContain(`${written} = &mut (_1.e as A).0`);
    expect(dump).toContain(`${written} = &mut (_1.e as B).0`);
  });

  it.each([
    {
      position: "an arm",
      body: (pattern: string): string =>
        `match a { ${pattern} => {}, _ => {} }`,
      spare: ", C",
    },
    {
      position: "a final arm",
      body: (pattern: string): string => `match a { ${pattern} => {} }`,
      spare: "",
    },
    {
      position: "a let",
      body: (pattern: string): string => `let ${pattern} = a;`,
      spare: "",
    },
    {
      position: "a guarded arm",
      body: (pattern: string): string =>
        `match a { ${pattern} if true => {}, _ => {} }`,
      spare: "",
    },
  ])(
    "adds the same blocks for each or-pattern nested in another in $position",
    ({ body, spare }): void => {
      const blocks = (depth: number): number => {
        const enums = ["enum E1 { A(i32), B(i32) }"];
        let pattern = "E1::A(x) | E1::B(x)";
        for (let at = 2; at <= depth; at += 1) {
          enums.push(`enum E${at} { A(E${at - 1}), B(i32)${spare} }`);
          pattern = `E${at}::A(${pattern}) | E${at}::B(x)`;
        }
        const dump = bodyOfF(
          `${enums.join(" ")} fn f(a: E${depth}) { ${body(pattern)} }`,
        );
        return dump.match(/^ {2}bb\d+:/gm)?.length ?? 0;
      };

      expect(blocks(9) - blocks(7)).toBe(blocks(7) - blocks(5));
    },
  );

  it("reads a name through a reference in a guard when its place differs", (): void => {
    expect(
      bodyOfF(
        "struct P { p: [i32; 2], q: E } enum E { A(i32), B(i32), C } fn g(x: i32, y: i32) -> bool { true } fn f(s: P) { match s { P { p: [x, 1] | [x, 2], q: E::A(y) | E::B(y) } if g(x, y) => {}, _ => {} } }",
      ),
    ).toBe(
      [
        "fn f(_1 s: P) -> ()",
        "  let _2: usize",
        "  let _3: &i32",
        "  let _4: bool",
        "  let _5 x: i32",
        "  let _6 y: i32",
        "  bb0:",
        "    read _1",
        "    if _1.p[1] == const 1 -> bb1, else bb2",
        "  bb1:",
        "    goto -> bb4",
        "  bb2:",
        "    if _1.p[1] == const 2 -> bb3, else bb18",
        "  bb3:",
        "    goto -> bb4",
        "  bb4:",
        "    if _1.q is A -> bb5, else bb6",
        "  bb5:",
        "    _2 = const 0",
        "    goto -> bb8",
        "  bb6:",
        "    if _1.q is B -> bb7, else bb18",
        "  bb7:",
        "    _2 = const 1",
        "    goto -> bb8",
        "  bb8:",
        "    if _2 == const 0 -> bb9, else bb10",
        "  bb9:",
        "    _3 = &(_1.q as A).0",
        "    goto -> bb11",
        "  bb10:",
        "    _3 = &(_1.q as B).0",
        "    goto -> bb11",
        "  bb11:",
        "    _4 = call g(copy _1.p[0], copy (*_3)) -> bb12, unwind bb20",
        "  bb12:",
        "    if copy _4 -> bb13, else bb17",
        "  bb13:",
        "    end _4",
        "    end _3",
        "    _5 = copy _1.p[0]",
        "    if _2 == const 0 -> bb14, else bb15",
        "  bb14:",
        "    _6 = copy (_1.q as A).0",
        "    goto -> bb16",
        "  bb15:",
        "    _6 = copy (_1.q as B).0",
        "    goto -> bb16",
        "  bb16:",
        "    end _6",
        "    end _5",
        "    goto -> bb19",
        "  bb17:",
        "    end _4",
        "    end _3",
        "    goto -> bb18",
        "  bb18:",
        "    goto -> bb19",
        "  bb19:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb20:",
        "    resume",
      ].join("\n"),
    );
  });

  it("binds a reference before a guard from whichever alternative matched", (): void => {
    expect(
      bodyOfF(
        "struct P { p: [i32; 2], q: E } enum E { A(i32), B(i32), C } fn g(x: i32, y: &i32) -> bool { true } fn f(s: P) { match s { P { p: [x, 1] | [x, 2], q: E::A(&y) | E::B(&y) } if g(x, y) => {}, _ => {} } }",
      ),
    ).toBe(
      [
        "fn f(_1 s: P) -> ()",
        "  let _2: usize",
        "  let _3 y: &i32",
        "  let _4: bool",
        "  let _5 x: i32",
        "  bb0:",
        "    read _1",
        "    if _1.p[1] == const 1 -> bb1, else bb2",
        "  bb1:",
        "    goto -> bb4",
        "  bb2:",
        "    if _1.p[1] == const 2 -> bb3, else bb15",
        "  bb3:",
        "    goto -> bb4",
        "  bb4:",
        "    if _1.q is A -> bb5, else bb6",
        "  bb5:",
        "    _2 = const 0",
        "    goto -> bb8",
        "  bb6:",
        "    if _1.q is B -> bb7, else bb15",
        "  bb7:",
        "    _2 = const 1",
        "    goto -> bb8",
        "  bb8:",
        "    if _2 == const 0 -> bb9, else bb10",
        "  bb9:",
        "    _3 = &(_1.q as A).0",
        "    goto -> bb11",
        "  bb10:",
        "    _3 = &(_1.q as B).0",
        "    goto -> bb11",
        "  bb11:",
        "    _4 = call g(copy _1.p[0], copy _3) -> bb12, unwind bb17",
        "  bb12:",
        "    if copy _4 -> bb13, else bb14",
        "  bb13:",
        "    end _4",
        "    _5 = copy _1.p[0]",
        "    end _5",
        "    end _3",
        "    goto -> bb16",
        "  bb14:",
        "    end _4",
        "    end _3",
        "    goto -> bb15",
        "  bb15:",
        "    goto -> bb16",
        "  bb16:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb17:",
        "    resume",
      ].join("\n"),
    );
  });

  it("binds the same local from whichever alternative matched", (): void => {
    expect(
      bodyOfF(
        "enum T { L(i32), R(i32) } fn f(t: T) -> i32 { match t { T::L(n) | T::R(n) => n } }",
      ),
    ).toBe(
      [
        "fn f(_1 t: T) -> i32",
        "  let _2 n: i32",
        "  bb0:",
        "    read _1",
        "    if _1 is L -> bb1, else bb2",
        "  bb1:",
        "    _2 = copy (_1 as L).0",
        "    goto -> bb3",
        "  bb2:",
        "    _2 = copy (_1 as R).0",
        "    goto -> bb3",
        "  bb3:",
        "    _0 = copy _2",
        "    end _2",
        "    goto -> bb4",
        "  bb4:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("counts the positions of a slice pattern from both ends", (): void => {
    expect(
      bodyOfF(
        "fn f(a: [i32; 4]) -> i32 { match a { [first, .., last] => first + last } }",
      ),
    ).toBe(
      [
        "fn f(_1 a: [i32; 4]) -> i32",
        "  let _2 first: i32",
        "  let _3 last: i32",
        "  bb0:",
        "    read _1",
        "    _2 = copy _1[0]",
        "    _3 = copy _1[3]",
        "    _0 = Add(copy _2, copy _3)",
        "    end _3",
        "    end _2",
        "    goto -> bb1",
        "  bb1:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("binds the rest of an array as a range of it", (): void => {
    expect(bodyOfF("fn f(a: [i32; 4]) { let [h, ..rest] = a; }")).toBe(
      [
        "fn f(_1 a: [i32; 4]) -> ()",
        "  let _2 h: i32",
        "  let _3 rest: [i32; 3]",
        "  bb0:",
        "    read _1",
        "    _2 = copy _1[0]",
        "    _3 = copy _1[1..4]",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("tests a field that a struct pattern gives a literal", (): void => {
    expect(
      bodyOfF(
        "struct P { x: i32, y: i32 } fn f(p: P) -> i32 { match p { P { x: 0, y } => y, P { x, .. } => x } }",
      ),
    ).toBe(
      [
        "fn f(_1 p: P) -> i32",
        "  let _2 y: i32",
        "  let _3 x: i32",
        "  bb0:",
        "    read _1",
        "    if _1.x == const 0 -> bb1, else bb2",
        "  bb1:",
        "    _2 = copy _1.y",
        "    _0 = copy _2",
        "    end _2",
        "    goto -> bb3",
        "  bb2:",
        "    _3 = copy _1.x",
        "    _0 = copy _3",
        "    end _3",
        "    goto -> bb3",
        "  bb3:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("destructures a let", (): void => {
    expect(
      bodyOfF(
        "struct P { x: i32, y: i32 } fn f(p: P) { let P { x, y: _ } = p; }",
      ),
    ).toBe(
      [
        "fn f(_1 p: P) -> ()",
        "  let _2 x: i32",
        "  bb0:",
        "    read _1",
        "    _2 = copy _1.x",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("destructures a parameter", (): void => {
    expect(
      bodyOfF(
        "struct P { x: i32, y: i32 } fn f(P { x, y }: P) -> i32 { x + y }",
      ),
    ).toBe(
      [
        "fn f(_1: P) -> i32",
        "  let _2 x: i32",
        "  let _3 y: i32",
        "  bb0:",
        "    _2 = copy _1.x",
        "    _3 = copy _1.y",
        "    _0 = Add(copy _2, copy _3)",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("binds by reference when matching through a reference", (): void => {
    expect(
      bodyOfF(
        "enum E { A(i32), B, R { v: i32 } } fn f(e: &E) -> i32 { match e { E::A(n) => *n, _ => 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 e: &E) -> i32",
        "  let _2 n: &i32",
        "  bb0:",
        "    read _1",
        "    if (*_1) is A -> bb1, else bb2",
        "  bb1:",
        "    _2 = &((*_1) as A).0",
        "    _0 = copy (*_2)",
        "    end _2",
        "    goto -> bb3",
        "  bb2:",
        "    _0 = const 0",
        "    goto -> bb3",
        "  bb3:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("borrows the payload for a by-reference binding", (): void => {
    expect(
      bodyOfF(
        "struct S { n: i32 } enum W { H(S), N } fn f(w: W) -> i32 { match w { W::H(&s) => s.n, W::N => 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 w: W) -> i32",
        "  let _2 s: &S",
        "  bb0:",
        "    read _1",
        "    if _1 is H -> bb1, else bb2",
        "  bb1:",
        "    _2 = &(_1 as H).0",
        "    _0 = copy (*_2).n",
        "    end _2",
        "    goto -> bb3",
        "  bb2:",
        "    _0 = const 0",
        "    goto -> bb3",
        "  bb3:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("lowers if let as a match with one tested arm", (): void => {
    expect(
      bodyOfF(
        "enum E { A(i32), B, R { v: i32 } } fn f(e: E) -> i32 { if let E::A(n) = e { n } else { 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 e: E) -> i32",
        "  let _2 n: i32",
        "  bb0:",
        "    read _1",
        "    if _1 is A -> bb1, else bb2",
        "  bb1:",
        "    _2 = copy (_1 as A).0",
        "    _0 = copy _2",
        "    end _2",
        "    goto -> bb3",
        "  bb2:",
        "    _0 = const 0",
        "    goto -> bb3",
        "  bb3:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("holds a matched call result until the match is done", (): void => {
    expect(
      bodyOfF(
        "enum E { A(i32), B, R { v: i32 } } fn g(e: E) -> E { e } fn f(e: E) -> i32 { match g(e) { E::B => 1, _ => 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 e: E) -> i32",
        "  let _2: E",
        "  bb0:",
        "    _2 = call g(move _1) -> bb1, unwind bb5",
        "  bb1:",
        "    if _2 is B -> bb2, else bb3",
        "  bb2:",
        "    _0 = const 1",
        "    goto -> bb4",
        "  bb3:",
        "    _0 = const 0",
        "    goto -> bb4",
        "  bb4:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb5:",
        "    resume",
      ].join("\n"),
    );
  });

  it("falls to the next arm when a nested pattern fails", (): void => {
    expect(
      bodyOfF(
        "struct S { n: i32 } enum W { H(S), N } fn f(w: W) -> i32 { match w { W::H(S { n: 0 }) => 1, _ => 2 } }",
      ),
    ).toBe(
      [
        "fn f(_1 w: W) -> i32",
        "  bb0:",
        "    read _1",
        "    if _1 is H -> bb1, else bb3",
        "  bb1:",
        "    if (_1 as H).0.n == const 0 -> bb2, else bb3",
        "  bb2:",
        "    _0 = const 1",
        "    goto -> bb4",
        "  bb3:",
        "    _0 = const 2",
        "    goto -> bb4",
        "  bb4:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("ends only the guard temporary when a guard fails under an or-pattern", (): void => {
    expect(
      bodyOfF(
        "enum T { L(i32), R(i32) } fn f(t: T) -> i32 { match t { T::L(n) | T::R(n) if n > 0 => n, _ => 0 } }",
      ),
    ).toBe(
      [
        "fn f(_1 t: T) -> i32",
        "  let _2: bool",
        "  let _3 n: i32",
        "  let _4: bool",
        "  bb0:",
        "    read _1",
        "    if _1 is L -> bb1, else bb3",
        "  bb1:",
        "    _2 = Gt(copy (_1 as L).0, const 0)",
        "    if copy _2 -> bb2, else bb7",
        "  bb2:",
        "    end _2",
        "    _3 = copy (_1 as L).0",
        "    goto -> bb6",
        "  bb3:",
        "    if _1 is R -> bb4, else bb9",
        "  bb4:",
        "    _4 = Gt(copy (_1 as R).0, const 0)",
        "    if copy _4 -> bb5, else bb8",
        "  bb5:",
        "    end _4",
        "    _3 = copy (_1 as R).0",
        "    goto -> bb6",
        "  bb6:",
        "    _0 = copy _3",
        "    end _3",
        "    goto -> bb10",
        "  bb7:",
        "    end _2",
        "    goto -> bb9",
        "  bb8:",
        "    end _4",
        "    goto -> bb9",
        "  bb9:",
        "    _0 = const 0",
        "    goto -> bb10",
        "  bb10:",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("still reads the matched place after a match inside the guard", (): void => {
    expect(
      bodyOfF(
        "enum E { A(i32), B } fn f(e: E) -> i32 { match e { E::A(n) if match n > 0 { true if n > 5 => true, _ => false } && n > 1 => n, _ => 0 } }",
      ),
    ).toContain("Gt(copy (_1 as A).0, const 1)");
  });
});

describe("lowering drops", (): void => {
  it("drops a value with a Drop impl where its scope ends", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } fn f() { let d = D { v: 1 }; }",
      ),
    ).toBe(
      [
        "fn f() -> ()",
        "  let _1 d: D",
        "  bb0:",
        "    _1 = D { v: const 1 }",
        "    drop _1 -> bb1, unwind bb2",
        "  bb1:",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("drops in reverse order of declaration, parameters last", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } fn f(a: D) { let b = D { v: 1 }; }",
      ),
    ).toBe(
      [
        "fn f(_1 a: D) -> ()",
        "  let _2 b: D",
        "  bb0:",
        "    _2 = D { v: const 1 }",
        "    drop _2 -> bb1, unwind bb6",
        "  bb1:",
        "    end _2",
        "    drop _1 -> bb2, unwind bb3",
        "  bb2:",
        "    end _1",
        "    return",
        "  bb3:",
        "    resume",
        "  bb4:",
        "    drop _1 -> bb5, unwind bb5",
        "  bb5:",
        "    end _1",
        "    goto -> bb3",
        "  bb6:",
        "    end _2",
        "    goto -> bb4",
      ].join("\n"),
    );
  });

  it("drops a binding again after it was moved, and leaves the check to move analysis", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } fn take(d: D) {} fn f(a: D) { take(a); }",
      ),
    ).toBe(
      [
        "fn f(_1 a: D) -> ()",
        "  let _2: ()",
        "  bb0:",
        "    _2 = call take(move _1) -> bb1, unwind bb4",
        "  bb1:",
        "    end _2",
        "    drop _1 -> bb2, unwind bb3",
        "  bb2:",
        "    end _1",
        "    return",
        "  bb3:",
        "    resume",
        "  bb4:",
        "    drop _1 -> bb5, unwind bb5",
        "  bb5:",
        "    end _1",
        "    goto -> bb3",
      ].join("\n"),
    );
  });

  it("does not drop the value being returned", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } fn f(a: D) -> D { a }",
      ),
    ).toBe(
      [
        "fn f(_1 a: D) -> D",
        "  bb0:",
        "    _0 = move _1",
        "    drop _1 -> bb1, unwind bb5",
        "  bb1:",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
        "  bb3:",
        "    drop _0 -> bb4, unwind bb4",
        "  bb4:",
        "    end _0",
        "    goto -> bb2",
        "  bb5:",
        "    end _1",
        "    goto -> bb3",
      ].join("\n"),
    );
  });

  it("drops a discarded result at the end of its statement", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } fn make() -> D { D { v: 1 } } fn f() { make(); }",
      ),
    ).toBe(
      [
        "fn f() -> ()",
        "  let _1: D",
        "  bb0:",
        "    _1 = call make() -> bb1, unwind bb3",
        "  bb1:",
        "    drop _1 -> bb2, unwind bb3",
        "  bb2:",
        "    end _1",
        "    return",
        "  bb3:",
        "    resume",
      ].join("\n"),
    );
  });

  it("drops a struct, an enum and an array that hold a droppable value", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } struct W { d: D } enum E { S(D), N } fn f(w: W, e: E, a: [D; 2]) {}",
      ),
    ).toBe(
      [
        "fn f(_1 w: W, _2 e: E, _3 a: [D; 2]) -> ()",
        "  bb0:",
        "    drop _3 -> bb1, unwind bb9",
        "  bb1:",
        "    end _3",
        "    drop _2 -> bb2, unwind bb10",
        "  bb2:",
        "    end _2",
        "    drop _1 -> bb3, unwind bb4",
        "  bb3:",
        "    end _1",
        "    return",
        "  bb4:",
        "    resume",
        "  bb5:",
        "    drop _1 -> bb6, unwind bb6",
        "  bb6:",
        "    end _1",
        "    goto -> bb4",
        "  bb7:",
        "    drop _2 -> bb8, unwind bb8",
        "  bb8:",
        "    end _2",
        "    goto -> bb5",
        "  bb9:",
        "    end _3",
        "    goto -> bb7",
        "  bb10:",
        "    end _2",
        "    goto -> bb5",
      ].join("\n"),
    );
  });

  it("drops the names of one pattern in reverse when a call throws", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } struct W { a: D, b: D } fn g() {} fn f(w: W) { let W { a, b } = w; g(); }",
      ),
    ).toBe(
      [
        "fn f(_1 w: W) -> ()",
        "  let _2 a: D",
        "  let _3 b: D",
        "  let _4: ()",
        "  bb0:",
        "    read _1",
        "    _2 = move _1.a",
        "    _3 = move _1.b",
        "    _4 = call g() -> bb1, unwind bb10",
        "  bb1:",
        "    end _4",
        "    drop _3 -> bb2, unwind bb12",
        "  bb2:",
        "    end _3",
        "    drop _2 -> bb3, unwind bb13",
        "  bb3:",
        "    end _2",
        "    drop _1 -> bb4, unwind bb5",
        "  bb4:",
        "    end _1",
        "    return",
        "  bb5:",
        "    resume",
        "  bb6:",
        "    drop _1 -> bb7, unwind bb7",
        "  bb7:",
        "    end _1",
        "    goto -> bb5",
        "  bb8:",
        "    drop _2 -> bb9, unwind bb9",
        "  bb9:",
        "    end _2",
        "    goto -> bb6",
        "  bb10:",
        "    drop _3 -> bb11, unwind bb11",
        "  bb11:",
        "    end _3",
        "    goto -> bb8",
        "  bb12:",
        "    end _3",
        "    goto -> bb8",
        "  bb13:",
        "    end _2",
        "    goto -> bb6",
      ].join("\n"),
    );
  });

  it("does not drop plain structs, plain enums or references", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } struct P { v: i32 } enum E { A(i32), B } fn f(p: P, e: E, r: &D) {}",
      ),
    ).toBe(
      [
        "fn f(_1 p: P, _2 e: E, _3 r: &D) -> ()",
        "  bb0:",
        "    end _3",
        "    end _2",
        "    end _1",
        "    return",
      ].join("\n"),
    );
  });

  it("drops a value of a generic type", (): void => {
    expect(bodyOfF("fn f<T>(x: T) {}")).toBe(
      [
        "fn f(_1 x: T) -> ()",
        "  bb0:",
        "    drop _1 -> bb1, unwind bb2",
        "  bb1:",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("drops a trait object", (): void => {
    expect(bodyOfF("trait S { fn a(&self); } fn f(d: dyn S) {}")).toBe(
      [
        "fn f(_1 d: dyn S) -> ()",
        "  bb0:",
        "    drop _1 -> bb1, unwind bb2",
        "  bb1:",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("decides a generic struct by its type argument", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } struct B<T> { v: T } fn f(a: B<D>, b: B<i32>) {}",
      ),
    ).toBe(
      [
        "fn f(_1 a: B<D>, _2 b: B<i32>) -> ()",
        "  bb0:",
        "    end _2",
        "    drop _1 -> bb1, unwind bb2",
        "  bb1:",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("settles whether a recursive type needs dropping", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } enum L { Cons(i32, L), Nil } enum M { Cons(D, M), Nil } fn f(a: L, b: M) {}",
      ),
    ).toBe(
      [
        "fn f(_1 a: L, _2 b: M) -> ()",
        "  bb0:",
        "    drop _2 -> bb1, unwind bb2",
        "  bb1:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb2:",
        "    resume",
      ].join("\n"),
    );
  });

  it("drops a payload bound by a match arm when the arm ends", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } enum E { S(D), N } fn f(e: E) { match e { E::S(d) => {}, E::N => {} } }",
      ),
    ).toBe(
      [
        "fn f(_1 e: E) -> ()",
        "  let _2 d: D",
        "  bb0:",
        "    read _1",
        "    if _1 is S -> bb1, else bb3",
        "  bb1:",
        "    _2 = move (_1 as S).0",
        "    drop _2 -> bb2, unwind bb9",
        "  bb2:",
        "    end _2",
        "    goto -> bb4",
        "  bb3:",
        "    goto -> bb4",
        "  bb4:",
        "    drop _1 -> bb5, unwind bb6",
        "  bb5:",
        "    end _1",
        "    return",
        "  bb6:",
        "    resume",
        "  bb7:",
        "    drop _1 -> bb8, unwind bb8",
        "  bb8:",
        "    end _1",
        "    goto -> bb6",
        "  bb9:",
        "    end _2",
        "    goto -> bb7",
      ].join("\n"),
    );
  });

  it("replaces the old value when a binding is overwritten", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } fn f(a: D) { let mut x = a; x = D { v: 2 }; }",
      ),
    ).toBe(
      [
        "fn f(_1 a: D) -> ()",
        "  let _2 x: D",
        "  let _3: D",
        "  bb0:",
        "    _2 = move _1",
        "    _3 = D { v: const 2 }",
        "    replace _2 = move _3 -> bb1, unwind bb10",
        "  bb1:",
        "    drop _3 -> bb2, unwind bb12",
        "  bb2:",
        "    end _3",
        "    drop _2 -> bb3, unwind bb13",
        "  bb3:",
        "    end _2",
        "    drop _1 -> bb4, unwind bb5",
        "  bb4:",
        "    end _1",
        "    return",
        "  bb5:",
        "    resume",
        "  bb6:",
        "    drop _1 -> bb7, unwind bb7",
        "  bb7:",
        "    end _1",
        "    goto -> bb5",
        "  bb8:",
        "    drop _2 -> bb9, unwind bb9",
        "  bb9:",
        "    end _2",
        "    goto -> bb6",
        "  bb10:",
        "    drop _3 -> bb11, unwind bb11",
        "  bb11:",
        "    end _3",
        "    goto -> bb8",
        "  bb12:",
        "    end _3",
        "    goto -> bb8",
        "  bb13:",
        "    end _2",
        "    goto -> bb6",
      ].join("\n"),
    );
  });

  it("replaces the old value of a field written through a reference", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } struct W { d: D } fn f(w: &mut W, d: D) { w.d = d; }",
      ),
    ).toBe(
      [
        "fn f(_1 w: &mut W, _2 d: D) -> ()",
        "  bb0:",
        "    into (*_1).d",
        "    replace (*_1).d = move _2 -> bb1, unwind bb4",
        "  bb1:",
        "    drop _2 -> bb2, unwind bb3",
        "  bb2:",
        "    end _2",
        "    end _1",
        "    return",
        "  bb3:",
        "    resume",
        "  bb4:",
        "    drop _2 -> bb5, unwind bb5",
        "  bb5:",
        "    end _2",
        "    goto -> bb3",
      ].join("\n"),
    );
  });
});

/** The functions of `source` that are lowered, when it may not analyze
 * cleanly, and how many errors it has. */
function loweredFrom(source: string): {
  readonly errors: number;
  readonly lowered: readonly string[];
} {
  const { tokens } = tokenize(source);
  const { program } = parse(tokens);
  assert(isSome(program), "Parse failed");
  const analysis = analyze(program.value, tokens);
  const errors = analysis.diagnostics.filter((d) => d.severity === "error");
  const mir = buildMir(
    analysis.program,
    analysis.facts,
    analysis.dropImplApplies,
    analysis.typeDecls,
  );
  return {
    errors: errors.length,
    lowered: mir.bodies.map((body) => body.name),
  };
}

describe("lowering a program with analysis errors", (): void => {
  it("leaves out a function with a type error and lowers the rest", (): void => {
    expect(loweredFrom("fn f() -> i32 { true } fn g() -> i32 { 1 }")).toEqual({
      errors: 1,
      lowered: ["g"],
    });
  });

  it("leaves out a method with an error and keeps the others in its impl", (): void => {
    expect(
      loweredFrom(
        "struct S { v: i32 } impl S { fn bad(&self) -> i32 { missing } fn good(&self) -> i32 { self.v } } fn f() {}",
      ),
    ).toEqual({ errors: 1, lowered: ["good", "f"] });
  });

  it("leaves out a function whose signature names an unknown type", (): void => {
    expect(loweredFrom("fn f(x: Nope) {} fn g() {}")).toEqual({
      errors: 1,
      lowered: ["g"],
    });
  });

  it("keeps a function whose only error is inside a nested function", (): void => {
    expect(loweredFrom("fn f() { fn g() -> i32 { true } }")).toEqual({
      errors: 1,
      lowered: ["f"],
    });
  });

  it("keeps a nested function when the error is in the one around it", (): void => {
    expect(loweredFrom("fn f() -> i32 { fn g() {} true }")).toEqual({
      errors: 1,
      lowered: ["g"],
    });
  });

  it("lowers a function that only has warnings", (): void => {
    expect(loweredFrom("struct T { v: i32 } fn f<T>(x: T) {}")).toEqual({
      errors: 0,
      lowered: ["f"],
    });
  });

  it("lowers a function that reads from a declaration with an error", (): void => {
    expect(
      loweredFrom("struct S { v: Nope } fn f(s: S) { let x = s.v; }"),
    ).toEqual({ errors: 1, lowered: ["f"] });
  });

  it("lowers every function when the error is outside them all", (): void => {
    expect(loweredFrom("const K: i32 = true; fn f() {}")).toEqual({
      errors: 1,
      lowered: ["f"],
    });
  });
});

describe("lowering the remaining values and calls", (): void => {
  it("lowers float, char and string literals to constants", (): void => {
    const lowered = bodyOfF(
      `fn f() { let a = 1.5; let b = 'x'; let c = "y"; }`,
    );
    expect(lowered).toContain("    _1 = const 1.5\n");
    expect(lowered).toContain("    _2 = const 'x'\n");
    expect(lowered).toContain('    _3 = const "y"\n');
  });

  it("lowers a function used as a value to a constant naming it", (): void => {
    expect(bodyOfF("fn g() {} fn f() { let h = g; }")).toContain(
      "    _1 = const g\n",
    );
  });

  it("calls through a local holding a function", (): void => {
    expect(bodyOfF("fn g(x: i32) {} fn f() { let h = g; h(1); }")).toContain(
      "= call copy _1(const 1) ->",
    );
  });

  it("reads a called local before an argument can replace it", (): void => {
    expect(
      bodyOfF("fn g(x: i32) {} fn f() { let mut h = g; h({ h = g; 1 }); }"),
    ).toMatch(/_3 = copy _1\n[\s\S]*_1 = const g[\s\S]*call copy _3\(/);
  });

  it("calls an associated function by name", (): void => {
    expect(
      bodyOfF(
        "struct S {} impl S { fn make() -> i32 { 1 } } fn f() { S::make(); }",
      ),
    ).toContain("= call S::make() ->");
  });

  it("builds a tuple from its elements", (): void => {
    const lowered = bodyOfF("fn f(a: i32) { let t = (a, 2); let u = (a,); }");
    expect(lowered).toContain(" = (copy _1, const 2)\n");
    expect(lowered).toContain(" = (copy _1,)\n");
  });

  it("builds each form of range from its bounds", (): void => {
    const lowered = bodyOfF(
      "fn f(a: i32) { let r = a..2; let s = ..=a; let t = a..; }",
    );
    expect(lowered).toContain(" = copy _1..const 2\n");
    expect(lowered).toContain(" = ..=copy _1\n");
    expect(lowered).toContain(" = copy _1..\n");
  });

  it("declares a local without assigning it for a let with no value", (): void => {
    expect(mirOf("fn f() { let x: i32; let _; }")).toEqual([
      [
        "fn f() -> ()",
        "  let _1 x: i32",
        "  bb0:",
        "    end _1",
        "    return",
      ].join("\n"),
    ]);
  });

  it("takes the fields a struct spread leaves out from its base", (): void => {
    expect(
      bodyOfF(
        "struct S {} struct P<T> { a: i32, b: i32, c: T } fn f(p: P<S>) { let q: P<S> = P { a: 1, ..p }; }",
      ),
    ).toContain(" = P { a: const 1, b: copy _1.b, c: move _1.c }\n");
  });

  it("evaluates the written fields of a spread before its base", (): void => {
    expect(
      bodyOfF(
        "struct P { a: i32, b: i32 } fn g() -> i32 { 1 } fn h() -> P { P { a: 1, b: 2 } } fn f() { let q = P { a: g(), ..h() }; }",
      ),
    ).toMatch(/call g\(\)[\s\S]*call h\(\)/);
  });
});

describe("lowering programs found in review", (): void => {
  it("copies an index held in a field into a local of its own", (): void => {
    const lowered = bodyOfF(
      "struct S { i: usize } fn f(a: [i32; 3], s: S) -> i32 { a[s.i] }",
    );
    expect(lowered).toContain("    _3 = copy _2.i\n    _0 = copy _1[_3] ->");
  });

  it("copies an index reached through a reference", (): void => {
    const lowered = bodyOfF("fn f(a: [i32; 3], r: &usize) -> i32 { a[*r] }");
    expect(lowered).toContain("    _3 = copy (*_2)\n    _0 = copy _1[_3] ->");
  });

  it("keeps the index of a write when the right side reassigns it", (): void => {
    const lowered = bodyOfF(
      "fn f(mut a: [i32; 3]) { let mut i: usize = 0; a[i] = { i = 1; 5 }; }",
    );
    expect(lowered).toContain("    _3 = copy _2\n    check _1[_3] ->");
  });

  it("reads a by-value receiver before an argument can replace it", (): void => {
    const lowered = bodyOfF(
      "trait T { fn m(self, x: i32); } impl T for i32 { fn m(self, x: i32) {} } fn f() { let mut s = 1; s.m({ s = 2; 0 }); }",
    );
    expect(lowered).toMatch(
      /_3 = copy _1\n {4}_1 = const 2\n[\s\S]*m\(copy _3, /,
    );
  });

  it("lowers an associated constant to a constant naming it", (): void => {
    expect(
      bodyOfF(
        "struct S {} impl S { const N: i32 = 3; } fn f() -> i32 { S::N }",
      ),
    ).toContain("    _0 = const S::N\n");
  });

  it("lowers a read of a constant whose declaration has an error", (): void => {
    expect(
      loweredFrom(
        "struct P { a: i32 } const K: P = P { a: 1 }; fn f() { let x = K; }",
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
  });

  it("stores unit for an assignment used as a value", (): void => {
    expect(bodyOfF("fn f() { let mut x = 1; let u = (x = 2); }")).toContain(
      "    _1 = const 2\n    _2 = const ()\n",
    );
  });

  it("checks the index before destructuring an element", (): void => {
    expect(
      bodyOfF(
        "struct S { x: i32 } impl Copy for S {} trait Copy {} fn f(a: [S; 2], i: usize) { let S { x } = a[i]; }",
      ),
    ).toContain("    check _1[_2] ->");
  });

  it("checks the index before spreading an element", (): void => {
    expect(
      bodyOfF(
        "struct S { x: i32, y: i32 } fn f(a: [S; 2], i: usize) { let s = S { x: 1, ..a[i] }; }",
      ),
    ).toContain("    check _1[_2] ->");
  });
});

describe("lowering programs raised in review comments", (): void => {
  it("stores unit for control flow used as a value", (): void => {
    const lowered = bodyOfF(
      `fn f() { let u = if true {} else {}; let w = {}; }`,
    );
    expect(lowered).toContain(`_1 = const ()`);
    expect(lowered).toContain(`_2 = const ()`);
  });
  it("holds on to a reference that later code replaces", (): void => {
    expect(
      bodyOfF(
        `fn f() { let mut a = 1; let mut b = 2; let mut r = &mut a; *r += { r = &mut b; 7 }; }`,
      ),
    ).toMatch(/(_\d) = copy _3\n[\s\S]*_3 = &mut _2\n[\s\S]*\(\*\1\) = Add\(/);
    expect(
      bodyOfF(
        `struct C {} impl C { fn m(&self, x: i32) {} } fn f() { let a = C {}; let b = C {}; let mut r = &a; r.m({ r = &b; 0 }); }`,
      ),
    ).toMatch(/(_\d) = copy _3\n[\s\S]*_3 = &_2\n[\s\S]*= &\(\*\1\)/);
    expect(
      bodyOfF(
        `fn f() { let mut a = [1, 2]; let mut b = [3, 4]; let mut r = &mut a; r[{ r = &mut b; let k: usize = 0; k }] = 5; }`,
      ),
    ).toMatch(
      /(_\d) = copy _3\n[\s\S]*_3 = &mut _2\n[\s\S]*\(\*\1\)\[_\d\] = const 5/,
    );
  });
  it("tests which alternative of an irrefutable pattern to bind", (): void => {
    const lowered = bodyOfF(
      `enum E { A(i32), B(i32) } fn f(e: E) { let E::A(n) | E::B(n) = e; }`,
    );
    expect(lowered).toContain(`if _1 is A ->`);
    expect(
      bodyOfF("enum E { A(i32), B(i32) } fn f(E::A(n) | E::B(n): E) {}"),
    ).toContain("if _1 is A ->");
  });
  it("moves a place named on its own", (): void => {
    const lowered = bodyOfF(`struct P { x: i32 } fn f(p: P) { p; }`);
    expect(lowered).toContain(`_2 = move _1`);
    expect(bodyOfF("struct P { x: i32 } fn f(p: P) { p.x; }")).toContain(
      "_2 = copy _1.x",
    );
  });
  it("declares each name of a pattern that has no value", (): void => {
    const lowered = bodyOfF(`struct S { x: i32 } fn f() { let S { x }: S; }`);
    expect(lowered).toContain(`let _1 x: i32`);
    expect(lowered).toContain(`end _1`);
  });
  it("borrows the referent for a borrowing name matched against a reference", (): void => {
    const lowered = bodyOfF(
      `fn f() { let x = 1; let y = match &x { &name => name }; }`,
    );
    expect(lowered).toContain(`&(*_3)`);
  });
  it("calls the impl of an operator applied to references", (): void => {
    const lowered = bodyOfF(
      `struct Pt { x: i32 } trait Add<Rhs = Self> { type Output; fn add(self, rhs: Rhs) -> Self::Output; } impl Add for Pt { type Output = Pt; fn add(self, o: Pt) -> Pt { o } } fn f(a: &Pt, b: &Pt) { let c = a + b; }`,
    );
    expect(lowered).toContain(`call Pt::add(copy _1, copy _2) ->`);
    expect(
      bodyOfF(
        "struct Pt { x: i32 } trait Neg { type Output; fn neg(self) -> Self::Output; } impl Neg for Pt { type Output = Pt; fn neg(self) -> Pt { self } } fn f(a: &Pt) { let c = -a; }",
      ),
    ).toContain("call Pt::neg(copy _1) ->");
    expect(
      bodyOfF(
        "struct Pt { x: i32 } trait AddAssign<Rhs = Self> { fn add_assign(&mut self, rhs: Rhs); } impl AddAssign for Pt { fn add_assign(&mut self, o: Pt) {} } fn f(mut a: &mut Pt, b: Pt) { a += b; }",
      ),
    ).toMatch(/&mut \(\*_1\)[\s\S]*call Pt::add_assign\(/);
  });
  it("leaves out the function whose own signature names an unknown trait", (): void => {
    expect(loweredFrom("fn bad<T: Missing>() {} fn f() {}")).toEqual({
      errors: 1,
      lowered: ["f"],
    });
    expect(loweredFrom("fn f() { fn bad<T: Missing>() {} }")).toEqual({
      errors: 1,
      lowered: ["f"],
    });
  });
  it("drops a value whose type shares its name with an outer one", (): void => {
    // Shadowing draws a warning, which `analyzeSource` does not accept.
    const { tokens } = tokenize(
      "trait Drop { fn drop(&mut self); } struct D {} impl Drop for D { fn drop(&mut self) {} } struct S { d: D } struct W { s: S } fn f() { struct S { w: W } fn g(x: S) {} }",
    );
    const parsed = parse(tokens);
    assert(isSome(parsed.program), "Expected the program to parse");
    const analysis = analyze(parsed.program.value, tokens);
    const mir = buildMir(
      analysis.program,
      analysis.facts,
      analysis.dropImplApplies,
      analysis.typeDecls,
    );
    const g = mir.bodies.find((body) => body.name === "g");
    assert(g !== undefined, "Expected a function named g");
    expect(verified(g)).toContain("drop _1");
  });
  it("checks an outer index before evaluating the next one", (): void => {
    expect(
      bodyOfF(
        `fn g() -> usize { 0 } fn f(a: [[i32; 2]; 2], i: usize) -> i32 { a[i][g()] }`,
      ),
    ).toMatch(/check _1\[_2\] ->[\s\S]*call g\(\)/);
  });
  it("checks an indexed receiver before evaluating the arguments", (): void => {
    expect(
      bodyOfF(
        `struct C {} impl C { fn m(&self, x: i32) {} } fn g() -> i32 { 0 } fn f(a: [C; 2], i: usize) { a[i].m(g()); }`,
      ),
    ).toMatch(/check _1\[_2\] ->[\s\S]*call g\(\)/);
  });
  it("lets the sigil of a rest binding decide how it borrows", (): void => {
    const lowered = bodyOfF(
      `fn f() { let mut arr = [1, 2]; match &mut arr { [..&tail] => {} } }`,
    );
    expect(lowered).toContain(`_3 = &(*_2)[0..2]`);
  });
});

describe("lowering programs raised in a second review", (): void => {
  it("holds a constant index in a local", (): void => {
    const lowered = bodyOfF(
      `struct S {} impl S { const N: usize = 1; } fn f(a: [i32; 3]) -> i32 { a[S::N] }`,
    );
    expect(lowered).toContain(`const S::N`);
    expect(lowered).toContain(`_1[_`);
  });
  it("goes to the next arm when a guard fails under an or-pattern", (): void => {
    expect(
      bodyOfF(
        `fn g() -> bool { false } fn f(n: i32) -> i32 { match n { 1..=3 | 2..=4 if g() => 1, _ => 0 } }`,
      ),
    ).toMatch(
      /if copy _\d -> bb\d+, else (bb\d+)[\s\S]*if copy _\d -> bb\d+, else (bb\d+)[\s\S]*\1:\n {4}end _\d\n {4}goto -> (bb\d+)[\s\S]*\2:\n {4}end _\d\n {4}goto -> \3\n/,
    );
  });
  it("tests what was matched even if a guard replaces it", (): void => {
    const byValue = bodyOfF(
      "fn f(mut n: i32) -> i32 { match n { 1 if { n = 2; false } => 10, 1 => 20, _ => 30 } }",
    );
    expect(byValue).toMatch(/(_\d+) = copy _1\n/);
    expect(byValue).not.toMatch(/if _1 /);
    const throughReference = bodyOfF(
      "fn f() { let a = 1; let b = 2; let mut r = &a; match *r { 1 if { r = &b; false } => {} 1 => {} _ => {} } }",
    );
    expect(throughReference).not.toMatch(/if \(\*_3\) /);
  });
  it("lowers a match whose only arm is guarded after an earlier error", (): void => {
    expect(
      loweredFrom(
        "struct S { v: Nope } fn f(s: S) { match s.v { _ if true => {} } }",
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
    expect(
      loweredFrom(
        "struct S { v: Nope } fn f(s: S) { match s.v { _ if true => {}, _ if false => {} } }",
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
  });
  it("leaves out a drop method whose impl is rejected", (): void => {
    const lowered = loweredFrom(
      "trait Drop { fn drop(&mut self); } enum E { A } impl Drop for E { fn drop(&mut self) {} } fn f() {}",
    );
    expect(lowered).toEqual({ errors: 1, lowered: ["f"] });
  });
  it("leaves out a second function of the same name", (): void => {
    expect(loweredFrom("fn g() {} fn g() {} fn f() {}")).toEqual({
      errors: 1,
      lowered: ["g", "f"],
    });
  });
  it("drops and ends what is still live when an operation throws", (): void => {
    expect(
      bodyOfF(
        "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } fn g() {} fn f(d: D) { g(); }",
      ),
    ).toBe(
      [
        "fn f(_1 d: D) -> ()",
        "  let _2: ()",
        "  bb0:",
        "    _2 = call g() -> bb1, unwind bb4",
        "  bb1:",
        "    end _2",
        "    drop _1 -> bb2, unwind bb3",
        "  bb2:",
        "    end _1",
        "    return",
        "  bb3:",
        "    resume",
        "  bb4:",
        "    drop _1 -> bb5, unwind bb5",
        "  bb5:",
        "    end _1",
        "    goto -> bb3",
      ].join("\n"),
    );
  });

  it("drops the remaining values when a drop throws", (): void => {
    const lowered = bodyOfF(
      "trait Drop { fn drop(&mut self); } struct D { v: i32 } impl Drop for D { fn drop(&mut self) {} } fn f(a: D, b: D) {}",
    );
    expect(lowered).toContain("drop _2 -> bb1, unwind bb6");
    expect(lowered).toContain("  bb6:\n    end _2\n    goto -> bb4");
  });
});

describe("lowering programs raised in a third review", (): void => {
  it("reads the declaration of a struct spread that is coerced to a trait object", (): void => {
    const lowered = bodyOfF(
      `trait Tr { fn m(&self); } struct S { x: i32, y: i32 } impl Tr for S { fn m(&self) {} } fn f(s: S) { let d: dyn Tr = S { x: 1, ..s }; }`,
    );
    expect(lowered).toContain(`y: copy _1.y`);
  });
  it("lowers a struct pattern on a value whose type failed", (): void => {
    expect(
      loweredFrom(
        `struct S { v: Nope } struct P { x: i32 } fn f(s: S) { match s.v { P { x } => {} } }`,
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
    expect(
      loweredFrom(
        `struct S { v: Nope } struct P { x: i32 } fn f(s: S) { match s.v { P { x: y } => {} } }`,
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
  });
  it("lowers a tuple struct pattern on a value whose type failed", (): void => {
    expect(
      loweredFrom(
        `struct S { v: Nope } struct P(i32); fn f(s: S) { match s.v { P(x) => {} } }`,
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
    expect(
      loweredFrom(
        `struct S { v: Nope } enum E { A(i32), B } fn f(s: S) { match s.v { E::A(n) => {} _ => {} } }`,
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
  });
  it("lowers an array pattern on a value whose type failed", (): void => {
    expect(
      loweredFrom(`struct S { v: Nope } fn f(s: S) { let [x] = s.v; }`),
    ).toEqual({ errors: 1, lowered: ["f"] });
    expect(
      loweredFrom(
        `struct S { v: Nope } fn f(s: S) { match s.v { [a, b] => {} } }`,
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
    expect(
      loweredFrom(
        `struct S { v: Nope } fn f(s: S) { match s.v { [a, ..r] => {} } }`,
      ),
    ).toEqual({ errors: 1, lowered: ["f"] });
  });
  it("ends a statement's temporaries before the name it binds when unwinding", (): void => {
    const lowered = bodyOfF(
      `trait Drop { fn drop(&mut self); } struct D {} impl Drop for D { fn drop(&mut self) {} } fn make() -> D { D {} } fn build(a: D, b: D) -> D { D {} } fn f() { let x = build(make(), make()); }`,
    );
    const second = /_(\d+) = call make\(\)[\s\S]*_(\d+) = call make\(\)/.exec(
      lowered,
    );
    const bound = /_(\d+) = call build\(/.exec(lowered);
    expect(unwoundFrom(lowered, Number(second?.[2]))).toEqual([
      `_${second?.[1]}`,
      `_${bound?.[1]}`,
    ]);
  });
  it("drops a value already written to a result or a name when unwinding", (): void => {
    const returned = bodyOfF(
      `trait Drop { fn drop(&mut self); } struct D {} impl Drop for D { fn drop(&mut self) {} } fn f(d: D) -> D { D {} }`,
    );
    expect(unwoundFrom(returned, 1)).toEqual(["_0"]);
    const branched = bodyOfF(
      `trait Drop { fn drop(&mut self); } struct D {} impl Drop for D { fn drop(&mut self) {} } fn f(e: D) { let x = match e { a => D {} }; }`,
    );
    const written = /_(\d+) = D \{/.exec(branched);
    const bound = /let _(\d+) a: D/.exec(branched);
    expect(unwoundFrom(branched, Number(bound?.[1]))).toContain(
      `_${written?.[1]}`,
    );
  });
});
