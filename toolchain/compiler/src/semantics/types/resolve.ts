import { bindingOrDefault, withTypeArguments } from "../substitute.js";
import {
  bareTypeName,
  isAbstractSelfType,
  isNominalType,
  namedTypeToPrimitive,
} from "../names.js";
import type {
  AnalysisContext,
  GenericBindings,
  ParsedBoundTraitRef,
  SelfContext,
} from "../model.js";
import {
  currentSelfContext,
  declaredGenericParamBounds,
  emitError,
  emitWarning,
  isDeclaredGenericParam,
  lookupEnum,
  lookupStruct,
  lookupStructOrEnumType,
  lookupTrait,
} from "../context.js";
import { intLiteralValue } from "../const-eval.js";
import {
  type Option,
  isNone,
  isSome,
  mapSome,
  none,
  some,
} from "../../option.js";
import type { DiagnosticKind } from "../../diagnostics/index.js";
import { assert, assertNever } from "../../assert.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

/** `materializeTrailingGenericDefaults`, keyed by a trait's resolved
 * `traitRegistry` id instead of a `StructDecl`/`EnumDecl` - every reader of
 * a declared bound's own type arguments (the persisted `genericParamBounds`
 * built below, `declaredGenericParamBoundRefs`, `declaredBoundMatchesRequestedArguments`,
 * and `recordWitnessParams`' own witness naming) needs the same omitted
 * defaults filled in, or a bare `T: Thing` against `trait Thing<U = i32>`
 * persists as an unparameterized request that wrongly matches any
 * `Thing<...>` impl and leaves `Thing`'s own `U` unsubstituted in every
 * method resolved through the bound. `undefined`/not-yet-registered trait
 * is left alone - callers already treat an unresolvable trait name as a
 * separate problem. A default resolving to `Self` (`trait Add<Rhs = Self>`)
 * is excluded from the materialized set - unlike an impl's own trait-ref
 * default (a concrete receiver to resolve `Self` against always exists
 * there), a declared bound like `T: Add` has no receiver at all, so `Self`
 * would persist as a dangling, forever-unresolvable placeholder instead of
 * the pre-existing (and correct) "stays unparameterized" behavior. */
export function materializeTraitTypeArguments(
  ctx: AnalysisContext,
  traitId: string,
  suppliedTypeArguments: readonly Semantics.Type[],
  tokenId: number,
): readonly Semantics.Type[] {
  const trait = ctx.traitRegistry.get(traitId);
  if (trait === undefined) return suppliedTypeArguments;
  const genericParamDefaults = new Map(
    [...trait.genericParamDefaults].filter(
      ([, type]) => !isAbstractSelfType(type),
    ),
  );
  return materializeTrailingGenericDefaults(
    { generics: trait.genericParams, genericParamDefaults },
    suppliedTypeArguments,
    tokenId,
  );
}

/** Resolves every bound name in a `param -> bound names` map to its
 * scope-qualified `traitRegistry` key (and each bound's own type arguments
 * to real resolved types, with any trailing default materialized - see
 * `materializeTraitTypeArguments`), against the scope in effect now - used
 * when building a signature's persisted `genericParamBounds`, so a later
 * call site checks the trait visible where the callee was declared, not
 * where it's called. `resolveTraitName` defaults to live-frame
 * `lookupTrait`; `registerTraits`'s own prepass passes a
 * `StructuralScope`-based resolver instead, since live frames don't yet
 * reflect a nested trait's own scope that early (see that resolver's own
 * doc comment). */
export function resolveBoundNames(
  ctx: AnalysisContext,
  bounds: ReadonlyMap<string, readonly ParsedBoundTraitRef[]>,
  resolveTraitName: (name: string) => string = (name) =>
    lookupTrait(ctx, name) ?? name,
): ReadonlyMap<string, readonly Semantics.BoundTraitRef[]> {
  return new Map(
    [...bounds].map(([param, refs]) => [
      param,
      refs.map((ref) => {
        const name = resolveTraitName(ref.name);
        const typeArguments = ref.typeArguments.map((arg) =>
          resolveSlice1Type(ctx, arg, arg.tokenId),
        );
        return {
          name,
          typeArguments: materializeTraitTypeArguments(
            ctx,
            name,
            typeArguments,
            0,
          ),
        };
      }),
    ]),
  );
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
      resolveSlice1Type(ctx, param.default.value, param.default.value.tokenId),
    );
  }
  return defaults;
}

