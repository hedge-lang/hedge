import {
  boundsImplyTrait,
  implLevelGenericParamBounds,
  resolveImplBoundWitnesses,
  resolveTraitBound,
  resolveTraitBoundForTypeName,
} from "./solver.js";
import {
  requestedTraitArgumentsSatisfied,
  slotSatisfiesType,
} from "./slots.js";
import { declaredGenericParamBoundRefs } from "../types/resolve.js";
import {
  implGenericParamBindings,
  implGenericParamType,
  namesGenericParam,
  substituteGenericType,
} from "../substitute.js";
import {
  bareTypeName,
  isAbstractSelfType,
  isNominalType,
  isPrimitiveType,
  monomorphizedTypeIdentity,
  targetArgSlotsIdentity,
  typeIdentity,
  witnessParamName,
} from "../names.js";
import type {
  AnalysisContext,
  GenericBindings,
  ImplGenericParamPositions,
  IndexedMethod,
} from "../model.js";
import type { FreeMethodTarget, TargetArgSlot, WitnessRef } from "../facts.js";
import {
  currentSelfContext,
  emitError,
  implTargetKeyName,
  isDeclaredGenericParam,
  lookupPreludeTrait,
} from "../context.js";
import { type Option, isSome, mapSome, none, some } from "../../option.js";
import { assertNever } from "../../assert.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

/** Records a call dispatched to a blanket impl's own trait-scoped
 * `Trait$m$blanket` free function - shared by `recordOperatorDispatchTarget`
 * (an operator operand) and `recordMethodTarget` (a concrete-receiver method
 * call), the two places a `Composed` witness's directly-provided method
 * needs recording. `boundWitnesses` becomes the call site's own trailing
 * `methodCallWitnesses` (the same table a method's own generic bounds
 * already thread extra witnesses through). */
export function recordBlanketDispatchTarget(
  ctx: AnalysisContext,
  tokenId: number,
  traitId: string,
  traitScopeId: string,
  methodName: string,
  boundWitnesses: readonly WitnessRef[],
): void {
  const trait = bareTypeName(traitId);
  ctx.facts.methodCallWitnesses.set(tokenId, boundWitnesses);
  ctx.facts.methodTargets.set(tokenId, {
    kind: "free",
    typeId: trait,
    scopeId: traitScopeId,
    typeName: trait,
    traitName: some(trait),
    methodName,
    emitKind: "blanket",
  });
}

/** The witness parameter an abstract receiver (a `==` operand or a method
 * call's receiver) dispatches a `requiredTrait` method through inside a
 * generic body: the bounded type parameter's own declared bound - or, for
 * `Self` in a trait default body, the enclosing trait - that is or
 * transitively implies `requiredTrait`. That bound's flattened witness carries
 * the method (see `witnessMethods`). `undefined` unless `type` is a
 * single-segment abstract name with such a bound in scope. */
export function abstractWitnessParamName(
  ctx: AnalysisContext,
  type: Semantics.Type,
  requiredTrait: string,
): string | undefined {
  if (type.kind !== "NamedType" || type.path.segments.length !== 1) {
    return undefined;
  }
  const name = type.path.segments[0];
  if (name === undefined) return undefined;
  const selfContext = currentSelfContext(ctx);
  if (
    name === "Self" &&
    selfContext?.kind === "Trait" &&
    boundsImplyTrait(ctx, [selfContext.traitName], requiredTrait)
  ) {
    return witnessParamName("Self", bareTypeName(selfContext.traitName));
  }
  if (!isDeclaredGenericParam(ctx, name)) return undefined;
  for (const bound of declaredGenericParamBoundRefs(ctx, name)) {
    if (
      bound.traitName === requiredTrait ||
      boundsImplyTrait(ctx, [bound.traitName], requiredTrait)
    ) {
      return witnessParamName(
        name,
        bareTypeName(bound.traitName),
        bound.typeArguments,
      );
    }
  }
  return undefined;
}

