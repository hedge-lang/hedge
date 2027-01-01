import {
  ALREADY_REPORTED,
  UNIT,
  describeType,
  isNominalType,
  namedTypeToPrimitive,
} from "./names.js";
import type {
  AnalysisContext,
  ParsedBoundTraitRef,
  ScopeFrame,
  ScopedVariable,
  SelfContext,
  StructuralScope,
  Declaration,
  ModuleContext,
} from "./model.js";
import type { Span } from "../span.js";
import { type Option, isSome, mapSome, none, some } from "../option.js";
import { isPreludeToken } from "../lexer/synthetic-span.js";
import {
  type Diagnostic,
  type DiagnosticKind,
  type RelatedLabelKind,
  type RelatedSpan,
  errorDiagnostic,
  warningDiagnostic,
} from "../diagnostics/index.js";
import { assert } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

export function newScopeFrame(kind: ScopeFrame["kind"] = "block"): ScopeFrame {
  return {
    vars: new Map(),
    constDecls: new Map(),
    staticTypes: new Map(),
    types: new Map(),
    enums: new Map(),
    traits: new Map(),
    kind,
    provisional: false,
  };
}

export function pushFrame(
  ctx: AnalysisContext,
  kind: ScopeFrame["kind"] = "block",
): void {
  ctx.frames.push(newScopeFrame(kind));
}

export function popFrame(ctx: AnalysisContext): void {
  ctx.frames.pop();
}

/** The innermost frame. An empty stack is an internal invariant violation. */
export function currentFrame(ctx: AnalysisContext): ScopeFrame {
  const frame = ctx.frames.at(-1);
  assert(frame !== undefined, "no active scope frame");
  return frame;
}

/** `TypeParam` names only, in declaration order - a `LifetimeParam` carries
 * no type identity a signature or field type could ever reference. */
export function genericParamNames(
  generics: readonly Parser.GenericParam[],
): readonly string[] {
  return generics
    .filter((param): param is Parser.TypeParam => param.kind === "TypeParam")
    .map((param) => param.name.text);
}

/** Each `TypeParam`'s own inline trait-bound names (`T: Draw`), keyed by
 * parameter name - a `LifetimeTraitBound` (`T: 'a`) contributes nothing,
 * since it names no trait. Merges in any matching `where`-clause predicate
 * too (`where T: Draw`), since a bound written there is exactly as binding
 * as one written inline - only a `where` predicate whose own type is a bare
 * name matching a declared parameter is recognized, the same scope inline
 * bounds are already limited to. */
export function genericParamBoundNames(
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause> = none(),
): ReadonlyMap<string, readonly ParsedBoundTraitRef[]> {
  const bounds = new Map<string, readonly ParsedBoundTraitRef[]>();
  for (const param of generics) {
    if (param.kind !== "TypeParam") continue;
    bounds.set(param.name.text, traitBoundRefs(param.bounds));
  }
  for (const predicate of isSome(whereClause)
    ? whereClause.value.predicates
    : []) {
    if (
      predicate.type.kind !== "NamedType" ||
      predicate.type.path.segments.length !== 1
    ) {
      continue;
    }
    const name = predicate.type.path.segments[0];
    const existing = name === undefined ? undefined : bounds.get(name);
    if (name === undefined || existing === undefined) continue;
    bounds.set(name, [...existing, ...traitBoundRefs(predicate.bounds)]);
  }
  return bounds;
}

function traitBoundRefs(
  bounds: readonly Parser.TraitBound[],
): readonly ParsedBoundTraitRef[] {
  return bounds
    .filter(
      (bound): bound is Parser.PathTraitBound =>
        bound.kind === "PathTraitBound",
    )
    .map((bound) => ({
      name: bound.path.segments.at(-1) ?? "",
      typeArguments: bound.typeArguments,
    }));
}

export function pushGenericParams(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause> = none(),
): void {
  ctx.genericParamStack.push(new Set(genericParamNames(generics)));
  ctx.genericParamBoundStack.push(
    genericParamBoundNames(generics, whereClause),
  );
}

