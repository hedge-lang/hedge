import { describe, expect, it } from "vitest";
import { compile } from "../driver.js";
import { isSome } from "../option.js";
import { assert } from "../assert.js";
import { WITNESS_CACHE_HELPER, WITNESS_CACHE_HELPER_NAME } from "./helpers.js";

describe("a witness built from witness parameters", (): void => {
  it("builds one object for each distinct set of parameters", (): void => {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const run: unknown = new Function(`${WITNESS_CACHE_HELPER}
      const pair = ${WITNESS_CACHE_HELPER_NAME}((a, b) => ({ a, b }));
      const x = {}, y = {};
      return [pair(x, y) === pair(x, y), pair(x, y) === pair(y, x), pair(y, x).a === y];
    `);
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
});
