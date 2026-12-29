import { describe, expect, it } from "vitest";

import { assert } from "../assert.js";
import { messageOf } from "../diagnostics/index.js";
import { isSome } from "../option.js";
import { diagnose } from "../testing/analysis.js";
import { analyzeSource } from "../testing/analyze-source.js";
import type * as Semantics from "./ast.js";

/** `type` with each lifetime replaced by the order it first appeared in, so a
 * test states which positions share one without naming synthesized ones. */
function renderType(type: Semantics.Type, seen: string[]): string {
  const label = (name: string): number => {
    if (!seen.includes(name)) seen.push(name);
    return seen.indexOf(name) + 1;
  };
  if (type.kind === "ReferenceType") {
    const sigil = type.mutable ? "&mut " : "&";
    const lifetime = isSome(type.lifetime) ? label(type.lifetime.value) : "_";
    return `${sigil}${lifetime} ${renderType(type.referent, seen)}`;
  }
  if (type.kind === "ArrayType") {
    return `[${renderType(type.elementType, seen)}]`;
  }
  if (type.kind === "PrimitiveI32Type") return "i32";
  if (type.kind === "StructType" || type.kind === "EnumType") {
    const lifetimes = type.lifetimeArguments.map((argument) =>
      isSome(argument) ? label(argument.value) : "_",
    );
    return lifetimes.length === 0 ? "S" : `S<${lifetimes.join(", ")}>`;
  }
  return type.kind;
}

/** Renders the parameter and return types of the first `fn`, or of the first
 * method of the first `impl`. */
function signatureOf(source: string): string[] {
  const item = analyzeSource(source).program.items.find(
    (candidate) => candidate.kind === "Function" || candidate.kind === "Impl",
  );
  const fn = item?.kind === "Impl" ? item.methodBodies[0] : item;
  assert(fn?.kind === "Function", "Expected a function or a method");
  const { params, returnType } = fn.signature;
  assert(isSome(returnType), "Expected a return type");
  const seen: string[] = [];
  return [...params.map((param) => param.type), returnType.value].map((type) =>
    renderType(type, seen),
  );
}

