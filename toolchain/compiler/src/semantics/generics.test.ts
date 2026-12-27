import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { isSome } from "../option.js";
import {
  mainLetType,
  diagnose,
  diagnoseWithPrelude,
} from "../testing/analysis.js";

describe("generic parameter shadowing an outer type of the same name", (): void => {
  it("resolves a function's own type parameter over an outer struct of the same name, with a warning", (): void => {
    const result = diagnose("struct T {} fn f<T>(x: T) {}");
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(errors).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("HEDGE-LINT-002");
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item");
    expect(fn.signature.params[0]?.type.kind).toBe("NamedType");
  });

  it("resolves a function's own type parameter over an outer enum of the same name, with a warning", (): void => {
    const result = diagnose("enum T {} fn f<T>(x: T) {}");
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(errors).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("HEDGE-LINT-002");
    const fn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fn?.kind === "Function", "expected a Function item");
    expect(fn.signature.params[0]?.type.kind).toBe("NamedType");
  });

  it("warns once per occurrence when a shadowing type parameter is used more than once in a signature", (): void => {
    const result = diagnose("struct T {} fn f<T>(x: T) -> T { x }");
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(warnings).toHaveLength(2);
    expect(warnings.every((w) => w.code === "HEDGE-LINT-002")).toBe(true);
  });

  it("resolves a struct's own type parameter over an outer struct of the same name, with a warning", (): void => {
    const result = diagnose("struct T {} struct Pair<T> { a: T }");
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(errors).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("HEDGE-LINT-002");
    const pair = result.program.items.find(
      (item) => item.kind === "Struct" && item.name.text === "Pair",
    );
    assert(pair?.kind === "Struct", "expected a Struct item");
    assert(pair.body.kind === "NamedFields", "expected named fields");
    expect(pair.body.fields[0]?.type.kind).toBe("NamedType");
  });

  it("does not warn when a generic parameter does not collide with any outer type", (): void => {
    const result = diagnose("fn f<T>(x: T) -> T { x }");
    expect(result.diagnostics).toEqual([]);
  });
});

