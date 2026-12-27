import { bindingOrDefault, substituteGenericType } from "../substitute.js";
import { reconcileExpressionType } from "../reconcile.js";
import { describeType } from "../names.js";
import type {
  AnalysisContext,
  CallSiteDescription,
  DeclGenerics,
  GenericBindings,
} from "../model.js";
import {
  checkNegLiteralRange,
  checkPosLiteralRange,
  coerceToIntegerType,
  isUnsuffixedLiteralExpr,
} from "../literals.js";
import {
  coerceArrayLiteralArg,
  seedTurbofishBindingsFromArgs,
  specialArrayArg,
  unifyGenericParam,
} from "../infer.js";
import { emitError, getType, relatedSpanAt } from "../context.js";
import { isSome } from "../../option.js";
import { assertNever } from "../../assert.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

/** A struct field's declared type substituted against the concrete
 * instantiation it was actually accessed through (`Pair<i32>`'s field
 * `a: T` resolves to `i32`, not the struct's own bare declaration-identity
 * `T`) - `structDecl.generics`' positional order matches `structType`'s own
 * `typeArguments`, the same convention construction/coherence already
 * assume. */
export function substituteStructFieldType(
  fieldType: Semantics.Type,
  structDecl: Semantics.StructDecl,
  structType: Semantics.StructType,
  tokenId: number,
): Semantics.Type {
  if (structDecl.generics.length === 0) return fieldType;
  const bindings: GenericBindings = new Map();
  structDecl.generics.forEach((name, index) => {
    const arg = structType.typeArguments[index];
    if (arg !== undefined) bindings.set(name, { type: arg, tokenId });
  });
  return substituteGenericType(fieldType, bindings);
}

/** Each named field's own raw (unanalyzed) value expression, keyed by field
 * name - a shorthand field (`Foo { x }`, `field.value` is `none()`) has no
 * raw value expression of its own to re-check, so it's simply absent. Used
 * to re-analyze a field's value against its real substituted type once
 * that's known, rather than reconciling whatever it independently
 * defaulted to on its own first pass. */
export function rawNamedFieldValues(
  fields: readonly Parser.FieldInit[],
): ReadonlyMap<string, Parser.Expression> {
  const values = new Map<string, Parser.Expression>();
  for (const field of fields) {
    if (isSome(field.value)) values.set(field.name.text, field.value.value);
  }
  return values;
}

/** The non-generic path for a named field's own value: reconcile against the
 * declared type (coercing an unsuffixed-integer literal, range-checking it),
 * and report a mismatch if it still disagrees. */
export function reconcileOrdinaryNamedField(
  ctx: AnalysisContext,
  field: Semantics.FieldInit,
  declaredType: Semantics.Type,
  value: Semantics.Expression,
): Semantics.FieldInit {
  const { expr, mismatch } = reconcileExpressionType(
    ctx,
    value,
    declaredType,
    value.tokenId,
  );
  if (expr.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, expr, declaredType);
  }
  if (mismatch) {
    emitError(
      ctx,
      {
        kind: "SemStructFieldTypeMismatch",
        field: field.name.text,
        expected: describeType(declaredType),
        found: describeType(getType(expr)),
      },
      value.tokenId,
    );
  }
  return expr === value
    ? field
    : { ...field, value: expr, type: getType(expr) };
}

/** `analyzeStructNamedFields`'s own turbofish/default-then-unsolved-check
 * tail (its final `typeArguments` computation), extracted for a unit-bodied
 * struct - there are no fields to iterate for per-field inference, so
 * turbofish and declared defaults are the only two sources a unit
 * construction's own type arguments can come from.
 *
 * Currently unreachable from any valid program: a unit struct has zero
 * fields, so `checkUnusedGenericParams` (which does not count a
 * bound-only or default-only mention as "used" - see the "Generic
 * parameters, bounds, and where clauses" note in this package's CLAUDE.md)
 * always rejects a unit struct's own declared generic parameter as unused
 * before construction is ever analyzed. Kept in step with
 * `analyzeStructNamedFields`'s identical field-less tail anyway, so the
 * two don't silently diverge if that rejection is ever loosened. */
