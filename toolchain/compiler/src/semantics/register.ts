import {
  buildImplDecl,
  checkTraitArgCount,
  resolveConstDecl,
  resolveTraitMethodSignature,
  validateGenericParamBounds,
  validateGenericParamDefaults,
  validateSlice1Type,
  validateTraitBoundNames,
  resolveSignatureType,
  recordLengths,
  refoldArrayLength,
  writtenLengths,
  foldArrayLength,
  resolveGenericParamDefaults,
} from "./types/validate.js";
import {
  declaredAssociatedTypeNames,
  requiredAssociatedTypeNames,
  resolveBoundNames,
  resolveSlice1Type,
} from "./types/resolve.js";
import {
  blanketImplMatches,
  resolveTraitBoundForTypeName,
} from "./traits/solver.js";
import {
  implGenericParamTargetPositions,
  implOverlapKind,
  implsOverlap,
  materializeTraitTypeArgumentSlots,
  resolveTargetTypeArguments,
  resolveTypeArgumentSlots,
} from "./traits/slots.js";
import {
  resolveTargetArgSlotType,
  substituteGenericType,
} from "./substitute.js";
import { bareTypeName } from "./names.js";
import type {
  AnalysisContext,
  DepthedItem,
  GenericBindings,
  ImplParamPathStep,
  RegisteredImpl,
  RegisteredTrait,
  SelfArgMethod,
  StructuralScope,
} from "./model.js";
import type { TargetArgSlot } from "./facts.js";
import { analyzeAttribute, buildTraitDecl } from "./declare.js";
import {
  EMPTY_STRUCTURAL_SCOPE,
  bind,
  currentFrame,
  emitError,
  emitWarning,
  extendStructuralScope,
  genericParamBoundNames,
  genericParamNames,
  popGenericParams,
  popSelfContext,
  pushGenericParams,
  pushSelfContext,
  relatedSpanAt,
  resolveImplTargetIdentity,
  resolveTraitIdentity,
  scopedTypeName,
  constFrames,
} from "./context.js";
import { childExpressions } from "../parser/walk.js";
import { type Option, isSome, none, some } from "../option.js";
import { assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/**
 * Walks the whole program looking for every item, including one nested
 * inside a function body, an `impl`/`trait` body, or a block in any
 * expression position - not just top-level items, since `impl`/`trait` are
 * valid statements and take program-wide effect regardless of where they're
 * declared.
 */
export function collectAllItems(
  items: readonly (Parser.Item | Parser.Statement)[],
  depth: number,
  enclosingScope: StructuralScope = EMPTY_STRUCTURAL_SCOPE,
): readonly DepthedItem[] {
  const scope = extendStructuralScope(enclosingScope, items);
  return collectItemsWithScope(items, depth, scope);
}

/** Walks `items` against an already-extended `scope`, shared by
 * `collectAllItems` (which extends the scope itself) and `collectBlockItems`
 * (which extends it once and reuses the result for the trailing expression
 * too - extending twice over the same statements would double-report a
 * same-scope duplicate trait). */
function collectItemsWithScope(
  items: readonly (Parser.Item | Parser.Statement)[],
  depth: number,
  scope: StructuralScope,
): readonly DepthedItem[] {
  return items.flatMap((item): readonly DepthedItem[] => {
    const self: DepthedItem = { item, depth, scope };
    if (item.kind === "Function") {
      return [self, ...collectBlockItems(item.body, depth + 1, scope)];
    }
    if (item.kind === "Impl" || item.kind === "Trait") {
      // Every other member is dropped after parsing, so an impl inside one
      // would resolve but never be emitted.
      const lowered = item.items.filter(
        (member) =>
          member.kind === "Function" ||
          member.kind === "Const" ||
          member.kind === "Impl",
      );
      return [self, ...collectAllItems(lowered, depth + 1, scope)];
    }
    if (item.kind === "ExpressionStatement") {
      return [self, ...collectExpressionItems(item.expression, depth, scope)];
    }
    if (item.kind === "Static") {
      return [self, ...collectExpressionItems(item.value, depth, scope)];
    }
    if (item.kind === "LetStatement" && isSome(item.initializer)) {
      return [
        self,
        ...collectExpressionItems(item.initializer.value, depth, scope),
      ];
    }
    return [self];
  });
}

function collectBlockItems(
  block: Parser.Block,
  depth: number,
  enclosingScope: StructuralScope,
): readonly DepthedItem[] {
  const scope = extendStructuralScope(enclosingScope, block.statements);
  const inner = collectItemsWithScope(block.statements, depth, scope);
  return isSome(block.trailingExpression)
    ? [
        ...inner,
        ...collectExpressionItems(block.trailingExpression.value, depth, scope),
      ]
    : inner;
}

function collectExpressionItems(
  expr: Parser.Expression,
  depth: number,
  scope: StructuralScope,
): readonly DepthedItem[] {
  return expr.kind === "Block"
    ? collectBlockItems(expr, depth + 1, scope)
    : childExpressions(expr).flatMap((child) =>
        collectExpressionItems(child, depth, scope),
      );
}

/** True when `Self` names the trait's own implementing type here (`Self`,
 * not `Self::Assoc`), at any depth a `dyn` argument type can nest one. */
function typeMentionsSelf(type: Parser.Type): boolean {
  switch (type.kind) {
    case "NamedType":
      return (
        (type.path.segments.length === 1 && type.path.segments[0] === "Self") ||
        type.typeArguments.some(typeMentionsSelf)
      );
    case "ReferenceType":
      return typeMentionsSelf(type.referent);
    case "ArrayType":
      return typeMentionsSelf(type.elementType);
    case "DynType":
      return type.bound.typeArguments.some(typeMentionsSelf);
    case "UnitType":
      return false;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** The trait's own first method taking `Self` in a non-receiver argument
 * position - `none()` when the trait's own methods are all object-safe
 * (supertraits are folded in later by `propagateSupertraitObjectSafety`). A
 * `Receiver` carries no type of its own, so every `Self` reachable through a
 * method's `params` is necessarily non-receiver. */
function ownSelfArgMethod(item: Parser.TraitDecl): Option<SelfArgMethod> {
  for (const member of item.items) {
    if (member.kind !== "Function" && member.kind !== "FunctionSignature") {
      continue;
    }
    const signature = member.kind === "Function" ? member.signature : member;
    if (signature.params.some((param) => typeMentionsSelf(param.type))) {
      return some({
        methodName: signature.name.text,
        declaringTrait: item.name.text,
      });
    }
  }
  return none();
}

/** After every trait is registered with its own object-safety verdict, a
 * trait with an object-safe body still isn't object-safe if any trait in its
 * supertrait chain isn't. */
function propagateSupertraitObjectSafety(ctx: AnalysisContext): void {
  for (const [name, trait] of ctx.traitRegistry) {
    if (isSome(trait.notObjectSafe)) continue;
    const viaSupertrait = firstNonObjectSafeSupertrait(
      ctx,
      trait.supertraits,
      new Set([name]),
    );
    if (isSome(viaSupertrait)) {
      ctx.traitRegistry.set(name, { ...trait, notObjectSafe: viaSupertrait });
    }
  }
}

function firstNonObjectSafeSupertrait(
  ctx: AnalysisContext,
  supertraitNames: readonly string[],
  visiting: ReadonlySet<string>,
): Option<SelfArgMethod> {
  for (const supertraitName of supertraitNames) {
    if (visiting.has(supertraitName)) continue;
    const supertrait = ctx.traitRegistry.get(supertraitName);
    if (supertrait === undefined) continue;
    if (isSome(supertrait.notObjectSafe)) return supertrait.notObjectSafe;
    const viaChain = firstNonObjectSafeSupertrait(
      ctx,
      supertrait.supertraits,
      new Set(visiting).add(supertraitName),
    );
    if (isSome(viaChain)) return viaChain;
  }
  return none();
}

/** `RegisteredTrait.supertraitArgs` - each supertrait bound's own written
 * type arguments (`trait Ord<T>: Eq<T>`'s `[T]`), resolved under the
 * caller's already-pushed generic scope so a reference to this trait's own
 * parameter resolves to that parameter's `NamedType`, left for
 * `checkSupertraitCompleteness` to substitute per impl. Keyed by the same
 * resolved supertrait id `RegisteredTrait.supertraits` carries. */
function resolveSupertraitArgs(
  ctx: AnalysisContext,
  item: Parser.TraitDecl,
  scope: StructuralScope,
): ReadonlyMap<string, readonly Semantics.Type[]> {
  const result = new Map<string, readonly Semantics.Type[]>();
  for (const bound of item.supertraits) {
    if (bound.kind !== "PathTraitBound") continue;
    const bareName = bound.path.segments.at(-1) ?? "";
    result.set(
      resolveTraitIdentity(bareName, scope),
      bound.typeArguments.map((arg) =>
        resolveSlice1Type(ctx, arg, arg.tokenId),
      ),
    );
  }
  return result;
}

/** Resolves the types a trait caches outside its method signatures: its
 * generic defaults and its supertrait arguments. */
function resolveTraitHeaderTypes(
  ctx: AnalysisContext,
  item: Parser.TraitDecl,
  scope: StructuralScope,
): {
  readonly genericParamDefaults: ReadonlyMap<string, Semantics.Type>;
  readonly supertraitArgs: ReadonlyMap<string, readonly Semantics.Type[]>;
} {
  const decl = buildTraitDecl(item);
  const depth = ctx.frames.length;
  ctx.frames.push(...constFrames(ctx, scope));
  pushGenericParams(ctx, item.generics, item.whereClause);
  // A default naming `Self` (`trait Add<Rhs = Self>`) needs this trait's
  // own abstract Self pushed to resolve to the symbolic `NamedType{Self}`
  // placeholder `resolveTraitMethodsQuiet` already produces for method
  // signatures - without it, `resolveSelfNamedType` sees no SelfContext at
  // all and silently degrades to `ErrorType`.
  pushSelfContext(ctx, {
    kind: "Trait",
    traitName: decl.traitId,
    associatedTypes: decl.associatedTypes,
  });
  const genericParamDefaults = resolveGenericParamDefaults(ctx, item.generics);
  popSelfContext(ctx);
  const supertraitArgs = resolveSupertraitArgs(ctx, item, scope);
  popGenericParams(ctx);
  ctx.frames.splice(depth);
  return { genericParamDefaults, supertraitArgs };
}

/** Folds the array lengths written in every item's header, before anything
 * resolves one: a bound or an impl's target is resolved again later, from
 * scopes that cannot see what its length names. */
export function recordHeaderLengths(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
): void {
  for (const { item, scope } of allItems) {
    const depth = ctx.frames.length;
    ctx.frames.push(...constFrames(ctx, scope));
    for (const written of headerTypes(item)) recordLengths(ctx, written);
    // No later step validates a type declaration's defaults, so a length
    // that does not fold is reported here. A function's are validated with
    // its signature.
    for (const written of declarationDefaults(item)) {
      for (const length of writtenLengths(written)) {
        foldArrayLength(ctx, length);
      }
    }
    ctx.frames.splice(depth);
  }
}

/** Folds again, as a block is walked, the header lengths that validating the
 * block's items does not reach. */
export function refoldBlockHeaderLengths(
  ctx: AnalysisContext,
  statements: readonly Parser.Statement[],
): void {
  for (const statement of statements) {
    for (const written of unvalidatedHeaderTypes(statement)) {
      for (const length of writtenLengths(written)) {
        refoldArrayLength(ctx, length);
      }
    }
  }
}

function unvalidatedHeaderTypes(
  item: Parser.Statement,
): readonly Parser.Type[] {
  if (item.kind === "Struct" || item.kind === "Enum" || item.kind === "Trait") {
    return headerTypes(item);
  }
  if (item.kind !== "Impl") return [];
  return [
    ...implTraitArguments(item),
    ...genericTypes(item.generics, item.whereClause),
  ];
}

function implTraitArguments(item: Parser.ImplDecl): readonly Parser.Type[] {
  return isSome(item.traitRef) ? item.traitRef.value.typeArguments : [];
}

function declarationDefaults(
  item: Parser.Item | Parser.Statement,
): readonly Parser.Type[] {
  if (item.kind !== "Struct" && item.kind !== "Enum" && item.kind !== "Trait") {
    return [];
  }
  return item.generics.flatMap((param) =>
    param.kind === "TypeParam" && isSome(param.default)
      ? [param.default.value]
      : [],
  );
}

/** Every type written in `item`'s header, outside a signature's own
 * parameters and return type. */
function headerTypes(
  item: Parser.Item | Parser.Statement,
): readonly Parser.Type[] {
  if (item.kind === "Struct" || item.kind === "Enum") {
    return genericTypes(item.generics, item.whereClause);
  }
  if (item.kind === "Function") {
    const { generics, whereClause } = item.signature;
    return genericTypes(generics, whereClause);
  }
  if (item.kind === "Trait") {
    return [
      ...genericTypes(item.generics, item.whereClause),
      ...boundArguments(item.supertraits),
      ...item.items.flatMap((member) =>
        member.kind === "FunctionSignature"
          ? genericTypes(member.generics, member.whereClause)
          : [],
      ),
    ];
  }
  if (item.kind === "Impl") {
    const associatedTypes = item.items.flatMap((member) =>
      member.kind === "TypeAlias" && isSome(member.value)
        ? [member.value.value]
        : [],
    );
    return [
      item.type,
      ...implTraitArguments(item),
      ...associatedTypes,
      ...genericTypes(item.generics, item.whereClause),
    ];
  }
  return [];
}

function genericTypes(
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause>,
): readonly Parser.Type[] {
  const declared = generics.flatMap((param) => {
    if (param.kind !== "TypeParam") return [];
    const written = boundArguments(param.bounds);
    return isSome(param.default) ? [...written, param.default.value] : written;
  });
  const predicates = isSome(whereClause) ? whereClause.value.predicates : [];
  return [
    ...declared,
    ...predicates.flatMap((predicate) => [
      predicate.type,
      ...boundArguments(predicate.bounds),
    ]),
  ];
}

function boundArguments(
  bounds: readonly Parser.TraitBound[],
): readonly Parser.Type[] {
  return bounds.flatMap((bound) =>
    bound.kind === "PathTraitBound" ? bound.typeArguments : [],
  );
}

/** Re-resolves every trait's cached types once the struct and enum bodies
 * exist. `registerTraits` has to run first (a `dyn Trait` field reads the
 * registry), so it resolved against name-only placeholders: an omitted
 * generic default (`Marker` for `Marker<T = i32>`) was missing from the cache
 * and a `dyn Trait` default was not yet resolvable. */
export function refreshTraitTypes(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
): void {
  const traitItems = allItems.flatMap(({ item, scope }) =>
    item.kind === "Trait" ? [{ item, scope }] : [],
  );
  // A method bound can name a later trait, so every header (a trait's own
  // defaults) must be final before any method signature reads one.
  for (const { item, scope } of traitItems) {
    validateTraitBoundNames(ctx, item.supertraits, (name) =>
      resolveTraitIdentity(name, scope),
    );
    const traitId = scopedTypeName(item.name.tokenId, item.name.text);
    const existing = ctx.traitRegistry.get(traitId);
    if (existing === undefined) continue;
    ctx.traitRegistry.set(traitId, {
      ...existing,
      ...resolveTraitHeaderTypes(ctx, item, scope),
    });
  }
  for (const { item, scope } of traitItems) {
    const traitId = scopedTypeName(item.name.tokenId, item.name.text);
    const existing = ctx.traitRegistry.get(traitId);
    if (existing === undefined) continue;
    ctx.traitRegistry.set(traitId, {
      ...existing,
      methods: resolveTraitMethodsQuiet(ctx, item, traitId, scope),
    });
  }
}

/**
 * Registers every `trait`'s own name and supertraits into `ctx.traitRegistry`
 * first, then validates every supertrait reference in a second pass over
 * only the traits just registered - so `trait A: B {}` declared before
 * `trait B {}` still resolves (both are registered before either's
 * supertraits are checked), while a genuinely undeclared supertrait is
 * still rejected. Supertrait object safety is folded in last, once every
 * trait's own verdict is known.
 */
export function registerTraits(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
): void {
  const traitItems: { item: Parser.TraitDecl; scope: StructuralScope }[] = [];
  for (const { item, scope } of allItems) {
    if (item.kind !== "Trait") continue;
    const decl = buildTraitDecl(item);
    const { genericParamDefaults, supertraitArgs } = resolveTraitHeaderTypes(
      ctx,
      item,
      scope,
    );
    ctx.traitRegistry.set(decl.traitId, {
      supertraits: decl.supertraits.map((name) =>
        resolveTraitIdentity(name, scope),
      ),
      supertraitArgs,
      methods: decl.methods,
      associatedTypes: decl.associatedTypes,
      genericParams: genericParamNames(item.generics),
      genericParamDefaults,
      notObjectSafe: ownSelfArgMethod(item),
    });
    traitItems.push({ item, scope });
  }
  // A third pass, once every trait name is registered, resolves each method's
  // real signature (quietly - `analyzeTraitDecl` re-resolves and owns the
  // diagnostics) so a call site or `dyn Trait` can read a trait method's
  // actual return type instead of `buildTraitDecl`'s unit placeholder.
  for (const { item, scope } of traitItems) {
    const traitId = scopedTypeName(item.name.tokenId, item.name.text);
    const existing = ctx.traitRegistry.get(traitId);
    if (existing === undefined) continue;
    ctx.traitRegistry.set(traitId, {
      ...existing,
      methods: resolveTraitMethodsQuiet(ctx, item, traitId, scope),
    });
  }
  propagateSupertraitObjectSafety(ctx);
}

/** `scope` is the `StructuralScope` at this trait's own declaration point -
 * live `ctx.frames` don't yet reflect a nested trait's own block scope this
 * early in `analyze()` (no block has actually been walked yet), so a bound
 * naming a trait declared in that same nested scope (`fn f<T: Local>(...)`
 * inside a nested `trait Container` sharing a block with a nested `trait
 * Local`) must resolve against `scope` instead of `lookupTrait`, or it
 * silently resolves to an unrelated outer same-named trait (or nothing). */
function resolveTraitMethodsQuiet(
  ctx: AnalysisContext,
  item: Parser.TraitDecl,
  traitId: string,
  scope: StructuralScope,
): readonly Semantics.TraitMethod[] {
  const resolveTraitName = (name: string): string =>
    resolveTraitIdentity(name, scope);
  const depth = ctx.frames.length;
  ctx.frames.push(...constFrames(ctx, scope));
  pushSelfContext(ctx, {
    kind: "Trait",
    traitName: traitId,
    associatedTypes: requiredAssociatedTypeNames(item.items),
  });
  const methods = item.items.flatMap(
    (decl): readonly Semantics.TraitMethod[] => {
      if (decl.kind === "FunctionSignature") {
        return [
          resolveTraitMethodSignature(
            ctx,
            item.generics,
            item.whereClause,
            decl,
            false,
            resolveSignatureType,
            resolveTraitName,
          ),
        ];
      }
      if (decl.kind === "Function") {
        return [
          resolveTraitMethodSignature(
            ctx,
            item.generics,
            item.whereClause,
            decl.signature,
            true,
            resolveSignatureType,
            resolveTraitName,
          ),
        ];
      }
      return [];
    },
  );
  popSelfContext(ctx);
  ctx.frames.splice(depth);
  return methods;
}

/**
 * Warns when a non-top-level `impl` still takes program-wide effect despite
 * living in a nested scope - the common, unsurprising case (both the impl
 * and its target type are local to the same nested scope, so nothing
 * outside that scope could construct a value needing the impl anyway) is
 * deliberately not flagged: `targetTypeName` only appears here when it was
 * itself declared at the program's top level, so a value of that type can
 * always reach code outside the impl's own declaring scope. A blanket impl
 * always warns when nested, since it can affect any external type
 * satisfying its bound, not just one named locally.
 */
function warnIfSurprisinglyVisible(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  incoming: RegisteredImpl,
  topLevelStructEnumNames: ReadonlySet<string>,
): void {
  if (incoming.isBlanket) {
    emitWarning(
      ctx,
      {
        kind: "SemBlanketImplGlobalScope",
        trait: bareTypeName(incoming.traitName),
      },
      item.tokenId,
    );
    return;
  }
  if (!topLevelStructEnumNames.has(incoming.targetTypeName)) return;
  emitWarning(
    ctx,
    {
      kind: "SemImplGlobalScope",
      trait: bareTypeName(incoming.traitName),
      target: bareTypeName(incoming.targetTypeName),
    },
    item.tokenId,
  );
}

/** Every top-level struct/enum's own real identity - what
 * `warnIfSurprisinglyVisible` checks a nested impl's resolved target type
 * against. */
function collectTopLevelStructEnumNames(
  allItems: readonly DepthedItem[],
): ReadonlySet<string> {
  return new Set(
    allItems.flatMap(({ item, depth }) =>
      depth === 0 && (item.kind === "Struct" || item.kind === "Enum")
        ? [scopedTypeName(item.name.tokenId, item.name.text)]
        : [],
    ),
  );
}

function reportMissingRequiredMethods(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitName: string,
  targetTypeName: string,
  providedMethods: readonly string[],
): void {
  const methods = ctx.traitRegistry.get(traitName)?.methods ?? [];
  for (const method of methods) {
    if (method.isDefault || providedMethods.includes(method.name)) continue;
    emitError(
      ctx,
      {
        kind: "SemImplMissingMethod",
        trait: bareTypeName(traitName),
        target: bareTypeName(targetTypeName),
        method: method.name,
      },
      item.tokenId,
    );
  }
}

/** Mirrors `reportMissingRequiredMethods` for a trait's own required
 * associated types (`type Name;`, no value) - every required one absent
 * from this impl's own `type Name = Value;` definitions is a separate
 * diagnostic. */
function reportMissingAssociatedTypes(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitName: string,
  targetTypeName: string,
  providedAssociatedTypes: readonly string[],
): void {
  const required = ctx.traitRegistry.get(traitName)?.associatedTypes ?? [];
  for (const name of required) {
    if (providedAssociatedTypes.includes(name)) continue;
    emitError(
      ctx,
      {
        kind: "SemImplMissingAssociatedType",
        trait: bareTypeName(traitName),
        target: bareTypeName(targetTypeName),
        assocName: name,
      },
      item.tokenId,
    );
  }
}

/** The mirror image of `reportMissingAssociatedTypes`: a `type Name =
 * Value;` this impl defines that the trait doesn't declare at all (as
 * opposed to omitting one the trait requires) - reported once here, in the
 * same prepass, rather than in `analyzeImplDecl`'s own real pass, so it
 * isn't double-reported once per pass. */
function reportExtraAssociatedTypes(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitName: string,
  targetTypeName: string,
  providedAssociatedTypes: readonly string[],
): void {
  const declared = declaredAssociatedTypeNames(ctx, traitName);
  for (const name of providedAssociatedTypes) {
    if (declared.includes(name)) continue;
    emitError(
      ctx,
      {
        kind: "SemImplDefinesUndeclaredAssocType",
        trait: bareTypeName(traitName),
        target: bareTypeName(targetTypeName),
        assocName: name,
      },
      item.tokenId,
    );
  }
}

/** The facts `registerOneImpl` needs resolved under the impl's own pushed
 * generic-param scope: each associated-type definition, and the target's
 * and trait ref's own type-argument slots. */
function resolveImplRegistrationFacts(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitId: string,
  declaredAssocNames: readonly string[],
): {
  readonly associatedTypeDefs: Map<string, Semantics.Type>;
  readonly targetTypeArguments: readonly TargetArgSlot[];
  readonly traitTypeArguments: readonly TargetArgSlot[];
  readonly blanketBounds: readonly Semantics.BoundTraitRef[];
  readonly resolvedTargetType: Semantics.Type;
} {
  const associatedTypeDefs = new Map<string, Semantics.Type>();
  for (const alias of item.items) {
    if (alias.kind !== "TypeAlias" || !isSome(alias.value)) continue;
    if (!declaredAssocNames.includes(alias.name.text)) continue;
    associatedTypeDefs.set(
      alias.name.text,
      resolveSlice1Type(ctx, alias.value.value, alias.value.value.tokenId),
    );
  }
  const implGenericNames = new Set(genericParamNames(item.generics));
  const targetTypeArguments = resolveTargetTypeArguments(
    ctx,
    item.type,
    implGenericNames,
  );
  const traitTypeArguments = isSome(item.traitRef)
    ? materializeTraitTypeArgumentSlots(
        ctx,
        traitId,
        resolveTypeArgumentSlots(
          ctx,
          item.traitRef.value.typeArguments,
          implGenericNames,
        ),
        implGenericNames,
        item.traitRef.value.tokenId,
      )
    : [];
  // A blanket impl's own bound (`impl<T: Convert<i32>> Show for T`) can be
  // parameterized too - resolved the same way an ordinary generic-param
  // bound is, under this impl's own generic scope, so its type arguments
  // (not just its bare trait name) carry through to satisfiability
  // checking and witness composition.
  const bareTargetName =
    item.type.kind === "NamedType" ? item.type.path.segments.at(-1) : undefined;
  const blanketBounds =
    bareTargetName !== undefined
      ? (resolveBoundNames(
          ctx,
          genericParamBoundNames(item.generics, item.whereClause),
        ).get(bareTargetName) ?? [])
      : [];
  return {
    associatedTypeDefs,
    targetTypeArguments,
    traitTypeArguments,
    blanketBounds,
    resolvedTargetType: resolveSlice1Type(ctx, item.type, item.type.tokenId),
  };
}

/** An overlap that holds regardless of blanket bounds is a definite conflict
 * reported now; one that exists only if a blanket impl's bounds hold for the
 * concrete target is deferred until every impl is registered. */
function reportImplOverlap(
  ctx: AnalysisContext,
  incoming: RegisteredImpl,
  others: readonly RegisteredImpl[],
): void {
  const overlapping = others.filter(
    (registered) =>
      registered.traitName === incoming.traitName &&
      implsOverlap(registered, incoming),
  );
  const existing = overlapping.find(
    (registered) => !overlapDependsOnBlanketBounds(registered, incoming),
  );
  for (const registered of overlapping) {
    if (overlapDependsOnBlanketBounds(registered, incoming)) {
      ctx.pendingBlanketOverlaps.push({ incoming, existing: registered });
    }
  }
  if (existing === undefined) return;
  emitError(
    ctx,
    implOverlapKind(incoming.traitName, incoming, existing),
    incoming.tokenId,
    relatedSpanAt(ctx, existing.tokenId, {
      kind: "LabelFirstImplementedHere",
    }),
  );
}

/** Registers one `impl`'s coherence/completeness/visibility facts, or
 * `undefined` for a not-yet-handled shape (no trait, or a target that
 * doesn't resolve to any struct/enum in scope). Split out of `registerImpls`
 * to keep that loop itself simple. A concrete (non-blanket) target resolves
 * through `scope` to its real, shadowing-aware identity - the bare source
 * spelling alone would conflate two same-named structs in different
 * scopes. A blanket impl's target is its own type parameter name (`T`),
 * never a struct/enum, so it keeps the bare spelling unchanged. */
function registerOneImpl(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  depth: number,
  scope: StructuralScope,
  topLevelStructEnumNames: ReadonlySet<string>,
): RegisteredImpl | undefined {
  const decl = buildImplDecl(item);
  pushGenericParams(ctx, item.generics, item.whereClause);
  validateGenericParamBounds(ctx, item.generics, item.whereClause, (name) =>
    resolveTraitIdentity(name, scope),
  );
  validateGenericParamDefaults(ctx, item.generics);
  popGenericParams(ctx);
  const traitRef = decl.traitRef;
  const bareTargetTypeName = decl.targetTypeName;
  if (!isSome(traitRef) || !isSome(bareTargetTypeName)) return undefined;
  const targetTypeName = decl.isBlanket
    ? some(bareTargetTypeName.value)
    : resolveImplTargetIdentity(bareTargetTypeName.value, scope);
  if (!isSome(targetTypeName)) return undefined;
  const bareTraitName = traitRef.value.name;
  const traitName = resolveTraitIdentity(bareTraitName, scope);
  if (!ctx.traitRegistry.has(traitName)) {
    emitError(
      ctx,
      { kind: "SemCannotFindTrait", name: bareTraitName },
      traitRef.value.tokenId,
    );
    return undefined;
  }
  if (isSome(item.traitRef)) {
    checkTraitArgCount(
      ctx,
      traitName,
      bareTraitName,
      item.traitRef.value.typeArguments.length,
      traitRef.value.tokenId,
    );
  }
  const declaredNames = declaredAssociatedTypeNames(ctx, traitName);
  pushGenericParams(ctx, item.generics, item.whereClause);
  const {
    associatedTypeDefs,
    targetTypeArguments,
    traitTypeArguments,
    blanketBounds,
    resolvedTargetType,
  } = resolveImplRegistrationFacts(ctx, item, traitName, declaredNames);
  const genericParamBounds = decl.isBlanket
    ? new Map<string, readonly Semantics.BoundTraitRef[]>()
    : resolveBoundNames(
        ctx,
        genericParamBoundNames(item.generics, item.whereClause),
        (name) => resolveTraitIdentity(name, scope),
      );
  popGenericParams(ctx);
  const implGenericParamPositions = decl.isBlanket
    ? new Map<string, readonly ImplParamPathStep[]>()
    : implGenericParamTargetPositions(
        new Set(genericParamNames(item.generics)),
        item.type,
      );
  const incoming: RegisteredImpl = {
    methodReceivers: none(),
    traitName,
    traitTypeArguments,
    targetTypeName: targetTypeName.value,
    targetTypeArguments,
    resolvedTargetType,
    isBlanket: decl.isBlanket,
    blanketBounds,
    genericParamBounds,
    implGenericParamPositions,
    providedMethods: decl.providedMethods,
    associatedTypeDefs,
    tokenId: item.tokenId,
  };
  reportImplOverlap(ctx, incoming, ctx.implRegistry);
  ctx.implRegistry.push(incoming);
  if (depth > 0) {
    warnIfSurprisinglyVisible(ctx, item, incoming, topLevelStructEnumNames);
  }
  reportMissingRequiredMethods(
    ctx,
    item,
    traitName,
    incoming.targetTypeName,
    decl.providedMethods,
  );
  reportMissingAssociatedTypes(
    ctx,
    item,
    traitName,
    incoming.targetTypeName,
    decl.providedAssociatedTypes,
  );
  reportExtraAssociatedTypes(
    ctx,
    item,
    traitName,
    incoming.targetTypeName,
    decl.providedAssociatedTypes,
  );
  return incoming;
}

/** The concrete type arguments a supertrait bound actually requires for one
 * specific impl of the child trait (`impl Ord<i32> for P` requiring
 * `Eq<i32>`, not a bare `Eq`) - substitutes the child trait's own declared
 * generic parameters, positionally bound to `impl`'s own resolved trait
 * arguments, into the supertrait bound's declared (still-abstract)
 * arguments. Empty when the supertrait bound itself takes none. */
function substitutedSupertraitRequest(
  trait: RegisteredTrait,
  supertrait: string,
  impl: RegisteredImpl,
  tokenId: number,
): readonly Semantics.Type[] {
  const args = trait.supertraitArgs.get(supertrait);
  if (args === undefined || args.length === 0) return [];
  const bindings: GenericBindings = new Map();
  for (const [i, name] of trait.genericParams.entries()) {
    const slot = impl.traitTypeArguments[i];
    if (slot !== undefined) {
      bindings.set(name, {
        type: resolveTargetArgSlotType(slot, new Map(), tokenId),
        tokenId,
      });
    }
  }
  return args.map((arg) => substituteGenericType(arg, bindings));
}

/** A registered impl paired with its parsed declaration, for checks that
 * need the declaration's own generic parameters back in scope. */
interface DeclaredImpl {
  readonly impl: RegisteredImpl;
  readonly decl: Parser.ImplDecl;
}

/** A concrete impl missing one of its trait's own supertrait
 * implementations - deferred until every impl is registered, so
 * declaration order within the program doesn't matter. */
function checkSupertraitCompleteness(
  ctx: AnalysisContext,
  concreteImpls: readonly DeclaredImpl[],
): void {
  for (const { impl, decl } of concreteImpls) {
    const trait = ctx.traitRegistry.get(impl.traitName);
    if (trait === undefined) continue;
    for (const supertrait of trait.supertraits) {
      const requestedTypeArguments = substitutedSupertraitRequest(
        trait,
        supertrait,
        impl,
        impl.tokenId,
      );
      // The impl's own generic parameters are in scope here so a bound it
      // declares (`impl<T: PartialEq + Eq> Eq for W<T>`) can satisfy the
      // supertrait impl's own bound on the same abstract parameter.
      pushGenericParams(ctx, decl.generics, decl.whereClause);
      const satisfied = isSome(
        resolveTraitBoundForTypeName(
          ctx,
          impl.resolvedTargetType,
          supertrait,
          requestedTypeArguments,
        ),
      );
      popGenericParams(ctx);
      if (satisfied) continue;
      emitError(
        ctx,
        {
          kind: "SemTraitBoundNotSatisfied",
          typeName: bareTypeName(impl.targetTypeName),
          trait: bareTypeName(supertrait),
        },
        impl.tokenId,
      );
    }
  }
}

/** A bounded blanket impl against a concrete one: structurally they overlap,
 * but they only truly conflict when the concrete target satisfies the
 * blanket's bounds, which depends on impls not necessarily registered yet. */
function overlapDependsOnBlanketBounds(
  a: RegisteredImpl,
  b: RegisteredImpl,
): boolean {
  const blanket = a.isBlanket ? a : b;
  return a.isBlanket !== b.isBlanket && blanket.blanketBounds.length > 0;
}

/** Reports each deferred bounded-blanket overlap whose concrete side
 * satisfies the blanket's bounds, going by the impls now registered. */
export function reportPendingBlanketOverlaps(ctx: AnalysisContext): void {
  // Taken, so that no later call reports them again.
  for (const { incoming, existing } of ctx.pendingBlanketOverlaps.splice(0)) {
    const blanket = incoming.isBlanket ? incoming : existing;
    const concrete = incoming.isBlanket ? existing : incoming;
    const bindings = new Map<string, Semantics.Type>();
    if (
      !blanketImplMatches(
        ctx,
        blanket,
        concrete.resolvedTargetType,
        bindings,
        new Set(),
      )
    ) {
      continue;
    }
    emitError(
      ctx,
      implOverlapKind(incoming.traitName, incoming, existing),
      incoming.tokenId,
      relatedSpanAt(ctx, existing.tokenId, {
        kind: "LabelFirstImplementedHere",
      }),
    );
  }
}

/** Reports `impl` against the impls of other modules. A diagnostic's spans
 * name no file, so none points at the other impl. */
export function reportForeignOverlaps(
  ctx: AnalysisContext,
  impl: RegisteredImpl,
  others: readonly RegisteredImpl[],
): void {
  const before = ctx.diagnostics.length;
  reportImplOverlap(ctx, impl, others);
  reportPendingBlanketOverlaps(ctx);
  ctx.diagnostics.push(
    ...ctx.diagnostics
      .splice(before)
      .map((diagnostic) => ({ ...diagnostic, relatedSpans: [] })),
  );
}

/**
 * Registers every trait impl into `ctx.implRegistry`, flat and
 * program-wide, reports two overlapping impls of the same trait as a
 * coherence error, and reports a concrete impl missing one of its trait's
 * own supertrait implementations. Supertrait completeness is not checked
 * for a blanket impl: proving its own type parameter's bound implies the
 * supertrait needs impl-definition-time bound implication checking this
 * ticket doesn't attempt.
 */
export function registerImpls(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
  shared: readonly DepthedItem[],
): void {
  const topLevelStructEnumNames = collectTopLevelStructEnumNames([
    ...shared,
    ...allItems,
  ]);
  const concreteImpls: DeclaredImpl[] = [];
  for (const { item, depth, scope } of allItems) {
    if (item.kind !== "Impl") continue;
    const incoming = registerOneImpl(
      ctx,
      item,
      depth,
      scope,
      topLevelStructEnumNames,
    );
    if (incoming !== undefined && !incoming.isBlanket) {
      concreteImpls.push({ impl: incoming, decl: item });
    }
  }
  checkSupertraitCompleteness(ctx, concreteImpls);
}

/** Declares the consts of `items`, folding none. A type or signature may name
 * one as an array length, so a module declares them before either is read. */
export function registerConsts(
  ctx: AnalysisContext,
  items: readonly Parser.Item[],
): void {
  // A block-local function is only bound into scope as the statement walk
  // reaches it, after this registration, so `currentScope` cannot be what
  // detects a same-block function name.
  const functionNamesInFrame = new Set(items.flatMap(declaredFunctionName));
  for (const item of items) {
    if (item.kind === "Const") registerConst(ctx, functionNamesInFrame, item);
  }
}

/** Declares the statics of `items`, whose types must be readable. */
export function registerStatics(
  ctx: AnalysisContext,
  items: readonly Parser.Item[],
): void {
  // A const and static of one name are reported at the static, in either order.
  const constNamesInFrame = new Set(
    items.filter((item) => item.kind === "Const").map((item) => item.name.text),
  );
  for (const item of items) {
    if (item.kind === "Static") registerStatic(ctx, constNamesInFrame, item);
  }
}

/** Resolves every const of the innermost frame, not just referenced ones: an
 * unused const can still be malformed (cycle, non-foldable initializer,
 * undeclared reference). */
export function resolveFrameConsts(ctx: AnalysisContext): void {
  for (const name of currentFrame(ctx).constDecls.keys()) {
    resolveConstDecl(ctx, name);
  }
}

function declaredFunctionName(item: Parser.Item): readonly string[] {
  switch (item.kind) {
    case "Function":
      return [item.signature.name.text];
    case "FunctionSignature":
      return [item.name.text];
    default:
      return [];
  }
}

function registerConst(
  ctx: AnalysisContext,
  functionNamesInFrame: ReadonlySet<string>,
  item: Parser.ConstDecl,
): void {
  const frame = currentFrame(ctx);
  const constFrame = frame.constDecls;
  const currentScope = frame.vars;

  if (constFrame.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "const",
        name: item.name.text,
      },
      item.name.tokenId,
    );
  } else {
    // A reference to this name would be ambiguous: `analyzeExpression` always
    // tries `analyzeConstReference` first (see its "PathExpression" case), so
    // `X()` against a same-named function would inline the const and try to
    // call its literal value instead of calling the function. Still registers
    // below so the const is still usable under its own name; the diagnostic
    // already blocks codegen.
    if (
      currentScope.has(item.name.text) ||
      functionNamesInFrame.has(item.name.text)
    ) {
      emitError(
        ctx,
        { kind: "SemConstCollidesWithFunction", name: item.name.text },
        item.name.tokenId,
      );
    }
    constFrame.set(item.name.text, item);
  }
}

function registerStatic(
  ctx: AnalysisContext,
  constNamesInFrame: ReadonlySet<string>,
  item: Parser.StaticDecl,
): void {
  const frame = currentFrame(ctx);
  const staticFrame = frame.staticTypes;
  const currentScope = frame.vars;

  if (staticFrame.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "static",
        name: item.name.text,
      },
      item.name.tokenId,
    );
    return;
  }
  if (constNamesInFrame.has(item.name.text)) {
    // A static lowers to a real accessor function of its own name
    // (see `parseStaticDecl` in jsim/items.ts), but a reference to this
    // name always tries the const first (`analyzeConstReference`),
    // making the static unreachable/ambiguous either way.
    emitError(
      ctx,
      { kind: "SemStaticCollidesWithConst", name: item.name.text },
      item.name.tokenId,
    );
  } else if (currentScope.has(item.name.text)) {
    // A static lowers to a real top-level accessor function of its
    // own name (see `parseStaticDecl` in jsim/items.ts) - sharing a name
    // with an existing function would collide at codegen, not just
    // shadow. Still registers below so `analyzeStaticDecl` has an
    // entry to resolve; the diagnostic already blocks codegen.
    emitError(
      ctx,
      { kind: "SemStaticCollidesWithFunction", name: item.name.text },
      item.name.tokenId,
    );
  }
  if (isSome(item.visibility)) {
    emitError(ctx, { kind: "SemStaticCannotBePub" }, item.tokenId);
  }
  // A local static is its own item, not a closure - see the matching
  // barrier around a local const's own type resolution.
  pushGenericParams(ctx, []);
  const declaredType = validateSlice1Type(ctx, item.type, item.type.tokenId);
  popGenericParams(ctx);
  staticFrame.set(item.name.text, declaredType);
  bind(ctx, item.name.text, {
    type: declaredType,
    mutable: false,
    declaration: none(),
  });
}

/**
 * Builds the `Semantics.ConstDecl` for an already-registered-and-resolved
 * `Const` item - shared by top-level `analyzeItem` and block-local
 * `analyzeStatement`, since `registerConstsAndStatics` has already done the
 * actual folding for both by the time either one is reached.
 */
export function analyzeConstStatement(
  ctx: AnalysisContext,
  item: Parser.ConstDecl,
): Semantics.ConstDecl {
  const entry = resolveConstDecl(ctx, item.name.text);
  const resolved = entry.value;
  return {
    kind: "Const",
    tokenId: item.tokenId,
    visibility: item.visibility,
    name: { ...item.name, type: entry.declaredType },
    value: isSome(resolved) ? resolved.value : { kind: "Int", value: 0n },
    attributes: item.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    type: entry.declaredType,
  };
}
