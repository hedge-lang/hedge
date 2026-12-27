import { describe, expect, it } from "vitest";

import { messageOf } from "../diagnostics/index.js";
import { diagnose } from "../testing/analysis.js";

const DECLARATIONS = `
  enum O { None, Some(i32) }
  enum I { A, B }
  enum W { Wrap(I), Nil }
  enum F { On(bool), Off }
  enum One { Only(i32) }
  struct T { n: i32, v: i32 }
  struct P(i32, i32);
  struct B { f: bool, g: bool }
  struct H { t: T }
`;

const UNREACHABLE = "unreachable pattern";
const REFUTABLE =
  "refutable patterns are not allowed in `let`/parameter position; use `if let` for a pattern that might not match";

function messagesFor(parameter: string, body: string): readonly string[] {
  return diagnose(
    `${DECLARATIONS} fn f(x: ${parameter}) { ${body} }`,
  ).diagnostics.map((diagnostic) => messageOf(diagnostic));
}

/** A `match` on `x` with an empty body for each of `arms`. */
function matchMessages(
  parameter: string,
  arms: readonly string[],
): readonly string[] {
  return messagesFor(
    parameter,
    `match x { ${arms.map((arm) => `${arm} => {}`).join(", ")} }`,
  );
}

interface MatchCase {
  readonly what: string;
  readonly type: string;
  readonly arms: readonly string[];
}

const ACCEPTED: readonly MatchCase[] = [
  {
    what: "a struct arm after one with a literal field",
    type: "T",
    arms: ["T { n: 0, v }", "T { v, .. }"],
  },
  {
    what: "a struct arm after one with a range field",
    type: "T",
    arms: ["T { n: 0..=5, .. }", "T { .. }"],
  },
  {
    what: "a tuple-struct arm after one with a literal element",
    type: "P",
    arms: ["P(0, v)", "P(_, v)"],
  },
  {
    what: "a variant arm after one with a literal payload",
    type: "O",
    arms: ["O::Some(0)", "O::Some(n)", "O::None"],
  },
  {
    what: "separate arms for each variant of a nested enum",
    type: "W",
    arms: ["W::Wrap(I::A)", "W::Wrap(I::B)", "W::Nil"],
  },
  {
    what: "a nested or-pattern naming every variant",
    type: "W",
    arms: ["W::Wrap(I::A | I::B)", "W::Nil"],
  },
  {
    what: "separate arms for each value of a bool payload",
    type: "F",
    arms: ["F::On(true)", "F::On(false)", "F::Off"],
  },
  {
    what: "bool fields covered in combination",
    type: "B",
    arms: [
      "B { f: true, .. }",
      "B { f: false, g: true }",
      "B { g: false, .. }",
    ],
  },
  {
    what: "an array arm after one with a literal element",
    type: "[i32; 2]",
    arms: ["[0, n]", "[_, n]"],
  },
  {
    what: "array arms split on the first and last elements",
    type: "[bool; 3]",
    arms: ["[true, ..]", "[.., true]", "[false, .., false]"],
  },
  {
    what: "a rest pattern over an array too long to enumerate",
    type: "[i32; 2000000000]",
    arms: ["[0, ..]", "[..]"],
  },
  {
    what: "a trailing wildcard after every variant is covered",
    type: "I",
    arms: ["I::A", "I::B", "_"],
  },
];

interface MissingCase extends MatchCase {
  readonly missing: string;
}

const NON_EXHAUSTIVE: readonly MissingCase[] = [
  {
    what: "a struct matched only with a literal field",
    type: "T",
    arms: ["T { n: 0, v }"],
    missing: "_",
  },
  {
    what: "a variant matched only with a literal payload",
    type: "O",
    arms: ["O::Some(0)", "O::None"],
    missing: "Some",
  },
  {
    what: "a nested enum with one variant missing",
    type: "W",
    arms: ["W::Wrap(I::A)", "W::Nil"],
    missing: "Wrap",
  },
  {
    what: "bool fields with one combination missing",
    type: "B",
    arms: ["B { f: true, .. }", "B { f: false, g: true }"],
    missing: "_",
  },
  {
    what: "an array matched only with a literal element",
    type: "[i32; 2]",
    arms: ["[0, n]"],
    missing: "_",
  },
  {
    what: "a payload covered only by a guarded arm",
    type: "F",
    arms: ["F::On(true)", "F::On(false) if true", "F::Off"],
    missing: "On",
  },
];

const HAS_UNREACHABLE_ARM: readonly MatchCase[] = [
  {
    what: "a struct arm after one that binds every field",
    type: "T",
    arms: ["T { n, v }", "T { n: 0, .. }"],
  },
  {
    what: "a variant arm whose payload is already covered",
    type: "F",
    arms: ["F::On(true)", "F::On(false)", "F::On(b)", "F::Off"],
  },
  {
    what: "a nested variant arm that is already covered",
    type: "W",
    arms: ["W::Wrap(_)", "W::Wrap(I::A)", "W::Nil"],
  },
];

interface LetCase {
  readonly what: string;
  readonly type: string;
  readonly pattern: string;
}

const REFUTABLE_LETS: readonly LetCase[] = [
  { what: "a literal field", type: "T", pattern: "T { n: 0, v }" },
  {
    what: "a literal in a nested struct",
    type: "H",
    pattern: "H { t: T { n: 0, v } }",
  },
  { what: "a range element", type: "P", pattern: "P(0..=5, v)" },
  { what: "a literal array element", type: "[i32; 2]", pattern: "[0, v]" },
  {
    what: "a literal in an only variant",
    type: "One",
    pattern: "One::Only(0)",
  },
];

const IRREFUTABLE_LETS: readonly LetCase[] = [
  {
    what: "bindings in a nested struct",
    type: "H",
    pattern: "H { t: T { n, v } }",
  },
  {
    what: "an only variant with a binding",
    type: "One",
    pattern: "One::Only(n)",
  },
  {
    what: "array elements around a rest",
    type: "[i32; 4]",
    pattern: "[a, .., b]",
  },
];

describe("pattern coverage", (): void => {
  it.each(ACCEPTED)("accepts $what", ({ type, arms }: MatchCase): void => {
    expect(matchMessages(type, arms)).toEqual([]);
  });

  it.each(NON_EXHAUSTIVE)(
    "rejects $what as non-exhaustive",
    ({ type, arms, missing }: MissingCase): void => {
      expect(matchMessages(type, arms)).toEqual([
        `non-exhaustive patterns: \`${missing}\` not covered`,
      ]);
    },
  );

  it.each(HAS_UNREACHABLE_ARM)(
    "rejects $what as unreachable",
    ({ type, arms }: MatchCase): void => {
      expect(matchMessages(type, arms)).toEqual([UNREACHABLE]);
    },
  );

  it.each(REFUTABLE_LETS)(
    "rejects a let pattern with $what as refutable",
    ({ type, pattern }: LetCase): void => {
      expect(messagesFor(type, `let ${pattern} = x;`)).toEqual([REFUTABLE]);
    },
  );

  it.each(IRREFUTABLE_LETS)(
    "accepts a let pattern with $what",
    ({ type, pattern }: LetCase): void => {
      expect(messagesFor(type, `let ${pattern} = x;`)).toEqual([]);
    },
  );
});

describe("coverage of nested or-patterns", (): void => {
  it("checks a long array of exhaustive alternatives without doubling per element", (): void => {
    const length = 30;
    const elements = Array.from({ length }, () => "true | false").join(", ");
    expect(
      matchMessages(`[bool; ${String(length)}]`, [`[${elements}]`]),
    ).toEqual([]);
  });
});
