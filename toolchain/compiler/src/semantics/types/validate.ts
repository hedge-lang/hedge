import { findModuleItem, modulePathFailure } from "../module-paths.js";
import { mentionsErrorType } from "../type-equality.js";
import {
  bareGenericArrayElementName,
  emitUnresolvedAssociatedType,
  materializeTrailingGenericDefaults,
  mergedGenericScope,
  resolveAbstractProjection,
  resolveBoundNames,
  resolveDeclaredGenericParam,
  resolveSlice1Type,
  toMethodReceiver,
} from "./resolve.js";
import { resolveAssociatedTypeViaSupertrait } from "../traits/solver.js";
import { fillSignatureLifetimes } from "../lifetimes.js";
import { withLifetimeArguments, withTypeArguments } from "../substitute.js";
import {
  ALREADY_REPORTED,
  bareTypeName,
  describeType,
  namedTypeToPrimitive,
} from "../names.js";
import type {
  AnalysisContext,
  ConstEntry,
  SelfArgMethod,
  SelfContext,
  ScopeFrame,
} from "../model.js";
import { INT_BOUNDS, constValueToLiteralExpression } from "../literals.js";
import {
  currentSelfContext,
  declaredGenericParamBounds,
  emitError,
  frameIndexOf,
  genericParamBoundNames,
  genericParamNames,
  isDeclaredGenericParam,
  lookupEnum,
  lookupStruct,
  lookupStructOrEnumType,
  lookupTrait,
  popGenericParams,
  pushGenericParams,
  resolve,
  withinFunction,
  withinModule,
} from "../context.js";
import {
  type ConstFoldOutcome,
  type FoldWidth,
  foldConstExpression,
} from "../const-eval.js";
import {
  type Option,
  isSome,
  mapSome,
  none,
  some,
  unwrapSomeOr,
} from "../../option.js";
import type { DiagnosticKind } from "../../diagnostics/index.js";
import { assert, assertNever } from "../../assert.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

/** Rejects a trait reference (a generic bound, an impl's own trait-ref)
 * whose own type-argument count doesn't fit the trait's declared
 * parameters, accounting for any trailing ones with a default
 * (`trait Shl<Rhs = Self>` accepts 0 or 1 arguments, not just 1) -
 * `resolveBoundNames`'s own per-argument resolution validates each
 * argument's own type but never checks the count against what the trait
 * actually declares, so `Convert<i32, str>` against `trait Convert<U>`
 * would otherwise persist silently. */
export function checkTraitArgCount(
  ctx: AnalysisContext,
  traitId: string,
  bareName: string,
  supplied: number,
  tokenId: number,
): void {
  const trait = ctx.traitRegistry.get(traitId);
  if (trait === undefined) return;
  const declared = trait.genericParams.length;
  const required = trait.genericParams.filter(
    (name) => !trait.genericParamDefaults.has(name),
  ).length;
  if (supplied > declared || supplied < required) {
    emitError(
      ctx,
      { kind: "SemTraitArgCountMismatch", name: bareName, declared, supplied },
      tokenId,
    );
  }
}

/** Rejects any trait bound naming a trait that isn't declared, or whose own
 * type-argument count doesn't fit the trait's declared parameters (see
 * `checkTraitArgCount`) - a sibling of `traitBoundRefs`, which only
 * extracts names and never checks them. Callers run this once
 * `ctx.traitRegistry` is known to be fully populated for whatever it's
 * checking against (immediately for a bound list that can't forward-
 * reference anything still being registered, or after a dedicated first
 * pass when it can, as trait supertraits do) - exactly once per
 * declaration, so this is the only place a bound's own existence/arity
 * gets checked, not every place a bound gets resolved
 * (`resolveBoundNames` runs repeatedly, for different purposes, and must
 * never also emit here). `resolveTraitName` defaults to live-frame
 * `lookupTrait`; a prepass caller with no live scope yet
 * (`registerTraits`'s own supertrait pass, `registerOneImpl`'s own bound
 * validation) passes a `StructuralScope`-based resolver instead.
 * Deliberately *not* a bare scan of every registered trait's own key
 * regardless of nesting - that would wrongly accept a name only an
 * unrelated, inaccessible nested trait happens to share, passing
 * validation for a reference that would then fail to resolve for real. */
export function validateTraitBoundNames(
  ctx: AnalysisContext,
  bounds: readonly Parser.TraitBound[],
  resolveTraitName: (name: string) => string = (n) => lookupTrait(ctx, n) ?? n,
): void {
  for (const bound of bounds) {
    if (bound.kind !== "PathTraitBound") continue;
    const name = bound.path.segments.at(-1) ?? "";
    const resolvedName = resolveTraitName(name);
    if (ctx.traitRegistry.has(resolvedName)) {
      checkTraitArgCount(
        ctx,
        resolvedName,
        name,
        bound.typeArguments.length,
        bound.tokenId,
      );
      for (const arg of bound.typeArguments) {
        validateSlice1Type(ctx, arg, arg.tokenId);
      }
      continue;
    }
    emitError(ctx, { kind: "SemCannotFindTrait", name }, bound.tokenId);
  }
}

/** Validates every trait bound named across `generics`' own inline bounds
 * and `whereClause`'s predicates - the same two sources
 * `genericParamBoundNames` merges names from, checked here instead of
 * silently trusted. `ctx.traitRegistry` must already be fully populated
 * when this runs. */
export function validateGenericParamBounds(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause>,
  resolveTraitName?: (name: string) => string,
): void {
  for (const param of generics) {
    if (param.kind !== "TypeParam") continue;
    validateTraitBoundNames(ctx, param.bounds, resolveTraitName);
  }
  for (const predicate of isSome(whereClause)
    ? whereClause.value.predicates
    : []) {
    validateTraitBoundNames(ctx, predicate.bounds, resolveTraitName);
  }
}

/** Validates each declared generic parameter's own default type name, the
 * same way `validateGenericParamBounds` validates bound names - called
 * wherever that is (fn signatures, impls), not for struct/enum generics,
 * which don't validate bound names either. The resolved value itself still
 * comes from `resolveGenericParamDefaults`'s silent resolver; this call
 * exists purely for the diagnostic side effect. */
export function validateGenericParamDefaults(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
): void {
  for (const param of generics) {
    if (param.kind !== "TypeParam" || !isSome(param.default)) continue;
    validateSlice1Type(ctx, param.default.value, param.default.value.tokenId);
  }
}

