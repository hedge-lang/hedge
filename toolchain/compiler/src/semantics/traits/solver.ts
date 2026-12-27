import {
  requestedTraitArgumentsSatisfied,
  slotSatisfiesType,
} from "./slots.js";
import {
  materializeTraitTypeArguments,
  resolveAssociatedTypeTrait,
  resolveSlice1Type,
} from "../types/resolve.js";
import { typesEqual } from "../type-equality.js";
import {
  hasCapability,
  primitiveImplementsEq,
  primitiveImplementsOrd,
} from "../type-capabilities.js";
import { substituteGenericType } from "../substitute.js";
import {
  bareTypeName,
  monomorphizeIdentity,
  monomorphizedTypeIdentity,
  nominalTypeArguments,
  targetArgSlotsIdentity,
  typeIdentity,
} from "../names.js";
import type {
  AnalysisContext,
  GenericBindings,
  ImplGenericParamPositions,
  IndexedMethod,
  RegisteredImpl,
} from "../model.js";
import type { WitnessMethod, WitnessRef } from "../facts.js";
import {
  declaredGenericParamBounds,
  isDeclaredGenericParam,
  lookupPreludeTrait,
  lookupTrait,
} from "../context.js";
import { type Option, isSome, none, some } from "../../option.js";
import { assert } from "../../assert.js";
import type * as Semantics from "../ast.js";

/** Whether `paramName`'s own declared bounds include `traitName` with type
 * arguments matching `requestedTypeArguments` exactly - `resolveTraitBound`'s
 * Forwarded-path counterpart to `requestedTraitArgumentsSatisfied`'s impl-side
 * check, since a still-abstract parameter has no impl to look arguments up
 * on, only its own declared bound list. Must be called with the
 * declaration's own generic-param scope still pushed, same as
 * `declaredGenericParamBounds`, since a bound's own type arguments resolve
 * against that scope (e.g. a declared `T: Convert<U>` naming a sibling
 * parameter). */
function declaredBoundMatchesRequestedArguments(
  ctx: AnalysisContext,
  paramName: string,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[],
): boolean {
  const innermost = ctx.genericParamBoundStack.at(-1);
  const refs = innermost?.get(paramName) ?? [];
  return refs.some((ref) => {
    const resolvedTraitName = lookupTrait(ctx, ref.name) ?? ref.name;
    if (resolvedTraitName !== traitName) return false;
    const declaredTypeArguments = materializeTraitTypeArguments(
      ctx,
      resolvedTraitName,
      ref.typeArguments.map((arg) => resolveSlice1Type(ctx, arg, arg.tokenId)),
      0,
    );
    if (declaredTypeArguments.length !== requestedTypeArguments.length) {
      return false;
    }
    return declaredTypeArguments.every((arg, i) => {
      const requested = requestedTypeArguments[i];
      return requested !== undefined && typesEqual(arg, requested);
    });
  });
}

/**
 * Resolves `type: traitName` to the witness that satisfies it, or `none()`
 * if nothing does. A still-abstract type (the enclosing declaration's own
 * generic parameter) resolves against that declaration's own bound list,
 * since no concrete impl can exist for a type that isn't concrete yet -
 * codegen forwards the enclosing function's own received witness for it
 * instead of looking one up here. A parameterized request
 * (`requestedTypeArguments` non-empty) must match one declared bound's own
 * type arguments exactly (`declaredBoundMatchesRequestedArguments`) -
 * supertrait implication is skipped in that case, since this codebase's
 * trait model never carries type arguments through a supertrait chain
 * (`RegisteredTrait.supertraits` is bare names), so there is nothing to
 * check a parameterized request against past the directly declared bound.
 */