describe("lifetimes in semantic types", (): void => {
  it("records which parameters and return types share a lifetime", (): void => {
    expect(
      signatureOf("fn f<'a>(x: &'a i32, y: &'a i32, z: &i32) -> &'a i32 { x }"),
    ).toEqual(["&1 i32", "&1 i32", "&2 i32", "&1 i32"]);
  });

  it("gives an elided return type the lifetime of the only reference parameter", (): void => {
    expect(signatureOf("fn f(n: i32, x: &mut i32) -> &mut i32 { x }")).toEqual([
      "i32",
      "&mut 1 i32",
      "&mut 1 i32",
    ]);
  });

  it("keeps the lifetime at each level of a nested reference", (): void => {
    expect(
      signatureOf("fn f<'a, 'b>(x: &'a &'b i32) -> &'b i32 { *x }"),
    ).toEqual(["&1 &2 i32", "&2 i32"]);
  });

  it("keeps the lifetimes of references held in an array", (): void => {
    expect(
      signatureOf("fn f<'a>(x: &[&'a i32; 2]) -> &'a i32 { x[0] }"),
    ).toEqual(["&1 [&2 i32]", "&2 i32"]);
  });

  it.each([
    "fn f<'a, 'b>(x: &'a i32, y: &'b i32) { let both = [x, y]; }",
    "fn f<'a, 'b>(c: bool, x: &'a i32, y: &'b i32) { let one = if c { x } else { y }; }",
    "trait T { fn g<'a>(x: &'a i32) -> &'a i32; } struct S; impl T for S { fn g<'b>(x: &'b i32) -> &'b i32 { x } }",
  ])("treats types that differ only in lifetimes as equal in %s", (source) => {
    expect(() => analyzeSource(source)).not.toThrow();
  });

  it.each([
    {
      method: "fn g(&self, o: &i32) -> &i32 { &self.v }",
      expected: ["&1 S", "&2 i32", "&1 i32"],
    },
    {
      method: "fn g(&mut self) -> &mut i32 { &mut self.v }",
      expected: ["&mut 1 S", "&mut 1 i32"],
    },
    {
      method: "fn g(self, o: &i32) -> &i32 { o }",
      expected: ["S", "&1 i32", "&1 i32"],
    },
    {
      method: "fn g<'a>(&self, o: &'a i32) -> &'a i32 { o }",
      expected: ["&1 S", "&2 i32", "&2 i32"],
    },
  ])("records what the result borrows from in $method", (row) => {
    expect(signatureOf(`struct S { v: i32 } impl S { ${row.method} }`)).toEqual(
      row.expected,
    );
  });

  it("accepts a trait method whose result borrows from its receiver", (): void => {
    expect(() =>
      analyzeSource("trait T { fn g(&self, o: &i32) -> &i32; }"),
    ).not.toThrow();
  });

  it.each([
    {
      source:
        "struct C<'a> { s: &'a i32 } fn f<'a>(c: C<'a>, x: &'a i32) -> C<'a> { c }",
      expected: ["S<1>", "&1 i32", "S<1>"],
    },
    {
      source:
        "enum E<'a> { A(&'a i32) } fn f<'a, 'b>(x: E<'a>, y: E<'b>) -> E<'b> { y }",
      expected: ["S<1>", "S<2>", "S<2>"],
    },
    {
      source:
        "struct W<'a, T> { s: &'a T } fn f<'a>(w: W<'a, i32>) -> &'a i32 { w.s }",
      expected: ["S<1>", "&1 i32"],
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } fn f<'a>(c: [C<'a>; 2]) -> &'a i32 { c[0].s }",
      expected: ["[S<1>]", "&1 i32"],
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } impl<'a> C<'a> { fn g(&self) -> &i32 { self.s } }",
      expected: ["&1 S<2>", "&1 i32"],
    },
  ])("keeps the lifetime arguments in $source", (row): void => {
    expect(signatureOf(row.source)).toEqual(row.expected);
  });

  it("gives a struct returned without lifetime arguments the lifetime of the only reference parameter", (): void => {
    expect(
      signatureOf(
        "struct C<'a> { s: &'a i32 } fn f(x: &i32) -> C { C { s: x } }",
      ),
    ).toEqual(["&1 i32", "S<1>"]);
  });

  it.each([
    {
      source:
        "struct C<'a> { s: &'a i32 } fn f(x: C, y: C, z: &i32) -> C { C { s: z } }",
      expected: ["S<1>", "S<2>", "&3 i32", "S<4>"],
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } fn f(x: &i32, y: &i32) -> C { C { s: x } }",
      expected: ["&1 i32", "&2 i32", "S<3>"],
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } struct D { v: i32 } impl D { fn g(&self, o: &i32) -> C { C { s: &self.v } } }",
      expected: ["&1 S", "&2 i32", "S<1>"],
    },
  ])("fills the lifetime arguments left off in $source", (row): void => {
    expect(signatureOf(row.source)).toEqual(row.expected);
  });

  it.each([
    {
      source: "struct C<'a> { s: &'a i32 } fn f(c: C) -> C { c }",
      expected: ["S<1>", "S<1>"],
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } fn f(n: i32, c: [C; 2]) -> C { c[0] }",
      expected: ["i32", "[S<1>]", "S<1>"],
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } fn f(x: &i32, c: C) -> C { C { s: x } }",
      expected: ["&1 i32", "S<2>", "S<3>"],
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } impl<'a> C<'a> { fn g(self) -> C { self } }",
      expected: ["S<1>", "S<1>"],
    },
    {
      source: "struct C<'a> { s: &'a i32 } impl C { fn g(self) -> C { self } }",
      expected: ["S<1>", "S<1>"],
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } impl C { fn g(self, x: &i32) -> C { self } }",
      expected: ["S<1>", "&2 i32", "S<3>"],
    },
  ])("counts a struct argument as borrowing in $source", (row): void => {
    expect(signatureOf(row.source)).toEqual(row.expected);
  });

  it("fills the lifetime arguments in the function type a call sees", (): void => {
    const { program } = analyzeSource(
      "struct C<'a> { s: &'a i32 } fn f(x: &i32) -> C { C { s: x } } fn main() { let v = 1; f(&v); }",
    );
    const main = program.items[2];
    assert(main?.kind === "Function", "Expected main");
    const statement = main.body.statements[1];
    assert(statement?.kind === "ExpressionStatement", "Expected the call");
    const call = statement.expression;
    assert(call.kind === "CallExpression", "Expected a call");
    const callee = call.callee.type;
    assert(callee.kind === "FunctionType", "Expected a function type");
    const seen: string[] = [];
    expect(
      [...callee.params, callee.returnType].map((t) => renderType(t, seen)),
    ).toEqual(["&1 i32", "S<1>"]);
  });

  it.each([
    {
      source: "struct C<'a> { s: &'a i32 } fn f<'a, 'b>(c: C<'a, 'b>) {}",
      message: "type `C` declares 1 lifetime parameter(s), but 2 were supplied",
    },
    {
      source:
        "struct W<'a, 'b> { s: &'a i32, t: &'b i32 } fn f<'a>(w: W<'a>) {}",
      message: "type `W` declares 2 lifetime parameter(s), but 1 was supplied",
    },
    {
      source: "struct D { v: i32 } fn f<'a>(d: D<'a>) {}",
      message: "type `D` declares 0 lifetime parameter(s), but 1 was supplied",
    },
    {
      source: "fn f<'a>(n: i32<'a>) {}",
      message:
        "type `i32` declares 0 lifetime parameter(s), but 1 was supplied",
    },
    {
      source: "fn f<'a, T>(x: T<'a>) {}",
      message: "type `T` declares 0 lifetime parameter(s), but 1 was supplied",
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } impl<'a> C<'a> { fn g<'b>(x: Self<'a, 'b>) {} }",
      message: "`Self` takes no lifetime arguments",
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } impl<'a> C<'a> { fn g<'b>(x: Self<'b>) {} }",
      message: "`Self` takes no lifetime arguments",
    },
    {
      source: "trait T { fn g<'a>(x: Self<'a>); }",
      message: "`Self` takes no lifetime arguments",
    },
    {
      source: "trait T { type A; fn g<'a>(x: Self::A<'a>); }",
      message:
        "type `Self::A` declares 0 lifetime parameter(s), but 1 was supplied",
    },
  ])("rejects the lifetime arguments in $source", (row): void => {
    const { diagnostics } = diagnose(row.source);
    expect(diagnostics.map((d) => messageOf(d))).toEqual([row.message]);
  });

  it("reports only that Self is misplaced when it takes lifetime arguments outside a trait or impl", (): void => {
    const { diagnostics } = diagnose("fn f<'a>(x: Self<'a>) {}");
    expect(diagnostics.map((d) => messageOf(d))).toEqual([
      "`Self` can only be used inside a trait or impl block",
    ]);
  });

  it("gives a parameter's binding and its uses the lifetimes its type records", (): void => {
    const { program } = analyzeSource(
      "struct C<'a> { s: &'a i32 } fn f(c: C) -> C { c }",
    );
    const fn = program.items.find((item) => item.kind === "Function");
    assert(fn?.kind === "Function", "Expected a function");
    const [param] = fn.signature.params;
    assert(param !== undefined, "Expected a parameter");
    assert(isSome(fn.body.trailingExpression), "Expected a result");
    const use = fn.body.trailingExpression.value;
    assert(use.kind === "PathExpression", "Expected a use of the parameter");

    expect(
      [param.type, param.pattern.type, use.type].map((type) =>
        renderType(type, []),
      ),
    ).toEqual(["S<1>", "S<1>", "S<1>"]);
  });

  it.each([
    {
      owner: "Impl",
      source:
        "struct C<'a> { s: &'a i32 } struct F {} impl F { fn make(x: &i32) -> C { C { s: x } } }",
    },
    {
      owner: "Trait",
      source: "struct C<'a> { s: &'a i32 } trait T { fn make(x: &i32) -> C; }",
    },
  ])("records what a method's result borrows from in its $owner", (row) => {
    const { program } = analyzeSource(row.source);
    const owner = program.items.find((item) => item.kind === row.owner);
    assert(
      owner?.kind === "Impl" || owner?.kind === "Trait",
      "Expected an impl or a trait",
    );
    const [method] =
      owner.kind === "Impl" ? owner.resolvedMethods : owner.methods;
    assert(method !== undefined, "Expected a method");
    const seen: string[] = [];

    expect(
      [...method.params, method.returnType].map((type) =>
        renderType(type, seen),
      ),
    ).toEqual(["&1 i32", "S<1>"]);
  });

  it.each([
    {
      source:
        "struct C<'a> { s: &'a i32 } impl<'a> C<'a> { fn id(self) -> Self { self } } fn main() { let v = 1; let c = C { s: &v }; let d = c.id(); }",
      expected: "S<1>",
    },
    {
      source:
        "enum E<'a> { A(&'a i32) } impl<'a> E<'a> { fn id(self) -> Self { self } } fn main() { let v = 1; let c = E::A(&v); let d = c.id(); }",
      expected: "S<1>",
    },
    {
      source:
        "struct C<'a> { s: &'a i32 } impl C { fn id(self) -> Self { self } } fn main() { let v = 1; let c = C { s: &v }; let d = c.id(); }",
      expected: "S<1>",
    },
  ])("keeps the lifetime arguments of a Self result in $source", (row) => {
    const { program } = analyzeSource(row.source);
    const main = program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "main",
    );
    assert(main?.kind === "Function", "Expected main");
    const statement = main.body.statements[2];
    assert(statement?.kind === "LetStatement", "Expected the result's let");

    assert(isSome(statement.initializer), "Expected an initializer");

    expect(renderType(statement.initializer.value.type, [])).toBe(row.expected);
  });
});

describe("lifetimes of a method call's result", (): void => {
  const decls = "struct C<'a> { s: &'a i32 } struct F {}";

  it.each([
    {
      source: `${decls} impl F { fn make(x: &i32) -> C { C { s: x } } } fn main() { let v = 1; let d = F::make(&v); }`,
    },
    {
      source: `${decls} impl F { fn wrap(&self, x: &i32) -> C { C { s: x } } } fn main() { let v = 1; let f = F {}; let d = f.wrap(&v); }`,
    },
    {
      source: `${decls} trait T { fn wrap(&self, x: &i32) -> C; } fn run(t: &dyn T) { let v = 1; let d = t.wrap(&v); }`,
    },
  ])("fills the lifetime arguments of the result in $source", (row) => {
    const { program } = analyzeSource(row.source);
    const caller = program.items
      .filter((item) => item.kind === "Function")
      .at(-1);
    assert(caller?.kind === "Function", "Expected a caller");
    const statement = caller.body.statements.at(-1);
    assert(statement?.kind === "LetStatement", "Expected the result's let");
    assert(isSome(statement.initializer), "Expected an initializer");

    expect(renderType(statement.initializer.value.type, [])).toBe("S<1>");
  });
});
