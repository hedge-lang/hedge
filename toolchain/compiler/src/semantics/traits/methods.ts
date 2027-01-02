import {
  enumPlaceholder,
  enumTypeOf,
  structPlaceholder,
  structTypeOf,
} from "../declare.js";
import {
  findRegisteredImpl,
  implLevelGenericParamBounds,
  resolveImplBoundWitnesses,
  resolveTraitBoundForTypeName,
  substituteBlanketBoundArguments,
} from "./solver.js";
import {
  classifyTargetArgSlot,
  implGenericParamTargetPositions,
  requestedTraitArgumentsSatisfied,
  resolveTargetTypeArguments,
} from "./slots.js";
import {
  buildImplDecl,
  resolveMethodSignatureTypes,
  resolveSignatureType,
} from "../types/validate.js";
import {
  declaredGenericParamBoundRefs,
  inherentSelfContext,
  resolveBoundNames,
  resolveSelfAwareName,
  resolveSlice1Type,
  toMethodReceiver,
} from "../types/resolve.js";
import {
  involvesGenericParam,
  resolveTargetArgSlotType,
  substituteGenericType,
  substituteSelfType,
  substituteTraitGenericParams,
} from "../substitute.js";
import { reconcileExpressionType } from "../reconcile.js";
import {
  bareTypeName,
  describeType,
  isAbstractSelfType,
  isNominalType,
  isPrimitiveType,
  nominalTypeArguments,
  primitiveTargetType,
  typeIdentity,
} from "../names.js";
import type {
  AnalysisContext,
  DepthedItem,
  GenericBindings,
  ImplGenericParamPositions,
  IndexedMethod,
  AssociatedConst,
  MemberOrigin,
  RegisteredImpl,
  ScopeFrame,
  StructuralScope,
} from "../model.js";
import { checkPosLiteralRange } from "../literals.js";
import type { TargetArgSlot } from "../facts.js";
import {
  abstractGenericParamName,
  currentSelfContext,
  emitError,
  genericParamBoundNames,
  genericParamNames,
  getType,
  isDeclaredGenericParam,
  lookupEnum,
  lookupStruct,
  lookupStructOrEnumType,
  lookupTrait,
  popGenericParams,
  popSelfContext,
  pushGenericParams,
  pushSelfContext,
  resolveTraitIdentity,
  structuralStructOrEnumType,
  constFrames,
  newScopeFrame,
} from "../context.js";
import { type Option, isSome, none, some, mapSome } from "../../option.js";
import { assert } from "../../assert.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

/** Every method of `traitId` and, transitively, of its supertraits. */
export function traitMethodSet(
  ctx: AnalysisContext,
  traitId: string,
  visiting: ReadonlySet<string> = new Set(),
): readonly IndexedMethod[] {
  if (visiting.has(traitId)) return [];
  const trait = ctx.traitRegistry.get(traitId);
  if (trait === undefined) return [];
  const nextVisiting = new Set(visiting).add(traitId);
  const own = trait.methods.map((m): IndexedMethod => ({
    name: m.name,
    receiver: m.receiver,
    params: m.params,
    returnType: m.returnType,
    genericParams: [...trait.genericParams, ...m.genericParams],
    genericParamBounds: m.genericParamBounds,
    implOnlyGenericParamBounds: new Map(),
    implGenericParamPositions: new Map(),
    targetTypeArguments: [],
    ownGenericParams: new Set(m.genericParams),
    origin: { kind: "trait", traitId },
  }));
  const inherited = trait.supertraits.flatMap((s) =>
    traitMethodSet(ctx, s, nextVisiting),
  );
  return [...own, ...inherited];
}

/** `traitMethodSet(ctx, traitId)`, with `traitId`'s own declared generic
 * parameters substituted by `traitTypeArguments` (an abstract receiver's
 * own `T: Convert<i32>` bound, mirroring what `indexTraitImplMethods` does
 * for a concrete impl's `impl Convert<i32> for P`) - never a supertrait's
 * method, since this codebase's trait model doesn't carry type arguments
 * through a supertrait chain (see `boundsImplyTrait`'s own doc comment);
 * `m.origin.traitId === traitId` is what tells a directly-declared method
 * apart from a flattened-in inherited one sharing the same array. */
