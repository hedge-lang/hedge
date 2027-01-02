import { describe, expect, it } from "vitest";
import { messageOf } from "./diagnostics/index.js";

import { assert } from "./assert.js";
import { isNone, isSome } from "./option.js";
import { compile } from "./driver.js";
import { PRELUDE_SOURCE } from "./prelude.js";

describe("driver", (): void => {
  it("compiles the tracer bullet to runnable JavaScript", (): void => {
    const result = compile(`
      fn main() {
        let greeting = "Hello, world!";
        print(greeting);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(isSome(result.code)).toBe(true);
    if (isSome(result.code)) {
      const { javascript } = result.code.value;
      expect(isSome(javascript)).toBe(true);
      if (isSome(javascript)) {
        expect(javascript.value).toContain("function main()");
        expect(javascript.value).toContain("main()");
      }
    }
  });

  it("compiles variable expressions", (): void => {
    const result = compile(`
      fn main() {
        let b_true: bool = true;
        let b_false = false;
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(isSome(result.code)).toBe(true);
    if (isSome(result.code)) {
      const { javascript } = result.code.value;
      expect(isSome(javascript)).toBe(true);
      if (isSome(javascript)) {
        expect(javascript.value).toContain("function main()");
        expect(javascript.value).toContain("b_true = true;");
        expect(javascript.value).toContain("b_false = false;");
      }
    }
  });

  it("compiles a wildcard let with no initializer as a true no-op", (): void => {
    const result = compile(`
      fn main() {
        let _;
        print("after");
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(isSome(result.code)).toBe(true);
    if (isSome(result.code)) {
      const { javascript } = result.code.value;
      expect(isSome(javascript)).toBe(true);
      if (isSome(javascript)) {
        expect(javascript.value).not.toMatch(/\b_\b/);
        expect(javascript.value).toContain('print("after")');
      }
    }
  });

  it("compiles a wildcard parameter without colliding with a real binding", (): void => {
    const result = compile(`
      fn main() {
        fn f(_: i32, x: i32) {
          print(x);
        }
        f(1, 2);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(isSome(result.code)).toBe(true);
  });

  it("rejects a bare wildcard reference after a wildcard let", (): void => {
    const result = compile("fn main() { let _ = 5; print(_); }");
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });

  it("reports a semantic error and produces no code", (): void => {
    const result = compile("fn main() { print(missing); }");
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("missing");
  });

  it("reports a borrow error and produces no code", (): void => {
    const result = compile(
      'fn main() { let x = "a"; let r = &mut x; print(r); }',
    );
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("not declared mut");
  });

  it("reports a let-pattern &mut sub-binding of an explicit &mut of a non-mut binding exactly once as not declared mut", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let w = W::Only(1);
        let W::Only(&mut x) = &mut w;
        print(x);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(
      result.diagnostics
        .map((d) => messageOf(d))
        .filter((message) => message.includes("not declared mut")),
    ).toEqual(['Cannot borrow "w" as &mut because it is not declared mut.']);
  });

  it("reports an owned non-mut scrutinee's &mut sub-binding as both unbindable and not declared mut", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let w = W::Only(1);
        let W::Only(&mut x) = w;
        print(x);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot bind `x` as `&mut` because the underlying place is not mutable",
      'Cannot borrow "w" as &mut because it is not declared mut.',
    ]);
  });

  it("rejects a let-pattern &mut sub-binding of a shared borrow of a non-mut binding without reporting it as not declared mut", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let w = W::Only(1);
        let W::Only(&mut x) = &w;
        print(x);
      }
    `);
    const messages = result.diagnostics.map((d) => messageOf(d));
    expect(isNone(result.code)).toBe(true);
    expect(messages).toContain(
      "cannot bind `x` as `&mut` through a shared reference",
    );
    expect(
      messages.filter((message) => message.includes("not declared mut")),
    ).toEqual([]);
  });

  it("compiles a let that destructures an explicit &mut of a mut binding with a &mut sub-binding", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let W::Only(&mut x) = &mut w;
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(isNone(result.code)).toBe(false);
  });

  it("still rejects a later independent &mut of the binding while a destructured &mut sub-binding is live", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let W::Only(&mut x) = &mut w;
        let y = &mut w;
        print(x);
        print(y);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      'Conflicting borrows of "w.0": &mut at offset 103 and &mut at offset 132 are both live.',
    ]);
  });

  it("still rejects a later independent &mut of the binding while a by-default-mode destructured binding is live", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let W::Only(x) = &mut w;
        let y = &mut w;
        print(x);
        print(y);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      'Conflicting borrows of "w.0": &mut at offset 98 and &mut at offset 127 are both live.',
    ]);
  });

  it("still rejects a destructured &mut sub-binding of an explicit &mut of a non-mut binding as not declared mut", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let w = W::Only(1);
        let W::Only(&mut x) = &mut w;
        print(x);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      'Cannot borrow "w" as &mut because it is not declared mut.',
    ]);
  });

  it("compiles a shared read of the binding while a destructured & sub-binding of an explicit &mut is live", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let W::Only(&x) = &mut w;
        let y = &w;
        print(x);
        print(y);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a destructured & sub-binding of an explicit &mut while an earlier shared borrow of the binding is still live", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let before = &w;
        let W::Only(&x) = &mut w;
        print(before);
        print(x);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      'Conflicting borrows of "w": & at offset 99 and &mut at offset 129 are both live.',
    ]);
  });

  it("rejects a destructured &mut sub-binding while an earlier shared borrow of the binding is still live", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let before = &w;
        let W::Only(&mut x) = &mut w;
        print(before);
        print(x);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(
      result.diagnostics.filter((d) =>
        messageOf(d).startsWith("Conflicting borrows"),
      ),
    ).not.toHaveLength(0);
  });

  it("compiles a destructured & sub-binding of an explicit &mut once an earlier shared borrow of the binding is dead", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let before = &w;
        print(before);
        let W::Only(&x) = &mut w;
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects a partial destructure of an explicit &mut of a whole struct while an earlier borrow of another field is still live", (): void => {
    const result = compile(`
      struct Pair { a: i32, b: i32 }
      fn main() {
        let mut p = Pair { a: 1, b: 2 };
        let before = &p.b;
        let Pair { a: &mut x, b: _ } = &mut p;
        print(before);
        print(x);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      'Conflicting borrows of "p.b": & at offset 118 and &mut at offset 163 are both live.',
    ]);
  });

  it("rejects a partial destructure of an explicit & of a whole struct while an earlier &mut of another field is still live", (): void => {
    const result = compile(`
      struct Pair { a: i32, b: i32 }
      fn main() {
        let mut p = Pair { a: 1, b: 2 };
        let before = &mut p.b;
        let Pair { a: &x, b: _ } = &p;
        print(before);
        print(x);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      'Conflicting borrows of "p.b": &mut at offset 118 and & at offset 163 are both live.',
    ]);
  });

  it("compiles a partial destructure of an explicit &mut of a whole struct once an earlier borrow of another field is dead", (): void => {
    const result = compile(`
      struct Pair { a: i32, b: i32 }
      fn main() {
        let mut p = Pair { a: 1, b: 2 };
        let before = &p.b;
        print(before);
        let Pair { a: &mut x, b: _ } = &mut p;
        print(x);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("compiles a later independent &mut of the binding once the destructured &mut sub-binding is dead", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let mut w = W::Only(1);
        let W::Only(&mut x) = &mut w;
        print(x);
        let y = &mut w;
        print(y);
      }
    `);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports a trailing if-let &mut sub-binding of an owned non-mut scrutinee as not declared mut", (): void => {
    const result = compile(`
      enum W { Only(i32) }
      fn main() {
        let w = W::Only(1);
        if let W::Only(&mut x) = w {
          print(x);
        }
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot bind `x` as `&mut` because the underlying place is not mutable",
      'Cannot borrow "w" as &mut because it is not declared mut.',
    ]);
  });

  it("reports conflicting borrows inside a trailing if branch", (): void => {
    const result = compile(`
      fn main() {
        let mut w = 1;
        if true {
          let a = &mut w;
          let b = &mut w;
          print(a);
          print(b);
        }
      }
    `);
    expect(
      result.diagnostics
        .map((d) => messageOf(d))
        .filter((message) => message.startsWith('Conflicting borrows of "w"')),
    ).toHaveLength(1);
  });

  it("reports conflicting borrows inside a trailing else branch", (): void => {
    const result = compile(`
      fn main() {
        let mut w = 1;
        if false {
          print(w);
        } else {
          let a = &mut w;
          let b = &mut w;
          print(a);
          print(b);
        }
      }
    `);
    expect(
      result.diagnostics
        .map((d) => messageOf(d))
        .filter((message) => message.startsWith('Conflicting borrows of "w"')),
    ).toHaveLength(1);
  });

  it("reports conflicting borrows inside a trailing else-if branch", (): void => {
    const result = compile(`
      fn main() {
        let mut w = 1;
        if false {
          print(w);
        } else if true {
          let a = &mut w;
          let b = &mut w;
          print(a);
          print(b);
        }
      }
    `);
    expect(
      result.diagnostics
        .map((d) => messageOf(d))
        .filter((message) => message.startsWith('Conflicting borrows of "w"')),
    ).toHaveLength(1);
  });

  it("reports conflicting borrows inside a trailing if nested in another trailing if's branch", (): void => {
    const result = compile(`
      fn main() {
        let mut w = 1;
        if true {
          if true {
            let a = &mut w;
            let b = &mut w;
            print(a);
            print(b);
          }
        }
      }
    `);
    expect(
      result.diagnostics
        .map((d) => messageOf(d))
        .filter((message) => message.startsWith('Conflicting borrows of "w"')),
    ).toHaveLength(1);
  });

  it("compiles a trailing if whose branches borrow without conflict", (): void => {
    const result = compile(`
      fn main() {
        let mut w = 1;
        if true {
          let a = &mut w;
          print(a);
        } else {
          let b = &mut w;
          print(b);
        }
      }
    `);
    expect(result.diagnostics).toEqual([]);
    expect(isNone(result.code)).toBe(false);
  });

  it("reports conflicting borrows inside a trailing bare block", (): void => {
    const result = compile(`
      fn main() {
        let mut w = 1;
        {
          let a = &mut w;
          let b = &mut w;
          print(a);
          print(b);
        }
      }
    `);
    expect(
      result.diagnostics
        .map((d) => messageOf(d))
        .filter((message) => message.startsWith('Conflicting borrows of "w"')),
    ).toHaveLength(1);
  });

  it("reports conflicting borrows inside a trailing bare block nested in a trailing if branch", (): void => {
    const result = compile(`
      fn main() {
        let mut w = 1;
        if true {
          {
            let a = &mut w;
            let b = &mut w;
            print(a);
            print(b);
          }
        }
      }
    `);
    expect(
      result.diagnostics
        .map((d) => messageOf(d))
        .filter((message) => message.startsWith('Conflicting borrows of "w"')),
    ).toHaveLength(1);
  });

  it("checks the moves of a function when another function has an error", (): void => {
    const result = compile(`
      struct S { v: i32 }
      fn take(s: S) {}
      fn bad() { let n: i32 = true; }
      fn main() {
        let s = S { v: 1 };
        take(s);
        take(s);
      }
    `);

    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "type mismatch: explicit annotation does not match initializer type",
      "use of moved value `s`",
    ]);
  });

  it.each([
    {
      shape: "a method is called on a field of an unknown type",
      source:
        "struct H { a: Nope } fn f(h: H, s: H) { h.a.len(); let t = s; let u = s; }",
      messages: [
        "cannot find type `Nope` in this scope",
        "use of moved value `s`",
      ],
    },
    {
      shape: "a method of an impl of an unknown type calls another",
      source: "impl Nope { fn m(self) { self.len(); } } fn main() {}",
      messages: ["cannot find type `Nope` in this scope"],
    },
  ])("reports the errors when $shape", ({ source, messages }) => {
    const result = compile(source);

    expect(result.diagnostics.map((d) => messageOf(d))).toEqual(messages);
  });

  it.each([
    {
      base: "another struct",
      source:
        "struct P { x: i32 } struct Q { x: i32 } fn f(q: Q) { let p = P { ..q }; }",
      message: "struct update base must have type `P`, found `Q`",
    },
    {
      base: "a number",
      source: "struct P { x: i32 } fn f() { let p = P { ..5 }; }",
      message: "struct update base must have type `P`, found `i32`",
    },
    {
      base: "the same struct with other type arguments",
      source:
        "struct P<T> { x: i32, t: T } fn f(p: P<bool>) { let q: P<i32> = P { t: 1, ..p }; }",
      message: "struct update base must have type `P<i32>`, found `P<bool>`",
    },
    {
      base: "given to an enum variant",
      source:
        "enum Shape { V { a: i32, b: i32 } } fn f(e: Shape) { let v = Shape::V { a: 5, ..e }; }",
      message: "struct update (`..`) cannot build an enum variant",
    },
  ])("rejects a struct update base that is $base", ({ source, message }) => {
    const result = compile(`${source} fn main() {}`);

    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([message]);
    expect(isSome(result.code)).toBe(false);
  });

  it.each([
    {
      base: "the same struct",
      source:
        "struct P { x: i32, y: i32 } fn f(p: P) { let q = P { x: 1, ..p }; }",
    },
    {
      base: "a reference to it",
      source:
        "struct P { x: i32, y: i32 } fn f(p: &P) { let q = P { x: 1, ..p }; }",
    },
    {
      base: "a generic struct under an annotation",
      source:
        "struct P<T> { x: i32, t: T } fn f(p: P<bool>) { let q: P<bool> = P { x: 1, ..p }; }",
    },
  ])("accepts a struct update whose base is $base", ({ source }) => {
    const result = compile(`${source} fn main() {}`);

    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([]);
  });

  it("reports a use-after-move error and produces no code", (): void => {
    const result = compile(`
      struct Boxed { value: i32 }
      fn main() {
        let x = Boxed { value: 1 };
        let y = x;
        print(x.value);
        print(y.value);
      }
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("moved");
  });

  it("does not run ownership checking when semantic analysis already reported an error", (): void => {
    const result = compile("fn main() { print(missing); }");
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toContain("missing");
  });

  it("reports a syntax error and produces no code", (): void => {
    const result = compile("fn main(");
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("surfaces every parse diagnostic on failure, not just the first", (): void => {
    const result = compile("let x; fn main() {}");
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.some((d) => d.severity === "warning")).toBe(true);
  });

  describe("multi-error recovery for ownership diagnostics", (): void => {
    it("reports two independent conflicting-borrow errors in the same compile, not just the first", (): void => {
      const result = compile(`
        fn main() {
          let mut a = 1;
          let r1 = &mut a;
          let r2 = &mut a;
          print(r1);
          print(r2);
          let mut b = 2;
          let r3 = &mut b;
          let r4 = &mut b;
          print(r3);
          print(r4);
        }
      `);
      expect(isNone(result.code)).toBe(true);
      const conflicts = result.diagnostics.filter((d) =>
        messageOf(d).includes("Conflicting borrows"),
      );
      expect(conflicts).toHaveLength(2);
    });

    it("reports a use-after-move error and an unrelated borrow-conflict error in the same compile", (): void => {
      const result = compile(`
        struct Boxed { value: i32 }
        fn main() {
          let x = Boxed { value: 1 };
          let y = x;
          print(x.value);
          let mut a = 1;
          let r1 = &mut a;
          let r2 = &mut a;
          print(r1);
          print(r2);
        }
      `);
      expect(isNone(result.code)).toBe(true);
      expect(
        result.diagnostics.some((d) => messageOf(d).includes("moved")),
      ).toBe(true);
      expect(
        result.diagnostics.some((d) =>
          messageOf(d).includes("Conflicting borrows"),
        ),
      ).toBe(true);
    });

    it("reports a lifetime-ambiguity error (a parser-stage diagnostic) and an unrelated borrow-conflict error (a semantic-stage diagnostic) in the same compile", (): void => {
      const result = compile(`
        fn longest(a: &str, b: &str) -> &str { a }
        fn main() {
          let mut x = 1;
          let r1 = &mut x;
          let r2 = &mut x;
          print(r1);
          print(r2);
        }
      `);
      expect(isNone(result.code)).toBe(true);
      expect(
        result.diagnostics.some((d) =>
          messageOf(d).includes("missing lifetime specifier"),
        ),
      ).toBe(true);
      expect(
        result.diagnostics.some((d) =>
          messageOf(d).includes("Conflicting borrows"),
        ),
      ).toBe(true);
    });
  });

  describe("loop/label rejection", (): void => {
    it.each([
      [
        "loop",
        "fn main() { loop {} }",
        "`loop` expressions are not yet supported",
      ],
      [
        "while",
        "fn main() { while true {} }",
        "`while` loops are not yet supported",
      ],
      [
        "for",
        "fn main() { for x in v {} }",
        "`for` loops are not yet supported",
      ],
      [
        "labeled loop",
        "fn main() { 'outer: loop {} }",
        "`loop` expressions are not yet supported",
      ],
    ])(
      "surfaces a recovered parse-time error for %s and produces no code",
      (_label, source, message): void => {
        const result = compile(source);
        expect(isNone(result.code)).toBe(true);
        expect(
          result.diagnostics.some(
            (d) => d.severity === "error" && messageOf(d) === message,
          ),
        ).toBe(true);
      },
    );

    it("rejection is deterministic across repeated compiles", (): void => {
      const source = "fn main() { loop {} }";
      const first = compile(source);
      const second = compile(source);
      expect(first.diagnostics).toEqual(second.diagnostics);
      expect(isNone(first.code)).toBe(true);
      expect(isNone(second.code)).toBe(true);
    });

    it("recovery lets a later, independently-broken declaration still surface its own error", (): void => {
      const result = compile(`
        fn main() { loop {} }
        fn other() { print(undefined_name); }
      `);
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors.some((e) => messageOf(e).includes("loop"))).toBe(true);
      expect(errors.some((e) => messageOf(e).includes("undefined_name"))).toBe(
        true,
      );
    });
  });

  describe("item error recovery", (): void => {
    it("a recovered program (malformed param + valid sibling) still produces no code", (): void => {
      const result = compile(`
        fn broken(x) {}
        fn main() {}
      `);
      expect(isNone(result.code)).toBe(true);
      expect(
        result.diagnostics.some(
          (d) => d.severity === "error" && messageOf(d).includes(":"),
        ),
      ).toBe(true);
    });
  });

  describe("reference types", (): void => {
    it("compiles and runs fn first(s: &str) -> &str { s } - AC1's elision shape", (): void => {
      const result = compile(`
        fn first(s: &str) -> &str { s }
        fn main() { let s = "hello"; print(first(&s)); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(isSome(result.code)).toBe(true);
      if (isSome(result.code) && isSome(result.code.value.javascript)) {
        expect(result.code.value.javascript.value).toContain("hello");
      }
    });

    it("rejects fn longest(a: &str, b: &str) -> &str as ambiguous - AC3", (): void => {
      const result = compile(`
        fn longest(a: &str, b: &str) -> &str { a }
        fn main() { print(longest("a", "b")); }
      `);
      expect(isNone(result.code)).toBe(true);
      expect(
        result.diagnostics.some((d) =>
          messageOf(d).includes("missing lifetime specifier"),
        ),
      ).toBe(true);
    });

    it("compiles and runs fn longest<'a>(a: &'a str, b: &'a str) -> &'a str { a } - AC4", (): void => {
      const result = compile(`
        fn longest<'a>(a: &'a str, b: &'a str) -> &'a str { a }
        fn main() { let a = "first"; let b = "second"; print(longest(&a, &b)); }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(isSome(result.code)).toBe(true);
      if (isSome(result.code) && isSome(result.code.value.javascript)) {
        expect(result.code.value.javascript.value).toContain("first");
      }
    });

    it("emits byte-identical JS for two otherwise-identical programs that differ only in their lifetime name (metamorphic)", (): void => {
      const named = compile("fn first(s: &'a str) -> &'a str { s }");
      const renamed = compile("fn first(s: &'zzz str) -> &'zzz str { s }");
      expect(named.diagnostics).toEqual([]);
      expect(renamed.diagnostics).toEqual([]);
      assert(
        isSome(named.code) && isSome(renamed.code),
        "Expected code from both",
      );
      expect(named.code.value.javascript).toEqual(
        renamed.code.value.javascript,
      );
    });

    it("renders &str as a plain TS string in the .d.ts output, with no reference wrapper", (): void => {
      const result = compile("pub fn first(s: &str) -> &str { s }");
      expect(result.diagnostics).toEqual([]);
      assert(isSome(result.code), "Expected code");
      assert(isSome(result.code.value.typedef), "Expected a typedef");
      expect(result.code.value.typedef.value).toContain(
        "function first(s: string): string",
      );
    });
  });

  describe("CompileOptions.warnDropFlags", (): void => {
    it("accepts the option without erroring and produces no warnings for a program with no conditional-drop sites", (): void => {
      const result = compile(
        `
        fn main() {
          let greeting = "Hello, world!";
          print(greeting);
        }
      `,
        { warnDropFlags: true },
      );
      expect(result.diagnostics).toEqual([]);
      expect(isSome(result.code)).toBe(true);
    });

    const prelude = `
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn loud(id: i32) -> Loud { Loud { id: id } }
      fn take(x: Loud) {}
    `;

    it.each([
      {
        flag: "a value moved on some paths",
        body: "fn f(c: bool) { let x = loud(1); if c { take(x); } }",
        warnings: [
          "`x` needs a runtime drop flag: it is moved on some paths but not others",
        ],
      },
      {
        flag: "a value moved after something that can throw",
        body: "fn f() { let x = loud(1); print(0); take(x); }",
        warnings: [
          "`x` needs a runtime drop flag, only so that it is released if an operation throws",
        ],
      },
      {
        flag: "a field moved on some paths",
        body: "fn f(c: bool) { let p = Pair { a: loud(1), b: loud(2) }; if c { take(p.a); } }",
        warnings: [
          "`p.a` needs a runtime drop flag: it is moved on some paths but not others",
        ],
      },
      {
        flag: "nothing, for a value never moved",
        body: "fn f() { let x = loud(1); print(x.id); }",
        warnings: [],
      },
    ])("reports $flag", ({ body, warnings }) => {
      const result = compile(`${prelude} ${body} fn main() {}`, {
        warnDropFlags: true,
      });

      expect(result.diagnostics.map((d) => messageOf(d))).toEqual(warnings);
      expect(result.diagnostics.map((d) => d.severity)).toEqual(
        warnings.map(() => "warning"),
      );
      expect(isSome(result.code)).toBe(true);
    });

    it("reports no flag unless asked to", (): void => {
      const result = compile(
        `${prelude} fn f(c: bool) { let x = loud(1); if c { take(x); } } fn main() {}`,
      );

      expect(result.diagnostics).toEqual([]);
    });

    it("defaults to false when options is omitted entirely", (): void => {
      const result = compile(`
        fn main() {
          let greeting = "Hello, world!";
          print(greeting);
        }
      `);
      expect(result.diagnostics).toEqual([]);
      expect(isSome(result.code)).toBe(true);
    });
  });
});

describe("bodiless function signatures", (): void => {
  it("rejects a program containing only a top-level bodiless function, without crashing the compiler", (): void => {
    const result = compile("fn f(x: i32) -> i32;");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "a function signature with no body is not allowed as a top-level item",
    );
    expect(isNone(result.code)).toBe(true);
  });

  it("rejects a bodiless main the same way, without crashing the compiler - so the auto-generated main() call never reaches codegen at all", (): void => {
    const result = compile("fn main();");
    expect(result.diagnostics).toHaveLength(1);
    expect(messageOf(result.diagnostics[0])).toBe(
      "a function signature with no body is not allowed as a top-level item",
    );
    expect(isNone(result.code)).toBe(true);
  });
});

describe("trait/impl declarations", (): void => {
  it("erases the trait declaration but emits the impl's method body as a free function", (): void => {
    const result = compile(`
      trait Draw {
        fn draw(&self) -> str;
      }
      struct Point { x: i32, y: i32 }
      impl Draw for Point {
        fn draw(&self) -> str { "point" }
      }
      fn main() {
        print("done");
      }
    `);
    expect(result.diagnostics).toEqual([]);
    assert(isSome(result.code), "Expected the program to compile");
    const { javascript } = result.code.value;
    assert(isSome(javascript), "Expected emitted JavaScript");
    expect(javascript.value).toContain("function main()");
    expect(javascript.value).toContain("function Point$Draw$draw(self)");
    expect(javascript.value).toContain('return "point";');
    expect(javascript.value).not.toContain("trait Draw");
  });
});

/**
 * Runs emitted Slice-1/4 JavaScript in a `new Function` sandbox with a mock
 * `print`, mirroring the conformance suite's `executeHedgeCode`, and returns
 * the captured `print` lines. For the runtime-worded acceptance criteria that
 * a `toContain` shape check alone cannot pin.
 */
function runEmittedJs(javascript: string): string[] {
  const stdout: string[] = [];
  const env = {
    print: (...args: unknown[]): void => {
      stdout.push(args.join(""));
    },
  };
  const body = javascript.startsWith("#!") ? `// ${javascript}` : javascript;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function(...Object.keys(env), body);
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call
  fn(...Object.values(env));
  return stdout;
}

/** What `javascript` prints before it throws, which it is expected to. */
function outputBeforeThrow(javascript: string): string[] {
  const stdout: string[] = [];
  const print = (value: unknown): void => {
    stdout.push(String(value));
  };
  const body = javascript.startsWith("#!") ? `// ${javascript}` : javascript;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function("print", body);
  expect(() => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    run(print);
  }).toThrow();
  return stdout;
}

function emittedJs(source: string): string {
  const result = compile(source);
  expect(result.diagnostics).toEqual([]);
  assert(isSome(result.code), "Expected the program to compile");
  const { javascript } = result.code.value;
  assert(isSome(javascript), "Expected emitted JavaScript");
  return javascript.value;
}

describe("module path codegen", (): void => {
  it("calls the module's function past nested functions named like it and like its alias", (): void => {
    const js = emittedJs(`
      fn helper() -> i32 { 1 }
      fn main() {
        fn helper() -> i32 { 2 }
        fn __hedgeModule_helper() -> i32 { 3 }
        print(self::helper());
        print(helper() + __hedgeModule_helper());
      }
    `);

    expect(runEmittedJs(js)).toEqual(["1", "5"]);
  });
});

describe("generated names beside a static", (): void => {
  it("calls the module's function past a static named like its alias", (): void => {
    const js = emittedJs(`
      fn helper() -> i32 { 1 }
      static __hedgeModule_helper: i32 = 2;
      fn main() {
        fn helper() -> i32 { 9 }
        print(self::helper() + __hedgeModule_helper);
      }
    `);

    expect(runEmittedJs(js)).toEqual(["3"]);
  });

  it("builds a witness beside a static named like the cache helper", (): void => {
    const js = emittedJs(`
      trait Tr { fn a(&self) -> i32; fn d(&self) -> i32 { self.a() } }
      struct P {}
      impl Tr for P { fn a(&self) -> i32 { 5 } }
      struct G<T> { t: T }
      impl<T: Tr> Tr for G<T> { fn a(&self) -> i32 { self.t.a() } }
      fn run<T: Tr>(x: T) -> i32 { G { t: x }.d() }
      static __hedgeCachedWitness: i32 = 2;
      fn main() { print(run(P {}) + __hedgeCachedWitness); }
    `);

    expect(runEmittedJs(js)).toEqual(["7"]);
  });
});

describe("generated names beside a declaration spelled the same", (): void => {
  it.each([
    { spelled: "static P$a", declaration: "static P$a: i32 = 1;", local: "" },
    { spelled: "fn P$a", declaration: "", local: "fn P$a(p: P) -> i32 { 1 }" },
    {
      spelled: "static __witness_Tr_P",
      declaration: "static __witness_Tr_P: i32 = 1;",
      local: "",
    },
    {
      spelled: "fn __witness_Tr_P",
      declaration: "",
      local: "fn __witness_Tr_P() -> i32 { 1 }",
    },
  ])(
    "runs its own methods beside a `$spelled`",
    ({ declaration, local }): void => {
      const js = emittedJs(`
        struct P {}
        impl P { fn a(&self) -> i32 { 5 } }
        trait Tr { fn v(&self) -> i32; }
        impl Tr for P { fn v(&self) -> i32 { 5 } }
        fn call<T: Tr>(t: T) -> i32 { t.v() }
        ${declaration}
        fn main() { ${local} print(P {}.a() + call(P {})); }
      `);

      expect(runEmittedJs(js)).toEqual(["10"]);
    },
  );
});

describe("reading a const or static by module path", (): void => {
  it("inlines the module's const past a local of the same name", (): void => {
    const js = emittedJs(`
      const N: i32 = 4;
      fn main() { let N = 1; print(self::N + package::N + N); }
    `);

    expect(runEmittedJs(js)).toEqual(["9"]);
  });

  it.each([
    { hidden: "a local", setup: "let S = 1;" },
    { hidden: "a nested fn", setup: "fn S() -> i32 { 1 }" },
  ])(
    "reads the module's static past $hidden of the same name",
    ({ setup }): void => {
      const js = emittedJs(`
        static S: i32 = 4;
        fn main() { ${setup} print(self::S + package::S); }
      `);

      expect(runEmittedJs(js)).toEqual(["8"]);
    },
  );
});

describe("method-call codegen", (): void => {
  it("emits an inherent `&self` method as a free function and lowers the call to it", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl Point {
        fn get(&self) -> i32 { self.x }
      }
      fn main() {
        let p = Point { x: 7 };
        print(p.get());
      }
    `);
    expect(js).toContain("function Point$get(self)");
    expect(js).toContain("return self.x;");
    expect(js).toContain("Point$get(p)");
    expect(js).not.toContain("p.get()");
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("threads a witness for a method's own bounded generic parameter, and runs", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.n } }
      struct Holder {}
      impl Holder {
        fn show<U: Draw>(&self, u: U) -> i32 { u.draw() }
      }
      fn main() {
        let h = Holder {};
        print(h.show(P { n: 3 }));
      }
    `);
    expect(js).toContain("function Holder$show(self, u, _witness_U_Draw)");
    expect(js).toContain("return _witness_U_Draw.draw(u);");
    expect(js).toContain("Holder$show(h, ({n: 3");
    expect(js).toContain("__witness_Draw_P)");
    expect(runEmittedJs(js)).toEqual(["3"]);
  });

  it("passes a method's own arguments after the receiver", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl Point {
        fn add(&self, n: i32) -> i32 { self.x + n }
      }
      fn main() {
        let p = Point { x: 7 };
        print(p.add(5));
      }
    `);
    expect(js).toContain("function Point$add(self, n)");
    expect(js).toContain("Point$add(p, 5)");
    expect(runEmittedJs(js)).toEqual(["12"]);
  });

  it("dispatches a trait method on a concrete receiver to the impl's free function", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct Point { x: i32 }
      impl Draw for Point {
        fn draw(&self) -> i32 { self.x }
      }
      fn main() {
        let p = Point { x: 9 };
        print(p.draw());
      }
    `);
    expect(js).toContain("function Point$Draw$draw(self)");
    expect(js).toContain("Point$Draw$draw(p)");
    expect(js).not.toContain("p.draw()");
    expect(runEmittedJs(js)).toEqual(["9"]);
  });

  it("suffixes a generated method free-function name that collides with a user function", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct Point { x: i32 }
      impl Draw for Point { fn draw(&self) -> i32 { self.x } }
      fn Point$Draw$draw() -> i32 { 0 }
      fn main() {
        let p = Point { x: 7 };
        print(p.draw());
        print(Point$Draw$draw());
      }
    `);
    // The user function keeps its name; the generated one is suffixed and the
    // call site follows it.
    expect(js).toMatch(/function Point\$Draw\$draw\(\) \{\s*\n\s*return 0;/);
    expect(js).toContain("function Point$Draw$draw_2(self)");
    expect(js).toContain("Point$Draw$draw_2(p)");
    expect(runEmittedJs(js)).toEqual(["7", "0"]);
  });

  it("suffixes a generated generic inherent method free-function that collides with a user function", (): void => {
    const js = emittedJs(`
      struct Wrapper<T> { value: T }
      impl<T> Wrapper<T> { fn get(&self) -> i32 { 7 } }
      fn Wrapper$get() -> i32 { 0 }
      fn main() {
        let w = Wrapper { value: 7 };
        print(w.get());
        print(Wrapper$get());
      }
    `);
    expect(js).toContain("function Wrapper$get_2(self)");
    expect(js).toContain("Wrapper$get_2(w)");
    expect(runEmittedJs(js)).toEqual(["7", "0"]);
  });

  it("alpha-renames a local that collides with a generated method free-function's name, and still dispatches to the method", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl Point { fn get(&self) -> i32 { self.x } }
      fn main() {
        let Point$get = 0;
        let p = Point { x: 7 };
        print(Point$get);
        print(p.get());
      }
    `);
    expect(js).toContain("function Point$get(self)");
    expect(js).not.toContain("const Point$get = 0;");
    expect(runEmittedJs(js)).toEqual(["0", "7"]);
  });

  it("keeps an inherent method and a trait method on the same type as distinct free functions", (): void => {
    const js = emittedJs(`
      trait Draw { fn describe(&self) -> i32; }
      struct Point { x: i32 }
      impl Point { fn raw(&self) -> i32 { self.x } }
      impl Draw for Point { fn describe(&self) -> i32 { self.x + 1 } }
      fn main() {
        let p = Point { x: 10 };
        print(p.raw());
        print(p.describe());
      }
    `);
    expect(js).toContain("function Point$raw(self)");
    expect(js).toContain("function Point$Draw$describe(self)");
    expect(js).toContain("Point$raw(p)");
    expect(js).toContain("Point$Draw$describe(p)");
    expect(runEmittedJs(js)).toEqual(["10", "11"]);
  });

  it("passes a by-value `self` receiver directly and moves the caller's binding", (): void => {
    const src = `
      struct Point { x: i32 }
      impl Point {
        fn consume(self) -> i32 { self.x }
      }
      fn main() {
        let p = Point { x: 5 };
        print(p.consume());
      }
    `;
    const js = emittedJs(src);
    expect(js).toContain("function Point$consume(self)");
    expect(js).toContain("Point$consume(p)");
    expect(runEmittedJs(js)).toEqual(["5"]);

    const moved = compile(`
      struct Point { x: i32 }
      impl Point { fn consume(self) -> i32 { self.x } }
      fn main() {
        let p = Point { x: 5 };
        let a = p.consume();
        let b = p.consume();
        print(a);
      }
    `);
    expect(
      moved.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(1);
  });

  it("passes an accessor cell for a `&mut self` receiver and mutates the caller's binding", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl Point {
        fn bump(&mut self, n: i32) { self.x = self.x + n; }
      }
      fn main() {
        let mut p = Point { x: 1 };
        p.bump(3);
        print(p.x);
      }
    `);
    expect(js).toContain("function Point$bump(self, n)");
    expect(js).toContain("self.v.x = ((self.v.x + n)|0);");
    expect(js).toMatch(/Point\$bump\(\(\{ get v\(\) \{ return p; \}/);
    expect(runEmittedJs(js)).toEqual(["4"]);
  });

  it("chains a method call on a struct another method returned", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl Point {
        fn twin(&self) -> Point { Point { x: self.x } }
        fn val(&self) -> i32 { self.x }
      }
      fn main() {
        let p = Point { x: 6 };
        print(p.twin().val());
      }
    `);
    expect(js).toContain("Point$val(Point$twin(p))");
    expect(runEmittedJs(js)).toEqual(["6"]);
  });

  it("emits one free function however many sites call the method", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct Point { x: i32 }
      impl Draw for Point { fn draw(&self) -> i32 { self.x } }
      fn main() {
        let p = Point { x: 1 };
        let q = Point { x: 2 };
        print(p.draw());
        print(q.draw());
      }
    `);
    expect(js.match(/function Point\$Draw\$draw\b/g)).toHaveLength(1);
  });

  it("does not emit a broken call for an unresolved method, reporting one error", (): void => {
    const result = compile(`
      struct Point { x: i32 }
      fn main() {
        let p = Point { x: 1 };
        print(p.nope());
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TYPE-012");
    expect(isNone(result.code)).toBe(true);
  });

  it("lowers a method call nested in an `if` branch and a struct field initializer", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      struct Wrap { p: Point }
      impl Point { fn get(&self) -> i32 { self.x } }
      fn main() {
        let p = Point { x: 4 };
        let w = Wrap { p: Point { x: p.get() } };
        if p.get() == 4 { print(w.p.x); }
      }
    `);
    expect(runEmittedJs(js)).toEqual(["4"]);
  });

  it("lowers a method that reads a `$`-containing field name", (): void => {
    const js = emittedJs(`
      struct P { x$1: i32 }
      impl P { fn get(&self) -> i32 { self.x$1 } }
      fn main() {
        let p = P { x$1: 8 };
        print(p.get());
      }
    `);
    expect(js).toContain("return self.x$1;");
    expect(runEmittedJs(js)).toEqual(["8"]);
  });

  it("emits a block-local impl's method as a top-level free function", (): void => {
    const js = emittedJs(`
      struct Widget { n: i32 }
      fn build() -> i32 {
        impl Widget { fn size(&self) -> i32 { self.n } }
        let w = Widget { n: 3 };
        w.size()
      }
      fn main() { print(build()); }
    `);
    expect(js).toContain("function Widget$size(self)");
    expect(js).toContain("Widget$size(w)");
    expect(runEmittedJs(js)).toEqual(["3"]);
  });

  it("emits a method body for an impl declared inside an `if` block", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      fn main() {
        if true {
          struct Local { n: i32 }
          impl Draw for Local { fn draw(&self) -> i32 { self.n } }
          let x = Local { n: 42 };
          print(x.draw());
        }
      }
    `);
    expect(js).toContain("function Local$Draw$draw(self)");
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("emits a method body for an impl declared inside a `match` arm", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      fn pick(n: i32) -> i32 {
        match n {
          0 => {
            struct L { v: i32 }
            impl Draw for L { fn draw(&self) -> i32 { self.v } }
            let l = L { v: 7 };
            l.draw()
          }
          _ => 1,
        }
      }
      fn main() { print(pick(0)); }
    `);
    expect(js).toContain("function L$Draw$draw(self)");
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("keeps a block-local struct's method distinct from a shadowed top-level struct's", (): void => {
    const result = compile(`
      struct Point { x: i32 }
      impl Point { fn get(&self) -> i32 { self.x } }
      fn inner() -> i32 {
        struct Point { y: i32 }
        impl Point { fn get(&self) -> i32 { self.y } }
        let p = Point { y: 9 };
        p.get()
      }
      fn main() {
        let p = Point { x: 4 };
        print(p.get());
        print(inner());
      }
    `);
    assert(isSome(result.code), "Expected the program to compile");
    const { javascript } = result.code.value;
    assert(isSome(javascript), "Expected emitted JavaScript");
    const js = javascript.value;
    expect(js).toContain("function Point$get(self)");
    expect(js).toContain("function Point$get_2(self)");
    expect(runEmittedJs(js)).toEqual(["4", "9"]);
  });

  it("disposes an owned local declared inside a method body at method-scope end", (): void => {
    const js = emittedJs(`
      struct Res { fd: i32 }
      impl Drop for Res { fn drop(&mut self) { print(self.fd); } }
      struct Holder { x: i32 }
      impl Holder {
        fn work(&self) -> i32 { let r = Res { fd: 1 }; self.x }
      }
      fn main() { let h = Holder { x: 5 }; print(h.work()); }
    `);
    expect(js).toMatch(/function Holder\$work\(self\) \{\s*\n\s*using r = /);
    expect(runEmittedJs(js)).toEqual(["1", "5"]);
  });

  it("calls `Trait$m$default` for a trait default method the impl does not override, and runs", (): void => {
    const js = emittedJs(`
      trait Greet { fn hello(&self) -> i32 { 42 } }
      struct P { x: i32 }
      impl Greet for P {}
      fn main() { let p = P { x: 1 }; print(p.hello()); }
    `);
    expect(js).toContain("Greet$hello$default(p, __witness_Greet_P)");
    expect(js).not.toContain("p.hello()");
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("keeps method free functions out of the emitted `.d.ts`", (): void => {
    const result = compile(`
      struct Counter { n: i32 }
      impl Counter { fn value(&self) -> i32 { self.n } }
      pub fn read(c: Counter) -> i32 { c.value() }
      fn main() { print(read(Counter { n: 1 })); }
    `);
    expect(result.diagnostics).toEqual([]);
    assert(isSome(result.code), "Expected the program to compile");
    const { typedef } = result.code.value;
    assert(isSome(typedef), "Expected an emitted .d.ts");
    expect(typedef.value).toContain("read");
    expect(typedef.value).not.toContain("Counter$value");
    expect(typedef.value).not.toContain("$");
  });
});

describe("== / != on a type with a PartialEq impl", (): void => {
  it("lowers `==` on a struct to a call of the impl's `eq` free function and runs it", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl PartialEq for Point {
        fn eq(&self, other: &Self) -> bool { self.x == other.x }
      }
      fn main() {
        let a = Point { x: 3 };
        let b = Point { x: 3 };
        if a == b { print("equal"); }
      }
    `);
    expect(js).toContain("Point$PartialEq$eq(a, b)");
    expect(js).not.toContain("a.eq(b)");
    expect(js).not.toContain("a === b");
    expect(runEmittedJs(js)).toEqual(["equal"]);
  });

  it("lowers `!=` on a struct to a negated call of the impl's `eq` free function and runs it", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl PartialEq for Point {
        fn eq(&self, other: &Self) -> bool { self.x == other.x }
      }
      fn main() {
        let a = Point { x: 3 };
        let b = Point { x: 4 };
        if a != b { print("different"); }
      }
    `);
    expect(js).toContain("!Point$PartialEq$eq(a, b)");
    expect(js).not.toContain("a.eq(b)");
    expect(runEmittedJs(js)).toEqual(["different"]);
  });

  it("lowers `==` on an enum to a call of the impl's `eq` free function and runs it", (): void => {
    const js = emittedJs(`
      enum Dir { N, S }
      impl PartialEq for Dir {
        fn eq(&self, other: &Self) -> bool { true }
      }
      fn main() {
        let a = Dir::N;
        let b = Dir::S;
        if a == b { print("same tag"); }
      }
    `);
    expect(js).toContain("Dir$PartialEq$eq(a, b)");
    expect(js).not.toContain("a.eq(b)");
    expect(runEmittedJs(js)).toEqual(["same tag"]);
  });

  it("lowers `==` on `&Point` operands to a call of the `eq` free function", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { true } }
      fn eq_refs(a: &Point, b: &Point) -> bool { a == b }
      fn main() { print("done"); }
    `);
    expect(js).toContain("Point$PartialEq$eq(a, b)");
    expect(js).not.toContain("a.eq(b)");
  });

  it("dispatches `==` on a `PartialEq`-bound generic parameter through the witness", (): void => {
    const js = emittedJs(`
      fn same<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn main() { print("done"); }
    `);
    expect(js).toContain("_witness_T_PartialEq.eq(a, b)");
    expect(js).not.toContain("a.eq(b)");
  });

  it("dispatches `==` on a type whose `PartialEq` comes only from a blanket impl, threading the receiver's own bound witness", (): void => {
    const js = emittedJs(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl<T: Marker> PartialEq for T { fn eq(&self, other: &Self) -> bool { true } }
      fn main() {
        let a = W { n: 1 };
        let b = W { n: 2 };
        if a == b { print("done"); }
      }
    `);
    expect(js).toContain(
      "function PartialEq$eq$blanket(self, other, _witness_T_Marker)",
    );
    expect(runEmittedJs(js)).toEqual(["done"]);
  });
});

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("ordering operators on a type with a PartialOrd impl", (): void => {
  const POINT_PARTIAL_ORD = `
    struct Point { x: i32 }
    impl PartialEq for Point { fn eq(&self, other: &Self) -> bool { self.x == other.x } }
    impl PartialOrd for Point {
      fn partial_cmp(&self, other: &Self) -> Ordering {
        if self.x < other.x { Ordering::Less }
        else if self.x > other.x { Ordering::Greater }
        else { Ordering::Equal }
      }
    }
  `;

  it("lowers `<` on a struct to a tag comparison against the impl's `partial_cmp` free function and runs it", (): void => {
    const js = emittedJs(`
      ${POINT_PARTIAL_ORD}
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        if a < b { print("less"); }
      }
    `);
    expect(js).toContain('Point$PartialOrd$partial_cmp(a, b).tag === "Less"');
    expect(runEmittedJs(js)).toEqual(["less"]);
  });

  it("lowers `>` on a struct to a tag comparison against the impl's `partial_cmp` free function and runs it", (): void => {
    const js = emittedJs(`
      ${POINT_PARTIAL_ORD}
      fn main() {
        let a = Point { x: 2 };
        let b = Point { x: 1 };
        if a > b { print("greater"); }
      }
    `);
    expect(js).toContain(
      'Point$PartialOrd$partial_cmp(a, b).tag === "Greater"',
    );
    expect(runEmittedJs(js)).toEqual(["greater"]);
  });

  it("lowers `<=` on a struct to a single `partial_cmp` call checked against Less or Equal, and runs correctly for both", (): void => {
    const lessJs = emittedJs(`
      ${POINT_PARTIAL_ORD}
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 2 };
        if a <= b { print("le"); }
      }
    `);
    expect(countOccurrences(lessJs, "Point$PartialOrd$partial_cmp(a, b)")).toBe(
      1,
    );
    expect(runEmittedJs(lessJs)).toEqual(["le"]);

    const equalJs = emittedJs(`
      ${POINT_PARTIAL_ORD}
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 1 };
        if a <= b { print("le"); }
      }
    `);
    expect(runEmittedJs(equalJs)).toEqual(["le"]);
  });

  it("lowers `>=` on a struct to a single `partial_cmp` call checked against Greater or Equal, and runs correctly for both", (): void => {
    const greaterJs = emittedJs(`
      ${POINT_PARTIAL_ORD}
      fn main() {
        let a = Point { x: 2 };
        let b = Point { x: 1 };
        if a >= b { print("ge"); }
      }
    `);
    expect(
      countOccurrences(greaterJs, "Point$PartialOrd$partial_cmp(a, b)"),
    ).toBe(1);
    expect(runEmittedJs(greaterJs)).toEqual(["ge"]);

    const equalJs = emittedJs(`
      ${POINT_PARTIAL_ORD}
      fn main() {
        let a = Point { x: 1 };
        let b = Point { x: 1 };
        if a >= b { print("ge"); }
      }
    `);
    expect(runEmittedJs(equalJs)).toEqual(["ge"]);
  });

  it("lowers `<` on an enum to a tag comparison against the impl's `partial_cmp` free function and runs it", (): void => {
    const js = emittedJs(`
      enum Dir { N, S }
      impl PartialEq for Dir { fn eq(&self, other: &Self) -> bool { true } }
      impl PartialOrd for Dir {
        fn partial_cmp(&self, other: &Self) -> Ordering { Ordering::Less }
      }
      fn main() {
        let a = Dir::N;
        let b = Dir::S;
        if a < b { print("less"); }
      }
    `);
    expect(js).toContain('Dir$PartialOrd$partial_cmp(a, b).tag === "Less"');
    expect(runEmittedJs(js)).toEqual(["less"]);
  });

  it("lowers `<` on `&Point` operands to a call of the `partial_cmp` free function", (): void => {
    const js = emittedJs(`
      ${POINT_PARTIAL_ORD}
      fn less_refs(a: &Point, b: &Point) -> bool { a < b }
      fn main() { print("done"); }
    `);
    expect(js).toContain('Point$PartialOrd$partial_cmp(a, b).tag === "Less"');
  });

  it("dispatches `<` on a `PartialOrd`-bound generic parameter through the witness", (): void => {
    const js = emittedJs(`
      fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
      fn main() { print("done"); }
    `);
    expect(js).toContain(
      '_witness_T_PartialOrd.partial_cmp(a, b).tag === "Less"',
    );
  });
});

describe("- / ! on a type with a Neg/Not impl", (): void => {
  it("lowers `-` on a struct to a call of the impl's `neg` free function and runs it", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = Self;
        fn neg(self) -> Self::Output { Point { x: -self.x } }
      }
      fn main() {
        let p = Point { x: 3 };
        let q = -p;
        print(q.x);
      }
    `);
    expect(js).toContain("Point$Neg$neg(p)");
    expect(js).not.toContain("p.neg()");
    expect(runEmittedJs(js)).toEqual(["-3"]);
  });

  it("lowers `!` on a struct to a call of the impl's `not` free function and runs it", (): void => {
    const js = emittedJs(`
      struct Flag { on: bool }
      impl Not for Flag {
        type Output = Self;
        fn not(self) -> Self::Output { Flag { on: !self.on } }
      }
      fn main() {
        let f = Flag { on: true };
        let g = !f;
        print(g.on);
      }
    `);
    expect(js).toContain("Flag$Not$not(f)");
    expect(js).not.toContain("f.not()");
    expect(runEmittedJs(js)).toEqual(["false"]);
  });

  it("lowers `-` on an enum to a call of the impl's `neg` free function and runs it", (): void => {
    const js = emittedJs(`
      enum Dir { N, S }
      impl Neg for Dir {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn main() {
        let a = Dir::N;
        let b = -a;
        print("done");
      }
    `);
    expect(js).toContain("Dir$Neg$neg(a)");
    expect(js).not.toContain("a.neg()");
    expect(runEmittedJs(js)).toEqual(["done"]);
  });

  it("lowers `-` on a `&Point` operand to a call of the `neg` free function", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl Neg for Point {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn negate(a: &Point) -> Point { -a }
      fn main() { print("done"); }
    `);
    expect(js).toContain("Point$Neg$neg(a)");
    expect(js).not.toContain("a.neg()");
  });

  it("dispatches `-` on a `Neg`-bound generic parameter through the witness", (): void => {
    const js = emittedJs(`
      fn negate<T: Neg>(x: T) -> T { -x }
      fn main() { print("done"); }
    `);
    expect(js).toContain("_witness_T_Neg.neg(x)");
    expect(js).not.toContain("x.neg()");
  });

  it("dispatches `-` on a type whose `Neg` comes only from a blanket impl, threading the receiver's own bound witness", (): void => {
    const js = emittedJs(`
      trait Marker {}
      struct W { n: i32 }
      impl Marker for W {}
      impl<T: Marker> Neg for T {
        type Output = Self;
        fn neg(self) -> Self::Output { self }
      }
      fn main() {
        let a = W { n: 1 };
        let b = -a;
        print("done");
      }
    `);
    expect(js).toContain("function Neg$neg$blanket(self, _witness_T_Marker)");
    expect(runEmittedJs(js)).toEqual(["done"]);
  });
});

describe("compound-assignment operators lowering through an Assign-family impl", (): void => {
  it("lowers `a += b` on a struct to a call to its impl of `AddAssign`", (): void => {
    const js = emittedJs(`
      struct V { x: i32 }
      impl AddAssign for V {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a += b;
        print("done");
      }
    `);
    expect(js).toContain("V$AddAssign$add_assign(");
  });

  it("lowers `a &= b` on a struct to a call to its impl of `BitAndAssign`", (): void => {
    const js = emittedJs(`
      struct V { x: i32 }
      impl BitAndAssign for V {
        fn bitand_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a &= b;
        print("done");
      }
    `);
    expect(js).toContain("V$BitAndAssign$bitand_assign(");
  });

  it("lowers `a <<= b` on a struct to a call to its impl of `ShlAssign`", (): void => {
    const js = emittedJs(`
      struct V { x: i32 }
      impl ShlAssign for V {
        fn shl_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let mut a = V { x: 1 };
        let b = V { x: 2 };
        a <<= b;
        print("done");
      }
    `);
    expect(js).toContain("V$ShlAssign$shl_assign(");
  });

  it("lowers `a += b` on an enum to a call to its impl of `AddAssign`", (): void => {
    const js = emittedJs(`
      enum Counter { Zero, One }
      impl AddAssign for Counter {
        fn add_assign(&mut self, rhs: Self) {}
      }
      fn main() {
        let mut a = Counter::Zero;
        let b = Counter::One;
        a += b;
        print("done");
      }
    `);
    expect(js).toContain("Counter$AddAssign$add_assign(");
  });

  it("lowers `a += b` on an `AddAssign`-bound generic parameter through its witness", (): void => {
    const js = emittedJs(`
      fn add_into<T: AddAssign>(mut a: T, b: T) { a += b; }
      fn main() { print("done"); }
    `);
    expect(js).toContain("_witness_T_AddAssign.add_assign(");
  });

  it("leaves native `i32` compound assignment as a plain assignment, not a method call", (): void => {
    const js = emittedJs(`
      fn main() {
        let mut x: i32 = 1;
        x += 1;
        print(x);
      }
    `);
    expect(js).not.toContain(".add_assign(");
  });
});

describe("native compound-assignment shift codegen", (): void => {
  it("runs `x <<= n;` on an i64 shifted by an independently-typed i32 amount without a BigInt/Number mix error", (): void => {
    const js = emittedJs(`
      fn _(mut x: i64, n: i32) { x <<= n; print(x); }
      fn main() { _(1, 2); }
    `);
    expect(runEmittedJs(js)).toEqual(["4"]);
  });

  it("runs `x >>= n;` on a u64 shifted by an independently-typed i32 amount without a BigInt/Number mix error", (): void => {
    const js = emittedJs(`
      fn _(mut x: u64, n: i32) { x >>= n; print(x); }
      fn main() { _(8, 2); }
    `);
    expect(runEmittedJs(js)).toEqual(["2"]);
  });
});

describe("generic witness codegen", (): void => {
  it("appends a hidden witness parameter for each of a generic function's trait bounds", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      fn draw_all<T: Draw>(t: &T) -> i32 { t.draw() }
      fn main() { print(0); }
    `);
    expect(js).toContain("function draw_all(t, _witness_T_Draw)");
  });

  it("alpha-renames a body-local that collides with the hidden witness parameter's name, and runs", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.n } }
      fn f<T: Draw>(t: &T) -> i32 {
        let _witness_T_Draw = 5;
        _witness_T_Draw + t.draw()
      }
      fn main() {
        let p = P { n: 9 };
        print(f(&p));
      }
    `);
    expect(js).toContain("_witness_T_Draw.draw(t)");
    expect(js).not.toContain("_witness_T_Draw$1.draw(t)");
    expect(runEmittedJs(js)).toEqual(["14"]);
  });

  it("alpha-renames a local declared before a generic call that collides with the hoisted witness const's name", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.n } }
      fn render<T: Draw>(t: T) -> i32 { t.draw() }
      fn main() {
        let __witness_Draw_P = 99;
        print(__witness_Draw_P);
        print(render(P { n: 3 }));
      }
    `);
    expect(js).toContain("const __witness_Draw_P = {draw: P$Draw$draw};");
    expect(js).toContain("const __witness_Draw_P$1 = 99;");
    expect(js).toContain("render(({n: 3");
    expect(runEmittedJs(js)).toEqual(["99", "3"]);
  });

  it("dispatches a trait method on a bound type parameter through its witness", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      fn draw_all<T: Draw>(t: &T) -> i32 { t.draw() }
      fn main() { print(0); }
    `);
    expect(js).toContain("return _witness_T_Draw.draw(t);");
    expect(js).not.toContain("t.draw()");
  });

  it("passes a hoisted witness object at a generic call site and runs end-to-end", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { x: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.x } }
      fn draw_all<T: Draw>(t: &T) -> i32 { t.draw() }
      fn main() {
        let p = P { x: 7 };
        print(draw_all(&p));
      }
    `);
    expect(js).toContain("const __witness_Draw_P = {draw: P$Draw$draw};");
    expect(js).toContain("draw_all(p, __witness_Draw_P)");
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("appends one witness parameter per bound, in bound order", (): void => {
    const js = emittedJs(`
      trait A { fn a(&self) -> i32; }
      trait B { fn b(&self) -> i32; }
      fn use_both<T: A + B>(t: &T) -> i32 { t.a() + t.b() }
      fn main() { print(0); }
    `);
    expect(js).toContain("function use_both(t, _witness_T_A, _witness_T_B)");
    expect(js).toContain("_witness_T_A.a(t)");
    expect(js).toContain("_witness_T_B.b(t)");
  });

  it("orders witness parameters by type parameter, then bound", (): void => {
    const js = emittedJs(`
      trait A { fn a(&self) -> i32; }
      trait B { fn b(&self) -> i32; }
      fn pair<T: A, U: B>(t: &T, u: &U) -> i32 { t.a() + u.b() }
      fn main() { print(0); }
    `);
    expect(js).toContain("function pair(t, u, _witness_T_A, _witness_U_B)");
  });

  it("forwards a caller's own witness to a nested generic call", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { x: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.x } }
      fn inner<U: Draw>(u: &U) -> i32 { u.draw() }
      fn outer<T: Draw>(t: &T) -> i32 { inner(t) }
      fn main() { let p = P { x: 5 }; print(outer(&p)); }
    `);
    expect(js).toContain("function outer(t, _witness_T_Draw)");
    expect(js).toContain("inner(t, _witness_T_Draw)");
    expect(runEmittedJs(js)).toEqual(["5"]);
  });

  it("forwards a witness two hops through nested generic calls", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { x: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.x } }
      fn deepest<A: Draw>(a: &A) -> i32 { a.draw() }
      fn middle<B: Draw>(b: &B) -> i32 { deepest(b) }
      fn top<C: Draw>(c: &C) -> i32 { middle(c) }
      fn main() { let p = P { x: 3 }; print(top(&p)); }
    `);
    expect(js).toContain("middle(b, _witness_B_Draw)");
    expect(js).toContain("deepest(b, _witness_B_Draw)");
    expect(runEmittedJs(js)).toEqual(["3"]);
  });

  it.each([
    { spelling: "omitted", impl: "impl Convert for P" },
    { spelling: "explicit", impl: "impl Convert<Marker<i32>> for P" },
  ])(
    "forwards the witness through a trait method whose bound names a later trait with a defaulted argument, impl spelled $spelling",
    ({ impl }): void => {
      const js = emittedJs(`
        struct Marker<T = i32>(T);
        trait Use { fn call<C: Convert>(&self, c: &C) -> i32; }
        trait Convert<U = Marker> { fn conv(&self) -> i32; }
        struct P { n: i32 }
        struct Q { n: i32 }
        ${impl} { fn conv(&self) -> i32 { self.n } }
        impl Use for Q { fn call<C: Convert>(&self, c: &C) -> i32 { c.conv() } }
        fn f<M: Use, C: Convert>(m: &M, c: &C) -> i32 { m.call(c) }
        fn main() { let q = Q { n: 1 }; let p = P { n: 7 }; print(f(&q, &p)); }
      `);
      expect(runEmittedJs(js)).toEqual(["7"]);
    },
  );

  it("forwards the matching instantiation's own witness when a type parameter is bound twice to the same parameterized trait", (): void => {
    const js = emittedJs(`
      trait Tag<T> { fn tag(&self) -> str; }
      struct P { x: i32 }
      impl Tag<i32> for P { fn tag(&self) -> str { "int" } }
      impl Tag<str> for P { fn tag(&self) -> str { "string" } }
      fn use_i32<U: Tag<i32>>(u: &U) -> str { u.tag() }
      fn use_str<U: Tag<str>>(u: &U) -> str { u.tag() }
      fn outer<T: Tag<i32> + Tag<str>>(t: &T) {
        print(use_i32(t));
        print(use_str(t));
      }
      fn main() { let p = P { x: 0 }; outer(&p); }
    `);
    expect(runEmittedJs(js)).toEqual(["int", "string"]);
  });

  it("forwards the matching instantiation's own witness when two bound type arguments sanitize to the same raw name", (): void => {
    const js = emittedJs(`
      struct Wrapper<T> { v: T }
      struct Wrapper_i32_ { v: i32 }
      struct P { n: i32 }
      trait Convert<T> { fn convert(&self) -> str; }
      impl Convert<Wrapper<i32>> for P { fn convert(&self) -> str { "nested" } }
      impl Convert<Wrapper_i32_> for P { fn convert(&self) -> str { "flat" } }
      fn use_nested<U: Convert<Wrapper<i32>>>(u: &U) -> str { u.convert() }
      fn use_flat<U: Convert<Wrapper_i32_>>(u: &U) -> str { u.convert() }
      fn outer<T: Convert<Wrapper<i32>> + Convert<Wrapper_i32_>>(t: &T) {
        print(use_nested(t));
        print(use_flat(t));
      }
      fn main() { let p = P { n: 0 }; outer(&p); }
    `);
    expect(runEmittedJs(js)).toEqual(["nested", "flat"]);
  });

  it("does not collide two instantiations of a multi-argument trait bound into the same raw witness parameter name", (): void => {
    const js = emittedJs(`
      trait Convert<X, Y> { fn tag(&self) -> str; }
      fn outer<A_B, C, A, B_C, T: Convert<A_B, C> + Convert<A, B_C>>(t: &T) {}
      fn main() {}
    `);
    expect(js).not.toContain(
      "_witness_T_Convert_A_B_C, _witness_T_Convert_A_B_C$1",
    );
  });

  it("resolves a generic inherent method's own bound witness from the receiver's matched target arguments", (): void => {
    const js = emittedJs(`
      trait Convert<T> { fn convert(&self) -> T; }
      struct Pair<A, B> { a: A, b: B }
      struct P { n: i32 }
      impl Convert<i32> for P { fn convert(&self) -> i32 { self.n } }
      impl<A: Convert<B>, B> Pair<A, B> { fn first(&self) -> B { self.a.convert() } }
      fn main() {
        let pair = Pair { a: P { n: 7 }, b: 0 };
        print(pair.first());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("dispatches through the requested instantiation's own witness methods, not an earlier unrelated one", (): void => {
    const js = emittedJs(`
      trait Tag<T> { fn tag(&self) -> str { "default" } }
      trait Show { fn show(&self) -> str; }
      struct P { v: i32 }
      impl Tag<i32> for P {}
      impl Tag<str> for P { fn tag(&self) -> str { "string" } }
      impl<T: Tag<str>> Show for T { fn show(&self) -> str { self.tag() } }
      fn main() { let p = P { v: 0 }; print(p.show()); }
    `);
    expect(runEmittedJs(js)).toEqual(["string"]);
  });

  it("emits one JS function for a bounded generic instantiated at two concrete types", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct A { n: i32 }
      struct B { n: i32 }
      impl Draw for A { fn draw(&self) -> i32 { self.n } }
      impl Draw for B { fn draw(&self) -> i32 { self.n + 1 } }
      fn run<T: Draw>(t: &T) -> i32 { t.draw() }
      fn main() {
        let a = A { n: 10 };
        let b = B { n: 20 };
        print(run(&a));
        print(run(&b));
      }
    `);
    expect(js.match(/function run\b/g)).toHaveLength(1);
    expect(runEmittedJs(js)).toEqual(["10", "21"]);
  });

  it("emits one JS function with no witness parameter for an unbounded generic at two types", (): void => {
    const js = emittedJs(`
      fn id<T>(x: T) -> T { x }
      fn main() { print(id(1)); print(id(2)); }
    `);
    expect(js).toContain("function id(x)");
    expect(js).not.toContain("_witness");
    expect(js.match(/function id\b/g)).toHaveLength(1);
    expect(runEmittedJs(js)).toEqual(["1", "2"]);
  });

  it("keeps witness parameters out of a `pub` generic function's `.d.ts`", (): void => {
    const result = compile(`
      trait Draw { fn draw(&self) -> i32; }
      pub fn draw_all<T: Draw>(t: &T) -> i32 { t.draw() }
      fn main() { print(0); }
    `);
    assert(isSome(result.code), "Expected the program to compile");
    const { typedef } = result.code.value;
    assert(isSome(typedef), "Expected a .d.ts");
    expect(typedef.value).not.toContain("_witness");
  });

  it("dispatches a concrete receiver's call to a blanket-provided method, threading the receiver's own bound witness", (): void => {
    const js = emittedJs(`
      trait A { fn value(&self) -> i32; }
      trait B { fn f(&self) -> i32; }
      struct Point { x: i32 }
      impl A for Point { fn value(&self) -> i32 { self.x } }
      impl<T: A> B for T { fn f(&self) -> i32 { self.value() + 1 } }
      fn main() { print(Point { x: 41 }.f()); }
    `);
    expect(js).toContain("function B$f$blanket(self, _witness_T_A)");
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("dispatches a concrete receiver's call to a blanket-provided method threading two bound witnesses", (): void => {
    const js = emittedJs(`
      trait A { fn a_value(&self) -> i32; }
      trait C { fn c_value(&self) -> i32; }
      trait B { fn f(&self) -> i32; }
      struct Point { x: i32, y: i32 }
      impl A for Point { fn a_value(&self) -> i32 { self.x } }
      impl C for Point { fn c_value(&self) -> i32 { self.y } }
      impl<T: A + C> B for T {
        fn f(&self) -> i32 { self.a_value() + self.c_value() }
      }
      fn main() { print(Point { x: 40, y: 2 }.f()); }
    `);
    expect(js).toContain(
      "function B$f$blanket(self, _witness_T_A, _witness_T_C)",
    );
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("dispatches a concrete receiver's call to a blanket-provided trait's own unoverridden default method", (): void => {
    const js = emittedJs(`
      trait A {}
      trait B {
        fn f(&self) -> i32;
        fn g(&self) -> i32 { self.f() + 1 }
      }
      struct Point { x: i32 }
      impl A for Point {}
      impl<T: A> B for T { fn f(&self) -> i32 { 41 } }
      fn main() { print(Point { x: 0 }.g()); }
    `);
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("threads a witness for a trait-provided method's own bounded generic parameter through a generic receiver's own witness dispatch", (): void => {
    const js = emittedJs(`
      trait C { fn c_val(&self) -> i32; }
      trait B { fn f<U: C>(&self, u: U) -> i32; }
      struct Point { x: i32 }
      struct Helper { y: i32 }
      impl C for Helper { fn c_val(&self) -> i32 { self.y } }
      impl B for Point { fn f<U: C>(&self, u: U) -> i32 { self.x + u.c_val() } }
      fn call_it<T: B>(t: T, h: Helper) -> i32 { t.f(h) }
      fn main() { print(call_it(Point { x: 40 }, Helper { y: 2 })); }
    `);
    expect(js).toContain("_witness_T_B.f(t, h, __witness_C_Helper)");
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("threads a witness for a blanket-provided method's own bounded generic parameter through a witness-object closure slot, in the callee's own parameter order", (): void => {
    const js = emittedJs(`
      trait A { fn a(&self) -> i32; }
      trait C { fn c_val(&self) -> i32; }
      trait B { fn f<U: C>(&self, u: U) -> i32; }
      struct Point { x: i32 }
      struct Helper { y: i32 }
      impl A for Point { fn a(&self) -> i32 { self.x } }
      impl C for Helper { fn c_val(&self) -> i32 { self.y } }
      impl<T: A> B for T { fn f<U: C>(&self, u: U) -> i32 { self.a() + u.c_val() } }
      fn call_it<X: B>(x: X, h: Helper) -> i32 { x.f(h) }
      fn main() { print(call_it(Point { x: 40 }, Helper { y: 2 })); }
    `);
    expect(js).toContain(
      "function B$f$blanket(self, u, _witness_T_A, _witness_U_C)",
    );
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("threads a witness for a default method's own bounded generic parameter through a witness-object closure slot, in the callee's own parameter order", (): void => {
    const js = emittedJs(`
      trait C { fn c_val(&self) -> i32; }
      trait B {
        fn f(&self) -> i32;
        fn g<U: C>(&self, u: U) -> i32 { self.f() + u.c_val() }
      }
      struct Point { x: i32 }
      struct Helper { y: i32 }
      impl C for Helper { fn c_val(&self) -> i32 { self.y } }
      impl B for Point { fn f(&self) -> i32 { self.x } }
      fn call_it<X: B>(x: X, h: Helper) -> i32 { x.g(h) }
      fn main() { print(call_it(Point { x: 40 }, Helper { y: 2 })); }
    `);
    expect(js).toContain(
      "function B$g$default(self, u, _witness_Self_B, _witness_U_C)",
    );
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("threads both a default method's own Self witness and its own bounded generic parameter's witness, in that order", (): void => {
    const js = emittedJs(`
      trait C { fn c_val(&self) -> i32; }
      trait B {
        fn f(&self) -> i32;
        fn g<U: C>(&self, u: U) -> i32 { self.f() + u.c_val() }
      }
      struct Point { x: i32 }
      struct Helper { y: i32 }
      impl C for Helper { fn c_val(&self) -> i32 { self.y } }
      impl B for Point { fn f(&self) -> i32 { self.x } }
      fn main() { print(Point { x: 40 }.g(Helper { y: 2 })); }
    `);
    expect(js).toContain(
      "function B$g$default(self, u, _witness_Self_B, _witness_U_C)",
    );
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("composes a witness through two levels of nested blanket impls", (): void => {
    const js = emittedJs(`
      trait A { fn a(&self) -> i32; }
      trait B { fn b(&self) -> i32; }
      trait C { fn c(&self) -> i32; }
      struct Point { x: i32 }
      impl A for Point { fn a(&self) -> i32 { self.x } }
      impl<T: A> B for T { fn b(&self) -> i32 { self.a() + 1 } }
      impl<T: B> C for T { fn c(&self) -> i32 { self.b() + 1 } }
      fn main() { print(Point { x: 40 }.c()); }
    `);
    expect(js).toContain("function C$c$blanket(self, _witness_T_B)");
    expect(js).toContain("function B$b$blanket(self, _witness_T_A)");
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("emits a blanket impl's free function once, reused across two different concrete types", (): void => {
    const js = emittedJs(`
      trait A { fn a(&self) -> i32; }
      trait B { fn f(&self) -> i32; }
      struct P { x: i32 }
      struct Q { y: i32 }
      impl A for P { fn a(&self) -> i32 { self.x } }
      impl A for Q { fn a(&self) -> i32 { self.y } }
      impl<T: A> B for T { fn f(&self) -> i32 { self.a() } }
      fn main() {
        print(P { x: 1 }.f());
        print(Q { y: 2 }.f());
      }
    `);
    expect(countOccurrences(js, "function B$f$blanket")).toBe(1);
    expect(js).toContain("__witness_A_P");
    expect(js).toContain("__witness_A_Q");
    expect(runEmittedJs(js)).toEqual(["1", "2"]);
  });

  it("does not collide two blanket impls' free functions for different instantiations of the same parameterized trait", (): void => {
    const js = emittedJs(`
      trait Tag<T> { fn tag(&self) -> str; }
      impl<T> Tag<i32> for T { fn tag(&self) -> str { "int" } }
      impl<T> Tag<str> for T { fn tag(&self) -> str { "string" } }
      fn main() { print(0); }
    `);
    expect(js).toContain("function Tag$tag$blanket(self)");
    expect(js).toContain("function Tag$tag$blanket_2(self)");
    expect(countOccurrences(js, 'return "int";')).toBe(1);
    expect(countOccurrences(js, 'return "string";')).toBe(1);
  });

  it("resolves a parameterized blanket impl's method return type to its own requested trait argument, not the trait's abstract parameter", (): void => {
    const js = emittedJs(`
      trait Convert<U> { fn convert(&self) -> U; }
      struct P { x: i32 }
      impl<T> Convert<i32> for T { fn convert(&self) -> i32 { 99 } }
      fn main() { let v: i32 = P { x: 1 }.convert(); print(v); }
    `);
    expect(runEmittedJs(js)).toEqual(["99"]);
  });

  it("dispatches a concrete-receiver method call to a generic-target impl's own reserved name, not a colliding user function", (): void => {
    const js = emittedJs(`
      struct Wrapper<T> { v: T }
      trait Greet { fn hello(&self) -> i32; }
      impl<T> Greet for Wrapper<T> { fn hello(&self) -> i32 { 1 } }
      fn Wrapper$Greet$hello() -> i32 { 99 }
      fn main() {
        let w = Wrapper { v: 5 };
        print(w.hello());
        print(Wrapper$Greet$hello());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["1", "99"]);
  });

  it("dispatches a witness slot for a generic-target impl's own reserved name, not a colliding user function", (): void => {
    const js = emittedJs(`
      struct Wrapper<T> { v: T }
      trait Greet { fn hello(&self) -> i32; }
      impl<T> Greet for Wrapper<T> { fn hello(&self) -> i32 { 1 } }
      fn Wrapper$Greet$hello() -> i32 { 99 }
      fn call_hello<G: Greet>(g: &G) -> i32 { g.hello() }
      fn main() {
        let w = Wrapper { v: 5 };
        print(call_hello(&w));
        print(Wrapper$Greet$hello());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["1", "99"]);
  });

  it("threads a concrete generic impl's own bound witness through a witness-slot dispatch, not an unwitnessed direct call", (): void => {
    const js = emittedJs(`
      trait Marker { fn mark(&self) -> i32; }
      trait Show { fn show(&self) -> i32; }
      struct Flag { v: i32 }
      struct Wrapper<T> { value: T }
      impl Marker for Flag { fn mark(&self) -> i32 { 7 } }
      impl<T: Marker> Show for Wrapper<T> { fn show(&self) -> i32 { self.value.mark() } }
      fn call_show<U: Show>(u: &U) -> i32 { u.show() }
      fn main() {
        let w = Wrapper { value: Flag { v: 7 } };
        print(call_show(&w));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("does not collide a blanket impl's free function with another blanket impl of a shadowed same-named trait", (): void => {
    const result = compile(`
      trait Marker1 {}
      trait Marker2 {}
      struct X { x: i32 }
      struct Y { y: i32 }
      impl Marker1 for X {}
      impl Marker2 for Y {}

      trait B { fn f(&self) -> i32; }
      impl<T: Marker1> B for T { fn f(&self) -> i32 { 1 } }

      fn call_inner(x: X) -> i32 {
        trait B { fn f(&self) -> i32; }
        impl<T: Marker2> B for T { fn f(&self) -> i32 { 2 } }
        x.f()
      }

      fn main() {
        print(call_inner(X { x: 0 }));
        print(Y { y: 0 }.f());
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toEqual([]);
    assert(isSome(result.code), "Expected the program to compile");
    const { javascript } = result.code.value;
    assert(isSome(javascript), "Expected emitted JavaScript");
    expect(runEmittedJs(javascript.value)).toEqual(["1", "2"]);
  });

  it("does not collide a composed witness object with another shadowed same-named trait's composed witness for the same concrete type", (): void => {
    const result = compile(`
      trait Marker1 {}
      trait Marker2 {}
      struct Point { x: i32 }
      impl Marker1 for Point {}
      impl Marker2 for Point {}

      trait B { fn f(&self) -> i32; }
      impl<T: Marker1> B for T { fn f(&self) -> i32 { 1 } }

      fn call_inner(p: Point) -> i32 {
        trait B { fn f(&self) -> i32; }
        impl<T: Marker2> B for T { fn f(&self) -> i32 { 2 } }
        fn call_it<X: B>(x: X) -> i32 { x.f() }
        call_it(p)
      }

      fn call_outer<X: B>(x: X) -> i32 { x.f() }

      fn main() {
        print(call_outer(Point { x: 0 }));
        print(call_inner(Point { x: 0 }));
      }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toEqual([]);
    assert(isSome(result.code), "Expected the program to compile");
    const { javascript } = result.code.value;
    assert(isSome(javascript), "Expected emitted JavaScript");
    expect(runEmittedJs(javascript.value)).toEqual(["1", "2"]);
  });

  it("resolves a nested trait method's own bound against the same nested scope's shadowed trait, not an outer same-named one", (): void => {
    const js = emittedJs(`
      trait Local { fn outer_mark(&self) -> i32; }
      fn scoped() -> i32 {
        trait Local { fn mark(&self) -> i32; }
        trait Container { fn f<T: Local>(&self, t: T) -> i32; }
        struct X { v: i32 }
        impl Local for X { fn mark(&self) -> i32 { self.v } }
        struct C {}
        impl Container for C { fn f<T: Local>(&self, t: T) -> i32 { t.mark() } }
        C {}.f(X { v: 9 })
      }
      fn main() {
        print(scoped());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["9"]);
  });

  it("substitutes a method call's own sibling argument into a dependent method-level bound before resolving its witness", (): void => {
    const js = emittedJs(`
      trait Convert<T> { fn convert(&self) -> T; }
      struct P { n: i32 }
      impl Convert<i32> for P { fn convert(&self) -> i32 { self.n } }
      struct S {}
      impl S {
        fn use_it<U: Convert<V>, V>(&self, u: U, v: V) { print(u.convert()); }
      }
      fn main() {
        let s = S {};
        s.use_it(P { n: 7 }, 2);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("dispatches a flattened supertrait method's witness slot through its own defining trait's scope, not the enclosing witness's", (): void => {
    const js = emittedJs(`
      trait Base { fn base(&self) -> i32; }
      trait Ext: Base {}
      struct S { v: i32 }
      impl Base for S { fn base(&self) -> i32 { self.v } }
      impl Ext for S {}
      fn S$Base$base() -> i32 { -1 }
      fn use_ext<T: Ext>(t: &T) -> i32 { t.base() }
      fn main() {
        let s = S { v: 7 };
        print(use_ext(&s));
        print(S$Base$base());
      }
    `);
    expect(js).toContain("function S$Base$base_2(self)");
    expect(js).toContain("__witness_Ext_S = {base: S$Base$base_2}");
    expect(runEmittedJs(js)).toEqual(["7", "-1"]);
  });

  it("dispatches a witness slot for an unconstrained blanket impl's method through the trait-scoped free function, not a nonexistent per-type one", (): void => {
    const js = emittedJs(`
      trait B { fn f(&self) -> i32; }
      impl<T> B for T { fn f(&self) -> i32 { 42 } }
      struct Point { x: i32 }
      fn call_it<X: B>(x: X) -> i32 { x.f() }
      fn main() { print(call_it(Point { x: 1 })); }
    `);
    expect(js).toContain("function B$f$blanket(self)");
    expect(js).toContain("B$f$blanket(self, ...args)");
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("dispatches a witness slot for a supertrait method from a concrete impl through its own free function, not the sibling blanket method's", (): void => {
    const js = emittedJs(`
      trait A { fn a(&self) -> i32; }
      trait B: A { fn b(&self) -> i32; }
      trait Marker {}
      struct Point { x: i32 }
      impl A for Point { fn a(&self) -> i32 { self.x } }
      impl Marker for Point {}
      impl<T: Marker> B for T { fn b(&self) -> i32 { 1 } }
      fn call_it<X: B>(x: X) -> i32 { x.a() + x.b() }
      fn main() { print(call_it(Point { x: 10 })); }
    `);
    expect(js).toContain("a: Point$A$a");
    expect(js).toContain("w.b = (self, ...args) => B$b$blanket(self, ...args");
    expect(runEmittedJs(js)).toEqual(["11"]);
  });

  it("threads a witness for a trait-provided method's own bounded generic parameter, matching an inherent method's own", (): void => {
    const js = emittedJs(`
      trait C { fn c_val(&self) -> i32; }
      trait B { fn f<U: C>(&self, x: U) -> i32; }
      struct Point { x: i32 }
      struct Helper { y: i32 }
      impl C for Helper { fn c_val(&self) -> i32 { self.y } }
      impl B for Point { fn f<U: C>(&self, x: U) -> i32 { self.x + x.c_val() } }
      fn main() { print(Point { x: 40 }.f(Helper { y: 2 })); }
    `);
    expect(js).toContain("function Point$B$f(self, x, _witness_U_C)");
    expect(js).toContain("__witness_C_Helper");
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("threads both a blanket impl's own bound witness and a method's own bounded generic parameter, in declaration order", (): void => {
    const js = emittedJs(`
      trait A { fn a(&self) -> i32; }
      trait C { fn c_val(&self) -> i32; }
      trait B { fn f<U: C>(&self, x: U) -> i32; }
      struct Point { x: i32 }
      struct Helper { y: i32 }
      impl A for Point { fn a(&self) -> i32 { self.x } }
      impl C for Helper { fn c_val(&self) -> i32 { self.y } }
      impl<T: A> B for T { fn f<U: C>(&self, x: U) -> i32 { self.a() + x.c_val() } }
      fn main() { print(Point { x: 40 }.f(Helper { y: 2 })); }
    `);
    expect(js).toContain(
      "function B$f$blanket(self, x, _witness_T_A, _witness_U_C)",
    );
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("does not emit witness codegen for an unsatisfied bound", (): void => {
    const result = compile(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { x: i32 }
      fn draw_all<T: Draw>(t: &T) -> i32 { t.draw() }
      fn main() { let p = P { x: 1 }; print(draw_all(&p)); }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TRAIT-002");
    expect(isNone(result.code)).toBe(true);
  });

  it("rejects a method call on an unbounded type parameter without emitting a witness", (): void => {
    const result = compile(`
      trait Draw { fn draw(&self) -> i32; }
      fn draw_all<T>(t: &T) -> i32 { t.draw() }
      fn main() { print(0); }
    `);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("HEDGE-TYPE-012");
  });

  it("dispatches a `&mut self` trait method through a witness and mutates the caller's value", (): void => {
    const js = emittedJs(`
      trait Bump { fn bump(&mut self); }
      struct C { n: i32 }
      impl Bump for C { fn bump(&mut self) { self.n = self.n + 1; } }
      fn bump_it<T: Bump>(t: &mut T) { t.bump() }
      fn main() {
        let mut c = C { n: 4 };
        bump_it(&mut c);
        print(c.n);
      }
    `);
    // `t` is already a `&mut T` cell here, so it passes through unwrapped;
    // the wrap happens at `bump_it(&mut c)` in `main`.
    expect(js).toContain("_witness_T_Bump.bump(t)");
    expect(js).toMatch(/bump_it\(\(\{ get v\(\) \{ return c; \}/);
    expect(runEmittedJs(js)).toEqual(["5"]);
  });

  it("dispatches `==` on a `PartialEq`-bound parameter through the witness", (): void => {
    const js = emittedJs(`
      fn same<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn main() { print(0); }
    `);
    expect(js).toContain("function same(a, b, _witness_T_PartialEq)");
    expect(js).toContain("return _witness_T_PartialEq.eq(a, b);");
    expect(js).not.toContain("a.eq(b)");
  });

  it("passes the shared primitive-eq witness at a `T: PartialEq` call with an integer, and runs", (): void => {
    const js = emittedJs(`
      fn same<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn main() {
        if same(2, 2) { print("eq"); }
        if same(2, 3) { print("ne"); }
      }
    `);
    expect(js).toContain(
      "const __witnessPrimitiveEq = {eq: (a, b) => a === b};",
    );
    expect(js).toContain("same(2, 2, __witnessPrimitiveEq)");
    expect(js.match(/const __witnessPrimitiveEq\b/g)).toHaveLength(1);
    expect(runEmittedJs(js)).toEqual(["eq"]);
  });

  it("shares one primitive-eq witness between `T: PartialEq` and `T: Eq` calls", (): void => {
    const js = emittedJs(`
      fn peq<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn teq<T: Eq>(a: T, b: T) -> bool { a == b }
      fn main() {
        if peq(1, 1) { print("p"); }
        if teq('x', 'x') { print("t"); }
      }
    `);
    expect(js).toContain("_witness_T_Eq.eq(a, b)");
    expect(js.match(/const __witnessPrimitiveEq\b/g)).toHaveLength(1);
    expect(js).toContain('teq("x", "x", __witnessPrimitiveEq)');
    expect(runEmittedJs(js)).toEqual(["p", "t"]);
  });

  it("suffixes the primitive-eq witness const when it collides with a user top-level binding", (): void => {
    const js = emittedJs(`
      fn same<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn __witnessPrimitiveEq() -> i32 { 0 }
      fn main() {
        if same(2, 2) { print("eq"); }
        print(__witnessPrimitiveEq());
      }
    `);
    expect(js).toMatch(/function __witnessPrimitiveEq\(\) \{\s*\n\s*return 0;/);
    expect(js).toContain(
      "const __witnessPrimitiveEq_2 = {eq: (a, b) => a === b};",
    );
    expect(js).toContain("same(2, 2, __witnessPrimitiveEq_2)");
    expect(runEmittedJs(js)).toEqual(["eq", "0"]);
  });

  it("compiles and runs a generic `PartialEq` equality check on a boolean argument", (): void => {
    const js = emittedJs(`
      fn eq_check<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn main() {
        let ok = eq_check(true, true);
        if ok { print("yes"); }
      }
    `);
    expect(runEmittedJs(js)).toEqual(["yes"]);
  });

  it("passes a shared primitive-ord witness at a `T: PartialOrd` call with an integer, and runs", (): void => {
    const js = emittedJs(`
      fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
      fn main() {
        if less(1, 2) { print("lt"); }
        if less(2, 1) { print("nope"); }
      }
    `);
    expect(js).toContain("const __witnessPrimitiveOrd = {partial_cmp:");
    expect(js).toContain("less(1, 2, __witnessPrimitiveOrd)");
    expect(js.match(/const __witnessPrimitiveOrd\b/g)).toHaveLength(1);
    expect(runEmittedJs(js)).toEqual(["lt"]);
  });

  it("shares one primitive-ord witness between `T: PartialOrd` and `T: Ord` calls", (): void => {
    const js = emittedJs(`
      fn pless<T: PartialOrd>(a: T, b: T) -> bool { a < b }
      fn tless<T: Ord>(a: T, b: T) -> bool { a < b }
      fn main() {
        if pless(1, 2) { print("p"); }
        if tless('a', 'b') { print("t"); }
      }
    `);
    expect(js.match(/const __witnessPrimitiveOrd\b/g)).toHaveLength(1);
    expect(runEmittedJs(js)).toEqual(["p", "t"]);
  });

  it("compiles and runs a generic `PartialOrd` ordering check covering all four operators on an integer argument", (): void => {
    const js = emittedJs(`
      fn less<T: PartialOrd>(a: T, b: T) -> bool { a < b }
      fn greater<T: PartialOrd>(a: T, b: T) -> bool { a > b }
      fn less_eq<T: PartialOrd>(a: T, b: T) -> bool { a <= b }
      fn greater_eq<T: PartialOrd>(a: T, b: T) -> bool { a >= b }
      fn main() {
        if less(1, 2) { print("lt"); }
        if greater(2, 1) { print("gt"); }
        if less_eq(2, 2) { print("le"); }
        if greater_eq(2, 2) { print("ge"); }
      }
    `);
    expect(runEmittedJs(js)).toEqual(["lt", "gt", "le", "ge"]);
  });

  it("threads a witness for a bound declared in a `where` clause", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { x: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.x } }
      fn run<T>(t: &T) -> i32 where T: Draw { t.draw() }
      fn main() { let p = P { x: 8 }; print(run(&p)); }
    `);
    expect(js).toContain("function run(t, _witness_T_Draw)");
    expect(js).toContain("_witness_T_Draw.draw(t)");
    expect(runEmittedJs(js)).toEqual(["8"]);
  });

  it("threads a witness for an impl-level (not method-level) generic parameter's own bound, and runs", (): void => {
    const js = emittedJs(`
      struct Num { n: i32 }
      impl Clone for Num {
        fn clone(&self) -> Self {
          print("cloning");
          Num { n: self.n }
        }
      }
      struct Wrapper<T> { value: T }
      impl<T: Clone> Wrapper<T> {
        fn dup(&self) -> Wrapper<T> {
          Wrapper { value: self.value.clone() }
        }
      }
      fn main() {
        let w = Wrapper { value: Num { n: 5 } };
        let w2 = w.dup();
        print("done");
      }
    `);
    expect(runEmittedJs(js)).toEqual(["cloning", "done"]);
  });

  it("threads a witness for an impl-level generic bound through `==` operator dispatch, not just an explicit method call, and runs", (): void => {
    const js = emittedJs(`
      struct Num { n: i32 }
      impl PartialEq for Num {
        fn eq(&self, other: &Self) -> bool { self.n == other.n }
      }
      struct Wrapper<T> { value: T }
      impl<T: PartialEq> PartialEq for Wrapper<T> {
        fn eq(&self, other: &Self) -> bool { self.value == other.value }
      }
      fn main() {
        let a = Wrapper { value: Num { n: 1 } };
        let b = Wrapper { value: Num { n: 1 } };
        let c = Wrapper { value: Num { n: 2 } };
        if a == b { print("eq"); } else { print("ne"); }
        if a == c { print("eq"); } else { print("ne"); }
      }
    `);
    expect(runEmittedJs(js)).toEqual(["eq", "ne"]);
  });

  it("threads a witness for an impl-level generic bound when the impl targets an enum, not just a struct, and runs", (): void => {
    const js = emittedJs(`
      struct Num { n: i32 }
      impl Clone for Num {
        fn clone(&self) -> Self {
          print("cloning");
          Num { n: self.n }
        }
      }
      enum Holder<T> { Has(T) }
      impl<T: Clone> Holder<T> {
        fn dup(self) -> Holder<T> {
          match self {
            Holder::Has(value) => Holder::Has(value.clone()),
          }
        }
      }
      fn main() {
        let h = Holder::Has(Num { n: 5 });
        let h2 = h.dup();
        print("done");
      }
    `);
    expect(runEmittedJs(js)).toEqual(["cloning", "done"]);
  });

  it("round-trips a generic enum's unit variant through construction, a match, and print", (): void => {
    const js = emittedJs(`
      enum Maybe<T> { Some(T), None }
      fn unwrap_or(m: Maybe<i32>, fallback: i32) -> i32 {
        match m {
          Maybe::Some(x) => x,
          Maybe::None => fallback,
        }
      }
      fn main() {
        let a: Maybe<i32> = Maybe::None;
        print(unwrap_or(a, -1));
        print(",");
        print(unwrap_or(Maybe::Some(7), 0));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["-1", ",", "7"]);
  });

  it("runs a generic impl's Clone that reconstructs Self via a unit variant, not just a tuple variant", (): void => {
    const js = emittedJs(`
      enum Maybe<T> { Some(T), None }
      struct Num { n: i32 }
      impl Clone for Num {
        fn clone(&self) -> Self {
          print("cloning");
          Num { n: self.n }
        }
      }
      impl<T: Clone> Clone for Maybe<T> {
        fn clone(&self) -> Self {
          match self {
            Maybe::Some(x) => Maybe::Some(x.clone()),
            Maybe::None => Maybe::None,
          }
        }
      }
      fn main() {
        let a = Maybe::Some(Num { n: 5 });
        let b = a.clone();
        print("done");
      }
    `);
    expect(runEmittedJs(js)).toEqual(["cloning", "done"]);
  });

  it("resolves an impl-level generic bound by its target-argument position, not its declaration order, when an impl reorders them", (): void => {
    const js = emittedJs(`
      struct Num { n: i32 }
      impl Clone for Num {
        fn clone(&self) -> Self {
          print("cloned num");
          Num { n: self.n }
        }
      }
      struct Text { s: str }
      impl Clone for Text {
        fn clone(&self) -> Self {
          print("cloned text");
          Text { s: self.s }
        }
      }
      struct Pair<A, B> { first: A, second: B }
      impl<A: Clone, B> Pair<B, A> {
        fn dup_second(&self) -> A {
          self.second.clone()
        }
      }
      fn main() {
        let p = Pair { first: Text { s: "hi" }, second: Num { n: 5 } };
        p.dup_second();
        print("done");
      }
    `);
    expect(runEmittedJs(js)).toEqual(["cloned num", "done"]);
  });

  it("dispatches a trait method to the impl matching the receiver's own instantiation, not the first-registered impl of the same base struct", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> str; }
      struct Pair<T> { a: T }
      impl Draw for Pair<i32> { fn draw(&self) -> str { "int" } }
      impl Draw for Pair<str> { fn draw(&self) -> str { "string" } }
      fn main() {
        let a = Pair { a: 5 };
        let b = Pair { a: "hi" };
        print(a.draw());
        print(b.draw());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["int", "string"]);
  });

  it("dispatches an inherent method to the impl matching the receiver's own instantiation", (): void => {
    const js = emittedJs(`
      struct Pair<T> { a: T }
      impl Pair<i32> { fn describe(&self) -> str { "int" } }
      impl Pair<str> { fn describe(&self) -> str { "string" } }
      fn main() {
        let a = Pair { a: 5 };
        let b = Pair { a: "hi" };
        print(a.describe());
        print(b.describe());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["int", "string"]);
  });

  it("constructs the receiver's own instantiation from a `-> Self` method on each of two impls of the same struct", (): void => {
    const js = emittedJs(`
      struct Pair<T> { a: T }
      impl Pair<i32> {
        fn make(&self) -> Self { Self { a: self.a } }
        fn tag(&self) -> str { "int" }
      }
      impl Pair<str> {
        fn make(&self) -> Self { Self { a: self.a } }
        fn tag(&self) -> str { "string" }
      }
      fn main() {
        let a = Pair { a: 5 };
        let b = Pair { a: "hi" };
        print(a.make().tag());
        print(b.make().tag());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["int", "string"]);
  });
});

describe("trait default method codegen", (): void => {
  const greetTrait = `
    trait Greet {
      fn name(&self) -> i32;
      fn hello(&self) -> i32 { self.name() }
    }
    struct En { who: i32 }
    impl Greet for En { fn name(&self) -> i32 { self.who } }
  `;

  it("emits a default method as `Trait$m$default` with a trailing witness parameter", (): void => {
    const js = emittedJs(`
      ${greetTrait}
      fn main() { print(0); }
    `);
    expect(js).toContain(
      "function Greet$hello$default(self, _witness_Self_Greet)",
    );
    expect(js).toContain("return _witness_Self_Greet.name(self);");
  });

  it("calls `Trait$m$default` with the hoisted witness for a concrete receiver, and runs", (): void => {
    const js = emittedJs(`
      ${greetTrait}
      fn main() { let e = En { who: 42 }; print(e.hello()); }
    `);
    expect(js).toContain("Greet$hello$default(e, __witness_Greet_En)");
    expect(js).toMatch(
      /const __witness_Greet_En = \(\(\) => \{ const w = \{name: En\$Greet\$name\}; w\.hello = \(self, \.\.\.args\) => Greet\$hello\$default\(self, \.\.\.args, w\); return w; \}\)\(\);/,
    );
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("dispatches a default method through a witness in a generic body, and runs", (): void => {
    const js = emittedJs(`
      ${greetTrait}
      fn greet<T: Greet>(t: &T) -> i32 { t.hello() }
      fn main() { let e = En { who: 7 }; print(greet(&e)); }
    `);
    expect(js).toContain("_witness_T_Greet.hello(t)");
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("follows the suffixed default-body name at the call site when it collides with a user function", (): void => {
    const js = emittedJs(`
      ${greetTrait}
      fn Greet$hello$default() -> i32 { 0 }
      fn main() {
        let e = En { who: 8 };
        print(e.hello());
        print(Greet$hello$default());
      }
    `);
    expect(js).toContain(
      "function Greet$hello$default_2(self, _witness_Self_Greet)",
    );
    expect(js).toContain("Greet$hello$default_2(e, __witness_Greet_En)");
    expect(runEmittedJs(js)).toEqual(["8", "0"]);
  });

  it("passes a default method's own arguments before the witness", (): void => {
    const js = emittedJs(`
      trait Scale {
        fn base(&self) -> i32;
        fn scaled(&self, k: i32) -> i32 { self.base() * k }
      }
      struct N { v: i32 }
      impl Scale for N { fn base(&self) -> i32 { self.v } }
      fn main() { let n = N { v: 3 }; print(n.scaled(4)); }
    `);
    expect(js).toContain(
      "function Scale$scaled$default(self, k, _witness_Self_Scale)",
    );
    expect(js).toContain("Scale$scaled$default(n, 4, __witness_Scale_N)");
    expect(runEmittedJs(js)).toEqual(["12"]);
  });

  it("uses an impl's override, not `Trait$m$default`, when the impl provides the method", (): void => {
    const js = emittedJs(`
      trait Greet {
        fn name(&self) -> i32;
        fn hello(&self) -> i32 { self.name() }
      }
      struct En { who: i32 }
      impl Greet for En {
        fn name(&self) -> i32 { self.who }
        fn hello(&self) -> i32 { self.who + 100 }
      }
      fn greet<T: Greet>(t: &T) -> i32 { t.hello() }
      fn main() {
        let e = En { who: 5 };
        print(e.hello());
        print(greet(&e));
      }
    `);
    expect(js).toContain("hello: En$Greet$hello");
    expect(js).not.toMatch(/w\.hello = /);
    expect(js).toContain("En$Greet$hello(e)");
    expect(runEmittedJs(js)).toEqual(["105", "105"]);
  });

  it("dispatches a default body's supertrait call through the enclosing trait's witness, and runs", (): void => {
    const js = emittedJs(`
      trait Base { fn base(&self) -> i32; }
      trait Ext: Base {
        fn ext(&self) -> i32 { self.base() + 1 }
      }
      struct S { n: i32 }
      impl Base for S { fn base(&self) -> i32 { self.n } }
      impl Ext for S {}
      fn run<T: Ext>(t: &T) -> i32 { t.ext() }
      fn main() {
        let s = S { n: 10 };
        print(s.ext());
        print(run(&s));
      }
    `);
    // `self.base()` in `Ext`'s default resolves to `Base` (a supertrait), so it
    // dispatches through `_witness_Self_Ext`, whose flattened slots carry `base`.
    expect(js).toContain("function Ext$ext$default(self, _witness_Self_Ext)");
    expect(js).toContain("_witness_Self_Ext.base(self)");
    expect(js).toMatch(
      /const __witness_Ext_S = \(\(\) => \{ const w = \{base: S\$Base\$base\};/,
    );
    expect(runEmittedJs(js)).toEqual(["11", "11"]);
  });

  it("dispatches `==` on an `Eq`-bounded struct type parameter through the flattened witness, and runs", (): void => {
    const js = emittedJs(`
      struct P { x: i32 }
      impl PartialEq for P { fn eq(&self, other: &Self) -> bool { self.x == other.x } }
      impl Eq for P {}
      fn same<T: Eq>(a: T, b: T) -> bool { a == b }
      fn main() {
        let a = P { x: 3 };
        let b = P { x: 3 };
        if same(a, b) { print("equal"); }
      }
    `);
    expect(js).toContain("_witness_T_Eq.eq(a, b)");
    expect(js).toContain("const __witness_Eq_P = {eq: P$PartialEq$eq};");
    expect(runEmittedJs(js)).toEqual(["equal"]);
  });

  it("dispatches `==` in a supertrait default body through the enclosing trait's witness, and runs", (): void => {
    const js = emittedJs(`
      trait Same: PartialEq {
        fn same_as(&self, other: &Self) -> bool { *self == *other }
      }
      struct P { x: i32 }
      impl PartialEq for P { fn eq(&self, other: &Self) -> bool { self.x == other.x } }
      impl Same for P {}
      fn main() {
        let a = P { x: 5 };
        let b = P { x: 5 };
        if a.same_as(&b) { print("yes"); }
      }
    `);
    expect(js).toContain("_witness_Self_Same.eq(");
    expect(runEmittedJs(js)).toEqual(["yes"]);
  });

  it("flattens a multi-level supertrait chain into one witness, deduplicating a diamond", (): void => {
    const js = emittedJs(`
      trait A { fn a(&self) -> i32; }
      trait B: A { fn b(&self) -> i32; }
      trait C: A { fn c(&self) -> i32; }
      trait D: B + C {}
      struct S { n: i32 }
      impl A for S { fn a(&self) -> i32 { self.n } }
      impl B for S { fn b(&self) -> i32 { self.n + 1 } }
      impl C for S { fn c(&self) -> i32 { self.n + 2 } }
      impl D for S {}
      fn run<T: D>(t: &T) -> i32 { t.a() + t.b() + t.c() }
      fn main() { let s = S { n: 10 }; print(run(&s)); }
    `);
    // `a` appears once in the D witness despite the B/C diamond.
    expect(js.match(/a: S\$A\$a/g)).toHaveLength(1);
    expect(runEmittedJs(js)).toEqual(["33"]);
  });
});

describe("expected-type threading codegen", (): void => {
  it("coerces array-literal elements to the declared element type and runs", (): void => {
    const js = emittedJs(`
      fn main() {
        let xs: [i64; 3] = [1, 2, 3];
        print(xs[0] + xs[2]);
      }
    `);
    // i64 elements emit as bigint literals - a dropped coercion would emit
    // `1`/`2`/`3` and the sum would still be "4", so pin the shape too.
    expect(js).toContain("3n");
    expect(runEmittedJs(js)).toEqual(["4"]);
  });

  it("coerces `if` branches to the declared binding type and runs", (): void => {
    const js = emittedJs(`
      fn main() {
        let c = true;
        let x: i64 = if c { 10 } else { 20 };
        print(x + 5);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["15"]);
  });

  it("coerces `match` arms to the declared binding type and runs", (): void => {
    const js = emittedJs(`
      fn main() {
        let n = 1;
        let x: i64 = match n { 0 => 100, _ => 200 };
        print(x + 1);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["201"]);
  });
});

describe("a rejected construct is named without an internal roadmap slice", (): void => {
  it.each([
    ["fn main() { loop {} }", "`loop` expressions are not yet supported"],
    ["fn main() { while true {} }", "`while` loops are not yet supported"],
    ["fn main() { for x in v {} }", "`for` loops are not yet supported"],
    [
      "fn f() { let x: Vec::<i32> = v; }",
      "generic type arguments are not yet supported",
    ],
    ["fn f() { let x: 'a = y; }", "lifetime annotations are not yet supported"],
    ["fn f(x: (i32, i32)) {}", "tuple types are not yet supported"],
    ["fn f(x: [i32]) {}", "slice types (`[T]`) are not yet supported"],
    ["fn f(x: !) {}", "the never type (`!`) is not yet supported"],
    ["async fn f() {}", "`async` is not yet supported"],
    ["export fn f() {}", "`export` declarations are not yet supported"],
    ["extern fn f() {}", "`extern` declarations are not yet supported"],
    ["use foo;", "`use` is not yet supported"],
    ["mod foo;", "`mod` is not yet supported"],
    ["pub(crate) struct Foo;", "`pub(crate)` visibility is not yet supported"],
    [
      "fn f() { let x: i32::Foo = 0; }",
      "qualified type paths are not supported yet",
    ],
    ["fn f(x: UnknownType) {}", "cannot find type `UnknownType` in this scope"],
    ["fn f() -> Nope { 0 }", "cannot find type `Nope` in this scope"],
  ])("%j is rejected with a slice-free message", (source, message): void => {
    const { diagnostics } = compile(source);
    expect(messageOf(diagnostics[0])).toBe(message);
  });
});

describe("dyn Trait runtime", (): void => {
  const draw = `
    trait Draw { fn draw(&self) -> i32; }
    struct Circle { r: i32 }
    struct Square { s: i32 }
    impl Draw for Circle { fn draw(&self) -> i32 { self.r } }
    impl Draw for Square { fn draw(&self) -> i32 { self.s } }
  `;

  it("unsize-coerces a concrete value at a `dyn` argument and dispatches through its witness", (): void => {
    const js = emittedJs(`
      ${draw}
      fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() { print(render(Circle { r: 7 })); }
    `);
    expect(js).toContain("witness: __witness_Draw_Circle");
    expect(js).toContain(".witness.draw(");
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("stores a concrete value in a top-level struct field typed dyn and dispatches through the field", (): void => {
    const js = emittedJs(`
      ${draw}
      struct Holder { shape: dyn Draw }
      fn main() {
        let h = Holder { shape: Circle { r: 3 } };
        print(h.shape.draw());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["3"]);
  });

  it("threads a witness for a trait-provided method's own bounded generic parameter through dyn dispatch", (): void => {
    const js = emittedJs(`
      trait C { fn c_val(&self) -> i32; }
      trait B { fn f<U: C>(&self, u: U) -> i32; }
      struct Point { x: i32 }
      struct Helper { y: i32 }
      impl C for Helper { fn c_val(&self) -> i32 { self.y } }
      impl B for Point { fn f<U: C>(&self, u: U) -> i32 { self.x + u.c_val() } }
      fn call_it(d: dyn B, h: Helper) -> i32 { d.f(h) }
      fn main() { print(call_it(Point { x: 40 }, Helper { y: 2 })); }
    `);
    expect(runEmittedJs(js)).toEqual(["42"]);
  });

  it("unsize-coerces a value whose trait comes only from a blanket impl, dispatching through its composed witness", (): void => {
    const js = emittedJs(`
      trait Marker { fn tag(&self) -> i32; }
      trait Draw { fn draw(&self) -> i32; }
      struct Circle { r: i32 }
      impl Marker for Circle { fn tag(&self) -> i32 { self.r } }
      impl<T: Marker> Draw for T { fn draw(&self) -> i32 { self.tag() } }
      fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() { print(render(Circle { r: 7 })); }
    `);
    expect(js).toContain("function Draw$draw$blanket(self, _witness_T_Marker)");
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("dispatches heterogeneously through each element's own witness", (): void => {
    const js = emittedJs(`
      ${draw}
      fn render(d: &dyn Draw) -> i32 { d.draw() }
      fn main() {
        let a = Circle { r: 3 };
        let b = Square { s: 5 };
        print(render(&a) + render(&b));
      }
    `);
    expect(js).toContain("__witness_Draw_Circle");
    expect(js).toContain("__witness_Draw_Square");
    expect(runEmittedJs(js)).toEqual(["8"]);
  });

  it("holds heterogeneous concrete values in a `[dyn Trait; N]` and dispatches per element", (): void => {
    const js = emittedJs(`
      ${draw}
      fn main() {
        let xs: [dyn Draw; 3] = [Circle { r: 1 }, Square { s: 2 }, Circle { r: 4 }];
        print(xs[0].draw() + xs[1].draw() + xs[2].draw());
      }
    `);
    expect(js).toContain("__witness_Draw_Circle");
    expect(js).toContain("__witness_Draw_Square");
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("coerces a bounded generic parameter to `dyn Trait` and dispatches on it", (): void => {
    const js = emittedJs(`
      ${draw}
      fn erase<T: Draw>(x: T) -> dyn Draw { x }
      fn main() { print(erase(Circle { r: 6 }).draw()); }
    `);
    expect(js).toContain("_witness_T_Draw");
    expect(runEmittedJs(js)).toEqual(["6"]);
  });

  it("re-wraps a `-> Self` method result as a fresh `dyn` value", (): void => {
    const js = emittedJs(`
      trait Grow { fn grown(&self) -> Self; fn size(&self) -> i32; }
      struct Box2 { w: i32 }
      impl Grow for Box2 {
        fn grown(&self) -> Self { Box2 { w: self.w + 1 } }
        fn size(&self) -> i32 { self.w }
      }
      fn main() {
        let d: dyn Grow = Box2 { w: 5 };
        print(d.grown().size());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["6"]);
  });

  it("disposes a `-> Self` method result bound to its own `let`, without throwing", (): void => {
    const js = emittedJs(`
      trait Grow { fn grown(&self) -> Self; fn size(&self) -> i32; }
      struct Box2 { w: i32 }
      impl Grow for Box2 {
        fn grown(&self) -> Self { Box2 { w: self.w + 1 } }
        fn size(&self) -> i32 { self.w }
      }
      fn main() {
        let d: dyn Grow = Box2 { w: 5 };
        let e = d.grown();
        print(e.size());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["6"]);
  });

  it("coerces a `dyn` return value and dispatches on the result", (): void => {
    const js = emittedJs(`
      ${draw}
      fn pick() -> dyn Draw { Square { s: 9 } }
      fn main() { print(pick().draw()); }
    `);
    expect(runEmittedJs(js)).toEqual(["9"]);
  });

  it("propagates a `&mut self` whole-value reassignment through `&mut dyn`", (): void => {
    const js = emittedJs(`
      trait Bump { fn bump(&mut self); fn value(&self) -> i32; }
      struct N { n: i32 }
      impl Bump for N {
        fn bump(&mut self) { *self = N { n: self.n + 1 }; }
        fn value(&self) -> i32 { self.n }
      }
      fn go(d: &mut dyn Bump) { d.bump(); }
      fn main() {
        let mut x = N { n: 10 };
        go(&mut x);
        print(x.value());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["11"]);
  });

  it("propagates an `&mut self` write through `&mut dyn` when an existing `&mut T` binding is passed directly, not a fresh `&mut x`", (): void => {
    const js = emittedJs(`
      trait Draw { fn bump(&mut self); fn value(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P {
        fn bump(&mut self) { self.n = self.n + 1; }
        fn value(&self) -> i32 { self.n }
      }
      fn bump_dyn(d: &mut dyn Draw) { d.bump(); }
      fn helper(r: &mut P) { bump_dyn(r); }
      fn main() {
        let mut p = P { n: 5 };
        helper(&mut p);
        print(p.value());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["6"]);
  });

  it("dispatches through a trait object over an array, whose witness name contains non-identifier characters", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      impl<X> Draw for X { fn draw(&self) -> i32 { 7 } }
      fn show(d: &dyn Draw) -> i32 { d.draw() }
      fn main() {
        let a = [1, 2];
        print(show(&a));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("propagates a whole-value `&mut self` reassignment through `&mut dyn` when the borrowed place is an array element", (): void => {
    // A field write alone (`self.n = ...`) never exercises the box's own
    // `value` setter - only a whole-value `*self = ...` reassignment calls
    // it, which is the shape that actually reaches the array-index place's
    // emitted (invalid, pre-fix) assignment target.
    const js = emittedJs(`
      trait Draw { fn bump(&mut self); fn value(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P {
        fn bump(&mut self) { *self = P { n: self.n + 1 }; }
        fn value(&self) -> i32 { self.n }
      }
      fn bump_dyn(d: &mut dyn Draw) { d.bump(); }
      fn main() {
        let mut xs = [P { n: 1 }, P { n: 2 }];
        bump_dyn(&mut xs[0]);
        print(xs[0].value());
        print(xs[1].value());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["2", "2"]);
  });

  it("emits a `.d.ts` with an `unknown` param for a pub fn taking `dyn Trait`, without throwing", (): void => {
    const result = compile(`
      trait Draw { fn draw(&self) -> i32; }
      pub fn render(d: dyn Draw) -> i32 { d.draw() }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
    assert(isSome(result.code), "expected code");
    const { typedef } = result.code.value;
    assert(isSome(typedef), "expected .d.ts");
    expect(typedef.value).toContain("unknown");
  });

  it("runs the wrapped value's `drop` at scope end for a by-value `dyn` binding", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct Loud { id: i32 }
      impl Draw for Loud { fn draw(&self) -> i32 { self.id } }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let d: dyn Draw = Loud { id: 5 };
        print(d.draw());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["5", "5"]);
  });

  it("does not dispose a borrowed `&dyn` box, since the caller still owns the value", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct Loud { id: i32 }
      impl Draw for Loud { fn draw(&self) -> i32 { self.id } }
      impl Drop for Loud { fn drop(&mut self) { print(99); } }
      fn show(d: &dyn Draw) -> i32 { d.draw() }
      fn main() {
        let v = Loud { id: 3 };
        print(show(&v));
        print(0);
      }
    `);
    // Loud's drop (99) runs once, at main's scope end after 0 - not again
    // when the borrowed box in show goes out of scope.
    expect(runEmittedJs(js)).toEqual(["3", "0", "99"]);
  });

  it("coerces a direct rebind of a `dyn` variable to a new concrete type, and dispatches on it", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.n } }
      struct Square { s: i32 }
      impl Draw for Square { fn draw(&self) -> i32 { self.s } }
      fn main() {
        let mut d: dyn Draw = P { n: 1 };
        d = Square { s: 2 };
        print(d.draw());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["2"]);
  });
});

describe("partial moves out of a struct", (): void => {
  it("compiles a move of a non-Copy field and disposes the moved value and the remaining fields once each", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn main() {
        let o = Pair { a: Loud { id: 1 }, b: Loud { id: 2 } };
        let f = o.a;
        print(0);
      }
    `);
    // Disposal is LIFO: f (1) first, then only o's remaining field b (2).
    expect(runEmittedJs(js)).toEqual(["0", "1", "2"]);
  });

  it("disposes only the siblings of a nested moved path, at every level", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Inner { x: Loud, y: Loud }
      struct Outer { i: Inner, z: Loud }
      fn main() {
        let o = Outer { i: Inner { x: Loud { id: 1 }, y: Loud { id: 2 } }, z: Loud { id: 3 } };
        let f = o.i.x;
        print(0);
      }
    `);
    // f (1), then the leftovers in the reverse field order a whole Outer
    // would release them: z (3) before i's remaining y (2).
    expect(runEmittedJs(js)).toEqual(["0", "1", "3", "2"]);
  });

  it("disposes the remaining fields once when two disjoint fields are both moved out", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Trio { a: Loud, b: Loud, c: Loud }
      fn main() {
        let t = Trio { a: Loud { id: 1 }, b: Loud { id: 2 }, c: Loud { id: 3 } };
        let x = t.a;
        let y = t.c;
        print(0);
      }
    `);
    // LIFO: y (3), x (1), then t's remaining b (2).
    expect(runEmittedJs(js)).toEqual(["0", "3", "1", "2"]);
  });

  it("moves a field out of an owned parameter and disposes the rest in the callee", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn split(p: Pair) { let f = p.a; print(0); }
      fn main() { split(Pair { a: Loud { id: 1 }, b: Loud { id: 2 } }); print(9); }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "1", "2", "9"]);
  });

  it("moves a field to a callee and disposes the rest at scope end, not the moved one twice", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn eat(l: Loud) { print(0); }
      fn main() {
        let o = Pair { a: Loud { id: 1 }, b: Loud { id: 2 } };
        eat(o.a);
        print(5);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "1", "5", "2"]);
  });

  it("leaves a Copy field readable and a user name containing $ intact across a partial move", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Mix { a: Loud, n: i32 }
      fn main() {
        let o$1 = Mix { a: Loud { id: 1 }, n: 7 };
        let f = o$1.a;
        print(o$1.n);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["7", "1"]);
  });
});

describe("partial moves by destructuring an array", (): void => {
  it("disposes the elements an array pattern does not bind in the order the whole array would, nested arrays included", (): void => {
    const run = (body: string): string[] =>
      runEmittedJs(
        emittedJs(`
          struct Loud { id: i32 }
          impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
          fn main() {
            ${body}
            print(0);
          }
        `),
      );
    const flat = "let a = [Loud { id: 1 }, Loud { id: 2 }, Loud { id: 3 }];";
    const nested =
      "let a = [[Loud { id: 1 }, Loud { id: 2 }], [Loud { id: 3 }, Loud { id: 4 }]];";
    expect(run(`${flat} let [x, ..] = a;`)).toEqual(run(flat));
    expect(run(`${nested} let [[x, ..], ..] = a;`)).toEqual(run(nested));
  });

  it("disposes the elements an array pattern does not bind, once, along with the bound one", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let a = [Loud { id: 1 }, Loud { id: 2 }, Loud { id: 3 }];
        let [x, ..] = a;
        print(0);
      }
    `);
    // x (1) first, then a's unbound elements in ascending order: 2, 3.
    expect(runEmittedJs(js)).toEqual(["0", "1", "2", "3"]);
  });

  it("disposes the elements before and after a middle element the pattern binds", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let a = [Loud { id: 1 }, Loud { id: 2 }, Loud { id: 3 }];
        let [_, x, _] = a;
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "2", "1", "3"]);
  });

  it("disposes the elements a trailing-element pattern does not bind", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let a = [Loud { id: 1 }, Loud { id: 2 }, Loud { id: 3 }];
        let [.., z] = a;
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "3", "1", "2"]);
  });

  it("disposes every element once when a named rest binds the remaining elements", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let a = [Loud { id: 1 }, Loud { id: 2 }, Loud { id: 3 }];
        let [x, ..tail] = a;
        print(0);
      }
    `);
    // LIFO: tail (2, 3) first, then x (1).
    expect(runEmittedJs(js)).toEqual(["0", "2", "3", "1"]);
  });

  it("leaves nothing behind when the pattern binds every element", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let a = [Loud { id: 1 }, Loud { id: 2 }];
        let [x, y] = a;
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "2", "1"]);
  });
});

describe("releasing values in programs that keep part of a moved value", (): void => {
  const prelude = `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    struct Pair { a: Loud, b: Loud }
    struct I { x: i32, y: i32 }
    impl Drop for I { fn drop(&mut self) { print(self.y); } }
    fn take(s: Loud) {}
    fn look(s: &Loud) { print(s.id + 100); }
    fn pair() -> Pair { Pair { a: Loud { id: 1 }, b: Loud { id: 2 } } }
  `;
  const array = "let a = [Loud { id: 1 }, Loud { id: 2 }];";
  const items =
    "let a = [I { x: 7, y: 1 }, I { x: 8, y: 2 }]; let i: usize = 0;";

  it.each([
    {
      shape: "an element an array pattern left is borrowed",
      body: `${array} let [x, ..] = a; look(&a[1]);`,
      output: ["102", "0", "1", "2"],
    },
    {
      shape: "a field of an element an array pattern left is read",
      body: `${array} let [x, ..] = a; print(a[1].id);`,
      output: ["2", "0", "1", "2"],
    },
    {
      shape: "a let takes a Copy field of an element",
      body: `${items} let I { x, .. } = a[i];`,
      output: ["0", "1", "2"],
    },
    {
      shape: "a match leaves a field unbound",
      body: "let p = pair(); match p { Pair { a, .. } => take(a) }",
      output: ["1", "0", "2"],
    },
    {
      shape: "a field is read after a match that left it unbound",
      body: "let p = pair(); match p { Pair { a, .. } => take(a) } print(p.b.id);",
      output: ["1", "2", "0", "2"],
    },
    {
      shape: "a field is moved after a match that left it unbound",
      body: "let p = pair(); match p { Pair { a, .. } => take(a) } take(p.b);",
      output: ["1", "2", "0"],
    },
    {
      shape: "a field is read after an if let that left it unbound",
      body: "let p = pair(); if let Pair { a, .. } = p { take(a); } print(p.b.id);",
      output: ["1", "2", "0", "2"],
    },
  ])("releases each value once when $shape", ({ body, output }) => {
    const js = emittedJs(`${prelude} fn main() { ${body} print(0); }`);

    expect(runEmittedJs(js)).toEqual(output);
  });

  const bound = "let p = pair(); let c = true;";
  const matched = "match p { Pair { a, .. } => take(a) }";

  it.each([
    {
      shape: "a match on it sits in an if",
      body: `${bound} if c { ${matched} }`,
      output: ["1", "0", "2"],
    },
    {
      shape: "an if let on it sits in an if",
      body: `${bound} if c { if let Pair { a, .. } = p { take(a); } }`,
      output: ["1", "0", "2"],
    },
    {
      shape: "a match on it sits in a match arm",
      body: `${bound} match c { true => ${matched}, false => {} }`,
      output: ["1", "0", "2"],
    },
    {
      shape: "a match on it sits in an if that is not taken",
      body: `${bound} if !c { ${matched} }`,
      output: ["0", "2", "1"],
    },
    {
      shape: "the else of a match on it reads it",
      body: `${bound} if !c { ${matched} } else { print(p.b.id); }`,
      output: ["2", "0", "2", "1"],
    },
    {
      shape: "its arms take different fields",
      body: `${bound} match p { Pair { a, .. } if c => take(a), Pair { b, .. } => take(b) }`,
      output: ["1", "0", "2"],
    },
  ])("releases each field once when $shape", ({ body, output }) => {
    const js = emittedJs(`${prelude} fn main() { ${body} print(0); }`);

    expect(runEmittedJs(js)).toEqual(output);
  });

  it.each([
    {
      use: "a field is read after a match in an if",
      body: `${bound} if c { ${matched} } print(p.b.id);`,
      output: ["1", "2", "0", "2"],
    },
    {
      use: "a field is read after a match in a match arm",
      body: `${bound} match c { true => ${matched}, false => {} } print(p.b.id);`,
      output: ["1", "2", "0", "2"],
    },
    {
      use: "a field is read after a match with a catch-all arm",
      body: `${bound} match p { Pair { a, .. } if c => take(a), _ => {} } print(p.b.id);`,
      output: ["1", "2", "0", "2"],
    },
  ])("releases each field once when $use", ({ body, output }) => {
    const js = emittedJs(`${prelude} fn main() { ${body} print(0); }`);

    expect(runEmittedJs(js)).toEqual(output);
  });

  it.each([
    {
      use: "a match with a catch-all arm takes a value missing a field",
      body: `${bound} take(p.a); match p { Pair { b, .. } if c => take(b), _ => {} }`,
      message: "use of partially moved value `p`: `p.a` was moved out",
    },
    {
      use: "a rest is bound from an array missing an element",
      body: `${array} let [x, ..] = a; let [_, ..tail] = a;`,
      message: "use of partially moved value `a`: `a.0` was moved out",
    },
  ])("rejects when $use", ({ body, message }) => {
    const result = compile(`${prelude} fn main() { ${body} print(0); }`);

    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([message]);
  });
});

describe("limits on moving in every pattern position", (): void => {
  const prelude = `
    struct Loud { id: i32 }
    fn look(l: &Loud) {}
    fn take(l: Loud) {}
    struct Guard { a: Loud }
    impl Drop for Guard { fn drop(&mut self) {} }
  `;
  const taken = "let a = [Loud { id: 1 }, Loud { id: 2 }]; let [x, ..] = a;";
  const guard = "let g = Guard { a: Loud { id: 1 } };";
  const outOfDrop =
    "cannot move `g.a` out of `Guard` because it implements `Drop`";

  it.each([
    {
      use: "a moved array element is borrowed",
      body: `${taken} look(&a[0]);`,
      message: "use of moved value `a.0`",
    },
    {
      use: "a partly moved array is read at a computed index",
      body: `${taken} let i: usize = 1; look(&a[i]);`,
      message: "use of partially moved value `a`: `a.0` was moved out",
    },
    {
      use: "a non-Copy array element is taken by value",
      body: "let a = [Loud { id: 1 }]; let i: usize = 0; take(a[i]);",
      message:
        "cannot move out of `a[_]`; borrow the element with `&` or destructure the array with a pattern",
    },
    {
      use: "a match arm takes a field of a Drop type",
      body: `${guard} match g { Guard { a, .. } => {} }`,
      message: outOfDrop,
    },
    {
      use: "an if let takes a field of a Drop type",
      body: `${guard} if let Guard { a, .. } = g {}`,
      message: outOfDrop,
    },
  ])("rejects when $use", ({ body, message }) => {
    const result = compile(`${prelude} fn main() { ${body} }`);

    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([message]);
  });
});

describe("releasing a value moved by the last expression of a block", (): void => {
  const prelude = `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    fn take(s: Loud) {}
  `;
  const moved = "match c { true => { take(x) } false => {} }";

  it.each([
    { position: "a match arm", body: `${moved} print(0);` },
    {
      position: "a match arm of a let initializer",
      body: `let u = ${moved}; print(0);`,
    },
    { position: "a match arm that ends the function", body: moved },
  ])("releases it once when the block is $position", ({ body }) => {
    const run = (c: boolean): string[] =>
      runEmittedJs(
        emittedJs(`${prelude}
          fn run(c: bool) { let x = Loud { id: 1 }; ${body} }
          fn main() { run(${c}); }
        `),
      );

    expect(run(true).filter((line) => line === "1")).toEqual(["1"]);
    expect(run(false).filter((line) => line === "1")).toEqual(["1"]);
  });
});

describe("partial moves by destructuring a struct", (): void => {
  it("disposes the fields a struct pattern does not bind, once, along with the bound ones", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn main() {
        let p = Pair { a: Loud { id: 1 }, b: Loud { id: 2 } };
        let Pair { a, .. } = p;
        print(0);
      }
    `);
    // LIFO: a (1) first, then p's unbound field b (2).
    expect(runEmittedJs(js)).toEqual(["0", "1", "2"]);
  });

  it("leaves nothing behind when the pattern binds every field", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn main() {
        let p = Pair { a: Loud { id: 1 }, b: Loud { id: 2 } };
        let Pair { a, b } = p;
        print(0);
      }
    `);
    // LIFO over the bindings: b (2), then a (1); p has nothing left.
    expect(runEmittedJs(js)).toEqual(["0", "2", "1"]);
  });

  it("disposes a renamed binding's source field once and the unbound field once", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn main() {
        let p = Pair { a: Loud { id: 1 }, b: Loud { id: 2 } };
        let Pair { b: second, .. } = p;
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "2", "1"]);
  });

  it("disposes the elements a tuple-struct pattern does not bind, once, along with the bound ones", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Duo(Loud, Loud);
      fn main() {
        let d = Duo(Loud { id: 1 }, Loud { id: 2 });
        let Duo(x, _) = d;
        print(0);
      }
    `);
    // LIFO: x (1) first, then d's unbound element (2).
    expect(runEmittedJs(js)).toEqual(["0", "1", "2"]);
  });

  it("leaves nothing behind when a tuple-struct pattern binds every element", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Duo(Loud, Loud);
      fn main() {
        let d = Duo(Loud { id: 1 }, Loud { id: 2 });
        let Duo(x, y) = d;
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "2", "1"]);
  });

  it("disposes the unbound siblings at every level of a nested struct pattern", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Inner { x: Loud, y: Loud }
      struct Outer { i: Inner, z: Loud }
      fn main() {
        let o = Outer { i: Inner { x: Loud { id: 1 }, y: Loud { id: 2 } }, z: Loud { id: 3 } };
        let Outer { i: Inner { x, .. }, .. } = o;
        print(0);
      }
    `);
    // x (1) first, then o's leftovers: z (3) before i's y (2).
    expect(runEmittedJs(js)).toEqual(["0", "1", "3", "2"]);
  });

  it("moves nothing when the pattern binds only Copy fields", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Mix { a: Loud, n: i32 }
      fn main() {
        let m = Mix { a: Loud { id: 1 }, n: 7 };
        let Mix { n, .. } = m;
        print(n);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["7", "1"]);
  });

  it("rejects destructuring a struct that implements Drop", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Guard { a: Loud, b: Loud }
      impl Drop for Guard { fn drop(&mut self) { print(9); } }
      fn main() {
        let g = Guard { a: Loud { id: 1 }, b: Loud { id: 2 } };
        let Guard { a, .. } = g;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `g.a` out of `Guard` because it implements `Drop`",
    ]);
  });

  it("rejects a pattern that moves out of a nested Drop type even when an earlier field moves from a plain owner", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Inner { x: Loud, y: Loud }
      impl Drop for Inner { fn drop(&mut self) { print(9); } }
      struct Outer { a: Loud, i: Inner }
      fn main() {
        let o = Outer { a: Loud { id: 1 }, i: Inner { x: Loud { id: 2 }, y: Loud { id: 3 } } };
        let Outer { a, i: Inner { x, .. } } = o;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `o.i.x` out of `Inner` because it implements `Drop`",
    ]);
  });

  it("reports only the refutable pattern when a let with a literal leaf also moves out of a Drop type", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Guard { a: Loud, n: i32 }
      impl Drop for Guard { fn drop(&mut self) { print(9); } }
      fn main() {
        let g = Guard { a: Loud { id: 1 }, n: 0 };
        let Guard { a, n: 0 } = g;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match",
    ]);
  });

  it("disposes the remaining fields of a destructured binding that is itself partially moved", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Inner { a: Loud, b: Loud }
      struct Outer { i: Inner, c: Loud }
      fn main() {
        let o = Outer { i: Inner { a: Loud { id: 1 }, b: Loud { id: 2 } }, c: Loud { id: 3 } };
        let Outer { i, .. } = o;
        let x = i.a;
        print(0);
      }
    `);
    // LIFO: x (1), then i's remaining field b (2), then o's unbound c (3).
    expect(runEmittedJs(js)).toEqual(["0", "1", "2", "3"]);
  });

  it("disposes the unbound fields of a pattern destructuring a field of a binding", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Inner { x: Loud, y: Loud }
      struct Outer { i: Inner, c: Loud }
      fn main() {
        let o = Outer { i: Inner { x: Loud { id: 1 }, y: Loud { id: 2 } }, c: Loud { id: 3 } };
        let Inner { x, .. } = o.i;
        print(0);
      }
    `);
    // LIFO: x (1), then o's remaining places in whole-value order: c (3)
    // before i's unbound y (2).
    expect(runEmittedJs(js)).toEqual(["0", "1", "3", "2"]);
  });

  it("disposes the remaining generic field of a partially moved struct without throwing for a number", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair<T> { a: Loud, b: T }
      fn split<T>(p: Pair<T>) {
        let x = p.a;
        print(0);
      }
      fn main() {
        split::<i32>(Pair { a: Loud { id: 1 }, b: 2 });
        split::<Loud>(Pair { a: Loud { id: 3 }, b: Loud { id: 4 } });
      }
    `);
    // The number is skipped; the disposable instantiation is still released.
    expect(runEmittedJs(js)).toEqual(["0", "1", "0", "3", "4"]);
  });

  it("disposes a moved generic field through its destination without throwing for a number", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair<T> { a: T, b: Loud }
      fn split<T>(p: Pair<T>) {
        let x = p.a;
        print(0);
      }
      fn main() {
        split::<i32>(Pair { a: 5, b: Loud { id: 2 } });
        split::<Loud>(Pair { a: Loud { id: 3 }, b: Loud { id: 4 } });
      }
    `);
    // LIFO: x (the moved field) releases before p's remaining b.
    expect(runEmittedJs(js)).toEqual(["0", "2", "0", "3", "4"]);
  });

  const chainProgram = (
    outerImpl: string,
    binding: string,
    body: string,
  ): string => `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    struct Inner { x: Loud, y: Loud }
    struct Outer { i: Inner, c: Loud }
    ${outerImpl}
    fn main() {
      ${binding} o = Outer { i: Inner { x: Loud { id: 1 }, y: Loud { id: 2 } }, c: Loud { id: 3 } };
      ${body}
    }
  `;

  it("rejects destructuring a field out of a struct that implements Drop", (): void => {
    const result = compile(
      chainProgram(
        "impl Drop for Outer { fn drop(&mut self) { print(9); } }",
        "let",
        "let Inner { x, .. } = o.i;",
      ),
    );
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `o.i.x` out of `Outer` because it implements `Drop`",
    ]);
  });

  it("leaves the owner whole when a field pattern binds nothing", (): void => {
    const js = emittedJs(
      chainProgram("", "let", "let Inner { .. } = o.i; let t = o.c; print(0);"),
    );
    expect(runEmittedJs(js)).toEqual(["0", "3", "2", "1"]);
  });

  it("rejects a pattern that binds nothing from a field already moved out", (): void => {
    const result = compile(
      chainProgram("", "let", "let t = o.i; let Inner { .. } = o.i;"),
    );
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "use of moved value `o.i`",
    ]);
  });

  it("rejects a plain read of a Copy field through a place already moved out", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Inner { value: i32 }
      struct Pair { a: Inner, b: Loud }
      fn main() {
        let p = Pair { a: Inner { value: 5 }, b: Loud { id: 1 } };
        let taken = p.a;
        print(p.a.value);
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot use `p.a.value`: `p.a` was moved out",
    ]);
  });

  it("rejects a pattern that reads a Copy field through a place already moved out", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Inner { value: i32 }
      struct Pair { a: Inner, b: Loud }
      fn main() {
        let p = Pair { a: Inner { value: 5 }, b: Loud { id: 1 } };
        let taken = p.a;
        let Pair { a: Inner { value }, b } = p;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "use of partially moved value `p`: `p.a` was moved out",
    ]);
  });
});

