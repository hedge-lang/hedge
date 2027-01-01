import type { AnalysisResult } from "../semantics/analyzer.js";
import { assert } from "../assert.js";
import { messageOf } from "../diagnostics/index.js";
import { tokenize } from "../lexer/lexer.js";
import type { Token } from "../lexer/token.js";
import { isSome } from "../option.js";
import { parse } from "../parser/parser.js";
import { buildMir } from "../mir/build.js";
import { verifyBody } from "../mir/verify.js";
import { analyze } from "../semantics/analyzer.js";
import type * as Semantics from "../semantics/ast.js";
import type { SemanticFacts } from "../semantics/facts.js";

export interface AnalyzedSource {
  readonly tokens: readonly Token[];
  readonly program: Semantics.Program;
  readonly bindings: ReadonlyMap<number, number>;
  readonly facts: SemanticFacts;
  readonly typeDecls: AnalysisResult["typeDecls"];
  readonly dropImplApplies: (type: Semantics.StructType) => boolean;
}

/** Tokenize, parse, and semantically analyze `source`, asserting no parse or semantic-analysis error along the way. */
export function analyzeSource(source: string): AnalyzedSource {
  const { tokens } = tokenize(source);
  const { program, diagnostics } = parse(tokens);
  assert(
    isSome(program),
    diagnostics[0] === undefined ? "Parse failed" : messageOf(diagnostics[0]),
  );
  const analysis = analyze(program.value, tokens);
  assert(
    analysis.diagnostics.every((d) => d.severity !== "error"),
    analysis.diagnostics.map((d) => messageOf(d)).join("; "),
  );
  // Every valid program a unit test analyzes also checks the MIR builder.
  const mir = buildMir(
    analysis.program,
    analysis.facts,
    analysis.dropImplApplies,
    analysis.typeDecls,
  );
  for (const body of mir.bodies) {
    const problems = verifyBody(body);
    assert(problems.length === 0, `${body.name}: ${problems.join("; ")}`);
  }
  return {
    tokens,
    program: analysis.program,
    bindings: analysis.facts.bindings,
    facts: analysis.facts,
    dropImplApplies: analysis.dropImplApplies,
    typeDecls: analysis.typeDecls,
  };
}
