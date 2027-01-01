import { describe, expect, it } from "vitest";
import { compile } from "../driver.js";
import { isSome } from "../option.js";
import { assert } from "../assert.js";
import { witnessCacheHelper } from "./helpers.js";
import { WITNESS_CACHE_HELPER_NAME } from "../jsim/ast.js";

describe("a witness built from witness parameters", (): void => {
  it("builds one object for each distinct set of parameters", (): void => {
    const source = `${witnessCacheHelper(WITNESS_CACHE_HELPER_NAME)}
      const pair = ${WITNESS_CACHE_HELPER_NAME}((a, b) => ({ a, b }));
      const x = {}, y = {};
      return [pair(x, y) === pair(x, y), pair(x, y) === pair(y, x), pair(y, x).a === y];
    `;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const run: unknown = new Function(source);
    assert(typeof run === "function", "expected a function");

    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    expect(run()).toEqual([true, false, true]);
  });

  it("is emitted through the cache", (): void => {
    const result = compile(`
      trait Tr { fn a(&self) -> i32; }
      struct P {}
      impl Tr for P { fn a(&self) -> i32 { 1 } }
      struct G<T> { t: T }
      impl<T: Tr> Tr for G<T> { fn a(&self) -> i32 { self.t.a() } }
      fn run<T: Tr>(x: T, y: T) -> i32 { G { t: x }.a() + call(G { t: y }) }
      fn call<U: Tr>(u: U) -> i32 { u.a() }
      fn main() {}
    `);
    assert(isSome(result.code), "expected the program to compile");
    assert(isSome(result.code.value.javascript), "expected JavaScript");

    expect(result.code.value.javascript.value).toContain(
      `${WITNESS_CACHE_HELPER_NAME}((_witness_T_Tr) =>`,
    );
  });

  it("runs beside a function named like the cache helper", (): void => {
    const result = compile(`
      trait Tr { fn a(&self) -> i32; fn d(&self) -> i32 { self.a() } }
      struct P {}
      impl Tr for P { fn a(&self) -> i32 { 5 } }
      struct G<T> { t: T }
      impl<T: Tr> Tr for G<T> { fn a(&self) -> i32 { self.t.a() } }
      fn run<T: Tr>(x: T) -> i32 { G { t: x }.d() }
      fn ${WITNESS_CACHE_HELPER_NAME}(n: i32) -> i32 { n + 1 }
      fn go() -> i32 { ${WITNESS_CACHE_HELPER_NAME}(1) + run(P {}) }
      fn main() { let r = go(); }
    `);
    assert(isSome(result.code), "expected the program to compile");
    assert(isSome(result.code.value.javascript), "expected JavaScript");
    const script = result.code.value.javascript.value.replace(/^#!.*\n/, "");
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const run: unknown = new Function(`${script}\nreturn go();`);
    assert(typeof run === "function", "expected a function");

    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    expect(run()).toBe(7);
  });

  it.each([
    { kind: "fn", declaration: "fn Map() -> i32 { 1 }" },
    { kind: "static", declaration: "static Map: i32 = 1;" },
    { kind: "pub const", declaration: "pub const Map: i32 = 1;" },
  ])(
    "runs beside a $kind named like a JavaScript global",
    ({ declaration }): void => {
      const result = compile(`
        trait Tr { fn a(&self) -> i32; fn d(&self) -> i32 { self.a() } }
        struct P {}
        impl Tr for P { fn a(&self) -> i32 { 5 } }
        struct G<T> { t: T }
        impl<T: Tr> Tr for G<T> { fn a(&self) -> i32 { self.t.a() } }
        fn run<T: Tr>(x: T) -> i32 { G { t: x }.d() }
        ${declaration}
        fn go() -> i32 { run(P {}) }
        fn main() { let r = go(); }
      `);
      assert(isSome(result.code), "expected the program to compile");
      assert(isSome(result.code.value.javascript), "expected JavaScript");
      const script = result.code.value.javascript.value
        .replace(/^#!.*\n/, "")
        .replace(/^export /gm, "");
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const run: unknown = new Function(`${script}\nreturn go();`);
      assert(typeof run === "function", "expected a function");

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      expect(run()).toBe(5);
    },
  );
});
