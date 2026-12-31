import { describe, expect, it } from "vitest";

import { messageOf, type Diagnostic } from "../diagnostics/index.js";
import { buildMir } from "../mir/build.js";
import type { Span } from "../span.js";
import { assert } from "../assert.js";
import { isSome } from "../option.js";
import { analyzeSource } from "../testing/analyze-source.js";
import { checkMoves } from "./move-analysis.js";

const PRELUDE =
  "struct S { v: i32 } fn take(s: S) {} fn both(a: S, b: S) {} fn yes(s: S) -> bool { true } enum Choice { A(S), B } fn eat(e: Choice) {} fn look(s: &S) {} fn poke(s: &mut S) {} struct P { a: S, b: S } struct O { p: P, n: i32 } fn pair(p: P) {} fn see(p: &P) {} fn give(p: P) -> S { S { v: 1 } } trait Drop { fn drop(&mut self); } struct G { a: S, b: S } impl Drop for G { fn drop(&mut self) {} } struct W { g: G } struct Q { p: P } fn hold(g: G) {} enum Ch { L, M, R } fn eaten_field(s: S) -> bool { true } enum Pick { L(S), R(S) } fn eaten(p: P) -> bool { true } ";

interface Report {
  readonly message: string;
  /** Offsets into the function under test. */
  readonly at: number;
  readonly movedAt: readonly number[];
}

function offset(span: Span): number {
  return span.start - PRELUDE.length;
}

function reportOf(diagnostic: Diagnostic): Report {
  assert(isSome(diagnostic.span), "Expected the diagnostic to have a span");
  return {
    message: messageOf(diagnostic),
    at: offset(diagnostic.span.value),
    movedAt: diagnostic.relatedSpans.map((related) => offset(related.span)),
  };
}

function reports(source: string): readonly Report[] {
  const { program, facts, dropImplApplies, tokens } = analyzeSource(
    PRELUDE + source,
  );
  const mir = buildMir(program, facts, dropImplApplies);
  return checkMoves(mir, tokens, dropImplApplies).map(reportOf);
}

const MOVED = "use of moved value `s`";
const POSSIBLY =
  "use of possibly-moved value `s`: moved on some paths but not others";

