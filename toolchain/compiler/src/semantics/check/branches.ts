import { mentionsErrorType, typesAgree } from "../type-equality.js";
import { reconcileExpressionType } from "../reconcile.js";
import { UNIT, describeType } from "../names.js";
import type { AnalysisContext } from "../model.js";
import { checkPosLiteralRange } from "../literals.js";
import { emitError, getType } from "../context.js";
import { type Option, isSome, mapSome, some } from "../../option.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

function checkBranchTypesAgree(
  ctx: AnalysisContext,
  thenBranch: Semantics.Block,
  elseBranch: Semantics.IfExpression | Semantics.Block,
  tokenId: number,
): void {
  const thenType = thenBranch.type;
  const elseType = elseBranch.type;
  if (!typesAgree(thenType, elseType)) {
    emitError(ctx, { kind: "SemIfBranchesIncompatible" }, tokenId);
  }
}

/**
 * Coerces a checked `Block` branch's trailing expression toward `expected`,
 * threading the possibly-coerced form back in. Does not emit - the caller
 * reports at most one branch mismatch per `if` (see `checkExpressionAgainst`
 * for why a checked construct caps its own diagnostics).
 */
function coerceBranchTrailing(
  ctx: AnalysisContext,
  branch: Semantics.Block,
  expected: Semantics.Type,
): Semantics.Block {
  if (!isSome(branch.trailingExpression)) return branch;
  const original = branch.trailingExpression.value;
  const { expr } = reconcileExpressionType(
    ctx,
    original,
    expected,
    original.tokenId,
  );
  if (expr.kind === "IntLiteral") checkPosLiteralRange(ctx, expr, expected);
  return expr === original
    ? branch
    : { ...branch, trailingExpression: some(expr), type: getType(expr) };
}

/** Whether a checked branch / arm produced a value that isn't `expected` -
 * an empty block, or a trailing type that neither equals nor coerced to
 * `expected`. */
export function checkedValueViolates(
  value: Semantics.Expression,
  expected: Semantics.Type,
): boolean {
  if (
    value.kind === "Block" &&
    !isSome(value.trailingExpression) &&
    !typesAgree(expected, UNIT)
  ) {
    return true;
  }
  return !typesAgree(value.type, expected);
}

function checkIfBranches(
  ctx: AnalysisContext,
  ifTokenId: number,
  thenBranch: Semantics.Block,
  elseBranch: Option<Semantics.IfExpression | Semantics.Block>,
  expected: Semantics.Type,
): {
  readonly thenBranch: Semantics.Block;
  readonly elseBranch: Option<Semantics.IfExpression | Semantics.Block>;
} {
  const checkedThen = coerceBranchTrailing(ctx, thenBranch, expected);
  const checkedElse = mapSome(elseBranch, (b) =>
    b.kind === "IfExpression" ? b : coerceBranchTrailing(ctx, b, expected),
  );
  // A value is expected, so an `if` with no `else` can't satisfy it - the
  // missing branch yields no value. Otherwise report the first branch that
  // doesn't fit.
  if (!isSome(checkedElse) && !typesAgree(expected, UNIT)) {
    emitError(
      ctx,
      {
        kind: "SemCheckedBranchTypeMismatch",
        expected: describeType(expected),
        found: describeType(UNIT),
      },
      ifTokenId,
    );
  } else {
    const bad = [
      checkedThen,
      ...(isSome(checkedElse) ? [checkedElse.value] : []),
    ].find((branch) => checkedValueViolates(branch, expected));
    if (bad !== undefined) {
      emitError(
        ctx,
        {
          kind: "SemCheckedBranchTypeMismatch",
          expected: describeType(expected),
          found: describeType(bad.type),
        },
        bad.tokenId,
      );
    }
  }
  return { thenBranch: checkedThen, elseBranch: checkedElse };
}

/** The `then` branch's type, unless it failed and the other can stand in. */
function inferredIfType(
  thenBranch: Semantics.Block,
  elseBranch: Semantics.IfExpression | Semantics.Block,
): Semantics.Type {
  return mentionsErrorType(thenBranch.type) ? elseBranch.type : thenBranch.type;
}

/**
 * Shared tail for `analyzeIfExpression` / `analyzeIfLetExpression` once the
 * condition and both raw branches are analyzed: checked mode
 * (`expected` given) coerces each branch toward `expected` and takes that as
 * the result type; unchecked mode keeps the infer-from-`then`, require-agreement
 * behavior, and yields `()` for an `else`-less `if`.
 */
export function finishIfExpression(
  ctx: AnalysisContext,
  ifExpression: Parser.IfExpression,
  condition: Semantics.Expression,
  rawThen: Semantics.Block,
  rawElse: Option<Semantics.IfExpression | Semantics.Block>,
  expected: Semantics.Type | undefined,
): Semantics.IfExpression {
  if (expected !== undefined) {
    const { thenBranch, elseBranch } = checkIfBranches(
      ctx,
      ifExpression.tokenId,
      rawThen,
      rawElse,
      expected,
    );
    return {
      ...ifExpression,
      condition,
      thenBranch,
      elseBranch,
      type: expected,
    };
  }
  if (isSome(rawElse)) {
    checkBranchTypesAgree(ctx, rawThen, rawElse.value, ifExpression.tokenId);
  }
  const type: Semantics.Type = isSome(rawElse)
    ? inferredIfType(rawThen, rawElse.value)
    : { kind: "UnitType", tokenId: ifExpression.tokenId };
  return {
    ...ifExpression,
    condition,
    thenBranch: rawThen,
    elseBranch: rawElse,
    type,
  };
}