export function popGenericParams(ctx: AnalysisContext): void {
  ctx.genericParamStack.pop();
  ctx.genericParamBoundStack.pop();
}

/** Only the innermost open item's own type parameters are visible. */
export function isDeclaredGenericParam(
  ctx: AnalysisContext,
  name: string,
): boolean {
  const innermost = ctx.genericParamStack.at(-1);
  return innermost?.has(name) ?? false;
}

/** `receiverType`'s own declared generic-parameter name, when it's a bare
 * reference to one - shared by `methodCandidates` and
 * `applicableInstantiationCount`, which both need to tell an abstract
 * bounded receiver apart from a concrete one the same way. */
export function abstractGenericParamName(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
): string | undefined {
  if (
    receiverType.kind !== "NamedType" ||
    receiverType.path.segments.length !== 1
  ) {
    return undefined;
  }
  const name = receiverType.path.segments[0];
  return name !== undefined && isDeclaredGenericParam(ctx, name)
    ? name
    : undefined;
}

/** The innermost open item's own declared bounds for one of its type
 * parameters, each resolved to its scope-qualified `traitRegistry` key -
 * empty for a parameter with no bounds, or one not declared by the innermost
 * item at all. */
export function declaredGenericParamBounds(
  ctx: AnalysisContext,
  name: string,
): readonly string[] {
  const innermost = ctx.genericParamBoundStack.at(-1);
  return (innermost?.get(name) ?? []).map(
    (ref) => lookupTrait(ctx, ref.name) ?? ref.name,
  );
}

export function pushSelfContext(ctx: AnalysisContext, self: SelfContext): void {
  ctx.selfContextStack.push(self);
}

export function popSelfContext(ctx: AnalysisContext): void {
  ctx.selfContextStack.pop();
}

export function currentSelfContext(
  ctx: AnalysisContext,
): SelfContext | undefined {
  return ctx.selfContextStack.at(-1);
}

/** Innermost frame index whose `select`ed map declares `name`, or -1. */
export function frameIndexOf(
  ctx: AnalysisContext,
  name: string,
  select: (frame: ScopeFrame) => ReadonlyMap<string, unknown>,
): number {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const frame = ctx.frames[i];
    if (frame !== undefined && select(frame).has(name)) {
      return i;
    }
  }
  return -1;
}

/** Innermost-first: an inner declaration shadows an outer one. */
export function lookupStruct(
  ctx: AnalysisContext,
  name: string,
): Semantics.StructDecl | undefined {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const decl = ctx.frames[i]?.types.get(name);
    if (decl !== undefined) return decl;
  }
  return undefined;
}

/** Innermost-first: an inner declaration shadows an outer one. */
export function lookupEnum(
  ctx: AnalysisContext,
  name: string,
): Semantics.EnumDecl | undefined {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const decl = ctx.frames[i]?.enums.get(name);
    if (decl !== undefined) return decl;
  }
  return undefined;
}

/** Innermost-first: the scope-qualified `traitRegistry` key a bare trait
 * name resolves to in the current scope, or `undefined` if no trait of that
 * name is visible. */
export function lookupTrait(
  ctx: AnalysisContext,
  name: string,
): string | undefined {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const tokenId = ctx.frames[i]?.traits.get(name);
    if (tokenId !== undefined) return scopedTypeName(tokenId, name);
  }
  return undefined;
}

/** The scope-qualified key of a trait declared in the program's own top
 * scope - where the std prelude registers. Used to bind an operator to its
 * language trait (`==` to `PartialEq`) so a lexically closer user trait of
 * the same name can't hijack or break it. */
export function lookupPreludeTrait(
  ctx: AnalysisContext,
  name: string,
): string | undefined {
  const tokenId = ctx.frames[0]?.traits.get(name);
  return tokenId === undefined ? undefined : scopedTypeName(tokenId, name);
}