describe("checking moves on the MIR", (): void => {
  it.each([
    {
      use: "a second call",
      source: "fn f(s: S) { take(s); take(s); }",
      at: 27,
      movedAt: 18,
    },
    {
      use: "a second argument",
      source: "fn f(s: S) { both(s, s); }",
      at: 21,
      movedAt: 18,
    },
    {
      use: "a call after a let",
      source: "fn f(s: S) { let t = s; take(s); }",
      at: 29,
      movedAt: 21,
    },
    {
      use: "a third call, reporting only the second",
      source: "fn f(s: S) { take(s); take(s); take(s); }",
      at: 27,
      movedAt: 18,
    },
    {
      use: "a call after both branches moved it",
      source:
        "fn f(s: S, c: bool) { if c { take(s); } else { take(s); } take(s); }",
      at: 63,
      movedAt: 34,
    },
  ])("rejects $use as a use of a moved value", ({ source, at, movedAt }) => {
    expect(reports(source)).toEqual([
      { message: MOVED, at, movedAt: [movedAt] },
    ]);
  });

  it.each([
    {
      path: "one branch of an if",
      source: "fn f(s: S, c: bool) { if c { take(s); } take(s); }",
      at: 45,
    },
    {
      path: "one arm of a match",
      source:
        "fn f(s: S, n: i32) { match n { 0 => take(s), _ => {} } take(s); }",
      at: 60,
    },
    {
      path: "the right side of &&",
      source: "fn f(s: S, c: bool) { let b = c && yes(s); take(s); }",
      at: 48,
    },
  ])(
    "rejects a use after a move on $path as possibly moved",
    ({ source, at }) => {
      expect(reports(source)).toEqual([{ message: POSSIBLY, at, movedAt: [] }]);
    },
  );

  it.each([
    {
      shape: "a move in each branch",
      source: "fn f(s: S, c: bool) { if c { take(s); } else { take(s); } }",
    },
    {
      shape: "a move in each arm",
      source: "fn f(s: S, n: i32) { match n { 0 => take(s), _ => take(s) } }",
    },
    {
      shape: "a shadowing binding of the same name",
      source: "fn f(s: S) { let s = s; take(s); }",
    },
    {
      shape: "a Copy value used again",
      source: "fn f(n: i32) -> i32 { let m = n; n + m + n }",
    },
  ])("accepts $shape", ({ source }) => {
    expect(reports(source)).toEqual([]);
  });

  it.each([
    {
      use: "a shared borrow",
      source: "fn f(s: S) { take(s); let r = &s; }",
      at: 31,
    },
    {
      use: "a borrowed argument",
      source: "fn f(s: S) { take(s); look(&s); }",
      at: 28,
    },
    {
      use: "a borrow of a field",
      source: "fn f(s: S) { take(s); let r = &s.v; }",
      at: 31,
    },
    {
      use: "a read of a field",
      source: "fn f(s: S) { take(s); let n = s.v; }",
      at: 30,
    },
    {
      use: "a match on a struct",
      source: "fn f(s: S) { take(s); match s { S { v } => {} } }",
      at: 28,
    },
    {
      use: "a match that binds nothing",
      source: "fn f(s: S) { take(s); match s { _ => {} } }",
      at: 28,
    },
    {
      use: "a destructuring let",
      source: "fn f(s: S) { take(s); let S { v } = s; }",
      at: 36,
    },
    {
      use: "a let that binds nothing",
      source: "fn f(s: S) { take(s); let _ = s; }",
      at: 30,
    },
    {
      use: "a name on its own",
      source: "fn f(s: S) { take(s); s; }",
      at: 22,
    },
  ])("rejects $use after a move", ({ source, at }) => {
    expect(reports(source)).toEqual([{ message: MOVED, at, movedAt: [18] }]);
  });

  it.each([
    {
      use: "a mutable borrow",
      source: "fn f(mut s: S) { take(s); poke(&mut s); }",
      name: "s",
      at: 36,
      movedAt: 22,
    },
    {
      use: "a match on an enum",
      source:
        "fn f(e: Choice) { eat(e); match e { Choice::A(x) => {}, Choice::B => {} } }",
      name: "e",
      at: 32,
      movedAt: 22,
    },
    {
      use: "an if let",
      source: "fn f(e: Choice) { eat(e); if let Choice::A(x) = e {} }",
      name: "e",
      at: 48,
      movedAt: 22,
    },
    {
      use: "an assignment from itself",
      source: "fn f() { let mut s = S { v: 1 }; take(s); s = s; }",
      name: "s",
      at: 46,
      movedAt: 38,
    },
  ])("rejects $use after a move of $name", ({ source, name, at, movedAt }) => {
    const message = `use of moved value \`${name}\``;
    expect(reports(source)).toEqual([{ message, at, movedAt: [movedAt] }]);
  });

  it.each([
    {
      use: "a call",
      source: "fn f() { let s: S; take(s); }",
      name: "s",
      at: 24,
    },
    {
      use: "a borrow",
      source: "fn f() { let s: S; look(&s); }",
      name: "s",
      at: 25,
    },
    {
      use: "a read of a field",
      source: "fn f() { let s: S; let n = s.v; }",
      name: "s",
      at: 27,
    },
    {
      use: "a match that binds nothing",
      source: "fn f() { let s: S; match s { _ => {} } }",
      name: "s",
      at: 25,
    },
    {
      use: "a read of a Copy value",
      source: "fn f() { let n: i32; let m = n; }",
      name: "n",
      at: 29,
    },
    {
      use: "a compound assignment",
      source: "fn f() { let mut n: i32; n += 1; }",
      name: "n",
      at: 25,
    },
    {
      use: "a second call, reporting only the first",
      source: "fn f() { let s: S; take(s); take(s); }",
      name: "s",
      at: 24,
    },
  ])("rejects $use before initialization", ({ source, name, at }) => {
    const message = `use of uninitialized binding \`${name}\``;
    expect(reports(source)).toEqual([{ message, at, movedAt: [] }]);
  });

  it("rejects a use after initializing in only one branch", (): void => {
    const source =
      "fn f(c: bool) { let mut s: S; if c { s = S { v: 1 }; } take(s); }";
    const message =
      "use of possibly-uninitialized binding `s`: initialized on some paths but not others";

    expect(reports(source)).toEqual([{ message, at: 60, movedAt: [] }]);
  });

  it("rejects a use after assigning a moved value in only one branch", (): void => {
    const source =
      "fn f(c: bool) { let mut s = S { v: 1 }; take(s); if c { s = S { v: 2 }; } take(s); }";

    expect(reports(source)).toEqual([
      { message: POSSIBLY, at: 79, movedAt: [] },
    ]);
  });

  it.each([
    {
      shape: "a use after assigning a moved value",
      source:
        "fn f() { let mut s = S { v: 1 }; take(s); s = S { v: 2 }; take(s); }",
    },
    {
      shape: "a move and an assignment in one branch",
      source:
        "fn f(c: bool) { let mut s = S { v: 1 }; if c { take(s); s = S { v: 2 }; } take(s); }",
    },
    {
      shape: "a later initialization",
      source: "fn f() { let mut s: S; s = S { v: 1 }; take(s); }",
    },
    {
      shape: "an initialization in each branch",
      source:
        "fn f(c: bool) { let mut s: S; if c { s = S { v: 1 }; } else { s = S { v: 2 }; } take(s); }",
    },
  ])("accepts $shape", ({ source }) => {
    expect(reports(source)).toEqual([]);
  });

  it("accepts a use after assigning a moved value that has a Drop impl", (): void => {
    const source =
      "struct D {} impl Drop for D { fn drop(&mut self) {} } fn sink(d: D) {} " +
      "fn f() { let mut d = D {}; sink(d); d = D {}; sink(d); }";

    expect(reports(source)).toEqual([]);
  });

  const partly = (name: string, moved: string): string =>
    `use of partially moved value \`${name}\`: \`${moved}\` was moved out`;

  it.each([
    {
      use: "a call taking the whole struct",
      source: "fn f(p: P) { take(p.a); pair(p); }",
      message: partly("p", "p.a"),
      at: 29,
      movedAt: 18,
    },
    {
      use: "a borrow of the whole struct",
      source: "fn f(p: P) { take(p.a); see(&p); }",
      message: partly("p", "p.a"),
      at: 29,
      movedAt: 18,
    },
    {
      use: "a call after both fields were moved, naming the first",
      source: "fn f(p: P) { take(p.a); take(p.b); pair(p); }",
      message: partly("p", "p.a"),
      at: 40,
      movedAt: 18,
    },
    {
      use: "a call taking a partially moved inner struct",
      source: "fn f(o: O) { take(o.p.a); pair(o.p); }",
      message: partly("o.p", "o.p.a"),
      at: 31,
      movedAt: 18,
    },
    {
      use: "a call after both branches moved the same field",
      source:
        "fn f(c: bool, p: P) { if c { take(p.a); } else { take(p.a); } pair(p); }",
      message: partly("p", "p.a"),
      at: 67,
      movedAt: 34,
    },
    {
      use: "a call after a destructuring let took a field",
      source: "fn f(p: P) { let P { a, .. } = p; pair(p); }",
      message: partly("p", "p.a"),
      at: 39,
      movedAt: 21,
    },
    {
      use: "a call after a match arm took a field",
      source: "fn f(p: P) { match p { P { a, .. } => {} } pair(p); }",
      message: partly("p", "p.a"),
      at: 48,
      movedAt: 27,
    },
    {
      use: "a match that binds nothing on a partially moved struct",
      source: "fn f(p: P) { let t = p.a; match p { _ => {} } }",
      message: partly("p", "p.a"),
      at: 32,
      movedAt: 21,
    },
    {
      use: "a destructuring of an array already taken apart, once",
      source: "fn f(a: [S; 2]) { let [x, y] = a; let [z, w] = a; }",
      message: partly("a", "a.0"),
      at: 47,
      movedAt: 23,
    },
    {
      use: "a let taking the other field of a partially moved struct",
      source: "fn f(p: P) { take(p.a); let P { b, .. } = p; }",
      message: partly("p", "p.a"),
      at: 42,
      movedAt: 18,
    },
    {
      use: "a let taking another element of a partially moved array",
      source: "fn f(a: [S; 3]) { let [x, ..] = a; let [.., z] = a; }",
      message: partly("a", "a.0"),
      at: 49,
      movedAt: 23,
    },
    {
      use: "a second move of the same field",
      source: "fn f(p: P) { take(p.a); take(p.a); }",
      message: "use of moved value `p.a`",
      at: 29,
      movedAt: 18,
    },
    {
      use: "a borrow of a moved field",
      source: "fn f(p: P) { take(p.a); look(&p.a); }",
      message: "use of moved value `p.a`",
      at: 30,
      movedAt: 18,
    },
    {
      use: "a read inside a moved field",
      source: "fn f(p: P) { take(p.a); let n = p.a.v; }",
      message: "cannot use `p.a.v`: `p.a` was moved out",
      at: 32,
      movedAt: 18,
    },
    {
      use: "a move of a field of a moved inner struct",
      source: "fn f(o: O) { pair(o.p); take(o.p.a); }",
      message: "cannot use `o.p.a`: `o.p` was moved out",
      at: 29,
      movedAt: 18,
    },
    {
      use: "a move of a field of a moved struct",
      source: "fn f(p: P) { pair(p); take(p.a); }",
      message: "use of moved value `p`",
      at: 27,
      movedAt: 18,
    },
    {
      use: "an assignment to a field of a moved struct",
      source:
        "fn f() { let mut p = P { a: S { v: 1 }, b: S { v: 2 } }; pair(p); p.a = S { v: 3 }; }",
      message: "use of moved value `p`",
      at: 66,
      movedAt: 62,
    },
  ])("rejects $use", ({ source, message, at, movedAt }) => {
    expect(reports(source)).toEqual([{ message, at, movedAt: [movedAt] }]);
  });

  it.each([
    {
      use: "a borrow of a moved element",
      source: "fn f(a: [S; 2]) { let [x, ..] = a; look(&a[0]); }",
      message: "use of moved value `a.0`",
      at: 41,
      movedAt: 23,
    },
    {
      use: "a borrow of an element moved from the end",
      source: "fn f(a: [S; 3]) { let [.., x] = a; look(&a[2]); }",
      message: "use of moved value `a.2`",
      at: 41,
      movedAt: 27,
    },
    {
      use: "a borrow of an element the rest took",
      source: "fn f(a: [S; 3]) { let [x, ..r] = a; look(&a[1]); }",
      message: "use of moved value `a.1`",
      at: 42,
      movedAt: 28,
    },
    {
      use: "a call taking the whole",
      source: "fn f(a: [S; 2]) { let [x, ..] = a; let b = a; }",
      message: partly("a", "a.0"),
      at: 43,
      movedAt: 23,
    },
    {
      use: "a borrow at a computed index",
      source: "fn f(a: [S; 2], i: usize) { let [x, ..] = a; look(&a[i]); }",
      message: partly("a", "a.0"),
      at: 51,
      movedAt: 33,
    },
    {
      use: "a read at a computed index",
      source: "fn f(a: [S; 2], i: usize) { let [x, ..] = a; let n = a[i].v; }",
      message: partly("a", "a.0"),
      at: 53,
      movedAt: 33,
    },
  ])(
    "rejects $use of a partially moved array",
    ({ source, message, at, movedAt }) => {
      expect(reports(source)).toEqual([{ message, at, movedAt: [movedAt] }]);
    },
  );

  it("rejects an assignment to a field before initialization", (): void => {
    const source = "fn f() { let mut p: P; p.a = S { v: 3 }; }";
    const message = "use of uninitialized binding `p`";

    expect(reports(source)).toEqual([{ message, at: 23, movedAt: [] }]);
  });

  it.each([
    {
      shape: "a move of each field",
      source: "fn f(p: P) { take(p.a); take(p.b); }",
    },
    {
      shape: "a borrow of a sibling field",
      source: "fn f(p: P) { take(p.a); look(&p.b); }",
    },
    {
      shape: "a read of a sibling field",
      source: "fn f(p: P) { take(p.a); let n = p.b.v; }",
    },
    {
      shape: "a read of a field beside a moved inner struct",
      source: "fn f(o: O) { take(o.p.a); take(o.p.b); let n = o.n; }",
    },
    {
      shape: "a borrow of a field a destructuring let left",
      source: "fn f(p: P) { let P { a, .. } = p; look(&p.b); }",
    },
    {
      shape: "a borrow of a field a match arm left",
      source: "fn f(p: P) { match p { P { a, .. } => {} } look(&p.b); }",
    },
    {
      shape: "a call after a match that bound nothing",
      source: "fn f(p: P) { match p { _ => {} } pair(p); }",
    },
    {
      shape: "a borrow of an unmoved element",
      source: "fn f(a: [S; 2]) { let [x, ..] = a; look(&a[1]); }",
    },
    {
      shape: "a field read through an unmoved element",
      source: "fn f(a: [S; 2]) { let [x, ..] = a; let n = a[1].v; }",
    },
    {
      shape: "a borrow of an element before one moved from the end",
      source: "fn f(a: [S; 3]) { let [.., x] = a; look(&a[0]); }",
    },
  ])("accepts $shape", ({ source }) => {
    expect(reports(source)).toEqual([]);
  });

  it("rejects an assignment to a field of a struct its value moved", (): void => {
    const source = "fn f(mut p: P) { p.a = give(p); }";

    expect(reports(source).map((report) => report.message)).toEqual([
      "use of moved value `p`",
    ]);
  });

  it.each([
    {
      target: "a field of a struct a block then takes",
      source: "fn f(mut o: O) { o.n += { let m = o; 1 }; }",
      name: "o",
      at: 17,
      movedAt: 34,
    },
    {
      target: "an element of an array a block then takes",
      source: "fn f(mut a: [i32; 2]) { a[0] += { let b = a; 1 }; }",
      name: "a",
      at: 24,
      movedAt: 42,
    },
    {
      target: "a field of a struct a call then takes",
      source: "fn f(mut o: O) { o.n += count(o); } fn count(o: O) -> i32 { 1 }",
      name: "o",
      at: 17,
      movedAt: 30,
    },
  ])(
    "rejects a compound assignment to $target",
    ({ source, name, at, movedAt }) => {
      const message = `use of moved value \`${name}\``;

      expect(reports(source)).toEqual([{ message, at, movedAt: [movedAt] }]);
    },
  );

  it.each([
    {
      use: "a field taken out of a Drop type by a call",
      source: "fn f(g: G) { take(g.a); }",
      message: "cannot move `g.a` out of `G` because it implements `Drop`",
      at: 18,
    },
    {
      use: "a let pattern on a Drop type",
      source: "fn f(g: G) { let G { a, .. } = g; }",
      message: "cannot move `g.a` out of `G` because it implements `Drop`",
      at: 21,
    },
    {
      use: "a match arm on a Drop type",
      source: "fn f(g: G) { match g { G { a, .. } => {} } }",
      message: "cannot move `g.a` out of `G` because it implements `Drop`",
      at: 27,
    },
    {
      use: "an if let on a Drop type",
      source: "fn f(g: G) { if let G { a, .. } = g {} }",
      message: "cannot move `g.a` out of `G` because it implements `Drop`",
      at: 24,
    },
    {
      use: "a parameter pattern on a Drop type",
      source: "fn f(G { a, .. }: G) {}",
      message: "cannot move `a` out of `G` because it implements `Drop`",
      at: 9,
    },
    {
      use: "a nested match pattern on a Drop type",
      source: "fn f(w: W) { match w { W { g: G { a, .. } } => {} } }",
      message: "cannot move `w.g.a` out of `G` because it implements `Drop`",
      at: 34,
    },
    {
      use: "a field of a mut binding taken by a call",
      source: "fn f(mut p: P) { take(p.a); }",
      message:
        "cannot move `p.a` out of `mut` binding `p`; moving a field out of a `mut` binding is not supported yet",
      at: 22,
    },
    {
      use: "a let pattern on a mut binding",
      source: "fn f(mut p: P) { let P { a, .. } = p; }",
      message:
        "cannot move `p.a` out of `mut` binding `p`; moving a field out of a `mut` binding is not supported yet",
      at: 25,
    },
    {
      use: "a match arm on a mut binding",
      source: "fn f(mut p: P) { match p { P { a, .. } => {} } }",
      message:
        "cannot move `p.a` out of `mut` binding `p`; moving a field out of a `mut` binding is not supported yet",
      at: 31,
    },
    {
      use: "an element of a mut array",
      source: "fn f(mut a: [S; 2]) { let [x, ..] = a; }",
      message:
        "cannot move `a.0` out of `mut` binding `a`; moving a field out of a `mut` binding is not supported yet",
      at: 27,
    },
    {
      use: "a rest of a mut array",
      source: "fn f(mut a: [S; 3]) { let [_, ..tail] = a; }",
      message:
        "cannot move `a[..]` out of `mut` binding `a`; moving a field out of a `mut` binding is not supported yet",
      at: 32,
    },
    {
      use: "a match arm on a tuple struct with a Drop impl",
      source:
        "struct T(S, S); impl Drop for T { fn drop(&mut self) {} } fn f(t: T) { match t { T(a, _) => {} } }",
      message: "cannot move `t.0` out of `T` because it implements `Drop`",
      at: 83,
    },
    {
      use: "an element taken at a constant index",
      source: "fn f(a: [S; 2]) { take(a[0]); }",
      message:
        "cannot move out of `a[_]`; borrow the element with `&` or destructure the array with a pattern",
      at: 23,
    },
    {
      use: "an element taken at a computed index",
      source: "fn f(a: [S; 2], i: usize) { take(a[i]); }",
      message:
        "cannot move out of `a[_]`; borrow the element with `&` or destructure the array with a pattern",
      at: 33,
    },
    {
      use: "an element taken by a let",
      source: "fn f(a: [S; 2]) { let t = a[0]; }",
      message:
        "cannot move out of `a[_]`; borrow the element with `&` or destructure the array with a pattern",
      at: 26,
    },
    {
      use: "an element taken through a reference",
      source: "fn f(r: &[S; 2]) { take(r[0]); }",
      message:
        "cannot move out of `r[_]`; borrow the element with `&` or destructure the array with a pattern",
      at: 24,
    },
    {
      use: "a field of an element",
      source: "fn f(a: [P; 2]) { take(a[0].a); }",
      message: "cannot move out of `a[_].a`; borrow it with `&a[_].a` instead",
      at: 23,
    },
    {
      use: "a match arm on an element",
      source: "fn f(a: [P; 2]) { match a[0] { P { a, .. } => {} } }",
      message: "cannot move out of `a[_].a`; borrow it with `&a[_].a` instead",
      at: 35,
    },
    {
      use: "a method taking self called through a reference",
      source: "fn f(r: &P) { r.consume(); } impl P { fn consume(self) {} }",
      message: "cannot move `*r` out of a reference",
      at: 14,
    },
    {
      use: "a struct update taking a field of a mut binding",
      source: "fn f(mut x: P) { let y = P { a: S { v: 1 }, ..x }; }",
      message:
        "cannot move `x.b` out of `mut` binding `x`; moving a field out of a `mut` binding is not supported yet",
      at: 25,
    },
    {
      use: "a whole referent passed to a call",
      source: "fn f(r: &S) { take(*r); }",
      message: "cannot move `*r` out of a reference",
      at: 19,
    },
    {
      use: "a whole referent bound by a let",
      source: "fn f(r: &S) { let t = *r; }",
      message: "cannot move `*r` out of a reference",
      at: 22,
    },
    {
      use: "a field reached through a reference",
      source: "fn f(r: &P) { take(r.a); }",
      message: "cannot move out of `r.a`; borrow it with `&r.a` instead",
      at: 19,
    },
    {
      use: "a field reached through two levels of a reference",
      source: "fn f(p: &Q) { take(p.p.a); }",
      message: "cannot move out of `p.p.a`; borrow it with `&p.p.a` instead",
      at: 19,
    },
    {
      use: "a let pattern on a dereferenced struct",
      source: "fn f(r: &P) { let P { a, .. } = *r; }",
      message: "cannot move out of `r.a`; borrow it with `&r.a` instead",
      at: 22,
    },
    {
      use: "a match arm on a dereferenced enum",
      source:
        "fn f(r: &Choice) { match *r { Choice::A(x) => {}, Choice::B => {} } }",
      message: "cannot move `*r` out of a reference",
      at: 40,
    },
    {
      use: "an array pattern on a dereferenced array",
      source: "fn f(r: &[S; 2]) { let [x, ..] = *r; }",
      message: "cannot move `*r` out of a reference",
      at: 24,
    },
  ])("rejects $use", ({ source, message, at }) => {
    expect(reports(source)).toEqual([{ message, at, movedAt: [] }]);
  });

  it("rejects a move out of a Drop type without also calling it moved", (): void => {
    const source = "fn f(g: G) { take(g.a); hold(g); }";

    expect(reports(source).map((report) => report.message)).toEqual([
      "cannot move `g.a` out of `G` because it implements `Drop`",
    ]);
  });

  it.each([
    {
      shape: "a Copy field read out of a Drop type",
      source: "fn f(g: G) { let n = g.a.v; }",
    },
    {
      shape: "a borrow of a field of a Drop type",
      source: "fn f(g: G) { look(&g.a); }",
    },
    {
      shape: "a pattern on a Drop type that binds no field",
      source: "fn f(g: G) { match g { G { .. } => {} } }",
    },
    {
      shape: "a pattern that discards a field of a Drop type",
      source: "fn f(g: G) { let G { a: _, .. } = g; }",
    },
    {
      shape: "a move of a whole Drop value",
      source: "fn f(g: G) { hold(g); }",
    },
    {
      shape: "a move of a whole mut binding",
      source: "fn f(mut p: P) { pair(p); }",
    },
    {
      shape: "a borrow of a field of a mut binding",
      source: "fn f(mut p: P) { look(&p.a); }",
    },
    {
      shape: "a Copy value read at an index",
      source: "fn f(a: [S; 2]) { let n = a[0].v; }",
    },
    {
      shape: "a match on a reference, which binds by reference",
      source: "fn f(r: &P) { match r { P { a, .. } => {} } }",
    },
    {
      shape: "a let pattern on a reference",
      source: "fn f(r: &P) { let P { a, .. } = r; }",
    },
  ])("accepts $shape", ({ source }) => {
    expect(reports(source)).toEqual([]);
  });

  it.each([
    {
      use: "a binding passed to a call",
      source:
        "fn f(w: O) { match w { O { p, .. } if eaten(p) => {}, _ => {} } }",
      message: "cannot move `p` in its match guard: the arm is not chosen yet",
      at: 44,
    },
    {
      use: "a binding a later arm binds again",
      source:
        "fn f(p: P) { match p { P { a, .. } if yes(a) => {}, P { a, .. } => {} } }",
      message: "cannot move `a` in its match guard: the arm is not chosen yet",
      at: 42,
    },
    {
      use: "a binding taken by a let",
      source:
        "fn f(p: P) { match p { P { a, .. } if { let t = a; true } => {}, _ => {} } }",
      message: "cannot move `a` in its match guard: the arm is not chosen yet",
      at: 48,
    },
    {
      use: "an enum payload",
      source:
        "fn f(e: Choice) { match e { Choice::A(x) if yes(x) => {}, _ => {} } }",
      message: "cannot move `x` in its match guard: the arm is not chosen yet",
      at: 48,
    },
    {
      use: "a binding of the whole value",
      source: "fn f(s: S) { match s { t if yes(t) => {}, _ => {} } }",
      message: "cannot move `t` in its match guard: the arm is not chosen yet",
      at: 32,
    },
  ])("rejects a guard moving $use", ({ source, message, at }) => {
    expect(reports(source)).toEqual([{ message, at, movedAt: [] }]);
  });

  it("rejects a use in a later arm of a value a guard moved", (): void => {
    const source =
      "fn f(p: P, t: S) { match p { P { a, .. } if yes(t) => {}, _ => take(t) } }";

    expect(reports(source)).toEqual([
      { message: "use of moved value `t`", at: 68, movedAt: [48] },
    ]);
  });

  it("rejects a later arm testing a field of a value a guard moved", (): void => {
    const source =
      "fn f(o: O) { match o { O { n: 0, .. } if eaten_o(o) => {} O { n: 1, .. } => {} _ => {} } } fn eaten_o(o: O) -> bool { true }";

    expect(reports(source).map((report) => report.message)).toEqual([
      "use of possibly-moved value `o`: moved on some paths but not others",
    ]);
  });

  it.each([
    {
      shape: "a guard reading a binding's field",
      source:
        "fn f(p: P) { match p { P { a, .. } if a.v > 0 => take(a), _ => {} } }",
    },
    {
      shape: "a guard borrowing a binding",
      source:
        "fn f(p: P) { match p { P { a, .. } if { look(&a); true } => take(a), _ => {} } }",
    },
    {
      shape: "a guard moving a value no later arm uses",
      source:
        "fn f(p: P, t: S) { match p { P { a, .. } if yes(t) => {}, _ => {} } }",
    },
    {
      shape: "a guard moving the matched value that no later arm reads",
      source:
        "fn f(o: O) { match o { O { n: 0, .. } if eaten_o(o) => {} _ => {} } } fn eaten_o(o: O) -> bool { true }",
    },
  ])("accepts $shape", ({ source }) => {
    expect(reports(source)).toEqual([]);
  });

  it("rejects a guard moving an or-pattern binding only once", (): void => {
    const source =
      "fn f(a: Pick) { match a { Pick::L(x) | Pick::R(x) if yes(x) => {}, _ => {} } }";

    expect(reports(source).map((report) => report.message)).toEqual([
      "cannot move `x` in its match guard: the arm is not chosen yet",
    ]);
  });

  it.each([
    {
      shape: "a field moved in one branch",
      source: "fn f(c: bool, p: P) { if c { take(p.a); } }",
    },
    {
      shape: "a field moved in one match arm",
      source: "fn f(n: Ch, p: P) { match n { Ch::L => take(p.a), _ => {} } }",
    },
    {
      shape: "a field of a field matched in one branch",
      source:
        "fn f(c: bool, q: Q) { if c { match q.p { P { a, .. } => take(a) } } }",
    },
    {
      shape: "a value initialized in one branch",
      source: "fn f(c: bool) { let mut s: S; if c { s = S { v: 1 }; } }",
    },
  ])("leaves $shape to drop placement", ({ source }) => {
    expect(reports(source)).toEqual([]);
  });

  it.each([
    {
      shape: "a rest of Copy elements taken from a mut array",
      source:
        "fn f() { let mut a = [1, 2, 3]; a = [4, 5, 6]; let [x, ..rest] = a; }",
    },
    {
      shape: "a rest of Copy elements taken in one branch",
      source: "fn f(c: bool, a: [i32; 4]) { if c { let [h, ..rest] = a; } }",
    },
    {
      shape: "a rest of Copy elements taken twice",
      source: "fn f(a: [i32; 4]) { let [h, ..rest] = a; let [x, ..more] = a; }",
    },
    {
      shape: "a struct update that takes only Copy fields",
      source:
        "fn f(o: O, p: P) { let x = O { p, ..o }; let y = o.n; let z = o.p.a; }",
    },
    {
      shape: "a struct update that replaces the field already moved",
      source: "fn f(p: P) { take(p.a); let y = P { a: S { v: 1 }, ..p }; }",
    },
    {
      shape: "a struct update taking only Copy fields of an element",
      source:
        "struct I { x: i32, y: i32 } fn f(a: [I; 2], i: usize) { let s = I { x: 1, ..a[i] }; }",
    },
    {
      shape: "a let that binds nothing of a field behind a reference",
      source: "fn f(r: &P) { let _ = r.a; }",
    },
    {
      shape: "a match binding a Copy field of a field behind a reference",
      source: "fn f(r: &P) { match r.a { S { v } => {} } }",
    },
  ])("accepts $shape", ({ source }) => {
    expect(reports(source)).toEqual([]);
  });

  it("rejects a computed index that may be unset when its own assignment sets it", (): void => {
    const source =
      "fn f(c: bool, mut a: [i32; 3]) { let mut i: usize; if c { i = 0; } a[i] = { i = 1; 5 }; }";

    expect(reports(source)).toEqual([
      {
        message:
          "use of possibly-uninitialized binding `i`: initialized on some paths but not others",
        at: 69,
        movedAt: [],
      },
    ]);
  });

  it("rejects writing through a reference that only its own index sets", (): void => {
    const source =
      "fn f(c: bool) { let mut a = [1, 2]; let mut b = [3, 4]; let mut r; if c { r = &mut a; } r[{ r = &mut b; let k: usize = 0; k }] = 5; }";

    expect(reports(source)).toEqual([
      {
        message:
          "use of possibly-uninitialized binding `r`: initialized on some paths but not others",
        at: 88,
        movedAt: [],
      },
    ]);
  });

  it.each([
    {
      use: "a call after the only arm of a match moved it",
      source:
        "fn f(s: S, c: bool) { match c { _ => { let t = s; } } take(s); }",
      message: "use of moved value `s`",
    },
    {
      use: "a move out through a mutable reference",
      source: "fn f(r: &mut S) { take(*r); }",
      message: "cannot move `*r` out of a reference",
    },
    {
      use: "an element read of an array a let moved",
      source: "fn f(a: [i32; 3]) { let b = a; let n = a[0]; }",
      message: "use of moved value `a`",
    },
    {
      use: "an element read of an array a call moved",
      source:
        "fn f(a: [i32; 3]) { count(a); let n = a[0]; } fn count(a: [i32; 3]) {}",
      message: "use of moved value `a`",
    },
    {
      use: "a field read of an element of a moved array",
      source: "fn f(a: [S; 2]) { let b = a; let n = a[0].v; }",
      message: "use of moved value `a`",
    },
    {
      use: "a second move of a generic value",
      source: "fn keep<T>(t: T) {} fn f<T>(x: T) { keep(x); keep(x); }",
      message: "use of moved value `x`",
    },
    {
      use: "a second move in a method of an impl inside a function",
      source:
        "fn outer() { impl S { fn consume(self) { take(self); take(self); } } }",
      message: "use of moved value `self`",
    },
    {
      use: "a second move of a self receiver",
      source: "impl S { fn consume(self) { take(self); take(self); } }",
      message: "use of moved value `self`",
    },
    {
      use: "a use of a by-value method receiver",
      source:
        "impl S { fn consume(self) {} } fn f(s: S) { s.consume(); take(s); }",
      message: "use of moved value `s`",
    },
    {
      use: "a use of a value negated by its Neg impl",
      source:
        "trait Neg { fn neg(self) -> Self; } impl Neg for S { fn neg(self) -> Self { self } } fn f(s: S) { let t = -s; take(s); }",
      message: "use of moved value `s`",
    },
    {
      use: "a field moved out of a &self receiver",
      source: "impl P { fn leak(&self) { take(self.a); } }",
      message: "cannot move out of `self.a`; borrow it with `&self.a` instead",
    },
  ])("rejects $use", ({ source, message }) => {
    expect(reports(source).map((report) => report.message)).toEqual([message]);
  });

  it("tags a use after a move as a borrow check error", (): void => {
    const { program, facts, dropImplApplies, tokens } = analyzeSource(
      `${PRELUDE}fn f(s: S) { take(s); take(s); }`,
    );
    const mir = buildMir(program, facts, dropImplApplies);

    expect(
      checkMoves(mir, tokens, dropImplApplies).map((each) => each.code),
    ).toEqual(["HEDGE-BORROW-CHECK-003"]);
  });

  it(
    "checks a long run of branches without redoing what follows each one",
    { timeout: 10_000 },
    (): void => {
      const moves = Array.from(
        { length: 200 },
        (_, i) =>
          `let s${i} = S { v: 1 }; if c { take(s${i}); } else { take(s${i}); }`,
      ).join(" ");

      expect(reports(`fn f(c: bool) { ${moves} }`)).toEqual([]);
    },
  );
});