export function resolveTraitBound(
  ctx: AnalysisContext,
  type: Semantics.Type,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[] = [],
): Option<WitnessRef> {
  if (type.kind === "NamedType" && type.path.segments.length === 1) {
    const paramName = type.path.segments[0];
    if (paramName !== undefined && isDeclaredGenericParam(ctx, paramName)) {
      const satisfied =
        requestedTypeArguments.length === 0
          ? boundsImplyTrait(
              ctx,
              declaredGenericParamBounds(ctx, paramName),
              traitName,
            )
          : declaredBoundMatchesRequestedArguments(
              ctx,
              paramName,
              traitName,
              requestedTypeArguments,
            );
      return satisfied
        ? some({
            kind: "Forwarded",
            traitName: bareTypeName(traitName),
            paramName,
            typeArguments: requestedTypeArguments,
          })
        : none();
    }
  }
  if (requestedTypeArguments.length === 0) {
    const primitiveWitness = resolvePrimitiveTraitBound(ctx, type, traitName);
    if (isSome(primitiveWitness)) return primitiveWitness;
  }
  return resolveTraitBoundForTypeName(
    ctx,
    type,
    traitName,
    requestedTypeArguments,
  );
}

/** A primitive argument satisfies the prelude `PartialEq`/`Eq` (any type
 * comparable with `==`, all but the floats for `Eq` - see
 * `primitiveImplementsEq`) and `PartialOrd`/`Ord` (any type comparable with
 * `<`, all but the floats for `Ord` - see `primitiveImplementsOrd`) with no
 * impl, via a codegen-synthesized witness. Only the prelude's own traits
 * count - a block-local trait of the same name resolves through the normal
 * impl path. */
function resolvePrimitiveTraitBound(
  ctx: AnalysisContext,
  type: Semantics.Type,
  traitName: string,
): Option<WitnessRef> {
  const satisfies =
    (traitName === lookupPreludeTrait(ctx, "PartialEq") &&
      hasCapability(type, "equality")) ||
    (traitName === lookupPreludeTrait(ctx, "Eq") &&
      primitiveImplementsEq(type)) ||
    (traitName === lookupPreludeTrait(ctx, "PartialOrd") &&
      hasCapability(type, "ordering")) ||
    (traitName === lookupPreludeTrait(ctx, "Ord") &&
      primitiveImplementsOrd(type));
  return satisfies
    ? some({ kind: "Primitive", traitName: bareTypeName(traitName) })
    : none();
}

/**
 * Whether `requiredTrait` is satisfied by `declaredBounds`, directly or
 * transitively through a supertrait chain - `trait Ord: Eq` means a
 * directly-declared `T: Ord` bound already implies `T: Eq`, so an abstract
 * parameter's own bound list alone isn't enough to check against.
 */
export function boundsImplyTrait(
  ctx: AnalysisContext,
  declaredBounds: readonly string[],
  requiredTrait: string,
  visiting: ReadonlySet<string> = new Set(),
): boolean {
  return declaredBounds.some((bound) => {
    if (bound === requiredTrait) return true;
    if (visiting.has(bound)) return false;
    const supertraits = ctx.traitRegistry.get(bound)?.supertraits ?? [];
    return boundsImplyTrait(
      ctx,
      supertraits,
      requiredTrait,
      new Set(visiting).add(bound),
    );
  });
}

/** The cycle-guard key for a `typeName<receiverTypeArguments>:
 * traitName<requestedTypeArguments>` bound resolution, shared by
 * `findRegisteredImpl` and `resolveTraitBoundForTypeName`'s own separate
 * `visiting` sets. Folds in both instantiations, not just the bare names -
 * a bare-name key would conflate a blanket impl's own chain from
 * `Convert<i32>` to a required `Convert<str>` bound as "already visiting
 * P::Convert" and reject it as cyclic, even though the two are unrelated
 * instantiations and the chain is perfectly acyclic. */
function boundVisitingKey(
  receiverType: Semantics.Type,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[],
): string {
  return `${monomorphizedTypeIdentity(receiverType)}::${monomorphizeIdentity(traitName, requestedTypeArguments)}`;
}

/** A blanket impl's own bound arguments (`impl<T: Convert<T>> Show for T`'s
 * `Convert<T>`) are declared against the impl's own abstract parameters, not
 * the concrete type being tested - substituting `receiverType` in for the
 * target parameter (`impl.targetTypeName`, a blanket impl's own bare
 * parameter name) is what makes a self-referential bound like this resolve
 * against `impl Convert<P> for P` instead of futilely requesting the
 * never-registered `Convert<T>`. `knownBindings` folds in whatever the
 * caller's own trait-argument unification already bound - `impl<T:
 * Convert<U>, U> Show<U> for T` resolving `P: Show<i32>` already binds `U`
 * to `i32` from `Show`'s own argument; without carrying that binding here
 * too, the recursive bound check would request the never-registered
 * `Convert<U>` instead of `Convert<i32>`. */
