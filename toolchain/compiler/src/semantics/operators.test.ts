import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { isSome, some } from "../option.js";
import { isPreludeToken } from "../lexer/synthetic-span.js";
import { assembleProgram } from "../prelude.js";
import { analyze } from "./analyzer.js";
import {
  mainLetType,
  diagnose,
  diagnoseWithPrelude,
} from "../testing/analysis.js";

describe("== / != resolving through a PartialEq/Eq impl", (): void => {
  it("accepts `==` on a struct with a hand-written `impl PartialEq`, typing the result `bool`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
  });

  it("accepts `==` on an enum with a hand-written `impl PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      enum Dir { N, S }
      impl PartialEq for Dir { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Dir::N;
        let b = Dir::S;
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
  });

  it("accepts `!=` on a struct with a hand-written `impl PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a != b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
  });

  it("accepts `==` with only `impl PartialEq` present and no `impl Eq`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 1 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `==` on a generic parameter bound by `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      fn same<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `==` on a generic parameter bound by `Eq`, via the `Eq: PartialEq` supertrait", (): void => {
    const result = diagnoseWithPrelude(`
      fn same<T: Eq>(a: T, b: T) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `*self == *other` in a trait default body when the trait's supertrait chain implies `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      trait Same: PartialEq {
        fn same_as(&self, other: &Self) -> bool { *self == *other }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects `*self == *other` in a trait default body when the trait does not imply `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      trait Plain {
        fn same_as(&self, other: &Self) -> bool { *self == *other }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("still rejects `==` on a struct with no `PartialEq` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("still rejects `!=` on a struct with no `PartialEq` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a != b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("still rejects `==` on an unbounded generic parameter", (): void => {
    const result = diagnoseWithPrelude(`
      fn same<T>(a: T, b: T) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("reports differently-typed struct operands as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct A { x: i32 }
      struct B { y: i32 }
      impl PartialEq for A { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialEq for B { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = A { x: 1 };
        let b = B { y: 2 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "comparison operands must have the same type",
    );
  });

  it("does not extend the fallback to ordering: `<` on a struct with `impl PartialEq` is still rejected", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a < b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("leaves primitive equality unaffected", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = 1 == 2;
        let b = true == false;
        let c = 'x' == 'y';
        let d = 1.5 == 2.5;
        let e = "s" == "t";
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("emits exactly one diagnostic for a rejected struct `==` used downstream", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
        let d = c;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("accepts `==` on `&Point` operands when `Point` implements `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn eq_refs(a: &Point, b: &Point) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `==` on `&mut Point` operands when `Point` implements `PartialEq`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn eq_refs(a: &mut Point, b: &mut Point) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports `&Point == Point` as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn cmp(a: &Point) -> bool {
        let b = Point { x: 1 };
        a == b
      }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "comparison operands must have the same type",
    );
  });

  it("still rejects `==` on `&Point` operands when `Point` has no `PartialEq` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn eq_refs(a: &Point, b: &Point) -> bool { a == b }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("accepts a struct `==` as an `if` condition", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        if a == b { let done = true; }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `==` on a struct whose only `PartialEq` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        trait PartialEq {}
        impl PartialEq for Point {}
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `PartialEq` `==` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(messageOf(errors[0])).toBe(
      "type does not support equality comparison",
    );
  });

  it("accepts `==` on a struct with a top-level `impl PartialEq` even when a block-local `PartialEq` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        trait PartialEq {}
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a == b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("ordering operators resolving through a PartialOrd/Ord impl", (): void => {
  it.each(["<", ">", "<=", ">="])(
    "accepts `%s` on a struct with a hand-written `impl PartialOrd`, typing the result `bool`",
    (operator) => {
      const result = diagnoseWithPrelude(`
        struct Point { x: i32 }
        impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
        impl PartialOrd for Point {
          fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
        }
        fn main() {
          let a = Point { x: 1 };
          let b = Point { x: 2 };
          let c = a ${operator} b;
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
    },
  );

  it.each(["<", ">", "<=", ">="])(
    "accepts `%s` on an enum with a hand-written `impl PartialOrd`",
    (operator) => {
      const result = diagnoseWithPrelude(`
        enum Dir { N, S }
        impl PartialEq for Dir { fn eq(&self, other: &Self) -> bool { true } }
        impl PartialOrd for Dir {
          fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Equal }
        }
        fn main() {
          let a = Dir::N;
          let b = Dir::S;
          let c = a ${operator} b;
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "c").kind).toBe("PrimitiveBooleanType");
    },
  );

  it.each(["<", ">", "<=", ">="])(
    "still rejects `%s` on a struct with no `PartialOrd` impl",
    (operator) => {
      const result = diagnoseWithPrelude(`
        struct Point { x: i32 }
        fn main() {
          let a = Point { x: 1 };
          let b = Point { x: 2 };
          let c = a ${operator} b;
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "type does not support ordering comparison",
      );
    },
  );

  it("still rejects `<` on a struct with only `impl PartialEq` (not `PartialOrd`)", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        let c = a < b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("accepts `<` on a generic parameter bound by `PartialOrd`", (): void => {
    const result = diagnoseWithPrelude(`
      fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `<` on a generic parameter bound by `Ord`, via the `Ord: PartialOrd` supertrait", (): void => {
    const result = diagnoseWithPrelude(`
      fn less<T: Ord>(a: T, b: T) -> bool { a < b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects `<` on an unbounded generic parameter", (): void => {
    const result = diagnoseWithPrelude(`
      fn less<T>(a: T, b: T) -> bool { a < b }
      fn main() {}
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("accepts `<` on `&Point` operands when `Point` implements `PartialOrd`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for Point {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn less_refs(a: &Point, b: &Point) -> bool { a < b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports differently-typed struct operands under `<` as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct A { x: i32 }
      struct B { y: i32 }
      impl PartialEq for A { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for A {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      impl PartialEq for B { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for B {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn main() {
        let a = A { x: 1 };
        let b = B { y: 2 };
        let c = a < b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "comparison operands must have the same type",
    );
  });

  it("rejects `impl Ord for X` with no `impl PartialOrd for X`, resolving one of Ord's supertraits from the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl PartialEq for Counter { fn eq(&self, other: &Self) -> bool { true } }
      impl Eq for Counter {}
      impl Ord for Counter { fn cmp(&self, other: &Self) -> Ordering { Ordering::Equal } }
      fn main() {
        let c = Counter { n: 0 };
        print(c.n);
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    expect(messageOf(errors[0])).toBe(
      "the trait bound `Counter: PartialOrd` is not satisfied",
    );
  });

  it("rejects `impl Ord for X` with no `impl Eq for X`, resolving Ord's other supertrait from the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl PartialEq for Counter { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for Counter {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Equal }
      }
      impl Ord for Counter { fn cmp(&self, other: &Self) -> Ordering { Ordering::Equal } }
      fn main() {
        let c = Counter { n: 0 };
        print(c.n);
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    expect(messageOf(errors[0])).toBe(
      "the trait bound `Counter: Eq` is not satisfied",
    );
  });

  it("rejects `impl Ord for X` that omits the required `cmp` method, even with both supertraits satisfied", (): void => {
    const result = diagnoseWithPrelude(`
      struct Counter { n: i32 }
      impl PartialEq for Counter { fn eq(&self, other: &Self) -> bool { true } }
      impl Eq for Counter {}
      impl PartialOrd for Counter {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Equal }
      }
      impl Ord for Counter {}
      fn main() {
        let c = Counter { n: 0 };
        print(c.n);
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TRAIT-003");
  });

  it("leaves primitive and reference ordering unaffected", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = 1 < 2;
        let b = 1.5 > 2.5;
        let c = 'x' <= 'y';
        let d = 1 >= 2;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `<` on `&i32` operands through the same primitive `PartialOrd` fallback `&i32 == &i32` already uses", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = 1;
        let b = 2;
        let c = &a < &b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects `<` on `&bool` operands, since `bool` has no native ordering and no `PartialOrd` impl", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = true;
        let b = false;
        let c = &a < &b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "type does not support ordering comparison",
    );
  });

  it("records a `PartialOrd`-dispatched `<` against the operator token", (): void => {
    const { program, prelude, tokens } = assembleProgram(`
      struct P { x: i32 }
      impl PartialEq for P { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for P {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn main() {
        let a = P { x: 1 };
        let b = P { x: 2 };
        if a < b { print(1); }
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
    expect(tokens[tokenId]?.kind).toBe("lt");
    expect(target).toMatchObject({
      typeName: "P",
      traitName: some("PartialOrd"),
      methodName: "partial_cmp",
    });
  });

  it("records a witness target for `<` on a generic parameter bound by `PartialOrd`", (): void => {
    const { program, prelude, tokens } = assembleProgram(`
      fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
      fn main() { print(0); }
    `);
    assert(isSome(program), "Parse failed");
    const result = analyze(program.value, tokens, prelude);
    expect(result.diagnostics).toEqual([]);
    const [target] = [...result.facts.methodTargets.entries()]
      .filter(([tokenId]) => !isPreludeToken(tokens, tokenId))
      .map(([, found]) => found);
    expect(target).toEqual({
      kind: "witness",
      witnessName: "_witness_T_PartialOrd",
      methodName: "partial_cmp",
    });
  });

  it("accepts `<` on a type whose `PartialOrd` comes only from a blanket impl, dispatching to the trait-scoped blanket free function", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      impl<T: Marker> PartialOrd for T {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn main() {
        let a = W { n: 1 };
        let b = W { n: 2 };
        if a < b { print(0); }
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(
      [...result.facts.methodTargets.values()].filter(
        (target) => target.kind === "free" && target.emitKind === "blanket",
      ),
    ).toEqual([expect.objectContaining({ kind: "free", emitKind: "blanket" })]);
  });
});

describe("unary `-` / `!` resolving through a Neg/Not impl", (): void => {
  it("accepts `-` on a struct with a hand-written `impl Neg`, typing the result `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn main() {
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "q").kind).toBe("StructType");
  });

  it("accepts `-` on an enum with a hand-written `impl Neg`", (): void => {
    const result = diagnoseWithPrelude(`
      enum Sign { Pos, Neg }
      impl Neg for Sign {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn main() {
        let s = Sign::Pos;
        let t = -s;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "t").kind).toBe("EnumType");
  });

  it("accepts `!` on a struct with a hand-written `impl Not`, typing the result `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Flag { on: bool }
      impl Not for Flag {
        type Output = Self;
        fn not(self) -> Self::Output { self }
      }
      fn main() {
        let f = Flag { on: true };
        let g = !f;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "g").kind).toBe("StructType");
  });

  it("accepts `-` on a generic parameter bound by `Neg`", (): void => {
    const result = diagnoseWithPrelude(`
      fn negate<T: Neg>(x: T) -> T { -x }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `!` on a generic parameter bound by `Not`", (): void => {
    const result = diagnoseWithPrelude(`
      fn invert<T: Not>(x: T) -> T { !x }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `-` on a `&Point` operand when `Point` implements `Neg`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn negate(a: &Point) -> Point { -a }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects `-` on a struct with no `Neg` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `Point: Neg` is not satisfied",
    );
  });

  it("still rejects `!` on a struct with no `Not` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        let p = Point { x: 1 };
        let q = !p;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "`!` requires `bool` or an integer, found `Point`",
    );
  });

  it("rejects a `Neg` impl that omits the required `Output` associated type", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point { fn neg(self) -> Point { self } }
      fn main() {
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Neg` for `Point` is missing associated type `Output`",
    );
  });

  it("rejects a `Neg` impl whose `Output` is not `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = bool;
        fn neg(self) -> Self::Output { true }
      }
      fn main() {
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "associated type `Output` on this `Neg` impl must resolve to `Self`; a different `Output` is not supported yet",
    );
  });

  it("rejects a `Not` impl whose `Output` is not `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Flag { on: bool }
      impl Not for Flag {
        type Output = i32;
        fn not(self) -> Self::Output { 0 }
      }
      fn main() {
        let f = Flag { on: true };
        let g = !f;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "associated type `Output` on this `Not` impl must resolve to `Self`; a different `Output` is not supported yet",
    );
  });

  it("rejects `-` on a struct whose only `Neg` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        trait Neg {}
        impl Neg for Point {}
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `Neg` `-` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(messageOf(errors[0])).toBe(
      "the trait bound `Point: Neg` is not satisfied",
    );
  });

  it("accepts `-` on a struct with a top-level `impl Neg` even when a block-local `Neg` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn main() {
        trait Neg {}
        let p = Point { x: 1 };
        let q = -p;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `!` on a struct whose only `Not` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      fn main() {
        trait Not {}
        impl Not for Point {}
        let p = Point { x: 1 };
        let q = !p;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `Not` `!` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(messageOf(errors[0])).toBe(
      "`!` requires `bool` or an integer, found `Point`",
    );
  });

  it("accepts `!` on a struct with a top-level `impl Not` even when a block-local `Not` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Not for Point {
        type Output = Self;
        fn not(self) -> Self::Output { self }
      }
      fn main() {
        trait Not {}
        let p = Point { x: 1 };
        let q = !p;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("compound-assignment operators resolving through an Assign-family impl", (): void => {
  it.each([
    ["+=", "AddAssign", "add_assign"],
    ["-=", "SubAssign", "sub_assign"],
    ["*=", "MulAssign", "mul_assign"],
    ["/=", "DivAssign", "div_assign"],
    ["%=", "RemAssign", "rem_assign"],
    ["&=", "BitAndAssign", "bitand_assign"],
    ["|=", "BitOrAssign", "bitor_assign"],
    ["^=", "BitXorAssign", "bitxor_assign"],
    ["<<=", "ShlAssign", "shl_assign"],
    [">>=", "ShrAssign", "shr_assign"],
  ])(
    "accepts `a %s b` on a struct with a hand-written `impl %s`",
    (op, trait, method): void => {
      const result = diagnoseWithPrelude(`
        struct V { x: i32 }
        impl ${trait} for V {
          fn ${method}(&mut self, rhs: Self) {}
        }
        fn main() {
          let mut a = V { x: 1 };
          let b = V { x: 2 };
          a ${op} b;
        }
      `);
      expect(result.diagnostics).toEqual([]);
    },
  );

  it("accepts `a += b` on an enum with a hand-written `impl AddAssign`", (): void => {
    const result = diagnoseWithPrelude(`
      enum Counter { Zero, One }
      impl AddAssign for Counter {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let mut a = Counter::Zero;
        let b = Counter::One;
        a += b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `a += b` on a generic parameter bound by `AddAssign`", (): void => {
    const result = diagnoseWithPrelude(`
      fn add_into<T: AddAssign>(mut a: T, b: T) { a += b; }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `v += true` where `v: V` has a valid `AddAssign` impl but `true` does not match `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl AddAssign for V {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let mut v = V { x: 1 };
        v += true;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "argument 1 to method `add_assign` type mismatch: expected `V`, found `bool`",
    );
  });

  it("rejects `a += b` on a struct with an `Add` impl but no `AddAssign` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add for V {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `V: AddAssign` is not satisfied",
    );
  });

  it("rejects an `AddAssign` impl declaring a non-`Self` `Rhs` type argument", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl AddAssign<bool> for V {
        fn add_assign(&mut self, rhs: bool) {}
      }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the `Rhs` type argument on this `AddAssign` impl must be `Self`; a different `Rhs` is not supported yet",
    );
  });

  it("rejects `a += b` on a struct with neither an `arithmetic` capability nor an `AddAssign` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `V: AddAssign` is not satisfied",
    );
  });

  it("rejects `a += b` where `a` is not a mutable place, with exactly one diagnostic even though `V` has a valid `AddAssign` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl AddAssign for V {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot assign to immutable binding",
    );
  });

  it("rejects `a += b` on a struct whose only `AddAssign` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      fn main() {
        trait AddAssign {}
        impl AddAssign for V {}
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `AddAssign` `+=` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(messageOf(errors[0])).toBe(
      "the trait bound `V: AddAssign` is not satisfied",
    );
  });

  it("accepts `a += b` on a struct with a top-level `impl AddAssign` even when a block-local `AddAssign` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl AddAssign for V {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        trait AddAssign {}
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects `x += y` where `y` is a different (non-numeric) type from a numeric `x`, matching binary `+`'s own two-diagnostic shape", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: i32 = 1;
        x += true;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "the trait bound `bool: Add` is not satisfied",
      "arithmetic operands must have the same type",
    ]);
  });

  it("accepts `x += y` on plain `i32` operands (native path unaffected)", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: i32 = 1;
        x += 2;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("coerces an unsuffixed integer literal RHS to the LHS's narrower type instead of rejecting it as a same-type mismatch", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: u8 = 1;
        x |= 1;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("range-checks a coerced literal RHS against the LHS's narrower type", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: u8 = 1;
        x |= 999;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe("out of range for u8");
  });

  it("does not cascade a second diagnostic onto an unresolved compound-assignment target", (): void => {
    const result = diagnose("fn main() { undefined_var += 1; }");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("undefined_var");
  });

  it("does not cascade a second diagnostic onto an unresolved compound-assignment RHS", (): void => {
    const result = diagnose(`
      fn main() {
        let mut x: i32 = 1;
        x += undefined_var;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("undefined_var");
  });
});

/** The two diagnostics a struct/enum operand with no native capability and
 * no operator-trait impl still gets under `op` - same shape (one message
 * per invalid side) as before this trait fallback existed, since neither
 * side ever resolves; each now names `trait` directly (`SemTraitBoundNotSatisfied`)
 * rather than the operator's family, since a struct can implement `Add`
 * without `Sub`. Only the shift-amount message is untouched by this ticket's
 * wording pass, since the shift amount never gets a trait fallback at all. */
function operandNotResolvedMessages(
  op: string,
  trait: string,
): readonly string[] {
  if (op === "<<" || op === ">>") {
    return [
      `the trait bound \`V: ${trait}\` is not satisfied`,
      "the shift amount must be an integer",
    ];
  }
  return [
    `the trait bound \`V: ${trait}\` is not satisfied`,
    `the trait bound \`V: ${trait}\` is not satisfied`,
  ];
}

describe("arithmetic/bitwise/shift operators resolving through an operator-trait impl", (): void => {
  const OPERATORS: readonly [string, string, string][] = [
    ["+", "Add", "add"],
    ["-", "Sub", "sub"],
    ["*", "Mul", "mul"],
    ["/", "Div", "div"],
    ["%", "Rem", "rem"],
    ["&", "BitAnd", "bitand"],
    ["|", "BitOr", "bitor"],
    ["^", "BitXor", "bitxor"],
    ["<<", "Shl", "shl"],
    [">>", "Shr", "shr"],
  ];

  it.each(OPERATORS)(
    "accepts `a %s b` on a struct with a hand-written `impl %s`, typing the result `Self`",
    (op, trait, method): void => {
      const result = diagnoseWithPrelude(`
        struct V { x: i32 }
        impl ${trait} for V {
          type Output = Self;
          fn ${method}(self, rhs: Self) -> Self::Output { self }
        }
        fn main() {
          let a = V { x: 1 };
          let b = V { x: 2 };
          let c = a ${op} b;
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(mainLetType(result, "c").kind).toBe("StructType");
    },
  );

  it.each(OPERATORS)(
    "still rejects `a %s b` on a struct with no `%s` impl, with no additional cascade beyond today",
    (op, trait): void => {
      const result = diagnoseWithPrelude(`
        struct V { x: i32 }
        fn main() {
          let a = V { x: 1 };
          let b = V { x: 2 };
          let c = a ${op} b;
        }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors.map((d) => messageOf(d))).toEqual(
        operandNotResolvedMessages(op, trait),
      );
    },
  );

  it("accepts `a + b` on an enum with a hand-written `impl Add`", (): void => {
    const result = diagnoseWithPrelude(`
      enum Counter { Zero, One }
      impl Add for Counter {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = Counter::Zero;
        let b = Counter::One;
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "c").kind).toBe("EnumType");
  });

  it("accepts `a + b` on a generic parameter bound by `Add`", (): void => {
    const result = diagnoseWithPrelude(`
      fn combine<T: Add>(a: T, b: T) -> T { a + b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts `a + b` on `&Point` operands when `Point` implements `Add`", (): void => {
    const result = diagnoseWithPrelude(`
      struct Point { x: i32 }
      impl Add for Point {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn combine_refs(a: &Point, b: &Point) -> Point { a + b }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports differently-typed struct operands under `+` as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct A { x: i32 }
      struct B { y: i32 }
      impl Add for A {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      impl Add for B {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = A { x: 1 };
        let b = B { y: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "arithmetic operands must have the same type",
    );
  });

  it("reports differently-typed struct operands under `&` as a same-type error, not a capability error", (): void => {
    const result = diagnoseWithPrelude(`
      struct A { x: i32 }
      struct B { y: i32 }
      impl BitAnd for A {
        type Output = Self;
        fn bitand(self, rhs: Self) -> Self::Output { self }
      }
      impl BitAnd for B {
        type Output = Self;
        fn bitand(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = A { x: 1 };
        let b = B { y: 2 };
        let c = a & b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "bitwise operands must have the same type",
    );
  });

  it("accepts `+` on a type whose `Add` comes only from a blanket impl, dispatching to the trait-scoped blanket free function", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl<T: Marker> Add for T {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = W { n: 1 };
        let b = W { n: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(
      [...result.facts.methodTargets.values()].filter(
        (target) => target.kind === "free" && target.emitKind === "blanket",
      ),
    ).toEqual([expect.objectContaining({ kind: "free", emitKind: "blanket" })]);
  });

  it("rejects `a + b` on a struct whose only `Add` impl is against a shadowing block-local trait", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      fn main() {
        trait Add {}
        impl Add for V {}
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    // The block-scoped `impl` also draws a HEDGE-LINT-003 warning, unrelated
    // to which `Add` `+` binds to.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.map((d) => messageOf(d))).toEqual(
      operandNotResolvedMessages("+", "Add"),
    );
  });

  it("accepts `a + b` on a struct with a top-level `impl Add` even when a block-local `Add` trait shadows the prelude", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add for V {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        trait Add {}
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an `Add` impl that omits the required `Output` associated type", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add for V { fn add(self, rhs: Self) -> V { self } }
      fn main() {
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "impl of trait `Add` for `V` is missing associated type `Output`",
    );
  });

  it("rejects an `Add` impl whose `Output` is not `Self`", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add for V {
        type Output = bool;
        fn add(self, rhs: Self) -> Self::Output { true }
      }
      fn main() {
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "associated type `Output` on this `Add` impl must resolve to `Self`; a different `Output` is not supported yet",
    );
  });

  it("rejects an `Add` impl declaring a non-`Self` `Rhs` type argument", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Add<bool> for V {
        type Output = Self;
        fn add(self, rhs: bool) -> Self::Output { self }
      }
      fn main() {
        let a = V { x: 1 };
        let b = V { x: 2 };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the `Rhs` type argument on this `Add` impl must be `Self`; a different `Rhs` is not supported yet",
    );
  });

  it("records an `Add`-dispatched `+` against the operator token", (): void => {
    const { program, prelude, tokens } = assembleProgram(`
      struct P { x: i32 }
      impl Add for P {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = P { x: 1 };
        let b = P { x: 2 };
        let c = a + b;
        print(c.x);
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
    expect(tokens[tokenId]?.kind).toBe("plus");
    expect(target).toMatchObject({
      typeName: "P",
      traitName: some("Add"),
      methodName: "add",
    });
  });

  it("records a witness target for `+` on a generic parameter bound by `Add`", (): void => {
    const { program, prelude, tokens } = assembleProgram(`
      fn combine<T: Add>(a: T, b: T) -> T { a + b }
      fn main() { print(0); }
    `);
    assert(isSome(program), "Parse failed");
    const result = analyze(program.value, tokens, prelude);
    expect(result.diagnostics).toEqual([]);
    const [target] = [...result.facts.methodTargets.entries()]
      .filter(([tokenId]) => !isPreludeToken(tokens, tokenId))
      .map(([, found]) => found);
    expect(target).toEqual({
      kind: "witness",
      witnessName: "_witness_T_Add",
      methodName: "add",
    });
  });

  it("records the generic Add impl's own bound witness for `+`, not an unrelated same-named inherent method's", (): void => {
    const result = diagnoseWithPrelude(`
      trait Marker { fn mark(&self) -> i32; }
      struct Num { v: i32 }
      impl Marker for Num { fn mark(&self) -> i32 { self.v } }
      struct Wrapper<T> { value: T }
      impl<T> Wrapper<T> {
        fn add(&self) -> i32 { 0 }
      }
      impl<T: Marker> Add for Wrapper<T> {
        type Output = Self;
        fn add(self, rhs: Self) -> Self { self }
      }
      fn main() {
        let a = Wrapper { value: Num { v: 1 } };
        let b = Wrapper { value: Num { v: 2 } };
        let c = a + b;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    const [witnesses] = [...result.facts.methodCallWitnesses.values()];
    assert(witnesses !== undefined, "expected a recorded method-call witness");
    expect(witnesses).toHaveLength(1);
    const witness = witnesses[0];
    assert(witness?.kind === "Impl", "expected an Impl witness");
    expect(witness.traitName).toBe("Marker");
    expect(witness.typeName).toBe("Num");
  });

  it("does not validate the shift amount's type at all once the shifted value resolves through a `Shl` impl", (): void => {
    const result = diagnoseWithPrelude(`
      struct V { x: i32 }
      impl Shl for V {
        type Output = Self;
        fn shl(self, rhs: Self) -> Self::Output { self }
      }
      fn main() {
        let a = V { x: 1 };
        let c = a << true;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("leaves primitive arithmetic, bitwise, and shift unaffected", (): void => {
    const result = diagnoseWithPrelude(`
      fn main() {
        let a = 1 + 2;
        let b = 3 - 1;
        let c = 2 * 3;
        let d = 7 / 2;
        let e = 7 % 2;
        let f = 1 & 2;
        let g = 1 | 2;
        let h = 1 ^ 2;
        let i = 1 << 2;
        let j = 8 >> 2;
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});
