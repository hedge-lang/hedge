import { describe, expect, it } from "vitest";

import { assert } from "../assert.js";
import { buildMir } from "../mir/build.js";
import { collectTypeDecls } from "../semantics/walk.js";
import { analyzeSource } from "../testing/analyze-source.js";
import { describePath } from "./moved-parts.js";
import { planAssignments, planDrops } from "./drop-plan.js";

const PRELUDE =
  "trait Drop { fn drop(&mut self); } struct L { id: i32 } impl Drop for L { fn drop(&mut self) {} } struct P { a: L, b: L } ";

/** Each planned local of `fn f`, by name, with how it is released. */
function plan(source: string): readonly (readonly [string, string])[] {
  const { program, facts, dropImplApplies, typeDecls } = analyzeSource(
    PRELUDE + source,
  );
  const mir = buildMir(program, facts, dropImplApplies, typeDecls);
  const body = mir.bodies.find((each) => each.name === "f");
  assert(body !== undefined, "Expected a body for `f`");
  return planDrops(body, {
    decls: collectTypeDecls(program),
    hasDropImpl: dropImplApplies,
  }).map(({ local, release }) => {
    const name = body.locals[local.index]?.name;
    assert(name?.kind === "Some", "Expected a named local");
    return [name.value, release.kind];
  });
}

/** What each assignment of `fn f` does with the value already there. */
function assignments(source: string): readonly string[] {
  const { program, facts, dropImplApplies, typeDecls } = analyzeSource(
    PRELUDE + source,
  );
  const mir = buildMir(program, facts, dropImplApplies, typeDecls);
  const body = mir.bodies.find((each) => each.name === "f");
  assert(body !== undefined, "Expected a body for `f`");
  return planAssignments(body, dropImplApplies).map(({ old }) => old);
}

/** What is left to release of `p` in `fn f`, in order. A `?` marks a place
 * that needs a flag. */
function remaining(source: string): readonly string[] {
  const { program, facts, dropImplApplies, typeDecls } = analyzeSource(
    PRELUDE + source,
  );
  const mir = buildMir(program, facts, dropImplApplies, typeDecls);
  const body = mir.bodies.find((each) => each.name === "f");
  assert(body !== undefined, "Expected a body for `f`");
  return planDrops(body, {
    decls: collectTypeDecls(program),
    hasDropImpl: dropImplApplies,
  }).flatMap(({ local, release }) => {
    const name = body.locals[local.index]?.name;
    if (name?.kind !== "Some" || name.value !== "p") return [];
    assert(release.kind === "Parts", "Expected `p` to be released in parts");
    return release.parts.map(({ path, flag }) => {
      const place = describePath("p", path);
      if (flag.kind === "Some") return `${place}?`;
      return place;
    });
  });
}

