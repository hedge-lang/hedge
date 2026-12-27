import { messageOf } from "../diagnostics/index.js";
import { assert } from "../assert.js";
import { tokenize } from "../lexer/lexer.js";
import { isSome } from "../option.js";
import { parse } from "../parser/parser.js";
import { assembleProgram } from "../prelude.js";
import { type AnalysisResult, analyze } from "../semantics/analyzer.js";
import type { Type as SemanticsType } from "../semantics/ast.js";

/** The scope-qualified `traitRegistry` key of the named trait declared at
 * top level in `result`'s program - the value a `DynType.traitId` or a
 * `Projection.traitName` resolving to that trait must equal exactly. */
export function traitIdOf(result: AnalysisResult, name: string): string {
  const trait = result.program.items.find(
    (item) => item.kind === "Trait" && item.name === name,
  );
  assert(trait?.kind === "Trait", `expected a top-level trait named ${name}`);
  return trait.traitId;
}

/** The inferred type of `let <bindingName> = ...;` in `fn main`. */
export function mainLetType(
  result: AnalysisResult,
  bindingName: string,
): SemanticsType {
  const main = result.program.items.find(
    (item) => item.kind === "Function" && item.signature.name.text === "main",
  );
  assert(main?.kind === "Function", "expected a `main` function");
  const letStmt = main.body.statements.find(
    (s) =>
      s.kind === "LetStatement" &&
      s.pattern.kind === "BindingPattern" &&
      s.pattern.name.text === bindingName,
  );
  assert(letStmt?.kind === "LetStatement", `expected \`let ${bindingName}\``);
  assert(isSome(letStmt.initializer), "expected an initializer");
  return letStmt.initializer.value.type;
}

export function analyzeWithTokens(source: string): {
  result: AnalysisResult;
  tokens: ReturnType<typeof tokenize>["tokens"];
} {
  const { tokens } = tokenize(source);
  const { program, diagnostics } = parse(tokens);
  assert(isSome(program), messageOf(diagnostics[0], "Parse failed"));
  return { result: analyze(program.value, tokens), tokens };
}

export function diagnose(source: string): AnalysisResult {
  const { tokens } = tokenize(source);
  const { program, diagnostics } = parse(tokens);
  assert(isSome(program), messageOf(diagnostics[0], "Parse failed"));
  return analyze(program.value, tokens);
}

/** `diagnose`, but with the std prelude compiled in front of `source` -
 * the same assembly `driver.ts` does, so a bare `impl Clone for X` here
 * resolves against the real prelude declaration. */
export function diagnoseWithPrelude(source: string): AnalysisResult {
  const { program, tokens, parseDiagnostics } = assembleProgram(source);
  assert(isSome(program), messageOf(parseDiagnostics[0], "Parse failed"));
  return analyze(program.value, tokens);
}

/** A keyword token's own text, for asserting that a `tokenId` points at a
 * specific keyword - `none()` for a token kind with no `text` field. */
export function keywordTextAt(
  tokens: ReturnType<typeof tokenize>["tokens"],
  tokenId: number,
): string | undefined {
  const token = tokens[tokenId];
  return token?.kind === "keyword" ? token.text : undefined;
}