/** Same as `declaredGenericParamBounds`, but keeps each bound's own resolved
 * type arguments - `abstractWitnessParamName` needs them to reproduce
 * `recordWitnessParams`'s parameterized witness name exactly, not just the
 * bare trait name `declaredGenericParamBounds` reduces to. */
export function declaredGenericParamBoundRefs(
  ctx: AnalysisContext,
  name: string,
): readonly {
  readonly traitName: string;
  readonly typeArguments: readonly Semantics.Type[];
}[] {
  const innermost = ctx.genericParamBoundStack.at(-1);
  return (innermost?.get(name) ?? []).map((ref) => {
    const traitName = lookupTrait(ctx, ref.name) ?? ref.name;
    const typeArguments = ref.typeArguments.map((arg) =>
      resolveSlice1Type(ctx, arg, arg.tokenId),
    );
    return {
      traitName,
      typeArguments: materializeTraitTypeArguments(
        ctx,
        traitName,
        typeArguments,
        0,
      ),
    };
  });
}

/**
 * Every trait among `seedTraitNames` or reachable from one through a
 * supertrait chain that declares an associated type named `assocName`,
 * preserving first-seen order so a caller can report a deterministic
 * ambiguity list. Shared by `Self::X` inside a trait's own declaration
 * (`seedTraitNames` is just that trait's own name) and `T::X` for a bound
 * generic parameter (`seedTraitNames` is every trait `T` is directly bound
 * to) - both are the same question: which of a known set of traits (plus
 * their own supertraits) declares this name.
 */
function collectAssociatedTypeTraits(
  ctx: AnalysisContext,
  seedTraitNames: readonly string[],
  assocName: string,
  visiting: ReadonlySet<string> = new Set(),
): readonly string[] {
  const found: string[] = [];
  for (const traitName of seedTraitNames) {
    if (visiting.has(traitName)) continue;
    const trait = ctx.traitRegistry.get(traitName);
    if (trait === undefined) continue;
    if (trait.associatedTypes.includes(assocName)) found.push(traitName);
    const nextVisiting = new Set(visiting).add(traitName);
    for (const viaSupertrait of collectAssociatedTypeTraits(
      ctx,
      trait.supertraits,
      assocName,
      nextVisiting,
    )) {
      if (!found.includes(viaSupertrait)) found.push(viaSupertrait);
    }
  }
  return found;
}

/** Which trait among a searched set declares an associated type - shared
 * result shape for every `Self::X`/`T::X` resolution site, so each caller
 * handles "found"/"ambiguous"/"not found" the same way instead of
 * re-deriving them from `collectAssociatedTypeTraits`'s own match list. */
type AssociatedTypeSearchResult =
  | { readonly kind: "Found"; readonly traitName: string }
  | { readonly kind: "Ambiguous"; readonly matches: readonly string[] }
  | { readonly kind: "NotFound" };

export function resolveAssociatedTypeTrait(
  ctx: AnalysisContext,
  seedTraitNames: readonly string[],
  assocName: string,
): AssociatedTypeSearchResult {
  const matches = collectAssociatedTypeTraits(ctx, seedTraitNames, assocName);
  if (matches.length > 1) return { kind: "Ambiguous", matches };
  const match = matches[0];
  return match === undefined
    ? { kind: "NotFound" }
    : { kind: "Found", traitName: match };
}

/**
 * Warns when a generic parameter's name collides with an outer struct or
 * enum - the parameter still wins; this only flags the ambiguity for
 * the reader.
 */
export function resolveDeclaredGenericParam(
  ctx: AnalysisContext,
  name: string,
  tokenId: number,
  path: Parser.Path,
): Semantics.Type {
  if (
    lookupStruct(ctx, name) !== undefined ||
    lookupEnum(ctx, name) !== undefined
  ) {
    emitWarning(ctx, { kind: "SemGenericParamShadowsType", name }, tokenId);
  }
  return { kind: "NamedType", tokenId, path };
}

/**
 * True for `Self`, or `Self` under any number of `&`/`&mut` wrappers - used
 * to suppress a second, downstream type-mismatch diagnostic against
 * `validateSlice1Type`'s `UnitType` error-recovery placeholder for `Self`
 * (the placeholder is indistinguishable from a genuine unit type once
 * resolved, so a non-unit body/initializer would otherwise cascade a
 * spurious mismatch on top of `HEDGE-NAME-006`).
 */