describe("planning drops from the MIR", (): void => {
  it.each([
    {
      value: "a binding",
      source: "fn f() { let x = L { id: 1 }; }",
      expected: [["x", "Direct"]],
    },
    {
      value: "a parameter",
      source: "fn f(x: L) {}",
      expected: [["x", "Direct"]],
    },
    {
      value: "a struct whose fields each need releasing",
      source: "fn f() { let p = P { a: L { id: 1 }, b: L { id: 2 } }; }",
      expected: [["p", "Direct"]],
    },
    {
      value: "both of two bindings that share a name",
      source: "fn f() { let x = L { id: 1 }; let x = L { id: 2 }; }",
      expected: [
        ["x", "Direct"],
        ["x", "Direct"],
      ],
    },
  ])(
    "releases $value directly when it is never moved",
    ({ source, expected }) => {
      expect(plan(source)).toEqual(expected);
    },
  );

  it.each([
    { value: "a number", source: "fn f() { let n = 1; }" },
    {
      value: "a struct of numbers",
      source: "struct C { n: i32 } fn f() { let c = C { n: 1 }; }",
    },
    { value: "a reference", source: "fn f(x: &L) { let r = x; }" },
  ])("plans no release for $value", ({ source }) => {
    expect(plan(source)).toEqual([]);
  });

  it.each([
    {
      move: "into another binding",
      source: "fn f() { let x = L { id: 1 }; let y = x; }",
      expected: [["y", "Direct"]],
    },
    {
      move: "from a parameter into a binding",
      source: "fn f(x: L) { let y = x; }",
      expected: [["y", "Direct"]],
    },
    {
      move: "into the first call made",
      source: "fn take(x: L) {} fn f(x: L) { take(x); }",
      expected: [],
    },
    {
      move: "out as the result",
      source: "fn f(x: L) -> L { x }",
      expected: [],
    },
  ])(
    "plans no release for a value moved $move, with nothing before it that can throw",
    ({ source, expected }) => {
      expect(plan(source)).toEqual(expected);
    },
  );

  const helpers =
    "fn take(x: L) {} fn both(x: L, n: i32) {} fn g() {} fn one() -> i32 { 1 } ";

  it.each([
    { thrower: "a call", source: "fn f(x: L) { g(); take(x); }" },
    {
      thrower: "a computed index",
      source: "fn f(x: L, a: [i32; 2], i: usize) { let n = a[i]; take(x); }",
    },
    {
      thrower: "an integer division",
      source: "fn f(x: L, d: i32) { let n = 1 / d; take(x); }",
    },
    {
      thrower: "a later argument of the same call",
      source: "fn f(x: L) { both(x, one()); }",
    },
    {
      thrower: "a later field of the same struct",
      source:
        "struct H { x: L, n: i32 } fn f(x: L) { let h = H { x: x, n: one() }; }",
    },
  ])("guards a value moved after $thrower", ({ source }) => {
    expect(plan(helpers + source)).toContainEqual(["x", "FlaggedGuard"]);
  });

  it("plans no release for a value moved before anything that can throw", () => {
    expect(plan(`${helpers}fn f(x: L) { take(x); g(); }`)).toEqual([]);
  });

  it.each([
    { path: "an if with no else", body: "if c { take(x); }" },
    { path: "one match arm", body: "match c { true => take(x), false => {} }" },
    {
      path: "two of three match arms",
      body: "match n { 1 => take(x), 2 => take(x), _ => {} }",
    },
    {
      path: "a match inside a match",
      body: "match c { true => match d { true => take(x), false => {} }, false => {} }",
    },
    { path: "the right of &&", body: "let u = c && { take(x); true };" },
    {
      path: "a match on the right of &&",
      body: "let u = c && { match d { true => take(x), false => {} }; true };",
    },
    {
      path: "an if inside a match arm",
      body: "match c { true => { if d { take(x) } } false => {} }",
    },
    {
      path: "a match inside an if",
      body: "if c { match d { true => take(x), false => {} } }",
    },
    {
      path: "an arm with a guard",
      body: "match n { 1 if c => take(x), _ => {} }",
    },
  ])("guards a value moved only on $path", ({ body }) => {
    const source = `${helpers}fn f(x: L, c: bool, d: bool, n: i32) { ${body} }`;

    expect(plan(source)).toEqual([["x", "FlaggedGuard"]]);
  });

  it.each([
    {
      move: "out as the result of one branch",
      source: "fn f(x: L, y: L, c: bool) -> L { if c { x } else { y } }",
      expected: [
        ["x", "FlaggedGuard"],
        ["y", "FlaggedGuard"],
      ],
    },
    {
      move: "into the result of one match arm",
      source:
        "fn f(x: L, y: L, c: bool) -> L { match c { true => x, false => y } }",
      expected: [
        ["x", "FlaggedGuard"],
        ["y", "FlaggedGuard"],
      ],
    },
  ])(
    "guards a value moved $move, with nothing after it that can throw",
    ({ source, expected }) => {
      expect(plan(source)).toEqual(expected);
    },
  );

  it("plans no release for a value moved on every path", () => {
    const source = `${helpers}fn f(x: L, c: bool) { if c { take(x); } else { take(x); } }`;

    expect(plan(source)).toEqual([]);
  });

  it.each([
    { binding: "a binding", source: "fn f() { let mut x = L { id: 1 }; }" },
    { binding: "a parameter", source: "fn f(mut x: L) {}" },
    {
      binding: "a binding assigned again",
      source: "fn f() { let mut x = L { id: 1 }; x = L { id: 2 }; }",
    },
  ])("guards $binding that is `mut`, with no flag", ({ source }) => {
    expect(plan(source)).toEqual([["x", "Guard"]]);
  });

  it("guards a `mut` binding given a value again after a move, with no flag", () => {
    const source =
      "fn f() { let mut x = L { id: 1 }; let y = x; x = L { id: 2 }; }";

    expect(plan(source)).toEqual([
      ["x", "Guard"],
      ["y", "Direct"],
    ]);
  });

  it("flags a `mut` binding when the value it is given again can throw", () => {
    const source =
      "fn make() -> L { L { id: 2 } } fn f() { let mut x = L { id: 1 }; let y = x; x = make(); }";

    expect(plan(source)).toContainEqual(["x", "FlaggedGuard"]);
  });

  it("flags a `mut` binding that is moved on only some paths", () => {
    const source = `${helpers}fn f(c: bool) { let mut x = L { id: 1 }; if c { take(x); } }`;

    expect(plan(source)).toEqual([["x", "FlaggedGuard"]]);
  });

  it("plans no release for a `mut` binding moved before anything that can throw", () => {
    const source = "fn f() { let mut x = L { id: 1 }; let y = x; }";

    expect(plan(source)).toEqual([["y", "Direct"]]);
  });

  it.each([
    {
      target: "a binding that still holds it",
      source: "fn f() { let mut x = L { id: 1 }; x = L { id: 2 }; }",
      expected: ["Release"],
    },
    {
      target: "a field",
      source:
        "fn f() { let mut p = P { a: L { id: 1 }, b: L { id: 2 } }; p.a = L { id: 3 }; }",
      expected: ["Release"],
    },
    {
      target: "a value behind a `&mut`",
      source: "fn f(r: &mut L) { *r = L { id: 1 }; }",
      expected: ["Release"],
    },
    {
      target: "a binding that was moved",
      source: "fn f() { let mut x = L { id: 1 }; let y = x; x = L { id: 2 }; }",
      expected: ["Keep"],
    },
    {
      target: "a binding with no value yet",
      source: "fn f() { let mut x: L; x = L { id: 1 }; }",
      expected: ["Keep"],
    },
    {
      target: "a binding moved on some paths",
      source:
        "fn take(x: L) {} fn f(c: bool) { let mut x = L { id: 1 }; if c { take(x); } x = L { id: 2 }; }",
      expected: ["ReleaseIfHeld"],
    },
    {
      target: "a binding given a value on some paths",
      source:
        "fn f(c: bool) { let mut x: L; if c { x = L { id: 1 }; } x = L { id: 2 }; }",
      expected: ["Keep", "ReleaseIfHeld"],
    },
    {
      target: "a number",
      source: "fn f() { let mut n = 1; n = 2; }",
      expected: [],
    },
  ])("plans what assigning to $target does", ({ source, expected }) => {
    expect(assignments(source)).toEqual(expected);
  });

  const parts =
    "fn take(x: L) {} fn eat(x: P) {} fn both(x: L, n: i32) {} fn one() -> i32 { 1 } fn g() {} struct O { p: P, n: L } struct M { n: i32, a: L } ";
  const pair = "let p = P { a: L { id: 1 }, b: L { id: 2 } };";
  const outer =
    "let p = O { p: P { a: L { id: 1 }, b: L { id: 2 } }, n: L { id: 3 } };";
  const array = "let p = [L { id: 1 }, L { id: 2 }, L { id: 3 }];";

  it.each([
    {
      moved: "its first field",
      body: `${pair} let x = p.a;`,
      expected: ["p.b"],
    },
    {
      moved: "its second field",
      body: `${pair} let x = p.b;`,
      expected: ["p.a"],
    },
    {
      moved: "a nested field",
      body: `${outer} let x = p.p.a;`,
      expected: ["p.p.b", "p.n"],
    },
    {
      moved: "an array element",
      body: `${array} let [x, ..] = p;`,
      expected: ["p.1", "p.2"],
    },
    {
      moved: "a field on only some paths",
      body: `${pair} if c { take(p.a); }`,
      expected: ["p.a?", "p.b"],
    },
    {
      moved: "a field after something that can throw",
      body: `${pair} g(); take(p.a);`,
      expected: ["p.a?", "p.b"],
    },
    {
      moved: "a different field on each path",
      body: `${pair} if c { take(p.a); } else { take(p.b); }`,
      expected: ["p.a?", "p.b?"],
    },
    {
      moved: "a field into a later argument",
      body: `${pair} both(p.a, one());`,
      expected: ["p.a?", "p.b"],
    },
    {
      moved: "a field on one path and all of it on the other",
      body: `${pair} if c { take(p.a); } else { eat(p); }`,
      expected: ["p.a?", "p.b?"],
    },
  ])(
    "releases what is left of a value that had $moved moved out",
    ({ body, expected }) => {
      expect(remaining(`${parts}fn f(c: bool) { ${body} }`)).toEqual(expected);
    },
  );

  it.each([
    {
      moved: "a field of a tuple struct",
      body: "let p = Pair(L { id: 1 }, L { id: 2 }); let Pair(x, _) = p;",
      expected: ["p.1"],
    },
    {
      moved: "a field of a generic struct",
      body: "let p = G { a: L { id: 1 }, b: L { id: 2 } }; let x = p.a;",
      expected: ["p.b"],
    },
    {
      moved: "the rest of an array",
      body: `${array} let [_, ..r] = p;`,
      expected: ["p.0"],
    },
    {
      moved: "the element before an unnamed rest",
      body: `${array} let [.., x] = p;`,
      expected: ["p.0", "p.1"],
    },
  ])(
    "releases only what remains of a value after $moved is moved out",
    ({ body, expected }) => {
      const declared = "struct Pair(L, L); struct G<V> { a: V, b: L } ";

      expect(remaining(`${parts}${declared}fn f() { ${body} }`)).toEqual(
        expected,
      );
    },
  );

  it.each([
    { value: "every field moved", body: `${pair} let x = p.a; let y = p.b;` },
    {
      value: "only a number left",
      body: "let p = M { n: 1, a: L { id: 1 } }; let x = p.a;",
    },
  ])("plans no release for a value with $value", ({ body }) => {
    expect(plan(`${parts}fn f() { ${body} }`)).not.toContainEqual([
      "p",
      expect.anything(),
    ]);
  });
});