/** An index is a `usize`, so a longer array could not be indexed by the type
 * that describes its own length. Derived from `usize`'s own bounds rather
 * than restating a literal, so the two cannot drift apart. */
function maxArrayLength(): bigint {
  const usizeMax = INT_BOUNDS.get("PrimitiveUsizeType")?.[1];
  assert(usizeMax !== undefined, "usize has no declared bounds");
  return usizeMax;
}

/**
 * Const-folds an array type's length, or an array-repeat expression's
 * count, to a resolved `number` - `none()` if it isn't a compile-time
 * integer constant (after emitting the appropriate diagnostic; a
 * dependency-already-failed `AlreadyDiagnosed` outcome emits nothing new,
 * matching `resolveConstDecl`'s own cascade suppression). Folds unbounded
 * (no wrap) rather than at any fixed width - an array length has no
 * runtime width of its own, and wrapping an oversized value would turn it
 * into a deceptively "valid" small one instead of rejecting it. This
 * function range-checks the exact unwrapped result itself, before
 * `Number(bigint)` has a chance to silently produce `Infinity` or an
 * imprecise value - which would otherwise surface far from the mistake, as
 * a confusing runtime `RangeError` from `new Array(Infinity)` in the
 * *compiled* program rather than here.
 */
export function foldArrayLength(
  ctx: AnalysisContext,
  length: Parser.Expression,
): Option<number> {
  const outcome = foldConstExpression(
    length,
    some({ kind: "unbounded" }),
    (path, tokenId) => resolveConstRef(ctx, path, tokenId),
  );
  switch (outcome.kind) {
    case "NotFoldable":
      emitError(ctx, { kind: "SemArrayLengthNotConstExpr" }, outcome.tokenId);
      return none();
    case "UnreachedPath":
      emitError(ctx, outcome.reason, outcome.tokenId);
      return none();
    case "Undeclared":
      emitError(
        ctx,
        { kind: "SemCannotFindName", name: outcome.name },
        outcome.tokenId,
      );
      return none();
    case "DivideByZero":
      emitError(ctx, { kind: "SemConstDivideByZero" }, outcome.tokenId);
      return none();
    case "InvalidShift":
      emitError(ctx, { kind: "SemConstShiftOutOfRange" }, outcome.tokenId);
      return none();
    case "AlreadyDiagnosed":
      return none();
    case "Ok":
      break;
    default:
      assertNever(
        outcome,
        `Unexpected fold outcome: ${JSON.stringify(outcome)}`,
      );
  }
  if (outcome.value.kind !== "Int") {
    emitError(ctx, { kind: "SemArrayLengthNotInteger" }, length.tokenId);
    return none();
  }
  if (outcome.value.value < 0n) {
    emitError(ctx, { kind: "SemArrayLengthNegative" }, length.tokenId);
    return none();
  }
  const usizeMax = maxArrayLength();
  if (outcome.value.value > usizeMax) {
    emitError(
      ctx,
      {
        kind: "SemArrayLengthExceedsMax",
        value: String(outcome.value.value),
        max: String(usizeMax),
      },
      length.tokenId,
    );
    return none();
  }
  return some(Number(outcome.value.value));
}

/** `Self::assocName` when `self` is a concrete impl - direct hit on this
 * impl's own definitions, else a supertrait's own separate impl (see
 * `resolveAssociatedTypeViaSupertrait`), else the "not found" error. Split
 * out of `validateProjectionType` purely to keep that function's own
 * branching under the complexity cap - no shared behavior with anything
 * else. */
function validateSelfProjectionInImpl(
  ctx: AnalysisContext,
  self: SelfContext & { kind: "Impl" },
  assocName: string,
  tokenId: number,
): Semantics.Type {
  const resolved =
    self.associatedTypes.get(assocName) ??
    (isSome(self.traitName)
      ? resolveAssociatedTypeViaSupertrait(
          ctx,
          self.traitName.value,
          self.targetType,
          assocName,
        )
      : undefined);
  return (
    resolved ??
    emitUnresolvedAssociatedType(ctx, tokenId, {
      kind: "SemAssocTypeNotFoundOnType",
      assocName,
      typeName: describeType(self.targetType),
    })
  );
}

function emitUnsupportedQualifiedPath(
  ctx: AnalysisContext,
  tokenId: number,
): Semantics.Type {
  return emitError(ctx, { kind: "SemQualifiedTypePathsUnsupported" }, tokenId);
}

/** `Self::assocName`, resolved against whichever trait or impl body is open
 * (`HEDGE-NAME-006` when none is). An impl that concretely defines the
 * associated type substitutes straight to it (`validateSelfProjectionInImpl`);
 * an abstract trait `Self` goes through the same trait-set search
 * `paramName::assocName` does. */
function validateSelfProjection(
  ctx: AnalysisContext,
  assocName: string,
  tokenId: number,
): Semantics.Type {
  const self = currentSelfContext(ctx);
  if (self === undefined) {
    return emitError(ctx, { kind: "SemSelfOutsideTraitOrImpl" }, tokenId);
  }
  if (self.kind === "Impl") {
    return validateSelfProjectionInImpl(ctx, self, assocName, tokenId);
  }
  return resolveAbstractProjection(ctx, {
    seedTraitNames: [self.traitName],
    projectionBaseName: "Self",
    assocName,
    tokenId,
    notFoundKind: {
      kind: "SemAssocTypeNotFoundOnTrait",
      assocName,
      trait: bareTypeName(self.traitName),
    },
  });
}

/** `Self::assocName` or `paramName::assocName` - a projection. Only ever
 * reached from `validateNamedType` for a real 2-segment path. A base that is
 * neither `Self` nor a bound generic parameter falls through to the same
 * "unsupported qualified path" diagnostic a concrete `Foo::Bar` gets. */
function validateProjectionType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  tokenId: number,
): Semantics.Type {
  const baseName = type.path.segments[0];
  const assocName = type.path.segments[1];
  assert(
    baseName !== undefined && assocName !== undefined,
    "Projection path missing a segment",
  );

  if (baseName === "Self") {
    return validateSelfProjection(ctx, assocName, tokenId);
  }

  const bounds = isDeclaredGenericParam(ctx, baseName)
    ? declaredGenericParamBounds(ctx, baseName)
    : [];
  if (bounds.length === 0) {
    return emitUnsupportedQualifiedPath(ctx, tokenId);
  }
  return resolveAbstractProjection(ctx, {
    seedTraitNames: bounds,
    projectionBaseName: baseName,
    assocName,
    tokenId,
    notFoundKind: {
      kind: "SemAssocTypeNotFoundAmongBounds",
      assocName,
      baseName,
    },
  });
}