describe("generic struct/enum instantiation identity", (): void => {
  it("reports a conflict when a generic parameter is bound to two differently-instantiated arguments of the same generic struct", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn same<T>(a: T, b: T) {}
      fn main() {
        same(Wrapper { value: 1 }, Wrapper { value: "s" });
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 2 to function `same` type mismatch: expected `Wrapper<i32>`, found `Wrapper<str>`",
    );
  });

  it("does not report a conflict when a generic parameter is bound to the same instantiation from two separate construction sites", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn same<T>(a: T, b: T) {}
      fn main() {
        same(Wrapper { value: 1 }, Wrapper { value: 2 });
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a nominal type reference supplying more type arguments than the struct declares", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn f(x: Wrapper<i32, str>) {}
      fn main() { print(0); }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type `Wrapper` declares 1 generic parameter(s), but 2 were supplied",
    );
  });

  it("accepts a nominal type reference omitting a trailing generic parameter that has a default", (): void => {
    const result = diagnose(`
      struct Marker<T = i32> { value: T }
      fn f(x: Marker) {}
      fn main() { print(0); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("materializes a nominal type reference's omitted default so it matches an explicit spelling of the same instantiation", (): void => {
    const result = diagnose(`
      struct Marker<T = i32> { value: T }
      fn want_i32(m: Marker<i32>) {}
      fn main() { let m: Marker = Marker { value: 1 }; want_i32(m); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  const defaultedReturnCases: readonly {
    readonly name: string;
    readonly type: string;
    readonly trait: string;
    readonly fn: string;
    readonly typeFirst: boolean;
  }[] = [
    {
      name: "a struct declared before the trait",
      type: "struct Marker<T = i32>(T);",
      trait: "trait Make { fn make(&self) -> Marker; }",
      fn: "fn f<M: Make>(m: M) -> Marker<i32> { m.make() }",
      typeFirst: true,
    },
    {
      name: "a struct declared after the trait",
      type: "struct Marker<T = i32>(T);",
      trait: "trait Make { fn make(&self) -> Marker; }",
      fn: "fn f<M: Make>(m: M) -> Marker<i32> { m.make() }",
      typeFirst: false,
    },
    {
      name: "a struct whose default names a later defaulted struct, bare on both sides",
      type: "struct Outer<T = Inner>(T); struct Inner<U = i32>(U);",
      trait: "trait Make { fn make(&self) -> Outer; }",
      fn: "fn f<M: Make>(m: M) -> Outer { m.make() }",
      typeFirst: true,
    },
    {
      name: "a struct whose default names a later defaulted struct, against its full spelling",
      type: "struct Outer<T = Inner>(T); struct Inner<U = i32>(U);",
      trait: "trait Make { fn make(&self) -> Outer; }",
      fn: "fn f<M: Make>(m: M) -> Outer<Inner<i32>> { m.make() }",
      typeFirst: true,
    },
    {
      name: "a struct whose default is a dyn trait, bare on both sides",
      type: "trait Draw { fn d(&self); } struct Holder<T = dyn Draw>(T);",
      trait: "trait Make { fn make(&self) -> Holder; }",
      fn: "fn f<M: Make>(m: M) -> Holder { m.make() }",
      typeFirst: true,
    },
    {
      name: "an enum declared before the trait",
      type: "enum Slot<T = i32> { Full(T), Empty }",
      trait: "trait Make { fn make(&self) -> Slot; }",
      fn: "fn f<M: Make>(m: M) -> Slot<i32> { m.make() }",
      typeFirst: true,
    },
    {
      name: "an enum declared after the trait",
      type: "enum Slot<T = i32> { Full(T), Empty }",
      trait: "trait Make { fn make(&self) -> Slot; }",
      fn: "fn f<M: Make>(m: M) -> Slot<i32> { m.make() }",
      typeFirst: false,
    },
  ];

  it.each(defaultedReturnCases)(
    "materializes an omitted default in a trait method's return type naming $name",
    ({ type, trait, fn, typeFirst }): void => {
      const declarations = typeFirst ? [type, trait] : [trait, type];
      const result = diagnose(`
        ${declarations.join("\n")}
        ${fn}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "a default naming a later defaulted struct",
      types: "struct Outer<T = Inner>(T); struct Inner<U = i32>(U);",
      bare: "Outer",
      full: "Outer<Inner<i32>>",
    },
    {
      name: "a default naming an earlier defaulted struct",
      types: "struct Inner<U = i32>(U); struct Outer<T = Inner>(T);",
      bare: "Outer",
      full: "Outer<Inner<i32>>",
    },
    {
      name: "a chain of three defaults declared outermost first",
      types: "struct A<T = B>(T); struct B<U = C>(U); struct C<V = i32>(V);",
      bare: "A",
      full: "A<B<C<i32>>>",
    },
    {
      name: "a chain of three defaults declared innermost first",
      types: "struct C<V = i32>(V); struct B<U = C>(U); struct A<T = B>(T);",
      bare: "A",
      full: "A<B<C<i32>>>",
    },
    {
      name: "a chain of three defaults declared middle first",
      types: "struct B<U = C>(U); struct A<T = B>(T); struct C<V = i32>(V);",
      bare: "A",
      full: "A<B<C<i32>>>",
    },
    {
      name: "an enum default naming a later defaulted struct",
      types:
        "enum Slot<T = Inner> { Full(T), Empty } struct Inner<U = i32>(U);",
      bare: "Slot",
      full: "Slot<Inner<i32>>",
    },
  ])(
    "accepts a bare type as its fully spelled-out instantiation in a function signature ($name)",
    ({ types, bare, full }): void => {
      const result = diagnose(`
        ${types}
        fn widen(x: ${bare}) -> ${full} { x }
        fn narrow(x: ${full}) -> ${bare} { x }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "a struct field",
      types:
        "struct A<T = B>(T); struct C<V = i32>(V); struct B<U = i32> { value: U, other: C }",
    },
    {
      name: "an enum variant field",
      types:
        "struct A<T = B>(T); struct C<V = i32>(V); enum B<U = i32> { Full(U, C), Empty }",
    },
  ])(
    "accepts a field omitting a default when an earlier default reorders its owner ($name)",
    ({ types }): void => {
      const result = diagnose(`
        ${types}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "two structs whose defaults name each other with explicit arguments",
      types: "struct A<T = B<i32>>(T); struct B<U = A<i32>>(U);",
    },
    {
      name: "a struct whose default names itself with an explicit argument",
      types: "struct A<T = A<i32>>(T);",
    },
    {
      name: "a default consuming another whose own default is fully explicit",
      types: "struct A<T = B>(T); struct B<U = A<i32>>(U);",
    },
    {
      name: "a struct reference supplying the parameter whose default names the owner",
      types:
        "struct A<T = B<i32, i32>>(T); struct B<U, V = A, W = i32>(U, V, W);",
    },
    {
      name: "an enum reference supplying the parameter whose default names the owner",
      types:
        "struct A<T = E<i32, i32>>(T); enum E<U, V = A, W = i32> { Full(U, V, W), Empty }",
    },
    {
      name: "an enum default naming a name whose struct resolves first",
      types: "struct A<T = i32>(T); enum A<U = A> { V(U) }",
    },
    {
      name: "an enum declared before the struct that resolves first",
      types: "enum A<U = A> { V(U) } struct A<T = i32>(T);",
    },
  ])(
    "accepts defaults that only name each other with their arguments supplied ($name)",
    ({ types }): void => {
      const result = diagnose(`
        ${types}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "a struct",
      types: "struct A<T = i32>(T); struct i32<U = A>(U);",
    },
    {
      name: "a struct defaulting to its own name",
      types: "struct i32<T = i32>(T);",
    },
    {
      name: "an enum",
      types: "struct A<T = bool>(T); enum bool<U = A> { V(U) }",
    },
  ])(
    "accepts a default naming a primitive beside a declaration of the same name ($name)",
    ({ types }): void => {
      const result = diagnose(`
        ${types}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "two structs whose defaults name each other",
      types: "struct A<T = B>(T); struct B<U = A>(U);",
      message: "the generic parameter defaults of `A` form a cycle through `B`",
    },
    {
      name: "a struct whose default names itself",
      types: "struct A<T = A>(T);",
      message: "the generic parameter defaults of `A` form a cycle through `A`",
    },
    {
      name: "a cycle reached through another type's explicit argument",
      types: "struct A<T = Wrap<B>>(T); struct Wrap<X>(X); struct B<U = A>(U);",
      message: "the generic parameter defaults of `A` form a cycle through `B`",
    },
    {
      name: "a reference omitting the one parameter whose default names the owner",
      types: "struct A<T = B<i32>>(T); struct B<U, V = A>(U, V);",
      message: "the generic parameter defaults of `A` form a cycle through `B`",
    },
    {
      name: "a reference omitting only the trailing parameter whose default names the owner",
      types:
        "struct A<T = B<i32, i32>>(T); struct B<U, V = i32, W = A>(U, V, W);",
      message: "the generic parameter defaults of `A` form a cycle through `B`",
    },
    {
      name: "a struct default naming itself while an enum shares its name",
      types: "struct A<T = A>(T); enum A { V }",
      message: "the generic parameter defaults of `A` form a cycle through `A`",
    },
    {
      name: "a struct default naming itself while a later enum with defaults shares its name",
      types: "struct A<T = A>(T); enum A<U = i32> { V(U) }",
      message: "the generic parameter defaults of `A` form a cycle through `A`",
    },
    {
      name: "a struct and an enum whose defaults name each other",
      types: "struct A<T = E>(T); enum E<U = A> { V(U) }",
      message: "the generic parameter defaults of `A` form a cycle through `E`",
    },
  ])(
    "rejects a cycle of generic defaults once ($name)",
    ({ types, message }): void => {
      const result = diagnose(`
        ${types}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(message);
    },
  );

  it.each([
    { kind: "struct", type: "struct Marker<T = i32>(T);", name: "Marker" },
    {
      kind: "enum",
      type: "enum Marker<T = i32> { Full(T), Empty }",
      name: "Marker",
    },
  ])(
    "accepts a supertrait argument naming a defaulted $kind that omits its default",
    ({ type, name }): void => {
      const result = diagnose(`
        ${type}
        trait Base<T> {}
        trait Child: Base<${name}> {}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it("compares nested generic instantiations structurally", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn same<T>(a: T, b: T) {}
      fn main() {
        same(
          Wrapper { value: Wrapper { value: 1 } },
          Wrapper { value: Wrapper { value: "s" } },
        );
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 2 to function `same` type mismatch: expected `Wrapper<Wrapper<i32>>`, found `Wrapper<Wrapper<str>>`",
    );
  });

  it("distinguishes two differently-instantiated enum values the same way it does for structs", (): void => {
    const result = diagnose(`
      enum GenericBox<T> { Has(T) }
      fn same<T>(a: T, b: T) {}
      fn main() {
        same(GenericBox::Has(1), GenericBox::Has("s"));
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 2 to function `same` type mismatch: expected `GenericBox<i32>`, found `GenericBox<str>`",
    );
  });

  it("enforces a concrete generic instantiation declared on a function parameter", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn take(w: Wrapper<i32>) {}
      fn main() {
        take(Wrapper { value: "s" });
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 1 to function `take` type mismatch: expected `Wrapper<i32>`, found `Wrapper<str>`",
    );
  });

  it("constructs a named-field struct against an outer expected instantiation instead of defaulting the field independently", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w: Wrapper<i64> = Wrapper { value: 1 };
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const type = mainLetType(result, "w");
    assert(type.kind === "StructType", "expected a StructType");
    expect(type.typeArguments).toEqual([{ kind: "PrimitiveI64Type" }]);
  });

  it("constructs a named-field enum variant against an outer expected instantiation instead of defaulting the field independently", (): void => {
    const result = diagnose(`
      enum Wrapper<T> { Has { value: T } }
      fn main() {
        let w: Wrapper<i64> = Wrapper::Has { value: 1 };
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const type = mainLetType(result, "w");
    assert(type.kind === "EnumType", "expected an EnumType");
    expect(type.typeArguments).toEqual([{ kind: "PrimitiveI64Type" }]);
  });

  it("reports exactly one diagnostic when a named-field struct construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w: Wrapper<str> = Wrapper::<i32> { value: 1 };
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Wrapper` type mismatch: expected `Wrapper<i32>`, found `Wrapper<str>`",
    );
  });

  it("reports exactly one diagnostic when a named-field enum-variant construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      enum Wrapper<T> { Has { value: T } }
      fn main() {
        let w: Wrapper<str> = Wrapper::Has::<i32> { value: 1 };
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Has` type mismatch: expected `Wrapper<i32>`, found `Wrapper<str>`",
    );
  });

  it("reports exactly one diagnostic when a tuple-struct construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      struct Pair<T>(T);
      fn main() {
        let p: Pair<str> = Pair::<i32>(5);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Pair` type mismatch: expected `Pair<i32>`, found `Pair<str>`",
    );
  });

  it("reports exactly one diagnostic when an enum-variant construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      enum Pair<T> { Has(T) }
      fn main() {
        let p: Pair<str> = Pair::Has::<i32>(5);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Pair::Has` type mismatch: expected `Pair<i32>`, found `Pair<str>`",
    );
  });

  it("reports exactly one diagnostic when a unit-variant construction's own turbofish conflicts with an outer expected type", (): void => {
    const result = diagnose(`
      enum Pair<T> { Has, Other(T) }
      fn main() {
        let p: Pair<str> = Pair::Has::<i32>();
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Pair::Has` type mismatch: expected `Pair<i32>`, found `Pair<str>`",
    );
  });
});

describe("bare unit-variant path construction (no call syntax) for a generic enum", (): void => {
  it("resolves a generic enum's unit variant referenced bare against a let annotation", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let a: Maybe<i32> = Maybe::None;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant referenced bare against an enclosing function's declared return type", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn make_none() -> Maybe<i32> {
        Maybe::None
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant produced by a match arm, checked against an enclosing let annotation", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let flag = true;
        let a: Maybe<i32> = match flag {
          true => Maybe::Some(5),
          false => Maybe::None,
        };
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant produced by a match arm, checked against an enclosing function's return type", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn pick(flag: bool) -> Maybe<i32> {
        match flag {
          true => Maybe::Some(5),
          false => Maybe::None,
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant produced by an if/else branch, checked against an enclosing let annotation", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let flag = true;
        let a: Maybe<i32> = if flag { Maybe::Some(5) } else { Maybe::None };
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports exactly one cannot-infer diagnostic for a generic enum's unit variant referenced with no resolvable context anywhere", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let a = Maybe::None;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot infer type of generic parameter `T` without an explicit type annotation or turbofish",
    );
  });

  it("reports one cannot-infer diagnostic per unresolved parameter for a two-parameter unit variant with no resolvable context", (): void => {
    const result = diagnose(`
      enum Pair<A, B> { First(A), Second(B), Empty }
      fn main() {
        let a = Pair::Empty;
      }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot infer type of generic parameter `A` without an explicit type annotation or turbofish",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "cannot infer type of generic parameter `B` without an explicit type annotation or turbofish",
    );
  });

  it("leaves a non-generic enum's unit variant unaffected", (): void => {
    const result = diagnose(`
      enum Maybe { Some(i32), None }
      fn main() {
        let a = Maybe::None;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves Self's own abstract type parameter for a unit variant constructed inside a generic impl's method body", (): void => {
    const result = diagnoseWithPrelude(`
      enum Maybe<T> { Some(T), None }
      impl<T: Clone> Clone for Maybe<T> {
        fn clone(&self) -> Self {
          match self {
            Maybe::Some(x) => Maybe::Some(x.clone()),
            Maybe::None => Maybe::None,
          }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a generic enum's unit variant from its own explicit turbofish, with no other context", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let a = Maybe::None::<i32>;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports a conflict when a unit variant's own explicit turbofish disagrees with an outer expected type", (): void => {
    const result = diagnose(`
      enum Maybe<T> { Some(T), None }
      fn main() {
        let a: Maybe<i32> = Maybe::None::<str>;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "call to `Maybe::None` type mismatch: expected `Maybe<str>`, found `Maybe<i32>`",
    );
  });
});

describe("generic substitution through a nominal type's own type arguments", (): void => {
  it("substitutes a generic function's return type when it names a generic struct instantiated by the call's own binding", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn wrap<T>(x: T) -> Wrapper<T> { Wrapper { value: x } }
      fn main() {
        let a: Wrapper<i32> = wrap(1);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("substitutes a struct field's declared generic type against the object's own resolved instantiation", (): void => {
    const result = diagnose(`
      struct Pair<T> { a: T }
      fn get_a(p: Pair<i32>) -> i32 { p.a }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects a field access whose substituted type disagrees with the declared return type", (): void => {
    const result = diagnose(`
      struct Pair<T> { a: T }
      fn get_a(p: Pair<i32>) -> str { p.a }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "return type mismatch: expected `str`, found `i32`",
    );
  });

  it("substitutes a field's declared type against the receiver's own instantiation inside a method body", (): void => {
    const result = diagnose(`
      struct Pair<T> { a: T }
      impl Pair<i32> {
        fn get_a(&self) -> i32 { self.a }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("nested generic field validation at construction, when a turbofish already fixes it", (): void => {
  it("reconciles a named field's nested generic type once a turbofish already resolves it", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      struct Outer<T> { inner: Wrapper<T> }
      fn main() {
        let o = Outer::<i32> { inner: Wrapper { value: "s" } };
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    // The nested `Wrapper { value: "s" }` now checks against the outer
    // turbofish's own expected instantiation (`Wrapper<i32>`), so the
    // mismatch is reported at its own innermost offending field, not
    // re-derived one level up as a whole-type mismatch on `inner`.
    expect(messageOf(result.diagnostics[0])).toBe(
      "field `value` type mismatch: expected `i32`, found `str`",
    );
  });

  it("reconciles a positional field's nested generic type once a turbofish already resolves it", (): void => {
    const result = diagnose(`
      struct Wrapper<T>(T);
      struct Outer<T>(Wrapper<T>);
      fn main() {
        let o = Outer::<i32>(Wrapper("s"));
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 1 to struct `Wrapper` type mismatch: expected `i32`, found `str`",
    );
  });
});

describe("generic parameter used as a fixed-size array's element type", (): void => {
  it.each([
    [
      "resolves a struct field typed as a fixed-size array of its own declared type parameter",
      "struct Container<T> { items: [T; 3] }",
    ],
    [
      "resolves an enum tuple-variant field typed as a fixed-size array of its own declared type parameter",
      "enum Wrap<T> { V([T; 2]) }",
    ],
    [
      "resolves an empty fixed-size array of a declared generic type parameter",
      "fn f<T>(x: [T; 0]) {}",
    ],
  ])("%s", (_title, source): void => {
    const result = diagnose(source);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a generic type parameter used with a type-argument list inside an array's element-type position", (): void => {
    const result = diagnose("fn f<T>(x: [T<i32>; 3]) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-UNSUPPORTED-001");
  });

  it("reports the type-argument-list diagnostic, not the behind-reference rejection, for a generic type parameter with type arguments inside an array element type behind a reference", (): void => {
    const result = diagnose("fn f<T>(x: &[T<i32>; 3]) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "generic type parameter `T` does not accept type arguments",
    );
  });

  it("reports the array's own undeclared length name, not the behind-reference rejection, for a generic array element behind a reference with an invalid length", (): void => {
    const result = diagnose("fn f<T>(x: &[T; MISSING]) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      'Cannot find name "MISSING" in this scope.',
    );
  });

  it("rejects an undeclared name used as an array's element type, with no generics involved", (): void => {
    const result = diagnose("fn f(x: [Bogus; 3]) {}");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-NAME-001");
  });
});

describe("declared generic parameter names survive onto a resolved signature", (): void => {
  it("carries a generic function's declared type-parameter name onto its resolved FunctionType", (): void => {
    const result = diagnose(`
      fn identity<T>(x: T) -> T { x }
      fn main() {
        let f = identity;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const mainFn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "main",
    );
    assert(mainFn?.kind === "Function", "expected a Function item");
    const letStatement = mainFn.body.statements.find(
      (s) => s.kind === "LetStatement",
    );
    assert(letStatement?.kind === "LetStatement", "expected a LetStatement");
    assert(isSome(letStatement.initializer), "expected an initializer");
    const initType = letStatement.initializer.value.type;
    assert(initType.kind === "FunctionType", "expected a FunctionType");
    expect(initType.genericParams).toEqual(["T"]);
  });

  it("carries a generic function's declared type-parameter name onto its own FunctionDecl", (): void => {
    const result = diagnose("fn identity<T>(x: T) -> T { x }");
    expect(result.diagnostics).toEqual([]);
    const identity = result.program.items.find(
      (item) =>
        item.kind === "Function" && item.signature.name.text === "identity",
    );
    assert(identity?.kind === "Function", "expected a Function item");
    expect(identity.signature.generics).toEqual(["T"]);
  });

  it("leaves generics empty for a non-generic function's FunctionDecl and resolved FunctionType", (): void => {
    const result = diagnose(`
      fn f(x: i32) -> i32 { x }
      fn main() {
        let g = f;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const fDecl = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(fDecl?.kind === "Function", "expected a Function item");
    expect(fDecl.signature.generics).toEqual([]);

    const mainFn = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "main",
    );
    assert(mainFn?.kind === "Function", "expected a Function item");
    const letStatement = mainFn.body.statements.find(
      (s) => s.kind === "LetStatement",
    );
    assert(letStatement?.kind === "LetStatement", "expected a LetStatement");
    assert(isSome(letStatement.initializer), "expected an initializer");
    const initType = letStatement.initializer.value.type;
    assert(initType.kind === "FunctionType", "expected a FunctionType");
    expect(initType.genericParams).toEqual([]);
  });

  it("carries a generic struct's declared type-parameter name onto its own StructDecl", (): void => {
    const result = diagnose("struct Wrapper<T> { value: T }");
    expect(result.diagnostics).toEqual([]);
    const wrapper = result.program.items.find(
      (item) => item.kind === "Struct" && item.name.text === "Wrapper",
    );
    assert(wrapper?.kind === "Struct", "expected a Struct item");
    expect(wrapper.generics).toEqual(["T"]);
  });

  it("carries a generic enum's declared type-parameter name onto its own EnumDecl", (): void => {
    const result = diagnose("enum Container<T> { Has(T), Empty }");
    expect(result.diagnostics).toEqual([]);
    const container = result.program.items.find(
      (item) => item.kind === "Enum" && item.name.text === "Container",
    );
    assert(container?.kind === "Enum", "expected an Enum item");
    expect(container.generics).toEqual(["T"]);
  });

  it("leaves generics empty for a non-generic struct and enum", (): void => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      enum Color { Red, Green, Blue }
    `);
    expect(result.diagnostics).toEqual([]);
    const point = result.program.items.find(
      (item) => item.kind === "Struct" && item.name.text === "Point",
    );
    assert(point?.kind === "Struct", "expected a Struct item");
    expect(point.generics).toEqual([]);

    const color = result.program.items.find(
      (item) => item.kind === "Enum" && item.name.text === "Color",
    );
    assert(color?.kind === "Enum", "expected an Enum item");
    expect(color.generics).toEqual([]);
  });

  it("preserves declaration order for multiple generic parameters", (): void => {
    const result = diagnose("fn pair<T, U>(a: T, b: U) -> T { a }");
    expect(result.diagnostics).toEqual([]);
    const pair = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "pair",
    );
    assert(pair?.kind === "Function", "expected a Function item");
    expect(pair.signature.generics).toEqual(["T", "U"]);
  });

  it("lists a generic parameter only ever used through a reference hop", (): void => {
    const result = diagnose("fn f<T>(x: &T) {}");
    expect(result.diagnostics).toEqual([]);
    const f = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(f?.kind === "Function", "expected a Function item");
    expect(f.signature.generics).toEqual(["T"]);
  });

  it("leaves generics empty for a lifetime-only parameter list", (): void => {
    const result = diagnose("fn f<'a>(x: &'a i32) -> &'a i32 { x }");
    expect(result.diagnostics).toEqual([]);
    const f = result.program.items.find(
      (item) => item.kind === "Function" && item.signature.name.text === "f",
    );
    assert(f?.kind === "Function", "expected a Function item");
    expect(f.signature.generics).toEqual([]);
  });
});
