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
});
