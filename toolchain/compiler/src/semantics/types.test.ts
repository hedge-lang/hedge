import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { mainLetType, diagnose } from "../testing/analysis.js";

describe("reference types", (): void => {
  it("type-checks a function returning its own reference-typed parameter with no diagnostics, since the body never uses a &/* operator", (): void => {
    const result = diagnose("fn first(s: &str) -> &str { s }");
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks a signature with fully explicit lifetime annotations with no diagnostics", (): void => {
    const result = diagnose(
      "fn longest<'a>(a: &'a str, b: &'a str) -> &'a str { a }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a mutability mismatch between a &i32 parameter and a &mut i32 return type", (): void => {
    const result = diagnose("fn f(x: &'a i32) -> &'a mut i32 { x }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("return type mismatch");
    expect(messageOf(result.diagnostics[0])).toContain("&mut i32");
    expect(messageOf(result.diagnostics[0])).toContain("&i32");
  });

  it("rejects a referent-type mismatch between a &i32 parameter and a &str return type", (): void => {
    const result = diagnose("fn f(x: &'a i32) -> &'a str { x }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("return type mismatch");
  });

  it("accepts a & expression operator borrowing a bare local, with no diagnostics", (): void => {
    const result = diagnose("fn f(x: i32) { let r = &x; print(r); }");
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator borrowing a field place, with no diagnostics", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(mut foo: Foo) { let r = &mut foo.value; print(r); }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator borrowing a nested field chain, with no diagnostics", (): void => {
    const result = diagnose(
      `struct Inner { v: i32 }
       struct Outer { inner: Inner }
       fn f(mut o: Outer) { let r = &mut o.inner.v; print(r); }`,
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator borrowing an index place, with no diagnostics", (): void => {
    const result = diagnose(
      "fn f(mut x: [i32; 3]) { let r = &mut x[0]; print(r); }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator reborrowing a dereferenced place, with no diagnostics", (): void => {
    const result = diagnose(
      "fn f(r: &'a mut i32) { let rr = &mut *r; print(rr); }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut expression operator borrowing a field reached through a dereference, with no diagnostics", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(r: &'a mut Foo) { let rr = &mut (*r).value; print(rr); }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a &mut expression operator borrowing an absolute path, since it isn't a bare local", (): void => {
    const result = diagnose(
      "fn f() { let mut x = 1; let r = &mut ::x; print(r); }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "only a local binding, a parameter, or a field, index, or dereference of one can be borrowed directly",
    );
  });

  it("rejects a &mut expression operator borrowing a non-place expression, without misnaming it as a field or index place", (): void => {
    const result = diagnose(
      "fn f() { let mut x = 1; let r = &mut (x + 1); print(r); }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "only a local binding, a parameter, or a field, index, or dereference of one can be borrowed directly",
    );
    expect(messageOf(result.diagnostics[0])).not.toContain(
      "field or index place",
    );
  });

  it("type-checks *x as the referent type of a &i32 parameter, with no diagnostics", (): void => {
    const result = diagnose("fn f(x: &'a i32) -> i32 { *x }");
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts assignment through a &mut i32 parameter, with no diagnostics", (): void => {
    const result = diagnose("fn f(x: &'a mut i32) { *x = 1; }");
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects assignment through a shared &i32 parameter", (): void => {
    const result = diagnose("fn f(x: &'a i32) { *x = 1; }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a shared reference",
    );
  });

  it("rejects dereferencing a non-reference type", (): void => {
    const result = diagnose("fn f(x: i32) { *x; }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot dereference a non-reference type",
    );
  });

  it("does not cascade a second dereference diagnostic for an unresolved operand", (): void => {
    const result = diagnose("fn f() { *missing; }");
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("missing");
  });

  it("resolves a field read through a shared reference to the referent struct's field type", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(r: &Foo) -> i32 { r.value }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("resolves a field read through a mutable reference to the referent struct's field type", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(r: &mut Foo) -> i32 { r.value }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts field assignment through a &mut reference even though the reference binding itself isn't `let mut`", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(mut foo: Foo) { let r = &mut foo; r.value = 2; }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects field assignment through a shared reference even when the reference binding itself is `let mut`", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(foo: Foo) { let mut r = &foo; r.value = 1; }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a shared reference",
    );
  });

  it("rejects field assignment through a parenthesized dereference of a shared reference", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(foo: Foo) { let r = &foo; (*r).value = 1; }",
    );
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a shared reference",
    );
  });

  it("accepts field assignment through a parenthesized dereference of a mutable reference", (): void => {
    const result = diagnose(
      "struct Foo { value: i32 } fn f(mut foo: Foo) { let r = &mut foo; (*r).value = 1; }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts writing through a struct field that itself holds a &mut reference, regardless of the containing binding's own mutability", (): void => {
    const result = diagnose(`
      struct Bar { value: i32 }
      struct Foo<'a> { b: &'a mut Bar }
      fn f(foo: Foo) { foo.b.value = 2; }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects writing through a struct field that holds a shared & reference, even when the containing binding is mut", (): void => {
    const result = diagnose(`
      struct Bar { value: i32 }
      struct Foo<'a> { b: &'a Bar }
      fn f(mut foo: Foo) { foo.b.value = 2; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "cannot assign through a shared reference",
    );
  });
});

describe("array types", (): void => {
  it("type-checks a [i32; 3] annotation against a matching array literal", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an array literal whose element count does not match the declared length", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("type mismatch");
  });

  it("rejects an array literal whose element type does not match the declared element type", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, true];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("infers [i32; 3] from an array literal with no explicit annotation", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [1, 2, 3];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks the repeat-form array literal [0; 5]", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [0; 5];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a repeat-form array literal whose element type is not Copy", (): void => {
    // Unlike the list form (each element is its own expression), a repeat
    // form's single value expression is evaluated once and its result
    // reused for every slot - codegen lowers this to `.fill(value)`, which
    // would put the exact same JS object reference in every element rather
    // than a distinct value per slot. Matches Rust's own rule that `[expr; N]`
    // requires `expr: Copy` (a struct-typed const isn't in this ticket's
    // const-eval scope, so still hits this check the same as any other
    // non-Copy value).
    const result = diagnose(`
      struct Boxed { value: i32 }
      fn main() {
        let arr = [Boxed { value: 1 }; 3];
        print(arr[0].value);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("Copy");
  });

  it("rejects a repeat-form count that is a runtime variable, not a compile-time constant", (): void => {
    const result = diagnose(`
      fn main() {
        let n = 5;
        let arr = [0; n];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    // `n` is a real, declared local shadowing nothing - `resolveConstRef`'s
    // shadow check (see `types/validate.ts`) resolves it to an ordinary binding
    // and reports the generic "not a constant expression" message, which
    // never actually names `n`. Assert the real message text, not a
    // substring that happens to match by coincidence (a prior version of
    // this assertion checked for the literal character "n", which passes
    // against "consta**n**t" regardless of what the diagnostic says).
    expect(messageOf(result.diagnostics[0])).toBe(
      "array length must be a compile-time constant expression",
    );
  });

  it("rejects a repeat-form count larger than the maximum array length", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [1; 99999999999999999999999999];
        print(arr[0]);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("exceeds the maximum");
  });

  it("rejects an array type annotation whose length exceeds the maximum", (): void => {
    // Uses a function parameter's type, not a `let` annotation, so the only
    // diagnostic in play is the length check itself - a `let` annotation
    // this invalid would independently trigger a second, pre-existing
    // "type mismatch" diagnostic against its initializer (unrelated to this
    // check), the same cascade an unresolved struct-name annotation already
    // produces today.
    const result = diagnose(`
      fn f(arr: [i32; 99999999999999999999999999]) { print(arr); }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("exceeds the maximum");
  });

  describe("const-length arrays", (): void => {
    it("resolves a [T; N] array type whose length is a const", (): void => {
      const result = diagnose(`
        const N: usize = 3;
        fn main() {
          let arr: [i32; N] = [1, 2, 3];
          print(arr);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a [value; N] repeat-form array whose count is a const", (): void => {
      const result = diagnose(`
        const N: usize = 3;
        fn main() {
          let arr = [0; N];
          print(arr);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("resolves a const array length that is itself a const arithmetic expression", (): void => {
      const result = diagnose(`
        const N: usize = 1 + 2;
        fn main() {
          let arr: [i32; N] = [1, 2, 3];
          print(arr);
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a zero-length const array", (): void => {
      const result = diagnose(`
        const N: usize = 0;
        fn f(arr: [i32; N]) { print(arr); }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a const array length that references a const of a non-integer type", (): void => {
      const result = diagnose(`
        const N: bool = true;
        fn f(arr: [i32; N]) { print(arr); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain("integer");
    });

    it("rejects a negative const array length", (): void => {
      const result = diagnose(`
        const N: i32 = -1;
        fn f(arr: [i32; N]) { print(arr); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain("negative");
    });

    it("rejects a [T; N] array length referencing an undeclared name", (): void => {
      const result = diagnose(`
        fn f(arr: [i32; MISSING]) { print(arr); }
      `);
      expect(result.diagnostics).toHaveLength(1);
      assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
      expect(messageOf(result.diagnostics[0])).toContain("MISSING");
    });
  });

  it("rejects list-literal elements that do not all share the same type", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [1, true, "x"];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain(
      "array elements must all have the same type",
    );
  });

  it("rejects an empty array literal with no explicit annotation, since the element type can't be inferred", (): void => {
    const result = diagnose(`
      fn main() {
        let arr = [];
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("infer");
  });

  it("accepts an empty array literal with an explicit [i32; 0] annotation", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 0] = [];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks indexing an array with a literal in-range index", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x: i32 = arr[0];
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks indexing an array with a usize-typed variable index", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let i: usize = 1;
        let x: i32 = arr[i];
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a non-integer array index", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x = arr[true];
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("usize");
  });

  it("rejects an i32-typed variable index, since indices must specifically be usize, not just any integer type", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let i: i32 = 1;
        let x = arr[i];
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("usize");
  });

  it("rejects indexing a non-array type", (): void => {
    const result = diagnose(`
      fn main() {
        let x: i32 = 1;
        let y = x[0];
        print(y);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("cannot index");
  });

  it("accepts a literal index equal to the last valid position (length - 1)", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x: i32 = arr[2];
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a literal index one past the end (length) as a compile-time out-of-bounds error", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x: i32 = arr[3];
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("out of bounds");
  });

  it("rejects a literal negative index as a compile-time error", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        let x: i32 = arr[-1];
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("type-checks binding an array's own value to a second let, regardless of move-checking (a separate pass)", (): void => {
    const result = diagnose(`
      fn main() {
        let a: [i32; 3] = [1, 2, 3];
        let b = a;
        print(b);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks a non-Copy struct element type inferred from an array literal", (): void => {
    const result = diagnose(`
      struct Boxed { value: i32 }
      fn main() {
        let arr = [Boxed { value: 1 }, Boxed { value: 2 }];
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("type-checks a non-Copy struct element type in an explicit array type annotation", (): void => {
    const result = diagnose(`
      struct Boxed { value: i32 }
      fn f(arr: [Boxed; 2]) { print(arr); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts writing through an index on a mut array binding", (): void => {
    const result = diagnose(`
      fn main() {
        let mut arr: [i32; 3] = [1, 2, 3];
        arr[0] = 99;
        print(arr);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects writing through an index on a non-mut array binding", (): void => {
    const result = diagnose(`
      fn main() {
        let arr: [i32; 3] = [1, 2, 3];
        arr[0] = 99;
        print(arr);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toContain("immutable");
  });
});

describe("expected-type threading into a let initializer / trailing expression", (): void => {
  it("coerces each element of an array literal to a declared non-default element type", (): void => {
    const result = diagnose(`
      fn main() {
        let xs: [i64; 3] = [1, 2, 3];
        print(xs);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "xs")).toEqual({
      kind: "ArrayType",
      elementType: { kind: "PrimitiveI64Type" },
      length: 3,
    });
  });

  it("coerces each branch of an `if` expression to the declared binding type", (): void => {
    const result = diagnose(`
      fn main() {
        let cond = true;
        let x: i64 = if cond { 1 } else { 2 };
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI64Type" });
  });

  it("coerces each arm of a `match` expression to the declared binding type", (): void => {
    const result = diagnose(`
      fn main() {
        let n = 0;
        let x: i64 = match n { 0 => 1, _ => 2 };
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI64Type" });
  });

  it("threads the expectation through a nested array literal", (): void => {
    const result = diagnose(`
      fn main() {
        let xs: [[i64; 2]; 2] = [[1, 2], [3, 4]];
        print(xs);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "xs")).toEqual({
      kind: "ArrayType",
      elementType: {
        kind: "ArrayType",
        elementType: { kind: "PrimitiveI64Type" },
        length: 2,
      },
      length: 2,
    });
  });

  it("threads the expectation through an `else if` chain", (): void => {
    const result = diagnose(`
      fn main() {
        let a = true;
        let b = false;
        let x: i64 = if a { 1 } else if b { 2 } else { 3 };
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI64Type" });
  });

  it("threads the declared return type through a trailing `if` expression", (): void => {
    const result = diagnose(`
      fn pick(c: bool) -> i64 { if c { 1 } else { 2 } }
      fn main() { print(pick(true)); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("threads the expectation through a bare block whose trailing is an `if`", (): void => {
    const result = diagnose(`
      fn main() {
        let c = true;
        let x: i64 = { if c { 1 } else { 2 } };
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(mainLetType(result, "x")).toEqual({ kind: "PrimitiveI64Type" });
  });

  it("reports one mismatch on the offending `if` branch, without cascading", (): void => {
    const result = diagnose(`
      fn main() {
        let c = true;
        let x: i64 = if c { 1 } else { true };
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("reports one mismatch on the offending array element, without cascading", (): void => {
    const result = diagnose(`
      fn main() {
        let xs: [i64; 2] = [1, true];
        print(xs);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("names the declared element type and the offending element when an annotated array element does not fit", (): void => {
    const result = diagnose(`
      fn main() {
        let xs: [i64; 2] = [1, true];
        print(xs);
      }
    `);
    assert(result.diagnostics[0] !== undefined, "Expected a diagnostic");
    expect(messageOf(result.diagnostics[0])).toBe(
      "array element type mismatch: expected `i64`, found `bool`",
    );
  });

  it("reports one mismatch on the offending `match` arm, without cascading", (): void => {
    const result = diagnose(`
      fn main() {
        let n = 0;
        let x: i64 = match n { 0 => 1, _ => "s" };
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("still requires the branches of an unannotated `if` to agree with each other", (): void => {
    const result = diagnose(`
      fn main() {
        let c = true;
        let x = if c { 1i32 } else { 2i64 };
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("rejects an `if` with no `else` against a non-unit binding type", (): void => {
    const result = diagnose(`
      fn main() {
        let a = true;
        let b = false;
        let x: i64 = if a { 1 } else if b { 2 };
        print(x);
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain(
      "expected `i64`, found `()`",
    );
  });
});

describe("&mut borrow of a binding not declared mut", (): void => {
  const notMut = (name: string): string =>
    `Cannot borrow "${name}" as &mut because it is not declared mut.`;
  const messages = (source: string): string[] =>
    diagnose(source).diagnostics.map((d) => messageOf(d));

  it("rejects a let initializer borrowing a non-mut binding exactly once", (): void => {
    expect(
      messages('fn main() { let x = "a"; let r = &mut x; print(r); }'),
    ).toEqual([notMut("x")]);
  });

  it("tags the rejection with the HEDGE-BORROW-CHECK-002 code", (): void => {
    const codes = diagnose(
      'fn main() { let x = "a"; let r = &mut x; print(r); }',
    ).diagnostics.map((d) => d.code);
    expect(codes).toEqual(["HEDGE-BORROW-CHECK-002"]);
  });

  it("rejects a &mut borrow of a static", (): void => {
    expect(
      messages(
        "static LIMIT: i32 = 3; fn main() { let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([notMut("LIMIT")]);
  });

  it("rejects a &mut borrow of a const", (): void => {
    expect(
      messages(
        "const LIMIT: i32 = 3; fn main() { let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([notMut("LIMIT")]);
  });

  it("rejects a &mut borrow of a field of a static struct", (): void => {
    expect(
      messages(
        "struct P { x: i32 } static ORIGIN: P = P { x: 0 }; fn main() { let r = &mut ORIGIN.x; print(r); }",
      ),
    ).toEqual([notMut("ORIGIN")]);
  });

  it("accepts a &mut borrow of a mut local that shadows a static", (): void => {
    expect(
      messages(
        "static LIMIT: i32 = 3; fn main() { let mut LIMIT = 4; let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([]);
  });

  it("accepts a &mut borrow of a mut local that shadows a const", (): void => {
    expect(
      messages(
        "const LIMIT: i32 = 3; fn main() { let mut LIMIT = 4; let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([]);
  });

  it("accepts a &mut borrow of a mut local that shadows a const declared in the same block", (): void => {
    expect(
      messages(
        "fn main() { const LIMIT: i32 = 3; let mut LIMIT = 4; let r = &mut LIMIT; print(r); }",
      ),
    ).toEqual([]);
  });

  it("rejects a &mut borrow of a const declared in the same block as an unrelated let", (): void => {
    expect(
      messages(
        "fn main() { const LIMIT: i32 = 3; let other = 4; let r = &mut LIMIT; print(r); print(other); }",
      ),
    ).toEqual([notMut("LIMIT")]);
  });

  it("rejects a borrow of an immutable function parameter", (): void => {
    expect(messages("fn f(x: str) { let r = &mut x; print(r); }")).toEqual([
      notMut("x"),
    ]);
  });

  it("rejects a borrow passed directly as a call argument", (): void => {
    expect(
      messages(`
        fn poke(b: &mut i32) {}
        fn main() { let x = 1; poke(&mut x); }
      `),
    ).toEqual([notMut("x")]);
  });

  it("rejects a borrow used as a match scrutinee", (): void => {
    expect(
      messages(`
        enum Shape { Solid(i32), Empty }
        fn main() {
          let x = Shape::Solid(1);
          match &mut x { Shape::Solid(b) => {}, Shape::Empty => {} }
        }
      `),
    ).toEqual([notMut("x")]);
  });

  it("rejects a borrow of a field projection of a non-mut binding", (): void => {
    expect(
      messages(`
        struct P { a: i32 }
        fn poke(b: &mut i32) {}
        fn main() { let p = P { a: 1 }; poke(&mut p.a); }
      `),
    ).toEqual([notMut("p")]);
  });

  it("rejects a borrow inside a nested if branch", (): void => {
    expect(
      messages(`
        fn poke(b: &mut i32) {}
        fn main() { let x = 1; if true { poke(&mut x); } }
      `),
    ).toEqual([notMut("x")]);
  });

  it("resolves mutability against the binding in scope, not a same-named one elsewhere", (): void => {
    expect(
      messages(`
        fn poke(b: &mut i32) {}
        fn main() {
          if true { let mut x = 1; poke(&mut x); }
          if true { let x = 2; poke(&mut x); }
        }
      `),
    ).toEqual([notMut("x")]);
  });

  it("accepts a borrow of a mut binding, a mut parameter and a mut match scrutinee", (): void => {
    expect(
      messages(`
        enum Shape { Solid(i32), Empty }
        fn poke(b: &mut i32) {}
        fn f(mut y: i32) { poke(&mut y); }
        fn main() {
          let mut x = 1;
          poke(&mut x);
          let mut s = Shape::Solid(1);
          match &mut s { Shape::Solid(b) => {}, Shape::Empty => {} }
        }
      `),
    ).toEqual([]);
  });

  it("accepts a reborrow through an immutable binding that holds a mutable reference", (): void => {
    expect(
      messages(`
        struct P { a: i32 }
        fn poke(b: &mut i32) {}
        fn f(p: &mut P) { poke(&mut p.a); let q = &mut *p; }
        fn main() {}
      `),
    ).toEqual([]);
  });

  it("leaves a borrow through a shared reference to the borrow checker", (): void => {
    expect(
      messages(`
        struct P { a: i32 }
        fn poke(b: &mut i32) {}
        fn f(p: &P) { poke(&mut p.a); }
        fn main() {}
      `),
    ).toEqual([]);
  });

  it("still accepts a shared borrow of a non-mut binding", (): void => {
    expect(
      messages(`
        fn peek(b: &i32) {}
        fn main() { let x = 1; peek(&x); let r = &x; print(r); }
      `),
    ).toEqual([]);
  });
});

describe("a field read on a struct whose block has closed", (): void => {
  const value = "let p = { struct Q { n: i32 } Q { n: 1 } };";

  it.each([
    { outer: "no outer struct", items: "" },
    {
      outer: "an outer struct of the same name",
      items: "struct Q { s: str } ",
    },
  ])("rejects the wrong annotation with $outer in scope", ({ items }): void => {
    const result = diagnose(`${items}fn main() { ${value} let s: str = p.n; }`);
    expect(
      result.diagnostics
        .filter((each) => each.severity === "error")
        .map((each) => messageOf(each)),
    ).toEqual([
      "type mismatch: explicit annotation does not match initializer type",
    ]);
  });
});