export function checkGenericUnitStructConstruction(
  ctx: AnalysisContext,
  tokenId: number,
  typeArgs: readonly Parser.Type[],
  structName: string,
  generics: DeclGenerics,
): readonly Semantics.Type[] {
  const bindings: GenericBindings = new Map();
  seedTurbofishBindingsFromArgs(
    ctx,
    tokenId,
    typeArgs,
    structName,
    generics,
    bindings,
  );
  return generics.params.map((paramName): Semantics.Type => {
    const binding = bindingOrDefault(
      paramName,
      generics.defaults,
      bindings,
      tokenId,
    );
    if (binding !== undefined) return binding.type;
    emitError(ctx, { kind: "SemCannotInferGenericParam", paramName }, tokenId);
    return { kind: "UnitType", tokenId };
  });
}

/** The callee of a call that analysis resolved as a construction or
 * associated call rather than a function value: its path is kept for
 * lowering, and `UnitType` stands in for the type no function value has. */
export function placeholderPathCallee(
  callee: Parser.PathExpression,
): Semantics.PathExpression {
  return {
    kind: "PathExpression",
    tokenId: callee.tokenId,
    path: callee.path,
    type: { kind: "UnitType", tokenId: callee.tokenId },
  };
}

/** The generic-parameter-position branch of `checkPositionalCallArgs`'s
 * per-argument loop, split out to stay under the branch-count ceiling a
 * plain literal coercion plus range-check plus conflict-report combination
 * would otherwise push the loop body past. */
export function checkGenericPositionalArg(
  ctx: AnalysisContext,
  site: CallSiteDescription,
  index: number,
  declaredType: Semantics.Type,
  arg: Semantics.Expression,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): Semantics.Expression {
  const substituted = substituteGenericType(declaredType, bindings);
  const specialArg = specialArrayArg(
    ctx,
    declaredType,
    arg,
    substituted,
    genericNames,
    bindings,
  );
  if (specialArg !== undefined) return specialArg;
  const arrayLiteralArg = coerceArrayLiteralArg(ctx, arg, substituted);
  // An unsuffixed literal has no fixed type of its own yet - coerce it
  // against whatever concrete type this generic parameter has already
  // resolved to (from an earlier argument, turbofish, or an expected return
  // type) before unifying, the same coercion `reconcileExpressionType`
  // applies for an ordinary (non-generic) declared type. A parameter not
  // yet bound to anything concrete leaves `coercedArg` untouched, so the
  // literal's own default type still seeds the binding.
  const coercedArg = isUnsuffixedLiteralExpr(arrayLiteralArg)
    ? coerceToIntegerType(arrayLiteralArg, substituted)
    : arrayLiteralArg;
  const coercedArgType = getType(coercedArg);
  const outcome = unifyGenericParam(
    declaredType,
    coercedArgType,
    coercedArg.tokenId,
    genericNames,
    bindings,
  );
  if (coercedArg.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, coercedArg, coercedArgType);
  } else if (
    coercedArg.kind === "UnaryExpression" &&
    coercedArg.operator === "Neg" &&
    coercedArg.operand.kind === "IntLiteral" &&
    !isSome(coercedArg.operand.suffix)
  ) {
    const rangeError = checkNegLiteralRange(coercedArg.operand, coercedArgType);
    if (isSome(rangeError)) {
      emitError(ctx, rangeError.value, coercedArg.tokenId);
    }
  }
  switch (outcome.kind) {
    case "Bound":
      break;
    case "Conflict": {
      // `substituted` is rendered here at the same depth as `declaredType`
      // itself (e.g. `&i32`, not the unwrapped `i32` a reference-hop binding
      // stores) so it's directly comparable to `found`, which is the
      // argument's own whole type. Reusing it (rather than substituting
      // again) is sound here specifically because `bindings` is never
      // mutated on the `Conflict` path `unifyGenericParam` just returned.
      emitError(
        ctx,
        {
          kind: "SemArgumentTypeMismatchConflict",
          argIndex: index + 1,
          calleeKind: site.kindLabel,
          calleeName: site.name,
          expected: describeType(substituted),
          found: describeType(coercedArgType),
        },
        coercedArg.tokenId,
        relatedSpanAt(ctx, outcome.previousTokenId, {
          kind: "LabelInferredAsHere",
          typeName: describeType(outcome.previous),
        }),
      );
      break;
    }
    case "Mismatch":
      // The declared shape itself doesn't match (e.g. `&T` against a
      // non-reference argument, or against a `&mut` when `&` is declared) -
      // a structural problem unrelated to what T resolves to, so `declaredType`
      // is rendered as-is (`&T`), not substituted - there is no concrete
      // type to substitute in, only the error-recovery placeholder
      // `unifyGenericParam` just bound to suppress a downstream cascade.
      emitError(
        ctx,
        {
          kind: "SemArgumentTypeMismatch",
          argIndex: index + 1,
          calleeKind: site.kindLabel,
          calleeName: site.name,
          expected: describeType(declaredType),
          found: describeType(coercedArgType),
        },
        coercedArg.tokenId,
      );
      break;
    default:
      assertNever(
        outcome,
        `Unexpected unify outcome: ${JSON.stringify(outcome)}`,
      );
  }
  return coercedArg;
}

