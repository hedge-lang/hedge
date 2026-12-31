import { compile, isSome, messageOf } from "@hedge-lang/compiler";
import { describe, expect, it } from "vitest";
import { assertRunsTo, executeHedgeCode } from "./test-harness.js";

function requireJavascript(source: string): string {
  const result = compile(source);
  expect(isSome(result.code)).toBe(true);
  if (!isSome(result.code) || !isSome(result.code.value.javascript)) {
    return "";
  }
  return result.code.value.javascript.value;
}

describe("drop determinism and RAII spec", (): void => {
  it("generated JS emits Symbol.dispose wiring for owned cleanup paths", (): void => {
    const js = requireJavascript(`
      struct Resource { id: i32 }
      fn main() {
        let x = Resource { id: 1 };
        print(x.id);
      }
    `);
    expect(js).toContain("Symbol.dispose");
  });

  it("drop order for distinct owned bindings is reverse declaration order", (): void => {
    // A struct field typed `i32` is Copy, so a struct with only Copy
    // fields has exactly one real drop point: the struct itself, not
    // its fields. Two separate droppable bindings (not two fields of
    // one struct) is what actually exercises "reverse declaration
    // order": both bindings lower to `using` in source declaration
    // order, and native `using` semantics guarantee disposal at scope
    // end runs in the *reverse* of that order (b before a), no codegen
    // effort beyond emitting `using` is needed.
    const js = requireJavascript(`
      struct A { id: i32 }
      struct B { id: i32 }
      impl Drop for A { fn drop(&mut self) {} }
      impl Drop for B { fn drop(&mut self) {} }
      fn main() {
        let a = A { id: 1 };
        let b = B { id: 2 };
        print(a.id + b.id);
      }
    `);
    const usingA = js.indexOf("using a");
    const usingB = js.indexOf("using b");
    expect(usingA).toBeGreaterThanOrEqual(0);
    expect(usingB).toBeGreaterThan(usingA);
  });

  it("emits no drop of any kind for a binding moved on every branch", (): void => {
    const js = requireJavascript(`
      struct Boxed { value: i32 }
      fn main() {
        let mut cond = true;
        let x = Boxed { value: 1 };
        if cond {
          let y = x;
          print(y.value);
        } else {
          let z = x;
          print(z.value);
        }
      }
    `);
    expect(js).not.toMatch(/dropFlag/);
    expect(js).not.toContain("x[Symbol.dispose]");
    expect(js).not.toMatch(/using x\b/);
    expect(js).not.toContain("dropShadow_x");
  });

  const loudPrelude = `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    fn loud(id: i32) -> Loud { Loud { id: id } }
    fn eat(x: Loud) { print(100); }
  `;

  it.each([
    {
      when: "a binding is moved on only the then branch",
      run: "fn run(c: bool) { let x = loud(1); if c { eat(x); } else { print(200); } print(300); }",
      calls: "run(true); run(false);",
      output: ["100", "1", "300", "200", "300", "1"],
    },
    {
      when: "a binding is moved on only the else branch",
      run: "fn run(c: bool) { let x = loud(1); if c { print(200); } else { eat(x); } print(300); }",
      calls: "run(true); run(false);",
      output: ["200", "300", "1", "100", "1", "300"],
    },
    {
      when: "a binding is moved partway down an else-if chain",
      run: "fn run(n: i32) { let x = loud(1); if n == 1 { print(201); } else if n == 2 { eat(x); } else { print(203); } print(300); }",
      calls: "run(1); run(2); run(3);",
      output: ["201", "300", "1", "100", "1", "300", "203", "300", "1"],
    },
    {
      when: "two bindings are moved by separate conditions",
      run: "fn run(c: bool) { let x = loud(1); let w = loud(2); if c { eat(x); } else { print(200); } if c { print(201); } else { eat(w); } print(300); }",
      calls: "run(true); run(false);",
      output: ["100", "1", "201", "300", "2", "200", "100", "2", "300", "1"],
    },
    {
      when: "a binding is moved in a block nested in a branch",
      run: "fn run(c: bool) { let x = loud(1); if c { { eat(x); } let done = true; print(201); } else { print(200); } print(300); }",
      calls: "run(true); run(false);",
      output: ["100", "1", "201", "300", "200", "300", "1"],
    },
    {
      when: "a conditional move has no else",
      run: "fn run(c: bool) { let x = loud(1); if c { eat(x); } print(300); }",
      calls: "run(true); run(false);",
      output: ["100", "1", "300", "300", "1"],
    },
    {
      when: "a parameter is moved on one branch of the returned value",
      run: "fn run(c: bool, x: Loud) -> i32 { if c { eat(x); 7 } else { 8 } }",
      calls: "print(run(true, loud(1))); print(run(false, loud(2)));",
      output: ["100", "1", "7", "2", "8"],
    },
    {
      when: "a conditional move sits beside a binding never moved",
      run: "fn run(c: bool) { let a = loud(1); let x = loud(2); if c { eat(x); } else { print(200); } print(a.id + 400); }",
      calls: "run(true); run(false);",
      output: ["100", "2", "401", "1", "200", "401", "2", "1"],
    },
    {
      when: "the other branch declares a value of its own",
      run: "fn run(c: bool) { let x = loud(1); if c { eat(x); } else { let z = loud(2); print(200); } print(300); }",
      calls: "run(true); run(false);",
      output: ["100", "1", "300", "200", "2", "300", "1"],
    },
    {
      when: "the moved binding shadows one outside its block",
      run: "fn run(c: bool) { let x = loud(1); if true { let x = loud(2); if c { eat(x); } else { print(200); } } else { print(201); } print(300); }",
      calls: "run(true); run(false);",
      output: ["100", "2", "300", "1", "200", "2", "300", "1"],
    },
  ])(
    "releases each value once, at the end of its scope, when $when",
    ({ run, calls, output }): void => {
      const result = executeHedgeCode(
        `${loudPrelude} ${run} fn main() { ${calls} }`,
      );

      expect(result?.stdout).toEqual(output);
    },
  );

  it.fails("drop cannot occur while mutable borrow is live", (): void => {
    const result = compile(`
      fn main() {
        let mut x = "a";
        let r = &mut x;
        print(r);
      }
    `);
    expect(
      result.diagnostics.some((d) =>
        messageOf(d).toLowerCase().includes("drop"),
      ),
    ).toBe(true);
  });

  it.fails(
    "early drop occurs at last use instead of lexical scope end",
    (): void => {
      const js = requireJavascript(`
      struct R { id: i32 }
      fn main() {
        let x = R { id: 1 };
        print(x.id);
        print("after");
      }
    `);
      expect(js).toMatch(/dispose\(x\)[\s\S]*print\("after"\)/);
    },
  );
});