export function substituteBlanketBoundArguments(
  impl: RegisteredImpl,
  receiverType: Semantics.Type,
  typeArguments: readonly Semantics.Type[],
  knownBindings: ReadonlyMap<string, Semantics.Type> = new Map(),
): readonly Semantics.Type[] {
  const bindings: GenericBindings = new Map(
    [...knownBindings].map(([name, type]) => [name, { type, tokenId: 0 }]),
  );
  bindings.set(impl.targetTypeName, { type: receiverType, tokenId: 0 });
  return typeArguments.map((arg) => substituteGenericType(arg, bindings));
}

/**
 * Finds the registered impl satisfying `receiverType: traitName<requestedTypeArguments>`
 * - a concrete registered impl, or a blanket impl whose own bound is
 * satisfied (checked recursively, since a blanket impl's own `A` in
 * `impl<T: A> B for T` may itself be satisfied only through another blanket
 * impl). `receiverType` is always concrete here, so this never revisits
 * `resolveTraitBound`'s abstract-parameter case. Shared by
 * `resolveTraitBoundForTypeName` (builds a witness from the result) and
 * `resolveAssociatedTypeViaSupertrait` (reads the impl's own
 * associated-type definitions instead, always for an unparameterized
 * trait). `outBindings`, when given, is filled with the winning candidate's
 * own generic-parameter bindings (target plus any bound from its trait
 * arguments) - a caller composing or substituting that impl's own further
 * bounds needs these, not just the impl itself.
 */
/** `findRegisteredImpl`'s own non-blanket branch, split out to keep that
 * function under the complexity cap - a concrete target match alone isn't
 * enough, since the impl's own bound (`impl<T: Marker> Trait for
 * Wrapper<T>`'s `T: Marker`) can still be false for the receiver's matched
 * target argument. */
function nonBlanketImplMatches(
  ctx: AnalysisContext,
  impl: RegisteredImpl,
  typeName: string,
  receiverTypeArguments: readonly Semantics.Type[],
  bindings: Map<string, Semantics.Type>,
): boolean {
  return (
    impl.targetTypeName === typeName &&
    requestedTraitArgumentsSatisfied(
      impl.targetTypeArguments,
      receiverTypeArguments,
      bindings,
    ) &&
    isSome(
      resolveImplBoundWitnesses(
        ctx,
        bindings,
        impl.genericParamBounds,
        impl.implGenericParamPositions,
      ),
    )
  );
}

export function findRegisteredImpl(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[] = [],
  visiting: ReadonlySet<string> = new Set(),
  outBindings?: Map<string, Semantics.Type>,
): RegisteredImpl | undefined {
  const typeName = typeIdentity(receiverType);
  const receiverTypeArguments = nominalTypeArguments(receiverType);
  const key = boundVisitingKey(receiverType, traitName, requestedTypeArguments);
  if (visiting.has(key)) return undefined;
  const nextVisiting = new Set(visiting).add(key);
  for (const impl of ctx.implRegistry) {
    if (impl.traitName !== traitName) continue;
    const bindings = new Map<string, Semantics.Type>();
    if (
      !requestedTraitArgumentsSatisfied(
        impl.traitTypeArguments,
        requestedTypeArguments,
        bindings,
      )
    ) {
      continue;
    }
    const matched = !impl.isBlanket
      ? nonBlanketImplMatches(
          ctx,
          impl,
          typeName,
          receiverTypeArguments,
          bindings,
        )
      : blanketImplMatches(ctx, impl, receiverType, bindings, nextVisiting);
    if (!matched) continue;
    for (const [name, type] of bindings) outBindings?.set(name, type);
    return impl;
  }
  return undefined;
}