function instantiatedTraitMethodSet(
  ctx: AnalysisContext,
  traitId: string,
  traitTypeArguments: readonly Semantics.Type[],
): readonly IndexedMethod[] {
  const methods = traitMethodSet(ctx, traitId);
  if (traitTypeArguments.length === 0) return methods;
  const traitGenericParams =
    ctx.traitRegistry.get(traitId)?.genericParams ?? [];
  return methods.map((m) =>
    m.origin.kind === "trait" && m.origin.traitId === traitId
      ? {
          ...m,
          params: m.params.map((p) =>
            substituteTraitGenericParams(
              p,
              traitGenericParams,
              traitTypeArguments,
              m.ownGenericParams,
            ),
          ),
          returnType: substituteTraitGenericParams(
            m.returnType,
            traitGenericParams,
            traitTypeArguments,
            m.ownGenericParams,
          ),
          genericParamBounds: new Map(
            [...m.genericParamBounds].map(([paramName, refs]) => [
              paramName,
              refs.map((ref) => ({
                ...ref,
                typeArguments: ref.typeArguments.map((arg) =>
                  substituteTraitGenericParams(
                    arg,
                    traitGenericParams,
                    traitTypeArguments,
                    m.ownGenericParams,
                  ),
                ),
              })),
            ]),
          ),
        }
      : m,
  );
}

/** A frame holding what `scope` sees and the live frames don't yet: a
 * block-local type or trait, which a method signature can name. */
function structuralFrame(
  ctx: AnalysisContext,
  scope: StructuralScope,
): ScopeFrame {
  const frame = newScopeFrame();
  for (const [name, tokenId] of scope.structs) {
    const item = scope.declarations.get(tokenId);
    if (item?.kind !== "Struct") continue;
    if (lookupStruct(ctx, name)?.name.tokenId === tokenId) continue;
    const type = structTypeOf(name, tokenId, item.generics);
    frame.types.set(name, structPlaceholder(item, type));
  }
  for (const [name, tokenId] of scope.enums) {
    const item = scope.declarations.get(tokenId);
    if (item?.kind !== "Enum") continue;
    if (lookupEnum(ctx, name)?.name.tokenId === tokenId) continue;
    const type = enumTypeOf(name, tokenId, item.generics);
    frame.enums.set(name, enumPlaceholder(item, type));
  }
  for (const [name, tokenId] of scope.traits) frame.traits.set(name, tokenId);
  return frame;
}

export function buildMethodIndex(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
): void {
  // Impls declared side by side share a scope, and so can share its frame.
  const frames = new Map<StructuralScope, ScopeFrame>();
  for (const { item, scope } of allItems) {
    if (item.kind !== "Impl") continue;
    const shallow = buildImplDecl(item);
    if (!isSome(shallow.targetTypeName) || shallow.isBlanket) continue;
    const targetType =
      structuralStructOrEnumType(shallow.targetTypeName.value, scope) ??
      primitiveTargetType(shallow.targetTypeName.value);
    if (targetType === undefined) continue;
    const frame = frames.get(scope) ?? structuralFrame(ctx, scope);
    frames.set(scope, frame);
    const depth = ctx.frames.length;
    ctx.frames.push(...constFrames(ctx, scope), frame);
    const targetId = typeIdentity(targetType);
    const entries = [...(ctx.methodIndex.get(targetId) ?? [])];
    const implGenericNames = new Set(genericParamNames(item.generics));
    const implGenericParamPositions = implGenericParamTargetPositions(
      implGenericNames,
      item.type,
    );
    pushGenericParams(ctx, item.generics, item.whereClause);
    const targetTypeArguments = resolveTargetTypeArguments(
      ctx,
      item.type,
      implGenericNames,
    );
    const resolvedTargetType = resolveConcreteImplTargetType(
      ctx,
      targetType,
      item.type,
    );
    const implGenericParamBounds = resolveBoundNames(
      ctx,
      genericParamBoundNames(item.generics, item.whereClause),
    );
    const traitRefTypeArguments = isSome(item.traitRef)
      ? item.traitRef.value.typeArguments.map((arg) =>
          resolveSlice1Type(ctx, arg, arg.tokenId),
        )
      : [];
    popGenericParams(ctx);
    if (isSome(shallow.traitRef)) {
      const traitId = resolveTraitIdentity(shallow.traitRef.value.name, scope);
      entries.push(
        ...indexTraitImplMethods(
          ctx,
          traitId,
          resolvedTargetType,
          implGenericParamPositions,
          targetTypeArguments,
          implGenericParamBounds,
          traitRefTypeArguments,
        ),
      );
    } else {
      entries.push(
        ...indexInherentMethods(
          ctx,
          item,
          resolvedTargetType,
          implGenericParamPositions,
          targetTypeArguments,
        ),
      );
    }
    ctx.methodIndex.set(targetId, entries);
    const traitId = mapSome(shallow.traitRef, (ref) =>
      resolveTraitIdentity(ref.name, scope),
    );
    indexAssociatedConsts(ctx, item, resolvedTargetType, targetId, traitId);
    ctx.frames.splice(depth);
  }
}

