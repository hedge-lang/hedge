import { emptyPlan } from "../ownership/drop-plan.js";
import type * as JSIM from "../jsim/ast.js";
import { toJsim } from "../jsim/jsim.js";
import { analyzeSource } from "./analyze-source.js";
import { emptyFacts } from "../semantics/facts.js";

/**
 * Lex, parse, and semantically analyze `source`, then lower it to JSIM,
 * asserting no error along the way.
 */
export function jsimSource(source: string): JSIM.Program {
  const { program, tokens, bindings } = analyzeSource(source);
  return toJsim(program, tokens, emptyPlan(), { ...emptyFacts(), bindings });
}
