import { validateSlice1Type } from "./types/validate.js";
import { isSelfType } from "./types/resolve.js";
import { isErrorRecoveryUnitValue, typesEqual } from "./type-equality.js";
import {
  bindingOrDefault,
  genericParamNameAt,
  involvesGenericParam,
  mentionsGenericParamAnywhere,
  singleHopNestedType,
  substituteGenericType,
  withTypeArguments,
} from "./substitute.js";
import { calleeName, describeType, isNominalType } from "./names.js";
import type {
  AnalysisContext,
  DeclGenerics,
  GenericBindings,
} from "./model.js";
import {
  checkCoercedLiteralRange,
  coerceToIntegerType,
  isUnsuffixedLiteralExpr,
} from "./literals.js";
import { emitError, relatedSpanAt } from "./context.js";
import { assert, assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/** Placeholder-binds every name in `names` not already in `bindings`, so a
 * downstream unsolved-variable check doesn't also fire for each one on top
 * of an arity error already reported for the whole call. Shared by
 * `checkPositionalCallArgs`'s argument-arity early-return and
 * `seedTurbofishBindings`'s turbofish-arity early-return - the two places a
 * call can fail before ever reaching the per-parameter binding loop. */
export function placeholderBindUnbound(
  bindings: GenericBindings,
  names: Iterable<string>,
  tokenId: number,
): void {
  for (const name of names) {
    if (bindings.has(name)) continue;
    bindings.set(name, {
      type: { kind: "UnitType", tokenId },
      tokenId,
      isErrorPlaceholder: true,
    });
  }
}

type UnifyOutcome =
  | { readonly kind: "Bound" }
  | {
      readonly kind: "Conflict";
      readonly previous: Semantics.Type;
      readonly previousTokenId: number;
    }
  | { readonly kind: "Mismatch" };

/** Online Robinson-style unification of one declared type against one
 * argument's actual type, binding a not-yet-seen generic parameter name
 * into `bindings` (recorded at `tokenId`, so a later conflict can point
 * back at where the binding came from) or checking a subsequent occurrence
 * against its existing binding. Only called once `involvesGenericParam` has
 * already confirmed `declaredType` is a real generic-parameter position, so
 * a `NamedType` reached here is always in `genericNames`. */
/** `unifyGenericParam`'s own base case: `declaredPath` is a bare generic
 * parameter name itself, so `actualType` either establishes its first
 * binding or must agree with an existing one. */
function unifyBareGenericParam(
  declaredPath: Semantics.Path,
  actualType: Semantics.Type,
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): UnifyOutcome {
  const name = declaredPath.segments[0];
  assert(
    name !== undefined && genericNames.has(name),
    "unifyGenericParam called on a non-generic NamedType",
  );
  const existing = bindings.get(name);
  if (existing === undefined || existing.isErrorPlaceholder) {
    bindings.set(name, { type: actualType, tokenId });
    return { kind: "Bound" };
  }
  return typesEqual(existing.type, actualType)
    ? { kind: "Bound" }
    : {
        kind: "Conflict",
        previous: existing.type,
        previousTokenId: existing.tokenId,
      };
}

export function unifyGenericParam(
  declaredType: Semantics.Type,
  actualType: Semantics.Type,
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): UnifyOutcome {
  if (declaredType.kind === "NamedType") {
    return unifyBareGenericParam(
      declaredType.path,
      actualType,
      tokenId,
      genericNames,
      bindings,
    );
  }
  if (
    declaredType.kind === "ReferenceType" &&
    actualType.kind === "ReferenceType" &&
    declaredType.mutable === actualType.mutable
  ) {
    return unifyGenericParam(
      declaredType.referent,
      actualType.referent,
      tokenId,
      genericNames,
      bindings,
    );
  }
  if (
    declaredType.kind === "ArrayType" &&
    actualType.kind === "ArrayType" &&
    declaredType.length === actualType.length
  ) {
    return unifyGenericParam(
      declaredType.elementType,
      actualType.elementType,
      tokenId,
      genericNames,
      bindings,
    );
  }
  if (
    isNominalType(declaredType) &&
    isNominalType(actualType) &&
    sameNominalIdentity(declaredType, actualType)
  ) {
    return unifyNominalTypeArguments(
      declaredType.typeArguments,
      actualType.typeArguments,
      tokenId,
      genericNames,
      bindings,
    );
  }
  bindMismatchedReferentPlaceholder(
    declaredType,
    tokenId,
    genericNames,
    bindings,
  );
  return { kind: "Mismatch" };
}

/** Whether two nominal types are the same declaration with the same
 * arity of type arguments - the shape `unifyGenericParam` needs before it
 * can unify their argument lists position by position. */
function sameNominalIdentity(
  a: Semantics.StructType | Semantics.EnumType,
  b: Semantics.StructType | Semantics.EnumType,
): boolean {
  return (
    a.kind === b.kind &&
    a.name === b.name &&
    a.typeArguments.length === b.typeArguments.length
  );
}

/** Unifies a nominal type's own type-argument list position by position -
 * a position that itself mentions a generic parameter recurses through
 * `unifyGenericParam` (binding it); a fully concrete position only needs a
 * plain equality check, never a binding attempt (`unifyGenericParam`
 * asserts its `NamedType` case is always a real generic parameter, which a
 * concrete position never is). Stops at the first non-`Bound` position,
 * matching `unifyGenericParam`'s own short-circuit shape. */
function unifyNominalTypeArguments(
  declaredArgs: readonly Semantics.Type[],
  actualArgs: readonly Semantics.Type[],
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): UnifyOutcome {
  for (let i = 0; i < declaredArgs.length; i++) {
    const declaredArg = declaredArgs[i];
    const actualArg = actualArgs[i];
    if (declaredArg === undefined || actualArg === undefined) continue;
    if (!involvesGenericParam(declaredArg, genericNames)) {
      if (!typesEqual(declaredArg, actualArg)) return { kind: "Mismatch" };
      continue;
    }
    const outcome = unifyGenericParam(
      declaredArg,
      actualArg,
      tokenId,
      genericNames,
      bindings,
    );
    if (outcome.kind !== "Bound") return outcome;
  }
  return { kind: "Bound" };
}

/** The declared shape itself doesn't match (wrong mutability, a mismatched
 * array length, or a differently-shaped actual type against a `&T`/`&mut T`/
 * `[T; N]` position), so the nested generic name is never actually reached
 * by `unifyGenericParam`'s own recursion. Bind it to an error-recovery
 * placeholder anyway (unless something valid already bound it - a real
 * prior occurrence should never be clobbered by a later structural
 * failure), so a downstream "cannot be inferred" check doesn't cascade a
 * second diagnostic on top of this one's own. */
function bindMismatchedReferentPlaceholder(
  declaredType: Semantics.Type,
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): void {
  const nested = singleHopNestedType(declaredType);
  if (nested?.kind !== "NamedType" || nested.path.segments.length !== 1) {
    return;
  }
  const name = nested.path.segments[0];
  if (name !== undefined && genericNames.has(name) && !bindings.has(name)) {
    bindings.set(name, {
      type: { kind: "UnitType", tokenId },
      tokenId,
      isErrorPlaceholder: true,
    });
  }
}

/** Placeholder-binds the generic parameter at `declaredType`'s own base
 * position (see `genericParamNameAt`) - covering the bare-name shape
 * `bindMismatchedReferentPlaceholder` can't (it only unwraps a nested
 * reference/array hop) - for an occurrence that supplies no real
 * unification information: a field entirely omitted from a construction, a
 * value carrying an already-diagnosed error-recovery type, or an argument
 * (positional or named-field) whose array literal has an ambiguous element.
 * So a downstream "cannot infer" check doesn't also fire on top of the
 * diagnostic already reported for the same root cause. */
export function placeholderBindUnresolvedGenericParam(
  declaredType: Semantics.Type,
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): void {
  const name = genericParamNameAt(declaredType, genericNames);
  if (name !== undefined && !bindings.has(name)) {
    bindings.set(name, {
      type: { kind: "UnitType", tokenId },
      tokenId,
      isErrorPlaceholder: true,
    });
  }
}

/** Seeds `bindings` from a call's own turbofish type-argument list, if any -
 * these take priority over argument-driven inference, so they must run
 * before it (a later disagreement from an ordinary argument is then
 * reported as the conflict, blaming the argument). An empty list (`::<>`)
 * means zero explicit arguments were supplied, so it's treated exactly like
 * an absent turbofish - full inference, not an arity error. A non-empty
 * list shorter than the callee's declared generic-parameter count is
 * accepted when every omitted trailing parameter has a declared default
 * (positional turbofish args always fill from the front, so a shorter list
 * always omits a trailing run, never a middle one) - those trailing
 * parameters are left unbound here, for `checkCallGenericBounds` /
 * `checkGenericPositionalConstruction`'s own default fallback to resolve.
 * Any other length mismatch is rejected outright. */
export function seedTurbofishBindings(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  genericParams: readonly string[],
  genericParamDefaults: ReadonlyMap<string, Semantics.Type>,
  bindings: GenericBindings,
): void {
  if (call.callee.kind !== "PathExpression") return;
  const typeArgs = call.callee.typeArguments;
  if (typeArgs.length === 0) return;
  const omittedTrailingParamsHaveDefaults =
    typeArgs.length < genericParams.length &&
    genericParams
      .slice(typeArgs.length)
      .every((name) => genericParamDefaults.has(name));
  if (
    typeArgs.length !== genericParams.length &&
    !omittedTrailingParamsHaveDefaults
  ) {
    emitError(
      ctx,
      {
        kind: "SemTurbofishArgCountMismatch",
        calleeName: calleeName(call),
        declared: genericParams.length,
        supplied: typeArgs.length,
      },
      call.tokenId,
    );
    placeholderBindUnbound(bindings, genericParams, call.tokenId);
    return;
  }
  genericParams.forEach((paramName, index) => {
    const argType = typeArgs[index];
    if (argType === undefined) return;
    bindings.set(paramName, {
      type: validateSlice1Type(ctx, argType, argType.tokenId),
      tokenId: argType.tokenId,
      // `Self` outside a trait/impl already reports its own diagnostic
      // (validateSlice1Type, above) and resolves to the UnitType
      // error-recovery placeholder - marked so a real argument later in
      // the same call isn't wrongly reported as conflicting with it.
      isErrorPlaceholder: isSelfType(argType),
    });
  });
}

/** `seedTurbofishBindings`'s twin for a construction with no
 * `Parser.CallExpression` to read `.callee.typeArguments` off of - the same
 * priority-over-field/expected-type-inference seeding, `::<>`-as-full-
 * inference, and partial-turbofish-with-defaults handling, for any other
 * node carrying its own bare `typeArguments` list: a `Foo::<T> { .. }` /
 * `Enum::Variant::<T> { .. }` struct literal, or a bare unit-variant path
 * (`Option::None::<T>`, parsed onto `Parser.PathExpression.typeArguments`). */
export function seedTurbofishBindingsFromArgs(
  ctx: AnalysisContext,
  tokenId: number,
  typeArgs: readonly Parser.Type[],
  calleeNameText: string,
  generics: DeclGenerics,
  bindings: GenericBindings,
): void {
  if (typeArgs.length === 0) return;
  const omittedTrailingParamsHaveDefaults =
    typeArgs.length < generics.params.length &&
    generics.params
      .slice(typeArgs.length)
      .every((name) => generics.defaults.has(name));
  if (
    typeArgs.length !== generics.params.length &&
    !omittedTrailingParamsHaveDefaults
  ) {
    emitError(
      ctx,
      {
        kind: "SemTurbofishArgCountMismatch",
        calleeName: calleeNameText,
        declared: generics.params.length,
        supplied: typeArgs.length,
      },
      tokenId,
    );
    placeholderBindUnbound(bindings, generics.params, tokenId);
    return;
  }
  generics.params.forEach((paramName, index) => {
    const argType = typeArgs[index];
    if (argType === undefined) return;
    bindings.set(paramName, {
      type: validateSlice1Type(ctx, argType, argType.tokenId),
      tokenId: argType.tokenId,
      isErrorPlaceholder: isSelfType(argType),
    });
  });
}

/** Substitutes `declaredType`'s own generic parameters with abstract
 * per-param `NamedType`s, then seeds `bindings` by unifying that against
 * `expectedType` - `checkGenericPositionalConstruction`'s own
 * turbofish-then-expected-type step, factored out to keep that function's
 * branch count under the complexity cap. Takes a bare `tokenId`/
 * `calleeNameText` rather than a `Parser.CallExpression` so a construction
 * with no real call node (a bare unit-variant path, `Option::None`) can
 * reuse it too. Returns whether a conflict was already reported, the same
 * signal `seedExpectedReturnType` itself returns. */
export function seedConstructionExpectedType(
  ctx: AnalysisContext,
  tokenId: number,
  calleeNameText: string,
  declaredType: Semantics.Type,
  expectedType: Semantics.Type,
  genericParams: readonly string[],
  bindings: GenericBindings,
): boolean {
  const abstractDeclaredType = withTypeArguments(
    declaredType,
    genericParams.map((name): Semantics.Type => ({
      kind: "NamedType",
      tokenId,
      path: { absolute: false, segments: [name] },
    })),
  );
  return seedExpectedReturnType(
    ctx,
    tokenId,
    calleeNameText,
    abstractDeclaredType,
    expectedType,
    new Set(genericParams),
    bindings,
  );
}

/** Resolves each declared generic parameter's final type argument from
 * `bindings`, falling back to its own default, or emits
 * `SemCannotInferGenericParam` and substitutes the error-recovery
 * `UnitType` placeholder for a parameter neither bound nor defaulted - so a
 * construction with no binding source at all for some parameter (no
 * argument, no turbofish, no outer expected type) is a real diagnostic
 * rather than a silently under-specified type. Shared by
 * `checkGenericPositionalConstruction` and `resolveUnitVariantPathType`
 * (the bare-path construction case, which has neither arguments nor
 * turbofish to seed from). */
export function resolveOrReportGenericTypeArguments(
  ctx: AnalysisContext,
  tokenId: number,
  generics: DeclGenerics,
  bindings: GenericBindings,
): readonly Semantics.Type[] {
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

/** Seeds `bindings` from a calling context's already-known expected type - a
 * `let` binding's own annotation, or the enclosing function's declared
 * return type - unifying it against the callee's declared return type. Runs
 * after turbofish and before argument-driven inference, so a disagreement
 * against an ordinary argument is still blamed at the argument; a
 * disagreement against turbofish itself (no argument involved at all) is
 * blamed here, at the call's own site, since there is no argument span to
 * point at instead.
 *
 * Returns whether a conflict was reported, so the caller can substitute
 * `expectedType` directly as the call's own final type instead of the
 * ordinary bindings-substituted one - the conflict is already fully
 * reported here, so the enclosing `let`/return reconciliation seeing a
 * type that still disagrees with `expectedType` would only double-report
 * the same problem under a different, more confusing message. */
export function seedExpectedReturnType(
  ctx: AnalysisContext,
  tokenId: number,
  calleeNameText: string,
  returnType: Semantics.Type,
  expectedType: Semantics.Type,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): boolean {
  if (!mentionsGenericParamAnywhere(returnType, genericNames)) return false;
  const outcome = unifyGenericParam(
    returnType,
    expectedType,
    tokenId,
    genericNames,
    bindings,
  );
  switch (outcome.kind) {
    case "Bound":
      return false;
    case "Conflict": {
      emitError(
        ctx,
        {
          kind: "SemCallReturnTypeMismatch",
          calleeName: calleeNameText,
          expected: describeType(substituteGenericType(returnType, bindings)),
          found: describeType(expectedType),
        },
        tokenId,
        relatedSpanAt(ctx, outcome.previousTokenId, {
          kind: "LabelInferredAsHere",
          typeName: describeType(outcome.previous),
        }),
      );
      return true;
    }
    case "Mismatch":
      // The declared return shape itself doesn't match the expected type
      // (e.g. `&T` against a non-reference annotation) - a structural
      // problem the existing post-hoc annotation/return-type check (run
      // separately by the caller) still catches, so no diagnostic needed
      // here beyond leaving the generic parameter unbound.
      return false;
    default:
      return assertNever(
        outcome,
        `Unexpected unify outcome: ${JSON.stringify(outcome)}`,
      );
  }
}

/** An empty array literal (`[]`) against a `[T; 0]` position carries no
 * element to infer `T` from - `analyzeArrayExpression` gives it the same
 * ambiguous `elementType: UnitType` placeholder `reconcileExpressionType`
 * already special-cases for an ordinary (non-generic) declared array type.
 * Unifying it would either wrongly bind `T` to `()` (an unsound inference
 * nothing actually observed) or wrongly conflict against an already-bound
 * `T` (`()` disagreeing with whatever `T` really is) - so this argument
 * contributes no binding either way, substituting whatever is already known
 * into its own type and leaving `T` for the ordinary "cannot infer" check to
 * catch if nothing else ever binds it. */
function ambiguousEmptyArrayArg(
  declaredType: Semantics.Type,
  arg: Semantics.Expression,
  substituted: Semantics.Type,
): Semantics.Expression | undefined {
  if (
    arg.kind !== "ArrayExpression" ||
    arg.elements.length !== 0 ||
    declaredType.kind !== "ArrayType" ||
    declaredType.length !== 0
  ) {
    return undefined;
  }
  return { ...arg, type: substituted };
}

/** An array literal whose element (list-form: any element; repeat-form: the
 * repeated value) already failed its own analysis carries the `UnitType`
 * error-recovery placeholder as that element's type, not a genuine unit
 * value - see `isAmbiguousUnitExpr`. Unifying the array's own type against
 * `T` would wrongly bind `T` to `()`, or wrongly conflict against an
 * already-bound `T`, cascading a second diagnostic off the element's own
 * already-reported error - the same cascade `checkPositionalCallArgs`'s own
 * top-level gate already avoids for a bare ambiguous argument, generalized
 * to one nested inside an array. Returns `arg` unchanged (contributing no
 * binding) when detected, `undefined` otherwise. */
function arrayArgWithAmbiguousElement(
  ctx: AnalysisContext,
  arg: Semantics.Expression,
): Semantics.Expression | undefined {
  const isAmbiguous = (element: Semantics.Expression): boolean =>
    isErrorRecoveryUnitValue(ctx, element);
  if (arg.kind === "ArrayExpression" && arg.elements.some(isAmbiguous)) {
    return arg;
  }
  if (arg.kind === "ArrayRepeatExpression" && isAmbiguous(arg.value)) {
    return arg;
  }
  return undefined;
}

/** Tries each array-argument special case in turn - an ambiguous
 * (error-recovery) element, then an ambiguous empty array - returning the
 * first match's replacement `arg`, or `undefined` if neither applies.
 * Combined into one call so `checkGenericPositionalArg` only needs a single
 * early-return branch for both.
 *
 * The two cases bind differently, deliberately: an ambiguous element's own
 * error is already fully reported, so `T` gets an error-placeholder binding
 * here (`placeholderBindUnresolvedGenericParam`, which covers a bare-name
 * declared type too, unlike `bindMismatchedReferentPlaceholder`) to stop a
 * downstream "cannot infer" check from cascading a second, unrelated
 * diagnostic when this array is `T`'s only occurrence. An empty array
 * genuinely carries no information at all - it contributes no binding, so a
 * later occurrence can still legitimately supply one. */
export function specialArrayArg(
  ctx: AnalysisContext,
  declaredType: Semantics.Type,
  arg: Semantics.Expression,
  substituted: Semantics.Type,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): Semantics.Expression | undefined {
  if (arrayArgWithAmbiguousElement(ctx, arg) !== undefined) {
    placeholderBindUnresolvedGenericParam(
      declaredType,
      arg.tokenId,
      genericNames,
      bindings,
    );
    return arg;
  }
  return ambiguousEmptyArrayArg(declaredType, arg, substituted);
}

/** The `ArrayExpression` (list-form) case of `coerceArrayLiteralArg` below:
 * each unsuffixed-integer element gets a chance to coerce against the
 * already-known element type. Returns `arg` unchanged when nothing was
 * actually coerced, so a still-unresolved parameter keeps seeding its
 * binding from the literal's own default type exactly as before. */
function coerceArrayExpressionArg(
  ctx: AnalysisContext,
  arg: Semantics.ArrayExpression,
  substituted: Semantics.ArrayType,
): Semantics.Expression {
  // A sibling that isn't an unsuffixed literal means `analyzeArrayExpression`
  // already anchored every element to a real, range-checked type - this
  // array's own type is already fully resolved. Coercing it again here
  // would either double-report that same range check, or worse, silently
  // paper over a genuine disagreement between the anchor's type and the
  // generic parameter's own resolved type instead of letting the ordinary
  // unification/conflict path below report the mismatch for real. An
  // all-unsuffixed array (no anchor) is untouched so far, so every element
  // still needs its first real coercion and range check here.
  if (arg.elements.some((element) => !isUnsuffixedLiteralExpr(element))) {
    return arg;
  }
  const elements = arg.elements.map((element) => {
    const coerced = coerceToIntegerType(element, substituted.elementType);
    checkCoercedLiteralRange(ctx, coerced);
    return coerced;
  });
  const changed = elements.some((element, i) => element !== arg.elements[i]);
  return changed
    ? {
        ...arg,
        elements,
        type: {
          kind: "ArrayType",
          elementType: substituted.elementType,
          length: elements.length,
        },
      }
    : arg;
}

/** The `ArrayRepeatExpression` (`[value; N]`) case of `coerceArrayLiteralArg`
 * below - the same coercion `coerceArrayExpressionArg` gives each list-form
 * element, applied to the single repeated value instead. */
function coerceArrayRepeatArg(
  ctx: AnalysisContext,
  arg: Semantics.ArrayRepeatExpression,
  substituted: Semantics.ArrayType,
): Semantics.Expression {
  if (!isUnsuffixedLiteralExpr(arg.value)) return arg;
  const value = coerceToIntegerType(arg.value, substituted.elementType);
  checkCoercedLiteralRange(ctx, value);
  return value === arg.value
    ? arg
    : {
        ...arg,
        value,
        type: {
          kind: "ArrayType",
          elementType: substituted.elementType,
          length: arg.count,
        },
      };
}

/** Mirrors `checkGenericPositionalArg`'s own scalar unsuffixed-literal
 * coercion, but for an array-typed argument (`[T; N]` position, list-form
 * or repeat-form): its own unsuffixed-integer content already defaulted to
 * `i32` during the argument's standalone analysis, before any generic
 * context was in view, so - unlike a bare scalar argument - it never gets a
 * second chance to coerce against an already-known concrete element type.
 * A non-array argument, or one whose declared position isn't an array,
 * passes through unchanged. */
export function coerceArrayLiteralArg(
  ctx: AnalysisContext,
  arg: Semantics.Expression,
  substituted: Semantics.Type,
): Semantics.Expression {
  if (substituted.kind !== "ArrayType") return arg;
  if (arg.kind === "ArrayExpression") {
    return coerceArrayExpressionArg(ctx, arg, substituted);
  }
  if (arg.kind === "ArrayRepeatExpression") {
    return coerceArrayRepeatArg(ctx, arg, substituted);
  }
  return arg;
}