describe("planning drops of `mut` bindings given a value late", () => {
  const late = "fn g() {} fn make() -> L { L { id: 2 } } ";

  it.each([
    {
      given: "in an if with no else",
      body: "let mut x: L; if c { x = L { id: 1 }; }",
      expected: [["x", "Guard"]],
    },
    {
      given: "in one match arm",
      body: "let mut x: L; match c { true => { x = L { id: 1 }; } false => {} }",
      expected: [["x", "Guard"]],
    },
    {
      given: "after something that can throw",
      body: "let mut x: L; g(); x = L { id: 1 };",
      expected: [["x", "Guard"]],
    },
    {
      given: "by something that can throw",
      body: "let mut x: L; x = make();",
      expected: [["x", "Guard"]],
    },
    {
      given: "after its declaration",
      body: "let mut x: L; x = L { id: 1 };",
      expected: [["x", "Guard"]],
    },
    {
      given: "in both branches of an if",
      body: "let mut x: L; if c { x = L { id: 1 }; } else { x = L { id: 2 }; }",
      expected: [["x", "Guard"]],
    },
    { given: "nowhere", body: "let mut x: L;", expected: [] },
  ])(
    "plans the release of a binding given its value $given",
    ({ body, expected }) => {
      expect(plan(`${late}fn f(c: bool) { ${body} }`)).toEqual(expected);
    },
  );
});

