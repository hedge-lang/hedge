import { buildMir } from "../mir/build.js";
import { planProgram, type DropPlan } from "../ownership/drop-plan.js";
import { collectTypeDecls } from "../semantics/walk.js";
import type { AnalyzedSource } from "./analyze-source.js";

/** The drop plan `compile` would lower `analyzed` with. */
export function planSource(analyzed: AnalyzedSource): DropPlan {
  const { program, facts, dropImplApplies, typeDecls } = analyzed;
  const mir = buildMir(program, facts, dropImplApplies, typeDecls);
  return planProgram(mir.bodies, {
    decls: collectTypeDecls(program),
    hasDropImpl: dropImplApplies,
  });
}
