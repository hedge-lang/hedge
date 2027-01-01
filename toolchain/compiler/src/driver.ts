import type { Code } from "./codegen/output.js";
import { generate } from "./codegen/generator.js";
import {
  warningDiagnostic,
  type Diagnostic,
  type DiagnosticKind,
} from "./diagnostics/index.js";
import { isPreludeToken } from "./lexer/synthetic-span.js";
import { toJsim } from "./jsim/jsim.js";
import { optimize } from "./optimization/optimizer.js";
import { none, some, type Option, isSome, unwrapSomeOr } from "./option.js";
import { checkBorrows } from "./ownership/borrowck.js";
import type { Token } from "./lexer/token.js";
import { buildMir } from "./mir/build.js";
import { checkMoves } from "./ownership/move-analysis.js";
import {
  emptyPlan,
  planProgram,
  type DropPlan,
} from "./ownership/drop-plan.js";
import type { Program } from "./parser/ast.js";
import { assert } from "./assert.js";
import { assembleModules, type AssembledModule } from "./prelude.js";
import { analyzeModules, type AnalysisResult } from "./semantics/analyzer.js";

export interface CompileResult {
  readonly diagnostics: readonly Diagnostic[];
  /** The generated output, or `none()` when any error diagnostic was reported. */
  readonly code: Option<Code>;
}

export interface CompileOptions {
  /**
   * Report a warning diagnostic at every site that needs a runtime drop flag
   * (see specification/0007-drop-and-raii.md's "Conditional moves" section).
   * Defaults to false.
   */
  readonly warnDropFlags?: boolean;
}

function hasError(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some(
    (diagnostic: Diagnostic): boolean => diagnostic.severity === "error",
  );
}

interface OwnershipCheckResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly drops: DropPlan;
}

/** Moves are checked, and drops planned, in every function that analyzed
 * cleanly. */
function checkOwnership(
  analysis: AnalysisResult,
  tokens: readonly Token[],
): OwnershipCheckResult {
  const { program, facts, dropImplApplies, typeDecls } = analysis;
  const mir = buildMir(program, facts, dropImplApplies, typeDecls);
  const diagnostics = checkMoves(mir, tokens, dropImplApplies);
  // Nothing is lowered from a program with errors, and one whose moves were
  // refused is not one a release can be planned for.
  if (hasError(analysis.diagnostics) || hasError(diagnostics)) {
    return { diagnostics, drops: emptyPlan() };
  }
  const context = {
    decls: typeDecls,
    hasDropImpl: dropImplApplies,
  };
  return { diagnostics, drops: planProgram(mir.bodies, context) };
}

function dropFlagWarnings(
  { flags }: DropPlan,
  tokens: readonly Token[],
  { warnDropFlags = false }: CompileOptions,
): readonly Diagnostic[] {
  if (!warnDropFlags) return [];
  return flags.flatMap(({ place, declaredAt, cause }) => {
    const span = tokens[declaredAt]?.span;
    if (span === undefined || isPreludeToken(tokens, declaredAt)) return [];
    const onlyIfThrown = cause === "Throws";
    const kind: DiagnosticKind = {
      kind: "OwnConditionalDropFlag",
      name: place,
      onlyIfThrown,
    };
    return [warningDiagnostic(kind, some(span))];
  });
}

/** Runs what follows analysis for one module. */
function compileAnalyzed(
  parsed: AssembledModule,
  analysis: AnalysisResult,
  tokens: readonly Token[],
  options: CompileOptions,
): CompileResult {
  const borrowChecked = checkBorrows(
    analysis.program,
    tokens,
    analysis.facts.bindings,
  );
  const ownership = checkOwnership(analysis, tokens);
  const warnings = dropFlagWarnings(ownership.drops, tokens, options);
  const diagnostics = [
    ...parsed.lexDiagnostics,
    ...parsed.parseDiagnostics,
    ...analysis.diagnostics,
    ...borrowChecked,
    ...ownership.diagnostics,
    ...warnings,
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
          ownership.drops,
          analysis.facts,
        ),
      ),
    ),
  };
}

/**
 * Compiles the modules of a package: parses each, analyzes them together and
 * checks and generates each. A module that cannot be parsed takes no part in
 * analysis, and gets only its own lex and parse errors.
 */
export function compileModules<
  Module extends {
    readonly source: string;
    readonly modulePath: readonly string[];
  },
>(
  modules: readonly Module[],
  options: CompileOptions = {},
): readonly (CompileResult & { readonly module: Module })[] {
  const assembled = assembleModules(modules);
  const { tokens, prelude } = assembled;
  const empty: Program = { kind: "Program", items: [], attributes: [] };
  const parsed = assembled.modules.map((each) => ({
    each,
    modulePath: each.module.modulePath,
    source: unwrapSomeOr(each.program, empty),
  }));
  const analysis = analyzeModules(prelude, parsed, tokens);
  return analysis.modules.map((result) => {
    const { diagnostics, program, facts, dropImplApplies, typeDecls } = result;
    const { each } = result.module;
    const { module } = each;
    if (!isSome(each.program)) {
      const unparsed = [...each.lexDiagnostics, ...each.parseDiagnostics];
      return { diagnostics: unparsed, code: none(), module };
    }
    const analyzed = {
      diagnostics,
      program,
      facts,
      dropImplApplies,
      typeDecls,
    };
    return { ...compileAnalyzed(each, analyzed, tokens, options), module };
  });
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
  const [only] = compileModules([{ source, modulePath: [] }], options);
  assert(only !== undefined, "one source makes one module");
  return { diagnostics: only.diagnostics, code: only.code };
}