describe("releasing a value when a later operand throws", (): void => {
  const prelude = `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    struct Holder { v: Loud, n: i32 }
    struct Sink { n: i32 }
    impl Sink { fn put(&self, x: Loud, n: i32) {} }
    fn loud(id: i32) -> Loud { Loud { id: id } }
    fn at(i: usize) -> i32 { let a = [0]; a[i] }
    fn eat(x: Loud, n: i32) {}
    fn hold(h: Holder, n: i32) {}
    fn two(x: Loud, y: Loud, n: i32) {}
  `;

  it.each([
    { taker: "a method call", body: "Sink { n: 0 }.put(x, at(5));" },
    { taker: "a struct literal", body: "let h = Holder { v: x, n: at(5) };" },
    {
      taker: "a literal in a call",
      body: "hold(Holder { v: x, n: 0 }, at(5));",
    },
    { taker: "a call in an if", body: "eat(x, if true { at(5) } else { 0 });" },
  ])("releases what $taker had not yet taken", ({ body }) => {
    const js = emittedJs(`${prelude}
        fn main() { let x = loud(1); ${body} }
      `);

    expect(outputBeforeThrow(js)).toEqual(["1"]);
  });

  const reassigning = `
    struct Pair { a: Loud, b: Loud }
    fn pair(a: i32, b: i32) -> Pair { Pair { a: loud(a), b: loud(b) } }
    impl Loud { fn take(self, n: i32) {} }
    impl Add for Loud { type Output = Loud; fn add(self, o: Loud) -> Loud { self } }
  `;

  it.each([
    {
      shape: "an argument assigns the binding",
      body: "let mut x = loud(1); eat(x, { x = loud(2); at(5) });",
      released: ["1", "2"],
    },
    {
      shape: "an argument assigns the struct of a field",
      body: "let mut p = pair(1, 2); eat(p.a, { p = pair(3, 4); at(5) });",
      released: ["2", "1", "4", "3"],
    },
    {
      shape: "a method argument refills the receiver",
      body: "let mut p = pair(1, 2); p.a.take({ p.a = loud(3); at(5) });",
      released: ["1", "2", "3"],
    },
    {
      shape: "a right operand assigns the binding",
      body: "let mut x = loud(1); let y = x + { x = loud(2); at(5); loud(3) };",
      released: ["1", "2"],
    },
    {
      shape: "an update base assigns the struct",
      body: "let mut p = pair(1, 2); let q = Pair { a: p.a, ..{ p = pair(3, 4); at(5); pair(5, 6) } };",
      released: ["2", "1", "4", "3"],
    },
  ])(
    "releases a moved value once when $shape and then throws",
    ({ body, released }) => {
      const js = emittedJs(`${prelude} ${reassigning}
        fn main() { ${body} }
      `);

      expect(outputBeforeThrow(js)).toEqual(released);
    },
  );

  it("releases two values handed over together", (): void => {
    const js = emittedJs(`${prelude}
      fn main() { let x = loud(1); let y = loud(2); two(x, y, at(5)); }
    `);

    expect(outputBeforeThrow(js)).toEqual(["2", "1"]);
  });
});