/** `structuralStructOrEnumType`'s bare `{name, typeArguments: []}` widened
 * with the impl's own actually-declared target arguments, resolved under
 * the impl's own pushed generic scope - what `Self` substitutes to inside
 * a method's own signature. Without this, `-> Self` on `impl Pair<i32>` and
 * `impl Pair<str>` both resolve to the struct's bare declaration identity,
 * so a chained call off either one's result (`p.make().tag()`) can't tell
 * which instantiation it's actually looking at and falls back to whichever
 * impl's method happens to be indexed first. */
function resolveConcreteImplTargetType(
  ctx: AnalysisContext,
  structuralTargetType: Semantics.Type,
  itemType: Parser.Type,
): Semantics.Type {
  if (!isNominalType(structuralTargetType) || itemType.kind !== "NamedType") {
    return structuralTargetType;
  }
  return {
    ...structuralTargetType,
    lifetimeArguments: implTargetLifetimes(ctx, itemType),
    typeArguments: itemType.typeArguments.map((arg) =>
      resolveSlice1Type(ctx, arg, arg.tokenId),
    ),
  };
}

/** One slot per lifetime parameter the target declares, naming the lifetime
 * the impl wrote there, so `Self` carries it into a method's signature. */
function implTargetLifetimes(
  ctx: AnalysisContext,
  itemType: Parser.NamedType,
): readonly Option<string>[] {
  const declared = lookupStructOrEnumType(
    ctx,
    itemType.path.segments.join("::"),
  );
  if (declared?.kind !== "StructType" && declared?.kind !== "EnumType") {
    return [];
  }
  return declared.lifetimeArguments.map((slot, index) => {
    const written = itemType.lifetimeArguments[index];
    if (written === undefined) return slot;
    return some(written.name);
  });
}

/** A trait impl's methods, with the trait's abstract `Self` / `Self::Assoc`
 * and the trait's own declared generic parameters (via `traitRefTypeArguments`)
 * rewritten against this impl's concrete target, its own associated-type
 * definitions, and its requested instantiation. A target the structural
 * scope can't resolve to a struct/enum leaves the signatures abstract.
 * `implGenericParamBounds` is the impl's own declared bounds
 * (`impl<T: Bound> Trait for X`) - unlike `indexInherentMethods`, a trait
 * method's shallow signature never went through the impl's own generic
 * scope, so this merges them in here instead of relying on
 * `traitMethodSet`'s already-built `genericParamBounds` to carry them. */
function indexTraitImplMethods(
  ctx: AnalysisContext,
  traitId: string,
  targetType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
  targetTypeArguments: readonly TargetArgSlot[],
  implGenericParamBounds: ReadonlyMap<
    string,
    readonly Semantics.BoundTraitRef[]
  >,
  traitRefTypeArguments: readonly Semantics.Type[] = [],
): readonly IndexedMethod[] {
  const traitMethods = traitMethodSet(ctx, traitId);
  if (!isNominalType(targetType) && !isPrimitiveType(targetType)) {
    return traitMethods;
  }
  const associatedTypes =
    findRegisteredImpl(ctx, targetType, traitId, [])?.associatedTypeDefs ??
    new Map<string, Semantics.Type>();
  const traitGenericParams = ctx.traitRegistry.get(traitId)?.genericParams;
  const substituteTraitMethodType = (
    type: Semantics.Type,
    ownGenericParams: ReadonlySet<string>,
  ): Semantics.Type =>
    substituteSelfType(
      traitGenericParams === undefined
        ? type
        : substituteTraitGenericParams(
            type,
            traitGenericParams,
            traitRefTypeArguments,
            ownGenericParams,
          ),
      targetType,
      associatedTypes,
    );
  return traitMethods.map((m): IndexedMethod => ({
    ...m,
    params: m.params.map((p) =>
      substituteTraitMethodType(p, m.ownGenericParams),
    ),
    returnType: substituteTraitMethodType(m.returnType, m.ownGenericParams),
    implGenericParamPositions,
    targetTypeArguments,
    implOnlyGenericParamBounds: new Map(
      [...implGenericParamBounds].filter(
        ([name]) => !m.ownGenericParams.has(name),
      ),
    ),
  }));
}

function indexAssociatedConsts(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  targetType: Semantics.Type,
  targetId: string,
  traitId: Option<string>,
): void {
  const originOf = (decl: Parser.ConstDecl): MemberOrigin => {
    if (isSome(traitId)) return { kind: "trait", traitId: traitId.value };
    return {
      kind: "inherent",
      declared: { visibility: decl.visibility, module: ctx.modulePath },
    };
  };
  const consts = item.items.filter(
    (decl): decl is Parser.ConstDecl => decl.kind === "Const",
  );
  if (consts.length === 0) return;
  pushSelfContext(ctx, inherentSelfContext(targetType));
  const byName =
    ctx.assocConstIndex.get(targetId) ?? new Map<string, AssociatedConst>();
  for (const decl of consts) {
    byName.set(decl.name.text, {
      type: resolveSlice1Type(ctx, decl.type, decl.type.tokenId),
      origin: originOf(decl),
    });
  }
  ctx.assocConstIndex.set(targetId, byName);
  popSelfContext(ctx);
}

