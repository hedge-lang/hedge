import { describe, expect, it } from "vitest";

import { assert } from "../assert.js";
import { type Diagnostic, messageOf } from "../diagnostics/index.js";
import { tokenize } from "../lexer/lexer.js";
import { isSome } from "../option.js";
import { parse } from "../parser/parser.js";
import { analyze } from "../semantics/analyzer.js";
import { checkBorrows } from "./borrowck.js";

/**
 * Unlike `testing/analyze-source.js`'s `analyzeSource`, this does not assert
 * zero analysis errors - `checkBorrows` only needs the `Semantics.Program`'s
 * places to be resolvable, so its own returned diagnostics are meaningful
 * regardless of whatever else `analyze` did or didn't flag on the same
 * fixture.
 */
function check(source: string): readonly Diagnostic[] {
  const { tokens } = tokenize(source);
  const { program, diagnostics } = parse(tokens);
  assert(isSome(program), messageOf(diagnostics[0], "Parse failed"));
  const analysis = analyze(program.value, tokens);
  return checkBorrows(analysis.program, tokens, analysis.facts.bindings);
}

interface ConflictSide {
  readonly borrow: "&" | "&mut";
  /** Where the borrow's reported token starts, found by searching the source. */
  readonly at: string;
  readonly occurrence?: "last";
}

interface ExpectedConflict {
  readonly place: string;
  readonly first: ConflictSide;
  readonly second: ConflictSide;
}

interface OverlapRow {
  readonly name: string;
  readonly body: string;
  readonly conflicts: readonly ExpectedConflict[];
}

function offsetOfSide(source: string, side: ConflictSide): number {
  const offset =
    side.occurrence === "last"
      ? source.lastIndexOf(side.at)
      : source.indexOf(side.at);
  assert(offset >= 0, `"${side.at}" is not in the source`);
  return offset;
}

function conflictMessage(source: string, conflict: ExpectedConflict): string {
  const { place, first, second } = conflict;
  return `Conflicting borrows of "${place}": ${first.borrow} at offset ${String(offsetOfSide(source, first))} and ${second.borrow} at offset ${String(offsetOfSide(source, second))} are both live.`;
}

