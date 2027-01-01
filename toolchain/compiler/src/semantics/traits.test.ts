import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { isSome, none, some } from "../option.js";
import { isPreludeToken } from "../lexer/synthetic-span.js";
import { assembleProgram } from "../prelude.js";
import { analyze } from "./analyzer.js";
import {
  traitIdOf,
  analyzeWithTokens,
  diagnose,
  diagnoseWithPrelude,
  keywordTextAt,
} from "../testing/analysis.js";

describe("supertrait completeness for generic impls", (): void => {
  it("accepts a generic impl of Eq whose PartialEq impl carries the same bound", (): void => {
    const result = diagnoseWithPrelude(`
      struct Wrap<T> { value: T }
      impl<T: PartialEq> PartialEq for Wrap<T> {
        fn eq(&self, other: &Wrap<T>) -> bool { self.value == other.value }
      }
      impl<T: PartialEq + Eq> Eq for Wrap<T> {}
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a generic impl of Eq with no PartialEq impl for the type", (): void => {
    const result = diagnoseWithPrelude(`
      struct Wrap<T> { value: T }
      impl<T: PartialEq + Eq> Eq for Wrap<T> {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `Wrap: PartialEq` is not satisfied",
    );
  });

  it("rejects a generic impl of Eq whose PartialEq impl demands a bound the Eq impl lacks", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct Wrap<T> { value: T }
      impl<T: Marker> PartialEq for Wrap<T> {
        fn eq(&self, other: &Wrap<T>) -> bool { true }
      }
      impl<T> Eq for Wrap<T> {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `Wrap: PartialEq` is not satisfied",
    );
  });
});

