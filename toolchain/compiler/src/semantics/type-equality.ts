import type { AnalysisContext } from "./model.js";
import { assertNever } from "../assert.js";
import type * as Semantics from "./ast.js";

/**
 * Structural equality of two resolved types. A `NamedType` here is a
 * still-abstract generic parameter, compared by name. `FunctionType` is
 * compared by kind alone - its parameter and return types are not checked.
 * The final group is every payload-free primitive plus
 * `UnitType`: matching `kind` (already established by the guard) is the
 * whole comparison, and the exhaustive switch forces a new payload-bearing
 * `Type` variant to be classified here rather than silently landing in it.
 */
function typeArgumentsEqual(
  a: readonly Semantics.Type[],
  b: readonly Semantics.Type[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((arg, i) => {
    const other = b[i];
    return other !== undefined && typesEqual(arg, other);
  });
}

// eslint-disable-next-line complexity -- Routing function over the full Type union
export function typesEqual(a: Semantics.Type, b: Semantics.Type): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "StructType":
      return (
        b.kind === "StructType" &&
        a.name === b.name &&
        typeArgumentsEqual(a.typeArguments, b.typeArguments)
      );
    case "EnumType":
      return (
        b.kind === "EnumType" &&
        a.name === b.name &&
        typeArgumentsEqual(a.typeArguments, b.typeArguments)
      );
    case "NamedType":
      return (
        b.kind === "NamedType" &&
        a.path.segments.join("::") === b.path.segments.join("::")
      );
    case "ReferenceType":
      return (
        b.kind === "ReferenceType" &&
        a.mutable === b.mutable &&
        typesEqual(a.referent, b.referent)
      );
    case "ArrayType":
      return (
        b.kind === "ArrayType" &&
        a.length === b.length &&
        typesEqual(a.elementType, b.elementType)
      );
    case "Projection":
      return (
        b.kind === "Projection" &&
        a.traitName === b.traitName &&
        a.assocName === b.assocName &&
        typesEqual(a.selfType, b.selfType)
      );
    case "DynType":
      return b.kind === "DynType" && a.traitId === b.traitId;
    case "FunctionType":
    case "UnitType":
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveI64Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveU64Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
      return true;
    default:
      return assertNever(a, `Unexpected type: ${JSON.stringify(a)}`);
  }
}

export function isIntegerType(type: Semantics.Type): boolean {
  return (
    type.kind === "PrimitiveI8Type" ||
    type.kind === "PrimitiveI16Type" ||
    type.kind === "PrimitiveI32Type" ||
    type.kind === "PrimitiveI64Type" ||
    type.kind === "PrimitiveIsizeType" ||
    type.kind === "PrimitiveU8Type" ||
    type.kind === "PrimitiveU16Type" ||
    type.kind === "PrimitiveU32Type" ||
    type.kind === "PrimitiveU64Type" ||
    type.kind === "PrimitiveUsizeType"
  );
}

/**
 * Kinds whose `UnitType` result can only be the error-recovery placeholder
 * for a failed sub-analysis (unresolved name/field/struct, or a Slice-1
 * not-yet-implemented construct), or a type inherited/propagated from such
 * a placeholder (`BinaryExpression`/`UnaryExpression`, which never compute
 * `UnitType` themselves - only ever pass one through from an operand) -
 * never a genuine unit value. A `UnitType` from one of these suppresses a
 * redundant diagnostic, since the failure already reported its own error
 * (or, for not-yet-implemented constructs, isn't a reliable type signal
 * yet). A `UnitType` from anything else (`CallExpression`, `Block`,
 * `AssignExpression`, `CompoundAssignExpression`, `IfExpression`, ...) is
 * genuine and must be compared normally.
 */
const AMBIGUOUS_UNIT_EXPR_KINDS: ReadonlySet<Semantics.ExpressionKind> =
  new Set([
    "PathExpression",
    "FieldAccessExpression",
    "StructExpression",
    "MethodCallExpression",
    "IndexExpression",
    "BinaryExpression",
    "UnaryExpression",
    "TupleExpression",
    "RangeExpression",
    "ReferenceExpression",
    "DereferenceExpression",
    "ArrayRepeatExpression",
  ]);

export function isAmbiguousUnitExpr(expr: Semantics.Expression): boolean {
  return AMBIGUOUS_UNIT_EXPR_KINDS.has(expr.kind);
}

/** Whether `expr` is a real, source-parsed `()` literal - a genuine unit
 * value - rather than the zero-element `TupleExpression` shape
 * `analyzeExpressionPlaceholder` reuses as an error-recovery substitute for
 * an unsupported construct. Both share the same kind, element count, and
 * `UnitType`, so the only distinguishing signal is the node's own token: a
 * parsed `()` always starts at a real `lparen`, while a synthesized
 * placeholder's `tokenId` points at whatever construct it stands in for. */
function isGenuineUnitLiteral(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
): boolean {
  return (
    expr.kind === "TupleExpression" &&
    expr.elements.length === 0 &&
    ctx.tokens[expr.tokenId]?.kind === "lparen"
  );
}

/** Whether `expr`'s `UnitType` is the error-recovery placeholder rather than
 * a genuine unit value, for deciding whether to unify against it or
 * placeholder-bind past it - `isAmbiguousUnitExpr` alone over-classifies a
 * genuine `()` literal as error-recovery too, since it can't tell it apart
 * from a same-shaped synthesized recovery tuple (see `isGenuineUnitLiteral`). */
export function isErrorRecoveryUnitValue(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
): boolean {
  return (
    expr.type.kind === "UnitType" &&
    isAmbiguousUnitExpr(expr) &&
    !isGenuineUnitLiteral(ctx, expr)
  );
}