/** Resolves each of a struct/enum reference's own type arguments, emitting
 * their diagnostics and returning the resolved list so the caller can
 * attach it to the returned `StructType`/`EnumType`'s own `typeArguments`. */
function validateTypeArguments(
  ctx: AnalysisContext,
  typeArguments: readonly Parser.Type[],
): readonly Semantics.Type[] {
  return typeArguments.map((arg) => validateSlice1Type(ctx, arg, arg.tokenId));
}

/** Rejects a nominal type reference (`Wrapper<i32, str>`) whose own
 * type-argument count doesn't fit the struct/enum's declared parameters,
 * accounting for any trailing ones with a default - mirrors
 * `checkTraitArgCount`'s identical need for a trait reference. */
function checkNominalArgCount(
  ctx: AnalysisContext,
  name: string,
  supplied: number,
  tokenId: number,
): void {
  const decl = lookupStruct(ctx, name) ?? lookupEnum(ctx, name);
  if (decl === undefined) return;
  const declared = decl.generics.length;
  const required = decl.generics.filter(
    (paramName) => !decl.genericParamDefaults.has(paramName),
  ).length;
  if (supplied > declared || supplied < required) {
    emitError(
      ctx,
      { kind: "SemTypeArgCountMismatch", name, declared, supplied },
      tokenId,
    );
  }
}

/** How many lifetime parameters the type at `segments` declares; `none` if it
 * is unknown, so that it is only reported as missing. */
function declaredLifetimeCount(
  ctx: AnalysisContext,
  segments: readonly string[],
): Option<number> {
  const [name] = segments;
  if (segments.length !== 1 || name === undefined) return some(0);
  if (isDeclaredGenericParam(ctx, name) || isSome(namedTypeToPrimitive(name))) {
    return some(0);
  }
  const type = lookupStructOrEnumType(ctx, name);
  return type === undefined ? none() : some(lifetimeCount(type));
}

function lifetimeCount(type: Semantics.Type): number {
  return type.kind === "StructType" || type.kind === "EnumType"
    ? type.lifetimeArguments.length
    : 0;
}

/** `Self` already names the implementing type with its lifetimes. Outside a
 * trait or impl it means nothing, which is reported on its own. */
function rejectSelfLifetimeArguments(
  ctx: AnalysisContext,
  tokenId: number,
): void {
  if (currentSelfContext(ctx) === undefined) return;
  emitError(ctx, { kind: "SemSelfTakesNoLifetimeArguments" }, tokenId);
}

function checkLifetimeArgCount(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  tokenId: number,
): void {
  const supplied = type.lifetimeArguments.length;
  if (supplied === 0) return;
  if (type.path.segments.join("::") === "Self") {
    rejectSelfLifetimeArguments(ctx, tokenId);
    return;
  }
  const declared = declaredLifetimeCount(ctx, type.path.segments);
  if (isSome(declared) && declared.value !== supplied) {
    emitError(
      ctx,
      {
        kind: "SemLifetimeArgCountMismatch",
        name: type.path.segments.join("::"),
        declared: declared.value,
        supplied,
      },
      tokenId,
    );
  }
}

function validateNamedType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  tokenId: number,
): Semantics.Type {
  checkLifetimeArgCount(ctx, type, tokenId);
  if (type.path.segments.length === 2) {
    return validateProjectionType(ctx, type, tokenId);
  }
  if (type.path.segments.length !== 1) {
    return emitError(
      ctx,
      { kind: "SemQualifiedTypePathsUnsupported" },
      tokenId,
    );
  }
  const name = type.path.segments[0];
  assert(name !== undefined, "Name segment missing");
  if (name === "Self") {
    const self = currentSelfContext(ctx);
    if (self === undefined) {
      return emitError(ctx, { kind: "SemSelfOutsideTraitOrImpl" }, tokenId);
    }
    return self.kind === "Impl"
      ? self.targetType
      : {
          kind: "NamedType",
          tokenId,
          path: { absolute: false, segments: ["Self"] },
        };
  }
  if (isDeclaredGenericParam(ctx, name)) {
    if (type.typeArguments.length > 0) {
      return emitError(
        ctx,
        { kind: "SemGenericTypeParamNoArguments", name },
        tokenId,
      );
    }
    return resolveDeclaredGenericParam(ctx, name, tokenId, type.path);
  }
  const prim = namedTypeToPrimitive(name);
  if (isSome(prim)) {
    return prim.value;
  }
  const resolved = lookupStructOrEnumType(ctx, name);
  if (resolved !== undefined) {
    checkNominalArgCount(ctx, name, type.typeArguments.length, tokenId);
    const suppliedTypeArguments = validateTypeArguments(
      ctx,
      type.typeArguments,
    );
    const decl = lookupStruct(ctx, name) ?? lookupEnum(ctx, name);
    const typeArguments =
      decl === undefined
        ? suppliedTypeArguments
        : materializeTrailingGenericDefaults(
            decl,
            suppliedTypeArguments,
            tokenId,
          );
    return withLifetimeArguments(
      withTypeArguments(resolved, typeArguments),
      type.lifetimeArguments,
    );
  }
  return emitError(ctx, { kind: "SemCannotFindType", name }, tokenId);
}

/**
 * `validateSlice1Type`'s own `ReferenceType` case for a referent that's
 * itself an `ArrayType` - split out so the array's length can be folded
 * exactly once. Folding it here first (rather than deferring to a plain
 * recursive call into the `ArrayType` case) means a malformed length
 * (undeclared name, non-constant expression) gets its own specific
 * diagnostic even when the element is also the deliberately-unsupported
 * generic-behind-reference shape - reporting the combined-shape rejection
 * on top would both be a real cascade and hide the array's own genuine
 * problem behind an unrelated one.
 */