describe("borrow checker", (): void => {
  it("accepts a single live mutable borrow", (): void => {
    const diagnostics = check(
      'fn main() { let mut x = "a"; let r = &mut x; print(r); }',
    );
    expect(diagnostics).toEqual([]);
  });

  it("counts a use through a dereference for borrow-exclusivity tracking", (): void => {
    const diagnostics = check(
      'fn main() { let mut x = "a"; let r = &mut x; print(*r); }',
    );
    expect(diagnostics).toEqual([]);
  });

  it("accepts many shared borrows at once", (): void => {
    const diagnostics = check(
      'fn main() { let x = "a"; let r1 = &x; let r2 = &x; print(r1); print(r2); }',
    );
    expect(diagnostics).toEqual([]);
  });

  it("rejects two overlapping mutable borrows", (): void => {
    const diagnostics = check(
      'fn main() { let mut x = "a"; let r1 = &mut x; let r2 = &mut x; print(r1); print(r2); }',
    );
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("still detects a conflicting borrow when one borrow's only use is inside a match arm", (): void => {
    const diagnostics = check(
      'fn main() { let mut x = "a"; let r1 = &mut x; let r2 = &mut x; match true { _ => print(r1) }; print(r2); }',
    );
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  describe("last use nested inside a container expression", (): void => {
    it("still detects a conflicting borrow when one borrow's only use is inside a tuple literal", (): void => {
      const diagnostics = check(
        "fn main() { let mut x = 1; let r1 = &mut x; let r2 = &mut x; let t = (r1, 2); print(t); print(r2); }",
      );
      expect(diagnostics).toHaveLength(1);
      expect(messageOf(diagnostics[0])).toBe(
        'Conflicting borrows of "x": &mut at offset 36 and &mut at offset 53 are both live.',
      );
    });

    it("still detects a conflicting borrow when one borrow's only use is inside an array literal", (): void => {
      const diagnostics = check(
        "fn main() { let mut x = 1; let r1 = &mut x; let r2 = &mut x; let arr = [r1]; print(arr); print(r2); }",
      );
      expect(diagnostics).toHaveLength(1);
      expect(messageOf(diagnostics[0])).toBe(
        'Conflicting borrows of "x": &mut at offset 36 and &mut at offset 53 are both live.',
      );
    });

    it("still detects a conflicting borrow when one borrow's only use is a range endpoint", (): void => {
      const diagnostics = check(
        "fn main() { let mut x = 1; let r1 = &mut x; let r2 = &mut x; let range = r1..5; print(range); print(r2); }",
      );
      expect(diagnostics).toHaveLength(1);
      expect(messageOf(diagnostics[0])).toBe(
        'Conflicting borrows of "x": &mut at offset 36 and &mut at offset 53 are both live.',
      );
    });

    it("still detects a conflicting borrow when one borrow's only use is a struct literal's field value", (): void => {
      const diagnostics = check(
        "struct Wrapper { inner: i32 } fn main() { let mut x = 1; let r1 = &mut x; let r2 = &mut x; let w = Wrapper { inner: r1 }; print(w); print(r2); }",
      );
      expect(diagnostics).toHaveLength(1);
      expect(messageOf(diagnostics[0])).toBe(
        'Conflicting borrows of "x": &mut at offset 66 and &mut at offset 83 are both live.',
      );
    });

    it("still detects a conflicting borrow when one borrow's only use is a method call's receiver", (): void => {
      const diagnostics = check(
        "fn main() { let mut x = 1; let r1 = &mut x; let r2 = &mut x; let result = r1.foo(); print(result); print(r2); }",
      );
      expect(diagnostics).toHaveLength(1);
      expect(messageOf(diagnostics[0])).toBe(
        'Conflicting borrows of "x": &mut at offset 36 and &mut at offset 53 are both live.',
      );
    });
  });

  it("tags a conflicting-borrows diagnostic with the HEDGE-BORROW-CHECK-001 code and names the first borrow's span as a related span", (): void => {
    const source =
      'fn main() { let mut x = "a"; let r1 = &mut x; let r2 = &mut x; print(r1); print(r2); }';
    const diagnostics = check(source);
    expect(diagnostics).toHaveLength(1);
    const diagnostic = diagnostics[0];
    assert(diagnostic !== undefined, "Expected diagnostic");
    expect(diagnostic.code).toBe("HEDGE-BORROW-CHECK-001");
    expect(diagnostic.relatedSpans).toHaveLength(1);
    const firstBorrowOffset = source.indexOf("&mut x", source.indexOf("r1"));
    const relatedSpan = diagnostic.relatedSpans[0];
    assert(relatedSpan !== undefined, "Expected related span");
    expect(relatedSpan.span.start).toBe(firstBorrowOffset);
  });

  it("rejects an overlapping mutable and shared borrow of the same base", (): void => {
    const diagnostics = check(
      'fn main() { let mut x = "a"; let rw = &mut x; let r = &x; print(rw); print(r); }',
    );
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("names both borrow sites' own offsets in a conflicting-borrows diagnostic", (): void => {
    const diagnostics = check(
      'fn main() { let mut x = "a"; let r1 = &mut x; let r2 = &mut x; print(r1); print(r2); }',
    );
    expect(diagnostics).toHaveLength(1);
    const offsetMentions =
      messageOf(diagnostics[0]).match(/at offset \d+/g) ?? [];
    expect(offsetMentions).toHaveLength(2);
    expect(offsetMentions[0]).not.toEqual(offsetMentions[1]);
  });

  it("accepts sequential mutable borrows (non-lexical, last-use)", (): void => {
    const diagnostics = check(
      'fn main() { let mut x = "a"; let r1 = &mut x; print(r1); let r2 = &mut x; print(r2); }',
    );
    expect(diagnostics).toEqual([]);
  });

  it("accepts &mut borrow of a mutable function parameter", (): void => {
    const diagnostics = check(
      "fn f(mut x: string) { let r = &mut x; print(r); }",
    );
    expect(diagnostics).toEqual([]);
  });

  it("does not crash on a wildcard let binding or parameter", (): void => {
    const diagnostics = check(
      'fn f(_: i32, mut x: string) { let _ = "a"; let r = &mut x; print(r); }',
    );
    expect(diagnostics).toEqual([]);
  });

  it("accepts a mutable borrow of a mutable binding declared inside an if branch", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut x = "a";
        if true {
          let r = &mut x;
          print(r);
        }
        let done = true;
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts two mutable borrows of the same base declared in sibling branches", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut x = "a";
        if true {
          let r1 = &mut x;
          print(r1);
        }
        if true {
          let r2 = &mut x;
          print(r2);
        }
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a borrow taken inside a branch while an outer borrow is still live going into that branch", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut x = "a";
        let r1 = &mut x;
        if true {
          let r2 = &mut x;
          print(r2);
        }
        print(r1);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("accepts a borrow taken inside a branch after an outer borrow's last use ends before the fork", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut x = "a";
        let r1 = &mut x;
        print(r1);
        if true {
          let r2 = &mut x;
          print(r2);
        }
        let done = true;
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts a borrow taken in a join block after a borrow live into that block has its own last use earlier in the same join block", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut x = "a";
        let r1 = &mut x;
        if true {
          print("branch");
        }
        print(r1);
        let r2 = &mut x;
        print(r2);
      }
    `);
    expect(diagnostics).toEqual([]);
  });
});

describe("place-projection borrows", (): void => {
  it("rejects two overlapping mutable borrows of the same struct field", (): void => {
    const diagnostics = check(`
      struct Point { x: i32, y: i32 }
      fn main() {
        let mut p = Point { x: 0, y: 0 };
        let a = &mut p.x;
        let b = &mut p.x;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("accepts two mutable borrows of distinct struct fields", (): void => {
    const diagnostics = check(`
      struct Point { x: i32, y: i32 }
      fn main() {
        let mut p = Point { x: 0, y: 0 };
        let a = &mut p.x;
        let b = &mut p.y;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts any number of shared borrows of the same struct field", (): void => {
    const diagnostics = check(`
      struct Point { x: i32, y: i32 }
      fn main() {
        let p = Point { x: 0, y: 0 };
        let a = &p.x;
        let b = &p.x;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a shared borrow of a struct overlapping a mutable borrow of one of its fields", (): void => {
    const diagnostics = check(`
      struct Point { x: i32, y: i32 }
      fn main() {
        let mut p = Point { x: 0, y: 0 };
        let a = &p;
        let b = &mut p.x;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("rejects a mutable borrow of a struct field overlapping a shared borrow of the whole struct, regardless of order", (): void => {
    const diagnostics = check(`
      struct Point { x: i32, y: i32 }
      fn main() {
        let mut p = Point { x: 0, y: 0 };
        let a = &mut p.x;
        let b = &p;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("rejects a mutable borrow of the whole struct overlapping a mutable borrow of one of its fields", (): void => {
    const diagnostics = check(`
      struct Point { x: i32, y: i32 }
      fn main() {
        let mut p = Point { x: 0, y: 0 };
        let a = &mut p;
        let b = &mut p.x;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("accepts two mutable borrows of distinct fields two levels deep in a nested struct chain", (): void => {
    const diagnostics = check(`
      struct Inner { b: i32, c: i32 }
      struct Outer { a: Inner }
      fn main() {
        let mut s = Outer { a: Inner { b: 0, c: 0 } };
        let x = &mut s.a.b;
        let y = &mut s.a.c;
        print(x);
        print(y);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two overlapping mutable borrows of the same field two levels deep in a nested struct chain", (): void => {
    const diagnostics = check(`
      struct Inner { b: i32 }
      struct Outer { a: Inner }
      fn main() {
        let mut s = Outer { a: Inner { b: 0 } };
        let x = &mut s.a.b;
        let y = &mut s.a.b;
        print(x);
        print(y);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
    expect(messageOf(diagnostics[0])).toContain("s.a.b");
  });

  it("rejects a mutable borrow of a nested field overlapping a mutable borrow of its own containing field", (): void => {
    const diagnostics = check(`
      struct Inner { b: i32 }
      struct Outer { a: Inner }
      fn main() {
        let mut s = Outer { a: Inner { b: 0 } };
        let x = &mut s.a;
        let y = &mut s.a.b;
        print(x);
        print(y);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("rejects two overlapping mutable borrows of the same place reached through a dereference, naming the full place path", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32) {
        let a = &mut *r;
        let b = &mut *r;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
    expect(messageOf(diagnostics[0])).toContain("*r");
  });

  it("rejects a shared borrow overlapping a mutable borrow of the same dereferenced place", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32) {
        let a = &*r;
        let b = &mut *r;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("rejects overlapping mutable borrows reached by dereferencing two bindings that alias the same reference value", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut x = 1;
        let r = &mut x;
        let s = r;
        let a = &mut *r;
        let b = &mut *s;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("rejects overlapping mutable borrows reached by dereferencing an alias of a &mut function parameter, not just a local borrow", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32) {
        let s = r;
        let a = &mut *r;
        let b = &mut *s;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("accepts sequential dereferenced borrows through aliased bindings when one alias's last use precedes the other's borrow", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut x = 1;
        let r = &mut x;
        let s = r;
        let a = &mut *r;
        print(a);
        let b = &mut *s;
        print(b);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects taking &mut through a dereference of a shared reference, naming the reference that blocks it", (): void => {
    const diagnostics = check(`
      fn f(r: &i32) {
        let a = &mut *r;
        print(a);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("cannot borrow");
    expect(messageOf(diagnostics[0])).toContain("*r");
    expect(messageOf(diagnostics[0])).toContain("r");
  });

  it("tags a &mut-through-a-shared-reference diagnostic with the same HEDGE-BORROW-CHECK-002 code as the not-declared-mut case", (): void => {
    const diagnostics = check(`
      fn f(r: &i32) {
        let a = &mut *r;
        print(a);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("HEDGE-BORROW-CHECK-002");
  });

  it("describes the blocking reference as shared, not as an active borrow, since no borrow bookkeeping is involved in this check", (): void => {
    const diagnostics = check(`
      fn f(r: &i32) {
        let a = &mut *r;
        print(a);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    assert(diagnostics[0] !== undefined, "Expected diagnostic");
    expect(messageOf(diagnostics[0])).toContain("shared reference");
    expect(messageOf(diagnostics[0])).not.toContain("borrowed as immutable");
  });

  it("accepts taking &mut through a dereference of a mutable reference (a reborrow)", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32) {
        let a = &mut *r;
        print(a);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects &mut through a shared reference reached deeper in a field chain, not just a bare dereference", (): void => {
    const diagnostics = check(`
      struct Foo { value: i32 }
      fn f(r: &Foo) {
        let a = &mut (*r).value;
        print(a);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("cannot borrow");
  });

  it("accepts a shared borrow of a field reached through a dereference of a shared reference", (): void => {
    const diagnostics = check(`
      struct Foo { value: i32 }
      fn f(r: &Foo) {
        let a = &(*r).value;
        print(a);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("does not require the reference-holding local itself to be declared mut, since write capability comes from the reference's own type", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut x = 1;
        let r = &mut x;
        let a = &mut *r;
        print(a);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two overlapping mutable borrows of the same dynamic index, since dynamic indices are never provably distinct", (): void => {
    const diagnostics = check(`
      fn f(mut arr: [i32; 3]) {
        let a = &mut arr[0];
        let b = &mut arr[0];
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("rejects two overlapping mutable borrows of statically distinct dynamic indices, since indices are never provably distinct", (): void => {
    const diagnostics = check(`
      fn f(mut arr: [i32; 3]) {
        let a = &mut arr[0];
        let b = &mut arr[1];
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("accepts any number of shared borrows of the same dynamic index", (): void => {
    const diagnostics = check(`
      fn f(mut arr: [i32; 3]) {
        let a = &arr[0];
        let b = &arr[0];
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects overlapping mutable borrows of the same field reached through a dynamic index, since the shared Index prefix always overlaps regardless of further divergence", (): void => {
    const diagnostics = check(`
      struct Elem { field: i32 }
      fn f(mut arr: [Elem; 2]) {
        let a = &mut arr[0].field;
        let b = &mut arr[1].field;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("rejects overlapping mutable borrows of a struct's array field at statically distinct indices, mixing field-then-index projections", (): void => {
    // Opposite mixing order from the test above (Index-then-Field,
    // `arr[0].field`): this is Field-then-Index (`s.arr[0]`). Distinct
    // indices (0 vs 1) prove the shared Field prefix overlaps regardless of
    // the index divergence that follows, mirroring that test's own rigor.
    const diagnostics = check(`
      struct Holder { arr: [i32; 3] }
      fn f(mut s: Holder) {
        let a = &mut s.arr[0];
        let b = &mut s.arr[1];
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });
});

describe("pattern-derived &/&mut sub-bindings", (): void => {
  it("rejects a let-destructuring &mut sub-binding of a scrutinee not declared mut", (): void => {
    const diagnostics = check(`
      enum Wrapper { Only(i32) }
      fn main() {
        let w = Wrapper::Only(1);
        let Wrapper::Only(&mut x) = w;
        print(x);
      }
    `);
    expect(diagnostics.map((d) => messageOf(d))).toEqual([
      'Cannot borrow "w" as &mut because it is not declared mut.',
    ]);
  });

  it("rejects a mut-marked let-destructuring &mut sub-binding of an owner not declared mut", (): void => {
    const diagnostics = check(`
      enum Wrapper { Only(i32) }
      fn main() {
        let w = Wrapper::Only(1);
        let mut Wrapper::Only(&mut x) = w;
        print(x);
      }
    `);
    expect(diagnostics.map((d) => messageOf(d))).toEqual([
      'Cannot borrow "w" as &mut because it is not declared mut.',
    ]);
  });

  it("accepts a mut-marked let-destructuring &mut sub-binding of a mut owner", (): void => {
    const diagnostics = check(`
      enum Wrapper { Only(i32) }
      fn main() {
        let mut w = Wrapper::Only(1);
        let mut Wrapper::Only(&mut x) = w;
        print(x);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a let-destructuring &mut sub-binding overlapping a later plain &mut borrow of the same scrutinee", (): void => {
    const diagnostics = check(`
      enum Wrapper { Only(i32) }
      fn main() {
        let mut w = Wrapper::Only(1);
        let Wrapper::Only(&mut x) = w;
        let r = &mut w;
        print(x);
        print(r);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("rejects an if-let &mut sub-binding overlapping a later plain &mut borrow of the same scrutinee", (): void => {
    const diagnostics = check(`
      enum Wrapper { Only(i32) }
      fn main() {
        let mut w = Wrapper::Only(1);
        if let Wrapper::Only(&mut x) = w {
          let r = &mut w;
          print(x);
          print(r);
        }
        let done = true;
        print(done);
      }
    `);
    expect(diagnostics).toHaveLength(1);
    expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
  });

  it("accepts a let-destructuring &mut sub-binding whose extent ends before a later plain &mut borrow of the same scrutinee", (): void => {
    const diagnostics = check(`
      enum Wrapper { Only(i32) }
      fn main() {
        let mut w = Wrapper::Only(1);
        let Wrapper::Only(&mut x) = w;
        print(x);
        let r = &mut w;
        print(r);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts two disjoint shared & sub-bindings of the same struct-variant scrutinee", (): void => {
    const diagnostics = check(`
      enum Wrapper { Pair { a: i32, b: i32 } }
      fn main() {
        let w = Wrapper::Pair { a: 1, b: 2 };
        let Wrapper::Pair { a: &a, b: &b } = w;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts a later &mut of a field no sub-binding of a &mut initializer holds", (): void => {
    const diagnostics = check(`
      struct Pair { a: i32, b: i32 }
      fn main() {
        let mut p = Pair { a: 1, b: 2 };
        let Pair { a: &x, b: _ } = &mut p;
        print(x);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts two sub-bindings of different tuple-struct positions of a &mut initializer", (): void => {
    const diagnostics = check(`
      struct Pair(i32, i32);
      fn main() {
        let mut p = Pair(1, 2);
        let Pair(a, b) = &mut p;
        print(a);
        print(b);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a later &mut of the whole tuple struct while a positional sub-binding is live", (): void => {
    const diagnostics = check(`
      struct Pair(i32, i32);
      fn main() {
        let mut p = Pair(1, 2);
        let Pair(a, _) = &mut p;
        let y = &mut p;
        print(a);
        print(y);
      }
    `);
    expect(diagnostics.length).toBeGreaterThan(0);
  });

  it("accepts destructuring a &mut parameter through a binding not declared mut", (): void => {
    const diagnostics = check(`
      enum W { Only(i32) }
      fn f(r: &mut W) {
        let W::Only(x) = r;
        print(x);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it.each([
    {
      name: "a variant payload",
      params: "r: &mut W",
      pattern: "let W::Only(&mut x) = r;",
      uses: "print(x);",
    },
    {
      name: "two struct fields",
      params: "r: &mut P",
      pattern: "let P { a: &mut x, b: &mut y } = r;",
      uses: "print(x); print(y);",
    },
    {
      name: "two array elements",
      params: "r: &mut [i32; 2]",
      pattern: "let [&mut x, &mut y] = r;",
      uses: "print(x); print(y);",
    },
  ])(
    "accepts a &mut sub-binding of a &mut parameter not declared mut ($name)",
    ({ params, pattern, uses }): void => {
      const diagnostics = check(`
        enum W { Only(i32) }
        struct P { a: i32, b: i32 }
        fn f(${params}) {
          ${pattern}
          ${uses}
        }
        fn main() {}
      `);
      expect(diagnostics).toEqual([]);
    },
  );

  it("accepts a &mut sub-binding of a local &mut reference not declared mut", (): void => {
    const diagnostics = check(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let r = &mut w;
        let W::Only(&mut x) = r;
        print(x);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it.each([
    {
      name: "a variant payload",
      param: "r: &W",
      pattern: "let W::Only(&mut x) = r;",
      place: "r.0",
    },
    {
      name: "a struct field",
      param: "r: &P",
      pattern: "let P { a: &mut x, b } = r;",
      place: "r.a",
    },
  ])(
    "rejects a &mut sub-binding through a shared reference parameter as behind a shared reference ($name)",
    ({ param, pattern, place }): void => {
      const diagnostics = check(`
        enum W { Only(i32) }
        struct P { a: i32, b: i32 }
        fn f(${param}) {
          ${pattern}
          print(x);
        }
        fn main() {}
      `);
      expect(diagnostics.map((d) => messageOf(d))).toEqual([
        `cannot borrow \`${place}\` as mutable because \`r\` is a shared reference.`,
      ]);
    },
  );

  it("rejects a later & of an array while a rest binding of a &mut initializer is live", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut a = [1, 2, 3];
        let [_, ..rest] = &mut a;
        let y = &a;
        print(rest);
        print(y);
      }
    `);
    expect(diagnostics.length).toBeGreaterThan(0);
  });

  it("accepts using several element bindings of one &mut array destructuring together", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut a = [1, 2];
        let [x, z] = &mut a;
        print(*x);
        print(*z);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts a new &mut of an array once its element bindings are dead", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut a = [1, 2];
        let [x, z] = &mut a;
        print(*x);
        print(*z);
        let y = &mut a;
        print(y);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts a reborrow through a binding destructured from a &mut parameter", (): void => {
    const diagnostics = check(`
      enum W { Only(i32) }
      fn f(r: &mut W) {
        let W::Only(x) = r;
        let y = &mut *x;
        print(y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts using one element binding while a reborrow through its sibling is live", (): void => {
    const diagnostics = check(`
      fn f(r: &mut [i32; 2]) {
        let [x, z] = r;
        let y = &mut *x;
        print(y);
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts using a destructured binding while a reborrow through a copy of it is live", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let c = a;
        let y = &mut *c;
        print(*y);
        print(*a);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two live reborrows of one field when one goes through a copy of the binding", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let c = a;
        let y = &mut *c;
        let z = &mut *a;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.a",
        first: { borrow: "&mut", at: "&mut *c" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
    ]);
  });

  it("rejects a plain &mut of a field a reborrow of a sub-binding destructured through another sub-binding holds", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      struct Q { p: P }
      fn f(r: &mut Q) {
        let Q { p } = r;
        let P { a, .. } = &mut *p;
        let y = &mut *a;
        let z = &mut r.p.a;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.p.a",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut r.p.a" },
      }),
    ]);
  });

  it("accepts a reborrow through a sub-binding destructured through another sub-binding while a disjoint field is borrowed", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      struct Q { p: P }
      fn f(r: &mut Q) {
        let Q { p } = r;
        let P { a, .. } = &mut *p;
        let y = &mut *a;
        let z = &mut r.p.b;
        print(*y);
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  const overlapRows: readonly OverlapRow[] = [
    {
      name: "a shared borrow taken before destructuring with explicit & sub-bindings",
      body: `
        let mut p = P { a: 1, b: 2 };
        let s = &p;
        let P { a: &x, b: &y } = &mut p;
        print(s);
        print(x);
        print(y);
      `,
      conflicts: [
        {
          place: "p",
          first: { borrow: "&", at: "&p;" },
          second: { borrow: "&mut", at: "&mut p;" },
        },
      ],
    },
    {
      name: "a plain &mut of a field an implicit sub-binding holds",
      body: `
        let mut p = P { a: 1, b: 2 };
        let P { a: &x, b } = &mut p;
        let y = &mut p.b;
        print(x);
        print(b);
        print(y);
      `,
      conflicts: [
        {
          place: "p.b",
          first: { borrow: "&mut", at: "b }" },
          second: { borrow: "&mut", at: "&mut p.b" },
        },
      ],
    },
    {
      name: "a plain &mut of a field a reborrow of a sub-binding holds",
      body: `
        let mut p = P { a: 1, b: 2 };
        let P { a, .. } = &mut p;
        let y = &mut *a;
        let z = &mut p.a;
        print(y);
        print(z);
      `,
      conflicts: [
        {
          place: "p.a",
          first: { borrow: "&mut", at: "&mut *a" },
          second: { borrow: "&mut", at: "&mut p.a" },
        },
      ],
    },
    {
      name: "a shared borrow of an array whose elements are bound",
      body: `
        let mut a = [1, 2];
        let [x, z] = &mut a;
        let y = &a;
        print(x);
        print(y);
        print(z);
      `,
      conflicts: [
        {
          place: "a[0]",
          first: { borrow: "&mut", at: "x, z]" },
          second: { borrow: "&", at: "&a;" },
        },
        {
          place: "a[1]",
          first: { borrow: "&mut", at: "z]" },
          second: { borrow: "&", at: "&a;" },
        },
      ],
    },
  ];

  it.each(overlapRows)(
    "rejects a borrow overlapping the sub-bindings of a &mut destructuring ($name)",
    ({ body, conflicts }): void => {
      const source = `
        struct P { a: i32, b: i32 }
        fn main() { ${body} }
      `;
      expect(check(source).map((d) => messageOf(d))).toEqual(
        conflicts.map((conflict) => conflictMessage(source, conflict)),
      );
    },
  );

  it.each([
    {
      name: "two fields of a struct",
      params: "r: &mut P",
      pattern: "let P { a, b } = r;",
      first: "&mut *a",
      second: "&mut *b",
    },
    {
      name: "two elements of an array",
      params: "r: &mut [i32; 2]",
      pattern: "let [a, b] = r;",
      first: "&mut *a",
      second: "&mut *b",
    },
    {
      name: "two fields of a nested struct",
      params: "r: &mut Q",
      pattern: "let Q { p: P { a, b }, c } = r;",
      first: "&mut *a",
      second: "&mut *b",
    },
    {
      name: "a field of a nested struct and a sibling of the outer one",
      params: "r: &mut Q",
      pattern: "let Q { p: P { a, .. }, c } = r;",
      first: "&mut *a",
      second: "&mut *c",
    },
    {
      name: "a destructured field and a different field named through the reference",
      params: "r: &mut P",
      pattern: "let P { a, .. } = r;",
      first: "&mut *a",
      second: "&mut r.b",
    },
    {
      name: "a destructured field and a different field named through an explicit dereference",
      params: "r: &mut P",
      pattern: "let P { a, .. } = r;",
      first: "&mut *a",
      second: "&mut (*r).b",
    },
  ])(
    "accepts live reborrows of different places destructured from a &mut parameter ($name)",
    ({ params, pattern, first, second }): void => {
      const diagnostics = check(`
        struct P { a: i32, b: i32 }
        struct Q { p: P, c: i32 }
        fn f(${params}) {
          ${pattern}
          let y = ${first};
          let z = ${second};
          print(y);
          print(z);
        }
        fn main() {}
      `);
      expect(diagnostics).toEqual([]);
    },
  );

  it.each([
    {
      name: "a field twice",
      params: "r: &mut P",
      pattern: "let P { a, b } = r;",
      second: "&mut *a",
      place: "r.a",
    },
    {
      name: "an element twice",
      params: "r: &mut [i32; 2]",
      pattern: "let [a, b] = r;",
      second: "&mut *a",
      place: "r[0]",
    },
    {
      name: "a field of a nested struct twice",
      params: "r: &mut Q",
      pattern: "let Q { p: P { a, b }, c } = r;",
      second: "&mut *a",
      place: "r.p.a",
    },
    {
      name: "a destructured field and the same field named through the reference",
      params: "r: &mut P",
      pattern: "let P { a, .. } = r;",
      second: "&mut r.a",
      place: "r.a",
    },
  ])(
    "rejects live reborrows of the same place destructured from a &mut parameter once ($name)",
    ({ params, pattern, second, place }): void => {
      const source = `
        struct P { a: i32, b: i32 }
        struct Q { p: P, c: i32 }
        fn f(${params}) {
          ${pattern}
          let y = &mut *a;
          let z = ${second};
          print(y);
          print(z);
        }
        fn main() {}
      `;
      expect(check(source).map((d) => messageOf(d))).toEqual([
        conflictMessage(source, {
          place,
          first: { borrow: "&mut", at: "&mut *a" },
          second: { borrow: "&mut", at: second, occurrence: "last" },
        }),
      ]);
    },
  );

  it.each([
    {
      name: "explicit sub-bindings of an element and a rest",
      source: `
        fn main() {
          let mut a = [1, 2, 3];
          let [&first, ..&mut rest] = a;
          print(first);
          print(rest);
        }
      `,
    },
    {
      name: "implicit sub-bindings of the first and last elements around a rest",
      source: `
        fn main() {
          let mut a = [1, 2, 3];
          let [x, .., z] = &mut a;
          print(*x);
          print(*z);
        }
      `,
    },
    {
      name: "implicit sub-bindings of an element before a named rest",
      source: `
        fn main() {
          let mut a = [1, 2, 3];
          let [x, ..rest] = &mut a;
          print(*x);
          print(rest);
        }
      `,
    },
    {
      name: "two elements destructured from a rest binding of a &mut parameter",
      source: `
        fn f(r: &mut [i32; 3]) {
          let [_, ..rest] = r;
          let [a, b] = rest;
          print(*a);
          print(*b);
        }
      `,
    },
    {
      name: "two elements destructured from a rest binding of a local &mut",
      source: `
        fn main() {
          let mut a = [1, 2, 3];
          let [_, ..rest] = &mut a;
          let [x, y] = rest;
          print(*x);
          print(*y);
        }
      `,
    },
    {
      name: "an element of a rest binding and a later element of the source",
      source: `
        fn f(r: &mut [i32; 3]) {
          let [_, ..rest] = r;
          let [b, _] = rest;
          let [_, _, c] = r;
          print(*b);
          print(*c);
        }
      `,
    },
    {
      name: "an element of a rest binding and an earlier element of the source",
      source: `
        fn f(r: &mut [i32; 3]) {
          let [_, ..rest] = r;
          let [_, b] = rest;
          let [a, _, _] = r;
          print(*b);
          print(*a);
        }
      `,
    },
    {
      name: "an element of a rest of a rest and an element before it",
      source: `
        fn f(r: &mut [i32; 4]) {
          let [_, ..mid] = r;
          let [_, ..inner] = mid;
          let [x, _] = inner;
          let [_, y, _, _] = r;
          print(*x);
          print(*y);
        }
      `,
    },
    {
      name: "a reborrow through an element of an explicit reborrow of a rest binding and a later element of the source",
      source: `
        fn f(r: &mut [i32; 3]) {
          let [_, ..rest] = r;
          let [b, _] = &mut *rest;
          let y = &mut *b;
          let [_, _, c] = r;
          print(*y);
          print(*c);
        }
      `,
    },
  ])(
    "accepts disjoint positions of one array held at once ($name)",
    ({ source }): void => {
      expect(check(source)).toEqual([]);
    },
  );

  it("rejects an element of a rest binding overlapping the same element of the source", (): void => {
    const source = `
      fn f(r: &mut [i32; 3]) {
        let [_, ..rest] = r;
        let [b, _] = rest;
        let [_, c, _] = r;
        print(*b);
        print(*c);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r[1]",
        first: { borrow: "&mut", at: "b, _] = rest" },
        second: { borrow: "&mut", at: "c, _] = r" },
      }),
    ]);
  });

  it("rejects a reborrow through an element of an explicit reborrow of a rest binding overlapping the same source element", (): void => {
    const source = `
      fn f(r: &mut [i32; 3]) {
        let [_, ..rest] = r;
        let [b, _] = &mut *rest;
        let y = &mut *b;
        let [_, c, _] = r;
        print(*y);
        print(*c);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r[1]",
        first: { borrow: "&mut", at: "&mut *b" },
        second: { borrow: "&mut", at: "c, _] = r" },
      }),
    ]);
  });

  it.each([
    {
      name: "an explicit &mut element binding of an owned array",
      setup: "let [&mut x, _] = a;",
      first: "&mut *x",
      place: "a[0]",
    },
    {
      name: "an explicit &mut rest binding of an owned array",
      setup: "let [&mut x, ..&mut rest] = a;",
      first: "&mut *x",
      place: "a[0]",
    },
  ])(
    "rejects a plain &mut of an element a reborrow of $name holds",
    ({ setup, first, place }): void => {
      const source = `
        fn main() {
          let mut a = [1, 2];
          ${setup}
          let y = &mut *x;
          let z = &mut a[0];
          print(*y);
          print(*z);
        }
      `;
      expect(check(source).map((d) => messageOf(d))).toEqual([
        conflictMessage(source, {
          place,
          first: { borrow: "&mut", at: first },
          second: { borrow: "&mut", at: "&mut a[0]" },
        }),
      ]);
    },
  );

  it("accepts using a sibling element binding while a reborrow of an explicit &mut element binding of an owned array is live", (): void => {
    const diagnostics = check(`
      fn main() {
        let mut a = [1, 2];
        let [&mut x, &mut w] = a;
        let y = &mut *x;
        print(*y);
        print(*w);
      }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field a reborrow of a sub-binding destructured out of a reference element holds", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let P { a, .. } = r[0];
        let y = &mut *a;
        let z = &mut r[0].a;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r[_].a",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut r[0].a" },
      }),
    ]);
  });

  it("accepts a reborrow of a sub-binding destructured out of a reference element while its own binding is used", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let P { a, .. } = r[0];
        let y = &mut *a;
        print(*y);
        print(*a);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field while a copy of the sub-binding holding it is live", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let c = a;
        let z = &mut r.a;
        print(*c);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.a",
        first: { borrow: "&mut", at: "c = a;" },
        second: { borrow: "&mut", at: "&mut r.a" },
      }),
    ]);
  });

  it.each([
    {
      name: "a disjoint field",
      body: `
        let P { a, .. } = r;
        let c = a;
        let z = &mut r.b;
        print(*c);
        print(*z);
      `,
    },
    {
      name: "a field borrowed after the copy's last use",
      body: `
        let P { a, .. } = r;
        let c = a;
        print(*c);
        let z = &mut r.a;
        print(*z);
      `,
    },
  ])(
    "accepts a copy of a sub-binding next to a borrow of $name",
    ({ body }): void => {
      const diagnostics = check(`
        struct P { a: i32, b: i32 }
        fn f(r: &mut P) { ${body} }
        fn main() {}
      `);
      expect(diagnostics).toEqual([]);
    },
  );

  it("rejects two reborrows of one field when a copy of a destructured reference was reassigned to it", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, b } = r;
        let mut c = a;
        c = b;
        let y = &mut *c;
        let z = &mut *b;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.b",
        first: { borrow: "&mut", at: "&mut *c" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("rejects two reborrows of one field when a copy of a destructured reference was reassigned to it in one branch", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P, cond: bool) {
        let P { a, b } = r;
        let mut c = a;
        if cond {
          c = b;
        }
        let y = &mut *c;
        let z = &mut *b;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.b",
        first: { borrow: "&mut", at: "&mut *c" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("accepts disjoint reborrows after a copy of a destructured reference was reassigned to its own source", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, b } = r;
        let mut c = a;
        c = a;
        let y = &mut *c;
        let z = &mut *b;
        print(*y);
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts one reborrow through a binding a branch reassigned to itself", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P, cond: bool) {
        let P { a, .. } = r;
        let mut c = a;
        if cond {
          c = c;
        }
        let y = &mut *c;
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field held by a binding that was reassigned to a reference to it", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, b } = r;
        let mut c = a;
        c = b;
        let z = &mut r.b;
        print(*c);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.b",
        first: { borrow: "&mut", at: "c = b" },
        second: { borrow: "&mut", at: "&mut r.b" },
      }),
    ]);
  });

  it("accepts a plain &mut of a field disjoint from the one a reassigned binding now holds", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let mut c = a;
        c = a;
        let z = &mut r.b;
        print(*c);
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two reborrows of one field when a binding was reassigned to a &mut of it", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let mut c = a;
        c = &mut r.b;
        let y = &mut *c;
        let z = &mut r.b;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.b",
        first: { borrow: "&mut", at: "&mut *c" },
        second: { borrow: "&mut", at: "&mut r.b", occurrence: "last" },
      }),
    ]);
  });

  it("accepts a reborrow of a binding reassigned to a &mut of one field while another field is borrowed", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let mut c = a;
        c = &mut r.b;
        let y = &mut *c;
        let z = &mut r.a;
        print(*y);
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field a reborrow holds through a sub-binding destructured out of a copied reference element", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let [p] = r;
        let P { a, .. } = p;
        let y = &mut *a;
        let z = &mut r[0].a;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r[0].a",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut r[0].a" },
      }),
    ]);
  });

  it("accepts using a by-value binding of a reference element while a reborrow of it is live", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let [p] = r;
        let y = &mut *p;
        print(*y);
        print(*p);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two reborrows of one element when a binding was reassigned to a reference element of it", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 2]) {
        let [p, q] = r;
        let mut c = p;
        c = r[1];
        let y = &mut *c;
        let z = &mut *q;
        print(y);
        print(z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r[1]",
        first: { borrow: "&mut", at: "q] = r" },
        second: { borrow: "&mut", at: "c = r[1]" },
      }),
      conflictMessage(source, {
        place: "*r[1]",
        first: { borrow: "&mut", at: "q] = r" },
        second: { borrow: "&mut", at: "&mut *c" },
      }),
      conflictMessage(source, {
        place: "*r[_]",
        first: { borrow: "&mut", at: "&mut *c" },
        second: { borrow: "&mut", at: "&mut *q" },
      }),
    ]);
  });

  it("accepts using a binding reassigned to a reference element while a reborrow of it is live", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 2]) {
        let [p, _] = r;
        let mut c = p;
        c = r[1];
        let y = &mut *c;
        print(y);
        print(c);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field while a by-value binding of the reference element holding it is live", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let [p] = r;
        let z = &mut r[0].a;
        print(p);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r[0]",
        first: { borrow: "&mut", at: "p] = r" },
        second: { borrow: "&mut", at: "&mut r[0].a" },
      }),
    ]);
  });

  it("accepts a shared use of a by-value binding of a reference element next to a shared borrow of it", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a P; 1]) {
        let [p] = r;
        let z = &r[0].a;
        print(p);
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a fresh loan taken by a reassigned binding while a copy of its old reference is live", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let mut c = a;
        let d = c;
        c = &mut r.a;
        print(*d);
        print(*c);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.a",
        first: { borrow: "&mut", at: "d = c" },
        second: { borrow: "&mut", at: "c = &mut r.a" },
      }),
    ]);
  });

  it("accepts a reborrow through a binding reassigned to a fresh loan while its own binding is used afterward", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let mut c = a;
        c = &mut r.b;
        let y = &mut *c;
        print(y);
        print(*c);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field held by a binding reassigned in a block's trailing expression", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, b } = r;
        let mut c = a;
        {
          c = b
        }
        let z = &mut r.b;
        print(*c);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.b",
        first: { borrow: "&mut", at: "c = b" },
        second: { borrow: "&mut", at: "&mut r.b" },
      }),
    ]);
  });

  it("accepts a block's trailing reassignment to a binding that is not used afterward", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, b } = r;
        let mut c = a;
        {
          c = b
        }
        let z = &mut r.b;
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field while a reborrow through a plain copy of a reference element is live", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let p = r[0];
        let P { a, .. } = p;
        let y = &mut *a;
        let z = &mut r[0].a;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r[_].a",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut r[0].a" },
      }),
    ]);
  });

  it("accepts a plain &mut of a field once a reborrow through a plain copy of a reference element is no longer used", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let p = r[0];
        let P { a, .. } = p;
        let y = &mut *a;
        print(*y);
        let z = &mut r[0].a;
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a &mut destructuring that binds no names while a shared borrow of the same array is live", (): void => {
    const source = `
      fn f() {
        let mut a = [1, 2];
        let s = &a;
        let [_, _] = &mut a;
        print(s);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "a",
        first: { borrow: "&", at: "&a" },
        second: { borrow: "&mut", at: "&mut a" },
      }),
    ]);
  });

  it("accepts a &mut destructuring that binds no names once an earlier shared borrow of the array is no longer used", (): void => {
    const diagnostics = check(`
      fn f() {
        let mut a = [1, 2];
        let s = &a;
        print(s);
        let [_, _] = &mut a;
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two reborrows of one referent when an array literal stored the same reference twice", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let refs = [r, r];
        let [a, b] = refs;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "a, b]" },
        second: { borrow: "&mut", at: "b] = refs" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "b] = refs" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("rejects two reborrows of one referent when a mutable array literal stored the same reference twice and no slot was written", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let mut refs = [r, r];
        let [a, b] = refs;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "a, b]" },
        second: { borrow: "&mut", at: "b] = refs" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "b] = refs" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("rejects two reborrows of one referent when a write through a stored reference does not replace the slot", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let mut refs = [r, r];
        *refs[0] = 0;
        let [a, b] = refs;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "a, b]" },
        second: { borrow: "&mut", at: "b] = refs" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "b] = refs" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("rejects a reference saved in an array before an unconditional reassignment of its binding", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let mut c = r;
        let refs = [c];
        c = &mut *r;
        let [d] = refs;
        print(*c);
        print(*d);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "c = &mut *r" },
        second: { borrow: "&mut", at: "d] = refs" },
      }),
    ]);
  });

  it("rejects two reborrows of one referent when one is destructured out of an owned rest binding of stored references", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let refs = [r, r];
        let [a, ..rest] = refs;
        let [b] = rest;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "a, ..rest]" },
        second: { borrow: "&mut", at: "b] = rest" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "b] = rest" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("accepts two reborrows destructured out of an owned rest binding of two distinct stored references", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, s: &mut i32) {
        let refs = [r, s];
        let [a, ..rest] = refs;
        let [b] = rest;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts two reborrows after a slot of the array was replaced through a mutable rest binding of it", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, s: &mut i32) {
        let mut refs = [r, r];
        let [..&mut rest] = refs;
        rest[0] = s;
        let [a, b] = refs;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts two reborrows after the whole array was replaced through a mutable rest binding of it", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, s: &mut i32) {
        let mut refs = [r, r];
        let [..&mut rest] = refs;
        *rest = [s, s];
        let [a, b] = refs;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two reborrows of one referent when one is destructured out of a rest binding taken straight from an array literal", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let [a, ..rest] = [r, r];
        let [b] = rest;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "a, ..rest]" },
        second: { borrow: "&mut", at: "b] = rest" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "b] = rest" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("accepts two reborrows destructured out of a rest binding taken straight from a literal of two distinct references", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, s: &mut i32) {
        let [a, ..rest] = [r, s];
        let [b] = rest;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a reference saved in an array before a conditional reassignment of its binding", (): void => {
    const source = `
      fn f(r: &mut i32, cond: bool) {
        let mut c = r;
        let refs = [c];
        if cond {
          c = &mut *r;
        }
        let [d] = refs;
        print(*c);
        print(*d);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "c = &mut *r" },
        second: { borrow: "&mut", at: "d] = refs" },
      }),
    ]);
  });

  it("accepts a reborrow of a binding taken after a conditional reassignment of it", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, cond: bool) {
        let mut c = r;
        if cond {
          c = &mut *r;
        }
        let y = &mut *c;
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts a reborrow of a copy of a binding made after a conditional reassignment of it", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, cond: bool) {
        let mut c = r;
        if cond {
          c = &mut *r;
        }
        let d = c;
        let y = &mut *d;
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two reborrows of one referent when a binding that aliases the array was only rebound", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let mut refs = [r, r];
        let mut other = [r, r];
        let [..rest] = &mut refs;
        let mut c = rest;
        c = &mut other;
        let [a, b] = refs;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "a, b]" },
        second: { borrow: "&mut", at: "b] = refs" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "b] = refs" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("accepts a reborrow through a binding reassigned to a call result alongside a borrow of the field it led to before", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn id<T>(x: T) -> T { x }
      fn f(r: &mut P) {
        let P { a, b } = r;
        let mut c = a;
        c = id(b);
        let y = &mut *c;
        let z = &mut r.a;
        print(*y);
        print(*z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a reborrow through a binding reassigned to a known reference after a call result alongside a reborrow of that reference", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn id<T>(x: T) -> T { x }
      fn f(r: &mut P) {
        let P { a, b } = r;
        let mut c = a;
        c = id(b);
        c = b;
        let y = &mut *c;
        let z = &mut *b;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.b",
        first: { borrow: "&mut", at: "&mut *c" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("rejects two reborrows of one referent when the array holding them was moved into a new binding first", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let refs = [r, r];
        let moved = refs;
        let [a, b] = moved;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "a, b]" },
        second: { borrow: "&mut", at: "b] = moved" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "b] = moved" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("accepts two reborrows of distinct references when the array holding them was moved into a new binding first", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, s: &mut i32) {
        let refs = [r, s];
        let moved = refs;
        let [a, b] = moved;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a reborrow through a binding reassigned to a known reference after a call result and an unrelated if", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn id<T>(x: T) -> T { x }
      fn f(r: &mut P, cond: bool) {
        let P { a, b } = r;
        let mut c = a;
        c = id(b);
        if cond {
          print(1);
        }
        c = b;
        let y = &mut *c;
        let z = &mut *b;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.b",
        first: { borrow: "&mut", at: "&mut *c" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("rejects a reborrow through a binding reassigned to a known reference after a call result in both branches of an if", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn id<T>(x: T) -> T { x }
      fn f(r: &mut P, cond: bool) {
        let P { a, b } = r;
        let mut c = a;
        if cond {
          c = id(b);
        } else {
          c = id(b);
        }
        c = b;
        let y = &mut *c;
        let z = &mut *b;
        print(*y);
        print(*z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.b",
        first: { borrow: "&mut", at: "&mut *c" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("accepts two reborrows through an array literal that stored two distinct references", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, s: &mut i32) {
        let refs = [r, s];
        let [a, b] = refs;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field while a plain copy of the reference element holding it is live", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let p = r[0];
        let z = &mut r[0].a;
        print(p);
        print(z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r[_]",
        first: { borrow: "&mut", at: "p = r[0]" },
        second: { borrow: "&mut", at: "&mut r[0].a" },
      }),
    ]);
  });

  it("accepts a plain &mut of a field once a plain copy of the reference element holding it is no longer used", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f<'a>(r: [&'a mut P; 1]) {
        let p = r[0];
        print(p);
        let z = &mut r[0].a;
        print(z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of an array slot while a reborrow through a binding of that slot is live", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let mut refs = [r];
        let [a] = &mut refs;
        let y = &mut *a;
        let z = &mut refs[0];
        print(y);
        print(z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "refs[0]",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut refs[0]" },
      }),
    ]);
  });

  it("accepts a reborrow through a binding that copied the reference out of an array slot next to a borrow of the slot", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let refs = [r];
        let [a] = refs;
        let y = &mut *a;
        print(y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a reborrow through a binding reassigned to a copy in only one branch while the copy's loan is live", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P, cond: bool) {
        let P { a, .. } = r;
        let mut c = a;
        let d = c;
        if cond {
          c = d;
        }
        let y = &mut *c;
        print(*d);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.a",
        first: { borrow: "&mut", at: "d = c" },
        second: { borrow: "&mut", at: "&mut *c" },
      }),
    ]);
  });

  it("accepts a reborrow through a binding reassigned to a copy in both branches once the copy is no longer used", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P, cond: bool) {
        let P { a, .. } = r;
        let mut c = a;
        let d = c;
        if cond {
          c = d;
        } else {
          c = d;
        }
        print(*d);
        let y = &mut *c;
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("rejects a plain &mut of a field while a binding copied out of an array literal holding a reference to it is live", (): void => {
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let refs = [a];
        let [x] = refs;
        let z = &mut r.a;
        print(x);
        print(z);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "r.a",
        first: { borrow: "&mut", at: "x] = refs" },
        second: { borrow: "&mut", at: "&mut r.a" },
      }),
    ]);
  });

  it("accepts a plain &mut of another field while a binding copied out of an array literal holding a reference to a field is live", (): void => {
    const diagnostics = check(`
      struct P { a: i32, b: i32 }
      fn f(r: &mut P) {
        let P { a, .. } = r;
        let refs = [a];
        let [x] = refs;
        let z = &mut r.b;
        print(x);
        print(z);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("accepts reborrows through slots of a mutable array literal of references after one slot was reassigned", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, s: &mut i32) {
        let mut refs = [r, r];
        refs[0] = s;
        let [a, b] = refs;
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("checks a binding reassigned to itself in fourteen successive conditionals without a blow-up in aliases", (): void => {
    const branches = Array.from(
      { length: 14 },
      () => "if cond { c = c; }",
    ).join("\n");
    const source = `
      struct P { a: i32, b: i32 }
      fn f(r: &mut P, cond: bool) {
        let P { a, .. } = r;
        let mut c = a;
        ${branches}
        let y = &mut *c;
        print(*y);
      }
      fn main() {}
    `;
    const started = Date.now();
    const diagnostics = check(source);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(diagnostics).toEqual([]);
  });

  it("rejects two reborrows of one referent when a destructuring let takes both from an array literal of the same reference", (): void => {
    const source = `
      fn f(r: &mut i32) {
        let [a, b] = [r, r];
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `;
    expect(check(source).map((d) => messageOf(d))).toEqual([
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "a, b]" },
        second: { borrow: "&mut", at: "b] = [r, r]" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "b] = [r, r]" },
        second: { borrow: "&mut", at: "&mut *a" },
      }),
      conflictMessage(source, {
        place: "*r",
        first: { borrow: "&mut", at: "&mut *a" },
        second: { borrow: "&mut", at: "&mut *b" },
      }),
    ]);
  });

  it("accepts two reborrows when a destructuring let takes them from an array literal of two distinct references", (): void => {
    const diagnostics = check(`
      fn f(r: &mut i32, s: &mut i32) {
        let [a, b] = [r, s];
        let x = &mut *a;
        let y = &mut *b;
        print(*x);
        print(*y);
      }
      fn main() {}
    `);
    expect(diagnostics).toEqual([]);
  });

  it("does not crash on a bodiless function signature with a &mut reference parameter", (): void => {
    const diagnostics = check("fn f(x: &mut i32); fn main() {}");
    expect(diagnostics).toEqual([]);
  });

  describe("method bodies", (): void => {
    it("checks a method body of an impl nested inside a function", (): void => {
      const diagnostics = check(`
        fn outer() {
          struct P { x: i32 }
          impl P {
            fn bad(&self) {
              let r = &mut self.x;
              print(r);
            }
          }
        }
      `);
      expect(diagnostics).toHaveLength(1);
      expect(messageOf(diagnostics[0])).toBe(
        "cannot borrow `self.x` as mutable because `self` is a shared reference.",
      );
    });

    it("accepts a mutable borrow of a field through a `&mut self` receiver", (): void => {
      const diagnostics = check(`
        struct P { x: i32, y: i32 }
        impl P {
          fn bump(&mut self) {
            let r = &mut self.x;
            print(r);
          }
        }
      `);
      expect(diagnostics).toEqual([]);
    });

    it("rejects a mutable borrow of a field through a `&self` receiver", (): void => {
      const diagnostics = check(`
        struct P { x: i32 }
        impl P {
          fn bad(&self) {
            let r = &mut self.x;
            print(r);
          }
        }
      `);
      expect(diagnostics).toHaveLength(1);
      expect(messageOf(diagnostics[0])).toBe(
        "cannot borrow `self.x` as mutable because `self` is a shared reference.",
      );
    });

    it("rejects two overlapping mutable borrows of the same field of `self`", (): void => {
      const diagnostics = check(`
        struct P { x: i32 }
        impl P {
          fn bad(&mut self) {
            let a = &mut self.x;
            let b = &mut self.x;
            print(a);
            print(b);
          }
        }
      `);
      expect(diagnostics).toHaveLength(1);
      expect(messageOf(diagnostics[0])).toContain("Conflicting borrows");
    });

    it("accepts disjoint mutable borrows of two fields of `self`", (): void => {
      const diagnostics = check(`
        struct P { x: i32, y: i32 }
        impl P {
          fn ok(&mut self) {
            let a = &mut self.x;
            let b = &mut self.y;
            print(a);
            print(b);
          }
        }
      `);
      expect(diagnostics).toEqual([]);
    });
  });
});