/** Each planned local of `fn f`, with the places left to release where it is
 * released in parts. */
function leftovers(source: string): readonly (readonly [string, string])[] {
  const { program, facts, dropImplApplies, typeDecls } = analyzeSource(
    PRELUDE + source,
  );
  const mir = buildMir(program, facts, dropImplApplies, typeDecls);
  const body = mir.bodies.find((each) => each.name === "f");
  assert(body !== undefined, "Expected a body for `f`");
  return planDrops(body, {
    decls: collectTypeDecls(program),
    hasDropImpl: dropImplApplies,
  }).map(({ local, release }) => {
    const declared = body.locals[local.index]?.name;
    let name = "_";
    if (declared?.kind === "Some") name = declared.value;
    if (release.kind !== "Parts") return [name, release.kind];
    const places = release.parts.map(({ path, flag }) => {
      const place = describePath(name, path);
      if (flag.kind === "Some") return `${place}?`;
      return place;
    });
    return [name, places.join(", ")];
  });
}

describe("planning drops of names and leftovers from patterns", () => {
  const declared =
    "struct W { a: L, n: i32 } enum E { One(L), None } fn make() -> P { P { a: L { id: 1 }, b: L { id: 2 } } } ";

  it.each([
    {
      shape: "a parameter pattern that names one field",
      source: "fn f(P { a, .. }: P) {}",
      expected: [
        ["_", "_.b"],
        ["a", "Direct"],
      ],
    },
    {
      shape: "a parameter pattern that names nothing droppable",
      source: "fn f(W { n, .. }: W) {}",
      expected: [["_", "Direct"]],
    },
    {
      shape: "a `let` over a temporary that names one field",
      source: "fn f() { let P { a, .. } = make(); }",
      expected: [
        ["_", "_.b"],
        ["a", "Direct"],
      ],
    },
    {
      shape: "a match arm that binds a field and never reads it",
      source:
        "fn f(p: P, c: bool) { match p { P { a, .. } if c => {} _ => {} } }",
      expected: [
        ["p", "p.a?, p.b"],
        ["a", "Direct"],
      ],
    },
    {
      shape: "a match arm that moves a field out",
      source: "fn f(p: P) { match p { P { a, .. } => {} } }",
      expected: [
        ["p", "p.b"],
        ["a", "Direct"],
      ],
    },
  ])("plans every release for $shape", ({ source, expected }) => {
    expect(leftovers(declared + source)).toEqual(expected);
  });
});