/** Whether `decl` declares the type `identity`, not just one of its name. */
function isDeclarationOf<Decl extends { readonly type: Semantics.Type }>(
  decl: Decl | undefined,
  identity: string,
): decl is Decl {
  return (
    decl !== undefined &&
    isNominalType(decl.type) &&
    decl.type.name === identity
  );
}

/** A bare name's own resolved type if it names a struct or enum in scope -
 * `undefined` for anything else, leaving the caller to decide what "not a
 * struct or enum" means for it (an error, a further fallback, ...). */
export function lookupStructOrEnumType(
  ctx: AnalysisContext,
  name: string,
): Semantics.Type | undefined {
  const structDecl = lookupStruct(ctx, name);
  if (structDecl !== undefined) return structDecl.type;
  const enumDecl = lookupEnum(ctx, name);
  if (enumDecl !== undefined) return enumDecl.type;
  return undefined;
}

export function getType(expr: Semantics.Expression): Semantics.Type {
  return expr.type;
}

/**
 * Names and types available before any user code - Slice 1 prelude.
 *
 * TODO(Hedge-64): `print`'s declared parameter list is a stand-in, not its
 * real signature. Its runtime shim accepts any value and stringifies it,
 * and there is no conversion facility in the language yet, so a strict
 * `str` parameter would make it impossible to print a number at all. Once
 * `Display` exists, this should become a bound on it and
 * `paramsArePlaceholder` should go back to false so calls are checked like
 * any other.
 */
export const BUILTIN_SCOPE: [string, ScopedVariable][] = [
  [
    "print",
    {
      type: {
        kind: "FunctionType",
        params: [{ kind: "PrimitiveStringType" }],
        returnType: UNIT,
        paramsArePlaceholder: true,
        genericParams: [],
        genericParamBounds: new Map(),
        genericParamDefaults: new Map(),
        monomorphizeDeclTokenId: none(),
      },
      mutable: false,
      declaration: none(),
    },
  ],
];

/**
 * Binds a given {@link name} to a specific {@link type} within the current scope of the analysis context.
 *
 * @param ctx - The analysis context containing the scope stack.
 * @param name - The identifier to bind within the current scope.
 * @param scopedVariable - The type associated with the identifier.
 */
export function bind(
  ctx: AnalysisContext,
  name: string,
  scopedVariable: ScopedVariable,
): void {
  currentFrame(ctx).vars.set(name, scopedVariable);
}

/**
 * Resolves the semantic type associated with a given {@link name} within the context's scopes.
 *
 * @param ctx - The analysis context containing scoped information.
 * @param name - The name of the entity to resolve within the context's scopes.
 * @return An optional semantic type if the name is found, or none if it is not.
 */
export function resolve(
  ctx: AnalysisContext,
  name: string,
): Option<ScopedVariable> {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const scopedVariable = ctx.frames[i]?.vars.get(name);
    if (scopedVariable !== undefined) return some(scopedVariable);
  }
  return none();
}

/** The function boundaries between a use of `name` and the frame declaring
 * it, none for a name declared at the root. */
export function boundariesCrossed(
  ctx: AnalysisContext,
  name: string,
): ReadonlySet<ScopeFrame["kind"]> {
  const crossed = new Set<ScopeFrame["kind"]>();
  for (let i = ctx.frames.length - 1; i > 0; i -= 1) {
    const frame = ctx.frames[i];
    if (frame?.vars.has(name) === true) return crossed;
    if (frame !== undefined && frame.kind !== "block") crossed.add(frame.kind);
  }
  return new Set();
}

/**
 * Emits an error diagnostic message for a given token in the analysis context.
 *
 * @param ctx - The analysis context where the error will be recorded.
 * @param message - The error message to emit.
 * @param tokenId - The identifier of the token associated with the error.
 * @param code - Stable identifier for this diagnostic, if it has one.
 * @param relatedSpans - Secondary source locations, e.g. the site a
 *   conflicting value was first bound at.
 * @returns the type of whatever failed, so a caller cannot have one without
 *   having reported something.
 */