function indexInherentMethods(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  targetType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
  targetTypeArguments: readonly TargetArgSlot[],
): readonly IndexedMethod[] {
  pushSelfContext(ctx, inherentSelfContext(targetType));
  const implGenerics = genericParamNames(item.generics);
  const methods = item.items.flatMap((decl): readonly IndexedMethod[] => {
    if (decl.kind !== "Function") return [];
    const { params, returnType, genericParamBounds } =
      resolveMethodSignatureTypes(
        ctx,
        item.generics,
        item.whereClause,
        decl.signature,
        resolveSignatureType,
      );
    return [
      {
        name: decl.signature.name.text,
        receiver: toMethodReceiver(decl.signature.receiver),
        params,
        returnType,
        genericParams: [
          ...implGenerics,
          ...genericParamNames(decl.signature.generics),
        ],
        genericParamBounds,
        implOnlyGenericParamBounds: new Map(),
        implGenericParamPositions,
        targetTypeArguments,
        ownGenericParams: new Set(genericParamNames(decl.signature.generics)),
        origin: {
          kind: "inherent",
          declared: {
            visibility: decl.signature.visibility,
            module: ctx.modulePath,
          },
        },
      },
    ];
  });
  popSelfContext(ctx);
  return methods;
}

/** The method candidates for a receiver type: concrete struct/enum types
 * consult `methodIndex`, a `dyn Trait` or bounded generic parameter consults
 * the trait method set directly. */
function methodCandidates(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
): readonly IndexedMethod[] {
  if (receiverType.kind === "DynType") {
    return traitMethodSet(ctx, receiverType.traitId);
  }
  if (
    receiverType.kind === "NamedType" &&
    receiverType.path.segments.length === 1
  ) {
    const name = receiverType.path.segments[0] ?? "";
    const selfContext = currentSelfContext(ctx);
    if (name === "Self" && selfContext?.kind === "Trait") {
      return traitMethodSet(ctx, selfContext.traitName);
    }
    if (isDeclaredGenericParam(ctx, name)) {
      return declaredGenericParamBoundRefs(ctx, name).flatMap((ref) =>
        instantiatedTraitMethodSet(ctx, ref.traitName, ref.typeArguments),
      );
    }
  }
  if (isNominalType(receiverType)) {
    return methodCandidatesForNominalType(ctx, receiverType);
  }
  return ctx.methodIndex.get(typeIdentity(receiverType)) ?? [];
}

/** `methodCandidates`' concrete-receiver path: `methodIndex`'s per-base-name
 * bucket (which holds every impl of every instantiation of that base type,
 * since it's keyed by bare name) plus any applicable blanket-impl methods,
 * filtered down to the entries whose own impl's target-argument slots are
 * actually satisfied by the receiver's own concrete type arguments - what
 * keeps a `Pair<i32>` receiver from picking up `impl Draw for Pair<str>`'s
 * methods, or vice versa. The match against a *generic* impl's own slots
 * (`impl<A: Convert<B>, B> Pair<A, B>`) binds the impl's own parameters to
 * the receiver's own concrete arguments (`A -> P`, `B -> i32`) - substituted
 * into the returned method via `substituteIndexedMethodBindings`, or a
 * generic impl's indexed signature (and its own `genericParamBounds`, e.g.
 * `A: Convert<B>`) would stay abstract at this concrete call site. */
export function methodCandidatesForNominalType(
  ctx: AnalysisContext,
  receiverType: Semantics.StructType | Semantics.EnumType,
): readonly IndexedMethod[] {
  const indexed = ctx.methodIndex.get(typeIdentity(receiverType)) ?? [];
  const candidates = [
    ...indexed,
    ...blanketMethodCandidates(ctx, receiverType),
  ];
  return candidates.flatMap((m) => {
    const bindings = new Map<string, Semantics.Type>();
    if (
      !requestedTraitArgumentsSatisfied(
        m.targetTypeArguments,
        receiverType.typeArguments,
        bindings,
      )
    ) {
      return [];
    }
    if (
      !isSome(
        resolveImplBoundWitnesses(
          ctx,
          bindings,
          implLevelGenericParamBounds(m),
          m.implGenericParamPositions,
        ),
      )
    ) {
      return [];
    }
    return [substituteIndexedMethodBindings(m, bindings)];
  });
}

