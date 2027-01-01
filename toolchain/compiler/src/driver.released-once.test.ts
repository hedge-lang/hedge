/**
 * @module
 *
 * Moves a throw to each point of a program in turn: however far it gets, every
 * value it made is released exactly once.
 */

import { describe, expect, it } from "vitest";
import { compile } from "./driver.js";
import { isSome } from "./option.js";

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
    `let q = p(1, 2); k(); match q { P { a, .. } if { k(); false } => two(a, k()), P { b, .. } => two(b, k()) } k(); let r = p(3, 4); let c = true; let w = c && yes(r.a); k(); if c { let _ = r.b; k(); }`,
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

/** What the program prints: an id as each value is made, and the same id
 * negated as it is released. */
function printedBy(source: string): readonly number[] {
  const result = compile(source);
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const code = isSome(result.code) ? result.code.value.javascript : undefined;
  expect(code !== undefined && isSome(code)).toBe(true);
  if (code === undefined || !isSome(code)) return [];
  const printed: number[] = [];
  const print = (value: unknown): void => {
    printed.push(Number(value));
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function("print", code.value.replace(/^#!.*\n/, ""));
  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    run(print);
  } catch (error) {
    expect(String(error)).toMatch(/index out of bounds/);
  }
  return printed;
}

describe("releasing values however far a program gets", (): void => {
  it.each(scenarios)(
    "releases each value once in the %s program",
    (_, body) => {
      const points = body.split("k()").length - 1;
      for (let at = 1; at <= points; at++) {
        const printed = printedBy(throwingAt(body, at));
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