describe("releasing values when an operation throws", (): void => {
  // `tick(n)` indexes out of bounds at the chosen step.
  const program = (failAt: number, c: boolean): string => `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    struct Pair { a: Loud, b: Loud }
    struct Holder { v: Loud, n: i32 }

    fn boom() -> i32 { let a = [0]; let i: usize = 9; a[i] }
    fn tick(step: i32) -> i32 { if step == ${String(failAt)} { boom() } else { step } }
    fn loud(id: i32) -> Loud { Loud { id: id } }
    fn make(id: i32, n: i32) -> Loud { loud(id) }
    fn eat(x: Loud, n: i32) {}
    fn take(x: Loud) {}

    fn run(c: bool) {
      let a = loud(1);
      tick(1);
      let mut b = loud(2);
      eat(a, tick(2));
      b = make(3, tick(3));
      let p = Pair { a: loud(4), b: loud(5) };
      tick(4);
      if c { take(p.a); }
      tick(5);
      let h = Holder { v: b, n: tick(6) };
      tick(7);
      let q = loud(6);
      match q { r => { tick(8); } }
      tick(9);
    }

    fn main() { run(${String(c)}); }
  `;

  it.each([
    { failAt: 1, moved: "1", kept: "1" },
    { failAt: 2, moved: "21", kept: "21" },
    { failAt: 3, moved: "12", kept: "12" },
    { failAt: 4, moved: "12543", kept: "12543" },
    { failAt: 5, moved: "12453", kept: "12543" },
    { failAt: 6, moved: "12453", kept: "12543" },
    { failAt: 7, moved: "12435", kept: "12354" },
    { failAt: 8, moved: "124635", kept: "126354" },
    { failAt: 9, moved: "124635", kept: "126354" },
    { failAt: 0, moved: "124635", kept: "126354" },
  ])(
    "releases each value once, in order, when step $failAt throws",
    ({ failAt, moved, kept }) => {
      const exitCode = failAt === 0 ? 0 : 1;

      const whenMoved = executeHedgeCode(program(failAt, true));
      const whenKept = executeHedgeCode(program(failAt, false));

      expect(whenMoved?.stdout.join("")).toBe(moved);
      expect(whenKept?.stdout.join("")).toBe(kept);
      expect(whenMoved?.exitCode).toBe(exitCode);
      expect(whenKept?.exitCode).toBe(exitCode);
    },
  );
});