/** Folds `bindings` (an impl's own generic parameters, bound to the
 * receiver's own concrete type arguments by `methodCandidatesForNominalType`'s
 * own match) into one indexed method's `params`, `returnType`, and each of
 * its own `genericParamBounds`' `typeArguments` - the method-level bound's
 * own trait arguments (`A: Convert<B>`'s `B`) need this exactly as much as
 * the signature itself does, or `recordMethodCallWitnesses` resolves the
 * witness for the impl's still-abstract parameter instead of the receiver's
 * concrete one. A no-op passthrough when nothing was bound (the common,
 * non-generic-impl case). */
function substituteIndexedMethodBindings(
  method: IndexedMethod,
  bindings: ReadonlyMap<string, Semantics.Type>,
): IndexedMethod {
  if (bindings.size === 0) return method;
  // A binding whose name the method itself redeclares (`impl<T> Pair<T> {
  // fn get<T>(&self, x: T) -> T { x } }`'s two `T`s are unrelated) must not
  // substitute - every occurrence of that bare name inside this method's own
  // signature is the method's own shadowing parameter, never the impl's.
  const generic: GenericBindings = new Map(
    [...bindings]
      .filter(([name]) => !method.ownGenericParams.has(name))
      .map(([name, type]) => [name, { type, tokenId: 0 }]),
  );
  const substituteBoundsTypeArguments = (
    bounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>,
  ): ReadonlyMap<string, readonly Semantics.BoundTraitRef[]> =>
    new Map(
      [...bounds].map(([paramName, refs]) => [
        paramName,
        refs.map((ref) => ({
          ...ref,
          typeArguments: ref.typeArguments.map((arg) =>
            substituteGenericType(arg, generic),
          ),
        })),
      ]),
    );
  return {
    ...method,
    params: method.params.map((p) => substituteGenericType(p, generic)),
    returnType: substituteGenericType(method.returnType, generic),
    genericParamBounds: substituteBoundsTypeArguments(
      method.genericParamBounds,
    ),
    implOnlyGenericParamBounds: substituteBoundsTypeArguments(
      method.implOnlyGenericParamBounds,
    ),
  };
}

function offersMethodsTo(
  impl: RegisteredImpl,
  receiverType: Semantics.Type,
): boolean {
  if (!isSome(impl.methodReceivers)) return true;
  return impl.methodReceivers.value.has(typeIdentity(receiverType));
}

/** Every method a blanket impl (`impl<T: Bound> Trait for T`) provides for
 * `receiverType`, once per trait (coherence guarantees at most one blanket
 * impl per trait) - `buildMethodIndex` never adds these to `methodIndex`
 * itself, since whether a blanket impl applies depends on the receiver's own
 * bound, not on anything knowable at index-build time. Bound satisfaction is
 * `findRegisteredImpl`'s own job (already recursive/blanket-aware); this
 * only asks it per blanket impl in the registry. `targetTypeArguments` on
 * the returned entries is classified purely-concrete (`receiverType` is
 * already a real instantiation here, never the blanket impl's own bare `T`),
 * so `methodCandidatesForNominalType`'s own filter is a trivial match.
 * The matched impl's own declared trait arguments (`impl<T> Convert<i32> for
 * T`'s `[i32]`), resolved back from `TargetArgSlot` via
 * `resolveTargetArgSlotType` using the target-match's own bindings, are
 * threaded into `indexTraitImplMethods` as `traitRefTypeArguments` so a
 * method whose signature references the trait's own generic parameter
 * (`fn convert(&self) -> T` where `T` is `Convert`'s declared parameter, not
 * the impl's) resolves to the requested instantiation instead of staying
 * abstract. */
function blanketMethodCandidates(
  ctx: AnalysisContext,
  receiverType: Semantics.StructType | Semantics.EnumType,
): readonly IndexedMethod[] {
  const targetTypeArguments = receiverType.typeArguments.map((arg) =>
    classifyTargetArgSlot(arg, new Set()),
  );
  const seenTraits = new Set<string>();
  const result: IndexedMethod[] = [];
  for (const impl of ctx.implRegistry) {
    if (!impl.isBlanket || seenTraits.has(impl.traitName)) continue;
    if (!offersMethodsTo(impl, receiverType)) continue;
    seenTraits.add(impl.traitName);
    const outBindings = new Map<string, Semantics.Type>();
    if (
      findRegisteredImpl(
        ctx,
        receiverType,
        impl.traitName,
        [],
        new Set(),
        outBindings,
      ) === undefined
    ) {
      continue;
    }
    const traitRefTypeArguments = impl.traitTypeArguments.map((slot) =>
      resolveTargetArgSlotType(slot, outBindings, impl.tokenId),
    );
    result.push(
      ...indexTraitImplMethods(
        ctx,
        impl.traitName,
        receiverType,
        new Map(),
        targetTypeArguments,
        new Map(),
        traitRefTypeArguments,
      ),
    );
  }
  return result;
}