function validateReferenceToArrayType(
  ctx: AnalysisContext,
  type: Parser.ReferenceType,
  arrayReferent: Parser.ArrayType,
  tokenId: number,
): Semantics.Type {
  const genericElementName = bareGenericArrayElementName(
    ctx,
    arrayReferent.elementType,
  );
  if (isSome(genericElementName)) {
    // The length is folded before this rejection, deliberately - a
    // malformed length gets its own specific diagnostic, and the
    // behind-reference rejection isn't added on top of it once that's
    // already reported. A non-generic element (below) skips this ordering
    // entirely and validates unconditionally, matching plain array
    // validation.
    if (!isSome(foldArrayLength(ctx, arrayReferent.length))) {
      return ALREADY_REPORTED;
    }
    return emitError(
      ctx,
      {
        kind: "SemGenericArrayElementBehindReference",
        name: genericElementName.value,
      },
      tokenId,
    );
  }
  const elementType = validateSlice1Type(
    ctx,
    arrayReferent.elementType,
    arrayReferent.elementType.tokenId,
  );
  const length = foldArrayLength(ctx, arrayReferent.length);
  return isSome(length)
    ? {
        kind: "ReferenceType",
        tokenId,
        mutable: type.mutable,
        lifetime: mapSome(type.lifetime, (lifetime) => lifetime.name),
        referent: { kind: "ArrayType", elementType, length: length.value },
      }
    : ALREADY_REPORTED;
}