/** The `scopeId` a `concrete`-emitKind `FreeMethodTarget` reserves its free
 * function's name under, for a trait-provided method - folds the impl's own
 * declared trait arguments in, not just the target's, so a plain type-only
 * key doesn't collapse two impls of the same parameterized trait for the
 * same target (`impl Tag<i32> for P` / `impl Tag<str> for P`) onto one
 * reservation. Shared by `recordImplMethodTarget`'s own emission and
 * `recordDropImpl`'s - `recordMethodTarget`'s own call-site counterpart
 * builds the identical string a different way (from a witness's own
 * already-instance-aware `typeId`/`traitId`, since it never has a raw
 * `TargetArgSlot` list to hand this function), so a write side and a read
 * side can't silently drift onto two different algorithms. */
function concreteMethodTargetScopeId(
  monomorphizedTypeId: string,
  traitName: Option<string>,
  traitTypeArguments: readonly TargetArgSlot[],
): string {
  return isSome(traitName)
    ? `${monomorphizedTypeId}#${targetArgSlotsIdentity(traitName.value, traitTypeArguments)}`
    : monomorphizedTypeId;
}

/** Records the free-function `MethodTarget` for an impl-provided method
 * codegen should emit (`SemanticFacts.implMethodTargets`), keyed by the
 * method body's own tokenId. A receiver-less associated function emits
 * nothing; a blanket impl's own target has no concrete type, so it emits
 * under its trait's identity instead (`emitKind: "blanket"`, mirroring
 * `recordDefaultMethodTarget`'s per-trait keying) rather than the
 * per-concrete-type `emitKind: "concrete"` shape. */
export function recordImplMethodTarget(
  ctx: AnalysisContext,
  decl: Parser.FunctionDef,
  targetType: Semantics.Type,
  traitName: Option<string>,
  traitTypeArguments: readonly TargetArgSlot[],
  isBlanket: boolean,
): void {
  if (!isSome(decl.signature.receiver)) return;
  if (isNominalType(targetType) || isPrimitiveType(targetType)) {
    const monomorphizedTypeId = monomorphizedTypeIdentity(targetType);
    ctx.facts.implMethodTargets.set(decl.tokenId, {
      kind: "free",
      typeId: monomorphizedTypeId,
      scopeId: concreteMethodTargetScopeId(
        monomorphizedTypeId,
        traitName,
        traitTypeArguments,
      ),
      typeName: bareTypeName(implTargetKeyName(targetType)),
      traitName: mapSome(traitName, bareTypeName),
      methodName: decl.signature.name.text,
      emitKind: "concrete",
    });
    return;
  }
  if (!isBlanket || !isSome(traitName)) return;
  const trait = bareTypeName(traitName.value);
  ctx.facts.implMethodTargets.set(decl.tokenId, {
    kind: "free",
    typeId: traitName.value,
    scopeId: targetArgSlotsIdentity(traitName.value, traitTypeArguments),
    typeName: trait,
    traitName: some(trait),
    methodName: decl.signature.name.text,
    emitKind: "blanket",
  });
}

/** Indexes an `impl Drop for T`'s `drop` method so codegen can call its free
 * function from `T`'s `[Symbol.dispose]`. Only the prelude `Drop` counts. An
 * enum target is rejected rather than silently ignored - enum disposers don't
 * thread a drop call yet. */
export function recordDropImpl(
  ctx: AnalysisContext,
  decl: Parser.FunctionDef,
  targetType: Semantics.Type,
  traitName: Option<string>,
  traitTypeArguments: readonly TargetArgSlot[],
  targetTypeArguments: readonly TargetArgSlot[],
): void {
  if (
    decl.signature.name.text !== "drop" ||
    !isSome(decl.signature.receiver) ||
    !isNominalType(targetType) ||
    !isSome(traitName) ||
    traitName.value !== lookupPreludeTrait(ctx, "Drop")
  ) {
    return;
  }
  if (targetType.kind !== "StructType") {
    emitError(
      ctx,
      { kind: "SemDropImplForEnumUnsupported" },
      decl.signature.name.tokenId,
    );
    return;
  }
  const monomorphizedTypeId = monomorphizedTypeIdentity(targetType);
  const target: FreeMethodTarget = {
    kind: "free",
    typeId: monomorphizedTypeId,
    scopeId: concreteMethodTargetScopeId(
      monomorphizedTypeId,
      traitName,
      traitTypeArguments,
    ),
    typeName: bareTypeName(targetType.name),
    traitName: some(bareTypeName(traitName.value)),
    methodName: "drop",
    emitKind: "concrete",
  };
  const existing = ctx.facts.dropImpls.get(targetType.name) ?? [];
  ctx.facts.dropImpls.set(targetType.name, [
    ...existing,
    { targetTypeArguments, target },
  ]);
}