/** `findRegisteredImpl`'s own blanket-impl branch, split out to keep that
 * function under the complexity cap. A blanket impl's own target is its own
 * bare parameter (`T` in `impl<T> Convert<T> for T`) - it must unify with
 * `receiverType` through the same `bindings` the trait-argument check
 * already populated, or a trait argument bound to something other than the
 * receiver (`impl<T> Convert<T> for T` against `P: Convert<i32>`, `P !=
 * i32`) is wrongly accepted since an unbound target was never checked
 * against anything. `bindings` is also carried into each recursively
 * checked bound (`substituteBlanketBoundArguments`'s own `knownBindings`) -
 * see that function's doc comment for why. */
export function blanketImplMatches(
  ctx: AnalysisContext,
  impl: RegisteredImpl,
  receiverType: Semantics.Type,
  bindings: Map<string, Semantics.Type>,
  visiting: ReadonlySet<string>,
): boolean {
  if (
    !slotSatisfiesType(
      { kind: "Wildcard", paramName: impl.targetTypeName },
      receiverType,
      bindings,
    )
  ) {
    return false;
  }
  return impl.blanketBounds.every(
    (bound) =>
      findRegisteredImpl(
        ctx,
        receiverType,
        bound.name,
        substituteBlanketBoundArguments(
          impl,
          receiverType,
          bound.typeArguments,
          bindings,
        ),
        visiting,
      ) !== undefined,
  );
}

/** The concrete type's own witness for each of a blanket impl's own bounds
 * (`impl<T: A + B> Trait for T` needs both A's and B's), recursively -
 * mirrors `findRegisteredImpl`'s cycle guard, since a bound may itself be
 * satisfied only through another blanket impl. `undefined` only on a
 * genuine cycle; by the time this runs, `findRegisteredImpl` has already
 * confirmed every bound is satisfied (via the identical substitution this
 * applies), so an ordinary (non-cyclic) blanket chain always composes
 * successfully here. */
function composeBlanketBoundWitnesses(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  impl: RegisteredImpl,
  bindings: ReadonlyMap<string, Semantics.Type>,
  visiting: ReadonlySet<string>,
): readonly WitnessRef[] | undefined {
  const witnesses: WitnessRef[] = [];
  for (const bound of impl.blanketBounds) {
    const witness = resolveTraitBoundForTypeName(
      ctx,
      receiverType,
      bound.name,
      substituteBlanketBoundArguments(
        impl,
        receiverType,
        bound.typeArguments,
        bindings,
      ),
      visiting,
    );
    if (!isSome(witness)) return undefined;
    witnesses.push(witness.value);
  }
  return witnesses;
}

/** The real, usable witness for `typeName: traitName` - an `Impl` ref for a
 * concrete impl, or a `Composed` ref for a blanket one, built by recursively
 * resolving each of the blanket impl's own bounds against the same concrete
 * `typeName` (never the blanket's own abstract parameter). `visiting` guards
 * against a cyclic blanket-bound chain the same way `findRegisteredImpl`'s
 * own internal recursion does - a fresh cycle-guard, not shared with that
 * one, since this walk is composing witnesses rather than just checking
 * satisfiability. */
