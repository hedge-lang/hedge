import { describe, expect, it } from "vitest";

import { messageOf } from "./diagnostics/index.js";
import { compile, type CompileResult } from "./driver.js";
import { isSome, none } from "./option.js";

/** A program holding a block in one expression position. The block runs
 * `items` and then yields a value that position accepts; `after` is the rest
 * of `main`. */
interface BlockPosition {
  readonly position: string;
  readonly program: (items: string, after: string) => string;
}

function inMain(
  position: string,
  statement: (items: string) => string,
): BlockPosition {
  return {
    position,
    program: (items, after) => `fn main() { ${statement(items)} ${after} }`,
  };
}

const BLOCK_POSITIONS: readonly BlockPosition[] = [
  inMain("a call argument", (i) => `id({ ${i} 1 });`),
  inMain("a method receiver", (i) => `let r = ({ ${i} H { v: 1 } }).get();`),
  inMain("a binary operand", (i) => `let r = 1 + { ${i} 1 };`),
  inMain("a struct field value", (i) => `let r = H { v: { ${i} 1 } };`),
  inMain("an array element", (i) => `let r = [{ ${i} 1 }];`),
  inMain("an if condition", (i) => `if ({ ${i} true }) { print("x"); }`),
  inMain(
    "a match guard",
    (i) => `let r = match 1 { n if { ${i} true } => 1, _ => 2 };`,
  ),
  inMain("an if branch", (i) => `let r = if true { ${i} 1 } else { 2 };`),
  inMain("a let initializer", (i) => `let r = { ${i} 1 };`),
  {
    position: "a static initializer",
    program: (items, after) =>
      `static S: i32 = { ${items} 1 }; fn main() { ${after} }`,
  },
];

const DECLARATIONS = `
  struct N { v: i32 }
  struct H { v: i32 }
  impl H { fn get(&self) -> i32 { self.v } }
  trait Show { fn show(&self) -> i32; }
  struct P { x: i32 }
  fn id(n: i32) -> i32 { n }
  fn take(n: N) -> i32 { n.v }
`;

function errorsOf(result: CompileResult): readonly string[] {
  return result.diagnostics
    .filter((diagnostic) => diagnostic.severity === "error")
    .map((diagnostic) => messageOf(diagnostic));
}