/** Resolves the witness(es) a constructed value's own applicable `Drop`
 * impl needs for its impl-level bound(s) (`impl<T: Marker> Drop for
 * Wrapper<T>`'s `T: Marker`) - there is no explicit call site in user
 * source for `recordMethodCallWitnesses` to key against (disposal is
 * implicit), so this runs once, right where the construction's own final
 * concrete type is known, reusing `methodIndex`'s already-resolved
 * `genericParamBounds`/`implGenericParamPositions` for the matched `drop`
 * method - the same data `recordMethodCallWitnesses` reads for an ordinary
 * impl-level bound on a real method call. When the bound isn't satisfied
 * (`Wrapper<Plain>` against `impl<T: Marker> Drop for Wrapper<T>`), this
 * impl simply doesn't apply - `tokenId` is recorded in
 * `SemanticFacts.dropBoundsUnsatisfied` so codegen falls back to the
 * ordinary no-op/field-only disposer instead of attaching a call that's
 * missing its required witness argument. */
export function recordDropWitnesses(
  ctx: AnalysisContext,
  tokenId: number,
  constructedType: Semantics.Type,
): void {
  if (constructedType.kind !== "StructType") return;
  const resolution = resolveDropImpl(ctx, constructedType);
  switch (resolution.kind) {
    case "none":
      return;
    case "unsatisfied":
      ctx.facts.dropBoundsUnsatisfied.add(tokenId);
      return;
    case "applies":
      if (resolution.witnesses.length > 0) {
        ctx.facts.dropWitnesses.set(tokenId, resolution.witnesses);
      }
      return;
    default:
      assertNever(resolution);
  }
}

type DropImplResolution =
  | { readonly kind: "none" }
  | { readonly kind: "unsatisfied" }
  | { readonly kind: "applies"; readonly witnesses: readonly WitnessRef[] };

/**
 * Whether `Drop` applies to `constructedType`, and with which witnesses for
 * the impl's own bounds. `none` means no `Drop` impl targets the type at all;
 * `unsatisfied` means one does but its bounds fail for these type arguments.
 */
function resolveDropImpl(
  ctx: AnalysisContext,
  constructedType: Semantics.StructType,
): DropImplResolution {
  const dropTraitId = lookupPreludeTrait(ctx, "Drop");
  if (dropTraitId === undefined) return { kind: "none" };
  const method = (
    ctx.methodIndex.get(typeIdentity(constructedType)) ?? []
  ).find(
    (m) =>
      m.name === "drop" &&
      m.origin.kind === "trait" &&
      m.origin.traitId === dropTraitId &&
      requestedTraitArgumentsSatisfied(
        m.targetTypeArguments,
        constructedType.typeArguments,
        new Map(),
      ),
  );
  if (method === undefined) return { kind: "none" };
  const implBounds = implLevelGenericParamBounds(method);
  if (implBounds.size === 0) return { kind: "applies", witnesses: [] };
  const bindings = implGenericParamBindings(
    constructedType,
    method.implGenericParamPositions,
  );
  const resolved = resolveImplBoundWitnesses(
    ctx,
    bindings,
    implBounds,
    method.implGenericParamPositions,
  );
  return isSome(resolved)
    ? { kind: "applies", witnesses: resolved.value }
    : { kind: "unsatisfied" };
}

/**
 * Whether `type` still mentions an abstract generic parameter, so which
 * instantiation it stands for is not known here.
 */