describe("releasing a binding that is given its value late", (): void => {
  it.each([
    { paths: "no path taken", condition: "false", output: ["0"] },
    { paths: "the path taken", condition: "true", output: ["0", "1"] },
  ])("releases only what was stored, with $paths", ({ condition, output }) => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let mut x: Loud;
        if ${condition} { x = Loud { id: 1 }; }
        print(0);
      }
    `);

    expect(runEmittedJs(js)).toEqual(output);
  });
});

describe("partial moves on every branch", (): void => {
  it("disposes the unmoved field once when both branches move the same field", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn run(c: bool) {
        let o = Pair { a: Loud { id: 1 }, b: Loud { id: 2 } };
        if c { let x = o.a; print(10); } else { let y = o.a; print(20); }
        print(0);
      }
      fn main() { run(true); run(false); }
    `);
    // Each branch's moved value is released at the end of that branch's own
    // block; the leftover b (2) goes at the end of run.
    expect(runEmittedJs(js)).toEqual([
      "10",
      "1",
      "0",
      "2",
      "20",
      "1",
      "0",
      "2",
    ]);
  });

  it("releases each field once when one branch moves a field and the other the whole value", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair { a: Loud, b: Loud }
      fn eat(p: Pair) { print(10); }
      fn run(c: bool) {
        let o = Pair { a: Loud { id: 1 }, b: Loud { id: 2 } };
        if c { let x = o.a; } else { eat(o); }
        print(0);
      }
      fn main() { run(true); run(false); }
    `);

    expect(runEmittedJs(js)).toEqual(["1", "0", "2", "10", "2", "1", "0"]);
  });
});

describe("partial moves out of a type with a Drop impl", (): void => {
  it("rejects moving a field out of a struct that implements Drop", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Guard { a: Loud, b: Loud }
      impl Drop for Guard { fn drop(&mut self) { print(9); } }
      fn main() {
        let g = Guard { a: Loud { id: 1 }, b: Loud { id: 2 } };
        let f = g.a;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `g.a` out of `Guard` because it implements `Drop`",
    ]);
  });

  it("names the inner struct when only a nested owner on the path implements Drop", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Inner { x: Loud, y: Loud }
      impl Drop for Inner { fn drop(&mut self) { print(9); } }
      struct Outer { i: Inner, z: Loud }
      fn main() {
        let o = Outer { i: Inner { x: Loud { id: 1 }, y: Loud { id: 2 } }, z: Loud { id: 3 } };
        let f = o.i.x;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `o.i.x` out of `Inner` because it implements `Drop`",
    ]);
  });

  it("still allows moving the whole Drop value and reading its Copy fields", (): void => {
    const js = emittedJs(`
      struct Guard { n: i32 }
      impl Drop for Guard { fn drop(&mut self) { print(self.n); } }
      fn eat(g: Guard) { print(0); }
      fn main() {
        let g = Guard { n: 7 };
        let n = g.n;
        eat(g);
        print(n);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "7", "7"]);
  });

  it("rejects a field move out of a generic struct whose Drop impl covers the instantiation", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Holder<T> { v: T }
      impl<T> Drop for Holder<T> { fn drop(&mut self) { print(9); } }
      fn main() {
        let h = Holder { v: Loud { id: 1 } };
        let f = h.v;
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `h.v` out of `Holder` because it implements `Drop`",
    ]);
  });

  it("allows a field move out of an instantiation the generic struct's Drop impls do not cover", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Holder<T> { v: T, w: Loud }
      impl Drop for Holder<str> { fn drop(&mut self) { print(9); } }
      fn main() {
        let h = Holder { v: Loud { id: 1 }, w: Loud { id: 2 } };
        let f = h.v;
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "1", "2"]);
  });
});