describe("releasing values around receivers, payloads and names", (): void => {
  const prelude = `
    struct Loud { id: i32 }
    impl Drop for Loud { fn drop(&mut self) { print(self.id); } }
    impl Loud {
      fn eat(self, n: i32) {}
      fn turn(self) -> Loud { loud(self.id + 1) }
    }
    impl PartialEq for Loud {
      fn eq(&self, other: &Loud) -> bool { true }
    }
    impl Add for Loud {
      type Output = Loud;
      fn add(self, other: Loud) -> Loud { self }
    }
    fn take2(x: Loud, n: i32) {}
    fn pick(x: Loud, y: Loud) -> Loud { x }
    struct Pair { a: Loud, b: Loud }
    enum E { V(Loud, i32), Two(Loud, Loud) }
    fn loud(id: i32) -> Loud { Loud { id: id } }
    fn take(x: Loud) {}
    fn at(i: usize) -> i32 { let a = [0]; a[i] }
  `;

  it.each([
    {
      value: "a receiver",
      body: "let x = loud(1); x.eat(at(5));",
      released: "1",
    },
    {
      value: "a field used as a receiver",
      body: "let p = Pair { a: loud(1), b: loud(2) }; p.a.eat(at(5));",
      released: "21",
    },
    {
      value: "a value going into an enum payload",
      body: "let x = loud(1); let e = E::V(x, at(5));",
      released: "1",
    },
    {
      value: "a new value passed to a function",
      body: "take2(loud(1), at(5));",
      released: "1",
    },
    {
      value: "a literal passed to a function",
      body: "take2(Loud { id: 1 }, at(5));",
      released: "1",
    },
    {
      value: "the value of an if",
      body: "take2(if true { loud(1) } else { loud(2) }, at(5));",
      released: "1",
    },
    {
      value: "a new receiver taken by value",
      body: "loud(1).eat(at(5));",
      released: "1",
    },
    {
      value: "the result of a method taking the value",
      body: "let x = loud(1); x.turn().eat(at(5));",
      released: "12",
    },
    {
      value: "a field moved out of a new value",
      body: "take2(Pair { a: loud(1), b: loud(2) }.a, at(5));",
      released: "12",
    },
    {
      value: "an earlier element of an array",
      body: "let k = [loud(1), loud(at(5))];",
      released: "1",
    },
    {
      value: "an earlier field of a struct",
      body: "let p = Pair { a: loud(1), b: loud(at(5)) };",
      released: "1",
    },
    {
      value: "an argument of an inner call",
      body: "take2(pick(loud(1), loud(2)), at(5));",
      released: "21",
    },
    {
      value: "the left side of a comparison",
      body: "let k = loud(1) == loud(at(5));",
      released: "1",
    },
    {
      value: "the left side of an operator",
      body: "let k = loud(1) + loud(at(5));",
      released: "1",
    },
    {
      value: "the result of an earlier operator",
      body: "let k = loud(1) + loud(2) + loud(at(5));",
      released: "21",
    },
    {
      value: "a matched temporary and the argument before it",
      body: "take2(loud(2), match loud(1) { _ => at(5) });",
      released: "21",
    },
    {
      value: "a payload an arm took and the one it left",
      body: "let e = E::Two(loud(1), loud(2)); match e { E::Two(x, _) => take2(x, at(5)), _ => {} }",
      released: "12",
    },
  ])("releases $value when an argument after it throws", (row) => {
    const result = executeHedgeCode(`${prelude} fn main() { ${row.body} }`);

    expect(result?.stdout.join("")).toBe(row.released);
    expect(result?.exitCode).toBe(1);
  });

  it.each([
    {
      when: "a written field throws before a new base is made",
      body: "let q = Pair { a: loud(3), b: loud(at(5)), ..pair() };",
      released: "3",
    },
    {
      when: "a new base throws after a written field",
      body: "let q = Pair { a: loud(3), ..broken() };",
      released: "3",
    },
    {
      when: "a written field throws and the base is a binding",
      body: "let p = pair(); let q = Pair { a: loud(3), b: loud(at(5)), ..p };",
      released: "321",
    },
  ])("releases each value once when $when", ({ body, released }) => {
    const result = executeHedgeCode(
      `${prelude}
        fn pair() -> Pair { Pair { a: loud(1), b: loud(2) } }
        fn broken() -> Pair { Pair { a: loud(at(5)), b: loud(4) } }
        fn main() { ${body} }`,
    );

    expect(result?.stdout.join("")).toBe(released);
    expect(result?.exitCode).toBe(1);
  });

  it.each(["[x, ..y]", "[..y, x]"])(
    "releases each value once when a payload is split as %s",
    (pattern) => {
      assertRunsTo(
        `${prelude}
          enum Many { All([Loud; 2]) }
          fn main() {
            let e = Many::All([loud(1), loud(2)]);
            match e { Many::All(${pattern}) => {} }
          }`,
        ["2", "1"],
      );
    },
  );

  it.each(["_new", "_old", "_held", "_object"])(
    "releases each value once when a binding is named %s",
    (name) => {
      assertRunsTo(
        `${prelude}
          fn main() {
            let mut ${name} = loud(1);
            if true { take(${name}); }
            ${name} = loud(2);
            ${name} = loud(3);
          }`,
        ["1", "2", "3"],
      );
    },
  );

  it("evaluates a new field value that reads a binding named _object", () => {
    assertRunsTo(
      `${prelude}
        fn main() {
          let _object = 7;
          let mut p = Pair { a: loud(1), b: loud(2) };
          p.a = loud(_object);
        }`,
      ["1", "2", "7"],
    );
  });
});