// eslint-disable-next-line complexity -- Routing function over the full Type union
function typeIsAbstract(type: Semantics.Type): boolean {
  switch (type.kind) {
    case "NamedType":
    case "Projection":
      return true;
    case "ReferenceType":
      return typeIsAbstract(type.referent);
    case "ArrayType":
      return typeIsAbstract(type.elementType);
    case "StructType":
    case "EnumType":
      return type.typeArguments.some(typeIsAbstract);
    case "FunctionType":
    case "UnitType":
    case "ErrorType":
    case "DynType":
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
      return false;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/**
 * Whether a `Drop` impl applies to `type`: a matching impl whose bounds hold,
 * or one that a different instantiation of a still-abstract `type` may match
 * or satisfy (so it is treated as applying).
 */
export function dropImplApplies(
  ctx: AnalysisContext,
  type: Semantics.StructType,
): boolean {
  const resolution = resolveDropImpl(ctx, type);
  switch (resolution.kind) {
    case "applies":
      return true;
    case "unsatisfied":
      return typeIsAbstract(type);
    case "none":
      return typeIsAbstract(type) && dropImplMayMatch(ctx, type);
    default:
      return assertNever(resolution);
  }
}

/**
 * Whether some `Drop` impl for `type`'s struct has a target that every
 * instantiation of `type`'s abstract arguments could still match: a position
 * only rules an impl out when its argument is concrete and its slot differs.
 */
function dropImplMayMatch(
  ctx: AnalysisContext,
  type: Semantics.StructType,
): boolean {
  const dropTraitId = lookupPreludeTrait(ctx, "Drop");
  if (dropTraitId === undefined) return false;
  return (ctx.methodIndex.get(typeIdentity(type)) ?? []).some(
    (m) =>
      m.name === "drop" &&
      m.origin.kind === "trait" &&
      m.origin.traitId === dropTraitId &&
      m.targetTypeArguments.length === type.typeArguments.length &&
      m.targetTypeArguments.every((slot, i) => {
        const argument = type.typeArguments[i];
        return (
          argument !== undefined &&
          (typeIsAbstract(argument) ||
            slotSatisfiesType(slot, argument, new Map()))
        );
      }),
  );
}

/** Records how a resolved call on a concrete receiver dispatches, for
 * codegen's free-function naming (`SemanticFacts.methodTargets`). Keyed by
 * the *method name* token, not the call's own tokenId - a chained call
 * (`x.a().b()`) shares the receiver token both call nodes carry as their
 * tokenId. A trait method the impl does not override dispatches to the
 * trait's `Trait$m$default` free function, which needs the `(type, trait)`
 * witness (recorded in `extraWitnesses` for codegen to hoist) - regardless of
 * whether that witness is a concrete impl or a composed blanket one, since a
 * default body dispatches its own sibling calls through it either way. A
 * method a *blanket* impl provides directly has no per-concrete-type free
 * function to call; it dispatches to the trait-scoped `Trait$m$blanket`
 * instead, with the receiver's own witness for each of the blanket impl's
 * bounds appended as trailing arguments (`methodCallWitnesses`, the same
 * table a method's own generic bounds already thread extra witnesses
 * through). */
function recordMethodTarget(
  ctx: AnalysisContext,
  methodTokenId: number,
  receiverType: Semantics.Type,
  method: IndexedMethod,
  methodName: string,
): void {
  const monomorphizedTypeId = monomorphizedTypeIdentity(receiverType);
  if (method.origin.kind !== "trait") {
    ctx.facts.methodTargets.set(methodTokenId, {
      kind: "free",
      typeId: monomorphizedTypeId,
      scopeId: targetArgSlotsIdentity(
        implTargetKeyName(receiverType),
        method.targetTypeArguments,
      ),
      typeName: bareTypeName(implTargetKeyName(receiverType)),
      traitName: none(),
      methodName,
      emitKind: "concrete",
    });
    return;
  }
  const witness = resolveTraitBoundForTypeName(
    ctx,
    receiverType,
    method.origin.traitId,
    [],
  );
  if (
    !isSome(witness) ||
    (witness.value.kind !== "Impl" && witness.value.kind !== "Composed")
  ) {
    return;
  }
  const witnessMethod = witness.value.methods.find(
    (m) => m.name === methodName,
  );
  if (witnessMethod === undefined) return;
  const trait = bareTypeName(method.origin.traitId);
  if (witnessMethod.source === "default") {
    ctx.facts.extraWitnesses.push(witness.value);
    ctx.facts.methodTargets.set(methodTokenId, {
      kind: "free",
      typeId: monomorphizedTypeId,
      scopeId: method.origin.traitId,
      typeName: bareTypeName(implTargetKeyName(receiverType)),
      traitName: some(trait),
      methodName,
      emitKind: "default",
    });
    return;
  }
  if (witness.value.kind === "Composed") {
    recordBlanketDispatchTarget(
      ctx,
      methodTokenId,
      method.origin.traitId,
      witness.value.traitId,
      methodName,
      witness.value.boundWitnesses,
    );
    return;
  }
  ctx.facts.methodTargets.set(methodTokenId, {
    kind: "free",
    typeId: monomorphizedTypeId,
    scopeId: `${witness.value.typeId}#${witness.value.traitId}`,
    typeName: bareTypeName(implTargetKeyName(receiverType)),
    traitName: some(trait),
    methodName,
    emitKind: "concrete",
  });
}

/** Records how a resolved method call lowers: a `free` target for a concrete
 * receiver, a `witness` target for a call inside a generic body, a `dyn`
 * target for a `dyn Trait` receiver. */
export function recordMethodDispatch(
  ctx: AnalysisContext,
  methodTokenId: number,
  receiverType: Semantics.Type,
  method: IndexedMethod,
  methodName: string,
): void {
  if (isNominalType(receiverType) || isPrimitiveType(receiverType)) {
    recordMethodTarget(ctx, methodTokenId, receiverType, method, methodName);
    return;
  }
  if (receiverType.kind === "DynType") {
    ctx.facts.methodTargets.set(methodTokenId, {
      kind: "dyn",
      methodName,
      returnsSelf: isAbstractSelfType(method.returnType),
    });
    return;
  }
  if (method.origin.kind !== "trait") return;
  const witnessName = abstractWitnessParamName(
    ctx,
    receiverType,
    method.origin.traitId,
  );
  if (witnessName === undefined) return;
  ctx.facts.methodTargets.set(methodTokenId, {
    kind: "witness",
    witnessName,
    methodName,
  });
}

/**
 * Resolves a witness for each of a concrete-receiver method call's own
 * bounded generic parameters - the method's own `<U: Trait>`, from the
 * positionally-matching argument's own already-analyzed type (there is no
 * unification for method calls, `IndexedMethod.genericParams`'s own doc
 * comment, so this is a direct read, not real inference), or its enclosing
 * impl's, from the receiver's own resolved type arguments (post Layer A -
 * an impl-level bound is only ever reachable through `self`, never a
 * directly-typed argument, so there is nothing to read positionally for
 * it). An unsatisfied bound resolves nothing for that slot rather than
 * emitting a diagnostic, matching the surrounding arity-checked-not-
 * type-checked state; the resulting argument-count mismatch surfaces as a
 * runtime error in the callee, not a compile diagnostic, same as any other
 * not-yet-type-checked method generic. Appends to (never overwrites) any
 * witnesses `recordMethodDispatch` already recorded for this same token - a
 * blanket-dispatched call (`recordBlanketDispatchTarget`) populates the
 * same table with the blanket impl's own bound witnesses first, and those
 * must stay ahead of a method's own bound witnesses in the trailing-
 * argument list, matching the callee's own parameter order
 * (`recordWitnessParams`'s outer-then-inner merge).
 */
/** A method-call generic bound's resolvable type: the positionally-matching
 * argument's own (unwrapped-through-one-borrow) analyzed type, or, when the
 * bound belongs to the enclosing impl rather than the method itself, the
 * receiver's own type argument at that impl parameter's position. */
function methodCallGenericArgType(
  args: readonly Semantics.Expression[],
  argIndex: number,
  receiverType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
  paramName: string,
): Semantics.Type | undefined {
  const arg = argIndex === -1 ? undefined : args[argIndex];
  if (arg === undefined) {
    return implGenericParamType(
      receiverType,
      implGenericParamPositions,
      paramName,
    );
  }
  return arg.type.kind === "ReferenceType" ? arg.type.referent : arg.type;
}

/** Resolves and appends a witness for each `bounds` entry whose own
 * `argTypeFor` lookup succeeds - shared between `recordMethodCallWitnesses`'
 * two passes (impl-level bounds, resolved purely by receiver position, and
 * the method's own, resolved from the call's own arguments), which differ
 * only in how they look up each bound's concrete type. */
function appendBoundWitnesses(
  ctx: AnalysisContext,
  witnesses: WitnessRef[],
  bounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>,
  argTypeFor: (paramName: string) => Semantics.Type | undefined,
  substitution: GenericBindings,
): void {
  for (const [paramName, traitRefs] of bounds) {
    const argType = argTypeFor(paramName);
    if (argType === undefined) continue;
    for (const traitRef of traitRefs) {
      const witness = resolveTraitBound(
        ctx,
        argType,
        traitRef.name,
        traitRef.typeArguments.map((arg) =>
          substituteGenericType(arg, substitution),
        ),
      );
      if (isSome(witness)) witnesses.push(witness.value);
    }
  }
}

/** Every bound parameter's own resolved concrete type, from either
 * `appendBoundWitnesses` pass - a bound's own type arguments (`U: Convert<V>`'s
 * `V`) can themselves name another of the call's own bound parameters, so
 * every one needs resolving up front rather than just the single parameter
 * a given bound is declared on (mirrors `implGenericParamBindings`'s
 * identical need for a constructed value's own impl-level parameters). */
function methodCallBoundParamBindings(
  method: IndexedMethod,
  args: readonly Semantics.Expression[],
  receiverType: Semantics.Type,
): GenericBindings {
  const bindings: GenericBindings = new Map();
  for (const paramName of method.implOnlyGenericParamBounds.keys()) {
    const argType = implGenericParamType(
      receiverType,
      method.implGenericParamPositions,
      paramName,
    );
    if (argType !== undefined) {
      bindings.set(paramName, { type: argType, tokenId: 0 });
    }
  }
  for (const paramName of method.genericParamBounds.keys()) {
    const argType = methodCallGenericArgType(
      args,
      method.params.findIndex((p) => namesGenericParam(p, paramName)),
      receiverType,
      method.implGenericParamPositions,
      paramName,
    );
    if (argType !== undefined) {
      bindings.set(paramName, { type: argType, tokenId: 0 });
    }
  }
  return bindings;
}

export function recordMethodCallWitnesses(
  ctx: AnalysisContext,
  methodTokenId: number,
  method: IndexedMethod,
  args: readonly Semantics.Expression[],
  receiverType: Semantics.Type,
): void {
  if (
    method.genericParamBounds.size === 0 &&
    method.implOnlyGenericParamBounds.size === 0
  ) {
    return;
  }
  const witnesses: WitnessRef[] = [
    ...(ctx.facts.methodCallWitnesses.get(methodTokenId) ?? []),
  ];
  const substitution = methodCallBoundParamBindings(method, args, receiverType);
  // A trait-impl method's own impl-level bound (kept separate from
  // `genericParamBounds` - see `IndexedMethod.implOnlyGenericParamBounds`'s
  // own doc comment) is only ever reachable through the receiver's own
  // position, never a method argument, so it resolves before - and
  // differently from - the method's own bounds below.
  appendBoundWitnesses(
    ctx,
    witnesses,
    method.implOnlyGenericParamBounds,
    (paramName) =>
      implGenericParamType(
        receiverType,
        method.implGenericParamPositions,
        paramName,
      ),
    substitution,
  );
  appendBoundWitnesses(
    ctx,
    witnesses,
    method.genericParamBounds,
    (paramName) =>
      methodCallGenericArgType(
        args,
        method.params.findIndex((p) => namesGenericParam(p, paramName)),
        receiverType,
        method.implGenericParamPositions,
        paramName,
      ),
    substitution,
  );
  if (witnesses.length > 0) {
    ctx.facts.methodCallWitnesses.set(methodTokenId, witnesses);
  }
}
