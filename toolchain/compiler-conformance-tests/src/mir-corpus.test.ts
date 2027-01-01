import { readFileSync } from "node:fs";

import {
  analyze,
  assembleProgram,
  buildMir,
  isSome,
  verifyBody,
} from "@hedge-lang/compiler";
import { describe, expect, it } from "vitest";

import {
  discoverExecutionFixtures,
  discoverGoldenFixtures,
  discoverMustFailFixtures,
} from "./fixture-harness.js";

/** What goes wrong lowering the functions of `source` and verifying them. */
function mirProblems(source: string): readonly string[] {
  const { program, prelude, tokens } = assembleProgram(source);
  if (!isSome(program)) return [];
  const analysis = analyze(program.value, tokens, prelude);
  try {
    const mir = buildMir(
      analysis.program,
      analysis.facts,
      analysis.dropImplApplies,
      analysis.typeDecls,
    );
    return mir.bodies.flatMap((body) =>
      verifyBody(body).map((problem) => `${body.name}: ${problem}`),
    );
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return [error.message];
  }
}

const corpus = [
  { category: "golden", fixtures: discoverGoldenFixtures() },
  { category: "execution", fixtures: discoverExecutionFixtures() },
  { category: "must-fail", fixtures: discoverMustFailFixtures() },
];

describe.each(corpus)(
  "the MIR of the $category fixtures",
  ({ fixtures }): void => {
    it.each(fixtures)(
      "lowers and verifies every function of $name",
      ({ sourcePath }): void => {
        expect(mirProblems(readFileSync(sourcePath, "utf8"))).toEqual([]);
      },
    );
  },
);