export function isSelfType(type: Parser.Type): boolean {
  if (type.kind === "ReferenceType") {
    return isSelfType(type.referent);
  }
  return (
    type.kind === "NamedType" &&
    type.path.segments.length === 1 &&
    type.path.segments[0] === "Self"
  );
}

/** A `Self`-rooted type decomposed: `assoc` is the projected name for
 * `Self::Assoc`, `undefined` for a bare `Self`. */
interface SelfRootedReturn {
  readonly assoc: string | undefined;
}

/** `Self`, `Self::Assoc`, or either under any number of `&`/`&mut` wrappers;
 * `undefined` for anything else. */
function selfRootedProjection(type: Parser.Type): SelfRootedReturn | undefined {
  if (type.kind === "ReferenceType") {
    return selfRootedProjection(type.referent);
  }
  if (type.kind !== "NamedType" || type.path.segments[0] !== "Self") {
    return undefined;
  }
  return { assoc: type.path.segments[1] };
}

/** A method body's trailing expression can't be structurally checked against
 * an abstract `Self` or an unresolved `Self::Assoc` projection, so the
 * return-type mismatch is suppressed rather than cascading. The check runs
 * only when the `Self`-rooted type actually resolved: a bare `Self` against a
 * nominal impl target, or a `Self::Assoc` the impl defines - checking
 * membership directly rather than inspecting the resolved type's kind, since
 * an impl may legitimately define `type Assoc = ();`. */
export function returnTypeResistsBodyCheck(
  ctx: AnalysisContext,
  declaredReturnType: Parser.Type,
): boolean {
  const rooted = selfRootedProjection(declaredReturnType);
  if (rooted === undefined) return false;
  const self = currentSelfContext(ctx);
  if (self?.kind !== "Impl" || !isNominalType(self.targetType)) return true;
  return rooted.assoc !== undefined && !self.associatedTypes.has(rooted.assoc);
}

/** Shared by both `validateProjectionType` branches that search a set of
 * bound traits for one declaring `assocName` - two or more matches is
 * ambiguous either way, worded identically regardless of whether the search
 * came from `Self`'s own trait or a generic parameter's bounds. */
function emitAmbiguousAssociatedType(
  ctx: AnalysisContext,
  tokenId: number,
  assocName: string,
  matches: readonly string[],
): Semantics.Type {
  const matchList = matches.map((n) => `\`${bareTypeName(n)}\``).join(", ");
  emitError(
    ctx,
    { kind: "SemAssocTypeAmbiguous", assocName, traitList: matchList },
    tokenId,
  );
  return { kind: "UnitType", tokenId };
}

/** `HEDGE-TRAIT-005` plus the `UnitType` error-recovery placeholder - no
 * trait in the searched set declares the associated type. `message` is
 * caller-supplied because the phrasing depends on what the search was rooted
 * in (a concrete impl, a trait, a generic parameter's bounds). */
export function emitUnresolvedAssociatedType(
  ctx: AnalysisContext,
  tokenId: number,
  kind: DiagnosticKind,
): Semantics.Type {
  emitError(ctx, kind, tokenId);
  return { kind: "UnitType", tokenId };
}

/** The shared tail of the two abstract projection paths (`Self::X` in a
 * trait, `T::X` for a bound parameter): search `seedTraitNames` and their
 * supertraits for the one declaring `assocName` - a lone match becomes a
 * projection node named after `projectionBaseName`, several are ambiguous,
 * none emits `notFoundMessage`. Callers differ only in the seed set and the
 * two diagnostic wordings. Never called with an empty seed set - that falls
 * through to the "unsupported qualified path" diagnostic instead. */
export function resolveAbstractProjection(
  ctx: AnalysisContext,
  search: {
    readonly seedTraitNames: readonly string[];
    readonly projectionBaseName: string;
    readonly assocName: string;
    readonly tokenId: number;
    readonly notFoundKind: DiagnosticKind;
  },
): Semantics.Type {
  const { assocName, tokenId } = search;
  const result = resolveAssociatedTypeTrait(
    ctx,
    search.seedTraitNames,
    assocName,
  );
  switch (result.kind) {
    case "Ambiguous":
      return emitAmbiguousAssociatedType(
        ctx,
        tokenId,
        assocName,
        result.matches,
      );
    case "Found":
      return makeProjectionType(
        tokenId,
        result.traitName,
        assocName,
        search.projectionBaseName,
      );
    case "NotFound":
      return emitUnresolvedAssociatedType(ctx, tokenId, search.notFoundKind);
    default:
      return assertNever(result, "Unexpected associated-type search result");
  }
}