/**
 * `checkGenericPositionalArg`'s named-field twin: the same unification,
 * coercion, and diagnostic shape, keyed by field name (`SemStructFieldTypeMismatch`/
 * `SemStructFieldTypeMismatchConflict`) instead of argument index. No
 * turbofish/expected-type seeding applies here - struct-literal syntax has
 * no `Path Generics?` tail to carry a turbofish, and `StructType`/`EnumType`
 * carry no argument-list identity to seed an expected type against (see
 * `checkGenericPositionalConstruction`'s own doc comment).
 */
export function checkGenericNamedField(
  ctx: AnalysisContext,
  fieldName: string,
  declaredType: Semantics.Type,
  value: Semantics.Expression,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): Semantics.Expression {
  const substituted = substituteGenericType(declaredType, bindings);
  const specialArg = specialArrayArg(
    ctx,
    declaredType,
    value,
    substituted,
    genericNames,
    bindings,
  );
  if (specialArg !== undefined) return specialArg;
  const arrayLiteralArg = coerceArrayLiteralArg(ctx, value, substituted);
  const coercedValue = isUnsuffixedLiteralExpr(arrayLiteralArg)
    ? coerceToIntegerType(arrayLiteralArg, substituted)
    : arrayLiteralArg;
  const coercedValueType = getType(coercedValue);
  const outcome = unifyGenericParam(
    declaredType,
    coercedValueType,
    coercedValue.tokenId,
    genericNames,
    bindings,
  );
  if (coercedValue.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, coercedValue, coercedValueType);
  } else if (
    coercedValue.kind === "UnaryExpression" &&
    coercedValue.operator === "Neg" &&
    coercedValue.operand.kind === "IntLiteral" &&
    !isSome(coercedValue.operand.suffix)
  ) {
    const rangeError = checkNegLiteralRange(
      coercedValue.operand,
      coercedValueType,
    );
    if (isSome(rangeError)) {
      emitError(ctx, rangeError.value, coercedValue.tokenId);
    }
  }
  switch (outcome.kind) {
    case "Bound":
      break;
    case "Conflict":
      emitError(
        ctx,
        {
          kind: "SemStructFieldTypeMismatchConflict",
          field: fieldName,
          expected: describeType(substituted),
          found: describeType(coercedValueType),
        },
        coercedValue.tokenId,
        relatedSpanAt(ctx, outcome.previousTokenId, {
          kind: "LabelInferredAsHere",
          typeName: describeType(outcome.previous),
        }),
      );
      break;
    case "Mismatch":
      emitError(
        ctx,
        {
          kind: "SemStructFieldTypeMismatch",
          field: fieldName,
          expected: describeType(declaredType),
          found: describeType(coercedValueType),
        },
        coercedValue.tokenId,
      );
      break;
    default:
      assertNever(
        outcome,
        `Unexpected unify outcome: ${JSON.stringify(outcome)}`,
      );
  }
  return coercedValue;
}