describe("bound-aware blanket impl overlap", (): void => {
  it("accepts a bounded blanket PartialEq impl next to the prelude's Option impl when Option never satisfies the bound", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a bounded blanket impl overlapping a concrete impl whose target satisfies the bound", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl PartialEq for W { fn eq(&self, other: &W) -> bool { true } }
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "conflicting implementations of trait `PartialEq` for type `W`",
    );
  });

  it("rejects the same overlap when the blanket impl is declared before the concrete one", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialEq for W { fn eq(&self, other: &W) -> bool { true } }
      impl Marker for W {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "conflicting implementations of trait `PartialEq` for type `W`",
    );
  });

  it("accepts the overlapping pair when the bound is only satisfied by an unrelated type", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      struct V { n: i32 }
      impl Marker for V {}
      impl PartialEq for W { fn eq(&self, other: &W) -> bool { true } }
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("Drop impl indexing", (): void => {
  it("keys `dropImpls` by the struct's scope-qualified type id", (): void => {
    const result = diagnoseWithPrelude(`
      struct Handle { fd: i32 }
      impl Drop for Handle { fn drop(&mut self) {} }
      struct Plain { x: i32 }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
    const handle = result.program.items.find(
      (i) => i.kind === "Struct" && i.name.text === "Handle",
    );
    assert(handle?.kind === "Struct", "expected the Handle struct");
    assert(handle.type.kind === "StructType", "expected a StructType");
    expect([...result.facts.dropImpls.keys()]).toEqual([handle.type.name]);
  });

  it("rejects an `impl Drop` for an enum, recording nothing", (): void => {
    const result = diagnoseWithPrelude(`
      enum State { On, Off }
      impl Drop for State { fn drop(&mut self) {} }
      fn main() {}
    `);
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => messageOf(d)),
    ).toEqual(["`Drop` for an enum is not yet supported"]);
    expect(result.facts.dropImpls.size).toBe(0);
  });
});

describe("trait and impl declarations", (): void => {
  it("analyzes an empty inherent impl with no diagnostics", (): void => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      impl Point {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects two impls of the same trait for the exact same concrete type", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> str; }
      struct Point { x: i32, y: i32 }
      impl Draw for Point { fn draw(&self) -> str { "a" } }
      impl Draw for Point { fn draw(&self) -> str { "b" } }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Draw` is already implemented for type `Point`",
    );
  });

  it("rejects two blanket impls of the same trait", (): void => {
    const result = diagnose(`
      trait A {}
      trait B { fn f(&self) -> str; }
      impl<T: A> B for T { fn f(&self) -> str { "a" } }
      impl<T: A> B for T { fn f(&self) -> str { "b" } }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "conflicting implementations of trait `B`",
    );
  });

  it("rejects a blanket impl and a concrete impl of the same trait", (): void => {
    const result = diagnose(`
      trait A {}
      trait B { fn f(&self) -> str; }
      struct Point { x: i32, y: i32 }
      impl A for Point {}
      impl<T: A> B for T { fn f(&self) -> str { "a" } }
      impl B for Point { fn f(&self) -> str { "a" } }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "conflicting implementations of trait `B` for type `Point`",
    );
  });

  it("accepts two impls of different traits for the same type", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> str; }
      trait Describe { fn describe(&self) -> str; }
      struct Point { x: i32, y: i32 }
      impl Draw for Point { fn draw(&self) -> str { "a" } }
      impl Describe for Point { fn describe(&self) -> str { "b" } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts two impls of the same trait for different types", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> str; }
      struct Point { x: i32, y: i32 }
      struct Circle { r: i32 }
      impl Draw for Point { fn draw(&self) -> str { "a" } }
      impl Draw for Circle { fn draw(&self) -> str { "b" } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts an inherent impl alongside a trait impl for the same type", (): void => {
    const result = diagnose(`
      trait Draw { fn draw(&self) -> str; }
      struct Point { x: i32, y: i32 }
      impl Point {}
      impl Draw for Point { fn draw(&self) -> str { "a" } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  describe("generic impl-target instantiation coherence", (): void => {
    it("accepts two impls of the same trait for different concrete instantiations of a generic struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T> { a: T, b: T }
        impl Draw for Pair<i32> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<str> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects two impls of the same trait for the identical concrete instantiation", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T> { a: T, b: T }
        impl Draw for Pair<i32> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<i32> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("rejects a fully generic impl target alongside a concrete instantiation of the same struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T> { a: T, b: T }
        impl<T> Draw for Pair<T> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<i32> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("rejects two fully generic impl targets of the same struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T> { a: T, b: T }
        impl<T> Draw for Pair<T> { fn draw(&self) -> str { "a" } }
        impl<T> Draw for Pair<T> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("leaves a fully blanket impl's own overlap behavior unaffected", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        impl<T: A> B for T { fn f(&self) -> str { "a" } }
        impl<T: A> B for T { fn f(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "conflicting implementations of trait `B`",
      );
    });

    it("rejects a nested generic impl target that structurally overlaps a concrete instantiation nested the same way", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Wrapper<T> { value: T }
        struct Pair<T> { a: T, b: T }
        impl<T> Draw for Pair<Wrapper<T>> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<Wrapper<i32>> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("rejects a generic impl target nested inside a fixed-size array that structurally overlaps a concrete instantiation nested the same way", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Box<T> { value: T }
        impl<T> Draw for Box<[T; 1]> { fn draw(&self) -> str { "a" } }
        impl Draw for Box<[i32; 1]> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Box`",
      );
    });

    it("resolves a method call against a generic impl target nested inside a fixed-size array", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        struct Box<T> { v: T }
        impl<T> Draw for Box<[T; 1]> { fn draw(&self) -> i32 { 42 } }
        fn main() {
          let b = Box { v: [1] };
          b.draw();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes a generic inherent impl's own matched target-argument bindings into an indexed method's return type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct Pair<A, B> { a: A, b: B }
        struct P { n: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.n } }
        impl<A: Convert<B>, B> Pair<A, B> { fn first(&self) -> B { self.a.convert() } }
        fn main() {
          let pair = Pair { a: P { n: 1 }, b: 0 };
          let x: i32 = pair.first();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not substitute a generic impl's own matched binding into a method's own generic parameter of the same name", (): void => {
      const result = diagnose(`
        struct Pair<T> { v: T }
        impl<T> Pair<T> { fn get<T>(&self, x: T) -> T { x } }
        fn main() {
          let p = Pair { v: "hello" };
          p.get(5);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a method call on a generic impl whose own bound the receiver's concrete type argument does not satisfy", (): void => {
      const result = diagnose(`
        trait Marker { fn mark(&self) -> i32; }
        struct Plain { v: i32 }
        struct Wrapper<T> { value: T }
        impl<T: Marker> Wrapper<T> {
          fn touch(&self) -> i32 { self.value.mark() }
        }
        fn main() {
          let w = Wrapper { value: Plain { v: 1 } };
          w.touch();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `touch` found for type `Wrapper`",
      );
    });

    it("rejects a generic call's trait bound satisfied only by a target impl whose own bound the receiver's concrete argument does not satisfy", (): void => {
      const result = diagnose(`
        trait Marker { fn mark(&self) -> i32; }
        trait Show { fn show(&self) -> i32; }
        struct Plain { v: i32 }
        struct Wrapper<T> { value: T }
        impl<T: Marker> Show for Wrapper<T> { fn show(&self) -> i32 { self.value.mark() } }
        fn needs<U: Show>(u: U) -> i32 { u.show() }
        fn main() {
          let w = Wrapper { value: Plain { v: 1 } };
          needs(w);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Wrapper<Plain>: Show` is not satisfied",
      );
    });

    it("does not substitute a trait bound's own type argument into a bounded receiver's method's own generic parameter of the same name", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn get<T>(&self, x: T) -> T; }
        fn use_it<R: Convert<str>>(r: &R, x: i32) {
          r.get(x);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not substitute a trait impl's own trait-argument binding into a concrete receiver's method's own generic parameter of the same name", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn get<T>(&self, x: T) -> T; }
        struct P { n: i32 }
        impl Convert<str> for P { fn get<T>(&self, x: T) -> T { x } }
        fn main() {
          let p = P { n: 1 };
          p.get(5);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still accepts two nested generic impl targets whose nested nominal shapes differ", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Wrapper<T> { value: T }
        struct Other<T> { value: T }
        struct Pair<T> { a: T, b: T }
        impl Draw for Pair<Wrapper<i32>> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<Other<i32>> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts impl<T> Draw for Pair<T, T> alongside impl Draw for Pair<i32, str>, since no single T satisfies both positions", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T, U> { a: T, b: U }
        impl<T> Draw for Pair<T, T> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<i32, str> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects impl<T> Draw for Pair<T, T> alongside impl Draw for Pair<i32, i32>, a real overlap", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T, U> { a: T, b: U }
        impl<T> Draw for Pair<T, T> { fn draw(&self) -> str { "a" } }
        impl Draw for Pair<i32, i32> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Pair`",
      );
    });

    it("does not let impl<T> Draw for Pair<T, T>'s method match a Pair<i32, str> receiver whose positions disagree", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T, U> { a: T, b: U }
        impl<T> Draw for Pair<T, T> { fn draw(&self) -> str { "a" } }
        fn main() {
          let p = Pair { a: 1, b: "s" };
          p.draw();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `draw` found for type `Pair`",
      );
    });

    it("still lets impl<T> Draw for Pair<T, T>'s method match a Pair<i32, i32> receiver whose positions agree", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Pair<T, U> { a: T, b: U }
        impl<T> Draw for Pair<T, T> { fn draw(&self) -> str { "a" } }
        fn main() {
          let p = Pair { a: 1, b: 2 };
          p.draw();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not falsely report overlap when both impl patterns have their own repeated wildcards whose equations disagree", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Triple<A, B, C> { a: A, b: B, c: C }
        impl<T> Draw for Triple<T, T, i32> { fn draw(&self) -> str { "a" } }
        impl<U> Draw for Triple<U, str, U> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects two impl patterns whose repeated wildcards jointly overlap across both sides", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Triple<A, B, C> { a: A, b: B, c: C }
        impl<T> Draw for Triple<T, T, i32> { fn draw(&self) -> str { "a" } }
        impl<U> Draw for Triple<U, i32, U> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Triple`",
      );
    });

    it("rejects two impl patterns whose own wildcard is repeated at every position on both sides, without recursing forever", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Triple<A, B, C> { a: A, b: B, c: C }
        impl<T> Draw for Triple<T, T, T> { fn draw(&self) -> str { "a" } }
        impl<U> Draw for Triple<U, U, U> { fn draw(&self) -> str { "b" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is already implemented for type `Triple`",
      );
    });

    it("does not falsely conflict when a shared impl-level parameter's trait argument and target argument disagree", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct Box<T> { value: T }
        impl<T> Convert<T> for Box<T> { fn convert(&self) -> T { self.value } }
        impl Convert<i32> for Box<str> { fn convert(&self) -> i32 { 0 } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("checks a blanket impl's own trait argument before assuming it conflicts with everything", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl<T> Convert<str> for T { fn convert(&self) -> str { "s" } }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not falsely conflict when the blanket's own target parameter, bound by its trait argument, disagrees with the other impl's concrete target", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> bool; }
        struct P { x: i32 }
        impl<T> Convert<T> for T { fn convert(&self) -> bool { true } }
        impl Convert<i32> for P { fn convert(&self) -> bool { true } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects a blanket impl whose own target parameter, bound by its trait argument, agrees with the other impl's concrete target", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> bool; }
        struct P { x: i32 }
        impl<T> Convert<T> for T { fn convert(&self) -> bool { true } }
        impl Convert<P> for P { fn convert(&self) -> bool { true } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "conflicting implementations of trait `Convert` for type `P`",
      );
    });

    it("resolves a blanket impl's own self-referential bound by substituting the concrete receiver, not the impl's own abstract parameter", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Show { fn show(&self) -> bool; }
        struct P { v: i32 }
        impl Convert<P> for P { fn convert(&self) -> P { P { v: self.v } } }
        impl<T: Convert<T>> Show for T { fn show(&self) -> bool { true } }
        fn main() {
          let p = P { v: 1 };
          p.show();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a blanket impl's reflexive bound at a call site whose requested instantiation disagrees with the receiver", (): void => {
      const result = diagnose(`
        trait Convert<T> {}
        impl<T> Convert<T> for T {}
        struct P { v: i32 }
        fn needs<X: Convert<i32>>(x: &X) {}
        fn main() {
          let p = P { v: 1 };
          needs(&p);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `P: Convert<i32>` is not satisfied",
      );
    });

    it("carries a blanket bound's own trait-argument binding into its recursively-checked bound", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Show<T> {}
        struct P { v: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.v } }
        impl<T: Convert<U>, U> Show<U> for T {}
        fn needs<X: Show<i32>>(x: &X) {}
        fn main() {
          let p = P { v: 1 };
          needs(&p);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("parameterized trait-bound instantiation coherence and selection", (): void => {
    it("accepts two impls of a parameterized trait for different type arguments", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        impl Convert<str> for P { fn convert(&self) -> str { "s" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects two impls of a parameterized trait for the identical type argument", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Convert` is already implemented for type `P`",
      );
    });

    it("selects the impl matching a bound's own requested type argument, not any impl of the trait", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        impl Convert<str> for P { fn convert(&self) -> str { "s" } }
        fn use_it<T: Convert<i32>>(x: T) {}
        fn main() { use_it(P { x: 1 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a bound against an impl whose own trait argument and target argument, matched to the same shared parameter, disagree", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct Box<T> { value: T }
        impl<T> Convert<T> for Box<T> { fn convert(&self) -> T { self.value } }
        fn use_it<U: Convert<i32>>(x: U) {}
        fn main() { use_it(Box { value: "s" }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Box<str>: Convert<i32>` is not satisfied",
      );
    });

    it("still accepts a bound when the shared parameter's trait argument and target argument agree", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct Box<T> { value: T }
        impl<T> Convert<T> for Box<T> { fn convert(&self) -> T { self.value } }
        fn use_it<U: Convert<i32>>(x: U) {}
        fn main() { use_it(Box { value: 5 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a bound whose specific requested instantiation has no matching impl, even though the trait itself is implemented", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        fn use_it<T: Convert<bool>>(x: T) {}
        fn main() { use_it(P { x: 1 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `P: Convert<bool>` is not satisfied",
      );
    });

    it("does not falsely conflict two shadowed same-named traits, each impl'd for the same concrete type", (): void => {
      const result = diagnose(`
        trait Convert { fn convert(&self) -> i32; }
        struct P { x: i32 }
        impl Convert for P { fn convert(&self) -> i32 { self.x } }
        fn scoped() {
          trait Convert { fn convert(&self) -> str; }
          impl Convert for P { fn convert(&self) -> str { "s" } }
        }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toEqual([]);
    });

    it("does not let a shadowed trait's own required methods corrupt an outer same-named trait's completeness checking", (): void => {
      const result = diagnose(`
        trait Convert { fn convert(&self) -> i32; }
        struct P { x: i32 }
        fn scoped() {
          trait Convert { fn convert(&self) -> i32; fn other(&self); }
        }
        impl Convert for P { fn convert(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes the call's own completed bindings into a bound's own requested type argument before resolving it", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { n: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.n } }
        fn f<T: Convert<U>, U>(x: T, y: U) {}
        fn main() {
          let p = P { n: 1 };
          f(p, 1);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("parameterized blanket-impl bounds", (): void => {
    it("rejects a receiver satisfying only a different instantiation of a blanket impl's own parameterized bound", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Show { fn show(&self) -> str; }
        struct P { x: i32 }
        impl Convert<str> for P { fn convert(&self) -> str { "s" } }
        impl<T: Convert<i32>> Show for T { fn show(&self) -> str { "shown" } }
        fn main() {
          let p = P { x: 1 };
          p.show();
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no method `show` found for type `P`",
      );
    });

    it("accepts a receiver satisfying a blanket impl's own parameterized bound", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        trait Show { fn show(&self) -> str; }
        struct P { x: i32 }
        impl Convert<i32> for P { fn convert(&self) -> i32 { self.x } }
        impl<T: Convert<i32>> Show for T { fn show(&self) -> str { "shown" } }
        fn main() {
          let p = P { x: 1 };
          p.show();
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a blanket impl's own bound through a different instantiation of the same trait, not a false cycle", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct P { x: i32 }
        impl Convert<str> for P { fn convert(&self) -> str { "s" } }
        impl<T: Convert<str>> Convert<i32> for T { fn convert(&self) -> i32 { 0 } }
        fn use_it<U: Convert<i32>>(x: U) {}
        fn main() { use_it(P { x: 1 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("orphan rule", (): void => {
    it("analyzes an impl declared in the same package as both its trait and its type with no diagnostics", (): void => {
      // TODO(Hedge-264): cross-package enforcement (an impl written where
      // neither the trait nor the type is defined) has no referent yet -
      // there's no module/package system (ROADMAP Slice 7). Every impl the
      // compiler can analyze today is "within the defining package", so the
      // orphan rule is a real no-op pre-Slice-7, not an oversight.
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("generic bound checking at call sites", (): void => {
    it("rejects a generic call whose concrete type has no impl of the bound trait", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn draw_all<T: Draw>(x: T) {}
        fn main() { draw_all(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Draw` is not satisfied",
      );
    });

    it("accepts a generic call whose concrete type has a matching impl", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        fn draw_all<T: Draw>(x: T) {}
        fn main() { draw_all(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects when one of two bounds on the same param is unsatisfied, naming only the missing one", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        fn show<T: Draw + Describe>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Describe` is not satisfied",
      );
    });

    it("accepts when all bounds on one param are satisfied", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        impl Describe for Point { fn describe(&self) -> str { "b" } }
        fn show<T: Draw + Describe>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("reports each of two independently-unsatisfied bounds on two different generic params", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        struct Circle { r: i32 }
        fn pair<T: Draw, U: Describe>(a: T, b: U) {}
        fn main() { pair(Point { x: 0, y: 0 }, Circle { r: 1 }); }
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "the trait bound `Point: Draw` is not satisfied",
        "the trait bound `Circle: Describe` is not satisfied",
      ]);
    });

    it("does not cascade a second diagnostic beyond the missing-impl error itself", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn draw_all<T: Draw>(x: T) -> T { x }
        fn main() {
          let p = draw_all(Point { x: 0, y: 0 });
          print(p.x);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Draw` is not satisfied",
      );
    });

    it("propagates bound satisfaction through an enclosing generic function's own abstract type parameter", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn inner<U: Draw>(x: U) {}
        fn outer<T: Draw>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects when an enclosing generic function's own abstract type parameter lacks the callee's required bound", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        fn inner<U: Draw>(x: U) {}
        fn outer<T: Describe>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `T: Draw` is not satisfied",
      );
    });

    it("propagates bound satisfaction through a transitive supertrait on the enclosing declaration's own bound", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        fn inner<U: Eq>(x: U) {}
        fn outer<T: Ord>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("propagates bound satisfaction through a two-level transitive supertrait chain", (): void => {
      const result = diagnose(`
        trait A {}
        trait B: A {}
        trait C: B {}
        fn inner<U: A>(x: U) {}
        fn outer<T: C>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("checks a where-clause bound the same as an inline one, not just inline bounds", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn needs_draw<T>(x: T) where T: Draw {}
        fn main() { needs_draw(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Draw` is not satisfied",
      );
    });
  });

  describe("generic parameter default: forward-reference validation", (): void => {
    it("rejects a function generic default that references a later-declared parameter", (): void => {
      const result = diagnose(`fn f<T = U, U>() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("rejects a struct generic default that references a later-declared parameter", (): void => {
      const result = diagnose(`struct Pair<T = U, U>(T, U);`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("rejects an enum generic default that references a later-declared parameter", (): void => {
      const result = diagnose(`enum E<T = U, U> { A(T, U) }`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("rejects a trait generic default that references a later-declared parameter", (): void => {
      const result = diagnose(`trait Convert<T = U, U> {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("rejects a generic default that references itself", (): void => {
      const result = diagnose(`fn f<T = T>() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `T`, which is not declared earlier in this parameter list",
      );
    });

    it("reports only the first violation on a mutual forward reference", (): void => {
      const result = diagnose(`fn f<T = U, U = T>() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("accepts a default referencing an earlier-declared parameter, no cascade", (): void => {
      const result = diagnose(`fn f<T, U = T>() {}`);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a default referencing a name nested inside a compound default type", (): void => {
      const result = diagnose(`
        struct Box<T>(T);
        fn f<T, U = Box<T>>() {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a forward reference nested inside a compound default type", (): void => {
      const result = diagnose(`
        struct Box<T>(T);
        fn f<T = Box<U>, U>() {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "generic parameter `T`'s default references `U`, which is not declared earlier in this parameter list",
      );
    });

    it("does not reject Self as a trait generic default (not one of the trait's own declared parameters)", (): void => {
      const result = diagnose(`trait Add<Rhs = Self> {}`);
      expect(result.diagnostics).toEqual([]);
    });

    it("compiles a struct with an inert, unconsulted default cleanly", (): void => {
      const result = diagnose(`struct Ring<T = i32>(T);`);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("generic parameter default: type-name validation", (): void => {
    it("rejects a function generic default naming a type that does not exist", (): void => {
      const result = diagnose(`fn f<T = Bogus>() {}`);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `Bogus` in this scope",
      );
    });

    it("rejects an impl generic default naming a type that does not exist", (): void => {
      const result = diagnose(`struct Bar; impl<T = Bogus> Bar {}`);
      expect(
        result.diagnostics.filter((d) => d.severity === "error"),
      ).toHaveLength(1);
      expect(
        messageOf(result.diagnostics.filter((d) => d.severity === "error")[0]),
      ).toBe("cannot find type `Bogus` in this scope");
    });

    it("does not validate a struct generic default's type name yet, matching the same pre-existing gap in bound-name validation", (): void => {
      // `validateGenericParamBounds` (the equivalent check for `T: Bogus`
      // bound names) is only ever called for fn signatures and impls, never
      // for struct/enum generics - this mirrors that same asymmetry rather
      // than introducing a new, narrower one just for defaults.
      const result = diagnose(`struct Ring<T = Bogus>(T);`);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("blanket impls and supertraits", (): void => {
    it("accepts a generic bound satisfied only by a blanket impl, composing a real witness for it", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl A for Point {}
        impl<T: A> B for T { fn f(&self) -> str { "a" } }
        fn needs_b<U: B>(x: U) -> str { x.f() }
        fn main() { print(needs_b(Point { x: 0, y: 0 })); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects calling a function requiring a blanket-implemented trait for a concrete type that does not implement the blanket's own bound", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl<T: A> B for T { fn f(&self) -> str { "a" } }
        fn needs_b<U: B>(x: U) {}
        fn main() { needs_b(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: B` is not satisfied",
      );
    });

    it("accepts registering a trait impl whose supertrait is also implemented for the same type", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        struct Point { x: i32, y: i32 }
        impl Eq for Point {}
        impl Ord for Point {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects registering a trait impl missing its supertrait's own implementation, naming the missing supertrait", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        struct Point { x: i32, y: i32 }
        impl Ord for Point {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Eq` is not satisfied",
      );
    });

    it("rejects a supertrait impl satisfied only for a different instantiation of the same generic struct", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        struct Pair<T> { a: T }
        impl Eq for Pair<str> {}
        impl Ord for Pair<i32> {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Pair: Eq` is not satisfied",
      );
    });

    it("accepts a supertrait impl satisfied for the matching instantiation of a generic struct", (): void => {
      const result = diagnose(`
        trait Eq {}
        trait Ord: Eq {}
        struct Pair<T> { a: T }
        impl Eq for Pair<i32> {}
        impl Ord for Pair<i32> {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a parameterized supertrait bound satisfied only by an impl of a different instantiation of that supertrait", (): void => {
      const result = diagnose(`
        trait Measure<T> {}
        trait Rank: Measure<i32> {}
        struct Pair { a: i32 }
        impl Measure<str> for Pair {}
        impl Rank for Pair {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Pair: Measure` is not satisfied",
      );
    });

    it("accepts a parameterized supertrait bound satisfied by an impl of the matching instantiation of that supertrait", (): void => {
      const result = diagnose(`
        trait Measure<T> {}
        trait Rank: Measure<i32> {}
        struct Pair { a: i32 }
        impl Measure<i32> for Pair {}
        impl Rank for Pair {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a two-level supertrait chain, each impl already requiring the level below it", (): void => {
      const result = diagnose(`
        trait A {}
        trait B: A {}
        trait C: B {}
        struct Point { x: i32, y: i32 }
        impl A for Point {}
        impl B for Point {}
        impl C for Point {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("checks a blanket impl's where-clause bound the same as an inline one, not just inline bounds", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl<T> B for T where T: A { fn f(&self) -> str { "a" } }
        fn needs_b<U: B>(x: U) {}
        fn main() { needs_b(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: B` is not satisfied",
      );
    });
  });

  describe("trait completeness", (): void => {
    it("rejects an impl missing a required (non-default) trait method, naming the missing method", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Draw` for `Point` is missing method `draw`",
      );
    });

    it("reports each missing required method separately", (): void => {
      const result = diagnose(`
        trait Shape { fn draw(&self) -> str; fn area(&self) -> i32; }
        struct Point { x: i32, y: i32 }
        impl Shape for Point {}
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
        "impl of trait `Shape` for `Point` is missing method `draw`",
        "impl of trait `Shape` for `Point` is missing method `area`",
      ]);
    });

    it("accepts an impl providing every required method while omitting a default method", (): void => {
      const result = diagnose(`
        trait Shape {
          fn draw(&self) -> str;
          fn describe(&self) -> str { "a shape" }
        }
        struct Point { x: i32, y: i32 }
        impl Shape for Point { fn draw(&self) -> str { "a" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts an impl that also overrides a default method", (): void => {
      const result = diagnose(`
        trait Shape {
          fn draw(&self) -> str;
          fn describe(&self) -> str { "a shape" }
        }
        struct Point { x: i32, y: i32 }
        impl Shape for Point {
          fn draw(&self) -> str { "a" }
          fn describe(&self) -> str { "a point" }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("witness construction", (): void => {
    it("records a witness naming the resolving impl for a satisfied generic call bound", (): void => {
      const { result, tokens } = analyzeWithTokens(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        fn draw_all<T: Draw>(x: T) {}
        fn main() { draw_all(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toHaveLength(1);
      const witness = witnesses?.[0];
      expect(witness).toMatchObject({
        kind: "Impl",
        traitName: "Draw",
        typeName: "Point",
        methods: [{ name: "draw", source: "impl" }],
      });
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(keywordTextAt(tokens, witness.implTokenId)).toBe("impl");
    });

    it("records two witness entries for two independently-satisfied bounds on one call", (): void => {
      const { result } = analyzeWithTokens(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        impl Describe for Point { fn describe(&self) -> str { "b" } }
        fn show<T: Draw + Describe>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(
        witnesses?.map((w) => (w.kind === "Impl" ? w.traitName : w.kind)),
      ).toEqual(["Draw", "Describe"]);
    });

    it("marks a default method not overridden by the impl as default-sourced, and an overridden one as impl-sourced", (): void => {
      const { result } = analyzeWithTokens(`
        trait Shape {
          fn draw(&self) -> str;
          fn describe(&self) -> str { "a shape" }
        }
        struct Point { x: i32, y: i32 }
        impl Shape for Point { fn draw(&self) -> str { "a" } }
        fn show<T: Shape>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      const witness = witnesses?.[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      const shapeId = traitIdOf(result, "Shape");
      expect(witness.methods).toEqual([
        {
          name: "draw",
          source: "impl",
          definingTrait: "Shape",
          definingTraitId: shapeId,
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(`${witness.typeId}#${witness.traitId}`),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
        {
          name: "describe",
          source: "default",
          definingTrait: "Shape",
          definingTraitId: shapeId,
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: none(),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
      ]);
    });

    it("flattens supertrait methods into one witness, each tagged with its defining trait", (): void => {
      const { result } = analyzeWithTokens(`
        trait Base { fn base(&self) -> i32; }
        trait Ext: Base { fn ext(&self) -> i32; }
        struct S { n: i32 }
        impl Base for S { fn base(&self) -> i32 { self.n } }
        impl Ext for S { fn ext(&self) -> i32 { self.n } }
        fn run<T: Ext>(x: T) {}
        fn main() { run(S { n: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      const witness = witnesses?.[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.methods).toEqual([
        {
          name: "ext",
          source: "impl",
          definingTrait: "Ext",
          definingTraitId: traitIdOf(result, "Ext"),
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(`${witness.typeId}#${witness.traitId}`),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
        {
          name: "base",
          source: "impl",
          definingTrait: "Base",
          definingTraitId: traitIdOf(result, "Base"),
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(
            `${witness.typeId}#${traitIdOf(result, "Base")}`,
          ),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
      ]);
    });

    it("records a diamond supertrait's shared ancestor method once in the witness", (): void => {
      const { result } = analyzeWithTokens(`
        trait A { fn a(&self) -> i32; }
        trait B: A { fn b(&self) -> i32; }
        trait C: A { fn c(&self) -> i32; }
        trait D: B + C {}
        struct S { n: i32 }
        impl A for S { fn a(&self) -> i32 { self.n } }
        impl B for S { fn b(&self) -> i32 { self.n } }
        impl C for S { fn c(&self) -> i32 { self.n } }
        impl D for S {}
        fn run<T: D>(x: T) {}
        fn main() { run(S { n: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      const witness = witnesses?.[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.methods.filter((m) => m.name === "a")).toEqual([
        {
          name: "a",
          source: "impl",
          definingTrait: "A",
          definingTraitId: traitIdOf(result, "A"),
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(
            `${witness.typeId}#${traitIdOf(result, "A")}`,
          ),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
      ]);
    });

    it("preserves a trait's own interleaved declaration order in the witness method list, not a required-then-default order", (): void => {
      const { result } = analyzeWithTokens(`
        trait Shape {
          fn describe(&self) -> str { "a shape" }
          fn draw(&self) -> str;
        }
        struct Point { x: i32, y: i32 }
        impl Shape for Point { fn draw(&self) -> str { "a" } }
        fn show<T: Shape>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      const witness = witnesses?.[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      const shapeId = traitIdOf(result, "Shape");
      expect(witness.methods).toEqual([
        {
          name: "describe",
          source: "default",
          definingTrait: "Shape",
          definingTraitId: shapeId,
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: none(),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
        {
          name: "draw",
          source: "impl",
          definingTrait: "Shape",
          definingTraitId: shapeId,
          blanketBoundWitnesses: none(),
          blanketImplScopeId: none(),
          concreteImplScopeId: some(`${witness.typeId}#${witness.traitId}`),
          concreteBoundWitnesses: none(),
          ownWitnessParamCount: 0,
        },
      ]);
    });

    it("does not record any witnesses for a call when only some of its bounds are satisfied", (): void => {
      const { result } = analyzeWithTokens(`
        trait Draw { fn draw(&self) -> str; }
        trait Describe { fn describe(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
        fn show<T: Draw + Describe>(x: T) {}
        fn main() { show(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: Describe` is not satisfied",
      );
      expect(result.facts.witnesses.size).toBe(0);
    });

    it("records a forwarded witness when the bound is satisfied through an enclosing function's own abstract type parameter", (): void => {
      const { result } = analyzeWithTokens(`
        trait Draw { fn draw(&self) -> str; }
        fn inner<U: Draw>(x: U) {}
        fn outer<T: Draw>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        {
          kind: "Forwarded",
          traitName: "Draw",
          paramName: "T",
          typeArguments: [],
        },
      ]);
    });

    it("rejects forwarding a parameterized bound whose declared type argument doesn't match the request", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        fn inner<U: Convert<i32>>(x: U) {}
        fn outer<T: Convert<str>>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `T: Convert<i32>` is not satisfied",
      );
    });

    it("records a forwarded witness when a parameterized bound's declared type argument matches the request", (): void => {
      const { result } = analyzeWithTokens(`
        trait Convert<T> { fn convert(&self) -> T; }
        fn inner<U: Convert<i32>>(x: U) {}
        fn outer<T: Convert<i32>>(x: T) { inner(x); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        {
          kind: "Forwarded",
          traitName: "Convert",
          paramName: "T",
          typeArguments: [{ kind: "PrimitiveI32Type" }],
        },
      ]);
    });
  });

  describe("witness parameters", (): void => {
    it("records one witness parameter per trait bound, in declaration order", (): void => {
      const result = diagnose(`
        trait A { fn a(&self) -> i32; }
        trait B { fn b(&self) -> i32; }
        fn f<T: A + B, U: A>(t: &T, u: &U) -> i32 { t.a() }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [params] = [...result.facts.witnessParams.values()];
      expect(params).toEqual([
        { name: "_witness_T_A", paramName: "T", traitName: "A" },
        { name: "_witness_T_B", paramName: "T", traitName: "B" },
        { name: "_witness_U_A", paramName: "U", traitName: "A" },
      ]);
    });

    it("records no witness parameters for a function with no bounded type parameter", (): void => {
      const result = diagnose(`
        fn id<T>(x: T) -> T { x }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(result.facts.witnessParams.size).toBe(0);
    });
  });

  describe("primitive trait bounds", (): void => {
    it("resolves a `T: PartialEq` bound satisfied by a primitive argument", (): void => {
      const result = diagnoseWithPrelude(`
        fn eq_check<T: PartialEq>(a: T, b: T) -> bool { a == b }
        fn main() { if eq_check(1, 2) { print(1); } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("records a synthesized `Primitive` witness for the satisfied `PartialEq` bound", (): void => {
      const result = diagnoseWithPrelude(`
        fn eq_check<T: PartialEq>(a: T, b: T) -> bool { a == b }
        fn main() { let ok = eq_check(1, 2); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        { kind: "Primitive", traitName: "PartialEq" },
      ]);
    });

    it.each([
      ["fn use_bool<T: PartialEq>(x: T) {} fn main() { use_bool(true); }"],
      ["fn use_char<T: PartialEq>(x: T) {} fn main() { use_char('c'); }"],
      ['fn use_str<T: PartialEq>(x: T) {} fn main() { use_str("s"); }'],
      ["fn use_f64<T: PartialEq>(x: T) {} fn main() { use_f64(1.5); }"],
    ])(
      "resolves a `PartialEq` bound for every equality-capable primitive (%s)",
      (source): void => {
        const result = diagnoseWithPrelude(source);
        expect(result.diagnostics).toEqual([]);
        const [witnesses] = [...result.facts.witnesses.values()];
        expect(witnesses).toEqual([
          { kind: "Primitive", traitName: "PartialEq" },
        ]);
      },
    );

    it("resolves a `T: Eq` bound for a non-float primitive and records an `Eq` witness", (): void => {
      const result = diagnoseWithPrelude(`
        fn total<T: Eq>(x: T) {}
        fn main() { total(1); total(true); total('c'); total("s"); }
      `);
      expect(result.diagnostics).toEqual([]);
      const all = [...result.facts.witnesses.values()].flat();
      expect(all).toEqual([
        { kind: "Primitive", traitName: "Eq" },
        { kind: "Primitive", traitName: "Eq" },
        { kind: "Primitive", traitName: "Eq" },
        { kind: "Primitive", traitName: "Eq" },
      ]);
    });

    it("rejects a `T: Eq` bound for a float argument, since a raw float is only `PartialEq`", (): void => {
      const result = diagnoseWithPrelude(`
        fn total<T: Eq>(x: T) {}
        fn main() { total(1.5); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });

    it("still resolves a `T: PartialEq` bound for a float argument", (): void => {
      const result = diagnoseWithPrelude(`
        fn cmp<T: PartialEq>(x: T) {}
        fn main() { cmp(1.5); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("records one `Primitive` witness per bound for a `T: PartialEq + Eq` parameter", (): void => {
      const result = diagnoseWithPrelude(`
        fn both<T: PartialEq + Eq>(x: T) {}
        fn main() { both(1); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        { kind: "Primitive", traitName: "PartialEq" },
        { kind: "Primitive", traitName: "Eq" },
      ]);
    });

    it("still rejects a `T: PartialEq` bound for a struct with no `PartialEq` impl", (): void => {
      const result = diagnoseWithPrelude(`
        struct P { x: i32 }
        fn eq_check<T: PartialEq>(x: T) {}
        fn main() { eq_check(P { x: 1 }); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });

    it("still rejects a `T: PartialEq` bound for a reference to a primitive", (): void => {
      const result = diagnoseWithPrelude(`
        fn eq_check<T: PartialEq>(x: T) {}
        fn main() { let n = 1; eq_check(&n); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });

    it("does not add a spurious trait-bound error when the argument name is undefined", (): void => {
      const result = diagnoseWithPrelude(`
        fn eq_check<T: PartialEq>(x: T) {}
        fn main() { eq_check(missing); }
      `);
      const codes = result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => d.code);
      expect(codes).not.toContain("HEDGE-TRAIT-002");
      expect(codes).toContain("HEDGE-NAME-001");
    });

    it("resolves a `T: PartialOrd` bound satisfied by a primitive argument", (): void => {
      const result = diagnoseWithPrelude(`
        fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
        fn main() { if less(1, 2) { print(1); } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("records a synthesized `Primitive` witness for the satisfied `PartialOrd` bound", (): void => {
      const result = diagnoseWithPrelude(`
        fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
        fn main() { let ok = less(1, 2); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.witnesses.values()];
      expect(witnesses).toEqual([
        { kind: "Primitive", traitName: "PartialOrd" },
      ]);
    });

    it.each([
      "fn use_char<T: PartialOrd>(x: T) {} fn main() { use_char('c'); }",
      "fn use_f64<T: PartialOrd>(x: T) {} fn main() { use_f64(1.5); }",
      "fn use_i32<T: PartialOrd>(x: T) {} fn main() { use_i32(1); }",
    ])(
      "resolves a `PartialOrd` bound for every ordering-capable primitive (%s)",
      (source): void => {
        const result = diagnoseWithPrelude(source);
        expect(result.diagnostics).toEqual([]);
        const [witnesses] = [...result.facts.witnesses.values()];
        expect(witnesses).toEqual([
          { kind: "Primitive", traitName: "PartialOrd" },
        ]);
      },
    );

    it("resolves a `T: Ord` bound for a non-float ordering-capable primitive and records an `Ord` witness", (): void => {
      const result = diagnoseWithPrelude(`
        fn total<T: Ord>(x: T) {}
        fn main() { total(1); total('c'); }
      `);
      expect(result.diagnostics).toEqual([]);
      const all = [...result.facts.witnesses.values()].flat();
      expect(all).toEqual([
        { kind: "Primitive", traitName: "Ord" },
        { kind: "Primitive", traitName: "Ord" },
      ]);
    });

    it("rejects a `T: Ord` bound for a float argument, since a raw float is only `PartialOrd`", (): void => {
      const result = diagnoseWithPrelude(`
        fn total<T: Ord>(x: T) {}
        fn main() { total(1.5); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });

    it("still resolves a `T: PartialOrd` bound for a float argument", (): void => {
      const result = diagnoseWithPrelude(`
        fn less<T: PartialOrd>(x: T) {}
        fn main() { less(1.5); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it.each([
      "fn less<T: PartialOrd>(x: T) {} fn main() { less(true); }",
      'fn less<T: PartialOrd>(x: T) {} fn main() { less("s"); }',
    ])(
      "rejects a `T: PartialOrd` bound for `bool`/`str`, neither of which is ordering-capable (%s)",
      (source): void => {
        const result = diagnoseWithPrelude(source);
        const errors = result.diagnostics.filter((d) => d.severity === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
      },
    );

    it("still rejects a `T: PartialOrd` bound for a struct with no `PartialOrd` impl", (): void => {
      const result = diagnoseWithPrelude(`
        struct P { x: i32 }
        fn less<T: PartialOrd>(x: T) {}
        fn main() { less(P { x: 1 }); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    });
  });

  describe("method-call targets", (): void => {
    it("records an inherent method call's resolved type and method, and no trait", (): void => {
      const result = diagnose(`
        struct Point { x: i32 }
        impl Point { fn get(&self) -> i32 { self.x } }
        fn main() { let p = Point { x: 1 }; print(p.get()); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [target] = [...result.facts.methodTargets.values()];
      assert(target?.kind === "free", "expected a free method target");
      expect(target).toMatchObject({
        typeName: "Point",
        traitName: none(),
        methodName: "get",
      });
      expect(target.scopeId).toContain("Point");
    });

    it("records the trait for a trait-impl method call", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        struct Point { x: i32 }
        impl Draw for Point { fn draw(&self) -> i32 { self.x } }
        fn main() { let p = Point { x: 1 }; print(p.draw()); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [target] = [...result.facts.methodTargets.values()];
      expect(target).toMatchObject({
        typeName: "Point",
        traitName: some("Draw"),
        methodName: "draw",
      });
    });

    it("records a `PartialEq`-dispatched `==` against the operator token", (): void => {
      const { program, prelude, tokens } = assembleProgram(`
        struct P { x: i32 }
        impl PartialEq for P { fn eq(&self, other: &Self) -> bool { true } }
        fn main() {
          let a = P { x: 1 };
          let b = P { x: 2 };
          if a == b { print(1); }
        }
      `);
      assert(isSome(program), "Parse failed");
      const result = analyze(program.value, tokens, prelude);
      expect(result.diagnostics).toEqual([]);
      const entry = [...result.facts.methodTargets.entries()].find(
        ([tokenId]) => !isPreludeToken(tokens, tokenId),
      );
      assert(entry !== undefined, "expected one method target");
      const [tokenId, target] = entry;
      expect(tokens[tokenId]?.kind).toBe("eq_eq");
      expect(target).toMatchObject({
        typeName: "P",
        traitName: some("PartialEq"),
        methodName: "eq",
      });
    });

    it("records a witness target for a method call on a bound generic parameter", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        fn run<T: Draw>(t: &T) -> i32 { t.draw() }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [target] = [...result.facts.methodTargets.values()];
      expect(target).toEqual({
        kind: "witness",
        witnessName: "_witness_T_Draw",
        methodName: "draw",
      });
    });

    it("records no target for a method call on an unbounded generic parameter", (): void => {
      const result = diagnose(`
        fn run<T>(t: &T) { }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(result.facts.methodTargets.size).toBe(0);
    });

    it("records an impl-level bound's witness when the bound parameter is nested inside the impl target's own type argument", (): void => {
      const result = diagnoseWithPrelude(`
        trait Marker { fn mark(&self) -> i32; }
        struct Num { v: i32 }
        impl Marker for Num { fn mark(&self) -> i32 { self.v } }
        struct Wrapper<T> { value: T }
        struct Outer<T> { inner: T }
        impl<T: Marker> Outer<Wrapper<T>> {
          fn touch(&self) -> i32 { 0 }
        }
        fn main() {
          let o = Outer { inner: Wrapper { value: Num { v: 1 } } };
          let x = o.touch();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.methodCallWitnesses.values()];
      assert(
        witnesses !== undefined,
        "expected a recorded method-call witness",
      );
      expect(witnesses).toHaveLength(1);
      const witness = witnesses[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.traitName).toBe("Marker");
      expect(witness.typeName).toBe("Num");
    });

    it("records an impl-level bound's witness when the bound parameter is nested inside the impl target's own fixed-size array argument", (): void => {
      const result = diagnoseWithPrelude(`
        trait Marker { fn mark(&self) -> i32; }
        struct Num { v: i32 }
        impl Marker for Num { fn mark(&self) -> i32 { self.v } }
        struct Outer<U> { inner: U }
        impl<T: Marker> Outer<[T; 1]> {
          fn touch(&self) -> i32 { 0 }
        }
        fn main() {
          let o = Outer { inner: [Num { v: 1 }] };
          let x = o.touch();
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.methodCallWitnesses.values()];
      assert(
        witnesses !== undefined,
        "expected a recorded method-call witness",
      );
      expect(witnesses).toHaveLength(1);
      const witness = witnesses[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.traitName).toBe("Marker");
      expect(witness.typeName).toBe("Num");
    });

    it("does not conflate a trait impl's own bound with a shadowing method-level bound of the same parameter name", (): void => {
      const result = diagnoseWithPrelude(`
        trait Marker { fn mark(&self) -> i32; }
        struct X { v: i32 }
        impl Marker for X { fn mark(&self) -> i32 { self.v } }
        trait Printable { fn label(&self) -> i32; }
        struct Y { v: i32 }
        impl Printable for Y { fn label(&self) -> i32 { self.v } }

        trait Greet { fn f<T: Printable>(&self, x: T) -> i32; }
        struct Wrapper<T> { value: T }
        impl<T: Marker> Greet for Wrapper<T> {
          fn f<T: Printable>(&self, x: T) -> i32 { x.label() }
        }
        fn main() {
          let w = Wrapper { value: X { v: 1 } };
          w.f(Y { v: 2 });
        }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.methodCallWitnesses.values()];
      assert(
        witnesses !== undefined,
        "expected a recorded method-call witness",
      );
      expect(witnesses).toHaveLength(1);
      const witness = witnesses[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.traitName).toBe("Printable");
      expect(witness.typeName).toBe("Y");
    });

    it("instantiates a method-level bound's own trait argument from the abstract receiver's own bound type argument", (): void => {
      const result = diagnoseWithPrelude(`
        trait Convert<T> { fn convert(&self) -> T; }
        struct X { v: i32 }
        impl Convert<i32> for X { fn convert(&self) -> i32 { self.v } }
        trait Factory<T> {
          fn make<U: Convert<T>>(&self, u: U) -> T;
        }
        fn use_factory<R: Factory<i32>>(r: &R, x: X) -> i32 {
          r.make(x)
        }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
      const [witnesses] = [...result.facts.methodCallWitnesses.values()];
      assert(
        witnesses !== undefined,
        "expected a recorded method-call witness",
      );
      expect(witnesses).toHaveLength(1);
      const witness = witnesses[0];
      assert(witness?.kind === "Impl", "expected an Impl witness");
      expect(witness.traitName).toBe("Convert");
      expect(witness.typeName).toBe("X");
    });
  });

  describe("nested impl registration and visibility", (): void => {
    it("resolves a generic call against an impl declared inside another function's body", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn draw_all<T: Draw>(x: T) {}
        fn helper() {
          impl Draw for Point { fn draw(&self) -> str { "a" } }
          draw_all(Point { x: 0, y: 0 });
        }
        fn main() { draw_all(Point { x: 0, y: 0 }); }
      `);
      // The impl targets Point, a top-level struct, so it also trips the
      // visibility lint below - expected here, not a resolution failure.
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Draw` for `Point` takes effect everywhere in the program, not just this scope",
      );
    });

    it("does not warn on a top-level impl", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        impl Draw for Point { fn draw(&self) -> str { "a" } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("warns on an impl declared inside a function that targets a top-level struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn helper() {
          impl Draw for Point { fn draw(&self) -> str { "a" } }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Draw` for `Point` takes effect everywhere in the program, not just this scope",
      );
    });

    it("warns on a nested blanket impl regardless of its target", (): void => {
      const result = diagnose(`
        trait A {}
        trait B { fn f(&self) -> str; }
        fn helper() {
          impl<T: A> B for T { fn f(&self) -> str { "a" } }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "blanket impl of trait `B` takes effect everywhere in the program, not just this scope",
      );
    });

    it("does not warn when both the struct and its impl are declared inside the same function", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        fn helper() {
          struct Point { x: i32, y: i32 }
          impl Draw for Point { fn draw(&self) -> str { "a" } }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("warns on an impl nested inside an if-branch that targets a top-level struct", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Point { x: i32, y: i32 }
        fn helper(cond: bool) {
          if cond {
            impl Draw for Point { fn draw(&self) -> str { "a" } }
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(messageOf(result.diagnostics[0])).toBe(
        "impl of trait `Draw` for `Point` takes effect everywhere in the program, not just this scope",
      );
    });
  });

  describe("cyclic blanket bounds", (): void => {
    it("does not overflow the stack when a blanket impl's own bound is the same trait it implements", (): void => {
      const result = diagnose(`
        trait A {}
        impl<T: A> A for T {}
        struct Point { x: i32, y: i32 }
        fn needs_a<U: A>(x: U) {}
        fn main() { needs_a(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: A` is not satisfied",
      );
    });

    it("does not overflow the stack on a longer blanket-bound cycle", (): void => {
      const result = diagnose(`
        trait A {}
        trait B {}
        impl<T: B> A for T {}
        impl<T: A> B for T {}
        struct Point { x: i32, y: i32 }
        fn needs_a<U: A>(x: U) {}
        fn main() { needs_a(Point { x: 0, y: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Point: A` is not satisfied",
      );
    });
  });

  describe("impl target and trait identity under shadowing", (): void => {
    it("does not report a false coherence conflict between impls of two shadowed same-named local structs", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { a: i32 }
        impl Draw for P { fn draw(&self) -> str { "outer" } }
        fn main() {
          struct P { b: i32 }
          impl Draw for P { fn draw(&self) -> str { "inner" } }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("warning");
      expect(result.diagnostics[0]?.code).toBe("HEDGE-LINT-004");
    });

    it("resolves a shadowed local struct's own impl without leaking onto an outer same-named struct lacking one", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { a: i32 }
        fn outer() {
          struct P { b: i32 }
          impl Draw for P { fn draw(&self) -> str { "inner" } }
        }
        fn needs_draw<T: Draw>(x: T) {}
        fn caller() { needs_draw(P { a: 0 }); }
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-LINT-004");
      expect(messageOf(result.diagnostics[1])).toBe(
        "the trait bound `P: Draw` is not satisfied",
      );
    });

    it("warns about the struct shadowing but not the impl visibility lint, for a nested impl targeting a nested shadowed struct with no impl-carrying top-level namesake", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct P { a: i32 }
        fn main() {
          struct P { b: i32 }
          impl Draw for P { fn draw(&self) -> str { "inner" } }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-LINT-004");
    });
  });

  describe("impl trait reference validation", (): void => {
    it("rejects an impl whose trait reference names an undeclared trait", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl Missing for P {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("does not let a generic call resolve against an impl of an undeclared trait", (): void => {
      const result = diagnose(`
        struct P { x: i32 }
        impl Missing for P {}
        trait Missing2 {}
        fn needs<T: Missing2>(x: T) {}
        fn main() { needs(P { x: 0 }); }
      `);
      expect(result.diagnostics.map((d) => messageOf(d))).toContain(
        "cannot find trait `Missing` in this scope",
      );
      expect(result.diagnostics.map((d) => messageOf(d))).toContain(
        "the trait bound `P: Missing2` is not satisfied",
      );
    });

    it("rejects a blanket impl bound naming an undeclared trait", (): void => {
      const result = diagnose(`
        trait B { fn f(&self) -> str; }
        impl<T: Missing> B for T { fn f(&self) -> str { "a" } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("rejects a trait's own supertrait naming an undeclared trait", (): void => {
      const result = diagnose(`
        trait B: Missing {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("resolves a trait's own supertrait declared later in the same scope, without a false undeclared-trait error", (): void => {
      const result = diagnose(`
        trait A: B {}
        trait B {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an ordinary generic function's inline bound naming an undeclared trait", (): void => {
      const result = diagnose(`
        fn f<T: Missing>(x: T) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("rejects a generic function's bound naming a trait declared in an unrelated, inaccessible nested scope", (): void => {
      const result = diagnose(`
        fn outer() {
          trait Local { fn mark(&self) -> i32; }
        }
        fn f<T: Local>(t: &T) -> i32 { 0 }
        fn main() { print(0); }
      `);
      expect(result.diagnostics.map((d) => messageOf(d))).toContain(
        "cannot find trait `Local` in this scope",
      );
    });

    it("rejects a generic bound supplying more type arguments than the trait declares", (): void => {
      const result = diagnose(`
        trait Convert<U> { fn convert(&self) -> U; }
        fn f<T: Convert<i32, str>>(t: T) {}
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Convert` declares 1 generic parameter(s), but 2 were supplied",
      );
    });

    it("rejects an impl's own trait reference supplying more type arguments than the trait declares", (): void => {
      const result = diagnose(`
        trait Convert<U> { fn convert(&self) -> U; }
        struct P { x: i32 }
        impl Convert<i32, str> for P { fn convert(&self) -> i32 { self.x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Convert` declares 1 generic parameter(s), but 2 were supplied",
      );
    });

    it("accepts a trait reference omitting a trailing generic parameter that has a default", (): void => {
      const result = diagnose(`
        trait Thing<T = i32> { fn get(&self) -> T; }
        struct P { x: i32 }
        impl Thing for P { fn get(&self) -> i32 { self.x } }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("satisfies a bound requesting a trait's default instantiation against an impl that omitted the trait argument", (): void => {
      const result = diagnose(`
        trait Thing<T = i32> { fn get(&self) -> T; }
        struct P { x: i32 }
        impl Thing for P { fn get(&self) -> i32 { self.x } }
        fn use_thing<U: Thing<i32>>(u: U) -> i32 { u.get() }
        fn main() { print(use_thing(P { x: 7 })); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("substitutes a declared bound's own defaulted trait argument into a method called through it", (): void => {
      const result = diagnose(`
        trait Thing<T = i32> { fn get(&self) -> T; }
        struct Q { v: i32 }
        impl Thing<i32> for Q { fn get(&self) -> i32 { self.v } }
        fn f<U: Thing>(u: U) -> i32 { u.get() }
        fn main() { print(f(Q { v: 7 })); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a declared bound's own defaulted trait argument when the receiver only implements a different instantiation", (): void => {
      const result = diagnose(`
        trait Thing<T = i32> { fn get(&self) -> T; }
        struct Q { v: str }
        impl Thing<str> for Q { fn get(&self) -> str { self.v } }
        fn f<U: Thing>(u: U) {}
        fn main() { f(Q { v: "x" }); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "the trait bound `Q: Thing<i32>` is not satisfied",
      );
    });

    it("reports an impl's own generic bound arity mismatch exactly once, not once per pass that resolves it", (): void => {
      const result = diagnose(`
        trait Convert<U> { fn convert(&self) -> U; }
        struct Wrapper<T> { value: T }
        impl<T: Convert<i32, str>> Wrapper<T> { fn touch(&self) {} }
        fn main() { print(0); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Convert` declares 1 generic parameter(s), but 2 were supplied",
      );
    });

    it("rejects an ordinary generic function's where-clause bound naming an undeclared trait", (): void => {
      const result = diagnose(`
        fn f<T>(x: T) where T: Missing {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find trait `Missing` in this scope",
      );
    });

    it("rejects a bound's own type argument naming an unknown type", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        fn f<T: Convert<Missing>>(x: T) {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `Missing` in this scope",
      );
    });

    it("resolves a bound's own type argument naming a sibling generic parameter", (): void => {
      const result = diagnose(`
        trait Convert<T> { fn convert(&self) -> T; }
        fn f<T: Convert<U>, U>(x: T) {}
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an impl bound's own type argument naming an unknown type", (): void => {
      const result = diagnose(`
        trait Marker {}
        trait Convert<T> { fn convert(&self) -> T; }
        impl<T: Convert<Missing>> Marker for T {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot find type `Missing` in this scope",
      );
    });

    it("resolves an impl bound's own type argument naming a sibling generic parameter", (): void => {
      const result = diagnose(`
        trait Marker {}
        trait Convert<T> { fn convert(&self) -> T; }
        impl<T: Convert<U>, U> Marker for T {}
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("duplicate trait declarations", (): void => {
    it("rejects two top-level traits declared with the same name", (): void => {
      const result = diagnose(`
        trait Draw {}
        trait Draw {}
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is defined more than once",
      );
    });

    it("rejects three top-level traits declared with the same name, once per duplicate", (): void => {
      const result = diagnose(`
        trait Draw {}
        trait Draw {}
        trait Draw {}
      `);
      expect(result.diagnostics).toHaveLength(2);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is defined more than once",
      );
      expect(messageOf(result.diagnostics[1])).toBe(
        "trait `Draw` is defined more than once",
      );
    });

    it("rejects two same-named traits declared inside the same function body", (): void => {
      const result = diagnose(`
        fn f() {
          trait Draw {}
          trait Draw {}
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "trait `Draw` is defined more than once",
      );
    });

    it("lets a block-local trait shadow an outer trait of the same name without a duplicate-definition error", (): void => {
      const result = diagnose(`
        trait Draw {}
        fn f() {
          trait Draw {}
        }
      `);
      expect(
        result.diagnostics.filter(
          (d) => messageOf(d) === "trait `Draw` is defined more than once",
        ),
      ).toHaveLength(0);
    });

    it("does not let a block-local non-object-safe trait taint an outer same-named dyn Trait", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        fn outer(x: dyn Draw) {
          trait Draw { fn combine(&self, other: Self); }
          let z = 1;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a dyn of the inner non-object-safe trait while the outer stays fine", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        fn outer() {
          trait Draw { fn combine(&self, other: Self); }
          fn inner(x: dyn Draw) {}
          let z = 1;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-TRAIT-008");
    });

    it("treats a dyn of a shadowing inner trait as a different type from the outer one", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> i32; }
        fn f(x: dyn Draw) {
          trait Draw { fn draw(&self) -> i32; }
          let y: dyn Draw = x;
          let z = 1;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-TYPE-001");
      expect(messageOf(result.diagnostics[0])).toBe(
        "type mismatch: explicit annotation does not match initializer type",
      );
    });

    it("does not satisfy an outer trait's bound with an impl of a shadowing inner trait", (): void => {
      const result = diagnose(`
        trait Draw { fn draw(&self) -> str; }
        struct Circle {}
        fn wants_draw<T: Draw>(x: T) {}
        fn outer() {
          trait Draw { fn paint(&self); }
          impl Draw for Circle { fn paint(&self) {} }
          wants_draw(Circle {});
        }
      `);
      // The impl is of the inner `Draw`; `wants_draw`'s bound is the outer
      // `Draw`, which `Circle` does not implement. The impl visibility lint
      // fires alongside it.
      expect(result.diagnostics).toHaveLength(2);
      expect(result.diagnostics[0]?.code).toBe("HEDGE-LINT-003");
      expect(result.diagnostics[1]?.code).toBe("HEDGE-TRAIT-002");
      expect(messageOf(result.diagnostics[1])).toBe(
        "the trait bound `Circle: Draw` is not satisfied",
      );
    });
  });
});