export function resolveTraitBoundForTypeName(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[] = [],
  visiting: ReadonlySet<string> = new Set(),
): Option<WitnessRef> {
  const typeName = typeIdentity(receiverType);
  const key = boundVisitingKey(receiverType, traitName, requestedTypeArguments);
  if (visiting.has(key)) return none();
  const nextVisiting = new Set(visiting).add(key);
  const outBindings = new Map<string, Semantics.Type>();
  const impl = findRegisteredImpl(
    ctx,
    receiverType,
    traitName,
    requestedTypeArguments,
    new Set(),
    outBindings,
  );
  if (impl === undefined) return none();
  const monomorphizedTypeId = monomorphizedTypeIdentity(receiverType);
  // Keyed off the matched impl's own declared trait arguments, not the
  // caller's (possibly empty/unspecified) request - `Tag<i32>` and
  // `Tag<str>` need to be two distinct hoisted-witness identities for the
  // same target, since coherence allows a concrete type to implement the
  // same parameterized trait more than once, and a plain concrete-receiver
  // call site (`p.tag()`) never has a specific request to fall back on.
  const traitInstanceId = targetArgSlotsIdentity(
    traitName,
    impl.traitTypeArguments,
  );
  if (impl.isBlanket) {
    const boundWitnesses = composeBlanketBoundWitnesses(
      ctx,
      receiverType,
      impl,
      outBindings,
      nextVisiting,
    );
    if (boundWitnesses === undefined) return none();
    return some({
      kind: "Composed",
      traitName: bareTypeName(traitName),
      traitId: traitInstanceId,
      typeName: bareTypeName(typeName),
      typeId: monomorphizedTypeId,
      implTokenId: impl.tokenId,
      methods: witnessMethods(
        ctx,
        traitName,
        receiverType,
        requestedTypeArguments,
      ),
      boundWitnesses,
    });
  }
  // A non-blanket impl's free function is emitted once under its own
  // declared target pattern (`Wrapper<T>` for `impl<T> Clone for
  // Wrapper<T>`), shared across every instantiation - keying `typeId` by
  // the receiver's own concrete args instead (`Wrapper<Num>`) would mismatch
  // that reservation for any impl whose target isn't fully concrete, the
  // same collision class the trait-argument fold above already closed.
  const implTargetInstanceId = targetArgSlotsIdentity(
    typeName,
    impl.targetTypeArguments,
  );
  return some({
    kind: "Impl",
    traitName: bareTypeName(traitName),
    traitId: traitInstanceId,
    typeName: bareTypeName(typeName),
    typeId: implTargetInstanceId,
    implTokenId: impl.tokenId,
    methods: witnessMethods(
      ctx,
      traitName,
      receiverType,
      requestedTypeArguments,
    ),
  });
}

/** `Self::assocName` inside an impl, when the impl's own definitions don't
 * have it directly - searches `traitName`'s own supertraits for the one
 * that actually declares `assocName`, then reads *that* trait's own
 * separately registered impl for the same `targetType` (not this impl -
 * a supertrait's associated type is defined wherever the supertrait itself
 * is implemented, never required to be repeated in a subtrait's own impl
 * body, the same way a supertrait's methods aren't). `undefined` covers
 * every way this can fail to resolve (no declaring trait, ambiguous, or no
 * such impl registered) - the caller's existing "not found" error already
 * covers all of them without needing to tell them apart. */
export function resolveAssociatedTypeViaSupertrait(
  ctx: AnalysisContext,
  traitName: string,
  targetType: Semantics.Type,
  assocName: string,
): Semantics.Type | undefined {
  const result = resolveAssociatedTypeTrait(ctx, [traitName], assocName);
  if (result.kind !== "Found") return undefined;
  const impl = findRegisteredImpl(ctx, targetType, result.traitName, []);
  return impl?.associatedTypeDefs.get(assocName);
}

/** Every method a `receiverType: traitId<requestedTypeArguments>` witness
 * carries, flattened across `traitId`'s supertrait chain (cycle-guarded,
 * deduplicated by method name - the nearest trait in the chain wins). A
 * supertrait method's `source` consults *that* supertrait's own impl for
 * `receiverType` - always requested unparameterized, since this codebase's
 * trait model doesn't carry type arguments through a supertrait chain (see
 * `boundsImplyTrait`'s own doc comment). */
function witnessMethods(
  ctx: AnalysisContext,
  traitId: string,
  receiverType: Semantics.Type,
  requestedTypeArguments: readonly Semantics.Type[] = [],
): readonly WitnessMethod[] {
  const byName = new Map<string, WitnessMethod>();
  collectWitnessMethods(
    ctx,
    traitId,
    receiverType,
    requestedTypeArguments,
    new Set(),
    byName,
  );
  return [...byName.values()];
}

/** A method's own blanket-impl bound witnesses, when the impl providing it
 * is itself blanket - `none()` for a concretely-provided or default-sourced
 * method. `impl`'s own bounds are already confirmed satisfiable (the
 * caller's own `findRegisteredImpl` lookup found `impl` in the first place,
 * which recursively checks exactly this), so `composeBlanketBoundWitnesses`
 * failing here would mean that invariant broke, not a real "unsatisfied"
 * case to recover from. */