export function emitError(
  ctx: AnalysisContext,
  kind: DiagnosticKind,
  tokenId: number,
  relatedSpans?: readonly RelatedSpan[],
): Semantics.ErrorType {
  if (isSome(ctx.currentFunction)) {
    ctx.facts.failedFunctions.add(ctx.currentFunction.value);
  }
  pushDiagnostic(
    ctx,
    errorDiagnostic(kind, spanForToken(ctx, tokenId)),
    relatedSpans,
  );
  return ALREADY_REPORTED;
}

/** Runs `analyze` with errors attributed to the function named at
 * `nameTokenId`. */
export function withinFunction<T>(
  ctx: AnalysisContext,
  nameTokenId: number,
  analyze: () => T,
): T {
  const outer = ctx.currentFunction;
  ctx.currentFunction = some(nameTokenId);
  const result = analyze();
  ctx.currentFunction = outer;
  return result;
}

export function emitWarning(
  ctx: AnalysisContext,
  kind: DiagnosticKind,
  tokenId: number,
  relatedSpans?: readonly RelatedSpan[],
): void {
  pushDiagnostic(
    ctx,
    warningDiagnostic(kind, spanForToken(ctx, tokenId)),
    relatedSpans,
  );
}

function spanForToken(ctx: AnalysisContext, tokenId: number): Option<Span> {
  const token = ctx.tokens[tokenId];
  return token !== undefined ? some(token.span) : none();
}

function pushDiagnostic(
  ctx: AnalysisContext,
  diagnostic: Diagnostic,
  relatedSpans: readonly RelatedSpan[] | undefined,
): void {
  ctx.diagnostics.push(
    relatedSpans !== undefined ? { ...diagnostic, relatedSpans } : diagnostic,
  );
}

/**
 * A type's scope-qualified name. The declaring identifier's own `tokenId`
 * disambiguates two same-named declarations - a purely structural identity
 * assigned at parse time, so it distinguishes shadowed declarations at any
 * depth *and* same-depth siblings alike (frame depth alone conflated two
 * sibling blocks each declaring their own same-named local type, since both
 * see the same `ctx.frames.length` at declaration time).
 */
export function scopedTypeName(nameTokenId: number, name: string): string {
  return `scoped(${nameTokenId})::${name}`;
}

export const EMPTY_STRUCTURAL_SCOPE: StructuralScope = {
  structs: new Map(),
  enums: new Map(),
  traits: new Map(),
  consts: [],
  declarations: new Map(),
};

/** One frame for each block `scope` sits in that declares consts, outermost
 * first, so that a signature there reads them as its block does. The module's
 * own are live already. */
export function constFrames(
  ctx: AnalysisContext,
  scope: StructuralScope,
): readonly ScopeFrame[] {
  return scope.consts.flatMap((layer) => {
    const own = [...layer].filter(
      ([name, decl]) => ctx.frames[0]?.constDecls.get(name) !== decl,
    );
    if (own.length === 0) return [];
    const frame = { ...newScopeFrame(), provisional: true };
    for (const [name, decl] of own) frame.constDecls.set(name, decl);
    return [frame];
  });
}

/** Extends `scope` with every struct/enum/trait/const declared directly in
 * `items` (not recursing into nested bodies) - shadowing whatever the
 * enclosing scope already bound for the same name, the same way a real
 * nested block's own type declarations shadow an outer one. A same-name
 * duplicate is reported by `declareStructName`/`declareEnumName`/
 * `declareTraitName` in the live-frame pass, not here. */
export function extendStructuralScope(
  scope: StructuralScope,
  items: readonly (Parser.Item | Parser.Statement)[],
): StructuralScope {
  // Most item lists declare none of these, such as an impl body, and copying
  // the maps for each of them is quadratic in the number of declarations.
  const declaresName = items.some(
    (item) =>
      item.kind === "Struct" ||
      item.kind === "Enum" ||
      item.kind === "Trait" ||
      item.kind === "Const",
  );
  if (!declaresName) return scope;
  const layer = new Map<string, Parser.ConstDecl>();
  const structs = new Map(scope.structs);
  const enums = new Map(scope.enums);
  const traits = new Map(scope.traits);
  const declarations = new Map(scope.declarations);
  for (const item of items) {
    if (item.kind === "Struct" || item.kind === "Enum") {
      declarations.set(item.name.tokenId, item);
    }
    if (item.kind === "Struct") structs.set(item.name.text, item.name.tokenId);
    else if (item.kind === "Enum") enums.set(item.name.text, item.name.tokenId);
    else if (item.kind === "Trait")
      traits.set(item.name.text, item.name.tokenId);
    else if (item.kind === "Const") layer.set(item.name.text, item);
  }
  const consts = layer.size === 0 ? scope.consts : [...scope.consts, layer];
  return { structs, enums, traits, consts, declarations };
}

