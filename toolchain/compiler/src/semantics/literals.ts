import { isIntegerType } from "./type-equality.js";
import { NUMERIC_TYPE_NAME, intSuffixToPrimitive } from "./names.js";
import type { AnalysisContext } from "./model.js";
import { emitError } from "./context.js";
import { intLiteralValue } from "./const-eval.js";
import { type Option, isSome, none, some } from "../option.js";
import type { DiagnosticKind } from "../diagnostics/index.js";
import { assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/**
 * Builds the literal `Semantics.Expression` a const reference is inlined to
 * - a non-pub const has no runtime storage (spec 0008), so every reference
 * site becomes this literal directly rather than a `PathExpression`. Also
 * reused by `jsim.ts` for a `pub const`'s own exported JS value - unlike a
 * reference site, a `pub const` still needs one real runtime binding, since
 * a plain-JS (non-Hedge) consumer importing it has no inlining of its own.
 */
export function constValueToLiteralExpression(
  value: Semantics.ConstValue,
  type: Semantics.Type,
  tokenId: number,
): Semantics.Expression {
  switch (value.kind) {
    case "Int": {
      const negative = value.value < 0n;
      const literal: Semantics.IntLiteral = {
        kind: "IntLiteral",
        tokenId,
        value: (negative ? -value.value : value.value).toString(),
        base: 10,
        suffix: none(),
        type,
      };
      return negative
        ? {
            kind: "UnaryExpression",
            tokenId,
            operator: "Neg",
            operand: literal,
            type,
          }
        : literal;
    }
    case "Float": {
      const negative = value.value < 0 || Object.is(value.value, -0);
      const literal: Semantics.FloatLiteral = {
        kind: "FloatLiteral",
        tokenId,
        value: String(Math.abs(value.value)),
        suffix: none(),
        type,
      };
      return negative
        ? {
            kind: "UnaryExpression",
            tokenId,
            operator: "Neg",
            operand: literal,
            type,
          }
        : literal;
    }
    case "Bool":
      return { kind: "BoolLiteral", tokenId, value: value.value, type };
    case "Char":
      return { kind: "CharLiteral", tokenId, value: value.value, type };
    case "Str":
      return { kind: "StringLiteral", tokenId, value: value.value, type };
    default:
      return assertNever(
        value,
        `Unexpected const value: ${JSON.stringify(value)}`,
      );
  }
}

/** Placeholder for an `Expression` variant with no `Semantics` counterpart
 * yet - same "parser accepts it, semantics doesn't yet" pattern as
 * `analyzeEnumPlaceholder`, at expression rather than item
 * granularity. Reuses the zero-element `TupleExpression` shape, which is
 * already in {@link AMBIGUOUS_UNIT_EXPR_KINDS}'s error-recovery bucket, so no
 * new `Semantics.Expression` kind - and no new bucket entry - is needed. */
export function analyzeExpressionPlaceholder(
  ctx: AnalysisContext,
  tokenId: number,
  kind: DiagnosticKind,
): Semantics.Expression {
  emitError(ctx, kind, tokenId);
  return {
    kind: "TupleExpression",
    tokenId,
    elements: [],
    type: { kind: "UnitType", tokenId },
  };
}

export function analyzeStringLiteral(
  _ctx: AnalysisContext,
  stringLiteral: Parser.StringLiteral,
): Semantics.StringLiteral {
  return { ...stringLiteral, type: { kind: "PrimitiveStringType" } };
}

export function analyzeIntLiteral(
  ctx: AnalysisContext,
  intLiteral: Parser.IntLiteral,
  skipRangeCheck: boolean = false,
): Semantics.IntLiteral {
  const type: Semantics.PrimitiveType = isSome(intLiteral.suffix)
    ? intSuffixToPrimitive(intLiteral.suffix.value)
    : { kind: "PrimitiveI32Type" };
  const result = { ...intLiteral, type };
  if (!skipRangeCheck && isSome(intLiteral.suffix)) {
    checkPosLiteralRange(ctx, result, type);
  }
  return result;
}

export function analyzeFloatLiteral(
  _ctx: AnalysisContext,
  floatLiteral: Parser.FloatLiteral,
): Semantics.FloatLiteral {
  const type: Semantics.PrimitiveType =
    isSome(floatLiteral.suffix) && floatLiteral.suffix.value === "f32"
      ? { kind: "PrimitiveF32Type" }
      : { kind: "PrimitiveF64Type" };
  return { ...floatLiteral, type };
}

export function analyzeBoolLiteral(
  _ctx: AnalysisContext,
  boolLiteral: Parser.BoolLiteral,
): Semantics.BoolLiteral {
  return { ...boolLiteral, type: { kind: "PrimitiveBooleanType" } };
}

export function analyzeCharLiteral(
  _ctx: AnalysisContext,
  charLiteral: Parser.CharLiteral,
): Semantics.CharLiteral {
  return { ...charLiteral, type: { kind: "PrimitiveCharType" } };
}

export const INT_BOUNDS: ReadonlyMap<string, readonly [bigint, bigint]> =
  new Map([
    ["PrimitiveI8Type", [-0x80n, 0x7fn]],
    ["PrimitiveI16Type", [-0x8000n, 0x7fffn]],
    ["PrimitiveI32Type", [-0x8000_0000n, 0x7fff_ffffn]],
    ["PrimitiveI64Type", [-0x8000_0000_0000_0000n, 0x7fff_ffff_ffff_ffffn]],
    ["PrimitiveU8Type", [0n, 0xffn]],
    ["PrimitiveU16Type", [0n, 0xffffn]],
    ["PrimitiveU32Type", [0n, 0xffff_ffffn]],
    ["PrimitiveU64Type", [0n, 0xffff_ffff_ffff_ffffn]],
    ["PrimitiveUsizeType", [0n, 0xffff_ffffn]],
    ["PrimitiveIsizeType", [-0x8000_0000n, 0x7fff_ffffn]],
  ]);

const NEG_FLOAT_MAX: ReadonlyMap<string, number> = new Map([
  ["PrimitiveF32Type", 3.4028234663852886e38],
  ["PrimitiveF64Type", 1.7976931348623157e308],
]);

export function checkNegLiteralRange(
  operand: Semantics.Expression,
  annotationType: Semantics.Type,
): Option<DiagnosticKind> {
  const typeName = NUMERIC_TYPE_NAME.get(annotationType.kind);
  if (typeName === undefined) return none();

  if (operand.kind === "IntLiteral") {
    const val = -intLiteralValue(operand);
    const [min, max] = INT_BOUNDS.get(annotationType.kind) ?? [];
    if (min === undefined || max === undefined) {
      return some({ kind: "SemUnexpectedIntLiteralRangeCheck", typeName });
    }
    if (val > max || val < min) {
      return some({ kind: "SemLiteralOutOfRange", typeName });
    }
  } else if (operand.kind === "FloatLiteral") {
    const val = Number.parseFloat(operand.value);
    const max = NEG_FLOAT_MAX.get(annotationType.kind);
    if (max === undefined) {
      return some({ kind: "SemUnexpectedFloatLiteralRangeCheck", typeName });
    }
    if (val > max) {
      return some({ kind: "SemLiteralOutOfRange", typeName });
    }
  }
  return none();
}

export function checkPosLiteralRange(
  ctx: AnalysisContext,
  literal: Semantics.IntLiteral,
  type: Semantics.Type,
): void {
  const bounds = INT_BOUNDS.get(type.kind);
  if (bounds === undefined) return;
  const val = intLiteralValue(literal);
  const [, max] = bounds;
  if (val > max) {
    const name = NUMERIC_TYPE_NAME.get(type.kind) ?? type.kind;
    emitError(
      ctx,
      { kind: "SemLiteralOutOfRange", typeName: name },
      literal.tokenId,
    );
  }
}

/**
 * Binary operators whose result type is their operand type, so an expected
 * type flows down into both operands. Comparison and logical operators
 * produce `bool` regardless of what they are given, so an expected integer
 * type must never propagate through one.
 */
const TYPE_PRESERVING_BINARY_OPS: ReadonlySet<Parser.BinaryOperator> = new Set([
  "Add",
  "Sub",
  "Mul",
  "Div",
  "Rem",
  "Shl",
  "Shr",
  "BitAnd",
  "BitXor",
  "BitOr",
]);

/**
 * Whether an expected integer type can be pushed into `expr`. Recurses,
 * because coercing only the outermost node would leave the operands at the
 * default `i32` and fail the annotation check against them.
 */
export function isUnsuffixedLiteralExpr(expr: Semantics.Expression): boolean {
  if (expr.kind === "IntLiteral" && !isSome(expr.suffix)) return true;
  if (
    expr.kind === "UnaryExpression" &&
    expr.operator === "Neg" &&
    expr.operand.kind === "IntLiteral" &&
    !isSome(expr.operand.suffix)
  ) {
    return true;
  }
  return (
    expr.kind === "BinaryExpression" &&
    TYPE_PRESERVING_BINARY_OPS.has(expr.operator) &&
    isUnsuffixedLiteralExpr(expr.left) &&
    isUnsuffixedLiteralExpr(expr.right)
  );
}

export function coerceToIntegerType(
  expr: Semantics.Expression,
  targetType: Semantics.Type,
): Semantics.Expression {
  if (!isIntegerType(targetType)) return expr;
  if (expr.kind === "IntLiteral" && !isSome(expr.suffix)) {
    return { ...expr, type: targetType };
  }
  if (
    expr.kind === "UnaryExpression" &&
    expr.operator === "Neg" &&
    expr.operand.kind === "IntLiteral" &&
    !isSome(expr.operand.suffix)
  ) {
    return {
      ...expr,
      type: targetType,
      operand: { ...expr.operand, type: targetType },
    };
  }
  if (
    expr.kind === "BinaryExpression" &&
    TYPE_PRESERVING_BINARY_OPS.has(expr.operator) &&
    isUnsuffixedLiteralExpr(expr)
  ) {
    return {
      ...expr,
      type: targetType,
      left: coerceToIntegerType(expr.left, targetType),
      right: coerceToIntegerType(expr.right, targetType),
    };
  }
  return expr;
}

export function checkCoercedLiteralRange(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
): void {
  if (expr.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, expr, expr.type);
  } else if (
    expr.kind === "UnaryExpression" &&
    expr.operator === "Neg" &&
    expr.operand.kind === "IntLiteral"
  ) {
    const rangeError = checkNegLiteralRange(expr.operand, expr.type);
    if (isSome(rangeError)) {
      emitError(ctx, rangeError.value, expr.operand.tokenId);
    }
  } else if (expr.kind === "BinaryExpression") {
    checkCoercedLiteralRange(ctx, expr.left);
    checkCoercedLiteralRange(ctx, expr.right);
  }
}
