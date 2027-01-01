import { describe, expect, it } from "vitest";
import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { isSome } from "../option.js";
import {
  analyzeWithTokens,
  diagnose,
  diagnoseWithPrelude,
} from "../testing/analysis.js";

describe("semantic analysis", (): void => {
  describe("pattern type checking", () => {
    it("rejects a string-literal pattern against an integer scrutinee", () => {
      const result = diagnose(
        'fn main() { let x: i32 = 1; match x { "hello" => {}, _ => {} } }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `i32`, found `str`",
      );
    });

    it("rejects an integer-literal pattern against a string scrutinee", () => {
      const result = diagnose(
        'fn main() { let x: str = "a"; match x { 1 => {}, _ => {} } }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `str`, found `i32`",
      );
    });

    it("rejects a literal pattern against an enum scrutinee instead of crashing in lowering", () => {
      const result = diagnose(
        "enum E { A(i32) } fn main() { let e = E::A(1); match e { 7 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("expected `E`");
    });

    it("rejects a range pattern whose bounds disagree with the scrutinee", () => {
      const result = diagnose(
        "fn main() { let x: char = 'a'; match x { 1..=5 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `char`, found `i32`",
      );
    });

    it("rejects a range pattern whose two bounds have different types", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 1; match x { 1..='z' => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "range bounds must have the same type",
      );
    });

    it("rejects a range whose lower bound exceeds its upper bound", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 1; match x { 10..=2 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("matches nothing");
    });

    it("rejects a mistyped pattern in an if let scrutinee too", () => {
      const result = diagnose(
        'fn main() { let x: i32 = 1; if let "s" = x { } }',
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "expected `i32`, found `str`",
      );
    });

    it("coerces an unsuffixed integer-literal pattern to the scrutinee's type", () => {
      const result = diagnose(
        "fn main() { let x: u8 = 1; match x { 1 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("range-checks a coerced literal pattern against the scrutinee's type", () => {
      const result = diagnose(
        "fn main() { let x: u8 = 1; match x { 300 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("out of range for u8");
    });

    it("accepts a negative range against a signed scrutinee", () => {
      const result = diagnose(
        "fn main() { let x: i32 = 1; match x { -5..=-1 => {}, _ => {} } }",
      );
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("match expressions (semantically analyzed)", () => {
    it("analyzes a match with a single plain-binding arm cleanly", () => {
      const result = diagnose("fn main() { match 1 { x => x }; }");
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a zero-arm match as non-exhaustive", () => {
      const result = diagnose("fn main() { match 1 {}; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "non-exhaustive patterns",
      );
    });

    it("analyzes a match used as an if-condition cleanly, since its own type comes from the arm bodies", () => {
      const result = diagnose("fn main() { if match 1 { x => true } { } }");
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a match with a single wildcard arm cleanly as a function's return value", () => {
      const result = diagnose("fn f(x: i32) -> i32 { match x { _ => 0 } }");
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a match used as a let initializer cleanly", () => {
      const result = diagnose(
        "fn f(x: i32) -> i32 { let y = match x { _ => 1 }; y }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a match whose only arm is a bare literal pattern as non-exhaustive", () => {
      const result = diagnose("fn f(x: i32) -> i32 { match x { 1 => 0 } }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "non-exhaustive patterns",
      );
    });
  });

  describe("match expressions over enum scrutinees (exhaustiveness)", () => {
    it("rejects a two-variant enum match covering only one variant, naming the missing one", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 { match m { Message::Quit => 0 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("Move");
    });

    it("rejects a three-variant enum match missing two variants, naming both", () => {
      const result = diagnose(`
        enum Message { Quit, Move, Stop }
        fn f(m: Message) -> i32 { match m { Message::Quit => 0 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("Move");
      expect(messageOf(result.diagnostics[0])).toContain("Stop");
    });

    it("analyzes a match covering both variants of a two-variant unit enum cleanly", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { Message::Quit => 0, Message::Move => 1 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a wildcard arm as satisfying enum exhaustiveness regardless of missing variants", () => {
      const result = diagnose(`
        enum Message { Quit, Move, Stop }
        fn f(m: Message) -> i32 {
          match m { Message::Quit => 0, _ => 1 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("binds a tuple variant's fields with their declared types, usable in the arm body", () => {
      const result = diagnose(`
        enum Message { Quit, Move(i32, i32) }
        fn f(m: Message) -> i32 {
          match m { Message::Quit => 0, Message::Move(a, b) => a + b }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("shorthand-binds a struct variant's field with its declared type, usable in the arm body", () => {
      const result = diagnose(`
        enum Message { Quit, Write { text: str } }
        fn f(m: Message) -> str {
          match m { Message::Quit => "", Message::Write { text } => text }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes an exhaustive match mixing unit, tuple, and struct variants cleanly", () => {
      const result = diagnose(`
        enum Message { Quit, Move(i32, i32), Write { text: str } }
        fn f(m: Message) -> i32 {
          match m {
            Message::Quit => 0,
            Message::Move(a, b) => a + b,
            Message::Write { text } => 0,
          }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not let an unrelated sibling enum's variants satisfy the scrutinee enum's own exhaustiveness", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        enum Other { A, B }
        fn f(m: Message) -> i32 { match m { Message::Quit => 0 } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("Move");
    });
  });

  describe("match expressions over plain (non-enum) struct scrutinees", () => {
    it("analyzes a struct pattern over a plain struct scrutinee cleanly, binding fields with their declared types", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { match p { Point { x, y } => x + y } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a tuple-struct pattern over a plain tuple-struct scrutinee cleanly", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        fn f(p: Pair) -> i32 { match p { Pair(a, b) => a + b } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still resolves a struct pattern's fields when a trailing `..` omits the rest", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { match p { Point { x, .. } => x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an unknown field name in a plain struct pattern, naming the struct", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { match p { Point { x, z } => x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "no field `z` on struct `Point`",
      );
    });

    it("rejects a tuple-struct pattern whose element count does not match the struct's own field count", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        fn f(p: Pair) -> i32 { match p { Pair(a) => a } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `Pair` has 2 field(s), but the pattern has 1",
      );
    });

    it("resolves a nested struct pattern reached through an outer struct field", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        struct Line { start: Point, end: Point }
        fn f(l: Line) -> i32 {
          match l { Line { start: Point { x, y }, end } => x + y }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a tuple-struct pattern used against a struct declared with named fields", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) { match p { Point(a, b) => a }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `Point` is not a tuple struct",
      );
    });

    it("rejects a struct pattern used against a struct declared with tuple fields", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        fn f(p: Pair) { match p { Pair { a } => a }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "struct `Pair` does not have named fields",
      );
    });

    it("rejects a struct pattern naming a different struct than the scrutinee's own type", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        struct Other { x: i32, y: i32 }
        fn f(p: Point) { match p { Other { x, y } => x + y }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "expected struct `Point`, found `Other`",
      );
    });

    it("rejects a tuple-struct pattern naming a different struct than the scrutinee's own type", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        struct Duo(i32, i32);
        fn f(p: Pair) { match p { Duo(a, b) => a }; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "expected struct `Pair`, found `Duo`",
      );
    });
  });

  describe("match expressions: struct/enum-variant pattern irrefutability", () => {
    it("treats a single struct-pattern arm over a plain struct as exhaustive with no other arms", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { match p { Point { x, y } => x + y } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("treats a single tuple-struct-pattern arm over a single-variant enum as exhaustive with no other arms", () => {
      const result = diagnose(`
        enum Wrapper { Only(i32) }
        fn f(w: Wrapper) -> i32 { match w { Wrapper::Only(x) => x } }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects a single tuple-struct-pattern arm over a multi-variant enum as non-exhaustive", () => {
      const result = diagnose(`
        enum Wrapper { Only(i32), Empty }
        fn f(w: Wrapper) -> i32 { match w { Wrapper::Only(x) => x } }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("Empty");
    });
  });

  describe("match expressions over bool scrutinees (exhaustiveness)", () => {
    it("rejects a bool match covering only true", () => {
      const result = diagnose("fn f(x: bool) -> i32 { match x { true => 0 } }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("false");
    });

    it("rejects a bool match covering only false", () => {
      const result = diagnose(
        "fn f(x: bool) -> i32 { match x { false => 0 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("true");
    });

    it("analyzes a bool match covering both true and false cleanly", () => {
      const result = diagnose(
        "fn f(x: bool) -> i32 { match x { true => 0, false => 1 } }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("analyzes a bool match with one literal arm plus a wildcard cleanly", () => {
      const result = diagnose(
        "fn f(x: bool) -> i32 { match x { true => 0, _ => 1 } }",
      );
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("match expressions: unreachable-arm detection", () => {
    it("rejects a duplicate bool literal arm as unreachable", () => {
      const result = diagnose(
        "fn f(x: bool) -> i32 { match x { true => 0, true => 1, false => 2 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("rejects a duplicate enum-variant arm as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m {
            Message::Quit => 0,
            Message::Quit => 1,
            Message::Move => 2,
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("rejects an arm following an unconditional wildcard as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { _ => 0, Message::Quit => 1 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("rejects an arm fully subsumed by an earlier or-pattern as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m {
            Message::Quit | Message::Move => 0,
            Message::Quit => 1,
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("treats an or-pattern with a wildcard alternative as irrefutable, satisfying exhaustiveness alone", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { Message::Quit | _ => 0 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects an or-pattern alternative following an already-irrefutable earlier one as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { _ | Message::Quit => 0 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("rejects an arm following an irrefutable or-pattern as unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { Message::Quit | _ => 0, Message::Move => 1 }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("unreachable pattern");
    });

    it("points each unreachable-arm diagnostic at its own arm, not always the last one", () => {
      const source = `
        enum Message { A, B, C }
        fn f(m: Message) -> i32 {
          match m { _ => 0, Message::A => 1, Message::B => 2 }
        }
      `;
      const { result } = analyzeWithTokens(source);
      expect(result.diagnostics).toHaveLength(2);
      const [first, second] = result.diagnostics;
      assert(first !== undefined, "Expected first diagnostic");
      assert(second !== undefined, "Expected second diagnostic");
      assert(isSome(first.span), "Expected first span");
      assert(isSome(second.span), "Expected second span");
      expect(first.span.value.start).toBe(source.indexOf("Message::A"));
      expect(second.span.value.start).toBe(source.indexOf("Message::B"));
    });
  });

  describe("match expressions: guards and exhaustiveness", () => {
    it("does not let a guarded arm covering the only gap satisfy exhaustiveness", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message, cond: bool) -> i32 {
          match m {
            Message::Quit => 0,
            Message::Move if cond => 1,
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
      expect(messageOf(result.diagnostics[0])).toContain("Move");
    });

    it("does not let a guarded arm make a later identical unguarded arm unreachable", () => {
      const result = diagnose(`
        enum Message { Quit, Move }
        fn f(m: Message, cond: bool) -> i32 {
          match m {
            Message::Quit if cond => 0,
            Message::Quit => 1,
            Message::Move => 2,
          }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("does not flag a bare wildcard as unreachable when only a guarded wildcard precedes it", () => {
      const result = diagnose(`
        fn f(x: i32, cond: bool) -> i32 {
          match x { _ if cond => 0, _ => 1 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("match expressions over a #[non_exhaustive] enum", () => {
    it("analyzes an exhaustive match with no wildcard cleanly within the enum's own defining scope", () => {
      // TODO(Hedge-222): cross-package enforcement (a foreign match
      // needing `_`) has no referent yet - there's no module/package
      // system (ROADMAP Slice 7). Every match the compiler can analyze
      // today is "within the defining package", so #[non_exhaustive] is a
      // real no-op pre-Slice-7, not an oversight.
      const result = diagnose(`
        #[non_exhaustive]
        enum Message { Quit, Move }
        fn f(m: Message) -> i32 {
          match m { Message::Quit => 0, Message::Move => 1 }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });
  });

  describe("match expressions over other scrutinee types (general coverage rule)", () => {
    it("rejects an i32 match covering only literal arms, with no wildcard or binding", () => {
      const result = diagnose(
        "fn f(x: i32) -> i32 { match x { 1 => 0, 2 => 1 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
    });

    it("accepts an i32 match with a final bare-binding arm (not `_`) as exhaustive", () => {
      const result = diagnose(
        "fn f(x: i32) -> i32 { match x { 1 => 0, n => n } }",
      );
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a str match covering only literal arms, with no wildcard or binding", () => {
      const result = diagnose(
        `fn f(x: str) -> i32 { match x { "a" => 0, "b" => 1 } }`,
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
    });

    it("rejects a char match covering only literal arms, with no wildcard or binding", () => {
      const result = diagnose(
        "fn f(x: char) -> i32 { match x { 'a' => 0, 'b' => 1 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("non-exhaustive");
    });
  });

  describe("match expressions: cascade hygiene", () => {
    it("does not cascade a non-exhaustive diagnostic when the scrutinee name is unresolved", () => {
      const result = diagnose(
        "fn f() -> i32 { match undefined_var { 1 => 0 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("Cannot find name");
    });

    it("does not cascade a non-exhaustive diagnostic when the scrutinee's own type is already erroneous", () => {
      const result = diagnose(
        "fn f(x: i32) -> i32 { match x.nonexistent { 1 => 0 } }",
      );
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain(
        "field access on non-struct type",
      );
    });
  });

  describe("while let (parsed, not yet semantically analyzed)", () => {
    it("rejects a while-let with a clean 'not yet supported' diagnostic", () => {
      const result = diagnose("fn main() { while let y = opt { } }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "not yet supported by semantic analysis",
      );
    });
  });

  describe("if let (semantically analyzed)", () => {
    it("analyzes an if-let with a valid enum scrutinee and pattern cleanly", () => {
      const result = diagnose(`
        enum Maybe { Some(i32), None }
        fn main() {
          let opt = Maybe::Some(1);
          if let Maybe::Some(x) = opt {
            print(x);
          }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("accepts a refutable multi-variant enum pattern, unlike let position", () => {
      const result = diagnose(`
        enum Message { Quit, Move(i32) }
        fn main() {
          let m = Message::Quit;
          if let Message::Move(x) = m {
            print(x);
          }
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("rejects a reference to the if-let pattern's bound name from the else branch", () => {
      const result = diagnose(`
        enum Maybe { Some(i32), None }
        fn main() {
          let opt = Maybe::Some(1);
          if let Maybe::Some(x) = opt {
          } else {
            print(x);
          }
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "x" in this scope.',
      );
    });

    it("rejects a reference to the if-let pattern's bound name after the whole if", () => {
      const result = diagnose(`
        enum Maybe { Some(i32), None }
        fn main() {
          let opt = Maybe::Some(1);
          if let Maybe::Some(x) = opt {
          }
          print(x);
        }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "x" in this scope.',
      );
    });

    it("reports exactly one diagnostic for an undefined scrutinee, no cascade", () => {
      const result = diagnose("fn main() { if let y = opt { } }");
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        'Cannot find name "opt" in this scope.',
      );
    });
  });

  describe("Slice 3 pattern kinds in let position (parser accepts, semantic analysis rejects)", () => {
    it("rejects a bare literal pattern in a let statement as refutable", () => {
      const result = diagnose("fn main() { let 1 = 5; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toBe(
        "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
      );
    });

    it("rejects a range pattern in a let statement as refutable", () => {
      const result = diagnose("fn main() { let 1..=5 = 3; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toBe(
        "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
      );
    });

    it("rejects an or-pattern of two refutable literals in a let statement as refutable", () => {
      const result = diagnose("fn main() { let 1 | 2 = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toBe(
        "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
      );
    });

    it("rejects a tuple pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let (a, b) = (1, 2); }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a struct pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let Point { x, y } = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a tuple-struct pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let Some(x) = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a bare path pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let Message::Quit = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a slice pattern in a let statement with a clear diagnostic", () => {
      const result = diagnose("fn main() { let [a, ..tail] = 1; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects a destructuring pattern in function-parameter position too, not just let", () => {
      const result = diagnose("fn f(Point { x, y }: i32) {}");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });

    it("rejects an @-binding with a subpattern in a let statement instead of silently dropping the constraint", () => {
      const result = diagnose("fn main() { let n @ 1..=5 = 3; }");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.severity).toBe("error");
      expect(messageOf(result.diagnostics[0])).toContain(
        "this pattern kind is not yet supported",
      );
    });
  });

  describe("irrefutable destructuring in let/parameter position", () => {
    it("destructures a struct pattern in a let statement, binding every field", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { let Point { x, y } = p; x + y }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("destructures a struct pattern in function-parameter position, binding every field", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(Point { x, y }: Point) -> i32 { x + y }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("destructures a tuple-struct pattern in a let statement", () => {
      const result = diagnose(`
        struct Pair(i32, i32);
        fn f(pair: Pair) -> i32 { let Pair(a, b) = pair; a + b }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("destructures a nested struct pattern in a let statement, binding names at every depth", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        struct Line { start: Point, end: Point }
        fn f(l: Line) -> i32 {
          let Line { start: Point { x, y }, end } = l;
          x + y
        }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("binds only the named fields when a let-position struct pattern has a trailing `..`", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { let Point { x, .. } = p; x + y }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toContain("y");
    });

    it("destructures a single-variant enum's tuple pattern in a let statement", () => {
      const result = diagnose(`
        enum Wrapper { Only(i32) }
        fn f(w: Wrapper) -> i32 { let Wrapper::Only(x) = w; x }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("honors a per-field `mut` sigil in a let-position struct pattern, allowing that field alone to be reassigned", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { let Point { x: mut x, y } = p; x = 5; x + y }
      `);
      expect(result.diagnostics).toEqual([]);
    });

    it("still rejects reassigning a let-position struct pattern field with no `mut` sigil", () => {
      const result = diagnose(`
        struct Point { x: i32, y: i32 }
        fn f(p: Point) -> i32 { let Point { x, y } = p; y = 5; x + y }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "cannot assign to immutable binding",
      );
    });

    it("rejects a refutable multi-variant enum-variant pattern in a let statement, naming `if let`", () => {
      const result = diagnose(`
        enum MyOption { MySome(i32), MyNone }
        fn f(opt: MyOption) { let MyOption::MySome(v) = opt; }
      `);
      expect(result.diagnostics).toHaveLength(1);
      expect(messageOf(result.diagnostics[0])).toBe(
        "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
      );
    });
  });
});

describe("match binding modes over a reference scrutinee", () => {
  it("binds a plain name as a shared reference when the scrutinee is &x", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match &x { name => *name } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("still binds a plain name by value (not a reference) when the scrutinee is owned", () => {
    const result = diagnose("fn f(x: i32) { match x { name => *name }; }");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot dereference a non-reference type",
    );
  });

  it("binds a plain name as a mutable reference when the scrutinee is &mut x", () => {
    const result = diagnose(
      "fn f(mut x: i32) -> i32 { match &mut x { name => *name } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("keeps a &name override binding as a shared reference when it merely matches the scrutinee's own default", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match &x { &name => *name } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("honors a &name override binding as a shared reference even when the scrutinee is owned", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match x { &name => *name } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("inherits the scrutinee's shared-reference default for every field of a destructured struct pattern", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(p: Point) -> i32 { match &p { Point { x, y } => *x + *y } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("lets one struct field override to a borrow while another inherits the owned scrutinee's move default", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(p: Point) -> i32 { match p { Point { x: &bx, y } => *bx + y } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("treats `mut name` as a reassignable local binding without turning it into a reference", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match x { mut name => { name = name + 1; name } } }",
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects reassigning a plain (non-mut) match binding", () => {
    const result = diagnose(
      "fn f(x: i32) -> i32 { match x { name => { name = name + 1; name } } }",
    );
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot assign to immutable binding",
    );
  });
});

describe("binding-mode &mut-override legality", () => {
  it("rejects a &mut field override under a shared-reference (&x) scrutinee", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(p: Point) { match &p { Point { x: &mut bx, y } => { *bx; y } }; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot bind `bx` as `&mut` through a shared reference",
    );
  });

  it("accepts a &mut field override under a mutable-reference (&mut x) scrutinee", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(mut p: Point) { match &mut p { Point { x: &mut bx, y } => { *bx; y } }; }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a &mut field override under an owned scrutinee whose root place is not mut", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(p: Point) { match p { Point { x: &mut bx, y } => { *bx; y } }; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot bind `bx` as `&mut` because the underlying place is not mutable",
    );
  });

  it("accepts a &mut field override in a let-position destructuring pattern whose initializer's root place is mut", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(mut p: Point) -> i32 { let Point { x: &mut bx, y } = p; *bx + y }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a &mut field override on a destructured parameter with no mut marker", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(Point { x: &mut bx, y }: Point) -> i32 { *bx + y }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot bind `bx` as `&mut` because the underlying place is not mutable",
    );
  });

  it("accepts a &mut field override on a destructured parameter marked mut", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      fn f(mut Point { x: &mut bx, y }: Point) -> i32 { *bx + y }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a &mut field override reached only through a nested mut-marked struct pattern, regardless of the outer scrutinee's own mutability", () => {
    const result = diagnose(`
      struct Point { x: i32, y: i32 }
      struct Line { start: Point, end: Point }
      fn f(l: Line) -> i32 {
        match l { Line { start: mut Point { x: &mut bx, y }, end } => *bx + y + end.x }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("slice patterns over fixed-length arrays", () => {
  it("destructures a slice pattern whose element count exactly matches a fixed-length array", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) -> i32 { let [a, b, c] = arr; a + b + c }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a slice pattern with no rest whose element count does not match the array's length, also naming it refutable", () => {
    // An arity-mismatched slice pattern is refutable in the strongest sense
    // (it never matches), so it's correctly rejected in let position for
    // that reason too, alongside the specific arity diagnostic - the same
    // two-independently-true-facts shape as the match/exhaustiveness case
    // above, and matches rustc's own behavior of reporting both.
    const result = diagnose(`
      fn f(arr: [i32; 3]) { let [a, b] = arr; }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "array has 3 element(s), but the pattern requires exactly 2",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
    );
  });

  it("rejects a slice pattern with a rest whose required minimum exceeds the array's length, also naming it refutable", () => {
    const result = diagnose(`
      fn f(arr: [i32; 2]) { let [a, b, c, ..rest] = arr; }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "array has 2 element(s), but the pattern requires at least 3",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
    );
  });

  it("clamps the rest binding's array length to zero, not negative, when the pattern's non-rest elements already exceed the array's length", () => {
    const result = diagnose(`
      fn f(arr: [i32; 2]) { let [a, b, c, ..rest] = arr; }
    `);
    const fn = result.program.items.find((item) => item.kind === "Function");
    assert(fn !== undefined, "Expected a function declaration");
    const letStmt = fn.body.statements[0];
    assert(letStmt?.kind === "LetStatement", "Expected a let statement");
    assert(letStmt.pattern.kind === "SlicePattern", "Expected a slice pattern");
    const restElement = letStmt.pattern.elements.at(-1);
    assert(
      restElement?.kind === "RestPattern",
      "Expected the last element to be a rest pattern",
    );
    assert(
      isSome(restElement.name),
      "Expected the rest binding to have a name",
    );
    expect(restElement.name.value.type).toMatchObject({
      kind: "ArrayType",
      length: 0,
    });
  });

  it("destructures a slice pattern with a rest binding, computing its fixed-length array type", () => {
    const result = diagnose(`
      fn f(arr: [i32; 5]) {
        let [first, ..rest] = arr;
        let check: [i32; 4] = rest;
        print(first);
        print(check);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a slice pattern with more than one `..` rest", () => {
    const result = diagnose(`
      fn f(arr: [i32; 5]) { let [a, .., b, .., c] = arr; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "a slice pattern can have at most one `..` rest, but this one has 2",
    );
  });

  it("treats a single slice-pattern match arm alone as exhaustive when its length matches the array", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) -> i32 { match arr { [a, b, c] => a + b + c } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("also reports non-exhaustive when an arity-mismatched slice pattern is the only arm, since it can never match anything", () => {
    // An arity mismatch isn't "assume best case, treat as covering
    // everything" the way a malformed struct pattern is - this pattern
    // genuinely can never match, so the match genuinely doesn't cover
    // `arr` either. Both diagnostics are independently true, not a
    // cascade to suppress.
    const result = diagnose(`
      fn f(arr: [i32; 3]) { match arr { [a, b] => { print(a); print(b); } }; }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "array has 3 element(s), but the pattern requires exactly 2",
    );
    expect(messageOf(result.diagnostics[1])).toContain("non-exhaustive");
  });

  it("does not treat an arity-mismatched slice-pattern arm as a catch-all that suppresses a later, correctly-shaped arm", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) -> i32 { match arr { [a, b] => 1, [c, d, e] => 2 } }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "array has 3 element(s), but the pattern requires exactly 2",
    );
  });

  it("binds a `&rest` sigil as a shared reference to the computed rest sub-array", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) { let [first, ..&rest] = arr; print(*rest); }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a `&mut rest` override through a shared-reference scrutinee", () => {
    const result = diagnose(`
      fn f(arr: [i32; 3]) {
        match &arr { [first, ..&mut rest] => { print(*rest); } };
      }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "cannot bind `rest` as `&mut` through a shared reference",
    );
  });
});

describe("or-pattern binding consistency", () => {
  it("analyzes an or-pattern whose alternatives bind the same name with the same type cleanly", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) -> i32 { match r { Res::Ok(x) | Res::Err(x) => x } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts differing byRef sigils across alternatives when they produce the same resulting type and local mutability", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) { match &r { Res::Ok(name) | Res::Err(&name) => print(*name) } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an or-pattern whose alternatives bind different names", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) { match r { Res::Ok(a) | Res::Err(b) => { print(a); print(b); } }; }
    `);
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(
      result.diagnostics.some((d) =>
        messageOf(d).startsWith(
          "or-pattern alternatives must bind the same names",
        ),
      ),
    ).toBe(true);
  });

  it("rejects an or-pattern whose alternatives bind the same name with different types", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(str) }
      fn f(r: Res) { match r { Res::Ok(x) | Res::Err(x) => { print(x); } }; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "or-pattern alternatives must bind `x` with the same type and mode in every alternative",
    );
  });

  it("rejects an or-pattern whose alternatives bind the same name with different modes", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) { match r { Res::Ok(x) | Res::Err(mut x) => { print(x); } }; }
    `);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "or-pattern alternatives must bind `x` with the same type and mode in every alternative",
    );
  });

  it("still analyzes an or-pattern where every alternative binds no names at all cleanly", () => {
    const result = diagnose(`
      enum Message { Quit, Move }
      fn f(m: Message) -> i32 { match m { Message::Quit | _ => 0 } }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an or-pattern mixing a wildcard alternative with a binding alternative", () => {
    const result = diagnose(`
      enum Res { Ok(i32), Err(i32) }
      fn f(r: Res) { match r { _ | Res::Ok(x) => { print(x); } }; }
    `);
    expect(
      result.diagnostics.some((d) =>
        messageOf(d).startsWith(
          "or-pattern alternatives must bind the same names",
        ),
      ),
    ).toBe(true);
  });
});

describe("match-pattern generic field-type substitution", (): void => {
  it("binds a destructured named field to its real concrete type, not the bare declared parameter", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w = Wrapper { value: 5 };
        match w {
          Wrapper { value } => { print(value + 1); }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("binds a destructured tuple-variant field to its real concrete type", (): void => {
    const result = diagnose(`
      enum Box<T> { Has(T) }
      fn main() {
        let b = Box::Has(5);
        match b {
          Box::Has(x) => { print(x + 1); }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("substitutes a nested generic field's own type parameter, not just the outer one", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w = Wrapper { value: Wrapper { value: 5 } };
        match w {
          Wrapper { value } => {
            match value {
              Wrapper { value: inner } => { print(inner + 1); }
            }
          }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("substitutes a field declared as a different generic struct's own instantiation, not just a bare type parameter", (): void => {
    const result = diagnose(`
      struct Inner<T> { value: T }
      struct Outer<T> { inner: Inner<T> }
      fn main() {
        let o = Outer::<i32> { inner: Inner { value: 5 } };
        match o {
          Outer { inner } => {
            match inner {
              Inner { value } => { print(value + 1); }
            }
          }
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("still rejects a genuine type mismatch on a substituted field", (): void => {
    const result = diagnose(`
      struct Wrapper<T> { value: T }
      fn main() {
        let w = Wrapper { value: 5 };
        match w {
          Wrapper { value } => { print(value + "x"); }
        }
      }
    `);
    expect(result.diagnostics).toHaveLength(2);
    expect(messageOf(result.diagnostics[0])).toBe(
      "the trait bound `str: Add` is not satisfied",
    );
    expect(messageOf(result.diagnostics[1])).toBe(
      "arithmetic operands must have the same type",
    );
  });
});

describe("match through a reference scrutinee", (): void => {
  const decls = `
    struct Boxed { v: i32 }
    enum Shape { Solid(Boxed), Empty }
  `;
  const messages = (source: string): string[] =>
    diagnose(decls + source).diagnostics.map((d) => messageOf(d));

  it("accepts an exhaustive match through a shared reference parameter", (): void => {
    expect(
      messages(`
        fn f(s: &Shape) { match s { Shape::Solid(b) => {}, Shape::Empty => {} } }
      `),
    ).toEqual([]);
  });

  it("accepts an exhaustive match through a mutable reference parameter", (): void => {
    expect(
      messages(`
        fn f(s: &mut Shape) { match s { Shape::Solid(b) => {}, Shape::Empty => {} } }
      `),
    ).toEqual([]);
  });

  it("checks exhaustiveness through a reference instead of hitting the pattern guardrail", (): void => {
    const found = messages(`
      fn f(s: &Shape) { match s { Shape::Solid(b) => {} } }
    `);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("non-exhaustive");
  });

  it("checks reachability through a reference scrutinee", (): void => {
    const found = messages(`
      fn f(s: &Shape) {
        match s { _ => {}, Shape::Empty => {} }
      }
    `);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("unreachable");
  });
});

describe("assignment in a match guard", (): void => {
  const PRELUDE = "struct S { v: i32 } struct W { s: S, n: i32 } ";
  const errors = (source: string): readonly string[] =>
    diagnose(PRELUDE + source)
      .diagnostics.filter((each) => each.severity === "error")
      .map((each) => messageOf(each));

  it.each([
    {
      where: "directly",
      source:
        "fn f(w: W) { match w { W { s: mut s, .. } if { s = S { v: 9 }; false } => {}, _ => {} } }",
    },
    {
      where: "inside a nested block",
      source:
        "fn f(w: W) { match w { W { s: mut s, .. } if { if true { s = S { v: 9 }; } false } => {}, _ => {} } }",
    },
  ])(
    "rejects assigning $where to a non-Copy mut binding of the arm",
    ({ source }) => {
      expect(errors(source)).toEqual([
        "cannot assign to `s` in its match guard: the arm is not chosen yet",
      ]);
    },
  );

  it.each([
    {
      target: "a Copy binding of the arm",
      source:
        "fn f(w: W) { match w { W { n: mut n, .. } if { n = 9; false } => {}, _ => {} } }",
    },
    {
      target: "a field of a binding of the arm",
      source:
        "fn f(w: W) { match w { W { s: mut s, .. } if { s.v = 9; false } => {}, _ => {} } }",
    },
    {
      target: "a variable from outside the match",
      source:
        "fn f(w: W) { let mut t = S { v: 1 }; match w { W { s, .. } if { t = S { v: 9 }; false } => {}, _ => {} } }",
    },
    {
      target: "a binding of the arm in the arm's body",
      source:
        "fn f(w: W) { match w { W { s: mut s, .. } => { s = S { v: 9 }; } } }",
    },
  ])("accepts assigning to $target", ({ source }) => {
    expect(errors(source)).toEqual([]);
  });

  it("rejects adding in place to a non-Copy mut binding of the arm", (): void => {
    const source =
      "struct V { x: i32 } impl AddAssign for V { fn add_assign(&mut self, rhs: V) {} } struct H { v: V } " +
      "fn f(h: H) { match h { H { v: mut v } if { v += V { x: 1 }; false } => {}, _ => {} } }";
    const messages = diagnoseWithPrelude(source)
      .diagnostics.filter((each) => each.severity === "error")
      .map((each) => messageOf(each));

    expect(messages).toEqual([
      "cannot assign to `v` in its match guard: the arm is not chosen yet",
    ]);
  });

  it.each([
    { how: "into a local", guard: "let r = &mut s; *r = S { v: 9 };" },
    { how: "for a call", guard: "set(&mut s);" },
    { how: "as a method receiver", guard: "s.reset();" },
  ])(
    "rejects borrowing a non-Copy mut binding of the arm mutably $how",
    ({ guard }) => {
      const source =
        "fn set(r: &mut S) {} impl S { fn reset(&mut self) {} } " +
        `fn f(w: W) { match w { W { s: mut s, .. } if { ${guard} false } => {}, _ => {} } }`;

      expect(errors(source)).toEqual([
        "cannot borrow `s` as mutable in its match guard: the arm is not chosen yet",
      ]);
    },
  );

  it.each([
    {
      what: "a mutable borrow of a field of a binding of the arm",
      guard: "let r = &mut s.v;",
    },
    { what: "a shared borrow of a binding of the arm", guard: "let r = &s;" },
    { what: "a shared method on a binding of the arm", guard: "s.peek();" },
    {
      what: "a mutable borrow of a Copy binding of the arm",
      guard: "let r = &mut n;",
    },
  ])("accepts $what", ({ guard }) => {
    const source =
      "impl S { fn peek(&self) {} } " +
      `fn f(w: W) { match w { W { s: mut s, n: mut n } if { ${guard} false } => {}, _ => {} } }`;

    expect(errors(source)).toEqual([]);
  });
});

describe("an unsupported pattern naming the value's own type", (): void => {
  it("reports the pattern kind as unsupported", (): void => {
    const result = diagnose(
      "struct P { n: i32 } fn main() { let p = P { n: 1 }; match p { P::Q => {} _ => {} } }",
    );

    expect(result.diagnostics.map((each) => messageOf(each))).toContain(
      "this pattern kind is not yet supported",
    );
  });
});
