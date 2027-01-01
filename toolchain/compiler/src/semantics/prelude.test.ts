import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { tokenize } from "../lexer/lexer.js";
import { isSome } from "../option.js";
import { parse } from "../parser/parser.js";
import { analyze } from "./analyzer.js";
import { diagnoseWithPrelude } from "../testing/analysis.js";

describe("prelude Option and Result names", (): void => {
  it("rejects a user enum named Option as defined more than once", (): void => {
    const result = diagnoseWithPrelude(`
      enum Option { A, B }
      fn main() {}
    `);
    expect(messageOf(result.diagnostics[0])).toBe(
      "enum `Option` is defined more than once",
    );
  });

  it("rejects a user enum named Result as defined more than once", (): void => {
    const result = diagnoseWithPrelude(`
      enum Result { A, B }
      fn main() {}
    `);
    expect(messageOf(result.diagnostics[0])).toBe(
      "enum `Result` is defined more than once",
    );
  });
});

describe("prelude Option and Result trait impls", (): void => {
  const num = `
    struct Num { n: i32 }
    impl Clone for Num {
      fn clone(&self) -> Num { Num { n: self.n } }
    }
    impl PartialEq for Num {
      fn eq(&self, other: &Num) -> bool { self.n == other.n }
    }
    impl Eq for Num {}
  `;

  it("analyzes Option<Num>.clone() cleanly when Num implements Clone", (): void => {
    const result = diagnoseWithPrelude(`
      ${num}
      fn main() {
        let a = Option::Some(Num { n: 1 });
        let b = a.clone();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes == on Option<Num> cleanly when Num implements PartialEq", (): void => {
    const result = diagnoseWithPrelude(`
      ${num}
      fn main() {
        let a = Option::Some(Num { n: 1 });
        let b = Option::Some(Num { n: 1 });
        print(a == b);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes Result<Num, Num>.clone() and == cleanly when Num implements Clone and PartialEq", (): void => {
    const result = diagnoseWithPrelude(`
      ${num}
      fn main() {
        let a: Result<Num, Num> = Result::Ok(Num { n: 1 });
        let b = a.clone();
        print(a == b);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes Option<Num>.clone() cleanly on a None binding", (): void => {
    const result = diagnoseWithPrelude(`
      ${num}
      fn main() {
        let a: Option<Num> = Option::None;
        let b = a.clone();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("prelude Option and Result methods", (): void => {
  it("analyzes an Option<Num> against a T: Eq bound when Num implements Eq", (): void => {
    const result = diagnoseWithPrelude(`
      struct Num { n: i32 }
      impl PartialEq for Num { fn eq(&self, other: &Num) -> bool { self.n == other.n } }
      impl Eq for Num {}
      fn needs_eq<T: Eq>(x: T) {}
      fn main() { needs_eq(Option::Some(Num { n: 1 })); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes is_some and is_none on an Option as bool", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Option<i32> = Option::Some(1);
        let some: bool = a.is_some();
        let none: bool = a.is_none();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes unwrap_or on an Option as its payload type", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Option<i32> = Option::Some(1);
        let v: i32 = a.unwrap_or(0);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes is_ok, is_err and unwrap_or on a Result", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Result<i32, str> = Result::Ok(1);
        let ok: bool = a.is_ok();
        let err: bool = a.is_err();
        let v: i32 = a.unwrap_or(0);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects unwrap_or with a default of the wrong type", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Option<i32> = Option::Some(1);
        let v = a.unwrap_or("x");
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 1 to method `unwrap_or` type mismatch: expected `i32`, found `str`",
    );
  });
});

describe("prelude primitive Clone and Default", (): void => {
  it("analyzes .clone() on Option<i32> cleanly", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: Option<i32> = Option::Some(1);
        let b = a.clone();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("analyzes .clone() on a bare i32 cleanly", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a: i32 = 1;
        let b: i32 = a.clone();
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it.each([
    "i8",
    "i16",
    "i32",
    "i64",
    "isize",
    "u8",
    "u16",
    "u32",
    "u64",
    "usize",
    "f32",
    "f64",
    "bool",
    "char",
  ])(
    "satisfies a T: Clone and T: Default bound with %s",
    (name: string): void => {
      const result = diagnoseWithPrelude(`
        fn needs<T: Clone + Default>(x: T) {}
        fn make(x: ${name}) { needs(x); }
        fn main() {}
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it("satisfies a T: Default bound with Option<i32>", (): void => {
    const result = diagnoseWithPrelude(`
      fn needs<T: Default>(x: T) {}
      fn main() { needs(Option::Some(1)); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a T: Clone bound for a struct with no Clone impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct P { x: i32 }
      fn needs<T: Clone>(x: T) {}
      fn main() { needs(P { x: 1 }); }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `P: Clone` is not satisfied",
    );
  });

  it("rejects a user impl Clone for i32 as a duplicate of the prelude's", (): void => {
    const result = diagnoseWithPrelude(`
      impl Clone for i32 {
        fn clone(&self) -> i32 { *self }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Clone` is already implemented for type `i32`",
    );
  });

  it("rejects an inherent impl on a primitive type in user code", (): void => {
    const result = diagnoseWithPrelude(`
      impl i32 {
        fn triple(&self) -> i32 { *self * 3 }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot define inherent methods on primitive type `i32`",
    );
  });

  it("accepts an inherent impl on a primitive type declared by the prelude", (): void => {
    const { tokens } = tokenize(`
      impl i32 {
        fn triple(&self) -> i32 { *self * 3 }
      }
      fn main() {}
    `);
    const { program } = parse(tokens);
    assert(isSome(program), "Parse failed");
    const preludeSpanBase = 1_000_000_000;
    const asPrelude = tokens.map((token) => ({
      ...token,
      span: {
        start: token.span.start + preludeSpanBase,
        end: token.span.end + preludeSpanBase,
      },
    }));
    expect(analyze(program.value, asPrelude).diagnostics).toEqual([]);
  });

  it("still accepts a user trait implemented for a primitive type", (): void => {
    const result = diagnoseWithPrelude(`
      trait Double { fn double(&self) -> i32; }
      impl Double for i32 {
        fn double(&self) -> i32 { *self * 2 }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("attaches no related note when the first impl is the prelude's own", (): void => {
    const result = diagnoseWithPrelude(`
      impl Clone for i32 {
        fn clone(&self) -> i32 { *self }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.relatedSpans).toEqual([]);
  });
});

describe("std prelude traits", (): void => {
  it("registers Clone, PartialEq, Eq, PartialOrd, Ord, Default, Drop, Neg, Not, the ten Assign traits, and the ten arithmetic/bitwise/shift traits ahead of user code", (): void => {
    const result = diagnoseWithPrelude("fn main() {}");
    expect(result.diagnostics).toEqual([]);
    const traitNames = result.program.items
      .filter((item) => item.kind === "Trait")
      .map((item) => item.name);
    expect(traitNames).toEqual([
      "Clone",
      "PartialEq",
      "Eq",
      "PartialOrd",
      "Ord",
      "Default",
      "Drop",
      "Neg",
      "Not",
      "AddAssign",
      "SubAssign",
      "MulAssign",
      "DivAssign",
      "RemAssign",
      "BitAndAssign",
      "BitOrAssign",
      "BitXorAssign",
      "ShlAssign",
      "ShrAssign",
      "Add",
      "Sub",
      "Mul",
      "Div",
      "Rem",
      "BitAnd",
      "BitOr",
      "BitXor",
      "Shl",
      "Shr",
    ]);
  });

  it("resolves a complete `impl Clone for X` against the prelude declaration", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Clone for Counter { fn clone(&self) -> Self { Counter { n: 0 } } }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a complete `impl Default for X` against the prelude declaration", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Default for Counter { fn default() -> Counter { Counter { n: 0 } } }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a complete `impl Drop for X` against the prelude declaration", (): void => {
    const result = diagnoseWithPrelude(`
      struct Handle { fd: i32 }
      impl Drop for Handle { fn drop(&mut self) {} }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `impl Eq for X` when `impl PartialEq for X` is also present", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl PartialEq for Counter { fn eq(&self, other: &Self) -> bool { true } }
      impl Eq for Counter {}
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `impl Clone for X` with no `clone` method, naming the method", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Clone for Counter {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-TRAIT-003");
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Clone` for `Counter` is missing method `clone`",
    );
  });

  it("rejects `impl Default for X` with no `default` method", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Default for Counter {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Default` for `Counter` is missing method `default`",
    );
  });

  it("rejects `impl Drop for X` with no `drop` method", (): void => {
    const result = diagnoseWithPrelude(`
      struct Handle { fd: i32 }
      impl Drop for Handle {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Drop` for `Handle` is missing method `drop`",
    );
  });

  it("rejects `impl Eq for X` when `PartialEq` is not implemented for X", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Eq for Counter {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-TRAIT-002");
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `Counter: PartialEq` is not satisfied",
    );
  });

  it("rejects two `impl Clone for X` as a coherence conflict", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl Clone for Counter { fn clone(&self) -> Self { Counter { n: 0 } } }
      impl Clone for Counter { fn clone(&self) -> Self { Counter { n: 1 } } }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("HEDGE-TRAIT-001");
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Clone` is already implemented for type `Counter`",
    );
  });

  it("reports a user trait colliding with a prelude trait as a duplicate", (): void => {
    const result = diagnoseWithPrelude(`
      trait Clone {}
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "trait `Clone` is defined more than once",
    );
  });
});

describe("diagnoseWithPrelude", (): void => {
  it("draws no warning from the prelude for a type named like one of its parameters, as `compile` draws none", (): void => {
    const result = diagnoseWithPrelude("enum E { A } fn main() {}");

    expect(result.diagnostics).toEqual([]);
  });
});