/** Why each flag in `fn f` is needed, against the place it is for. */
function flagCauses(source: string): [string, string][] {
  const { program, facts, dropImplApplies, typeDecls } = analyzeSource(
    PRELUDE + source,
  );
  const mir = buildMir(program, facts, dropImplApplies, typeDecls);
  const body = mir.bodies.find((each) => each.name === "f");
  assert(body !== undefined, "Expected a body for `f`");
  return planDrops(body, {
    decls: collectTypeDecls(program),
    hasDropImpl: dropImplApplies,
  }).flatMap(({ local, release }): [string, string][] => {
    const declared = body.locals[local.index]?.name;
    assert(declared?.kind === "Some", "Expected a named local");
    const name = declared.value;
    if (release.kind === "FlaggedGuard") {
      return [[name, release.cause]];
    }
    if (release.kind !== "Parts") return [];
    return release.parts.flatMap(({ path, flag }): [string, string][] => {
      if (flag.kind !== "Some") return [];
      return [[describePath(name, path), flag.value.cause]];
    });
  });
}

describe("planning why a drop needs a flag", () => {
  const declared =
    "fn take(x: L) {} fn g() {} fn make() -> L { L { id: 2 } } struct H { n: i32 } ";
  const pair = "let p = P { a: L { id: 1 }, b: L { id: 2 } };";

  it.each([{ when: "a call comes before the move", body: "g(); take(x);" }])(
    "blames a throw alone when $when",
    ({ body }) => {
      expect(flagCauses(`${declared}fn f(x: L) { ${body} }`)).toContainEqual([
        "x",
        "Throws",
      ]);
    },
  );

  it.each([
    { when: "only one branch moves it", body: "if c { take(x); }" },
    {
      when: "one branch moves it after a call",
      body: "if c { g(); take(x); }",
    },
  ])("blames the paths when $when", ({ body }) => {
    expect(flagCauses(`${declared}fn f(x: L, c: bool) { ${body} }`)).toEqual([
      ["x", "Paths"],
    ]);
  });

  it.each([
    { cause: "Throws", body: `${pair} g(); take(p.a);` },
    { cause: "Paths", body: `${pair} if c { take(p.a); }` },
  ])("records $cause as the cause for a part of a value", ({ cause, body }) => {
    expect(flagCauses(`${declared}fn f(c: bool) { ${body} }`)).toEqual([
      ["p.a", cause],
    ]);
  });
});

