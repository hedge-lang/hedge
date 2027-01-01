import { compile, compileModules } from "./driver.js";
import { describe, expect, it } from "vitest";

import { messageOf } from "./diagnostics/index.js";
import { isSome } from "./option.js";
import { compilePackage, type PackageResult } from "./package.js";

const root = { path: "main.hedge", source: "fn main() {}" };

/** Every message the package drew, each with the path of its file. */
function reported(result: PackageResult): string[][] {
  return result.files.flatMap(({ path, diagnostics }) =>
    diagnostics.map((each) => [path, messageOf(each)]),
  );
}

describe("compiling the modules of a package", (): void => {
  it.each([
    { item: "a function", source: "fn helper() {}" },
    { item: "a struct", source: "struct Helper { n: i32 }" },
    { item: "a trait", source: "trait Helper { fn help(&self); }" },
  ])("lets two modules each declare $item of one name", ({ source }) => {
    const result = compilePackage([
      root,
      { path: "a.hedge", source },
      { path: "b.hedge", source },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("rejects a bare call to another module's function", (): void => {
    const result = compilePackage([
      { path: "main.hedge", source: "fn main() { helper(); }" },
      { path: "utils.hedge", source: "fn helper() {}" },
    ]);

    expect(reported(result)).toEqual([
      ["main.hedge", 'Cannot find name "helper" in this scope.'],
    ]);
  });

  it("reports the errors of every module when one cannot be parsed", (): void => {
    const result = compilePackage([
      { path: "broken.hedge", source: "fn broken( {" },
      { path: "main.hedge", source: "fn main() { missing(); }" },
    ]);

    expect(reported(result).map(([path]) => path)).toEqual([
      "broken.hedge",
      "broken.hedge",
      "main.hedge",
    ]);
  });

  it.each(["index.hedge", "net/index.hedge"])(
    "rejects the reserved file name of %s",
    (path) => {
      const result = compilePackage([root, { path, source: "fn f() {}" }]);

      expect(reported(result)).toEqual([
        [path, "a file cannot be named `index.hedge`; the name is reserved"],
      ]);
      expect(isSome(result.code)).toBe(false);
    },
  );

  it.each([
    { path: "my-utils.hedge", name: "my-utils" },
    { path: "1st.hedge", name: "1st" },
    { path: "a.b.hedge", name: "a.b" },
    { path: "match.hedge", name: "match" },
    { path: "self.hedge", name: "self" },
    { path: "true.hedge", name: "true" },
    { path: "_.hedge", name: "_" },
    { path: ".hedge", name: "" },
    { path: "net/a b.hedge", name: "a b" },
    { path: "y .hedge", name: "y " },
    { path: " z.hedge", name: " z" },
    { path: "my-net/http.hedge", name: "my-net" },
    { path: "r#match.hedge", name: "r#match" },
    { path: "r#net/http.hedge", name: "r#net" },
  ])("rejects $path, which cannot name a module", ({ path, name }) => {
    const result = compilePackage([root, { path, source: "fn f() {}" }]);

    expect(reported(result)).toEqual([
      [
        path,
        `\`${name}\` is not a valid identifier, so it cannot name a module`,
      ],
    ]);
    expect(isSome(result.code)).toBe(false);
  });

  it.each([
    "_private.hedge",
    "$cache.hedge",
    "x$1.hedge",
    "net2/http_client.hedge",
  ])("accepts %s as the name of a module", (path) => {
    const result = compilePackage([root, { path, source: "fn f() {}" }]);

    expect(reported(result)).toEqual([]);
  });

  it("says nothing about output when a module of several has an error", (): void => {
    const result = compilePackage([
      root,
      { path: "utils.hedge", source: "fn helper() { missing(); }" },
    ]);

    expect(result.diagnostics).toEqual([]);
    expect(isSome(result.code)).toBe(false);
  });

  it("passes the compile options on to each module", (): void => {
    const source = `
      struct Loud { id: i32 }
      impl Drop for Loud { fn drop(&mut self) {} }
      fn take(x: Loud) {}
      fn f(c: bool) { let x = Loud { id: 1 }; if c { take(x); } }
      fn main() {}
    `;

    const result = compilePackage([{ path: "main.hedge", source }], {
      warnDropFlags: true,
    });

    expect(reported(result)).toEqual([
      [
        "main.hedge",
        "`x` needs a runtime drop flag: it is moved on some paths but not others",
      ],
    ]);
  });

  it("reports the errors of every module when there is no root", (): void => {
    const result = compilePackage([
      { path: "net.hedge", source: "fn connect() { missing(); }" },
    ]);

    expect(result.diagnostics.map((each) => messageOf(each))).toEqual([
      "a package needs a `src/main.hedge` file",
    ]);
    expect(reported(result)).toEqual([
      ["net.hedge", 'Cannot find name "missing" in this scope.'],
    ]);
  });

  it("returns only the path and diagnostics of each module", (): void => {
    const result = compilePackage([root]);

    expect(result.files).toStrictEqual([
      { path: "main.hedge", diagnostics: [] },
    ]);
  });

  it.each([
    {
      items: "impls of a prelude trait for same-named structs",
      source: `
        struct Id { n: i32 }
        impl PartialEq for Id {
          fn eq(&self, other: &Id) -> bool { self.n == other.n }
        }
      `,
    },
    {
      items: "impls of same-named traits for same-named structs",
      source: `
        struct Id { n: i32 }
        trait Show { fn show(&self) -> i32; }
        impl Show for Id { fn show(&self) -> i32 { self.n } }
        fn read(id: &Id) -> i32 { id.show() }
      `,
    },
    {
      items: "inherent impls on same-named structs",
      source: `
        struct Id { n: i32 }
        impl Id { fn get(&self) -> i32 { self.n } }
      `,
    },
    {
      items: "methods that two traits add to i32",
      source: `
        trait Show { fn show(&self) -> i32; }
        impl Show for i32 { fn show(&self) -> i32 { *self } }
        fn read(n: i32) -> i32 { n.show() }
      `,
    },
    {
      items: "blanket impls of same-named traits",
      source: `
        trait Show { fn show(&self) -> i32; }
        impl<T> Show for T { fn show(&self) -> i32 { 1 } }
      `,
    },
    { items: "constants of one name", source: "const LIMIT: i32 = 1;" },
    { items: "functions named main", source: "fn main() {}" },
  ])("keeps $items apart in two modules", ({ source }) => {
    const result = compilePackage([
      root,
      { path: "a.hedge", source },
      { path: "b.hedge", source },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it.each([
    {
      item: "struct",
      declared: "struct Id { n: i32 }",
      used: "fn f() { let id = Id { n: 1 }; }",
      message: "cannot find struct `Id` in this scope",
    },
    {
      item: "constant",
      declared: "const LIMIT: i32 = 1;",
      used: "fn f() -> i32 { LIMIT }",
      message: 'Cannot find name "LIMIT" in this scope.',
    },
  ])(
    "rejects a bare name of another module's $item",
    ({ declared, used, message }) => {
      const result = compilePackage([
        { path: "main.hedge", source: used },
        { path: "utils.hedge", source: declared },
      ]);

      expect(reported(result)).toEqual([["main.hedge", message]]);
    },
  );

  it("places each diagnostic by its offset within its own file", (): void => {
    const source = "fn f() { missing(); }";

    const result = compilePackage([
      { path: "a.hedge", source },
      { path: "main.hedge", source },
    ]);

    const starts = result.files.map((file) =>
      file.diagnostics.map((each) =>
        isSome(each.span) ? each.span.value.start : -1,
      ),
    );
    expect(starts).toEqual([
      [source.indexOf("missing")],
      [source.indexOf("missing")],
    ]);
  });

  it("numbers a token by its place in its own file", (): void => {
    const result = compilePackage([
      { path: "a.hedge", source: "fn f() {}" },
      { path: "b.hedge", source: "fn" },
      root,
    ]);

    expect(reported(result)).toEqual([
      ["b.hedge", 'Expected an identifier, found "eof" at offset 2'],
      ["b.hedge", "Unexpected end of input at token 2"],
    ]);
  });

  it("draws no warning from the prelude for a type named like one of its parameters", (): void => {
    const result = compilePackage([
      { path: "main.hedge", source: "enum E { A } fn main() {}" },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("recovers from a missing name in a later module", (): void => {
    const result = compilePackage([
      root,
      { path: "z.hedge", source: "fn enum() {} fn f() { missing(); }" },
    ]);

    expect(reported(result)).toEqual([
      ["z.hedge", 'Expected an identifier, found keyword "enum" at offset 3'],
      ["z.hedge", 'Cannot find name "missing" in this scope.'],
    ]);
  });

  it("reports an overlap of impls in one module once", (): void => {
    const source = `
      trait S { fn s(&self); }
      trait M {}
      struct A { n: i32 }
      impl M for A {}
      impl<T: M> S for T { fn s(&self) {} }
      impl S for A { fn s(&self) {} }
    `;

    const result = compilePackage([
      { path: "a.hedge", source },
      { path: "b.hedge", source: "fn f() {}" },
      root,
    ]);

    expect(reported(result)).toEqual([
      ["a.hedge", "conflicting implementations of trait `S` for type `A`"],
    ]);
  });

  it("rejects a move out of a Drop type in a module before the last", (): void => {
    const source = `
      struct Loud { id: i32 }
      struct Guard { a: Loud }
      impl Drop for Guard { fn drop(&mut self) {} }
      fn f() { let g = Guard { a: Loud { id: 1 } }; let a = g.a; }
    `;

    const result = compilePackage([{ path: "a.hedge", source }, root]);

    expect(reported(result)).toEqual([
      [
        "a.hedge",
        "cannot move `g.a` out of `Guard` because it implements `Drop`",
      ],
    ]);
  });

  it("warns that a block's impl on a prelude type takes effect everywhere", (): void => {
    const source =
      "fn f() { trait T { fn t(&self); } impl T for Option<i32> { fn t(&self) {} } }";

    const result = compilePackage([{ path: "main.hedge", source }]);

    expect(reported(result)).toEqual([
      [
        "main.hedge",
        "impl of trait `T` for `Option` takes effect everywhere in the program, not just this scope",
      ],
    ]);
  });

  it("does not satisfy an operator with another module's blanket impl", (): void => {
    const blanket =
      "impl<T> Add for T { type Output = Self; fn add(self, o: T) -> T { self } }";
    const user =
      "struct B { n: i32 } fn g() { let c = B { n: 1 } + B { n: 2 }; }";

    const result = compilePackage([
      { path: "a.hedge", source: blanket },
      { path: "b.hedge", source: user },
      root,
    ]);

    expect(reported(result)).toEqual([
      ["b.hedge", "the trait bound `B: Add` is not satisfied"],
      ["b.hedge", "the trait bound `B: Add` is not satisfied"],
    ]);
  });

  it("finds no conflict between an impl and another module's blanket impl", (): void => {
    const blanket =
      "impl<T> Add for T { type Output = Self; fn add(self, o: T) -> T { self } }";
    const own =
      "struct B { n: i32 } impl Add for B { type Output = B; fn add(self, o: B) -> B { self } }";

    const result = compilePackage([
      { path: "a.hedge", source: blanket },
      { path: "b.hedge", source: own },
      root,
    ]);

    expect(reported(result)).toEqual([]);
  });
});

describe("the code generated for a module of a package", (): void => {
  it("matches what the module compiles to alone, whatever witnesses another module uses", (): void => {
    const other = `
      trait Draw { fn draw(&self) -> i32; }
      struct P { n: i32 }
      impl Draw for P { fn draw(&self) -> i32 { self.n } }
      fn run<T: Draw>(t: T) -> i32 { t.draw() }
      fn go() -> i32 { run(P { n: 1 }) }
    `;
    const source = "fn main() {}";

    const [, main] = compileModules([{ source: other }, { source }]);

    expect(main?.code).toEqual(compile(source).code);
  });
});

describe("a path into another module", (): void => {
  it("types a `self::` call to a child module's function by that function's signature", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: "fn main() { let n: str = self::utils::helper(); }",
      },
      { path: "utils.hedge", source: "fn helper() -> i32 { 1 }" },
    ]);

    expect(reported(result)).toEqual([
      [
        "main.hedge",
        "type mismatch: explicit annotation does not match initializer type",
      ],
    ]);
  });
});