export function validateSlice1Type(
  ctx: AnalysisContext,
  type: Parser.Type,
  tokenId: number,
): Semantics.Type {
  switch (type.kind) {
    case "NamedType":
      return validateNamedType(ctx, type, tokenId);
    case "UnitType":
      return type;
    case "ReferenceType": {
      if (type.referent.kind === "ArrayType") {
        return validateReferenceToArrayType(ctx, type, type.referent, tokenId);
      }
      return {
        kind: "ReferenceType",
        tokenId,
        mutable: type.mutable,
        lifetime: mapSome(type.lifetime, (lifetime) => lifetime.name),
        referent: validateSlice1Type(ctx, type.referent, type.referent.tokenId),
      };
    }
    case "ArrayType": {
      const elementType = validateSlice1Type(
        ctx,
        type.elementType,
        type.elementType.tokenId,
      );
      const length = foldArrayLength(ctx, type.length);
      return isSome(length)
        ? { kind: "ArrayType", elementType, length: length.value }
        : ALREADY_REPORTED;
    }
    case "DynType":
      return validateDynType(ctx, type, tokenId);
    default:
      assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function validateDynType(
  ctx: AnalysisContext,
  type: Parser.DynType,
  tokenId: number,
): Semantics.Type {
  const bareName = type.bound.path.segments.at(-1) ?? "";
  const traitId = lookupTrait(ctx, bareName);
  const registered =
    traitId === undefined ? undefined : ctx.traitRegistry.get(traitId);
  if (registered === undefined || traitId === undefined) {
    const namesSomethingElse =
      isSome(namedTypeToPrimitive(bareName)) ||
      lookupStructOrEnumType(ctx, bareName) !== undefined;
    return emitError(
      ctx,
      namesSomethingElse
        ? { kind: "SemNameIsNotATrait", name: bareName }
        : { kind: "SemCannotFindTrait", name: bareName },
      tokenId,
    );
  }
  if (isSome(registered.notObjectSafe)) {
    return emitError(
      ctx,
      notObjectSafeKind(bareName, registered.notObjectSafe.value),
      tokenId,
    );
  }
  return { kind: "DynType", tokenId, traitId };
}

function notObjectSafeKind(
  traitName: string,
  offender: SelfArgMethod,
): DiagnosticKind {
  const method =
    offender.declaringTrait === traitName
      ? `method \`${offender.methodName}\``
      : `supertrait \`${offender.declaringTrait}\`'s method \`${offender.methodName}\``;
  return { kind: "SemTraitNotObjectSafe", trait: traitName, offender: method };
}

/** Maps a resolved declared type to the width const-folding wraps/rounds at; `none()` for a non-numeric type. */
// eslint-disable-next-line complexity -- This is a routing function
export function foldWidthOf(type: Semantics.Type): Option<FoldWidth> {
  switch (type.kind) {
    case "PrimitiveI8Type":
      return some({ kind: "signed", bits: 8 });
    case "PrimitiveI16Type":
      return some({ kind: "signed", bits: 16 });
    case "PrimitiveI32Type":
    case "PrimitiveIsizeType":
      return some({ kind: "signed", bits: 32 });
    case "PrimitiveU8Type":
      return some({ kind: "unsigned", bits: 8 });
    case "PrimitiveU16Type":
      return some({ kind: "unsigned", bits: 16 });
    case "PrimitiveU32Type":
    case "PrimitiveUsizeType":
      return some({ kind: "unsigned", bits: 32 });
    case "PrimitiveI64Type":
      return some({ kind: "bigint", signed: true });
    case "PrimitiveU64Type":
      return some({ kind: "bigint", signed: false });
    case "PrimitiveF32Type":
      return some({ kind: "float", bits: 32 });
    case "PrimitiveF64Type":
      return some({ kind: "float", bits: 64 });
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
    case "NamedType":
    case "UnitType":
    case "ErrorType":
    case "StructType":
    case "EnumType":
    case "FunctionType":
    case "ReferenceType":
    case "ArrayType":
    case "Projection":
    case "DynType":
      return none();
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function valueMatchesDeclaredType(
  value: Semantics.ConstValue,
  declaredType: Semantics.Type,
): boolean {
  const width = foldWidthOf(declaredType);
  switch (value.kind) {
    case "Int":
      return isSome(width) && width.value.kind !== "float";
    case "Float":
      return isSome(width) && width.value.kind === "float";
    case "Bool":
      return declaredType.kind === "PrimitiveBooleanType";
    case "Char":
      return declaredType.kind === "PrimitiveCharType";
    case "Str":
      return declaredType.kind === "PrimitiveStringType";
    default:
      return assertNever(
        value,
        `Unexpected const value: ${JSON.stringify(value)}`,
      );
  }
}

/** Innermost-to-outermost frame index declaring `name`, or -1 if none does. */
function findConstFrameIndex(ctx: AnalysisContext, name: string): number {
  return frameIndexOf(ctx, name, (frame) => frame.constDecls);
}

/**
 * Innermost frame index where `name` resolves as an ordinary binding
 * (let/param/function/static), or -1. Comparing this against
 * `findConstFrameIndex`'s result tells `analyzeConstReference` whether a
 * closer ordinary binding shadows an outer const of the same name - a
 * const's own name is never `bind()`-ed into `vars`, so without this check
 * a same-named parameter or local `let` would be silently ignored in favor
 * of the const's inlined value. Both indices address the same `frames`
 * stack, so they are directly comparable by construction.
 */
function scopeFrameIndexOf(ctx: AnalysisContext, name: string): number {
  return frameIndexOf(ctx, name, (frame) => frame.vars);
}

function findStaticFrameIndex(ctx: AnalysisContext, name: string): number {
  return frameIndexOf(ctx, name, (frame) => frame.staticTypes);
}

/** The declared type `registerConstsAndStatics` already resolved for a static - avoids re-validating it (and re-diagnosing a bad type) in `analyzeStaticDecl`. */
export function resolveStaticType(
  ctx: AnalysisContext,
  name: string,
): Semantics.Type {
  const frameIndex = findStaticFrameIndex(ctx, name);
  assert(
    frameIndex >= 0,
    `resolveStaticType called for undeclared static \`${name}\``,
  );
  const type = ctx.frames[frameIndex]?.staticTypes.get(name);
  assert(
    type !== undefined,
    `resolveStaticType found no type for \`${name}\` in its own frame`,
  );
  return type;
}

/** A module's statics are bound after the consts a type may need, so one not
 * bound yet is found among the module's items. */
function namesStatic(ctx: AnalysisContext, name: string): boolean {
  if (findStaticFrameIndex(ctx, name) >= 0) return true;
  const item = ctx.modules.get(ctx.modulePath.join("::"))?.items.get(name);
  return item?.kind === "Static";
}

/**
 * Resolves a reference inside a const-folded expression, by name or by module
 * path, to another const's value, a "references a static" rejection, or
 * "undeclared" - cycle-safe via `ctx.constResolving`. Shared by
 * `resolveConstDecl`'s own initializer fold and array-length const-folding for
 * `[T; N]`.
 */
export function resolveConstRef(
  ctx: AnalysisContext,
  { absolute, segments }: Parser.Path,
  tokenId: number,
): ConstFoldOutcome {
  const [name] = segments;
  if (absolute || name === undefined) return { kind: "NotFoldable", tokenId };
  if (segments.length > 1) return resolveModuleConstRef(ctx, segments, tokenId);
  const frame = ctx.frames[findConstFrameIndex(ctx, name)];
  const decl = frame?.constDecls.get(name);
  if (decl !== undefined && ctx.constResolving.has(decl)) {
    return rejectConstCycle(ctx, { name, tokenId, frame });
  }
  const scopeFrameIndex = scopeFrameIndexOf(ctx, name);
  if (resolvesToConst(ctx, name)) {
    const entry = resolveConstDecl(ctx, name);
    return isSome(entry.value)
      ? { kind: "Ok", value: entry.value.value }
      : { kind: "AlreadyDiagnosed", tokenId };
  }
  if (scopeFrameIndex >= 0) {
    // Shadowed by (or resolves only to) an ordinary binding - a function,
    // parameter, or `let` - none of which is usable in a constant
    // expression.
    return { kind: "NotFoldable", tokenId };
  }
  if (namesStatic(ctx, name)) {
    return { kind: "NotFoldable", tokenId };
  }
  return { kind: "Undeclared", tokenId, name };
}

/** A reference to a const still being folded. One of a block not walked yet
 * is left to that walk to report, as `resolveConstDecl` leaves the rest. */
function rejectConstCycle(
  ctx: AnalysisContext,
  reference: {
    readonly name: string;
    readonly tokenId: number;
    readonly frame: ScopeFrame | undefined;
  },
): ConstFoldOutcome {
  const { name, tokenId, frame } = reference;
  if (frame?.provisional !== true) {
    emitError(ctx, { kind: "SemConstDefinedInTermsOfItself", name }, tokenId);
  }
  return { kind: "AlreadyDiagnosed", tokenId };
}

/** A const of the module a path reaches. A cycle is reported here, at the
 * reference that closes it, and anything else about the const in its own
 * module. */
function resolveModuleConstRef(
  ctx: AnalysisContext,
  segments: readonly string[],
  tokenId: number,
): ConstFoldOutcome {
  const target = findModuleItem(ctx, segments);
  if (!isSome(target)) {
    const failure = modulePathFailure(ctx, segments);
    if (!isSome(failure)) return { kind: "NotFoldable", tokenId };
    return { kind: "UnreachedPath", tokenId, reason: failure.value };
  }
  if (target.value.item.kind !== "Const") {
    return { kind: "NotFoldable", tokenId };
  }
  const { module, name } = target.value;
  const decl = module.scope.frame.constDecls.get(name);
  if (decl !== undefined && ctx.constResolving.has(decl)) {
    return rejectConstCycle(ctx, { name, tokenId, frame: module.scope.frame });
  }
  const entry = withinModule(ctx, module.scope, () =>
    resolveConstDecl(ctx, name),
  );
  return isSome(entry.value)
    ? { kind: "Ok", value: entry.value.value }
    : { kind: "AlreadyDiagnosed", tokenId };
}

/** The value a const's initializer folded to, reporting why when there is
 * none. */
export function acceptConstFold(
  ctx: AnalysisContext,
  name: string,
  declaredType: Semantics.Type,
  outcome: ConstFoldOutcome,
  initializerTokenId: number,
): Option<Semantics.ConstValue> {
  let value: Option<Semantics.ConstValue> = none();
  switch (outcome.kind) {
    case "Ok":
      if (valueMatchesDeclaredType(outcome.value, declaredType)) {
        value = some(outcome.value);
      } else if (!mentionsErrorType(declaredType)) {
        emitError(
          ctx,
          {
            kind: "SemConstInitializerTypeMismatch",
            name,
            declaredType: describeType(declaredType),
          },
          initializerTokenId,
        );
      }
      break;
    case "NotFoldable":
      emitError(
        ctx,
        { kind: "SemConstInitializerNotConstExpr", name },
        outcome.tokenId,
      );
      break;
    case "DivideByZero":
      emitError(ctx, { kind: "SemConstDivideByZero" }, outcome.tokenId);
      break;
    case "InvalidShift":
      emitError(ctx, { kind: "SemConstShiftOutOfRange" }, outcome.tokenId);
      break;
    case "UnreachedPath":
      emitError(ctx, outcome.reason, outcome.tokenId);
      break;
    case "Undeclared":
      emitError(
        ctx,
        { kind: "SemCannotFindName", name: outcome.name },
        outcome.tokenId,
      );
      break;
    case "AlreadyDiagnosed":
      // The failure was already reported where it actually happened (the
      // cycle's own reference, or a broken dependency) - no new diagnostic.
      break;
    default:
      assertNever(
        outcome,
        `Unexpected fold outcome: ${JSON.stringify(outcome)}`,
      );
  }
  return value;
}

/**
 * Resolves (and memoizes) a const's folded value, in whichever scope frame
 * innermost-shadows `name`. Safe to call in any order - forward references
 * and const-to-const chains resolve recursively via `resolveConstRef`, with
 * `ctx.constResolving` guarding against cycles. Emits exactly one diagnostic
 * for a genuinely broken const, at the point the problem actually is;
 * anything that transitively depends on a broken const inherits
 * `value: none()` silently (no cascade). A block's const read before its block
 * is walked is not reported, and is memoized only until the outermost fold
 * ends.
 */
export function resolveConstDecl(
  ctx: AnalysisContext,
  name: string,
): ConstEntry {
  const frameIndex = findConstFrameIndex(ctx, name);
  assert(
    frameIndex >= 0,
    `resolveConstDecl called for undeclared const \`${name}\``,
  );
  const decl = ctx.frames[frameIndex]?.constDecls.get(name);
  assert(
    decl !== undefined,
    `resolveConstDecl found no decl for \`${name}\` in its own frame`,
  );
  const cached = ctx.constEntries.get(decl) ?? ctx.provisionalConsts.get(decl);
  if (cached !== undefined) {
    return cached;
  }

  // A const first read from further in is still built from what is visible
  // where it is declared.
  const inner = ctx.frames.splice(frameIndex + 1);
  // The type can name the const too, as an array length.
  ctx.constResolving.add(decl);
  // An early read of a block's const cannot see what shadows the names in it,
  // so nothing it finds is reported or outlasts the outermost fold: walking the
  // block folds it again.
  const provisional = ctx.frames[frameIndex]?.provisional === true;
  const entry = provisional
    ? foldProvisionally(ctx, decl)
    : foldDeclaredConst(ctx, name, decl);
  ctx.constResolving.delete(decl);
  ctx.frames.push(...inner);
  (provisional ? ctx.provisionalConsts : ctx.constEntries).set(decl, entry);
  // What surrounds a provisional fold can differ between reads, so its
  // results last only until the outermost one ends.
  if (ctx.constResolving.size === 0) ctx.provisionalConsts.clear();
  return entry;
}

function foldDeclaredConst(
  ctx: AnalysisContext,
  name: string,
  decl: Parser.ConstDecl,
): ConstEntry {
  // A local const is its own item, not a closure - it doesn't inherit an
  // enclosing function's generics any more than a nested fn/struct/enum
  // does (see genericParamStack's own doc comment).
  pushGenericParams(ctx, []);
  const declaredType = validateSlice1Type(ctx, decl.type, decl.type.tokenId);
  popGenericParams(ctx);
  const value = acceptConstFold(
    ctx,
    name,
    declaredType,
    foldInitializer(ctx, decl, declaredType),
    decl.value.tokenId,
  );
  return { declaredType, value };
}

/** `foldDeclaredConst` without a word about what is wrong. */
function foldProvisionally(
  ctx: AnalysisContext,
  decl: Parser.ConstDecl,
): ConstEntry {
  pushGenericParams(ctx, []);
  const declaredType = resolveSignatureType(ctx, decl.type, decl.type.tokenId);
  popGenericParams(ctx);
  const outcome = foldInitializer(ctx, decl, declaredType);
  if (
    outcome.kind !== "Ok" ||
    !valueMatchesDeclaredType(outcome.value, declaredType)
  ) {
    return { declaredType, value: none() };
  }
  return { declaredType, value: some(outcome.value) };
}

function foldInitializer(
  ctx: AnalysisContext,
  decl: Parser.ConstDecl,
  declaredType: Semantics.Type,
): ConstFoldOutcome {
  return foldConstExpression(
    decl.value,
    foldWidthOf(declaredType),
    (path, refTokenId) => resolveConstRef(ctx, path, refTokenId),
  );
}

/**
 * Whether `name` resolves to a declared const rather than an ordinary binding.
 * A const's own name is never `bind()`-ed into `vars`, so any ordinary binding
 * found in the same frame or a closer one is a shadowing `let`/param/function.
 */
export function resolvesToConst(ctx: AnalysisContext, name: string): boolean {
  const constFrameIndex = findConstFrameIndex(ctx, name);
  return constFrameIndex >= 0 && scopeFrameIndexOf(ctx, name) < constFrameIndex;
}

/**
 * If `path` names a declared const, by its own name or by a module path,
 * resolves and inlines it - `none()` for anything else (a static, a function,
 * an undeclared name), so the caller falls back to ordinary `analyzePath`
 * scope resolution.
 */
export function analyzeConstReference(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
): Option<Semantics.Expression> {
  const found = findConst(ctx, path.path);
  if (!isSome(found)) return none();
  const entry = found.value;
  return isSome(entry.value)
    ? some(
        constValueToLiteralExpression(
          entry.value.value,
          entry.declaredType,
          path.tokenId,
        ),
      )
    : some({ ...path, type: ALREADY_REPORTED });
}

/** The resolved const `path` names, if it names one. */
function findConst(
  ctx: AnalysisContext,
  { absolute, segments }: Parser.Path,
): Option<ConstEntry> {
  const [name] = segments;
  if (absolute || name === undefined) return none();
  if (segments.length === 1) {
    // A let, param or function in the same or a closer frame shadows a const.
    if (!resolvesToConst(ctx, name)) return none();
    return some(resolveConstDecl(ctx, name));
  }
  const target = findModuleItem(ctx, segments);
  if (!isSome(target) || target.value.item.kind !== "Const") return none();
  const { module, name: constName } = target.value;
  return some(
    withinModule(ctx, module.scope, () => resolveConstDecl(ctx, constName)),
  );
}

/**
 * Whether `name` resolves (innermost-first, matching `resolve()`'s own
 * search order) to a static's binding specifically, not a same-named local
 * variable shadowing it. A static is only ever declared at the top level,
 * which holds no `let`/param, so a `staticTypes` entry in the frame where
 * `name` is first found in `vars` means that binding is the static. This
 * stops holding if a static can ever share a frame with a `let`/param.
 */
export function resolvedNameIsStatic(
  ctx: AnalysisContext,
  name: string,
): boolean {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const frame = ctx.frames[i];
    if (frame?.vars.has(name) === true) {
      return frame.staticTypes.has(name);
    }
  }
  return false;
}

/**
 * If `path` is a single-segment reference to a static (and not shadowed by
 * a same-named local), rewrites it into a zero-argument call to the
 * static's own name - a static has no plain-value JS binding (it's a
 * lazily-initialized accessor function, see `codegen/generator.ts`), so
 * every reference site needs to *call* it. Reuses the ordinary
 * `CallExpression` lowering/codegen path entirely; no new AST node needed.
 * `none()` for anything else, so the caller falls back to `analyzePath`.
 */
export function analyzeStaticReference(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
): Option<Semantics.Expression> {
  const found = findStatic(ctx, path);
  if (!isSome(found)) return none();
  const { name, type } = found.value;
  ctx.facts.staticReads.add(path.tokenId);
  const callee: Semantics.PathExpression = {
    kind: "PathExpression",
    tokenId: path.tokenId,
    path: { absolute: false, segments: [name] },
    type: accessorType(type),
  };
  return some({
    kind: "CallExpression",
    tokenId: path.tokenId,
    callee,
    arguments: [],
    type,
  });
}

/** The accessor's own type. Giving the callee the static's type would have a
 * struct-typed one lowered as a tuple struct constructor. */
function accessorType(returnType: Semantics.Type): Semantics.FunctionType {
  return {
    kind: "FunctionType",
    params: [],
    returnType,
    paramsArePlaceholder: false,
    genericParams: [],
    genericParamBounds: new Map(),
    genericParamDefaults: new Map(),
    monomorphizeDeclTokenId: none(),
  };
}

interface StaticTarget {
  readonly name: string;
  readonly type: Semantics.Type;
}

/** The static `path` names, by its own name or by a module path, if any. */
function findStatic(
  ctx: AnalysisContext,
  { tokenId, path: { absolute, segments } }: Parser.PathExpression,
): Option<StaticTarget> {
  const [name] = segments;
  if (absolute || name === undefined) return none();
  if (segments.length === 1) {
    if (!resolvedNameIsStatic(ctx, name)) return none();
    const resolved = resolve(ctx, name);
    if (!isSome(resolved)) return none();
    return some({ name, type: resolved.value.type });
  }
  const target = findModuleItem(ctx, segments);
  if (!isSome(target) || target.value.item.kind !== "Static") return none();
  const { module, name: staticName } = target.value;
  const type = module.scope.frame.staticTypes.get(staticName);
  if (type === undefined) return none();
  ctx.facts.moduleUses.set(tokenId, staticName);
  return some({ name: staticName, type });
}

/** Extracts an `impl`'s trait/target identity from the parse tree, without
 * emitting any diagnostic - duplicate/coherence checking happens once, in
 * `registerImpls`, against the whole program's impl set. `resolvedMethods`/
 * `associatedTypeDefs` are left empty here - real resolution happens only in
 * `analyzeImplDecl`, once this impl reaches its own analysis pass with a
 * real `SelfContext` to resolve against. */
export function buildImplDecl(item: Parser.ImplDecl): Semantics.ImplDecl {
  const targetTypeName: Option<string> =
    item.type.kind === "NamedType"
      ? some(item.type.path.segments.at(-1) ?? "")
      : none();
  return {
    kind: "Impl",
    tokenId: item.tokenId,
    traitRef: mapSome(item.traitRef, (traitRef) => ({
      name: traitRef.path.segments.at(-1) ?? "",
      tokenId: traitRef.tokenId,
    })),
    targetTypeName,
    isBlanket:
      isSome(targetTypeName) &&
      genericParamNames(item.generics).includes(targetTypeName.value),
    blanketBounds: isSome(targetTypeName)
      ? (genericParamBoundNames(item.generics, item.whereClause)
          .get(targetTypeName.value)
          ?.map((ref) => ref.name) ?? [])
      : [],
    providedMethods: item.items
      .filter((decl): decl is Parser.FunctionDef => decl.kind === "Function")
      .map((decl) => decl.signature.name.text),
    providedAssociatedTypes: item.items.flatMap((decl) =>
      decl.kind === "TypeAlias" && isSome(decl.value) ? [decl.name.text] : [],
    ),
    resolvedMethods: [],
    associatedTypeDefs: new Map(),
    methodBodies: [],
    nestedImpls: [],
  };
}

/** The implementing type of the `impl` being resolved, if one is. */
function selfTypeInScope(ctx: AnalysisContext): Option<Semantics.Type> {
  const self = currentSelfContext(ctx);
  if (self?.kind !== "Impl") return none();
  return some(self.targetType);
}

/** A method signature's `params`/`returnType`, resolved against the merged
 * outer-item/method generic scope. `resolveType` defaults to the emitting
 * `validateSlice1Type`; the trait-registry prepass passes the quiet
 * `resolveSlice1Type` so it doesn't double-report with `analyzeTraitDecl`. */
export function resolveMethodSignatureTypes(
  ctx: AnalysisContext,
  outerGenerics: readonly Parser.GenericParam[],
  outerWhereClause: Option<Parser.WhereClause>,
  signature: Parser.FunctionSignature,
  resolveType: (
    ctx: AnalysisContext,
    type: Parser.Type,
    fallbackTokenId: number,
  ) => Semantics.Type = validateSlice1Type,
  resolveTraitName?: (name: string) => string,
): {
  params: readonly Semantics.Type[];
  returnType: Semantics.Type;
  genericParamBounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>;
} {
  const merged = mergedGenericScope(
    outerGenerics,
    outerWhereClause,
    signature.generics,
    signature.whereClause,
  );
  pushGenericParams(ctx, merged.generics, merged.whereClause);
  // Call sites read these, so they carry the lifetimes the declaration does.
  const filled = fillSignatureLifetimes(
    signature.receiver,
    {
      params: signature.params.map((p) =>
        resolveType(ctx, p.type, p.type.tokenId),
      ),
      returnType: mapSome(signature.returnType, (returnType) =>
        resolveType(ctx, returnType, returnType.tokenId),
      ),
    },
    selfTypeInScope(ctx),
  );
  const result: {
    params: readonly Semantics.Type[];
    returnType: Semantics.Type;
    genericParamBounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>;
  } = {
    params: filled.params,
    returnType: unwrapSomeOr(filled.returnType, {
      kind: "UnitType",
      tokenId: signature.tokenId,
    }),
    // Resolved here, while `merged`'s own scope is still pushed - a bound
    // naming a sibling generic parameter (`V: Convert<U>`) only resolves
    // correctly with that scope active, and every caller of this function
    // needs the identical merged scope this function already computes.
    genericParamBounds: resolveBoundNames(
      ctx,
      genericParamBoundNames(merged.generics, merged.whereClause),
      resolveTraitName,
    ),
  };
  popGenericParams(ctx);
  return result;
}

export function resolveTraitMethodSignature(
  ctx: AnalysisContext,
  outerGenerics: readonly Parser.GenericParam[],
  outerWhereClause: Option<Parser.WhereClause>,
  signature: Parser.FunctionSignature,
  isDefault: boolean,
  resolveType?: (
    ctx: AnalysisContext,
    type: Parser.Type,
    fallbackTokenId: number,
  ) => Semantics.Type,
  resolveTraitName?: (name: string) => string,
): Semantics.TraitMethod {
  return {
    name: signature.name.text,
    isDefault,
    receiver: toMethodReceiver(signature.receiver),
    genericParams: genericParamNames(signature.generics),
    // genericParamBounds comes from the spread below, resolved under
    // resolveMethodSignatureTypes's own pushed scope - resolving it here
    // instead, before that scope exists, left a bound naming a sibling
    // generic parameter (or an outer trait/impl parameter) unresolved.
    ...resolveMethodSignatureTypes(
      ctx,
      outerGenerics,
      outerWhereClause,
      signature,
      resolveType,
      resolveTraitName,
    ),
  };
}

/** Resolves each declared generic parameter's own default type, called with
 * `generics`' own scope already pushed (mirrors `genericParamBoundNames` +
 * `resolveBoundNames`'s split) so a default naming an earlier sibling
 * parameter (`<T, U = T>`) resolves through the ordinary
 * `isDeclaredGenericParam` path to that parameter's own `NamedType`
 * reference, left for the call site to substitute against its own bindings. */
export function resolveGenericParamDefaults(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
): ReadonlyMap<string, Semantics.Type> {
  const defaults = new Map<string, Semantics.Type>();
  for (const param of generics) {
    if (param.kind !== "TypeParam" || !isSome(param.default)) continue;
    defaults.set(
      param.name.text,
      resolveSignatureType(
        ctx,
        param.default.value,
        param.default.value.tokenId,
      ),
    );
  }
  return defaults;
}

/** The type a signature or generic default is registered with. */
export function resolveSignatureType(
  ctx: AnalysisContext,
  written: Parser.Type,
  fallbackTokenId: number,
): Semantics.Type {
  recordLengths(ctx, written);
  return resolveSlice1Type(ctx, written, fallbackTokenId);
}

/** Folds each array length in `written` that is not a literal, for
 * `resolveSlice1Type` to read. A length that does not fold is reported where
 * the type is validated. */
export function recordLengths(
  ctx: AnalysisContext,
  written: Parser.Type,
): void {
  for (const length of writtenLengths(written)) recordLength(ctx, length);
}

/** Folds again a length that was folded before its block was walked, now
 * that the parameters and enclosing locals that can shadow its names are
 * bound. One that did not fold then is left to whatever validates it. */
export function refoldArrayLength(
  ctx: AnalysisContext,
  length: Parser.Expression,
): void {
  if (!ctx.foldedLengths.delete(length)) return;
  const folded = foldArrayLength(ctx, length);
  if (isSome(folded)) ctx.foldedLengths.set(length, folded.value);
}

/** Every array length written in `type`, at any depth. */
export function writtenLengths(
  type: Parser.Type,
): readonly Parser.Expression[] {
  switch (type.kind) {
    case "ArrayType":
      return [...writtenLengths(type.elementType), type.length];
    case "NamedType":
      return type.typeArguments.flatMap(writtenLengths);
    case "ReferenceType":
      return writtenLengths(type.referent);
    case "DynType":
      return type.bound.typeArguments.flatMap(writtenLengths);
    case "UnitType":
      return [];
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function isUsableLength(value: Semantics.ConstValue): boolean {
  return (
    value.kind === "Int" && value.value >= 0n && value.value <= maxArrayLength()
  );
}

function recordLength(ctx: AnalysisContext, length: Parser.Expression): void {
  if (length.kind === "IntLiteral") return;
  const outcome = foldConstExpression(
    length,
    some({ kind: "unbounded" }),
    (path, tokenId) => resolveConstRef(ctx, path, tokenId),
  );
  // An unusable length is left for validation to report, and must not look
  // folded to the walk that folds lengths again.
  if (outcome.kind !== "Ok" || !isUsableLength(outcome.value)) {
    ctx.foldedLengths.delete(length);
    return;
  }
  ctx.foldedLengths.set(length, Number(outcome.value.value));
}

export function fnSignatureType(
  ctx: AnalysisContext,
  signature: Parser.FunctionSignature,
): Semantics.FunctionType {
  return withinFunction(ctx, signature.name.tokenId, () =>
    resolveFnSignatureType(ctx, signature),
  );
}

function resolveFnSignatureType(
  ctx: AnalysisContext,
  signature: Parser.FunctionSignature,
): Semantics.FunctionType {
  pushGenericParams(ctx, signature.generics, signature.whereClause);
  validateGenericParamBounds(ctx, signature.generics, signature.whereClause);
  validateGenericParamDefaults(ctx, signature.generics);
  const filled = fillSignatureLifetimes(signature.receiver, {
    params: signature.params.map((p) =>
      resolveSignatureType(ctx, p.type, p.type.tokenId),
    ),
    returnType: mapSome(signature.returnType, (returnType) =>
      resolveSignatureType(ctx, returnType, returnType.tokenId),
    ),
  });
  const type: Semantics.FunctionType = {
    kind: "FunctionType",
    params: filled.params,
    returnType: unwrapSomeOr(filled.returnType, {
      kind: "UnitType",
      tokenId: signature.tokenId,
    }),
    paramsArePlaceholder: false,
    genericParams: genericParamNames(signature.generics),
    genericParamBounds: resolveBoundNames(
      ctx,
      genericParamBoundNames(signature.generics, signature.whereClause),
    ),
    genericParamDefaults: resolveGenericParamDefaults(ctx, signature.generics),
    monomorphizeDeclTokenId: signature.attributes.some(
      (attr) => attr.name.text === "monomorphize",
    )
      ? some(signature.tokenId)
      : none(),
  };
  popGenericParams(ctx);
  return type;
}