describe("mutable borrow of a place behind a shared reference outside a let initializer", (): void => {
  const SHARED_MESSAGE =
    "cannot borrow `*r` as mutable because `r` is a shared reference.";
  const DRAW = `
    trait Draw { fn draw(&mut self) -> i32; }
    struct C { v: i32 }
    impl Draw for C { fn draw(&mut self) -> i32 { self.v = self.v + 1; self.v } }
    fn bump(c: &mut C) { c.v = c.v + 1; }
    fn bump_dyn(d: &mut dyn Draw) -> i32 { d.draw() }
  `;

  it("rejects a call argument that reborrows a concrete shared reference as mutable", (): void => {
    const diagnostics = check(`${DRAW} fn f(r: &C) { bump(&mut *r); }`);
    expect(diagnostics.map((d) => messageOf(d))).toEqual([SHARED_MESSAGE]);
  });

  it("rejects a call argument that reborrows a shared dyn reference as mutable", (): void => {
    const diagnostics = check(
      `${DRAW} fn f(r: &dyn Draw) -> i32 { bump_dyn(&mut *r) }`,
    );
    expect(diagnostics.map((d) => messageOf(d))).toEqual([SHARED_MESSAGE]);
  });

  it("rejects a method receiver that reborrows a shared dyn reference as mutable", (): void => {
    const diagnostics = check(
      `${DRAW} fn f(r: &dyn Draw) -> i32 { (&mut *r).draw() }`,
    );
    expect(diagnostics.map((d) => messageOf(d))).toEqual([SHARED_MESSAGE]);
  });

  it("rejects a downcast_mut receiver that reborrows a shared dyn reference as mutable", (): void => {
    const diagnostics = check(
      `${DRAW} fn f(r: &dyn Draw) { let x = (&mut *r).downcast_mut::<C>(); }`,
    );
    expect(diagnostics.map((d) => messageOf(d))).toEqual([SHARED_MESSAGE]);
  });

  it("reports a reborrow nested inside another expression once", (): void => {
    const diagnostics = check(
      `${DRAW} fn f(r: &C) { let n = if true { bump(&mut *r); 1 } else { 2 }; print(n); }`,
    );
    expect(diagnostics.map((d) => messageOf(d))).toEqual([SHARED_MESSAGE]);
  });

  it("reports a let-initializer reborrow once, not again from the expression walk", (): void => {
    const diagnostics = check(
      `${DRAW} fn f(r: &C) { let m = &mut *r; bump(m); }`,
    );
    expect(diagnostics.map((d) => messageOf(d))).toEqual([SHARED_MESSAGE]);
  });

  it("accepts the same reborrows through a mutable reference", (): void => {
    const diagnostics = check(`${DRAW}
      fn f(r: &mut C) { bump(&mut *r); }
      fn g(r: &mut dyn Draw) -> i32 { bump_dyn(&mut *r) }
      fn h(r: &mut dyn Draw) -> i32 { (&mut *r).draw() }
    `);
    expect(diagnostics).toEqual([]);
  });

  it("ends a borrow at its holder's last use despite a later shadow of the holder", (): void => {
    const diagnostics = check(`fn main() {
      let mut n = 1;
      let r = &mut n;
      *r = 2;
      let s = &mut n;
      *s = 3;
      let r = 0;
      print(r);
    }`);
    expect(diagnostics).toEqual([]);
  });
});