/** Builds the unresolved-projection node itself - shared by every site that
 * reaches a `Found` `AssociatedTypeSearchResult`, so the `NamedType`-shaped
 * `selfType` (see `ProjectionType`'s own doc comment) is only ever
 * constructed in one place. */
function makeProjectionType(
  tokenId: number,
  traitName: string,
  assocName: string,
  selfBaseName: string,
): Semantics.Type {
  return {
    kind: "Projection",
    tokenId,
    traitName,
    assocName,
    selfType: {
      kind: "NamedType",
      tokenId,
      path: { absolute: false, segments: [selfBaseName] },
    },
  };
}

/** Fills in any trailing generic parameter(s) a reference to `decl` omits
 * (`Marker` against `struct Marker<T = i32>`, or a declared bound `T: Thing`
 * against `trait Thing<U = i32>`) with their own declared default,
 * substituted against whatever earlier parameters the same reference did
 * supply (`bindingOrDefault`'s own forward-substitution rule) - so an
 * omitted-default reference and its fully explicit spelling resolve to the
 * identical `typeArguments` list, instead of comparing unequal via
 * `typesEqual`'s structural check (a nominal type reference) or being
 * treated as an unparameterized request that matches any instantiation (a
 * trait bound, via `materializeTraitTypeArguments` below). A no-op once
 * every declared parameter is already supplied. */
export function materializeTrailingGenericDefaults(
  decl: {
    readonly generics: readonly string[];
    readonly genericParamDefaults: ReadonlyMap<string, Semantics.Type>;
  },
  typeArguments: readonly Semantics.Type[],
  tokenId: number,
): readonly Semantics.Type[] {
  if (typeArguments.length >= decl.generics.length) return typeArguments;
  const bindings: GenericBindings = new Map();
  for (const [i, name] of decl.generics
    .slice(0, typeArguments.length)
    .entries()) {
    const type = typeArguments[i];
    if (type !== undefined) bindings.set(name, { type, tokenId });
  }
  const result: Semantics.Type[] = [...typeArguments];
  for (const name of decl.generics.slice(typeArguments.length)) {
    const binding = bindingOrDefault(
      name,
      decl.genericParamDefaults,
      bindings,
      tokenId,
    );
    if (binding === undefined) break;
    result.push(binding.type);
  }
  return result;
}

/** Whether `elementType` is a bare declared generic parameter with no type
 * arguments - the shape that, as an array's element type behind a
 * reference, combines two individually-supported single hops (`&T`,
 * `[T; N]`) that are deliberately not supported together, since each hop's
 * own call-site inference/substitution only ever unwraps one level. Returns
 * the parameter's name when it matches, so the caller can reject the
 * combined shape deliberately instead of letting the ordinary recursive
 * resolution silently accept it. */
export function bareGenericArrayElementName(
  ctx: AnalysisContext,
  elementType: Parser.Type,
): Option<string> {
  if (
    elementType.kind !== "NamedType" ||
    elementType.path.segments.length !== 1 ||
    elementType.typeArguments.length > 0
  ) {
    return none();
  }
  const name = elementType.path.segments[0];
  return name !== undefined && isDeclaredGenericParam(ctx, name)
    ? some(name)
    : none();
}

/** Every `type Name;` (no value) declared directly in an item list - a
 * trait's own required associated types. Shared with `providedAssociatedTypes`
 * below, which instead wants the `some(value)` half of the same filter. */
export function requiredAssociatedTypeNames(
  items: readonly Parser.Item[],
): readonly string[] {
  return items.flatMap((decl) =>
    decl.kind === "TypeAlias" && !isSome(decl.value) ? [decl.name.text] : [],
  );
}

/** Combines an enclosing trait/impl's own generics with one of its own
 * methods' own - a method's type parameters need to be visible alongside
 * the enclosing item's while resolving that one method's signature, but
 * `genericParamStack` only ever consults its top frame (a deliberate
 * scoping choice elsewhere - a nested item doesn't inherit an enclosing
 * one's generics), so pushing the item's own generics once and the
 * method's own separately would just have the second push shadow the
 * first. One merged push, scoped to a single method's own resolution,
 * makes both visible together instead. */