function blanketMethodBoundWitnesses(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  isImplProvided: boolean,
  impl: RegisteredImpl | undefined,
  bindings: ReadonlyMap<string, Semantics.Type>,
): Option<readonly WitnessRef[]> {
  if (!isImplProvided || !impl?.isBlanket) return none();
  const boundWitnesses = composeBlanketBoundWitnesses(
    ctx,
    receiverType,
    impl,
    bindings,
    new Set(),
  );
  assert(
    boundWitnesses !== undefined,
    "ICE: a blanket impl's own bounds failed to compose after findRegisteredImpl already confirmed them satisfied",
  );
  return some(boundWitnesses);
}

/** `WitnessMethod.blanketImplScopeId` - `some(...)` under the same condition
 * as `blanketMethodBoundWitnesses`, so the two always agree on whether a
 * method is blanket-provided. */
function resolveBlanketImplScopeId(
  traitId: string,
  isImplProvided: boolean,
  impl: RegisteredImpl | undefined,
): Option<string> {
  if (!isImplProvided || !impl?.isBlanket) return none();
  return some(targetArgSlotsIdentity(traitId, impl.traitTypeArguments));
}

/** `WitnessMethod.concreteBoundWitnesses` - the mirror case to
 * `blanketMethodBoundWitnesses` for a *concrete, generic* impl's own bound
 * (`impl<T: Marker> Show for Wrapper<T>`'s `T: Marker`). Gated on
 * `implGenericParamPositions` being non-empty, not just `isImplProvided`,
 * so an ordinary non-generic impl (no bounds to ever thread) keeps its
 * simpler direct slot rather than an always-empty closure wrapper. */
function concreteMethodBoundWitnesses(
  ctx: AnalysisContext,
  isImplProvided: boolean,
  impl: RegisteredImpl | undefined,
  bindings: ReadonlyMap<string, Semantics.Type>,
): Option<readonly WitnessRef[]> {
  if (
    !isImplProvided ||
    impl === undefined ||
    impl.isBlanket ||
    impl.implGenericParamPositions.size === 0
  ) {
    return none();
  }
  const boundWitnesses = resolveImplBoundWitnesses(
    ctx,
    bindings,
    impl.genericParamBounds,
    impl.implGenericParamPositions,
  );
  assert(
    isSome(boundWitnesses),
    "ICE: a concrete impl's own bounds failed to resolve after findRegisteredImpl already matched it against this receiver",
  );
  return boundWitnesses;
}

/** `WitnessMethod.concreteImplScopeId` - `some(...)` for a method a
 * *concrete* impl provides, the mirror case to `resolveBlanketImplScopeId`. */
function resolveConcreteImplScopeId(
  receiverType: Semantics.Type,
  traitId: string,
  isImplProvided: boolean,
  impl: RegisteredImpl | undefined,
): Option<string> {
  if (!isImplProvided || impl === undefined || impl.isBlanket) return none();
  return some(
    `${targetArgSlotsIdentity(typeIdentity(receiverType), impl.targetTypeArguments)}#${targetArgSlotsIdentity(traitId, impl.traitTypeArguments)}`,
  );
}

/** Walks one supertrait DAG, filling `byName`. `seen` and `byName` are shared
 * across the whole walk - not copied per branch - so a diamond's shared
 * ancestor is visited (and its methods recorded) exactly once.
 * `requestedTypeArguments` is only ever passed for `traitId` itself, the
 * witness's own directly-requested trait - re-deriving it with an empty
 * request here (instead of the specific instantiation already matched
 * upstream, e.g. `Tag<str>`) could silently pick an earlier, different
 * impl of the same bare trait (`Tag<i32>`) and record the wrong method
 * source/scope. Never threaded into the supertrait recursion below, since a
 * supertrait's own bound is unparameterized here regardless. */