/** Every registered impl of `traitName` (bare) applicable to a receiver of
 * `typeName<receiverTypeArguments>` - concrete (target matches exactly) or
 * blanket (own bound satisfiable for this receiver, mirroring
 * `findRegisteredImpl`'s own recursive blanket check) - the per-instantiation
 * impl count `resolveMethodCall` needs to detect an ambiguity `methodIndex`/
 * `traitMethodSet` can't see on their own, since both resolve a trait's
 * methods once per trait declaration, not once per impl. Two impls of the
 * same parameterized trait applicable to the same receiver (`impl Tag<i32>
 * for P` + `impl Tag<str> for P`, or two unconstrained blanket impls
 * `impl<T> Tag<i32> for T` + `impl<T> Tag<str> for T` - coherence allows
 * both, since their own trait arguments differ) look identical to a
 * single-impl case there. */
function applicableImplsForReceiver(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  traitName: string,
): readonly RegisteredImpl[] {
  const typeName = typeIdentity(receiverType);
  const receiverTypeArguments = nominalTypeArguments(receiverType);
  return ctx.implRegistry.filter((impl) => {
    if (impl.traitName !== traitName) return false;
    if (!impl.isBlanket) {
      if (impl.targetTypeName !== typeName) return false;
      const bindings = new Map<string, Semantics.Type>();
      if (
        !requestedTraitArgumentsSatisfied(
          impl.targetTypeArguments,
          receiverTypeArguments,
          bindings,
        )
      ) {
        return false;
      }
      return isSome(
        resolveImplBoundWitnesses(
          ctx,
          bindings,
          impl.genericParamBounds,
          impl.implGenericParamPositions,
        ),
      );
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
          ),
        ) !== undefined,
    );
  });
}

/** How many of `receiverType`'s own applicable instantiations of `traitId`
 * provide the method being resolved - `resolveMethodCall`'s own ambiguity
 * check needs this for both a concrete receiver (counting registered impls,
 * via `applicableImplsForReceiver`) and an abstract bounded one (counting
 * the declared bound list's own entries naming `traitId`, e.g. `U: Tag<i32>
 * + Tag<str>`) - a receiver that's neither never has more than one
 * instantiation to begin with. */
function applicableInstantiationCount(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  traitId: string,
): number {
  if (isNominalType(receiverType)) {
    return applicableImplsForReceiver(ctx, receiverType, traitId).length;
  }
  const paramName = abstractGenericParamName(ctx, receiverType);
  if (paramName === undefined) return 1;
  return declaredGenericParamBoundRefs(ctx, paramName).filter(
    (ref) => ref.traitName === traitId,
  ).length;
}

/** Rust's method-resolution precedence: an inherent method shadows a
 * same-named trait method silently; a name shared by two or more implemented
 * traits with no inherent method is ambiguous. */
export function resolveMethodCall(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  methodName: string,
  tokenId: number,
): IndexedMethod | undefined {
  const named = methodCandidates(ctx, receiverType).filter(
    (m) => m.name === methodName && isSome(m.receiver),
  );
  const inherent = named.find((m) => m.origin.kind === "inherent");
  if (inherent !== undefined) return inherent;
  const traitMatches = named.filter((m) => m.origin.kind === "trait");
  const traitIds = [
    ...new Set(
      traitMatches.flatMap((m) =>
        m.origin.kind === "trait" ? [m.origin.traitId] : [],
      ),
    ),
  ];
  const typeName = bareTypeName(typeIdentity(receiverType));
  const [onlyTraitId] = traitIds;
  if (traitIds.length === 1 && onlyTraitId !== undefined) {
    if (applicableInstantiationCount(ctx, receiverType, onlyTraitId) > 1) {
      emitError(
        ctx,
        {
          kind: "SemAmbiguousTraitInstantiation",
          method: methodName,
          typeName,
          trait: bareTypeName(onlyTraitId),
        },
        tokenId,
      );
      return undefined;
    }
    return traitMatches[0];
  }
  if (traitIds.length === 0) {
    emitError(
      ctx,
      { kind: "SemNoMethodOnType", method: methodName, typeName },
      tokenId,
    );
    return undefined;
  }
  emitError(
    ctx,
    {
      kind: "SemAmbiguousMethod",
      method: methodName,
      typeName,
      traits: traitIds
        .map((id) => bareTypeName(id))
        .sort((a, b) => a.localeCompare(b)),
    },
    tokenId,
  );
  return undefined;
}