export function mergedGenericScope(
  outerGenerics: readonly Parser.GenericParam[],
  outerWhereClause: Option<Parser.WhereClause>,
  innerGenerics: readonly Parser.GenericParam[],
  innerWhereClause: Option<Parser.WhereClause>,
): {
  generics: readonly Parser.GenericParam[];
  whereClause: Option<Parser.WhereClause>;
} {
  const predicates = [
    ...(isSome(outerWhereClause) ? outerWhereClause.value.predicates : []),
    ...(isSome(innerWhereClause) ? innerWhereClause.value.predicates : []),
  ];
  return {
    generics: [...outerGenerics, ...innerGenerics],
    whereClause:
      predicates.length > 0
        ? some({ kind: "WhereClause", predicates })
        : none(),
  };
}

export function toMethodReceiver(
  receiver: Option<Parser.Receiver>,
): Option<Semantics.MethodReceiver> {
  return mapSome(receiver, (r) => ({ byRef: r.byRef, mutable: r.mutable }));
}

/** The concrete struct/enum name of the innermost open impl's `Self` target,
 * or `undefined` in a trait body (abstract `Self`) or a non-nominal impl
 * target. Used to resolve `Self { .. }` / `Self(..)` in a method body. */
function selfTargetName(ctx: AnalysisContext): string | undefined {
  const self = currentSelfContext(ctx);
  if (self?.kind !== "Impl" || !isNominalType(self.targetType))
    return undefined;
  return bareTypeName(self.targetType.name);
}

/** Substitutes a raw path-head name that's literally `Self` for the concrete
 * struct/enum name it stands for; any other name passes through unchanged.
 * `undefined` only for a `Self` with no concrete target in scope (a trait
 * body, or a non-nominal impl target) - callers decide their own fallback. */
export function resolveSelfAwareName(
  ctx: AnalysisContext,
  rawName: string,
): string | undefined {
  return rawName === "Self" ? selfTargetName(ctx) : rawName;
}

/** The `SelfContext` a bodied inherent-impl item (a method, an associated
 * const) resolves `Self` against - no trait, no associated-type definitions. */
export function inherentSelfContext(targetType: Semantics.Type): SelfContext {
  return {
    kind: "Impl",
    targetType,
    traitName: none(),
    associatedTypes: new Map(),
  };
}

/** `traitName`'s own directly declared associated-type names (empty for an
 * unregistered or associated-type-free trait) - shared by the completeness
 * check above and the two places that build an impl's own resolved
 * `associatedTypeDefs` map, so a definition the trait doesn't declare is
 * excluded from both consistently, not just flagged in one of them. */
export function declaredAssociatedTypeNames(
  ctx: AnalysisContext,
  traitName: string,
): readonly string[] {
  return ctx.traitRegistry.get(traitName)?.associatedTypes ?? [];
}

/** Non-emitting counterpart to `validateProjectionType`'s bound-parameter
 * branch - `undefined` for anything that doesn't cleanly resolve (an
 * unbound or ambiguous base), since the caller's own fallback to `UnitType`
 * already covers every failure case without needing to distinguish them. */
function resolveProjectionType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  fallbackTokenId: number,
): Semantics.Type | undefined {
  const baseName = type.path.segments[0];
  const assocName = type.path.segments[1];
  if (baseName === undefined || assocName === undefined) return undefined;
  if (baseName === "Self") {
    const self = currentSelfContext(ctx);
    if (self?.kind === "Impl") return self.associatedTypes.get(assocName);
    if (self?.kind === "Trait" && self.associatedTypes.includes(assocName)) {
      return makeProjectionType(
        fallbackTokenId,
        self.traitName,
        assocName,
        "Self",
      );
    }
    return undefined;
  }
  if (!isDeclaredGenericParam(ctx, baseName)) return undefined;
  const result = resolveAssociatedTypeTrait(
    ctx,
    declaredGenericParamBounds(ctx, baseName),
    assocName,
  );
  return result.kind === "Found"
    ? makeProjectionType(fallbackTokenId, result.traitName, assocName, baseName)
    : undefined;
}

/** Non-emitting `Self` resolution: concrete impl target inside an impl,
 * abstract `Self` inside a trait, error-recovery unit elsewhere (the
 * emitting `validateNamedType` reports the last case). */
function resolveSelfNamedType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  fallbackTokenId: number,
): Semantics.Type {
  const self = currentSelfContext(ctx);
  if (self?.kind === "Impl") return self.targetType;
  if (self?.kind === "Trait") {
    return { kind: "NamedType", tokenId: fallbackTokenId, path: type.path };
  }
  return { kind: "UnitType", tokenId: fallbackTokenId };
}

/**
 * Must resolve user-declared names too, not just primitives, or every
 * struct and enum in a signature becomes `()` and call-site checking
 * silently passes. Non-emitting counterpart to `validateNamedType`.
 */