describe("planning drops of values on their way into something", () => {
  const declared =
    "struct W { a: L, n: i32 } struct V { w: W, n: i32 } fn take(x: L) {} fn both(x: L, n: i32) {} fn w(x: W, n: i32) {} fn one() -> i32 { 1 } ";

  it.each([
    {
      wrapped: "a struct passed to a call",
      body: "w(W { a: x, n: 0 }, one());",
    },
    {
      wrapped: "a struct inside another",
      body: "let v = V { w: W { a: x, n: 0 }, n: one() };",
    },
  ])("keeps a value with its name while it sits in $wrapped", ({ body }) => {
    expect(leftovers(`${declared}fn f(x: L) { ${body} }`)).toContainEqual([
      "x",
      "FlaggedGuard",
    ]);
  });

  it("keeps a part of a value with its name while it sits in a struct", () => {
    const source = `${declared}fn f() { let p = P { a: L { id: 1 }, b: L { id: 2 } }; w(W { a: p.a, n: 0 }, one()); }`;

    expect(leftovers(source)).toEqual([["p", "p.a?, p.b"]]);
  });

  it("releases both values that either branch may pass on", () => {
    const source = `${declared}fn f(x: L, y: L, c: bool) { both(if c { let q = y; x } else { let q = x; y }, one()); }`;

    const planned = leftovers(source).map(([name]) => name);

    expect(planned).toEqual(expect.arrayContaining(["x", "y"]));
  });

  const enums = "enum E { One(L), None } struct H { e: E, b: L } ";

  it.each([
    {
      from: "an enum",
      source: "fn f(e: E) { match e { E::One(x) => {} E::None => {} } }",
      expected: [
        ["e", "Direct"],
        ["x", "Direct"],
      ],
    },
    {
      from: "an enum held in a struct",
      source: "fn f(h: H) { match h { H { e: E::One(x), .. } => {} _ => {} } }",
      expected: [
        ["h", "h.e, h.b"],
        ["x", "Direct"],
      ],
    },
  ])(
    "releases the enum when a payload is moved out of $from",
    ({ source, expected }) => {
      expect(leftovers(enums + source)).toEqual(expected);
    },
  );
});

/** Each planned local of `fn f`, with the source from where it is declared to
 * the next `;` or `)`. */
function declarations(source: string): readonly (readonly string[])[] {
  const text = PRELUDE + source;
  const { program, facts, dropImplApplies, tokens, typeDecls } =
    analyzeSource(text);
  const mir = buildMir(program, facts, dropImplApplies, typeDecls);
  const body = mir.bodies.find((each) => each.name === "f");
  assert(body !== undefined, "Expected a body for `f`");
  return planDrops(body, {
    decls: collectTypeDecls(program),
    hasDropImpl: dropImplApplies,
  }).map(({ declaredAt }) => {
    const token = tokens[declaredAt];
    assert(token !== undefined, "Expected a token");
    return /^[^;)]*/.exec(text.slice(token.span.start)) ?? [];
  });
}

describe("planning where each dropped local is declared", () => {
  const make =
    "fn make() -> P { P { a: L { id: 1 }, b: L { id: 2 } } } fn g() {} ";

  it.each([
    {
      locals: "two bindings that share a name",
      source: "fn f() { let x = L { id: 1 }; let x = L { id: 2 }; }",
      expected: ["x = L { id: 1 }", "x = L { id: 2 }"],
    },
    {
      locals: "a parameter",
      source: "fn f(x: L) {}",
      expected: ["x: L"],
    },
    {
      locals: "a binding made by a pattern",
      source: "fn f(p: P) { match p { P { a, .. } => {} } }",
      expected: ["p: P", "a, .. } => {} } }"],
    },
    {
      locals: "a destructured parameter",
      source: "fn f(P { a, .. }: P) {}",
      expected: ["P { a, .. }: P", "a, .. }: P"],
    },
    {
      locals: "what a `let` leaves of a temporary",
      source: "fn f() { let P { a, .. } = make(); }",
      expected: ["P { a, .. } = make(", "a, .. } = make("],
    },
  ])("records the declaration of $locals", ({ source, expected }) => {
    expect(declarations(make + source).map(([found]) => found)).toEqual(
      expected,
    );
  });
});