describe("Drop::drop dispose body", (): void => {
  it("runs each element's `drop` body exactly once at scope end for an array of a `Drop` struct", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let arr: [Loud; 2] = [Loud { id: 1 }, Loud { id: 2 }];
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "1", "2"]);
  });

  it("drops a moved array's elements once, in the callee, not again in the caller", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn eat(a: [Loud; 2]) { print(0); }
      fn main() {
        let arr: [Loud; 2] = [Loud { id: 1 }, Loud { id: 2 }];
        eat(arr);
        print(9);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "1", "2", "9"]);
  });

  it("drops the elements of a nested array of a `Drop` struct exactly once each", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      fn main() {
        let arr: [[Loud; 1]; 2] = [[Loud { id: 1 }], [Loud { id: 2 }]];
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "1", "2"]);
  });

  it("compiles and runs an array of a non-`Copy` struct with no `Drop` impl", (): void => {
    const js = emittedJs(`
      struct Boxed { v: i32 }
      fn main() {
        let arr: [Boxed; 2] = [Boxed { v: 1 }, Boxed { v: 2 }];
        print(arr[1].v);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["2"]);
  });

  it("runs the resolved `drop` body at scope end", (): void => {
    const js = emittedJs(`
      struct Loud { id: i32 }
      impl Drop for Loud {
        fn drop(&mut self) { print(self.id); }
      }
      fn main() {
        let a = Loud { id: 1 };
        print(0);
      }
    `);
    expect(js).toContain("Loud$Drop$drop(");
    expect(runEmittedJs(js)).toEqual(["0", "1"]);
  });

  it("runs `drop` before releasing the struct's own fields", (): void => {
    const js = emittedJs(`
      struct Inner { tag: i32 }
      impl Drop for Inner { fn drop(&mut self) { print(self.tag); } }
      struct Outer { inner: Inner }
      impl Drop for Outer { fn drop(&mut self) { print(99); } }
      fn main() {
        let o = Outer { inner: Inner { tag: 7 } };
        print(0);
      }
    `);
    // Outer's drop (99) runs, then its `inner` field is released (7).
    expect(runEmittedJs(js)).toEqual(["0", "99", "7"]);
  });

  it("rejects `impl Drop` for an enum rather than silently ignoring it", (): void => {
    const result = compile(`
      enum State { On, Off }
      impl Drop for State { fn drop(&mut self) { print(1); } }
      fn main() {}
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toContain(
      "`Drop` for an enum is not yet supported",
    );
  });

  it("keeps the no-op disposer for a struct with no `Drop` impl", (): void => {
    const js = emittedJs(`
      struct Plain { x: i32 }
      fn main() { let p = Plain { x: 1 }; print(p.x); }
    `);
    expect(js).not.toContain("$Drop$drop");
    expect(js).toContain("[Symbol.dispose]() {}");
  });

  it("runs `drop` for a tuple struct too", (): void => {
    const js = emittedJs(`
      struct Res(i32);
      impl Drop for Res { fn drop(&mut self) { print(42); } }
      fn main() { let r = Res(5); print(0); }
    `);
    expect(js).toContain("Res$Drop$drop(");
    expect(runEmittedJs(js)).toEqual(["0", "42"]);
  });

  it("runs each instantiation's own `drop` body, not whichever one was registered last", (): void => {
    const js = emittedJs(`
      struct Pair<T> { a: T }
      impl Drop for Pair<i32> { fn drop(&mut self) { print(1); } }
      impl Drop for Pair<str> { fn drop(&mut self) { print(2); } }
      fn main() {
        let a = Pair { a: 1 };
        let b = Pair { a: "s" };
        print(0);
      }
    `);
    // Scope-end disposal is LIFO: `b` (Pair<str>) first, then `a` (Pair<i32>).
    expect(runEmittedJs(js)).toEqual(["0", "2", "1"]);
  });

  it("runs each instantiation's own `drop` body for a tuple struct too, not whichever one was registered last", (): void => {
    const js = emittedJs(`
      struct Pair<T>(T);
      impl Drop for Pair<i32> { fn drop(&mut self) { print(1); } }
      impl Drop for Pair<str> { fn drop(&mut self) { print(2); } }
      fn main() {
        let a = Pair(1);
        let b = Pair("s");
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "2", "1"]);
  });

  it("runs a generic impl's own `drop` body for every instantiation of its target", (): void => {
    const js = emittedJs(`
      struct Pair<T> { a: T }
      impl<T> Drop for Pair<T> { fn drop(&mut self) { print(1); } }
      fn main() {
        let a = Pair { a: 1 };
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "1"]);
  });

  it("prefers a concrete instantiation's own `drop` body over a generic impl covering the same target", (): void => {
    const js = emittedJs(`
      struct Pair<T> { a: T }
      impl Drop for Pair<i32> { fn drop(&mut self) { print(1); } }
      fn main() {
        let a = Pair { a: 1 };
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "1"]);
  });

  it("matches the right drop impl when an earlier disjoint pattern only partially binds before failing", (): void => {
    const js = emittedJs(`
      struct Triple<A, B, C> { a: A, b: B, c: C }
      impl<T> Drop for Triple<T, i32, T> { fn drop(&mut self) { print(1); } }
      impl<T> Drop for Triple<str, T, T> { fn drop(&mut self) { print(2); } }
      fn main() {
        let v = Triple { a: "s", b: true, c: true };
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "2"]);
  });

  it("passes a generic Drop impl's own bound witness to the disposed value's drop call", (): void => {
    const js = emittedJs(`
      trait Marker { fn mark(&self) -> i32; }
      struct Num { v: i32 }
      impl Marker for Num { fn mark(&self) -> i32 { self.v } }
      struct Wrapper<T> { value: T }
      impl<T: Marker> Drop for Wrapper<T> {
        fn drop(&mut self) { print(self.value.mark()); }
      }
      fn main() {
        let w = Wrapper { value: Num { v: 7 } };
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "7"]);
  });

  it("substitutes a dependent impl-level bound's own type argument before resolving its drop witness", (): void => {
    const js = emittedJs(`
      trait Convert<T> { fn convert(&self) -> T; }
      struct P { n: i32 }
      impl Convert<i32> for P { fn convert(&self) -> i32 { self.n } }
      struct Pair<A, B> { a: A, b: B }
      impl<A: Convert<B>, B> Drop for Pair<A, B> {
        fn drop(&mut self) { print(self.a.convert()); }
      }
      fn main() {
        let pair = Pair { a: P { n: 7 }, b: 0 };
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "7"]);
  });

  it("pre-reserves a generic Drop impl's own hoisted witness name before an earlier local can claim it", (): void => {
    const js = emittedJs(`
      trait Marker { fn mark(&self) -> i32; }
      struct Num { v: i32 }
      impl Marker for Num { fn mark(&self) -> i32 { self.v } }
      struct Wrapper<T> { value: T }
      impl<T: Marker> Drop for Wrapper<T> {
        fn drop(&mut self) { print(self.value.mark()); }
      }
      fn main() {
        let __witness_Marker_Num = 99;
        let w = Wrapper { value: Num { v: 7 } };
        print(0);
        print(__witness_Marker_Num);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0", "99", "7"]);
  });

  it("does not attach a generic Drop impl's own drop body when its bound is not satisfied by the constructed value", (): void => {
    const js = emittedJs(`
      trait Marker { fn mark(&self) -> i32; }
      struct Plain { v: i32 }
      struct Wrapper<T> { value: T }
      impl<T: Marker> Drop for Wrapper<T> {
        fn drop(&mut self) { print(self.value.mark()); }
      }
      fn main() {
        let w = Wrapper { value: Plain { v: 1 } };
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["0"]);
  });
});