function resolveNamedType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  fallbackTokenId: number,
): Semantics.Type {
  if (type.path.segments.length === 1) {
    const name = type.path.segments[0];
    assert(name !== undefined, "Name segment missing");
    if (name === "Self") {
      return resolveSelfNamedType(ctx, type, fallbackTokenId);
    }
    if (isDeclaredGenericParam(ctx, name) && type.typeArguments.length === 0) {
      return { kind: "NamedType", tokenId: fallbackTokenId, path: type.path };
    }
    const prim = namedTypeToPrimitive(name);
    if (isSome(prim)) return prim.value;
    const resolved = lookupStructOrEnumType(ctx, name);
    if (resolved !== undefined) {
      const suppliedTypeArguments = type.typeArguments.map((arg) =>
        resolveSlice1Type(ctx, arg, arg.tokenId),
      );
      const decl = lookupStruct(ctx, name) ?? lookupEnum(ctx, name);
      const typeArguments =
        decl === undefined
          ? suppliedTypeArguments
          : materializeTrailingGenericDefaults(
              decl,
              suppliedTypeArguments,
              fallbackTokenId,
            );
      return withTypeArguments(resolved, typeArguments);
    }
  }
  if (type.path.segments.length === 2) {
    const projection = resolveProjectionType(ctx, type, fallbackTokenId);
    if (projection !== undefined) return projection;
  }
  return { kind: "UnitType", tokenId: fallbackTokenId };
}

/** `resolveSlice1Type`'s own `ReferenceType` case, split out to stay under
 * the branch-count ceiling - mirrors `validateSlice1Type`'s rejection of a
 * reference to an array of a generic element (see that function's own doc
 * comment), non-emitting, landing on the same `UnitType` recovery
 * placeholder `validateSlice1Type` reports for real once the declaration's
 * own body is analyzed. */
function resolveReferenceType(
  ctx: AnalysisContext,
  type: Parser.ReferenceType,
  fallbackTokenId: number,
): Semantics.Type {
  if (
    type.referent.kind === "ArrayType" &&
    isSome(bareGenericArrayElementName(ctx, type.referent.elementType))
  ) {
    return { kind: "UnitType", tokenId: fallbackTokenId };
  }
  return {
    kind: "ReferenceType",
    tokenId: fallbackTokenId,
    mutable: type.mutable,
    referent: resolveSlice1Type(ctx, type.referent, type.referent.tokenId),
  };
}

/**
 * Resolves a declared type without emitting, for building a signature
 * before the declaration is analyzed - emitting here would double-report.
 */
export function resolveSlice1Type(
  ctx: AnalysisContext,
  type: Parser.Type,
  fallbackTokenId: number,
): Semantics.Type {
  switch (type.kind) {
    case "NamedType":
      return resolveNamedType(ctx, type, fallbackTokenId);
    case "UnitType":
      return type;
    case "ReferenceType":
      return resolveReferenceType(ctx, type, fallbackTokenId);
    case "ArrayType":
      return {
        kind: "ArrayType",
        elementType: resolveSlice1Type(
          ctx,
          type.elementType,
          type.elementType.tokenId,
        ),
        // No `ctx` here (see this function's own callers - only used for a
        // function's pre-registration signature type, before its body is
        // analyzed), so a non-literal length can't be const-folded yet.
        // `validateSlice1Type` resolves the real length later, with full
        // context, when the function's own parameters are actually
        // analyzed - this placeholder only affects a caller that resolves
        // against this function's forward-registered signature before then.
        length:
          type.length.kind === "IntLiteral"
            ? Number(intLiteralValue(type.length))
            : 0,
      };
    case "DynType": {
      const bareName = type.bound.path.segments.at(-1) ?? "";
      const traitId = lookupTrait(ctx, bareName);
      const registered =
        traitId === undefined ? undefined : ctx.traitRegistry.get(traitId);
      // Non-emitting - `validateSlice1Type` reports an unknown/non-trait name
      // or a non-object-safe trait once the declaration's body is analyzed;
      // here just mirror the type it lands on (`DynType` or the recovery
      // `UnitType`) so a forward-registered signature matches.
      return traitId !== undefined &&
        registered !== undefined &&
        isNone(registered.notObjectSafe)
        ? { kind: "DynType", tokenId: fallbackTokenId, traitId }
        : { kind: "UnitType", tokenId: fallbackTokenId };
    }
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}