function collectWitnessMethods(
  ctx: AnalysisContext,
  traitId: string,
  receiverType: Semantics.Type,
  requestedTypeArguments: readonly Semantics.Type[],
  seen: Set<string>,
  byName: Map<string, WitnessMethod>,
): void {
  if (seen.has(traitId)) return;
  seen.add(traitId);
  const trait = ctx.traitRegistry.get(traitId);
  if (trait === undefined) return;
  const bindings = new Map<string, Semantics.Type>();
  const impl = findRegisteredImpl(
    ctx,
    receiverType,
    traitId,
    requestedTypeArguments,
    new Set(),
    bindings,
  );
  const bareTrait = bareTypeName(traitId);
  for (const method of trait.methods) {
    if (byName.has(method.name)) continue;
    const isImplProvided =
      !method.isDefault ||
      (impl?.providedMethods.includes(method.name) ?? false);
    let ownWitnessParamCount = 0;
    for (const traits of method.genericParamBounds.values()) {
      ownWitnessParamCount += traits.length;
    }
    byName.set(method.name, {
      name: method.name,
      source: isImplProvided ? "impl" : "default",
      definingTrait: bareTrait,
      definingTraitId: traitId,
      blanketBoundWitnesses: blanketMethodBoundWitnesses(
        ctx,
        receiverType,
        isImplProvided,
        impl,
        bindings,
      ),
      blanketImplScopeId: resolveBlanketImplScopeId(
        traitId,
        isImplProvided,
        impl,
      ),
      concreteImplScopeId: resolveConcreteImplScopeId(
        receiverType,
        traitId,
        isImplProvided,
        impl,
      ),
      concreteBoundWitnesses: concreteMethodBoundWitnesses(
        ctx,
        isImplProvided,
        impl,
        bindings,
      ),
      ownWitnessParamCount,
    });
  }
  for (const supertrait of trait.supertraits) {
    collectWitnessMethods(ctx, supertrait, receiverType, [], seen, byName);
  }
}

/** The bounds a method's own enclosing impl declares, for checks that must
 * only ever see the impl's side - never a method-level bound, even one
 * sharing a shadowed name. A trait-impl method keeps the two separate
 * (`implOnlyGenericParamBounds`); an inherent method's own
 * `genericParamBounds` is still the pre-merged impl+method scope
 * (`indexInherentMethods`'s own gap, not fixed here) and is always empty
 * in the other field, so this picks whichever one actually holds it. */
export function implLevelGenericParamBounds(
  method: IndexedMethod,
): ReadonlyMap<string, readonly Semantics.BoundTraitRef[]> {
  return method.origin.kind === "trait"
    ? method.implOnlyGenericParamBounds
    : method.genericParamBounds;
}

/** Whether every one of an impl's own declared bound(s) - identified by
 * `implGenericParamPositions`'s own keys, never a method's separately-bound
 * `<U>` sharing the same `genericParamBounds` map - is satisfied by
 * `bindings`' already-matched concrete type, returning the resolved
 * witness(es) when it is. A bound unresolvable only because its own
 * position can't be walked (nested behind an array/reference - a known,
 * separate gap) is skipped rather than treated as unsatisfied, since there
 * is nothing to check it against. `none()` on the first bound that *can* be
 * checked and fails - the whole impl doesn't apply, so a partially-resolved
 * witness list would be misleading. */
export function resolveImplBoundWitnesses(
  ctx: AnalysisContext,
  bindings: ReadonlyMap<string, Semantics.Type>,
  genericParamBounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>,
  implGenericParamPositions: ImplGenericParamPositions,
): Option<readonly WitnessRef[]> {
  const generic: GenericBindings = new Map(
    [...bindings].map(([name, type]) => [name, { type, tokenId: 0 }]),
  );
  const witnesses: WitnessRef[] = [];
  for (const paramName of implGenericParamPositions.keys()) {
    const boundType = bindings.get(paramName);
    if (boundType === undefined) continue;
    for (const traitRef of genericParamBounds.get(paramName) ?? []) {
      const witness = resolveTraitBound(
        ctx,
        boundType,
        traitRef.name,
        traitRef.typeArguments.map((arg) =>
          substituteGenericType(arg, generic),
        ),
      );
      if (!isSome(witness)) return none();
      witnesses.push(witness.value);
    }
  }
  return some(witnesses);
}
