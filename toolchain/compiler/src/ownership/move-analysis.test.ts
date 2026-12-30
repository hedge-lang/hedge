import { describe, expect, it } from "vitest";

import { messageOf, type Diagnostic } from "../diagnostics/index.js";
import { buildMir } from "../mir/build.js";
import type { Span } from "../span.js";
import { assert } from "../assert.js";
import { isSome } from "../option.js";
import { analyzeSource } from "../testing/analyze-source.js";
import { checkMoves } from "./move-analysis.js";

const PRELUDE =
  "struct S { v: i32 } fn take(s: S) {} fn both(a: S, b: S) {} fn yes(s: S) -> bool { true } enum Choice { A(S), B } fn eat(e: Choice) {} fn look(s: &S) {} fn poke(s: &mut S) {} struct P { a: S, b: S } struct O { p: P, n: i32 } fn pair(p: P) {} fn see(p: &P) {} fn give(p: P) -> S { S { v: 1 } } ";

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
  return checkMoves(mir, tokens).map(reportOf);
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
      "trait Drop { fn drop(&mut self); } struct D {} impl Drop for D { fn drop(&mut self) {} } fn sink(d: D) {} " +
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
});