/**
 * Resolves a bare struct/enum name against `scope`'s own shadowing-aware
 * bindings to the real, collision-free identity `scopedTypeName` will
 * independently produce for that exact declaration - `none()` when the
 * name isn't a struct/enum in scope at all (a blanket impl's own type
 * parameter, or a genuinely unresolved name).
 */
function resolveStructOrEnumIdentity(
  name: string,
  scope: StructuralScope,
): Option<string> {
  const structTokenId = scope.structs.get(name);
  if (structTokenId !== undefined) {
    return some(scopedTypeName(structTokenId, name));
  }
  const enumTokenId = scope.enums.get(name);
  if (enumTokenId !== undefined) {
    return some(scopedTypeName(enumTokenId, name));
  }
  return none();
}

/** The name a method-dispatch target is keyed and emitted under: the scoped
 * declaration name for a struct/enum, the primitive's own spelling otherwise. */
export function implTargetKeyName(type: Semantics.Type): string {
  return isNominalType(type) ? type.name : describeType(type);
}

/** `resolveStructOrEnumIdentity` widened to a primitive target
 * (`impl Clone for i32`): a primitive has no declaration to shadow, so its
 * identity is its own name, matching `typeIdentity`'s fallback for a
 * non-nominal type. A user struct/enum of the same name still wins. */
export function resolveImplTargetIdentity(
  name: string,
  scope: StructuralScope,
): Option<string> {
  const nominal = resolveStructOrEnumIdentity(name, scope);
  if (isSome(nominal)) return nominal;
  return mapSome(namedTypeToPrimitive(name), describeType);
}

/** The concrete `StructType`/`EnumType` for a name resolved through the
 * structural scope rather than live frames - the prepass resolution, since a
 * block-local target isn't in scope yet. `typeIdentity` of the result equals
 * `resolveStructOrEnumIdentity(name)` and matches the analyzed decl's own
 * `.type`, so a `methodIndex` key built from it lines up at every call site. */
export function structuralStructOrEnumType(
  name: string,
  scope: StructuralScope,
): Semantics.Type | undefined {
  const structTokenId = scope.structs.get(name);
  if (structTokenId !== undefined) {
    return {
      kind: "StructType",
      name: scopedTypeName(structTokenId, name),
      lifetimeArguments: [],
      typeArguments: [],
    };
  }
  const enumTokenId = scope.enums.get(name);
  if (enumTokenId !== undefined) {
    return {
      kind: "EnumType",
      name: scopedTypeName(enumTokenId, name),
      lifetimeArguments: [],
      typeArguments: [],
    };
  }
  return undefined;
}

/** `resolveStructOrEnumIdentity`'s trait counterpart, for the prepass sites
 * that resolve a trait reference against a `StructuralScope` rather than
 * live frames - falls back to the bare name so a genuinely undeclared
 * reference still fails the `traitRegistry` lookup and gets reported. */
export function resolveTraitIdentity(
  name: string,
  scope: StructuralScope,
): string {
  const tokenId = scope.traits.get(name);
  return tokenId === undefined ? name : scopedTypeName(tokenId, name);
}

/** A single `relatedSpans` entry pointing at `tokenId`, or none if the
 * token can't be resolved or belongs to the prelude, whose synthetic offsets
 * mean nothing in the user's source - the shared shape a conflict diagnostic's
 * "inferred here" note takes at every `unifyGenericParam` call site. */