describe("partial moves out of a bounded Drop impl's type", (): void => {
  const program = (instantiation: string): string => `
    trait Marker { fn mark(&self) -> i32; }
    struct Num { v: i32 }
    impl Marker for Num { fn mark(&self) -> i32 { self.v } }
    struct Plain { v: i32 }
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    struct Wrapper<T> { a: Loud, b: T }
    impl<T: Marker> Drop for Wrapper<T> {
      fn drop(&mut self) { print(self.b.mark()); }
    }
    fn main() {
      let w = Wrapper { a: Loud { id: 1 }, b: ${instantiation} };
      let x = w.a;
      print(0);
    }
  `;

  it("compiles a field move out of an instantiation whose Drop bound is unsatisfied, and runs no drop body", (): void => {
    const js = emittedJs(program("Plain { v: 2 }"));
    expect(runEmittedJs(js)).toEqual(["0", "1"]);
  });

  it("rejects moving a field out of an instantiation whose bound is satisfied", (): void => {
    const result = compile(program("Num { v: 2 }"));
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `w.a` out of `Wrapper` because it implements `Drop`",
    ]);
  });
});

describe("partial moves out of a type whose Drop bound depends on an abstract parameter", (): void => {
  it("rejects a field move out of a bounded Drop type whose type argument is still abstract", (): void => {
    const result = compile(`
      trait Marker { fn mark(&self) -> i32; }
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Wrapper<T> { a: Loud, b: T }
      impl<T: Marker> Drop for Wrapper<T> {
        fn drop(&mut self) { print(self.b.mark()); }
      }
      fn split<T>(w: Wrapper<T>) {
        let x = w.a;
      }
      fn main() {}
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `w.a` out of `Wrapper` because it implements `Drop`",
    ]);
  });
});

describe("partial moves out of a type whose specialized Drop impl may match an abstract parameter", (): void => {
  const program = (instantiation: string): string => `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    struct Holder<T> { a: Loud, b: T }
    impl Drop for Holder<Loud> {
      fn drop(&mut self) { print(9); }
    }
    fn split<T>(h: Holder<T>) {
      let x = h.a;
    }
    fn main() {
      ${instantiation}
    }
  `;

  it("rejects a field move out of a generic parameter's type that a specialized Drop impl could match", (): void => {
    const result = compile(program(""));
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "cannot move `h.a` out of `Holder` because it implements `Drop`",
    ]);
  });

  it("still compiles a field move out of a type whose only Drop impl cannot match its other argument", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
      struct Pair<T, U> { a: Loud, b: T, c: U }
      impl<T> Drop for Pair<T, bool> {
        fn drop(&mut self) { print(9); }
      }
      fn split<T>(p: Pair<T, i32>) {
        let x = p.a;
      }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("partial moves out of a match or if-let scrutinee", (): void => {
  const prelude = `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    struct Inner { x: Loud, y: Loud }
    struct Outer { i: Inner, z: Loud }
    fn eat(l: Loud) {}
  `;

  it("disposes the ignored sibling of a field a match arm destructures", (): void => {
    const js = emittedJs(`
      ${prelude}
      fn main() {
        let o = Outer { i: Inner { x: Loud { id: 1 }, y: Loud { id: 2 } }, z: Loud { id: 3 } };
        match o.i {
          Inner { x, .. } => { eat(x); }
        }
        print(0);
      }
    `);
    // eat drops x (1), then o's leftovers: z (3) before i's y (2).
    expect(runEmittedJs(js)).toEqual(["1", "0", "3", "2"]);
  });

  it("disposes the ignored sibling of a field an if-let destructures", (): void => {
    const js = emittedJs(`
      ${prelude}
      fn main() {
        let o = Outer { i: Inner { x: Loud { id: 1 }, y: Loud { id: 2 } }, z: Loud { id: 3 } };
        if let Inner { x, .. } = o.i {
          eat(x);
        }
        print(0);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["1", "0", "3", "2"]);
  });
});

describe("destructuring a large array of a Copy element type", (): void => {
  it("compiles without building per-element move metadata", (): void => {
    const result = compile(`
      fn head(a: [i32; 1000000000]) -> i32 {
        let [x, ..] = a;
        x
      }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("binding the rest of a large array held in an enum", (): void => {
  it("compiles without listing every position of the array", (): void => {
    const result = compile(`
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) {} }
      enum Many { All([Loud; 1000000000]) }
      fn take(m: Many) {
        match m {
          Many::All([_, ..rest]) => {}
        }
      }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("a match that moves a field out of its scrutinee", (): void => {
  const prelude = `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    struct Tagged { n: i32, v: Loud, w: Loud }
    struct Holder { t: Tagged }
    fn eat(l: Loud) {}
  `;

  it("rejects using a field a match arm moved out of its scrutinee", (): void => {
    const result = compile(`
      ${prelude}
      fn main() {
        let h = Holder { t: Tagged { n: 1, v: Loud { id: 1 }, w: Loud { id: 2 } } };
        match h.t {
          Tagged { v, .. } => { eat(v); }
        }
        eat(h.t.v);
      }
    `);
    expect(result.diagnostics.map((d) => messageOf(d))).toEqual([
      "use of moved value `h.t.v`",
    ]);
  });
});

describe("std prelude", (): void => {
  it("resolves a user `impl Drop for X` against the prelude without a local trait declaration", (): void => {
    const result = compile(`
      struct Handle { fd: i32 }
      impl Drop for Handle { fn drop(&mut self) {} }
      fn main() {}
    `);
    expect(result.diagnostics).toEqual([]);
    expect(isSome(result.code)).toBe(true);
  });

  it("rejects `impl Eq for X` with no `impl PartialEq for X`, resolving Eq's supertrait from the prelude", (): void => {
    const result = compile(`
      struct Counter { n: i32 }
      impl Eq for Counter {}
      fn main() {}
    `);
    expect(isNone(result.code)).toBe(true);
    expect(result.diagnostics.map((d) => `${d.code}: ${messageOf(d)}`)).toEqual(
      [
        "HEDGE-TRAIT-002: the trait bound `Counter: PartialEq` is not satisfied",
      ],
    );
  });

  it("still recovers a missing-item-name error whose source offset collides with a prelude token", (): void => {
    // The bad-name token (`struct`) is padded to sit at the same source
    // offset as the prelude's first `fn`, the case where a span-keyed
    // recovery lookup could pick the prelude token instead of the user's.
    const pad = " ".repeat(PRELUDE_SOURCE.indexOf("fn ") - "fn ".length);
    const result = compile(
      `${pad}fn struct() {}\nfn main() { let x: Bogus = 1; }`,
    );
    expect(result.diagnostics.map((d) => d.code)).toEqual([
      "HEDGE-PARSE-001",
      "HEDGE-NAME-001",
    ]);
  });

  it("leaves emitted JavaScript byte-identical to the same program compiled before the prelude existed", (): void => {
    const result = compile(`
      struct Point { x: i32, y: i32 }
      fn main() {
        let mut p = Point { x: 1, y: 2 };
        p.x = p.x + p.y;
      }
    `);
    assert(isSome(result.code), "expected code");
    const { javascript } = result.code.value;
    assert(isSome(javascript), "expected javascript");
    expect(javascript.value).toBe(
      [
        "#!/usr/bin/env node",
        "",
        "function main() {",
        "  let p = ({x: 1, y: 2, [Symbol.dispose]() {}});",
        "  p.x = ((p.x + p.y)|0);",
        "}",
        "",
        "main();",
        "",
      ].join("\n"),
    );
  });

  it("omits Option and Result impl functions from a program that never uses them", (): void => {
    const js = emittedJs(`
      fn main() {}
    `);
    expect(js).not.toContain("Option$");
    expect(js).not.toContain("Result$");
  });

  it("emits Option's clone function when the program clones an Option", (): void => {
    const js = emittedJs(`
      struct Num { n: i32 }
      impl Clone for Num {
        fn clone(&self) -> Num { Num { n: self.n } }
      }
      fn main() {
        let a = Option::Some(Num { n: 1 });
        let b = a.clone();
      }
    `);
    expect(js).toContain("function Option$Clone$clone(");
    expect(js).not.toContain("Result$");
  });

  it("keeps Option's eq function when it is reached only through a generic bound's witness", (): void => {
    const js = emittedJs(`
      struct Num { n: i32 }
      impl PartialEq for Num {
        fn eq(&self, other: &Num) -> bool { self.n == other.n }
      }
      fn same<T: PartialEq>(a: T, b: T) -> bool { a == b }
      fn main() {
        print(same(Option::Some(Num { n: 1 }), Option::Some(Num { n: 1 })));
      }
    `);
    expect(js).toContain("function Option$PartialEq$eq(");
  });

  it("runs .clone() on an i32 through the prelude's primitive Clone impl", (): void => {
    const js = emittedJs(`
      fn main() {
        let a: i32 = 5;
        let b: i32 = a.clone();
        print(b);
      }
    `);
    expect(js).toContain("i32$Clone$clone(a)");
    expect(runEmittedJs(js)).toEqual(["5"]);
  });

  it("keeps every digit when cloning an i64 beyond the safe integer range", (): void => {
    const js = emittedJs(`
      fn main() {
        let a: i64 = 9007199254740993;
        print(a.clone());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["9007199254740993"]);
  });

  it("passes the primitive Clone witness to a generic function bounded by Clone", (): void => {
    const js = emittedJs(`
      fn dup<T: Clone>(x: &T) -> T { x.clone() }
      fn main() {
        let a: i32 = 5;
        print(dup(&a));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["5"]);
  });

  it("clones an Option<i32> into a value that compares equal to the original", (): void => {
    const js = emittedJs(`
      fn main() {
        let o: Option<i32> = Option::Some(7);
        let p: Option<i32> = o.clone();
        print(p == o);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["true"]);
  });

  it("runs a user trait method implemented for i32, directly and through a generic bound", (): void => {
    const js = emittedJs(`
      trait Double { fn double(&self) -> i32; }
      impl Double for i32 {
        fn double(&self) -> i32 { *self * 2 }
      }
      fn twice<T: Double>(x: &T) -> i32 { x.double() }
      fn main() {
        let a: i32 = 4;
        print(a.double());
        print(",");
        print(twice(&a));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["8", ",", "8"]);
  });

  it("omits primitive Clone and Default functions from a program that never uses them", (): void => {
    const js = emittedJs(`
      fn main() {}
    `);
    expect(js).not.toContain("i32$");
    expect(js).not.toContain("f64$");
  });
});

describe("+ / & / << on a type with an operator-trait impl", (): void => {
  it("lowers `+` on a struct to a call of the impl's `add` free function and runs it", (): void => {
    const js = emittedJs(`
      struct Point { x: i32 }
      impl Add for Point {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { Point { x: self.x + rhs.x } }
      }
      fn main() {
        let a = Point { x: 3 };
        let b = Point { x: 4 };
        let c = a + b;
        print(c.x);
      }
    `);
    expect(js).toContain("Point$Add$add(a, b)");
    expect(js).not.toContain("a.add(b)");
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("dispatches an operator on a generic-target impl's own reserved name, not a colliding user function", (): void => {
    const js = emittedJs(`
      struct Wrapper<T> { v: T }
      impl<T> Add for Wrapper<T> {
        type Output = Self;
        fn add(self, rhs: Self) -> Self::Output { self }
      }
      fn Wrapper$Add$add() -> i32 { 99 }
      fn main() {
        let a = Wrapper { v: 3 };
        let b = Wrapper { v: 4 };
        let c = a + b;
        print(c.v);
        print(Wrapper$Add$add());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["3", "99"]);
  });

  it("lowers `&` on a struct to a call of the impl's `bitand` free function and runs it", (): void => {
    const js = emittedJs(`
      struct Flags { bits: i32 }
      impl BitAnd for Flags {
        type Output = Self;
        fn bitand(self, rhs: Self) -> Self::Output { Flags { bits: self.bits & rhs.bits } }
      }
      fn main() {
        let a = Flags { bits: 6 };
        let b = Flags { bits: 3 };
        let c = a & b;
        print(c.bits);
      }
    `);
    expect(js).toContain("Flags$BitAnd$bitand(a, b)");
    expect(js).not.toContain("a.bitand(b)");
    expect(runEmittedJs(js)).toEqual(["2"]);
  });

  it("lowers `<<` on a struct to a call of the impl's `shl` free function and runs it", (): void => {
    const js = emittedJs(`
      struct Shifted { bits: i32 }
      impl Shl for Shifted {
        type Output = Self;
        fn shl(self, rhs: Self) -> Self::Output { Shifted { bits: self.bits << rhs.bits } }
      }
      fn main() {
        let a = Shifted { bits: 1 };
        let b = Shifted { bits: 3 };
        let c = a << b;
        print(c.bits);
      }
    `);
    expect(js).toContain("Shifted$Shl$shl(a, b)");
    expect(js).not.toContain("a.shl(b)");
    expect(runEmittedJs(js)).toEqual(["8"]);
  });

  it("dispatches `+` on an `Add`-bound generic parameter through the witness", (): void => {
    const js = emittedJs(`
      fn combine<T: Add>(a: T, b: T) -> T { a + b }
      fn main() { print("done"); }
    `);
    expect(js).toContain("_witness_T_Add.add(a, b)");
    expect(js).not.toContain("a.add(b)");
  });
});

describe("#[monomorphize] specialization", (): void => {
  it("emits an extra specialized copy of an opted-in generic function and lowers a ground-type call to it", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn main() { print(identity(3)); }
    `);
    expect(js).toContain("function identity(x)");
    expect(js).toMatch(/function identity\$\w*i32\w*\(x\)/);
    expect(js).not.toMatch(/print\(identity\(/);
    expect(runEmittedJs(js)).toEqual(["3"]);
  });

  it("emits one specialized copy per distinct instantiation, however many call sites share it", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn main() {
        print(identity(1));
        print(identity(2));
        print(identity(true));
      }
    `);
    expect(js.match(/function identity\$/g)).toHaveLength(2);
    expect(runEmittedJs(js)).toEqual(["1", "2", "true"]);
  });

  it("passes the witness to a specialized copy of a bounded generic function", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.n } }
      #[monomorphize]
      fn render<T: Draw>(t: &T) -> i32 { t.draw() }
      fn main() {
        let p = P { n: 7 };
        print(render(&p));
      }
    `);
    expect(js).toMatch(/function render\$\w*\(t, _witness_T_Draw\)/);
    expect(js).toMatch(/render\$\w*\(p, __witness_Draw_P\)/);
    expect(runEmittedJs(js)).toEqual(["7"]);
  });

  it("keeps a call inside another generic function on the erased function", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn outer<U>(y: U) -> U { identity(y) }
      fn main() { print(outer(5)); }
    `);
    expect(js).not.toMatch(/function identity\$/);
    expect(js).toContain("return identity(y);");
    expect(runEmittedJs(js)).toEqual(["5"]);
  });

  it("never specializes a call without the attribute", (): void => {
    const js = emittedJs(`
      fn identity<T>(x: T) -> T { x }
      fn main() { print(identity(3)); }
    `);
    expect(js).not.toMatch(/identity\$/);
    expect(js).toContain("print(identity(3));");
  });

  it("ignores the attribute on a non-generic function", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn one() -> i32 { 1 }
      fn main() { print(one()); }
    `);
    expect(js).not.toMatch(/one\$/);
  });

  it("renames a specialized copy whose name collides with a user function", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn identity$3_i32() -> i32 { 9 }
      fn main() { print(identity(3)); print(identity$3_i32()); }
    `);
    expect(runEmittedJs(js)).toEqual(["3", "9"]);
  });

  it("dispatches a dyn Trait method call through the witness, not a specialization", (): void => {
    const js = emittedJs(`
      trait Draw { fn draw(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.n } }
      #[monomorphize]
      fn keep<T>(x: T) -> T { x }
      fn call(d: &dyn Draw) -> i32 { d.draw() }
      fn main() {
        let p = P { n: 4 };
        print(call(&p));
        print(keep(1));
      }
    `);
    expect(js).toContain("d.witness.draw(d.value)");
    expect(runEmittedJs(js)).toEqual(["4", "1"]);
  });

  it("calls a block-local function shadowing an opted-in one without specializing it", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn main() {
        fn identity<T>(x: T) -> T { x }
        print(identity(8));
      }
    `);
    expect(js).not.toMatch(/function identity\$/);
    expect(runEmittedJs(js)).toEqual(["8"]);
  });

  it("specializes per turbofish-chosen, struct, and array instantiation, each once", (): void => {
    const js = emittedJs(`
      struct P { n: i32 }
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn main() {
        print(identity::<i64>(2));
        let a = identity([1, 2]);
        print(a[0]);
        let p = identity(P { n: 6 });
        print(p.n);
      }
    `);
    expect(js.match(/function identity\$/g)).toHaveLength(3);
  });

  it("still specializes when the opted-in function also carries a doc comment", (): void => {
    const js = emittedJs(`
      /// returns its argument
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn main() { print(identity(3)); }
    `);
    expect(js).toMatch(/function identity\$\w*i32\w*\(x\)/);
  });

  it("calls the specialized function when an earlier local or parameter is named like it", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn shadowed(identity$3_i32: i32) -> i32 { identity(identity$3_i32) }
      fn main() {
        let identity$3_i32 = 9;
        print(identity(3));
        print(identity$3_i32);
        print(shadowed(5));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["3", "9", "5"]);
  });

  it("returns the argument when a monomorphized function is called through a local alias (let f = identity)", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn main() {
        let f = identity;
        print(f(3));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["3"]);
  });

  it("emits one copy per same-named struct from different scopes, at any nesting depth", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn a() -> i32 {
        struct P { x: i32 }
        let p = identity(P { x: 1 });
        let q = identity([P { x: 2 }]);
        p.x + q[0].x
      }
      fn b() -> bool {
        struct P { x: bool }
        let p = identity(P { x: true });
        let q = identity([P { x: false }]);
        p.x || q[0].x
      }
      fn main() {
        print(a());
        print(b());
      }
    `);
    expect(js.match(/^function identity\$/gm)).toHaveLength(4);
    expect(runEmittedJs(js)).toEqual(["3", "true"]);
  });

  it("emits one copy per same-named struct from different scopes behind a reference", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn a() -> i32 {
        struct P { x: i32 }
        let p = P { x: 1 };
        let r = identity(&p);
        r.x
      }
      fn b() -> bool {
        struct P { x: bool }
        let p = P { x: true };
        let r = identity(&p);
        r.x
      }
      fn main() {
        print(a());
        print(b());
      }
    `);
    expect(js.match(/^function identity\$/gm)).toHaveLength(2);
    expect(runEmittedJs(js)).toEqual(["1", "true"]);
  });

  it("calls the reassigned function through a mutable alias of a monomorphized function", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn other(x: i32) -> i32 { x + 100 }
      fn main() {
        let mut f = identity;
        f = other;
        print(f(3));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["103"]);
  });

  it("evaluates the side effects of a computed callee of a monomorphized function", (): void => {
    const js = emittedJs(`
      #[monomorphize]
      fn identity<T>(x: T) -> T { x }
      fn main() {
        print(({ print(9); identity })(3));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["9", "3"]);
  });
});

describe("dyn Trait downcasting", (): void => {
  const DRAW_AND_CIRCLE = `
    trait Draw { fn draw(&self) -> i32; }
    struct Circle { r: i32 }
    impl Draw for Circle { fn draw(&self) -> i32 { self.r } }
  `;

  function diagnosticMessages(source: string): string[] {
    return compile(source).diagnostics.map((d) => messageOf(d));
  }

  it("downcasts through a trait that declares a method named like the type tag field", (): void => {
    const js = emittedJs(`
      trait Draw { fn $type(&self) -> i32; }
      struct Circle { r: i32 }
      impl Draw for Circle { fn $type(&self) -> i32 { self.r } }
      fn radius(d: &dyn Draw) -> i32 {
        match d.downcast_ref::<Circle>() {
          Option::Some(c) => c.r,
          Option::None => 0 - 1,
        }
      }
      fn main() {
        let c = Circle { r: 3 };
        print(radius(&c));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["3"]);
  });

  it("downcasts through a trait object of a parameterized trait", (): void => {
    const js = emittedJs(`
      trait Tag<T> { fn tag(&self) -> i32; }
      struct Circle { r: i32 }
      struct Square { s: i32 }
      impl Tag<i32> for Circle { fn tag(&self) -> i32 { self.r } }
      impl Tag<i32> for Square { fn tag(&self) -> i32 { self.s } }
      fn radius(d: &dyn Tag<i32>) -> i32 {
        match d.downcast_ref::<Circle>() {
          Option::Some(c) => c.r,
          Option::None => 0,
        }
      }
      fn main() {
        let c = Circle { r: 7 };
        let s = Square { s: 2 };
        print(radius(&c));
        print(radius(&s));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["7", "0"]);
  });

  it("rejects downcast_mut called through a shared reference to a trait object", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) {
          match d.downcast_mut::<Circle>() {
            Option::Some(c) => {}
            Option::None => {}
          }
        }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual([
      "cannot call `&mut self` method `downcast_mut` through a shared reference",
    ]);
  });

  it("rejects an owned downcast called through a reference to a trait object", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) {
          match d.downcast::<Circle>() {
            Option::Some(c) => {}
            Option::None => {}
          }
        }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual([
      "`downcast` consumes the trait object and cannot be called through a reference; use `downcast_ref` or `downcast_mut`",
    ]);
  });

  it("rejects using a trait object again after an owned downcast consumed it", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn main() {
          let d: dyn Draw = Circle { r: 5 };
          let a = d.downcast::<Circle>();
          let b = d.downcast::<Circle>();
        }
      `),
    ).toEqual(["use of moved value `d`"]);
  });

  it("rejects annotating a downcast_ref result as an owned Option", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) {
          let x: Option<Circle> = d.downcast_ref::<Circle>();
        }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual([
      "type mismatch: explicit annotation does not match initializer type",
    ]);
  });

  it("rejects downcasting to a generic type, whose instantiations are erased at runtime", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        struct Wrapper<T> { value: T }
        impl<T> Draw for Wrapper<T> { fn draw(&self) -> i32 { 1 } }
        fn f(d: &dyn Draw) {
          match d.downcast_ref::<Wrapper<i32>>() {
            Option::Some(w) => {}
            Option::None => {}
          }
        }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual([
      "cannot downcast to `Wrapper<i32>`: generic types are erased at runtime, so it has no runtime identity to compare",
    ]);
  });

  it("rejects downcasting to a generic parameter", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f<T: Draw>(d: &dyn Draw) {
          match d.downcast_ref::<T>() {
            Option::Some(t) => {}
            Option::None => {}
          }
        }
        fn main() { let c = Circle { r: 1 }; f::<Circle>(&c); }
      `),
    ).toEqual([
      "cannot downcast to `T`: generic types are erased at runtime, so it has no runtime identity to compare",
    ]);
  });

  it("rejects downcasting to an associated type projection of a generic parameter", (): void => {
    expect(
      diagnosticMessages(`
        trait Draw { fn draw(&self) -> i32; }
        trait Source { type Item; fn get(&self) -> i32; }
        impl<X> Draw for X { fn draw(&self) -> i32 { 1 } }
        fn f<T: Source>(d: &dyn Draw) {
          match d.downcast_ref::<T::Item>() {
            Option::Some(i) => {}
            Option::None => {}
          }
        }
        fn main() {}
      `),
    ).toEqual([
      "cannot downcast to `T::Item`: generic types are erased at runtime, so it has no runtime identity to compare",
    ]);
  });

  it("rejects a downcast with no type argument", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) { let x = d.downcast_ref(); }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual([
      "`downcast_ref` declares 1 generic parameter(s), but the turbofish supplies 0",
    ]);
  });

  it("rejects a downcast with two type arguments", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) { let x = d.downcast_ref::<Circle, Circle>(); }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual([
      "`downcast_ref` declares 1 generic parameter(s), but the turbofish supplies 2",
    ]);
  });

  it("rejects a downcast called with a value argument", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) { let x = d.downcast_ref::<Circle>(1); }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual([
      "method `downcast_ref` takes 0 argument(s), but 1 was supplied",
    ]);
  });

  it("leaves an inherent method named downcast_ref on a concrete receiver alone", (): void => {
    const js = emittedJs(`
      struct Holder { n: i32 }
      impl Holder { fn downcast_ref(&self) -> i32 { self.n } }
      fn main() {
        let h = Holder { n: 9 };
        print(h.downcast_ref());
      }
    `);
    expect(runEmittedJs(js)).toEqual(["9"]);
  });

  it("prefers a trait's own method named downcast_ref over the built-in", (): void => {
    const js = emittedJs(`
      trait Draw { fn downcast_ref(&self) -> i32; }
      struct Circle { r: i32 }
      impl Draw for Circle { fn downcast_ref(&self) -> i32 { self.r } }
      fn f(d: &dyn Draw) -> i32 { d.downcast_ref() }
      fn main() {
        let c = Circle { r: 4 };
        print(f(&c));
      }
    `);
    expect(runEmittedJs(js)).toEqual(["4"]);
  });

  it("rejects a downcast on a receiver that is not a trait object", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn main() {
          let c = Circle { r: 1 };
          let x = c.downcast_ref::<Circle>();
        }
      `),
    ).toEqual(["no method `downcast_ref` found for type `Circle`"]);
  });

  it("reports an unresolved downcast target once, without a trait-bound cascade", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) { let x = d.downcast_ref::<Missing>(); }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual(["cannot find type `Missing` in this scope"]);
  });

  it("rejects a reference as the downcast target", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) { let x = d.downcast_ref::<&Circle>(); }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual(["the trait bound `&Circle: Draw` is not satisfied"]);
  });

  it("types an owned downcast as an Option of the target itself", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn main() {
          let d: dyn Draw = Circle { r: 1 };
          let x: Option<Circle> = d.downcast::<Circle>();
        }
      `),
    ).toEqual([]);
  });

  it("rejects annotating a downcast_mut result as an owned Option", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &mut dyn Draw) {
          let x: Option<Circle> = d.downcast_mut::<Circle>();
        }
        fn main() { let mut c = Circle { r: 1 }; f(&mut c); }
      `),
    ).toEqual([
      "type mismatch: explicit annotation does not match initializer type",
    ]);
  });

  it("rejects downcasting to the unit type when it does not implement the trait", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) { let x = d.downcast_ref::<()>(); }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual(["the trait bound `(): Draw` is not satisfied"]);
  });

  it.each([
    ["an array of a generic parameter", "[T; 1]", "fn f<T>", "f::<i32>"],
    ["a reference to a generic parameter", "&T", "fn f<T>", "f::<i32>"],
    ["an array of a generic type instantiation", "[W<i32>; 1]", "fn f", "f"],
  ])(
    "rejects downcasting to %s",
    (_name: string, target: string, signature: string, call: string): void => {
      expect(
        diagnosticMessages(`
          trait Draw { fn draw(&self) -> i32; }
          impl<X> Draw for X { fn draw(&self) -> i32 { 1 } }
          struct W<T> { v: T }
          ${signature}(d: &dyn Draw) { let x = d.downcast_ref::<${target}>(); }
          fn main() { let n: i32 = 1; ${call}(&n); }
        `),
      ).toEqual([
        `cannot downcast to \`${target}\`: generic types are erased at runtime, so it has no runtime identity to compare`,
      ]);
    },
  );

  it("rejects downcast_mut on an owned binding that is not declared mut", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn main() {
          let d: dyn Draw = Circle { r: 1 };
          match d.downcast_mut::<Circle>() {
            Option::Some(c) => {}
            Option::None => {}
          }
        }
      `),
    ).toEqual([
      "cannot call `&mut self` method `downcast_mut` on `d`, which is not declared `mut`",
    ]);
  });

  it("rejects downcast_mut on an owned parameter that is not declared mut", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: dyn Draw) {
          match d.downcast_mut::<Circle>() {
            Option::Some(c) => {}
            Option::None => {}
          }
        }
        fn main() { let d: dyn Draw = Circle { r: 1 }; f(d); }
      `),
    ).toEqual([
      "cannot call `&mut self` method `downcast_mut` on `d`, which is not declared `mut`",
    ]);
  });

  it("accepts downcast_mut on an owned binding declared mut", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn main() {
          let mut d: dyn Draw = Circle { r: 1 };
          match d.downcast_mut::<Circle>() {
            Option::Some(c) => {}
            Option::None => {}
          }
        }
      `),
    ).toEqual([]);
  });

  it("rejects downcast_mut on a trait object reached by dereferencing a shared reference", (): void => {
    expect(
      diagnosticMessages(`${DRAW_AND_CIRCLE}
        fn f(d: &dyn Draw) {
          match (*d).downcast_mut::<Circle>() {
            Option::Some(c) => {}
            Option::None => {}
          }
        }
        fn main() { let c = Circle { r: 1 }; f(&c); }
      `),
    ).toEqual([
      "cannot call `&mut self` method `downcast_mut` through a shared reference",
    ]);
  });
});

describe("shared binding of a &mut dyn initializer", (): void => {
  it("binds the dyn box itself so a method call on it runs", (): void => {
    const js = emittedJs(`
      trait T { fn draw(&self); }
      struct S { a: i32 }
      impl T for S {
        fn draw(&self) { print(self.a); }
      }
      fn main() {
        let mut d: dyn T = S { a: 1 };
        let &x = &mut d;
        x.draw();
      }
    `);
    expect(runEmittedJs(js)).toEqual(["1"]);
  });
});

describe("a dyn binding destructured out of a &mut", (): void => {
  const PRELUDE = `
    trait T { fn draw(&self); }
    struct S { a: i32 }
    impl T for S {
      fn draw(&self) { print(self.a); }
    }
    struct H { d: dyn T }
    enum W { Only(dyn T) }
  `;

  it.each([
    {
      name: "an array element of a let",
      body: `
        let mut xs: [dyn T; 1] = [S { a: 1 }];
        let [x] = &mut xs;
        x.draw();
      `,
      expected: ["1"],
    },
    {
      name: "two array elements of a let",
      body: `
        let mut xs: [dyn T; 2] = [S { a: 1 }, S { a: 2 }];
        let [x, y] = &mut xs;
        x.draw();
        y.draw();
      `,
      expected: ["1", "2"],
    },
    {
      name: "a struct field of a let",
      body: `
        let mut h = H { d: S { a: 1 } };
        let H { d } = &mut h;
        d.draw();
      `,
      expected: ["1"],
    },
    {
      name: "a variant payload of a let",
      body: `
        let mut w = W::Only(S { a: 1 });
        let W::Only(x) = &mut w;
        x.draw();
      `,
      expected: ["1"],
    },
    {
      name: "an explicit &mut element of a let",
      body: `
        let mut xs: [dyn T; 1] = [S { a: 1 }];
        let [&mut x] = &mut xs;
        x.draw();
      `,
      expected: ["1"],
    },
    {
      name: "an array element of a match arm",
      body: `
        let mut xs: [dyn T; 1] = [S { a: 1 }];
        match &mut xs {
          [x] => x.draw(),
        }
      `,
      expected: ["1"],
    },
    {
      name: "a variant payload of a match arm",
      body: `
        let mut w = W::Only(S { a: 1 });
        match &mut w {
          W::Only(x) => x.draw(),
        }
      `,
      expected: ["1"],
    },
  ])(
    "runs a method call on the binding ($name)",
    ({ body, expected }): void => {
      const js = emittedJs(`${PRELUDE} fn main() { ${body} }`);
      expect(runEmittedJs(js)).toEqual(expected);
    },
  );

  it("runs a method call on a binding destructured from a &mut parameter", (): void => {
    const js = emittedJs(`${PRELUDE}
      fn f(r: &mut [dyn T; 1]) {
        let [x] = r;
        x.draw();
      }
      fn main() {
        let mut xs: [dyn T; 1] = [S { a: 1 }];
        f(&mut xs);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["1"]);
  });

  it.each([
    {
      name: "an implicit element of a shared reference",
      pattern: "let [x] = &xs;",
    },
    {
      name: "an explicit & element of a &mut",
      pattern: "let [&x] = &mut xs;",
    },
  ])(
    "still runs a method call on a shared binding ($name)",
    ({ pattern }): void => {
      const js = emittedJs(`${PRELUDE}
        fn main() {
          let mut xs: [dyn T; 1] = [S { a: 1 }];
          ${pattern}
          x.draw();
        }
      `);
      expect(runEmittedJs(js)).toEqual(["1"]);
    },
  );
});