export function checkMethodCallArgs(
  ctx: AnalysisContext,
  callTokenId: number,
  methodName: string,
  params: readonly Semantics.Type[],
  genericParams: readonly string[],
  args: readonly Semantics.Expression[],
): readonly Semantics.Expression[] {
  if (params.length !== args.length) {
    emitError(
      ctx,
      {
        kind: "SemConstructorArgCountMismatch",
        calleeKind: "method",
        name: methodName,
        expected: params.length,
        count: args.length,
      },
      callTokenId,
    );
    return args;
  }
  const genericNames = new Set(genericParams);
  return args.map((arg, i) => {
    const param = params[i];
    if (param === undefined) return arg;
    if (involvesGenericParam(param, genericNames)) return arg;
    const { expr, mismatch } = reconcileExpressionType(
      ctx,
      arg,
      param,
      arg.tokenId,
    );
    if (expr.kind === "IntLiteral") checkPosLiteralRange(ctx, expr, param);
    if (mismatch) {
      emitError(
        ctx,
        {
          kind: "SemArgumentTypeMismatch",
          argIndex: i + 1,
          calleeKind: "method",
          calleeName: methodName,
          expected: describeType(param),
          found: describeType(getType(arg)),
        },
        arg.tokenId,
      );
    }
    return expr;
  });
}

/** A UFCS call (`Trait::m(receiver, ...rest)` / `Type::m(receiver, ...rest)`):
 * the receiver fills the first argument slot, so the total expected count is
 * one more than the signature's own parameters. The receiver argument itself
 * is not type-checked here (verifying it implements the trait is a separate
 * concern); the rest are checked and coerced. */
function checkUfcsCallArgs(
  ctx: AnalysisContext,
  callTokenId: number,
  methodName: string,
  method: IndexedMethod,
  args: readonly Semantics.Expression[],
): readonly Semantics.Expression[] {
  if (args.length !== method.params.length + 1) {
    emitError(
      ctx,
      {
        kind: "SemConstructorArgCountMismatch",
        calleeKind: "method",
        name: methodName,
        expected: method.params.length + 1,
        count: args.length,
      },
      callTokenId,
    );
    return args;
  }
  const [receiverArg, ...rest] = args;
  assert(
    receiverArg !== undefined,
    "arity check guarantees a receiver argument",
  );
  const checkedRest = checkMethodCallArgs(
    ctx,
    callTokenId,
    methodName,
    method.params,
    method.genericParams,
    rest,
  );
  return [receiverArg, ...checkedRest];
}

/** Checks a resolved associated call's arguments, treating a method (one with
 * a receiver) as a UFCS call and an associated function as a plain call. */
function checkAssociatedCallArgs(
  ctx: AnalysisContext,
  callTokenId: number,
  name: string,
  method: IndexedMethod,
  args: readonly Semantics.Expression[],
): readonly Semantics.Expression[] {
  return isSome(method.receiver)
    ? checkUfcsCallArgs(ctx, callTokenId, name, method, args)
    : checkMethodCallArgs(
        ctx,
        callTokenId,
        name,
        method.params,
        method.genericParams,
        args,
      );
}

/** `-> Self` on a `dyn` receiver, or on a bound generic parameter dispatched
 * through its witness, yields another value of that same receiver type -
 * re-wrapped with the receiver's witness in codegen. A concrete nominal
 * receiver's method return type is already substituted at impl-analysis
 * time and never carries a literal `Self` here. */
export function methodCallResultType(
  receiverType: Semantics.Type,
  methodReturnType: Semantics.Type,
): Semantics.Type {
  const selfRooted =
    receiverType.kind === "DynType" || receiverType.kind === "NamedType";
  return selfRooted && isAbstractSelfType(methodReturnType)
    ? receiverType
    : methodReturnType;
}

type AssocHead =
  | {
      readonly kind: "type";
      readonly typeId: string;
      readonly bareName: string;
      /** An enum head with no matching associated item is most likely a
       * variant, so the caller yields to enum-variant resolution instead of
       * reporting a missing associated item. */
      readonly isEnum: boolean;
    }
  | {
      readonly kind: "trait";
      readonly traitId: string;
      readonly bareName: string;
    };

/** Resolves a 2-segment path's head for associated-item lookup: a struct or
 * enum name, `Self` (the enclosing impl's concrete target, or the enclosing
 * trait itself), or a trait name. */