export function relatedSpanAt(
  ctx: AnalysisContext,
  tokenId: number,
  label: RelatedLabelKind,
): readonly RelatedSpan[] {
  const token = ctx.tokens[tokenId];
  if (token === undefined || isPreludeToken(ctx.tokens, tokenId)) return [];
  return [{ span: token.span, label }];
}

/** `none()` if `scrutineeType` isn't an enum, or names an enum this context
 * never registered (an unresolved/erroneous scrutinee type) - callers treat
 * both the same way, falling back to the generic pattern-kind guardrail.
 * Only ever called with an already-dereferenced `effectiveType`
 * (`defaultBindingModeForScrutinee`) - never needs its own reference
 * unwrapping. */
export function resolveEnumDecl(
  ctx: AnalysisContext,
  scrutineeType: Semantics.Type,
): Option<Semantics.EnumDecl> {
  if (scrutineeType.kind !== "EnumType") return none();
  const name = scrutineeType.name.split("::").pop() ?? scrutineeType.name;
  const decl = lookupEnum(ctx, name);
  if (!isDeclarationOf(decl, scrutineeType.name)) return none();
  return some(decl);
}

/** `none()` if `scrutineeType` isn't a plain (non-enum) `StructType`, or names
 * a struct this context never registered - callers treat both the same way,
 * falling back to enum resolution or the generic pattern-kind guardrail.
 * Mirrors `resolveEnumDecl` structurally, but a struct pattern has no variant
 * layer to delegate its own name-check to, so `resolvePlainStructForPattern`
 * must separately verify the pattern's own path names this exact
 * struct, not just any struct sharing its field shape. */
export function resolveStructDecl(
  ctx: AnalysisContext,
  scrutineeType: Semantics.Type,
): Option<Semantics.StructDecl> {
  if (scrutineeType.kind !== "StructType") return none();
  const name = scrutineeType.name.split("::").pop() ?? scrutineeType.name;
  const decl = lookupStruct(ctx, name);
  if (!isDeclarationOf(decl, scrutineeType.name)) return none();
  return some(decl);
}

export function lastPathSegment(path: Parser.Path): string {
  const segment = path.segments.at(-1);
  assert(segment !== undefined, "ICE: path pattern has no segments");
  return segment;
}

/** Makes `module` the one that names are looked up and declared in. */
export function enterModule(ctx: AnalysisContext, module: ModuleContext): void {
  ctx.frames[0] = module.frame;
  ctx.modulePath = module.path;
  ctx.methodIndex = module.methodIndex;
  ctx.assocConstIndex = module.assocConstIndex;
  ctx.diagnostics = module.diagnostics;
  ctx.implRegistry = module.implRegistry;
  ctx.pendingBlanketOverlaps = module.pendingBlanketOverlaps;
  ctx.facts = module.facts;
}

/** Runs `read` with only `module`'s own top scope in view, then returns to
 * where the caller was. */
export function withinModule<T>(
  ctx: AnalysisContext,
  module: ModuleContext,
  read: () => T,
): T {
  const [frame] = ctx.frames;
  assert(frame !== undefined, "no module scope frame");
  const caller: ModuleContext = {
    frame,
    path: ctx.modulePath,
    methodIndex: ctx.methodIndex,
    assocConstIndex: ctx.assocConstIndex,
    implRegistry: ctx.implRegistry,
    pendingBlanketOverlaps: ctx.pendingBlanketOverlaps,
    facts: ctx.facts,
    diagnostics: ctx.diagnostics,
  };
  const frames = ctx.frames.splice(0, ctx.frames.length);
  ctx.frames.push(module.frame);
  enterModule(ctx, module);
  const result = read();
  enterModule(ctx, caller);
  ctx.frames.splice(0, ctx.frames.length, ...frames);
  return result;
}

/** The one check every lookup across modules goes through. `pub` is not
 * enforced yet, so a module sees every declaration. */
export function isVisible(
  _declared: Declaration,
  _from: readonly string[],
): boolean {
  return true;
}