describe("assigning through a rest binding of a &mut array", (): void => {
  it("reads back what a let binding was assigned", (): void => {
    const js = emittedJs(`
      fn main() {
        let mut a = [1, 2, 3];
        let [_, ..rest] = &mut a;
        *rest = [8, 9];
        print((*rest)[0]);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["8"]);
  });

  it("reads back what a match arm binding was assigned", (): void => {
    const js = emittedJs(`
      fn main() {
        let mut a = [1, 2, 3];
        match &mut a {
          [_, ..rest] => {
            *rest = [8, 9];
            print((*rest)[1]);
          }
        }
      }
    `);
    expect(runEmittedJs(js)).toEqual(["9"]);
  });

  it.each([
    {
      name: "an implicit rest binding of a let",
      body: `
        let mut a = [1, 2, 3];
        let [_, ..rest] = &mut a;
        *rest = [8, 9];
        print(a[0]); print(a[1]); print(a[2]);
      `,
      expected: ["1", "8", "9"],
    },
    {
      name: "an explicit &mut rest binding of a &mut initializer",
      body: `
        let mut a = [1, 2, 3];
        let [_, ..&mut rest] = &mut a;
        *rest = [8, 9];
        print(a[0]); print(a[1]); print(a[2]);
      `,
      expected: ["1", "8", "9"],
    },
    {
      name: "an explicit &mut rest binding of an owned array",
      body: `
        let mut a = [1, 2, 3];
        let [_, ..&mut rest] = a;
        *rest = [8, 9];
        print(a[0]); print(a[1]); print(a[2]);
      `,
      expected: ["1", "8", "9"],
    },
    {
      name: "an implicit rest binding of a match arm",
      body: `
        let mut a = [1, 2, 3];
        match &mut a {
          [_, ..rest] => { *rest = [8, 9]; }
        }
        print(a[0]); print(a[1]); print(a[2]);
      `,
      expected: ["1", "8", "9"],
    },
    {
      name: "an explicit &mut rest binding of a match arm",
      body: `
        let mut a = [1, 2, 3];
        match a {
          [_, ..&mut rest] => { *rest = [8, 9]; }
        }
        print(a[0]); print(a[1]); print(a[2]);
      `,
      expected: ["1", "8", "9"],
    },
    {
      name: "a rest binding between a first and a last element",
      body: `
        let mut a = [1, 2, 3, 4];
        let [_, ..mid, _] = &mut a;
        *mid = [8, 9];
        print(a[0]); print(a[1]); print(a[2]); print(a[3]);
      `,
      expected: ["1", "8", "9", "4"],
    },
    {
      name: "a rest binding of a non-numeric array",
      body: `
        let mut a = ["a", "b", "c"];
        let [_, ..rest] = &mut a;
        *rest = ["x", "y"];
        print(a[0]); print(a[1]); print(a[2]);
      `,
      expected: ["a", "x", "y"],
    },
  ])(
    "writes an assignment through a rest binding to the source array ($name)",
    ({ body, expected }): void => {
      const js = emittedJs(`fn main() { ${body} }`);
      expect(runEmittedJs(js)).toEqual(expected);
    },
  );

  it("writes an assignment through a rest binding of a &mut parameter to the caller's array", (): void => {
    const js = emittedJs(`
      fn f(r: &mut [i32; 3]) {
        let [_, ..rest] = r;
        *rest = [8, 9];
      }
      fn main() {
        let mut a = [1, 2, 3];
        f(&mut a);
        print(a[1]);
        print(a[2]);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["8", "9"]);
  });

  it.each([
    {
      name: "a shorter array",
      value: "[8]",
      message: "type mismatch: expected `[i32; 2]`, found `[i32; 1]`",
    },
    {
      name: "a longer array",
      value: "[8, 9, 7]",
      message: "type mismatch: expected `[i32; 2]`, found `[i32; 3]`",
    },
    {
      name: "an array of another element type",
      value: "[true, false]",
      message: "array element type mismatch: expected `i32`, found `bool`",
    },
  ])(
    "rejects assigning $name through a rest binding",
    ({ value, message }): void => {
      const result = compile(`
        fn main() {
          let mut a = [1, 2, 3];
          let [_, ..rest] = &mut a;
          *rest = ${value};
        }
      `);
      expect(result.diagnostics.map((d) => messageOf(d))).toEqual([message]);
    },
  );

  it("still writes an element of a rest binding to the source array", (): void => {
    const js = emittedJs(`
      fn main() {
        let mut a = [1, 2, 3];
        let [_, ..rest] = &mut a;
        rest[0] = 7;
        print(a[1]);
        print(a[2]);
      }
    `);
    expect(runEmittedJs(js)).toEqual(["7", "3"]);
  });
});

/** Moves a throw to each point of a program in turn: however far it gets, every
 * value it made is released exactly once. */
describe("releasing values however far a program gets", (): void => {
  const prelude = `struct L { id: i32 } impl Drop for L { fn drop(&mut self) { print(-self.id); } }
struct P { a: L, b: L }
impl Add for L { type Output = L; fn add(self, o: L) -> L { self } }
impl AddAssign for L { fn add_assign(&mut self, o: L) {} }
impl L { fn eat(self, n: i32) {} fn peek(&self, x: L) {} }
fn l(id: i32) -> L { print(id); L { id: id } }
fn p(x: i32, y: i32) -> P { P { a: l(x), b: l(y) } }
fn two(x: L, n: i32) {} fn both(x: L, y: L) {} fn yes(x: L) -> bool { true }
fn boom() -> i32 { let x = [1]; let i: usize = 5; x[i] }
`;

  const scenarios: readonly (readonly [string, string])[] = [
    [
      "plain",
      `let x = l(1); k(); let y = l(2); k(); two(x, k()); k(); two(l(3), k()); k(); both(l(4), { k(); l(5) }); k();`,
    ],
    [
      "assign",
      `let mut x = l(1); k(); x = { k(); l(2) }; k(); let mut q = p(3, 4); k(); q.a = { k(); l(5) }; k(); two(q.b, k()); k(); q.b = l(6); k();`,
    ],
    [
      "move field",
      `let mut q = p(1, 2); k(); two(q.a, k()); k(); q.a = l(3); k(); let z = q.b; k();`,
    ],
    [
      "literal",
      `let mut q = p(1, 2); k(); let r = P { a: q.a, b: { k(); l(3) } }; k(); let s = P { a: { k(); l(4) }, ..r }; k();`,
    ],
    [
      "operators",
      `let mut x = l(1); k(); let y = x + { k(); l(2) }; k(); let mut z = l(3); z += { k(); l(4) }; k(); l(5).peek({ k(); l(6) }); k(); l(7).eat(k()); k();`,
    ],
    [
      "arrays",
      `let mut v = [l(1), { k(); l(2) }, { k(); l(3) }]; k(); v[0] = { k(); l(4) }; k(); let [h, ..t] = v; k(); two(h, k()); k();`,
    ],
    [
      "control",
      `let q = p(1, 2); k(); match q { P { a, .. } if { k(); false } => two(a, 0), P { b, .. } => two(b, k()) } k(); let r = p(3, 4); let c = true; let w = c && yes(r.a); k(); if c { let _ = r.b; k(); }`,
    ],
    [
      "reassign arg",
      `let mut q = p(1, 2); k(); two(q.a, { q = p(3, 4); k() }); k(); let mut x = l(5); two(x, { x = l(6); k() }); k();`,
    ],
    [
      "reassign operand",
      `let mut x = l(1); k(); let y = x + { x = l(2); k(); l(3) }; k(); let mut q = p(4, 5); q.a.eat({ q.a = l(6); k() }); k();`,
    ],
    [
      "reassign base",
      `let mut q = p(1, 2); k(); let r = P { a: q.a, ..{ q = p(3, 4); k(); p(5, 6) } }; k();`,
    ],
  ];

  /** `body` with its calls to `k` numbered, the `at`th of which throws. */
  function throwingAt(body: string, at: number): string {
    let next = 0;
    const numbered = body.replace(/k\(\)/g, () => `k(${String(++next)})`);
    return `${prelude}
      fn k(n: i32) -> i32 { if n == ${String(at)} { boom() } else { n } }
      fn main() { ${numbered} }`;
  }

  it.each(scenarios)(
    "releases each value once in the %s program",
    (_, body) => {
      const points = body.split("k()").length - 1;
      for (let at = 1; at <= points; at++) {
        // A program prints an id as it makes each value, and the same id negated
        // as it releases it.
        const js = emittedJs(throwingAt(body, at));
        const printed = outputBeforeThrow(js).map(Number);
        const made = printed.filter((id) => id > 0);
        const released = printed.filter((id) => id < 0).map((id) => -id);

        expect(made.length).toBeGreaterThan(0);
        expect(released.sort(), `throw at point ${String(at)}`).toEqual(
          made.sort(),
        );
      }
    },
  );
});

describe("a `self::` call to a `#[monomorphize]` function", (): void => {
  it("calls the specialized copy, as a bare call does", (): void => {
    const result = compile(
      "#[monomorphize] fn first<T>(x: T) -> T { x } fn main() { print(self::first(1)); }",
    );

    assert(isSome(result.code), "expected the program to compile");
    const { javascript } = result.code.value;
    assert(isSome(javascript), "expected JavaScript");
    expect(javascript.value).toMatch(/print\(first\$\w+\(1\)\)/);
  });
});

describe("reading a static that holds a struct", (): void => {
  it.each([
    { read: "P.n", how: "by name" },
    { read: "self::P.n", how: "by a `self::` path" },
    { read: "package::P.n", how: "by a `package::` path" },
  ])("reads the stored fields $how", ({ read }): void => {
    const js = emittedJs(`
      struct Q { n: i32 }
      static P: Q = Q { n: 3 };
      fn main() { print(${read}); }
    `);

    expect(runEmittedJs(js)).toEqual(["3"]);
  });
});
