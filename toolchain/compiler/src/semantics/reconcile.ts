import {
  isAmbiguousUnitExpr,
  isIntegerType,
  typesEqual,
} from "./type-equality.js";
import { resolveTraitBound } from "./traits/solver.js";
import type { AnalysisContext } from "./model.js";
import {
  checkCoercedLiteralRange,
  checkNegLiteralRange,
  coerceToIntegerType,
  isUnsuffixedLiteralExpr,
} from "./literals.js";
import { emitError, getType } from "./context.js";
import { isSome } from "../option.js";
import type * as Semantics from "./ast.js";

/**
 * Whether `exprType`'s ref-ness can fill a position expecting `expectedType`
 * for a unsize coercion: both bare, both shared refs, both mutable refs, or
 * a mutable ref satisfying a shared one (a downgrade). A shared ref can't
 * satisfy a mutable one - the box would carry a plain-literal `value`, so an
 * `&mut self` dispatch through it would silently fail to write back to the
 * borrowed place.
 */
function refnessSatisfiesDynTarget(
  expectedType: Semantics.Type,
  exprType: Semantics.Type,
): boolean {
  if (
    (expectedType.kind === "ReferenceType") !==
    (exprType.kind === "ReferenceType")
  ) {
    return false;
  }
  return (
    expectedType.kind !== "ReferenceType" ||
    exprType.kind !== "ReferenceType" ||
    !expectedType.mutable ||
    exprType.mutable
  );
}

/**
 * If `expr` fills a position that expects `dyn Trait` (or `&dyn`/`&mut dyn`)
 * with a value whose concrete type - or bounded type parameter - implements
 * that trait, records the unsize coercion (`SemanticFacts.unsizeCoercions`)
 * and returns `expr` retyped as the `dyn` target. Ref-ness must agree on both
 * sides. `undefined` when no such coercion applies.
 *
 * `record` is `false` for a caller that discards the returned `.expr` and
 * whose position never reaches codegen (an `impl` associated const): the
 * coercion still suppresses the type-mismatch diagnostic, but recording it
 * would emit a `__witness_<Trait>_<Type>` const that nothing boxes against.
 */
function tryUnsizeCoercion(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
  expectedType: Semantics.Type,
  record: boolean,
): Semantics.Expression | undefined {
  const targetDyn = dynTypeOf(expectedType);
  if (targetDyn === undefined) return undefined;
  const exprType = expr.type;
  if (!refnessSatisfiesDynTarget(expectedType, exprType)) return undefined;
  const sourceType =
    exprType.kind === "ReferenceType" ? exprType.referent : exprType;
  if (sourceType.kind === "DynType") return undefined;
  const witness = resolveTraitBound(ctx, sourceType, targetDyn.traitId);
  if (!isSome(witness)) return undefined;
  if (record) {
    ctx.facts.unsizeCoercions.set(expr.tokenId, {
      witness: witness.value,
      sourceType,
    });
    if (witness.value.kind === "Impl" || witness.value.kind === "Composed") {
      ctx.facts.extraWitnesses.push(witness.value);
    }
  }
  return { ...expr, type: expectedType };
}

/** The `DynType` a type is, or is a single reference to (`dyn T` / `&dyn T` /
 * `&mut dyn T`); `undefined` otherwise. */
function dynTypeOf(type: Semantics.Type): Semantics.DynType | undefined {
  if (type.kind === "DynType") return type;
  if (type.kind === "ReferenceType" && type.referent.kind === "DynType") {
    return type.referent;
  }
  return undefined;
}

/**
 * Reconciles an analyzed expression against an `expectedType` context - a
 * `let` binding's explicit annotation, a function's declared return type, or
 * a struct field's declared type - applying Slice 1's unsuffixed-integer-
 * literal coercion (0010-primitive-types.md: an unconstrained literal adopts
 * the type its context expects) and negative-literal range checks before
 * falling back to a plain type-equality comparison.
 *
 * Callers are responsible for (a) emitting their own call-site-specific
 * message when `mismatch` is true, and (b) running {@link checkPosLiteralRange}
 * on the result if it is an `IntLiteral` - kept out of this helper so each
 * call site performs the positive-range check exactly once.
 *
 * Cascade guard: `mismatch` is always `false` when the resolved expression's
 * type is the `UnitType` error-recovery placeholder (see
 * {@link isAmbiguousUnitExpr}) - that failure already reported its own
 * diagnostic. A genuinely unit-typed result (e.g. a `print(...)` call) is
 * compared normally, not suppressed.
 */
// eslint-disable-next-line complexity -- Reconciliation checks several independent coercion cases in sequence
export function reconcileExpressionType(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
  expectedType: Semantics.Type,
  tokenId: number,
  recordUnsizeCoercion: boolean = true,
): { expr: Semantics.Expression; mismatch: boolean } {
  let result = expr;
  let suppressed = false;

  if (isUnsuffixedLiteralExpr(expr) && isIntegerType(expectedType)) {
    result = coerceToIntegerType(expr, expectedType);
    if (result.kind === "BinaryExpression") {
      // No single literal for the caller to range-check, unlike the bare case.
      checkCoercedLiteralRange(ctx, result);
    }
    suppressed = true;
  }

  // An empty array literal (`[]`) has no element to infer a type from -
  // `analyzeArrayExpression` gives it an ambiguous `elementType: UnitType`
  // placeholder that only resolves once an explicit `[T; 0]` annotation is
  // in view, mirroring the unsuffixed-literal coercion just above.
  if (
    expr.kind === "ArrayExpression" &&
    expr.elements.length === 0 &&
    expectedType.kind === "ArrayType" &&
    expectedType.length === 0
  ) {
    result = { ...expr, type: expectedType };
    suppressed = true;
  }

  if (
    result.kind === "UnaryExpression" &&
    result.operator === "Neg" &&
    result.operand.kind === "IntLiteral" &&
    !isSome(result.operand.suffix)
  ) {
    const rangeError = checkNegLiteralRange(result.operand, expectedType);
    if (isSome(rangeError)) {
      emitError(ctx, rangeError.value, tokenId);
      suppressed = true;
    }
  }

  if (!suppressed) {
    const unsized = tryUnsizeCoercion(
      ctx,
      result,
      expectedType,
      recordUnsizeCoercion,
    );
    if (unsized !== undefined) {
      result = unsized;
      suppressed = true;
    }
  }

  const resultType = getType(result);
  const mismatch =
    !suppressed &&
    (resultType.kind !== "UnitType" || !isAmbiguousUnitExpr(result)) &&
    !typesEqual(expectedType, resultType);

  return { expr: result, mismatch };
}
