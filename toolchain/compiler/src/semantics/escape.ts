import { isAmbiguousUnitExpr } from "./type-equality.js";
import type { AnalysisContext } from "./model.js";
import { emitError } from "./context.js";
import { isSome } from "../option.js";
import type * as Semantics from "./ast.js";

/**
 * `operand` is a fresh borrow of a plain value that lives only in this
 * function's own frame - a `let`-local or a by-value parameter - when it
 * is a bare single-segment path whose own type is not already a
 * reference. A reference-typed operand (an incoming `&T` parameter, or a
 * dereference of one) means the borrow is grounded in something the
 * caller owns, not this frame. This is the narrow, single-hop
 * "borrow outliving referent" check - it does not trace through an
 * intermediate alias binding, e.g. `let r = &x; r`, a known, deliberately
 * deferred gap.
 */
function danglingReferenceOperandName(
  operand: Semantics.Expression,
): string | undefined {
  if (
    operand.kind !== "PathExpression" ||
    operand.path.segments.length !== 1 ||
    operand.type.kind === "ReferenceType"
  ) {
    return undefined;
  }
  // A PathExpression's UnitType is always the error-recovery placeholder for
  // an unresolved name (see isAmbiguousUnitExpr's doc comment) - that
  // failure already reported its own diagnostic, so this must not add a
  // second one for the same root cause.
  if (isAmbiguousUnitExpr(operand) && operand.type.kind === "UnitType") {
    return undefined;
  }
  return operand.path.segments[0];
}

/**
 * Checks a function body's trailing-expression type against its declared
 * (or implicit-unit) return type, coercing an unsuffixed-integer-literal
 * trailing expression first. A body with no trailing expression at all
 * (e.g. `fn f() -> i32 { let x = 1; }`) takes the early-return branch below
 * instead - it's checked for a missing return value there, not for a type
 * mismatch, since there's no trailing-expression type to reconcile against.
 *
 * Cascade guard: if the trailing expression's own analysis already failed
 * (its type is the `UnitType` error-recovery placeholder), no diagnostic is
 * emitted here - see {@link reconcileExpressionType}.
 */
function checkEscapingReferenceExpression(
  ctx: AnalysisContext,
  expr: Semantics.ReferenceExpression,
): void {
  const name = danglingReferenceOperandName(expr.operand);
  if (name === undefined) {
    return;
  }
  emitError(ctx, { kind: "SemReturnsReferenceToLocal", name }, expr.tokenId);
}

function checkEscapingStructExpression(
  ctx: AnalysisContext,
  expr: Semantics.StructExpression,
): void {
  for (const field of expr.fields) {
    if (field.value.kind !== "ReferenceExpression") {
      continue;
    }
    const fieldValue = field.value;
    const name = danglingReferenceOperandName(fieldValue.operand);
    if (name === undefined) {
      continue;
    }
    emitError(
      ctx,
      {
        kind: "SemStructLiteralFieldBorrowsLocal",
        field: field.name.text,
        name,
      },
      fieldValue.tokenId,
    );
  }
}

/**
 * The narrow "borrow outliving referent" check (spec 0006): a function's
 * trailing/return-position expression must not carry a fresh borrow of a
 * value grounded in this function's own frame. The two leaf shapes named in
 * the ticket - a bare `&local`, and a struct literal field initialized with
 * `&local` - are checked wherever they appear in return position, including
 * inside an `if`/`else` branch or a nested block's own trailing expression
 * (recursing via `checkEscapingReferenceInBranch`/`checkEscapingReferenceInBlock`).
 * This still does not trace through an intermediate alias binding (`let r =
 * &x; r`) - that remains general escape/alias analysis, out of scope here
 * (see the `it.fails` pinning it below).
 */
export function checkEscapingReference(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
): void {
  if (expr.kind === "ReferenceExpression") {
    checkEscapingReferenceExpression(ctx, expr);
    return;
  }
  if (expr.kind === "StructExpression") {
    checkEscapingStructExpression(ctx, expr);
    return;
  }
  if (expr.kind === "IfExpression") {
    checkEscapingReferenceInBlock(ctx, expr.thenBranch);
    if (isSome(expr.elseBranch)) {
      checkEscapingReferenceInBranch(ctx, expr.elseBranch.value);
    }
    return;
  }
  if (expr.kind === "Block") {
    checkEscapingReferenceInBlock(ctx, expr);
  }
}

function checkEscapingReferenceInBranch(
  ctx: AnalysisContext,
  branch: Semantics.IfExpression | Semantics.Block,
): void {
  if (branch.kind === "IfExpression") {
    checkEscapingReference(ctx, branch);
    return;
  }
  checkEscapingReferenceInBlock(ctx, branch);
}

function checkEscapingReferenceInBlock(
  ctx: AnalysisContext,
  block: Semantics.Block,
): void {
  if (isSome(block.trailingExpression)) {
    checkEscapingReference(ctx, block.trailingExpression.value);
  }
}
