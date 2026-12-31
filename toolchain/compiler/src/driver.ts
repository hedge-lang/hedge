import type { Code } from "./codegen/output.js";
import { generate } from "./codegen/generator.js";
import type { Diagnostic } from "./diagnostics/index.js";
import { toJsim } from "./jsim/jsim.js";
import { optimize } from "./optimization/optimizer.js";
import { none, some, type Option, isSome } from "./option.js";
import { checkBorrows } from "./ownership/borrowck.js";
import type { Token } from "./lexer/token.js";
import {
  analyzeOwnership,
  type OwnershipCheckResult,
} from "./ownership/drop-placement.js";
import { buildMir } from "./mir/build.js";
import { checkMoves } from "./ownership/move-analysis.js";
import { assembleProgram } from "./prelude.js";
import { analyze, type AnalysisResult } from "./semantics/analyzer.js";

export interface CompileResult {
  readonly diagnostics: readonly Diagnostic[];
  /** The generated output, or `none()` when any error diagnostic was reported. */
  readonly code: Option<Code>;
}

export interface CompileOptions {
  /**
   * Report a warning diagnostic at every site where a conditional move
   * needed a runtime drop flag instead of being resolved statically (see
   * specification/0007-drop-and-raii.md's "Conditional moves" section).
   * Defaults to false. Currently a no-op without loops (ROADMAP Slice 6):
   * every conditional move a loop-free program can express is resolved by
   * static duplication (drop-placement.ts's attributeConditionalMoves), so no
   * program compilable today can ever trigger this warning.
   */
  readonly warnDropFlags?: boolean;
}

function hasError(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some(
    (diagnostic: Diagnostic): boolean => diagnostic.severity === "error",
  );
}

/**
 * Moves are checked in every function that analyzed cleanly. Drop placement
 * needs the whole program to have. It follows the same moves, so its errors are
 * held back once the checker has reported one: most would repeat it, and the
 * rest show when that is fixed.
 */
function checkOwnership(
  analysis: AnalysisResult,
  tokens: readonly Token[],
  options: CompileOptions,
): OwnershipCheckResult {
  const moves = checkMoves(
    buildMir(analysis.program, analysis.facts, analysis.dropImplApplies),
    tokens,
    analysis.dropImplApplies,
  );
  if (hasError(analysis.diagnostics)) {
    return { diagnostics: moves, functions: new Map() };
  }
  const drops = analyzeOwnership(
    analysis.program,
    tokens,
    analysis.facts.bindings,
    { ...options, hasDropImpl: analysis.dropImplApplies },
  );
  const added = drops.diagnostics.filter(
    (diagnostic) => !hasError(moves) || diagnostic.severity !== "error",
  );
  return { diagnostics: [...moves, ...added], functions: drops.functions };
}

/**
 * Compile Hedge source to JavaScript. Runs the full pipeline - lex, parse,
 * resolve, borrow-check, optimize, generate - and collects diagnostics. `code`
 * is `none()` when any error diagnostic is reported.
 */
export function compile(
  source: string,
  options: CompileOptions = {},
): CompileResult {
  const {
    program: programOpt,
    lexDiagnostics,
    parseDiagnostics,
    tokens,
  } = assembleProgram(source);
  if (!isSome(programOpt)) {
    return {
      diagnostics: [...lexDiagnostics, ...parseDiagnostics],
      code: none(),
    };
  }
  const program = programOpt.value;
  const analysis = analyze(program, tokens);
  const borrowChecked = checkBorrows(
    analysis.program,
    tokens,
    analysis.facts.bindings,
  );
  const ownership = checkOwnership(analysis, tokens, options);
  const diagnostics = [
    ...lexDiagnostics,
    ...parseDiagnostics,
    ...analysis.diagnostics,
    ...borrowChecked,
    ...ownership.diagnostics,
  ];
  if (hasError(diagnostics)) {
    return { diagnostics, code: none() };
  }
  return {
    diagnostics,
    code: some(
      generate(
        toJsim(
          optimize(analysis.program),
          tokens,
          ownership.functions,
          analysis.facts,
        ),
      ),
    ),
  };
}
