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

  it("reports a conflict between an impl and another module's blanket impl", (): void => {
    const blanket =
      "impl<T> Add for T { type Output = Self; fn add(self, o: T) -> T { self } }";
    const own =
      "struct B { n: i32 } impl Add for B { type Output = B; fn add(self, o: B) -> B { self } }";

    const result = compilePackage([
      { path: "a.hedge", source: blanket },
      { path: "b.hedge", source: own },
      root,
    ]);

    expect(reported(result)).toEqual([
      ["a.hedge", "conflicting implementations of trait `Add` for type `B`"],
    ]);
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

    const [, main] = compileModules([
      { source: other, modulePath: ["other"] },
      { source, modulePath: [] },
    ]);

    expect(main?.code).toEqual(compile(source).code);
  });
});

describe("a path into another module", (): void => {
  it.each(["fn", "pub fn"])(
    "allows a call to another module's `%s` method while `pub` is not enforced",
    (declared): void => {
      const result = compilePackage([
        main("let s = self::utils::make(); let n: i32 = s.get();"),
        {
          path: "utils.hedge",
          source: `struct S {} impl S { ${declared} get(&self) -> i32 { 1 } } fn make() -> S { S {} }`,
        },
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it.each([
    "struct open {}",
    "enum open { A }",
    "trait open {}",
    "type open = i32;",
  ])(
    "calls a function though `%s` of the same name is declared after it",
    (later): void => {
      const result = compilePackage([
        main("self::utils::open();"),
        { path: "utils.hedge", source: `fn open() {} ${later}` },
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it.each(["fn", "pub fn", "pub(package) fn"])(
    "allows a call to another module's `%s` while `pub` is not enforced",
    (declared): void => {
      const result = compilePackage([
        main("self::utils::open();"),
        { path: "utils.hedge", source: `${declared} open() {}` },
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it("lets two modules each name a function of the other", (): void => {
    const result = compilePackage([
      main("self::a::f(3);"),
      { path: "a.hedge", source: "fn f(n: i32) -> i32 { package::b::g(n) }" },
      {
        path: "b.hedge",
        source:
          "fn g(n: i32) -> i32 { if n == 0 { 0 } else { super::a::f(n - 1) } }",
      },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("rejects `package` after a leading `::`", (): void => {
    const result = compilePackage([main("::package::utils::helper();"), utils]);

    expect(reported(result)).toEqual([
      ["main.hedge", "`package` is not yet supported"],
    ]);
  });

  it.each([
    { call: "package::E::A", names: "package::E" },
    { call: "package::S::new", names: "package::S" },
    { call: "self::utils::Q", names: "self::utils::Q" },
    { call: "self::utils::Q::new", names: "self::utils::Q" },
  ])(
    "reports `$call`, which names an item that is not a function, as unsupported",
    ({ call, names }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `enum E { A } struct S {} fn main() { ${call}; }`,
        },
        { path: "utils.hedge", source: "struct Q {}" },
      ]);

      expect(reported(result)).toEqual([
        [
          "main.hedge",
          `\`${names}\` is not a function; module paths to other items are not yet supported`,
        ],
      ]);
    },
  );

  const utils = { path: "utils.hedge", source: "fn helper() -> i32 { 1 }" };
  const main = (body: string): { path: string; source: string } => ({
    path: "main.hedge",
    source: `fn main() { ${body} }`,
  });

  it.each([
    { segment: "module", call: "self::nope::helper", names: "self::nope" },
    { segment: "item", call: "self::utils::nope", names: "self::utils::nope" },
    { segment: "root item", call: "package::nope", names: "package::nope" },
    {
      segment: "module before the item",
      call: "package::nope::deeper::helper",
      names: "package::nope",
    },
  ])(
    "reports a missing $segment in `$call` as a module not found",
    ({ call, names }): void => {
      const result = compilePackage([main(`${call}();`), utils]);

      expect(reported(result)).toEqual([
        ["main.hedge", `module not found: \`${names}\``],
      ]);
    },
  );

  it("finds a module below a directory that has no file of its own", (): void => {
    const result = compilePackage([
      main("let n: i32 = self::net::sibling::open();"),
      { path: "net/sibling.hedge", source: "fn open() -> i32 { 1 }" },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("reports an item of a directory that has no file of its own as a module not found", (): void => {
    const result = compilePackage([
      main("self::net::open();"),
      { path: "net/sibling.hedge", source: "fn open() -> i32 { 1 }" },
    ]);

    expect(reported(result)).toEqual([
      ["main.hedge", "module not found: `self::net::open`"],
    ]);
  });

  it.each([
    { path: "main.hedge", call: "super::helper" },
    { path: "utils.hedge", call: "super::super::helper" },
  ])(
    "rejects `$call` in $path as climbing above the root",
    ({ path, call }): void => {
      const source = `fn main() { ${call}(); }`;
      const sources = [{ path, source }];
      if (path !== "main.hedge") sources.push(root);

      const result = compilePackage(sources);

      expect(reported(result)).toEqual([
        [path, `\`${call}\` climbs above the package root`],
      ]);
    },
  );

  it.each(["package::S", "package::utils::S"])(
    "rejects the struct literal `%s { .. }` as `package` not yet supported",
    (path): void => {
      const result = compilePackage([
        main(`let s = ${path} { n: 1 };`),
        { path: "utils.hedge", source: "struct S { n: i32 }" },
      ]);

      expect(reported(result)).toEqual([
        ["main.hedge", "`package` is not yet supported"],
      ]);
    },
  );

  it("still builds a struct variant of an enum named `package`", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source:
          "enum package { A { n: i32 } } fn main() { let a = package::A { n: 1 }; }",
      },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("reads `package::A` as a variant, not the function `A`, where an enum is named `package`", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source:
          "enum package { A } fn A() {} fn main() { let x: package = package::A; }",
      },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("still reads `package::utils::helper` as a function where an enum is named `package`", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source:
          "enum package { A } fn main() { let n: i32 = package::utils::helper(); }",
      },
      utils,
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("rejects `utils::helper()` with the `self::` path to use", (): void => {
    const result = compilePackage([main("utils::helper();"), utils]);

    expect(reported(result)).toEqual([
      [
        "main.hedge",
        "`utils::helper` does not start at a module; use `self::utils::helper`",
      ],
    ]);
  });

  it("suggests a `package::` path when the module is not a child", (): void => {
    const result = compilePackage([
      root,
      { path: "net/http.hedge", source: "fn go() { utils::helper(); }" },
      utils,
    ]);

    expect(reported(result)).toEqual([
      [
        "net/http.hedge",
        "`utils::helper` does not start at a module; use `package::utils::helper`",
      ],
    ]);
  });

  it("still reads `utils::A` as the variant of an enum named like a module", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: "enum utils { A } fn main() { let x = utils::A; }",
      },
      utils,
    ]);

    expect(reported(result)).toEqual([]);
  });

  it.each([
    {
      reach: "a sibling",
      path: "net/http.hedge",
      source: "fn go() { let n: str = super::sibling::helper(); }",
      target: "net/sibling.hedge",
    },
    {
      reach: "the root",
      path: "utils.hedge",
      source: "fn go() { let n: str = super::helper(); }",
      target: "main.hedge",
    },
    {
      reach: "two levels up",
      path: "net/http.hedge",
      source: "fn go() { let n: str = super::super::utils::helper(); }",
      target: "utils.hedge",
    },
    {
      reach: "a sibling from inside a method",
      path: "net/http.hedge",
      source:
        "struct S {} impl S { fn go(&self) { let n: str = super::sibling::helper(); } }",
      target: "net/sibling.hedge",
    },
  ])(
    "types a `super::` call reaching $reach by the function's signature",
    ({ path, source, target }): void => {
      const helper = "fn helper() -> i32 { 1 }";
      const sources = [
        { path, source },
        { path: target, source: helper },
      ];
      if (target === "main.hedge") {
        sources[1] = { path: target, source: `${helper} fn main() {}` };
      } else {
        sources.push(root);
      }

      const result = compilePackage(sources);

      expect(reported(result)).toEqual([
        [
          path,
          "type mismatch: explicit annotation does not match initializer type",
        ],
      ]);
    },
  );

  const helper = "fn helper() -> i32 { 1 }";
  const use = "fn go() { let n: str = package::utils::helper(); }";

  it.each([
    {
      from: "the root",
      sources: [
        {
          path: "main.hedge",
          source: "fn main() { let n: str = package::utils::helper(); }",
        },
        { path: "utils.hedge", source: helper },
      ],
      at: "main.hedge",
    },
    {
      from: "a nested module",
      sources: [
        root,
        { path: "net/http.hedge", source: use },
        { path: "utils.hedge", source: helper },
      ],
      at: "net/http.hedge",
    },
    {
      from: "a module naming the root's function",
      sources: [
        { path: "main.hedge", source: `${helper} fn main() {}` },
        {
          path: "utils.hedge",
          source: "fn go() { let n: str = package::helper(); }",
        },
      ],
      at: "utils.hedge",
    },
  ])(
    "types a `package::` call from $from by the function's signature",
    ({ sources, at }): void => {
      const result = compilePackage(sources);

      expect(reported(result)).toEqual([
        [
          at,
          "type mismatch: explicit annotation does not match initializer type",
        ],
      ]);
    },
  );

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

  it.each([
    {
      shape: "rejects a field another module's struct lacks",
      main: "struct P { n: str } fn main() { let s: str = self::utils::make().n; }",
      messages: [
        "type mismatch: explicit annotation does not match initializer type",
      ],
    },
    {
      shape: "accepts a field another module's struct has",
      main: "struct P { s: str } fn main() { let n: i32 = self::utils::make().n; }",
      messages: [],
    },
  ])(
    "$shape, whatever the caller's struct of the same name declares",
    ({ main, messages }): void => {
      const result = compilePackage([
        { path: "main.hedge", source: main },
        {
          path: "utils.hedge",
          source: "struct P { n: i32 } fn make() -> P { P { n: 1 } }",
        },
      ]);

      expect(reported(result)).toEqual(
        messages.map((message) => ["main.hedge", message]),
      );
    },
  );

  it.each([
    {
      shape: "a struct pattern",
      name: "P",
      main: "struct P { s: str } fn main() { let P { s } = self::utils::make(); }",
    },
    {
      shape: "an enum variant pattern",
      name: "E",
      main: "enum E { C } fn main() { match self::utils::pick() { E::C => {} } }",
    },
  ])(
    "rejects $shape naming the caller's type against another module's value",
    ({ main, name }): void => {
      const result = compilePackage([
        { path: "main.hedge", source: main },
        {
          path: "utils.hedge",
          source:
            "struct P { n: i32 } fn make() -> P { P { n: 1 } } enum E { A, B } fn pick() -> E { E::B }",
        },
      ]);

      expect(reported(result)).toContainEqual([
        "main.hedge",
        "pattern names a different `" + name + "` from the one this value has",
      ]);
    },
  );

  it.each([
    { shape: "accepts a move of", drop: "", messages: [] },
    {
      shape: "rejects a move, out of a type that implements `Drop`, of",
      drop: "impl Drop for P { fn drop(&mut self) {} } ",
      messages: ["cannot move `a.s` out of `P` because it implements `Drop`"],
    },
  ])(
    "$shape a field of another module's struct",
    ({ drop, messages }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: "fn main() { let a = self::utils::make(); let s = a.s; }",
        },
        {
          path: "utils.hedge",
          source: `struct Q {} struct P { s: Q } ${drop}fn make() -> P { P { s: Q {} } }`,
        },
      ]);

      expect(reported(result)).toEqual(
        messages.map((message) => ["main.hedge", message]),
      );
    },
  );

  const traits =
    "trait Tr { fn go(&self) -> i32; } struct P {} impl Tr for P { fn go(&self) -> i32 { 1 } } " +
    "impl Tr for bool { fn go(&self) -> i32 { 2 } } fn run<T: Tr>(x: T) -> i32 { x.go() } fn make() -> P { P {} } " +
    "trait Sized { fn size(&self) -> i32 { 1 } } struct B<T> { t: T } impl<T> Sized for B<T> {} fn boxed() -> B<i32> { B { t: 1 } } " +
    "struct M { n: i32 } impl M { fn twice(&self) -> i32 { self.n * 2 } } fn m() -> M { M { n: 1 } } " +
    "impl PartialEq for M { fn eq(&self, other: &M) -> bool { self.n == other.n } }";

  it.each([
    {
      use: "a bound on a primitive",
      body: "let n: i32 = self::utils::run(true);",
    },
    {
      use: "a bound on that module's struct",
      body: "let n: i32 = self::utils::run(self::utils::make());",
    },
    {
      use: "a trait method",
      body: "let n: i32 = self::utils::make().go();",
    },
    {
      use: "an inherent method",
      body: "let n: i32 = self::utils::m().twice();",
    },
    { use: "equality", body: "let b = self::utils::m() == self::utils::m();" },
    {
      use: "a default method of a generic impl",
      body: "let n: i32 = self::utils::boxed().size();",
    },
  ])("resolves $use through another module's impl", ({ body }): void => {
    const result = compilePackage([
      { path: "main.hedge", source: `fn main() { ${body} }` },
      { path: "utils.hedge", source: traits },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it.each([
    {
      outcome: "rejects a method call",
      body: "S {}.b();",
      messages: ["no method `b` found for type `S`"],
    },
    {
      outcome: "satisfies that module's bound",
      body: "self::utils::run(S {});",
      messages: [],
    },
  ])(
    "$outcome on the caller's type under another module's blanket impl",
    ({ body, messages }): void => {
      const result = compilePackage([
        { path: "main.hedge", source: `struct S {} fn main() { ${body} }` },
        {
          path: "utils.hedge",
          source:
            "trait B { fn b(&self); } impl<T> B for T { fn b(&self) {} } fn run<T: B>(x: T) { x.b() }",
        },
      ]);

      expect(reported(result)).toEqual(
        messages.map((message) => ["main.hedge", message]),
      );
    },
  );

  const blanket =
    "impl<T> Neg for T { type Output = T; fn neg(self) -> T { self } } ";
  const concrete =
    "struct M {} impl Neg for M { type Output = M; fn neg(self) -> M { M {} } } ";

  const negBlanket =
    "impl<T: Neg> Add for T { type Output = T; fn add(self, o: T) -> T { self } }";
  const boolAdd =
    "impl Add for bool { type Output = bool; fn add(self, o: bool) -> bool { self } }";
  const boolNeg =
    "impl Neg for bool { type Output = bool; fn neg(self) -> bool { self } }";

  it.each([
    {
      split: "both concrete impls in another module",
      a: negBlanket,
      b: boolAdd + boolNeg,
      c: "",
    },
    {
      split: "the bound met in another module",
      a: negBlanket + boolAdd,
      b: boolNeg,
      c: "",
    },
    {
      split: "each impl in its own module",
      a: negBlanket,
      b: boolAdd,
      c: boolNeg,
    },
  ])(
    "rejects a bounded blanket impl that conflicts, with $split",
    ({ a, b, c }): void => {
      const result = compilePackage([
        { path: "a.hedge", source: a },
        { path: "b.hedge", source: b },
        { path: "c.hedge", source: c },
      ]);

      expect(reported(result)).toEqual([
        [
          "a.hedge",
          "conflicting implementations of trait `Add` for type `bool`",
        ],
      ]);
    },
  );

  it.each([
    { holder: "main.hedge", main: blanket, utils: concrete },
    { holder: "utils.hedge", main: concrete, utils: blanket },
  ])(
    "rejects impls that overlap across modules, at the blanket impl in $holder",
    ({ holder, main, utils }): void => {
      const result = compilePackage([
        { path: "main.hedge", source: `${main}fn main() {}` },
        { path: "utils.hedge", source: utils },
      ]);

      expect(reported(result)).toEqual([
        [holder, "conflicting implementations of trait `Neg` for type `M`"],
      ]);
    },
  );
});

describe("a const or static in another module", (): void => {
  const values = {
    path: "utils.hedge",
    source: "const N: i32 = 4; static S: i32 = 5;",
  };

  it.each(["self::utils::N", "package::utils::N"])(
    "is read as `%s` with its declared type",
    (path): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `fn main() { let n: str = ${path}; }`,
        },
        values,
      ]);

      expect(reported(result)).toEqual([
        [
          "main.hedge",
          "type mismatch: explicit annotation does not match initializer type",
        ],
      ]);
    },
  );

  it("reads a static by path with its declared type", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: "fn main() { let n: str = self::utils::S; }",
      },
      values,
    ]);

    expect(reported(result)).toEqual([
      [
        "main.hedge",
        "type mismatch: explicit annotation does not match initializer type",
      ],
    ]);
  });

  it("builds a const from a chain that goes back and forth between modules", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source:
          "const A: i32 = self::utils::B + 1; const C: i32 = 1; const Z: i32 = 1 / (A - 3); fn main() {}",
      },
      { path: "utils.hedge", source: "const B: i32 = package::C + 1;" },
    ]);

    expect(reported(result)).toEqual([
      ["main.hedge", "attempt to divide by zero in a constant expression"],
    ]);
  });

  it("reports a bad const once, in the file that declares it", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: "const A: i32 = self::utils::B; fn main() {}",
      },
      { path: "utils.hedge", source: "const B: i32 = missing;" },
    ]);

    expect(reported(result)).toEqual([
      ["utils.hedge", 'Cannot find name "missing" in this scope.'],
    ]);
  });

  it("reports a cycle between modules' consts once, where it closes", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: "const X: i32 = self::utils::Y; fn main() {}",
      },
      { path: "utils.hedge", source: "const Y: i32 = package::X;" },
    ]);

    expect(reported(result)).toEqual([
      ["utils.hedge", "const `X` cannot be defined in terms of itself"],
    ]);
  });

  it("finds no cycle between two modules' consts of one name", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: "const N: i32 = self::utils::N + 1; fn main() {}",
      },
      { path: "utils.hedge", source: "const N: i32 = 1;" },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it.each(["N", "self::utils::N"])(
    "gives `[i32; %s]` its length in a parameter, a field and a trait method",
    (length): void => {
      const own = length === "N" ? "const N: usize = 4;" : "";
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `${own} fn f(a: [i32; ${length}]) {} struct S { a: [i32; ${length}] }
            trait T { fn g(a: [i32; ${length}]); }
            fn main() { f([0; 4]); let s = S { a: [0; 4] }; let l: [i32; ${length}] = [0; ${length}]; }`,
        },
        { path: "utils.hedge", source: "const N: usize = 4;" },
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it("rejects a const built from a static where a field needs its value", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source:
          "static S: usize = 4; const N: usize = S; struct A { a: [i32; N] } fn main() {}",
      },
    ]);

    expect(reported(result)).toEqual([
      [
        "main.hedge",
        "const `N`'s initializer must be a compile-time constant expression",
      ],
    ]);
  });

  it.each([
    {
      where: "an impl method",
      source:
        "struct P {} impl P { fn f(a: [i32; 2 + 2]) {} } fn main() { P::f([0; 4]); }",
    },
    {
      where: "a nested fn",
      source: "fn main() { fn f(a: [i32; 2 + 2]) {} f([0; 4]); }",
    },
  ])("folds an array length in the signature of $where", ({ source }) => {
    const result = compilePackage([{ path: "main.hedge", source }]);

    expect(reported(result)).toEqual([]);
  });

  it.each([
    {
      where: "a function body",
      source: "fn main() { let a = utils::N; }",
      message: "`utils::N` does not start at a module; use `self::utils::N`",
    },
    {
      where: "a static read",
      source: "fn main() { let a = utils::S; }",
      message: "`utils::S` does not start at a module; use `self::utils::S`",
    },
    {
      where: "a const initializer",
      source: "const M: i32 = utils::N; fn main() {}",
      message: "`utils::N` does not start at a module; use `self::utils::N`",
    },
    {
      where: "a const initializer naming nothing",
      source: "const M: i32 = self::utils::nope; fn main() {}",
      message: "module not found: `self::utils::nope`",
    },
    {
      where: "an array length naming no module",
      source: "fn f(a: [i32; self::nope::N]) {} fn main() {}",
      message: "module not found: `self::nope`",
    },
    {
      where: "a const initializer above the root",
      source: "const M: i32 = super::N; fn main() {}",
      message: "`super::N` climbs above the package root",
    },
  ])("says why a path in $where reaches nothing", ({ source, message }) => {
    const result = compilePackage([{ path: "main.hedge", source }, values]);

    expect(reported(result)).toEqual([["main.hedge", message]]);
  });

  it.each([
    "S = 2;",
    "S += 1;",
    "A[0] = 2;",
    "P.n = 2;",
    "N = 2;",
    "N += 1;",
    "self::utils::S = 2;",
    "self::utils::S += 1;",
    "self::utils::N = 2;",
  ])("rejects writing to a const or static with `%s`", (write): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: `const N: i32 = 4; static S: i32 = 1; static A: [i32; 2] = [1, 2];
          struct Q { n: i32 } static P: Q = Q { n: 1 }; fn main() { ${write} }`,
      },
      values,
    ]);

    expect(reported(result)).toEqual([
      ["main.hedge", "cannot assign to immutable binding"],
    ]);
  });

  it("writes to a local that shadows a static", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: "static S: i32 = 1; fn main() { let mut S = 0; S = 2; }",
      },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it.each(["&self::utils::S", "&self::utils::N", "&self::utils::A[0]"])(
    "borrows a const or static with `%s`",
    (borrow): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `fn main() { let r = ${borrow}; let n: i32 = *r; }`,
        },
        {
          path: "utils.hedge",
          source:
            "const N: i32 = 4; static S: i32 = 5; static A: [i32; 1] = [1];",
        },
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it.each(["self::utils::S", "self::utils::N"])(
    "rejects `&mut %s` as a borrow of something not declared mut",
    (path): void => {
      const result = compilePackage([
        { path: "main.hedge", source: `fn main() { let r = &mut ${path}; }` },
        values,
      ]);

      expect(reported(result)).toEqual([
        [
          "main.hedge",
          `Cannot borrow "${path}" as &mut because it is not declared mut.`,
        ],
      ]);
    },
  );

  it.each([
    {
      use: "self::utils::nope = 1;",
      message: "module not found: `self::utils::nope`",
    },
    {
      use: "utils::S = 1;",
      message: "`utils::S` does not start at a module; use `self::utils::S`",
    },
    {
      use: "let r = &utils::S;",
      message: "`utils::S` does not start at a module; use `self::utils::S`",
    },
  ])(
    "reports only the path when `$use` reaches nothing",
    ({ use, message }) => {
      const result = compilePackage([
        { path: "main.hedge", source: `fn main() { ${use} }` },
        values,
      ]);

      expect(reported(result)).toEqual([["main.hedge", message]]);
    },
  );

  it("gives a const array length inside a struct's type argument its value", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: `struct W<T> { v: T } fn f(a: W<[i32; self::utils::N]>) {}
          fn main() { f(W { v: [0; 4] }); }`,
      },
      values,
    ]);

    expect(reported(result)).toEqual([]);
  });

  it.each([
    {
      where: "a signature",
      use: "fn f(a: W) {} fn main() { f(W { v: [0; 4] }); }",
    },
    {
      where: "a `let` annotation",
      use: "fn main() { let w: W = W { v: [0; 4] }; }",
    },
  ])(
    "gives a const array length in a generic default its value in $where",
    ({ use }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `struct W<T = [i32; self::utils::N]> { v: T } ${use}`,
        },
        values,
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it.each([
    {
      use: "let r = &utils::nope;",
      message: "cannot find enum `utils` in this scope",
    },
    {
      use: "utils::nope = 1;",
      message: "cannot find enum `utils` in this scope",
    },
  ])("reports only the path when `$use` names no item", ({ use, message }) => {
    const result = compilePackage([
      { path: "main.hedge", source: `fn main() { ${use} }` },
      values,
    ]);

    expect(reported(result)).toEqual([["main.hedge", message]]);
  });

  it.each([
    {
      where: "a generic default",
      use: "struct W<T = [i32; N]> { v: T } let w: W = W { v: [0; 2] };",
    },
    {
      where: "an impl method",
      use: "struct P {} impl P { fn f(a: [i32; N]) {} } P::f([0; 2]);",
    },
    {
      where: "a trait method",
      use: `struct P {} trait T { fn g(&self, a: [i32; N]); }
        impl T for P { fn g(&self, a: [i32; 2]) {} } let p = P {}; p.g([0; 2]);`,
    },
  ])(
    "reads the block's const, not the one it shadows, in $where",
    ({ use }): void => {
      const source = `const N: usize = 1; fn main() { const N: usize = 2; ${use} }`;

      const result = compilePackage([{ path: "main.hedge", source }]);

      expect(reported(result)).toEqual([]);
    },
  );

  it("reports a bad block const once when a nested impl names it", (): void => {
    const source = `fn main() { const N: usize = 1 / 0;
      struct P {} impl P { fn f(a: [i32; N]) {} } }`;

    const result = compilePackage([{ path: "main.hedge", source }]);

    expect(reported(result)).toEqual([
      ["main.hedge", "attempt to divide by zero in a constant expression"],
    ]);
  });

  it.each([
    {
      from: "the module",
      source: `const N: usize = M; const M: usize = 1;
        fn main() { const M: usize = 2; struct P {}
          impl P { fn f(a: [i32; N]) {} } P::f([0; 1]); let n: [i32; 1] = [0; N]; }`,
    },
    {
      from: "an enclosing block",
      source: `fn main() { const M: usize = 1; const N: usize = M;
        { const M: usize = 2; struct P {} impl P { fn f(a: [i32; N]) {} }
          P::f([0; 1]); } }`,
    },
  ])(
    "builds a const of $from from the consts visible where it is declared",
    ({ source }): void => {
      const result = compilePackage([{ path: "main.hedge", source }]);

      expect(reported(result)).toEqual([]);
    },
  );

  it.each([
    { how: "by its own name", length: "N" },
    { how: "by a `self::` path", length: "self::N" },
  ])(
    "rejects a const whose type uses it as a length $how",
    ({ length }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `const N: [i32; ${length}] = 0; fn main() {}`,
        },
      ]);

      expect(reported(result).map(([, message]) => message)).toContain(
        "const `N` cannot be defined in terms of itself",
      );
    },
  );

  it.each([
    { where: "shadows the module's const", outer: "const N: usize = 1;" },
    { where: "alone declares the const", outer: "" },
  ])(
    "reads a block-local trait's default length where the block $where",
    ({ outer }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `${outer} fn main() { const N: usize = 2; struct P {}
            trait T<X = [i32; N]> { fn g(&self, a: X); }
            impl T for P { fn g(&self, a: [i32; 2]) {} }
            fn h<Y: T>(y: &Y) { y.g([0; 2]); } let p = P {}; h(&p); }`,
        },
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it.each([{ operand: "*self::R" }, { operand: "*package::R" }])(
    "borrows through a dereferenced static reached by a module path ($operand)",
    ({ operand }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `const N: i32 = 1; static R: &'static i32 = &N;
            fn main() { let r = &${operand}; print(*r); }`,
        },
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it.each([
    {
      where: "an impl's target",
      source: `struct W<T> { a: T } impl W<[i32; self::N]> { fn f(&self) {} }
        fn main() { let w = W { a: [0; 2] }; w.f(); }`,
    },
    {
      where: "an impl's trait arguments",
      source: `trait T<A> { fn f(&self, a: A); } struct P {}
        impl T<[i32; N]> for P { fn f(&self, a: [i32; 2]) {} }
        fn main() { P {}.f([0; 2]); }`,
    },
    {
      where: "a trait bound",
      source: `trait T<A> { fn f(&self); } struct P {}
        impl T<[i32; 2]> for P { fn f(&self) {} }
        fn g<X: T<[i32; self::N]>>(x: &X) {}
        fn main() { let p = P {}; g(&p); }`,
    },
    {
      where: "a bound in a block with its own const",
      source: `fn main() { const M: usize = 3; trait T<A> { fn f(&self); }
        struct P {} impl T<[i32; 3]> for P { fn f(&self) {} }
        fn g<X>(x: &X) where X: T<[i32; M]> {} let p = P {}; g(&p); }`,
    },
    {
      where: "an argument a later default repeats",
      source: `struct W<T, U = T> { a: T, b: U }
        fn g(w: W<[i32; N]>) {}
        fn main() { g(W { a: [0; 2], b: [0; 2] }); }`,
    },
  ])("reads a const array length in $where", ({ source }): void => {
    const result = compilePackage([
      { path: "main.hedge", source: `const N: usize = 2; ${source}` },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it.each([
    { kind: "a struct", declaration: "struct W<T = [i32; LEN]> { v: T }" },
    { kind: "an enum", declaration: "enum E<T = [i32; LEN]> { A(T) }" },
    { kind: "a trait", declaration: "trait R<T = [i32; LEN]> {}" },
  ])(
    "reports a bad array length once in the generic default of $kind",
    ({ declaration }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `${declaration.replace("LEN", "self::missing::N")} fn main() {}`,
        },
      ]);

      expect(reported(result)).toEqual([
        ["main.hedge", "module not found: `self::missing`"],
      ]);
    },
  );

  it.each([
    {
      reads: "a parameter",
      source: "fn f(N: usize) { BODY } fn main() {}",
      message:
        "const `M`'s initializer must be a compile-time constant expression",
      init: "N",
    },
    {
      reads: "an outer local",
      source: "fn main() { let N = 5; { BODY } }",
      message:
        "const `M`'s initializer must be a compile-time constant expression",
      init: "N",
    },
    {
      reads: "itself",
      source: "fn main() { BODY }",
      message: "const `M` cannot be defined in terms of itself",
      init: "M",
    },
  ])(
    "reports once a block const that reads $reads and is an array length in its block",
    ({ source, message, init }): void => {
      const body = `const M: usize = ${init}; struct P {} impl P { fn g(a: [i32; M]) {} }`;
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `const N: usize = 1; ${source.replace("BODY", body)}`,
        },
      ]);

      expect(reported(result)).toEqual([["main.hedge", message]]);
    },
  );

  it.each([
    { by: "its own name", length: "N" },
    { by: "a `self::` path", length: "self::N" },
  ])(
    "reads a const array length in an associated type by $by",
    ({ length }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `const N: usize = 2; struct P {}
            trait T { type Item; fn f(&self, a: Self::Item); }
            impl T for P { type Item = [i32; ${length}]; fn f(&self, a: Self::Item) {} }
            fn main() { P {}.f([0; 2]); }`,
        },
      ]);

      expect(reported(result)).toEqual([]);
    },
  );

  it.each([
    { kind: "a struct", declaration: "struct W<T = [i32; N]> { v: T }" },
    { kind: "an enum", declaration: "enum E<T = [i32; N]> { A(T) }" },
    { kind: "a trait", declaration: "trait R<T = [i32; N]> {}" },
  ])(
    "rejects a parameter as the array length in the generic default of $kind",
    ({ declaration }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `const N: usize = 1; fn f(N: usize) { ${declaration} } fn main() {}`,
        },
      ]);

      expect(reported(result)).toEqual([
        [
          "main.hedge",
          "array length must be a compile-time constant expression",
        ],
      ]);
    },
  );

  it.each([
    {
      place: "a struct bound",
      item: "trait T<A> {} struct W<U: T<[i32; N]>> { v: U }",
    },
    { place: "a supertrait", item: "trait T<A> {} trait U: T<[i32; N]> {}" },
    {
      place: "a method bound",
      item: "trait T<A> {} trait V { fn g<U: T<[i32; N]>>(); }",
    },
    {
      place: "an impl's trait argument",
      item: "struct S {} trait T<A> {} impl T<[i32; N]> for S {}",
    },
    {
      place: "an impl's bound",
      item: "trait T<A> {} struct S<U> { v: U } impl<U: T<[i32; N]>> S<U> {}",
    },
    { place: "an impl's target", item: "trait T {} impl T for [i32; N] {}" },
  ])(
    "rejects once a parameter as the array length in $place",
    ({ item }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `const N: usize = 1; fn f(N: usize) { ${item} } fn main() {}`,
        },
      ]);

      expect(reported(result)).toEqual([
        [
          "main.hedge",
          "array length must be a compile-time constant expression",
        ],
      ]);
    },
  );

  it.each([
    { kind: "a struct", declaration: "struct W<U = [i32; A]> { v: U }" },
    { kind: "an enum", declaration: "enum E<U = [i32; A]> { B(U) }" },
    { kind: "a trait", declaration: "trait R<U = [i32; A]> {}" },
  ])(
    "reports a negative block const once as the array length in the generic default of $kind",
    ({ declaration }): void => {
      const result = compilePackage([
        {
          path: "main.hedge",
          source: `fn main() { const A: i32 = 0 - 1; ${declaration} }`,
        },
      ]);

      expect(reported(result)).toEqual([
        ["main.hedge", "array length cannot be negative"],
      ]);
    },
  );

  it("compiles a long chain of block consts read by a method signature in time", (): void => {
    const chain = Array.from(
      { length: 24 },
      (_, i) => `const C${i + 1}: usize = C${i} + C${i} - 1;`,
    ).join(" ");
    const result = compilePackage([
      {
        path: "main.hedge",
        source: `fn main() { const C0: usize = 1; ${chain}
          struct P {} impl P { fn f(a: [i32; C24]) {} } P::f([0; 1]); }`,
      },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("reads a block const length in a method with a generic parameter named like its type", (): void => {
    const result = compilePackage([
      {
        path: "main.hedge",
        source: `fn main() { const N: usize = 2; struct P {}
          impl P { fn f<usize>(&self, a: [i32; N], x: usize) {} }
          P {}.f([0; 2], 1); }`,
      },
    ]);

    expect(reported(result)).toEqual([]);
  });

  it("reads a sibling's const through `super::`", (): void => {
    const result = compilePackage([
      root,
      {
        path: "net/http.hedge",
        source: "fn f() { let n: i32 = super::sibling::N; }",
      },
      { path: "net/sibling.hedge", source: "const N: i32 = 1;" },
    ]);

    expect(reported(result)).toEqual([]);
  });
});
