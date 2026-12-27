import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { isSome } from "../option.js";
import type { AnalysisResult } from "./analyzer.js";
import { traitIdOf, mainLetType, diagnose } from "../testing/analysis.js";

describe("dyn Trait as a type", (): void => {
  function expectUnknownTrait(
    diagnostics: AnalysisResult["diagnostics"],
    traitName: string,
  ): void {
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(diagnostics[0].code).toBe("HEDGE-NAME-001");
    expect(messageOf(diagnostics[0])).toBe(
      `cannot find trait \`${traitName}\` in this scope`,
    );
  }

  it("rejects dyn Draw naming no declared trait, as a function parameter type, with no cascade", (): void => {
    const result = diagnose("fn f(x: dyn Draw) {}");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("rejects dyn Draw naming no declared trait, as a function return type, with no cascade", (): void => {
    const result = diagnose("fn f() -> dyn Draw {}");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("rejects dyn Draw naming no declared trait, as a struct field type, with no cascade", (): void => {
    const result = diagnose("struct S { d: dyn Draw }");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("rejects dyn Draw naming no declared trait, as a let type annotation, with no cascade", (): void => {
    const result = diagnose("fn f() { let mut x: dyn Draw; }");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("counts a generic parameter used only inside a dyn bound's type arguments as used", (): void => {
    const result = diagnose("struct S<T> { d: dyn From<T> }");
    // Only the unknown-trait diagnostic itself - no HEDGE-TYPE-009 "declared
    // but never used" for `T`, since it's genuinely mentioned in the field's
    // own type.
    expectUnknownTrait(result.diagnostics, "From");
  });

  it("resolves a dyn-typed param's pre-registered signature without emitting twice or crashing", (): void => {
    // Referencing `f` by name before its own declaration is analyzed
    // (`let g = f;`) forces its signature through `resolveSlice1Type`,
    // a separate code path from `validateSlice1Type`.
    const result = diagnose(`
      fn f(x: dyn Draw) {}
      fn main() {
        let g = f;
      }
    `);
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("resolves dyn Draw against a declared trait to a DynType naming that trait", (): void => {
    const result = diagnose("trait Draw {} fn f(x: dyn Draw) {}");
    expect(result.diagnostics).toEqual([]);
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item named f");
    const paramType = fn.signature.params[0]?.type;
    assert(paramType?.kind === "DynType", "expected a DynType param");
    expect(paramType.traitId).toBe(traitIdOf(result, "Draw"));
  });

  it.each([
    {
      order: "before",
      source: "trait Draw {} struct Holder { shape: dyn Draw }",
    },
    {
      order: "after",
      source: "struct Holder { shape: dyn Draw } trait Draw {}",
    },
  ])(
    "resolves a top-level struct field typed dyn Draw when the trait is declared $order it",
    ({ source }) => {
      const result = diagnose(source);
      expect(result.diagnostics).toEqual([]);
      const holder = result.program.items.find(
        (item) => item.kind === "Struct",
      );
      assert(holder?.kind === "Struct", "expected a Struct item");
      assert(
        holder.body.kind === "NamedFields",
        "expected a struct with named fields",
      );
      const fieldType = holder.body.fields[0]?.type;
      assert(fieldType?.kind === "DynType", "expected a DynType field");
      expect(fieldType.traitId).toBe(traitIdOf(result, "Draw"));
    },
  );

  it.each([
    {
      order: "before",
      source: "trait Draw {} enum Shape { Boxed(dyn Draw), Empty }",
    },
    {
      order: "after",
      source: "enum Shape { Boxed(dyn Draw), Empty } trait Draw {}",
    },
  ])(
    "resolves a top-level enum variant carrying dyn Draw when the trait is declared $order it",
    ({ source }) => {
      const result = diagnose(source);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it("rejects a top-level struct field typed dyn of a trait that is not object-safe", (): void => {
    const result = diagnose(
      "trait Combine { fn combine(&self, other: Self); } struct Holder { shape: dyn Combine }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(result.diagnostics[0].code).toBe("HEDGE-TRAIT-008");
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Combine` cannot be made into a `dyn` object: method `combine` takes `Self` as a non-receiver argument",
    );
  });

  it("rejects a top-level enum variant carrying dyn of a trait that does not exist, once", (): void => {
    const result = diagnose("enum Shape { Boxed(dyn Missing) }");
    expectUnknownTrait(result.diagnostics, "Missing");
  });

  function expectNotATrait(
    diagnostics: AnalysisResult["diagnostics"],
    name: string,
  ): void {
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(diagnostics[0].code).toBe("HEDGE-NAME-001");
    expect(messageOf(diagnostics[0])).toBe(`\`${name}\` is not a trait`);
  }

  it("rejects dyn Draw naming a struct, with no cascade", (): void => {
    const result = diagnose("struct Draw {} fn f(x: dyn Draw) {}");
    expectNotATrait(result.diagnostics, "Draw");
  });

  it("rejects dyn Color naming an enum, with no cascade", (): void => {
    const result = diagnose("enum Color { Red } fn f(x: dyn Color) {}");
    expectNotATrait(result.diagnostics, "Color");
  });

  it("rejects dyn i32 naming a primitive, with no cascade", (): void => {
    const result = diagnose("fn f(x: dyn i32) {}");
    expectNotATrait(result.diagnostics, "i32");
  });

  it("resolves dyn Draw behind a shared reference", (): void => {
    const result = diagnose("trait Draw {} fn f(x: &dyn Draw) {}");
    expect(result.diagnostics).toEqual([]);
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item named f");
    const paramType = fn.signature.params[0]?.type;
    assert(paramType?.kind === "ReferenceType", "expected a ReferenceType");
    assert(
      paramType.referent.kind === "DynType",
      "expected a DynType referent",
    );
    expect(paramType.referent.traitId).toBe(traitIdOf(result, "Draw"));
  });

  it("resolves dyn Draw as a fixed-size array element type", (): void => {
    const result = diagnose("trait Draw {} fn f(xs: [dyn Draw; 3]) {}");
    expect(result.diagnostics).toEqual([]);
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item named f");
    const paramType = fn.signature.params[0]?.type;
    assert(paramType?.kind === "ArrayType", "expected an ArrayType");
    assert(
      paramType.elementType.kind === "DynType",
      "expected a DynType element",
    );
    expect(paramType.elementType.traitId).toBe(traitIdOf(result, "Draw"));
  });

  it("resolves dyn Draw as a generic type argument", (): void => {
    const result = diagnose(
      "trait Draw {} struct Box<T>(T); fn f(b: Box<dyn Draw>) {}",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an unknown trait named only inside a nested dyn position, with no cascade", (): void => {
    const result = diagnose("fn f(x: &dyn Draw) {}");
    expectUnknownTrait(result.diagnostics, "Draw");
  });

  it("treats two dyn types naming the same trait as equal", (): void => {
    const result = diagnose(
      "trait Draw {} fn f(x: dyn Draw) -> dyn Draw { x }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("treats two dyn types naming different traits as unequal, describing each as `dyn Trait`", (): void => {
    const result = diagnose(
      "trait Draw {} trait Paint {} fn f(x: dyn Draw) -> dyn Paint { x }",
    );
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "return type mismatch: expected `dyn Paint`, found `dyn Draw`",
    );
  });

  it("resolves a dyn param through the pre-registration path to the same DynType", (): void => {
    // `let g = f;` reads `f`'s forward-registered signature, resolved by
    // `resolveSlice1Type` rather than `validateSlice1Type`.
    const result = diagnose(`
      trait Draw {}
      fn f(x: dyn Draw) {}
      fn main() {
        let g = f;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const main = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "main",
    );
    assert(main?.kind === "Function", "expected a Function item named main");
    const letStmt = main.body.statements.find((s) => s.kind === "LetStatement");
    assert(letStmt?.kind === "LetStatement", "expected a let statement");
    const initType = letStmt.initializer;
    assert(isSome(initType), "expected an initializer");
    assert(
      initType.value.type.kind === "FunctionType",
      "expected f to have a FunctionType",
    );
    expect(initType.value.type.params[0]?.kind).toBe("DynType");
  });
});

describe("dyn Trait object safety", (): void => {
  function expectNotObjectSafe(
    diagnostics: AnalysisResult["diagnostics"],
    traitName: string,
    methodName: string,
  ): void {
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(diagnostics[0].code).toBe("HEDGE-TRAIT-008");
    expect(messageOf(diagnostics[0])).toBe(
      `trait \`${traitName}\` cannot be made into a \`dyn\` object: method \`${methodName}\` takes \`Self\` as a non-receiver argument`,
    );
  }

  it("rejects dyn of a trait whose method takes Self by value as a non-receiver argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("rejects dyn of a trait whose method takes &Self as a non-receiver argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: &Self);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("rejects dyn of a trait whose method takes &mut Self as a non-receiver argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: &mut Self);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("rejects dyn of a trait whose method takes a fixed-size array of Self as an argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, others: [Self; 2]);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("rejects dyn of a trait whose method takes Self as a generic type argument", (): void => {
    const result = diagnose(`
      struct Box<T>(T);
      trait Combine {
        fn combine(&self, other: Box<Self>);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  it("accepts dyn of a trait whose only Self mentions are the receiver and the return type", (): void => {
    const result = diagnose(`
      trait Builder {
        fn dup(&self) -> Self;
        fn size(&self) -> i32;
      }
      fn f(x: dyn Builder) {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts dyn of a trait with a generic method", (): void => {
    const result = diagnose(`
      trait Visitor {
        fn accept<T>(&self, value: T) -> i32;
      }
      fn f(x: dyn Visitor) {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("does not flag a non-object-safe trait declared on its own or used only as a bound", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
      }
      fn g<T: Combine>(x: T) {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports one diagnostic for a trait with more than one Self-argument method", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
        fn merge(&self, other: Self);
      }
      fn f(x: dyn Combine) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Combine", "combine");
  });

  function expectNotObjectSafeViaSupertrait(
    diagnostics: AnalysisResult["diagnostics"],
    traitName: string,
    supertraitName: string,
    methodName: string,
  ): void {
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(diagnostics[0].code).toBe("HEDGE-TRAIT-008");
    expect(messageOf(diagnostics[0])).toBe(
      `trait \`${traitName}\` cannot be made into a \`dyn\` object: supertrait \`${supertraitName}\`'s method \`${methodName}\` takes \`Self\` as a non-receiver argument`,
    );
  }

  it("rejects dyn of a trait whose supertrait is not object-safe", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
      }
      trait Extended: Combine {
        fn describe(&self) -> i32;
      }
      fn f(x: dyn Extended) {}
    `);
    expectNotObjectSafeViaSupertrait(
      result.diagnostics,
      "Extended",
      "Combine",
      "combine",
    );
  });

  it("rejects dyn of a trait whose non-object-safe supertrait is reached transitively", (): void => {
    const result = diagnose(`
      trait Base {
        fn take(&self, other: Self);
      }
      trait Middle: Base {}
      trait Top: Middle {}
      fn f(x: dyn Top) {}
    `);
    expectNotObjectSafeViaSupertrait(result.diagnostics, "Top", "Base", "take");
  });

  it("accepts dyn of a trait whose supertraits are all object-safe", (): void => {
    const result = diagnose(`
      trait Base {
        fn size(&self) -> i32;
      }
      trait Extended: Base {
        fn describe(&self) -> i32;
      }
      fn f(x: dyn Extended) {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports one diagnostic when a trait and its supertrait both take a Self argument", (): void => {
    const result = diagnose(`
      trait Combine {
        fn combine(&self, other: Self);
      }
      trait Extended: Combine {
        fn merge(&self, other: Self);
      }
      fn f(x: dyn Extended) {}
    `);
    expectNotObjectSafe(result.diagnostics, "Extended", "merge");
  });
});

describe("dyn Trait unsize coercion", (): void => {
  const draw = `
    trait Draw { fn draw(&self) -> i32; }
    struct Point { x: i32 }
    impl Draw for Point { fn draw(&self) -> i32 { self.x } }
  `;

  it("accepts a concrete value where `dyn Trait` is expected (by value)", (): void => {
    const result = diagnose(`
      ${draw}
      fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() { print(render(Point { x: 1 })); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `&T` where `&dyn Trait` is expected", (): void => {
    const result = diagnose(`
      ${draw}
      fn render(d: &dyn Draw) -> i32 { d.draw() }
      fn main() { let p = Point { x: 2 }; print(render(&p)); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `&mut T` where `&mut dyn Trait` is expected", (): void => {
    const result = diagnose(`
      ${draw}
      fn render(d: &mut dyn Draw) -> i32 { d.draw() }
      fn main() { let mut p = Point { x: 3 }; print(render(&mut p)); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a shared borrow where `&mut dyn Trait` is expected", (): void => {
    const result = diagnose(`
      ${draw}
      fn render(d: &mut dyn Draw) -> i32 { d.draw() }
      fn main() { let p = Point { x: 3 }; print(render(&p)); }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("coerces a concrete value in `dyn` return position", (): void => {
    const result = diagnose(`
      ${draw}
      fn make() -> dyn Draw { Point { x: 4 } }
      fn main() { print(make().draw()); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("coerces a concrete value in a `let: dyn Trait` binding", (): void => {
    const result = diagnose(`
      ${draw}
      fn main() {
        let d: dyn Draw = Point { x: 5 };
        print(d.draw());
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("coerces each element of a `[dyn Trait; N]` literal independently", (): void => {
    const result = diagnose(`
      ${draw}
      struct Square { s: i32 }
      impl Draw for Square { fn draw(&self) -> i32 { self.s } }
      fn main() {
        let xs: [dyn Draw; 2] = [Point { x: 1 }, Square { s: 2 }];
        print(xs[0].draw());
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const xsType = mainLetType(result, "xs");
    assert(xsType.kind === "ArrayType", "expected an array type");
    expect(xsType.elementType.kind).toBe("DynType");
  });

  it("still rejects a concrete value whose type does not implement the trait", (): void => {
    const result = diagnose(`
      ${draw}
      struct Other { y: i32 }
      fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() { print(render(Other { y: 1 })); }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("accepts a `dyn` coercion satisfied only by a blanket impl, composing a real witness for it", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> i32; }
      trait Marker {}
      impl<T: Marker> Draw for T { fn draw(&self) -> i32 { 0 } }
      struct Point { x: i32 }
      impl Marker for Point {}
      fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() { print(render(Point { x: 1 })); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("coerces a bounded generic parameter to `dyn Trait`, forwarding the caller's witness", (): void => {
    const result = diagnose(`
      ${draw}
      fn erase<T: Draw>(x: T) -> dyn Draw { x }
      fn main() { print(erase(Point { x: 1 }).draw()); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects assigning through a dereferenced `dyn Trait` place", (): void => {
    const result = diagnose(`
      ${draw}
      fn swap_in(r: &mut dyn Draw, v: dyn Draw) { *r = v; }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a `dyn Draw` place",
    );
  });

  it("reports only the dyn-place diagnostic when the RHS also has the wrong type, without cascading a type mismatch", (): void => {
    const result = diagnose(`
      ${draw}
      fn swap_in(r: &mut dyn Draw, v: i32) { *r = v; }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a `dyn Draw` place",
    );
  });

  it("rejects assigning a value of the wrong type to an existing binding", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: i32 = 1;
        x = "wrong";
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type mismatch: expected `i32`, found `str`",
    );
  });

  it("reports only the unresolved-name diagnostic for an assignment to an undeclared binding, without cascading a type mismatch", (): void => {
    const result = diagnose(`
      fn main() {
        nonexistent = 5;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("still allows rebinding a `dyn Trait` variable directly", (): void => {
    const result = diagnose(`
      ${draw}
      struct Square { s: i32 }
      impl Draw for Square { fn draw(&self) -> i32 { self.s } }
      fn main() {
        let mut d: dyn Draw = Point { x: 1 };
        d = Square { s: 2 };
        print(d.draw());
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});