function resolveAssocHead(
  ctx: AnalysisContext,
  head: string,
): AssocHead | undefined {
  const selfContext = currentSelfContext(ctx);
  if (head === "Self" && selfContext?.kind === "Trait") {
    return { kind: "trait", traitId: selfContext.traitName, bareName: "Self" };
  }
  const bare = resolveSelfAwareName(ctx, head);
  if (bare !== undefined) {
    const decl = lookupStruct(ctx, bare) ?? lookupEnum(ctx, bare);
    if (decl !== undefined) {
      const typeId = typeIdentity(decl.type);
      return {
        kind: "type",
        typeId,
        bareName: bareTypeName(typeId),
        isEnum: decl.kind === "Enum",
      };
    }
  }
  const traitId = lookupTrait(ctx, head);
  if (traitId !== undefined) {
    return { kind: "trait", traitId, bareName: bareTypeName(traitId) };
  }
  return undefined;
}

interface AssociatedCallResult {
  readonly type: Semantics.Type;
  readonly args: readonly Semantics.Expression[];
}

/** `Trait::method(x, ...)` names its trait explicitly, so the receiver `x`
 * must actually implement it - checked only for a concrete nominal receiver
 * type (a generic parameter or `dyn` receiver is out of scope). */
function checkUfcsReceiverImplementsTrait(
  ctx: AnalysisContext,
  traitId: string,
  receiverArg: Semantics.Expression | undefined,
  callTokenId: number,
): void {
  if (receiverArg === undefined) return;
  const receiverType =
    receiverArg.type.kind === "ReferenceType"
      ? receiverArg.type.referent
      : receiverArg.type;
  if (!isNominalType(receiverType)) return;
  if (!isSome(resolveTraitBoundForTypeName(ctx, receiverType, traitId, []))) {
    emitError(
      ctx,
      {
        kind: "SemTraitBoundNotSatisfied",
        typeName: describeType(receiverType),
        trait: bareTypeName(traitId),
      },
      callTokenId,
    );
  }
}

/** `Type::f(...)` / `Self::f(...)` / `Trait::f(receiver, ...)`. Runs before
 * `analyzeCall`'s ordinary callee analysis so a struct/trait head doesn't
 * surface a misleading "cannot find enum" from enum-variant resolution. */
export function analyzeAssociatedCall(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  args: readonly Semantics.Expression[],
): Option<AssociatedCallResult> {
  if (call.callee.kind !== "PathExpression") return none();
  const { segments } = call.callee.path;
  if (segments.length !== 2) return none();
  const [head, name] = segments;
  if (head === undefined || name === undefined) return none();
  const resolved = resolveAssocHead(ctx, head);
  if (resolved === undefined) return none();

  return resolveAssociatedCallMethod(ctx, call, resolved, name, args);
}

function findAssociatedItem(
  ctx: AnalysisContext,
  resolved: AssocHead,
  name: string,
): IndexedMethod | undefined {
  return resolved.kind === "trait"
    ? traitMethodSet(ctx, resolved.traitId).find((m) => m.name === name)
    : (ctx.methodIndex.get(resolved.typeId) ?? []).find((m) => m.name === name);
}

function resolveAssociatedCallMethod(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  resolved: AssocHead,
  name: string,
  args: readonly Semantics.Expression[],
): Option<AssociatedCallResult> {
  const method = findAssociatedItem(ctx, resolved, name);
  if (method === undefined) {
    if (resolved.kind === "type" && resolved.isEnum) return none();
    const type = emitError(
      ctx,
      { kind: "SemNoAssociatedItem", name, typeName: resolved.bareName },
      call.tokenId,
    );
    return some({ type, args });
  }
  if (resolved.kind === "trait" && isSome(method.receiver)) {
    checkUfcsReceiverImplementsTrait(
      ctx,
      resolved.traitId,
      args[0],
      call.tokenId,
    );
  }
  return some({
    type: method.returnType,
    args: checkAssociatedCallArgs(ctx, call.tokenId, name, method, args),
  });
}

/** `Type::CONST` / `Self::CONST` in value position (no call). */
export function analyzeAssociatedItemPath(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  segments: readonly string[],
): Option<Semantics.PathExpression> {
  const [head, name] = segments;
  if (head === undefined || name === undefined) return none();
  const resolved = resolveAssocHead(ctx, head);
  if (resolved?.kind !== "type") return none();
  const constType = ctx.assocConstIndex.get(resolved.typeId)?.get(name)?.type;
  if (constType === undefined && resolved.isEnum) return none();
  const semanticPath: Semantics.PathExpression = {
    kind: "PathExpression",
    tokenId: path.tokenId,
    path: path.path,
    type:
      constType ??
      emitError(
        ctx,
        { kind: "SemNoAssociatedItem", name, typeName: resolved.bareName },
        path.tokenId,
      ),
  };
  return some(semanticPath);
}