describe("items nested in an expression", (): void => {
  it.each(BLOCK_POSITIONS)(
    "rejects a use after move in a function declared inside $position",
    ({ program }: BlockPosition): void => {
      const nested = "fn twice(n: N) -> i32 { let first = take(n); take(n) }";
      expect(errorsOf(compile(DECLARATIONS + program(nested, "")))).toEqual([
        "use of moved value `n`",
      ]);
    },
  );

  it.each(BLOCK_POSITIONS)(
    "rejects an ambiguous return lifetime in a function declared inside $position",
    ({ program }: BlockPosition): void => {
      const nested = "fn pick(a: &i32, b: &i32) -> &i32 { a }";
      expect(errorsOf(compile(DECLARATIONS + program(nested, "")))).toEqual([
        "missing lifetime specifier: the return type borrows a reference, but the signature has 2 reference parameters, so the compiler cannot infer which one it borrows from; add explicit lifetime parameters (e.g. fn f<'a>(x: &'a T) -> &'a T)",
      ]);
    },
  );

  it.each(BLOCK_POSITIONS)(
    "emits the method of an impl declared inside $position",
    ({ program }: BlockPosition): void => {
      const nested = "impl Show for P { fn show(&self) -> i32 { 1 } }";
      const result = compile(
        DECLARATIONS + program(nested, "let p = P { x: 1 }; p.show();"),
      );
      expect(errorsOf(result)).toEqual([]);
      const javascript = isSome(result.code)
        ? result.code.value.javascript
        : none<string>();
      expect(isSome(javascript) ? javascript.value : "").toContain(
        "function P$Show$show(",
      );
    },
  );

  it("rejects a call to a method whose impl sits in a static inside an impl body", (): void => {
    const nested = "impl Show for P { fn show(&self) -> i32 { 1 } }";
    const source = `${DECLARATIONS}
      impl N { static S: i32 = { ${nested} 1 }; }
      fn main() { let p = P { x: 1 }; p.show(); }`;
    expect(errorsOf(compile(source))).toEqual([
      "no method `show` found for type `P`",
    ]);
  });

  it("rejects a use after move in a function declared inside an associated const initializer", (): void => {
    const nested = "fn twice(n: N) -> i32 { let first = take(n); take(n) }";
    const source = `${DECLARATIONS}
      impl H { const C: i32 = { ${nested} 1 }; }
      fn main() {}`;
    expect(errorsOf(compile(source))).toEqual(["use of moved value `n`"]);
  });

  it.each([
    ["a `let` of an enclosing function", "a", "fn main() { let a = 1; BODY }"],
    [
      "a parameter of an enclosing function",
      "a",
      "fn f(a: i32) { BODY } fn main() { f(1); }",
    ],
    [
      "a pattern binding of an enclosing arm",
      "a",
      "fn main() { match 1 { a => { BODY } } }",
    ],
    [
      "an enclosing function's local function",
      "a()",
      "fn main() { fn a() -> i32 { 1 } BODY }",
    ],
    [
      "an outer `let` from an impl in a call argument",
      "a",
      "fn main() { let a = 1; id({ BODY 1 }); }",
    ],
  ])(
    "rejects an impl method that reads %s",
    (_: string, read: string, program: string): void => {
      const nested = `impl Show for P { fn show(&self) -> i32 { ${read} } }`;
      const source = DECLARATIONS + program.replace("BODY", nested);
      expect(errorsOf(compile(source))).toEqual([
        "`a` belongs to an enclosing function, which a method of an `impl` or `trait` cannot use",
      ]);
    },
  );

  it("rejects a trait default method that reads a `let` of an enclosing function", (): void => {
    const source = `${DECLARATIONS}
      fn main() { let a = 1; trait Get { fn get(&self) -> i32 { a } } }`;
    expect(errorsOf(compile(source))).toEqual([
      "`a` belongs to an enclosing function, which a method of an `impl` or `trait` cannot use",
    ]);
  });

  it("rejects an impl method that assigns to a `let mut` of an enclosing function", (): void => {
    const source = `${DECLARATIONS}
      fn main() { let mut a = 1; impl Show for P { fn show(&self) -> i32 { a = 2; 1 } } }`;
    expect(errorsOf(compile(source))).toEqual([
      "`a` belongs to an enclosing function, which a method of an `impl` or `trait` cannot use",
    ]);
  });

  it("compiles an impl method that reads a `const` of an enclosing function", (): void => {
    const source = `${DECLARATIONS}
      fn main() { const C: i32 = 1; impl Show for P { fn show(&self) -> i32 { C } } }`;
    expect(errorsOf(compile(source))).toEqual([]);
  });

  it("emits no method for an impl that is never registered inside an associated const initializer", (): void => {
    const nested = "impl Show for P { fn show(&self) -> i32 { 1 } }";
    const source = `${DECLARATIONS}
      impl H { const C: i32 = { ${nested} 1 }; }
      impl Show for P { fn show(&self) -> i32 { 2 } }
      fn main() {}`;
    const result = compile(source);
    const javascript = isSome(result.code)
      ? result.code.value.javascript
      : none<string>();
    const emitted = isSome(javascript) ? javascript.value : "";
    expect(emitted.match(/function P\$Show\$show/g)).toHaveLength(1);
  });

  it("emits the method of an impl declared directly inside another impl body", (): void => {
    const nested = "impl Show for P { fn show(&self) -> i32 { 1 } }";
    const source = `${DECLARATIONS}
      impl H { ${nested} }
      fn main() { let p = P { x: 1 }; p.show(); }`;
    const result = compile(source);
    expect(errorsOf(result)).toEqual([]);
    const javascript = isSome(result.code)
      ? result.code.value.javascript
      : none<string>();
    expect(isSome(javascript) ? javascript.value : "").toContain(
      "function P$Show$show(",
    );
  });

  it.each(BLOCK_POSITIONS)(
    "accepts a block-local struct as a method parameter of an impl declared inside $position",
    ({ program }: BlockPosition): void => {
      const nested =
        "struct L { v: i32 } impl P { fn read(l: L) -> i32 { l.v } } let n = P::read(L { v: 1 });";
      expect(errorsOf(compile(DECLARATIONS + program(nested, "")))).toEqual([]);
    },
  );

  it.each([
    ["a nested function", ""],
    ["a nested function that shares a top-level function's name", "fn f() {}"],
  ])("drops a local owned by %s", (_: string, topLevel: string): void => {
    const source = `
      struct D { v: i32 }
      impl Drop for D { fn drop(&mut self) {} }
      ${topLevel}
      fn main() { { fn f() { let d = D { v: 1 }; } f(); } }`;
    const result = compile(source);
    expect(errorsOf(result)).toEqual([]);
    const javascript = isSome(result.code)
      ? result.code.value.javascript
      : none<string>();
    expect(isSome(javascript) ? javascript.value : "").toContain("using d = ");
  });

  it("rejects a use after move in a function declared inside a trait const initializer", (): void => {
    const nested = "fn twice(n: N) -> i32 { let first = take(n); take(n) }";
    const source = `${DECLARATIONS}
      trait Limit { const C: i32 = { ${nested} 1 }; }
      fn main() {}`;
    expect(errorsOf(compile(source))).toEqual(["use of moved value `n`"]);
  });

  it("accepts a trait const that names the trait's own generic parameter", (): void => {
    const source = "trait Buffer<T> { const EMPTY: [T; 0] = []; } fn main() {}";
    expect(errorsOf(compile(source))).toEqual([]);
  });

  it.each(["impl H", "trait Limit"])(
    "emits no disposer call for an unregistered Drop impl in a const of `%s`",
    (owner: string): void => {
      const drop = "impl Drop for D { fn drop(&mut self) {} }";
      const source = `struct D { v: i32 } struct H { v: i32 }
        ${owner} { const C: i32 = { ${drop} 1 }; }
        fn main() { let d = D { v: 1 }; }`;
      const result = compile(source);
      expect(errorsOf(result)).toEqual([]);
      const javascript = isSome(result.code)
        ? result.code.value.javascript
        : none<string>();
      expect(isSome(javascript) ? javascript.value : "").not.toContain(
        "D$Drop$drop(",
      );
    },
  );

  it("rejects a call to a method whose impl sits in a trait declared inside an impl body", (): void => {
    const nested = "impl Show for P { fn show(&self) -> i32 { 1 } }";
    const source = `${DECLARATIONS}
      impl N { trait Hidden { fn f(&self) { ${nested} } } }
      fn main() { let p = P { x: 1 }; p.show(); }`;
    expect(errorsOf(compile(source))).toEqual([
      "no method `show` found for type `P`",
    ]);
  });
});
