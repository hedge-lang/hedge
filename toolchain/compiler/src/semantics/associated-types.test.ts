import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { isSome, none, some } from "../option.js";
import type { AnalysisResult } from "./analyzer.js";
import type {
  FunctionDef as SemanticsFunctionDef,
  ImplDecl as SemanticsImplDecl,
  Type as SemanticsType,
} from "./ast.js";
import { traitIdOf, mainLetType, diagnose } from "../testing/analysis.js";

describe("associated types and trait projections", (): void => {
  describe("a trait's own declaration", (): void => {
    it("type-checks a required associated type used as Self::Item in a method's return type", (): void => {
      const result = diagnose(`
        enum Maybe<T> { Some(T), None }
        trait Iterator {
          type Item;
          fn next(&mut self) -> Maybe<Self::Item>;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("type-checks Self::Item used as a method's own parameter type", (): void => {
      const result = diagnose(`
        trait Sink {
          type Item;
          fn accept(&mut self, x: Self::Item);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("type-checks Self::Item used inside a default (bodied) method's own signature", (): void => {
      const result = diagnose(`
        trait Peekable {
          type Item;
          fn peek(&self) -> Self::Item { 0 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects Self::Bogus when the trait declares no associated type named Bogus", (): void => {
      const result = diagnose(`
        enum Maybe<T> { Some(T), None }
        trait Iterator {
          type Item;
          fn next(&mut self) -> Maybe<Self::Bogus>;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find associated type `Bogus` on trait `Iterator`",
      );
    });

    it("type-checks bare Self used as a method's return type", (): void => {
      const result = diagnose(`
        trait Cloneable {
          fn clone_it(&self) -> Self;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("type-checks two required associated types both referenced in the same trait", (): void => {
      const result = diagnose(`
        trait Map {
          type Key;
          type Value;
          fn get(&self, k: Self::Key) -> Self::Value;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("type-checks Self::Item nested inside a reference and an array in a method signature", (): void => {
      const result = diagnose(`
        trait Batch {
          type Item;
          fn peek_ref(&self) -> &Self::Item;
          fn fill(&self, out: [Self::Item; 3]);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a trait method's own generic parameter, not just the trait's own generics", (): void => {
      const result = diagnose(`
        trait Mapper {
          fn map<U>(&self, value: U);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a trait method's own bound referencing a sibling generic parameter, not persisting it as an unresolved unit type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Foo { fn use_it<V: Convert<W>, W>(&self, x: V) -> W; }
      `);
      expect(result.diagnostics).toEqual([]);
      const trait = result.program.items.find(
        (item) => item.kind === "Trait" && item.name === "Foo",
      );
      assert(trait?.kind === "Trait", "expected a top-level trait named Foo");
      const method = trait.methods.find((m) => m.name === "use_it");
      assert(method !== undefined, "expected a use_it method");
      const bounds = method.genericParamBounds.get("V") ?? [];
      expect(bounds).toHaveLength(1);
      expect(bounds[0]?.name).toBe(traitIdOf(result, "Convert"));
      const arg = bounds[0]?.typeArguments[0];
      assert(arg?.kind === "NamedType", "expected W to resolve as a NamedType");
      expect(arg.path.segments).toEqual(["W"]);
    });
  });

  describe("an impl missing a required associated type", (): void => {
    it("rejects an impl that omits the trait's own required associated type", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; fn next(&mut self) -> i32; }
        struct Counter { n: i32 }
        impl Iterator for Counter { fn next(&mut self) -> i32 { 0 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Iterator` for `Counter` is missing associated type `Item`",
      );
    });

    it("reports each missing required associated type separately when a trait declares two", (): void => {
      const result = diagnose(`
        trait Map { type Key; type Value; }
        struct Dict { n: i32 }
        impl Map for Dict {}
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "impl of trait `Map` for `Dict` is missing associated type `Key`",
        "impl of trait `Map` for `Dict` is missing associated type `Value`",
      ]);
    });

    it("rejects a blanket impl that omits the trait's own required associated type", (): void => {
      const result = diagnose(`
        trait A {}
        trait Iterator { type Item; }
        impl<T: A> Iterator for T {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Iterator` for `T` is missing associated type `Item`",
      );
    });

    it("accepts an impl that defines every required associated type", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; fn next(&mut self) -> i32; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          fn next(&mut self) -> i32 { 0 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still reports the defined associated type's own bad value type, with no duplicate diagnostic", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter { type Item = Bogus; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `Bogus` in this scope",
      );
    });

    it("rejects an impl-defined associated type the trait doesn't declare", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          type Bogus = i32;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Iterator` for `Counter` defines associated type `Bogus`, which trait `Iterator` does not declare",
      );
    });

    it("still rejects Self::Bogus when the impl defines it but the trait doesn't declare it", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          type Bogus = i32;
          fn peek(&self) -> Self::Bogus { 0 }
        }
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "impl of trait `Iterator` for `Counter` defines associated type `Bogus`, which trait `Iterator` does not declare",
        "cannot find associated type `Bogus` on `Counter`",
      ]);
    });

    it("reports a missing associated type alongside an independently missing required method, not just one", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; fn next(&mut self) -> i32; }
        struct Counter { n: i32 }
        impl Iterator for Counter {}
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d)).sort()).toEqual([
        "impl of trait `Iterator` for `Counter` is missing associated type `Item`",
        "impl of trait `Iterator` for `Counter` is missing method `next`",
      ]);
    });
  });

  describe("Self::Item inside a concrete impl resolves to the defined type", (): void => {
    function findImpl(result: AnalysisResult): SemanticsImplDecl {
      const impl = result.program.items.find((item) => item.kind === "Impl");
      assert(impl?.kind === "Impl", "expected an Impl item");
      return impl;
    }

    it("resolves Self::Item in a method's return type to the impl's own defined type", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; fn next(&mut self) -> i32; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          fn next(&mut self) -> Self::Item { 0 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = findImpl(result);
      const next = impl.resolvedMethods.find((m) => m.name === "next");
      assert(next !== undefined, "expected a resolved `next` method");
      expect(next.returnType).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves Self::Item in a method's own parameter type the same way", (): void => {
      const result = diagnose(`
        trait Sink { type Item; }
        struct Counter { n: i32 }
        impl Sink for Counter {
          type Item = i32;
          fn accept(&mut self, x: Self::Item) {}
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = findImpl(result);
      const accept = impl.resolvedMethods.find((m) => m.name === "accept");
      assert(accept !== undefined, "expected a resolved `accept` method");
      expect(accept.params).toEqual([{ kind: "PrimitiveI32Type" }]);
    });

    it("resolves Self::Item to a struct type, not just a primitive", (): void => {
      const result = diagnose(`
        trait Sink { type Item; }
        struct Point { x: i32, y: i32 }
        struct Counter { n: i32 }
        impl Sink for Counter {
          type Item = Point;
          fn accept(&mut self, x: Self::Item) {}
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = findImpl(result);
      const accept = impl.resolvedMethods.find((m) => m.name === "accept");
      assert(accept !== undefined, "expected a resolved `accept` method");
      assert(accept.params[0]?.kind === "StructType", "expected a StructType");
      expect(accept.params[0].name.split("::").pop()).toBe("Point");
    });

    it("rejects Self::Bogus inside an impl when the trait declares no such associated type", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          fn peek(&self) -> Self::Bogus { 0 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find associated type `Bogus` on `Counter`",
      );
    });

    it("resolves Self::Item through a supertrait's own separate impl for the same target type", (): void => {
      const result = diagnose(`
        trait Base { type Item; }
        trait Sub: Base {}
        struct X { n: i32 }
        impl Base for X { type Item = i32; }
        impl Sub for X { fn f(&self) -> Self::Item { 0 } }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = result.program.items.find(
        (item) =>
          item.kind === "Impl" &&
          isSome(item.traitRef) &&
          item.traitRef.value.name === "Sub",
      );
      assert(impl?.kind === "Impl", "expected an Impl item");
      const f = impl.resolvedMethods.find((m) => m.name === "f");
      assert(f !== undefined, "expected a resolved `f` method");
      expect(f.returnType).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves bare Self in a method's return type to the impl's own concrete target type", (): void => {
      const result = diagnose(`
        trait Cloneable {}
        struct Counter { n: i32 }
        impl Cloneable for Counter {
          fn clone_it(&self) -> Self { Counter { n: 0 } }
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const impl = findImpl(result);
      const cloneIt = impl.resolvedMethods.find((m) => m.name === "clone_it");
      assert(cloneIt !== undefined, "expected a resolved `clone_it` method");
      assert(cloneIt.returnType.kind === "StructType", "expected a StructType");
      expect(cloneIt.returnType.name.split("::").pop()).toBe("Counter");
    });

    it("resolves an impl method's own generic parameter, not just the impl's own generics", (): void => {
      const result = diagnose(`
        trait Mapper { fn map<U>(&self, value: U); }
        struct Counter { n: i32 }
        impl Mapper for Counter {
          fn map<U>(&self, value: U) {}
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("resolved method signatures carry the receiver form", (): void => {
    function inherentMethodReceiver(
      source: string,
      methodName: string,
    ): unknown {
      const result = diagnose(source);
      expect(result.diagnostics).toEqual([]);
      const impl = result.program.items.find((item) => item.kind === "Impl");
      assert(impl?.kind === "Impl", "expected an Impl item");
      const method = impl.resolvedMethods.find((m) => m.name === methodName);
      assert(method !== undefined, `expected a resolved \`${methodName}\``);
      return method.receiver;
    }

    it("records a shared-borrow `&self` receiver", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn m(&self) -> i32 { 0 } }",
          "m",
        ),
      ).toEqual(some({ byRef: true, mutable: false }));
    });

    it("records a mutable-borrow `&mut self` receiver", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn m(&mut self) -> i32 { 0 } }",
          "m",
        ),
      ).toEqual(some({ byRef: true, mutable: true }));
    });

    it("records a by-value `self` receiver", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn m(self) -> i32 { 0 } }",
          "m",
        ),
      ).toEqual(some({ byRef: false, mutable: false }));
    });

    it("records a by-value `mut self` receiver", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn m(mut self) -> i32 { 0 } }",
          "m",
        ),
      ).toEqual(some({ byRef: false, mutable: true }));
    });

    it("records no receiver for an associated function", (): void => {
      expect(
        inherentMethodReceiver(
          "struct P { x: i32 } impl P { fn make() -> i32 { 0 } }",
          "make",
        ),
      ).toEqual(none());
    });

    it("records the receiver form on a trait's own required method", (): void => {
      const result = diagnose("trait T { fn m(&self) -> str; }");
      expect(result.diagnostics).toEqual([]);
      const trait = result.program.items.find((item) => item.kind === "Trait");
      assert(trait?.kind === "Trait", "expected a Trait item");
      const method = trait.methods.find((m) => m.name === "m");
      assert(method !== undefined, "expected a resolved `m`");
      expect(method.receiver).toEqual(some({ byRef: true, mutable: false }));
    });

    it("records the receiver form on a trait's own default method", (): void => {
      const result = diagnose("trait T { fn c(self) -> i32 { 0 } }");
      expect(result.diagnostics).toEqual([]);
      const trait = result.program.items.find((item) => item.kind === "Trait");
      assert(trait?.kind === "Trait", "expected a Trait item");
      const method = trait.methods.find((m) => m.name === "c");
      assert(method !== undefined, "expected a resolved `c`");
      expect(method.receiver).toEqual(some({ byRef: false, mutable: false }));
    });
  });

  describe("method-call resolution", (): void => {
    it("resolves an inherent method and takes its return type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.get();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves an inherent method that takes an argument", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(&self, other: i32) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.add(2);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a method from a trait the receiver's type implements", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { v: i32 }
        impl Draw for P { fn draw(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.draw();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveStringType" });
    });

    it("resolves a supertrait method through the supertrait's own separate impl", (): void => {
      const result = diagnose(`
        trait A { fn a(&self) -> i32; }
        trait B: A { fn b(&self) -> i32; }
        struct X { n: i32 }
        impl A for X { fn a(&self) -> i32 { 0 } }
        impl B for X { fn b(&self) -> i32 { 0 } }
        fn main() {
          let x = X { n: 1 };
          let r = x.a();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("instantiates a trait method's `-> Self::Assoc` return to the impl's own definition", (): void => {
      const result = diagnose(`
        trait It { type Item; fn first(&self) -> Self::Item; }
        struct P { v: i32 }
        impl It for P {
          type Item = i32;
          fn first(&self) -> Self::Item { 0 }
        }
        fn main() {
          let p = P { v: 1 };
          let x = p.first();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("instantiates a trait method's `-> Self` return to the concrete impl target", (): void => {
      const result = diagnose(`
        trait Dup { fn dup(&self) -> Self; }
        struct P { v: i32 }
        impl Dup for P { fn dup(&self) -> Self { P { v: 0 } } }
        fn main() {
          let p = P { v: 1 };
          let c = p.dup();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const cType = mainLetType(result, "c");
      assert(cType.kind === "StructType", "expected `c` to be a struct type");
      expect(cType.name.split("::").pop()).toBe("P");
    });

    it("resolves a method on a `dyn Trait` receiver against the trait's method set", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn main(d: &dyn Draw) {
          let r = d.draw();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveStringType" });
    });

    it("resolves a supertrait method on a `dyn Trait` receiver", (): void => {
      const result = diagnose(`
        trait A { fn a(&self) -> i32; }
        trait B: A { fn b(&self) -> i32; }
        fn main(d: &dyn B) {
          let r = d.a();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a method on a generic parameter through its trait bound", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn render<T: Draw>(x: T) -> str { x.draw() }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("takes the bound method's real return type for a generic-parameter receiver", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn render<T: Draw>(x: T) -> i32 { x.draw() }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "return type mismatch: expected `i32`, found `str`",
      );
    });

    it("rejects a method call on an unbounded generic parameter as not found", (): void => {
      const result = diagnose("fn f<T>(x: T) -> i32 { x.draw() }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `draw` found for type `T`",
      );
    });

    it("does not cascade a not-found diagnostic on top of a wrong-arity one", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.get(1, 2, 3);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `get` takes 0 argument(s), but 3 were supplied",
      );
    });

    it("rejects a call to a method that does not exist on the receiver's type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.nope();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `nope` found for type `P`",
      );
    });

    it("rejects a bare-primitive receiver method call as not found", (): void => {
      const result = diagnose(`
        fn main() {
          let r = 5.foo();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `foo` found for type `i32`",
      );
    });

    it("rejects a dot-call to a receiverless associated function", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn make() -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.make();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `make` found for type `P`",
      );
    });

    it("resolves a call to a sibling method through an abstract `self` in a trait default body", (): void => {
      const result = diagnose(`
        trait Counter {
          fn base(&self) -> i32;
          fn doubled(&self) -> i32 { self.base() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a method call with too many arguments", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.get(1);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `get` takes 0 argument(s), but 1 was supplied",
      );
    });

    it("rejects a method call with too few arguments", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(&self, other: i32) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.add();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `add` takes 1 argument(s), but 0 were supplied",
      );
    });

    it("rejects a method call whose argument type does not match", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(&self, other: i32) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.add("x");
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "argument 1 to method `add` type mismatch: expected `i32`, found `str`",
      );
    });

    it("resolves an inherent method in preference to a same-named trait method", (): void => {
      const result = diagnose(`
        trait Draw { fn m(&self) -> str; }
        struct P { v: i32 }
        impl P { fn m(&self) -> i32 { 0 } }
        impl Draw for P { fn m(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("rejects an ambiguous method name shared by two implemented traits", (): void => {
      const result = diagnose(`
        trait A { fn m(&self) -> i32; }
        trait B { fn m(&self) -> str; }
        struct P { v: i32 }
        impl A for P { fn m(&self) -> i32 { 0 } }
        impl B for P { fn m(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `m` on `P` is ambiguous between traits `A` and `B`",
      );
    });

    it("rejects an ambiguous method name shared by a concrete impl and a blanket-satisfied trait", (): void => {
      const result = diagnose(`
        trait Marker {}
        trait A { fn m(&self) -> i32; }
        trait C { fn m(&self) -> i32; }
        struct P { v: i32 }
        impl Marker for P {}
        impl A for P { fn m(&self) -> i32 { 0 } }
        impl<T: Marker> C for T { fn m(&self) -> i32 { 1 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `m` on `P` is ambiguous between traits `A` and `C`",
      );
    });

    it("rejects a method call ambiguous between two instantiations of the same parameterized trait", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
        impl Tag<str> for P { fn tag(&self) -> str { "string" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `tag` on `P` is ambiguous between multiple instantiations of trait `Tag`",
      );
    });

    it("resolves a method call unambiguously when only one instantiation of a parameterized trait targets the receiver", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a method call unambiguously when only one of two generic-target instantiations has its own bound satisfied", (): void => {
      const result = diagnose(`
        trait A { fn a(&self) -> i32; }
        trait B { fn b(&self) -> i32; }
        trait Tag<T> { fn tag(&self) -> T; }
        struct Wrapper<T> { value: T }
        impl<T: A> Tag<i32> for Wrapper<T> { fn tag(&self) -> i32 { 1 } }
        impl<T: B> Tag<str> for Wrapper<T> { fn tag(&self) -> str { "s" } }
        struct X { v: i32 }
        impl A for X { fn a(&self) -> i32 { self.v } }
        fn main() {
          let w = Wrapper { value: X { v: 1 } };
          w.tag();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes the trait's own generic parameter with the impl's requested instantiation in an indexed method's return type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { v: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.v } }
        fn main() {
          let r: i32 = P { v: 1 }.convert();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes Self nested inside a struct type argument in an indexed trait method's return type", (): void => {
      const result = diagnose(`
        struct Box<T> { value: T }
        trait Wrap { fn wrap(&self) -> Box<Self>; }
        struct P { v: i32 }
        impl Wrap for P { fn wrap(&self) -> Box<P> { Box { value: P { v: self.v } } } }
        fn main() {
          let p = P { v: 1 };
          let b: Box<P> = p.wrap();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes Self nested inside a fixed-size array nested inside a struct type argument", (): void => {
      const result = diagnose(`
        struct Box<T> { value: T }
        trait Wrap { fn wrap(&self) -> Box<[Self; 1]>; }
        struct P { v: i32 }
        impl Wrap for P { fn wrap(&self) -> Box<[P; 1]> { Box { value: [P { v: self.v }] } } }
        fn main() {
          let p = P { v: 1 };
          let b: Box<[P; 1]> = p.wrap();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes a parameterized trait bound's own type arguments into an abstract receiver's method return type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { v: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.v } }
        fn f<U: Convert<i32>>(u: &U) -> i32 { u.convert() }
        fn main() {
          let p = P { v: 1 };
          f(&p);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a method call ambiguous between two instantiations of a parameterized trait both bounding an abstract receiver", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
        impl Tag<str> for P { fn tag(&self) -> str { "string" } }
        fn f<U: Tag<i32> + Tag<str>>(u: &U) -> str { u.tag() }
        fn main() {
          let p = P { v: 1 };
          f(&p);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `tag` on `U` is ambiguous between multiple instantiations of trait `Tag`",
      );
    });

    it("does not flag two instantiations of a parameterized trait targeting different structs as ambiguous", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        struct Q { v: i32 }
        impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
        impl Tag<str> for Q { fn tag(&self) -> str { "string" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a method call ambiguous between two unconstrained blanket impls of different instantiations of the same parameterized trait", (): void => {
      const result = diagnose(`
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl<T> Tag<i32> for T { fn tag(&self) -> str { "int" } }
        impl<T> Tag<str> for T { fn tag(&self) -> str { "string" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `tag` on `P` is ambiguous between multiple instantiations of trait `Tag`",
      );
    });

    it("does not flag two blanket impls of different instantiations of the same trait as ambiguous when their bounds are mutually exclusive for the receiver", (): void => {
      const result = diagnose(`
        trait Marker {}
        trait OtherMarker {}
        trait Tag<T> { fn tag(&self) -> str; }
        struct P { v: i32 }
        impl Marker for P {}
        impl<T: Marker> Tag<i32> for T { fn tag(&self) -> str { "int" } }
        impl<T: OtherMarker> Tag<str> for T { fn tag(&self) -> str { "string" } }
        fn main() {
          let p = P { v: 1 };
          let r = p.tag();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("auto-borrows a by-value receiver for a `&self` method", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn take(p: P) -> i32 { p.get() }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a `&self` method called on a reference receiver", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn take(p: &P) -> i32 { p.get() }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a chained method call", (): void => {
      const result = diagnose(`
        struct A { n: i32 }
        struct B { n: i32 }
        impl A { fn to_b(&self) -> B { B { n: 0 } } }
        impl B { fn val(&self) -> i32 { 0 } }
        fn main() {
          let a = A { n: 1 };
          let r = a.to_b().val();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a method call on a block-local struct", (): void => {
      const result = diagnose(`
        fn f() -> i32 {
          struct P { v: i32 }
          impl P { fn m(&self) -> i32 { 0 } }
          let p = P { v: 1 };
          p.m()
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a trait method on a block-local struct and trait", (): void => {
      const result = diagnose(`
        fn f() -> i32 {
          trait Get { fn get(&self) -> i32; }
          struct P { v: i32 }
          impl Get for P { fn get(&self) -> i32 { 0 } }
          let p = P { v: 1 };
          p.get()
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a `-> Self` method on a block-local impl to the concrete target", (): void => {
      const result = diagnose(`
        fn main() {
          struct P { v: i32 }
          impl P { fn dup(&self) -> Self { P { v: 0 } } }
          let p = P { v: 1 };
          let d = p.dup();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "d").kind).toBe("StructType");
    });

    it("does not cascade a second diagnostic onto a let annotation when the method is not found", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn get(&self) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r: i32 = p.nope();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `nope` found for type `P`",
      );
    });

    it("coerces an unsuffixed integer-literal argument to the parameter type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(&self, other: i32) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.add(2);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not type-check an argument passed for a method's own generic parameter", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn m<U>(&self, u: U) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m(5);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not type-check an argument passed for an impl-level generic parameter", (): void => {
      const result = diagnose(`
        struct Wrapper<T> { inner: T }
        impl<T> Wrapper<T> { fn set(&self, value: T) {} }
        fn use_it(w: Wrapper<i32>) { w.set(5); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still checks arity for a generic method", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn m<U>(&self, u: U) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = p.m();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `m` takes 1 argument(s), but 0 were supplied",
      );
    });

    it("does not type-check an argument passed for a trait method's own generic parameter", (): void => {
      const result = diagnose(`
        trait Mapper { fn map<U>(&self, value: U); }
        struct P { v: i32 }
        impl Mapper for P { fn map<U>(&self, value: U) {} }
        fn main() {
          let p = P { v: 1 };
          p.map(1);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still checks arity for a trait method with its own generic parameter", (): void => {
      const result = diagnose(`
        trait Mapper { fn map<U>(&self, value: U); }
        struct P { v: i32 }
        impl Mapper for P { fn map<U>(&self, value: U) {} }
        fn main() {
          let p = P { v: 1 };
          p.map();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `map` takes 1 argument(s), but 0 were supplied",
      );
    });

    it("rejects calling an `&mut self` method through a shared reference", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn bump(&mut self) {} }
        fn poke(p: &P) { p.bump(); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot call `&mut self` method `bump` through a shared reference",
      );
    });

    it("accepts calling an `&mut self` method through a mutable reference", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn bump(&mut self) {} }
        fn poke(p: &mut P) { p.bump(); }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("method-body analysis: self and Self in expression position", (): void => {
    it("resolves a bare `self` and its field to the receiver's field type", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves `self.field` through a by-value receiver", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn into_x(self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("reports a return-type mismatch when `self.field` has the wrong type", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> str { self.x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "return type mismatch: expected `str`, found `i32`",
      );
    });

    it("rejects an unknown field on `self`", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { self.y } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no field `y` on struct `P`",
      );
    });

    it("reports a return-type mismatch on a concrete `-> Self` method body", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn bad(&self) -> Self { 1 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "return type mismatch: expected `P`, found `i32`",
      );
    });

    it("suppresses the return check for a `-> Self` body in a trait default method", (): void => {
      const result = diagnose(`
        trait Dup { fn dup(&self) -> Self { self.dup() } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("reports a return-type mismatch on a `-> Self::Assoc` body when the impl defines the projection as `()`", (): void => {
      const result = diagnose(`
        trait It { type Item; fn first(&self) -> Self::Item; }
        struct P { v: i32 }
        impl It for P {
          type Item = ();
          fn first(&self) -> Self::Item { 1 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "return type mismatch: expected `()`, found `i32`",
      );
    });

    it("accepts a `-> Self::Assoc` body that matches an impl's `type Item = ();`", (): void => {
      const result = diagnose(`
        trait It { type Item; fn first(&self) -> Self::Item; }
        struct P { v: i32 }
        impl It for P {
          type Item = ();
          fn first(&self) -> Self::Item {}
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still suppresses the cascade for a `-> Self::Bogus` method whose projection does not resolve", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        struct Counter { n: i32 }
        impl Iterator for Counter {
          type Item = i32;
          fn peek(&self) -> Self::Bogus { 0 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find associated type `Bogus` on `Counter`",
      );
    });

    it("resolves a `Self { .. }` struct literal to the impl target type", (): void => {
      const result = diagnose(`
        struct P { x: i32, y: i32 }
        impl P { fn origin(&self) -> P { Self { x: 0, y: 0 } } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an unknown field in a `Self { .. }` literal", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn bad(&self) -> P { Self { z: 0 } } }
      `);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "unknown field `z` for struct `P`",
        "missing required field `x` in struct literal of type `P`",
      ]);
    });

    it("resolves a `Self(..)` tuple-struct literal to the impl target type", (): void => {
      const result = diagnose(`
        struct Pair(i32, i32);
        impl Pair { fn zero(&self) -> Pair { Self(0, 0) } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a `Self(..)` literal with the wrong arity", (): void => {
      const result = diagnose(`
        struct Pair(i32, i32);
        impl Pair { fn bad(&self) -> Pair { Self(0) } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `Pair` takes 2 argument(s), but 1 was supplied",
      );
    });

    it("analyzes a method-local `let` binding normally", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { let n = self.x; n } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves `self` referenced from a nested block in the body", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { if true { self.x } else { 0 } } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects `self` in a method that has no receiver", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn make() -> i32 { self.x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "`self` is only valid in a method that has a `self` receiver",
      );
    });

    it("analyzes a trait default-method body with an abstract Self", (): void => {
      const result = diagnose(`
        trait Counter { fn base(&self) -> i32 { 0 } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects `self.field` in a trait default-method body (abstract Self has no fields)", (): void => {
      const result = diagnose(`
        trait Counter { fn peek(&self) -> i32 { self.n } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "field access on non-struct type",
      );
    });

    it("does not misreport `Self::` in a trait default-method body as a missing enum", (): void => {
      const result = diagnose(`
        trait Counter { fn make(&self) -> i32 { Self::zero() } }
      `);
      expect(
        result.diagnostics.some((d) =>
          messageOf(d).includes("cannot find enum"),
        ),
      ).toBe(false);
    });

    it("still resolves a method call on `self` inside a method body", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P {
          fn a(&self) -> i32 { 0 }
          fn b(&self) -> i32 { self.a() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not cascade a second diagnostic when a `self` field is unknown", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl P { fn get(&self) -> i32 { self.missing } }
      `);
      expect(result.diagnostics).toHaveLength(1);
    });
  });

  describe("associated-function and associated-const calls", (): void => {
    it("resolves a concrete `Type::assoc()` call and takes its return type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn make() -> i32 { 0 } }
        fn main() { let r = P::make(); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves `Self::assoc()` inside a method body", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P {
          fn zero() -> i32 { 0 }
          fn get(&self) -> i32 { Self::zero() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves an associated function that takes arguments", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn add(a: i32, b: i32) -> i32 { 0 } }
        fn main() { let r = P::add(1, 2); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a concrete `Enum::assoc()` call", (): void => {
      const result = diagnose(`
        enum E { A, B }
        impl E { fn make() -> i32 { 0 } }
        fn main() { let r = E::make(); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("still resolves an enum variant path when the enum also has associated functions", (): void => {
      const result = diagnose(`
        enum E { A, B }
        impl E { fn make() -> i32 { 0 } }
        fn main() { let x = E::A; }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves `Self::assoc()` inside an enum impl method body", (): void => {
      const result = diagnose(`
        enum E { A, B }
        impl E {
          fn zero() -> i32 { 0 }
          fn get(&self) -> i32 { Self::zero() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves `Self::assoc()` inside a trait default-method body", (): void => {
      const result = diagnose(`
        trait Factory {
          fn zero() -> i32;
          fn doubled() -> i32 { Self::zero() }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a call to an associated item that does not exist", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn make() -> i32 { 0 } }
        fn main() { let r = P::nope(); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no associated item `nope` found for `P`",
      );
    });

    it("rejects an associated-function call with the wrong arity", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn make() -> i32 { 0 } }
        fn main() { let r = P::make(1); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `make` takes 0 argument(s), but 1 was supplied",
      );
    });

    it("resolves a `Trait::method(receiver)` UFCS call", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { v: i32 }
        impl Draw for P { fn draw(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = Draw::draw(p);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveStringType" });
    });

    it("rejects a `Trait::method()` UFCS call with no receiver argument", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { v: i32 }
        impl Draw for P { fn draw(&self) -> str { "" } }
        fn main() { let r = Draw::draw(); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "method `draw` takes 1 argument(s), but 0 were supplied",
      );
    });

    it("resolves a receiverless `Trait::assoc()` call without demanding a receiver argument", (): void => {
      const result = diagnose(`
        trait Factory { fn zero() -> i32; }
        fn main() { let r = Factory::zero(); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("stores the coerced arguments on an associated-call node", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { fn take(a: i64) -> i32 { 0 } }
        fn main() { let r = P::take(2); }
      `);
      expect(result.diagnostics).toEqual([]);
      const main = result.program.items.find(
        (item) =>
          item.kind === "Function" && item.signature.name.text === "main",
      );
      assert(main?.kind === "Function", "expected a `main` function");
      const letStmt = main.body.statements[0];
      assert(letStmt?.kind === "LetStatement", "expected a let statement");
      assert(isSome(letStmt.initializer), "expected an initializer");
      const call = letStmt.initializer.value;
      assert(call.kind === "CallExpression", "expected a call expression");
      expect(call.arguments[0]?.type).toEqual({ kind: "PrimitiveI64Type" });
    });

    it("coerces a UFCS call's rest argument, leaving the receiver slot untouched", (): void => {
      const result = diagnose(`
        trait Adder { fn add(&self, x: i64) -> i32; }
        struct P { v: i32 }
        impl Adder for P { fn add(&self, x: i64) -> i32 { 0 } }
        fn main() {
          let p = P { v: 1 };
          let r = Adder::add(p, 2);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const main = result.program.items.find(
        (item) =>
          item.kind === "Function" && item.signature.name.text === "main",
      );
      assert(main?.kind === "Function", "expected a `main` function");
      const letStmt = main.body.statements[1];
      assert(letStmt?.kind === "LetStatement", "expected a let statement");
      assert(isSome(letStmt.initializer), "expected an initializer");
      const call = letStmt.initializer.value;
      assert(call.kind === "CallExpression", "expected a call expression");
      expect(call.arguments[1]?.type).toEqual({ kind: "PrimitiveI64Type" });
    });

    it("rejects a `Trait::method(x)` UFCS call whose receiver does not implement the trait", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { v: i32 }
        impl Draw for P { fn draw(&self) -> str { "" } }
        struct Q { v: i32 }
        fn main() {
          let q = Q { v: 1 };
          let r = Draw::draw(q);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Q: Draw` is not satisfied",
      );
    });

    it("resolves `Trait::method(x)` where a plain `x.method()` would be ambiguous", (): void => {
      const result = diagnose(`
        trait A { fn m(&self) -> i32; }
        trait B { fn m(&self) -> str; }
        struct P { v: i32 }
        impl A for P { fn m(&self) -> i32 { 0 } }
        impl B for P { fn m(&self) -> str { "" } }
        fn main() {
          let p = P { v: 1 };
          let r = A::m(p);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("resolves a concrete `Type::CONST` associated constant", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { const N: i32 = 5; }
        fn main() { let r = P::N; }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "r")).toEqual({ kind: "PrimitiveI32Type" });
    });

    it("rejects an associated constant whose initializer does not match its type", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { const N: i32 = "x"; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "const `N`'s initializer does not match its declared type i32",
      );
    });

    it.each([
      [
        "impl P",
        "i32 = 1i64",
        "const `N`'s initializer does not match its declared type i32",
      ],
      [
        "trait Q",
        "i32 = 1i64",
        "const `N`'s initializer does not match its declared type i32",
      ],
      ["impl P", "u8 = 256u8", "out of range for u8"],
      ["trait Q", "u8 = 256u8", "out of range for u8"],
    ])(
      "rejects a constant initializer of the wrong width or range in `%s` (%s)",
      (owner: string, declaration: string, message: string): void => {
        const result = diagnose(`
        struct P { v: i32 }
        ${owner} { const N: ${declaration}; }
      `);
        expect(result.diagnostics.map((found) => messageOf(found))).toEqual([
          message,
        ]);
      },
    );

    it("resolves `Self::CONST` inside a method body", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P {
          const N: i32 = 5;
          fn get(&self) -> i32 { Self::N }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a reference to an associated constant that does not exist", (): void => {
      const result = diagnose(`
        struct P { v: i32 }
        impl P { const N: i32 = 5; }
        fn main() { let r = P::MISSING; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no associated item `MISSING` found for `P`",
      );
    });
  });

  describe("an ordinary generic function's own projection", (): void => {
    function findFn(
      result: AnalysisResult,
      name: string,
    ): SemanticsFunctionDef {
      const fn = result.program.items.find(
        (item) => item.kind === "Function" && item.signature.name.text === name,
      );
      assert(fn?.kind === "Function", `expected a Function item named ${name}`);
      return fn;
    }

    function expectItemProjection(
      type: SemanticsType,
      expectedTraitId: string,
    ): void {
      assert(type.kind === "Projection", "expected a Projection type");
      expect(type.traitName).toBe(expectedTraitId);
      expect(type.assocName).toBe("Item");
      assert(
        type.selfType.kind === "NamedType",
        "expected an abstract NamedType selfType",
      );
      expect(type.selfType.path.segments).toEqual(["T"]);
    }

    it("type-checks a bound generic parameter's own projection used as a param type, return type, and let annotation", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        fn describe<T: Iterator>(item: T::Item) -> T::Item {
          let x: T::Item = item;
          x
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const fn = findFn(result, "describe");
      const paramType = fn.signature.params[0]?.type;
      assert(paramType !== undefined, "expected a resolved param type");
      const iteratorId = traitIdOf(result, "Iterator");
      expectItemProjection(paramType, iteratorId);
      const returnType = fn.signature.returnType;
      assert(isSome(returnType), "expected a resolved return type");
      expectItemProjection(returnType.value, iteratorId);
    });

    it("rejects binding one bound parameter's projection to a different bound parameter's own projection", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        fn mix<T: Iterator, U: Iterator>(a: T::Item, b: U::Item) {
          let x: T::Item = b;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "type mismatch: explicit annotation does not match initializer type",
      );
    });

    it("rejects a projection on a generic parameter with no trait bound at all", (): void => {
      const result = diagnose(`
        fn f<T>(x: T::Item) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "qualified type paths are not supported yet",
      );
    });

    it("rejects a projection whose bound trait declares no associated type of that name", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn f<T: Draw>(x: T::Item) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find associated type `Item` among the trait bounds of `T`",
      );
    });

    it("rejects a projection ambiguous between two bound traits that each declare the same associated type name", (): void => {
      const result = diagnose(`
        trait Iterator { type Item; }
        trait OtherIter { type Item; }
        fn f<T: Iterator + OtherIter>(x: T::Item) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "associated type `Item` is ambiguous between traits `Iterator`, `OtherIter`",
      );
    });

    it("resolves a projection through a supertrait, not just a directly declared bound", (): void => {
      const result = diagnose(`
        trait Base { type Item; }
        trait Sub: Base {}
        fn f<T: Sub>(x: T::Item) -> T::Item { x }
      `);
      expect(result.diagnostics).toEqual([]);
      const fn = findFn(result, "f");
      const paramType = fn.signature.params[0]?.type;
      assert(paramType !== undefined, "expected a resolved param type");
      expectItemProjection(paramType, traitIdOf(result, "Base"));
    });

    it("resolves Self::Item against the trait's own associated type, not an unrelated same-named top-level struct", (): void => {
      const result = diagnose(`
        struct Item { x: i32 }
        trait Iterator {
          type Item;
          fn next(&mut self) -> Self::Item;
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const trait = result.program.items.find((item) => item.kind === "Trait");
      assert(trait?.kind === "Trait", "expected a Trait item");
      const next = trait.methods.find((m) => m.name === "next");
      assert(next !== undefined, "expected a resolved `next` method");
      assert(
        next.returnType.kind === "Projection",
        "expected a Projection type",
      );
      expect(next.returnType.traitName).toBe(traitIdOf(result, "Iterator"));
    });
  });
});
