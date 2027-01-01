import { analyzeAssociatedItemPath } from "./traits/methods.js";
import { constructionResultType } from "./substitute.js";
import { NO_TYPE_YET } from "./names.js";
import type {
  AnalysisContext,
  DeclGenerics,
  GenericBindings,
} from "./model.js";
import {
  resolveOrReportGenericTypeArguments,
  seedConstructionExpectedType,
  seedTurbofishBindingsFromArgs,
} from "./infer.js";
import {
  emitError,
  isVisible,
  lookupEnum,
  lookupStruct,
  lookupTrait,
  resolve,
  boundariesCrossed,
} from "./context.js";
import { type Option, isSome, none, some } from "../option.js";
import type { DiagnosticKind } from "../diagnostics/index.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/** A generic enum's unit-variant type for a bare path reference
 * (`Option::None`, no call syntax) - the path-expression counterpart to
 * `checkGenericPositionalConstruction`'s own unit-variant handling, minus
 * positional-argument seeding (a bare variant path has none). An explicit
 * turbofish (`Option::None::<i32>`) takes priority over `expectedType`,
 * matching call-syntax construction's own precedence - a disagreement
 * between the two is then reported against the turbofish, not silently
 * resolved by whichever ran last. Falls back to
 * `resolveOrReportGenericTypeArguments`'s own "cannot infer" diagnostic
 * when neither resolves a parameter. A non-generic enum returns its
 * declared type unchanged, skipping all of this. */
function resolveUnitVariantPathType(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  enumDecl: Semantics.EnumDecl,
  expectedType: Semantics.Type | undefined,
): Semantics.Type {
  if (enumDecl.generics.length === 0) return enumDecl.type;
  const calleeNameText = path.path.segments.join("::");
  const generics: DeclGenerics = {
    params: enumDecl.generics,
    defaults: enumDecl.genericParamDefaults,
  };
  const bindings: GenericBindings = new Map();
  seedTurbofishBindingsFromArgs(
    ctx,
    path.tokenId,
    path.typeArguments,
    calleeNameText,
    generics,
    bindings,
  );
  const expectedTypeConflicted =
    expectedType !== undefined &&
    seedConstructionExpectedType(
      ctx,
      path.tokenId,
      calleeNameText,
      enumDecl.type,
      expectedType,
      enumDecl.generics,
      bindings,
    );
  const typeArguments = resolveOrReportGenericTypeArguments(
    ctx,
    path.tokenId,
    generics,
    bindings,
  );
  return constructionResultType(
    expectedTypeConflicted,
    expectedType,
    enumDecl.type,
    typeArguments,
  );
}

/**
 * `Enum::Variant`-shaped construction paths - the construction-side
 * counterpart to the pattern-position resolvers above, name-driven off the
 * path's segments rather than type-driven off a scrutinee. `none()` when
 * `segments[0]` isn't a known enum, falling through to the generic
 * multi-segment-path placeholder.
 *
 * Only resolves a bare unit-variant reference (`Message::Quit`) -
 * `analyzeCall`/`analyzeStructExpression` handle the call/struct-literal
 * forms themselves, since only they know the syntactic context. A bare
 * tuple/struct variant reference (`let x = Message::Move;`) still falls to
 * `none()` - real constructor-function-value semantics are out of scope.
 * `expectedType` seeds a generic enum's otherwise-unresolvable type
 * arguments - see `resolveUnitVariantPathType`.
 */
function analyzeEnumVariantPathConstruction(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  segments: readonly string[],
  expectedType: Semantics.Type | undefined,
): Option<Semantics.PathExpression> {
  const [enumName, variantName] = segments;
  if (enumName === undefined || variantName === undefined) return none();
  // A `Self`-headed path in a trait body is an associated-item reference
  // against an abstract `Self`, not an enum variant - don't claim it with a
  // misleading "cannot find enum `Self`".
  if (enumName === "Self") return none();
  const enumDecl = lookupEnum(ctx, enumName);
  if (enumDecl === undefined) {
    const type = emitError(
      ctx,
      { kind: "SemCannotFindEnum", name: enumName },
      path.tokenId,
    );
    return some({ ...path, type });
  }
  const variant = enumDecl.variants.find((v) => v.name.text === variantName);
  if (variant === undefined) {
    const type = emitError(
      ctx,
      { kind: "SemNoVariantOnEnum", variant: variantName, enumName },
      path.tokenId,
    );
    return some({ ...path, type });
  }
  if (isSome(variant.body)) return none();
  return some({
    ...path,
    type: resolveUnitVariantPathType(ctx, path, enumDecl, expectedType),
  });
}

/** Records which local a use names, or rejects one that belongs to an
 * enclosing function, since a `fn` or method captures nothing. A local `fn`
 * has no declaration and stays visible to its sibling functions, though not
 * to methods, which are emitted at module scope. */
function recordLocalUse(
  ctx: AnalysisContext,
  useTokenId: number,
  name: string,
  declaration: Option<number>,
): void {
  const crossed = boundariesCrossed(ctx, name);
  if (crossed.has("method")) {
    emitError(ctx, { kind: "SemMethodUsesEnclosingLocal", name }, useTokenId);
  } else if (crossed.has("fn") && isSome(declaration)) {
    emitError(ctx, { kind: "SemFnUsesEnclosingLocal", name }, useTokenId);
  } else if (isSome(declaration)) {
    ctx.facts.bindings.set(useTokenId, declaration.value);
  }
}

/** What a path's leading segments say about where it starts. */
type ModulePrefix =
  | { readonly kind: "None" }
  | { readonly kind: "AboveRoot" }
  | {
      readonly kind: "Module";
      readonly base: readonly string[];
      readonly rest: readonly string[];
    };

function readModulePrefix(
  ctx: AnalysisContext,
  segments: readonly string[],
): ModulePrefix {
  const [head, ...rest] = segments;
  if (head === "self") return { kind: "Module", base: ctx.modulePath, rest };
  if (head === "package") return { kind: "Module", base: [], rest };
  if (head !== "super") return { kind: "None" };
  let climbed = 1;
  while (rest[climbed - 1] === "super") climbed += 1;
  const depth = ctx.modulePath.length - climbed;
  if (depth < 0) return { kind: "AboveRoot" };
  return {
    kind: "Module",
    base: ctx.modulePath.slice(0, depth),
    rest: rest.slice(climbed - 1),
  };
}

function findFunction(
  ctx: AnalysisContext,
  modulePath: readonly string[],
  name: string,
): Option<Semantics.Type> {
  const module = ctx.modules.get(modulePath.join("::"));
  const item = module?.items.get(name);
  if (module === undefined || item?.kind !== "Function") return none();
  if (!isVisible(item.declared, ctx.modulePath)) return none();
  const found = module.frame.vars.get(name);
  if (found === undefined) return none();
  return some(found.type);
}

/** Whether a file, or a directory of files, sits at `modulePath`. */
function isModule(
  ctx: AnalysisContext,
  modulePath: readonly string[],
): boolean {
  const key = modulePath.join("::");
  if (ctx.modules.has(key)) return true;
  return [...ctx.modules.keys()].some((other) => other.startsWith(`${key}::`));
}

/** Why a prefixed path reaches no function: it is cut after its first segment
 * that is not a module, which either is some other item or names nothing. */
function unreachedKind(
  ctx: AnalysisContext,
  segments: readonly string[],
  base: readonly string[],
  rest: readonly string[],
): DiagnosticKind {
  const missing = rest
    .slice(0, -1)
    .findIndex((_, at) => !isModule(ctx, [...base, ...rest.slice(0, at + 1)]));
  let at = missing;
  if (missing < 0) at = rest.length - 1;
  const owner = ctx.modules.get([...base, ...rest.slice(0, at)].join("::"));
  const path = segments
    .slice(0, segments.length - rest.length + at + 1)
    .join("::");
  if (owner?.items.has(rest[at] ?? "") === true) {
    return { kind: "SemModulePathNotFunction", path };
  }
  return { kind: "SemModuleNotFound", path };
}

function failedPath(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  kind: DiagnosticKind,
): Option<Semantics.PathExpression> {
  return some({
    kind: "PathExpression",
    tokenId: path.tokenId,
    path: path.path,
    type: emitError(ctx, kind, path.tokenId),
  });
}

/** A type named `package` is still reachable by its name. */
function namesType(ctx: AnalysisContext, name: string): boolean {
  return (
    lookupStruct(ctx, name) !== undefined ||
    lookupEnum(ctx, name) !== undefined ||
    lookupTrait(ctx, name) !== undefined
  );
}

/** The error for a `package::` path to a struct, which cannot be built through
 * it yet. */
export function rejectPackageStruct(
  ctx: AnalysisContext,
  { path, tokenId }: Parser.StructExpression,
  checked: {
    readonly fields: Semantics.FieldInit[];
    readonly base: Option<Semantics.Expression>;
  },
): Option<Semantics.StructExpression> {
  const [head, ...rest] = path.segments;
  if (head !== "package" || rest.length === 0 || namesType(ctx, head)) {
    return none();
  }
  const type = emitError(
    ctx,
    { kind: "ParseKeywordNotSupported", keyword: head },
    tokenId,
  );
  return some({
    kind: "StructExpression",
    tokenId,
    path,
    fields: checked.fields,
    base: checked.base,
    type,
  });
}

/** A path to another module's function that leaves off where it starts. */
function analyzeUnprefixedPath(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
): Option<Semantics.PathExpression> {
  const { segments } = path.path;
  const [head] = segments;
  const name = segments.at(-1);
  if (segments.length < 2 || head === undefined || name === undefined) {
    return none();
  }
  if (namesType(ctx, head)) return none();
  const modules = segments.slice(0, -1);
  const written = segments.join("::");
  const starts = [
    { prefix: "self", base: ctx.modulePath },
    { prefix: "package", base: [] },
  ];
  const start = starts.find(({ base }) =>
    isSome(findFunction(ctx, [...base, ...modules], name)),
  );
  if (start === undefined) return none();
  return failedPath(ctx, path, {
    kind: "SemPathWithoutModulePrefix",
    path: written,
    suggestion: `${start.prefix}::${written}`,
  });
}

/** A `self::`, `super::` or `package::` path to a function, which is then
 * known by its own name. */
function analyzeModulePath(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
): Option<Semantics.PathExpression> {
  const { segments } = path.path;
  // `package::A` is the item of a type named `package`, if one is in scope. A
  // longer path can only be a module path.
  if (segments.length === 2 && namesType(ctx, segments[0] ?? "")) return none();
  const prefix = readModulePrefix(ctx, segments);
  if (prefix.kind === "None") return analyzeUnprefixedPath(ctx, path);
  if (prefix.kind === "AboveRoot") {
    return failedPath(ctx, path, {
      kind: "SemPathAboveRoot",
      path: segments.join("::"),
    });
  }
  const { base, rest } = prefix;
  const name = rest.at(-1);
  if (name === undefined) return none();
  const found = findFunction(ctx, [...base, ...rest.slice(0, -1)], name);
  if (!isSome(found)) {
    if (namesType(ctx, segments[0] ?? "")) return none();
    return failedPath(ctx, path, unreachedKind(ctx, segments, base, rest));
  }
  ctx.facts.moduleUses.set(path.tokenId, name);
  return some({
    kind: "PathExpression",
    tokenId: path.tokenId,
    path: { absolute: false, segments: [name] },
    type: found.value,
  });
}

export function analyzePath(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  expectedType?: Semantics.Type,
): Semantics.PathExpression {
  const { segments } = path.path;
  const inModule = analyzeModulePath(ctx, path);
  if (isSome(inModule)) return inModule.value;
  if (segments.length === 2) {
    const associated = analyzeAssociatedItemPath(ctx, path, segments);
    if (isSome(associated)) return associated.value;
    const construction = analyzeEnumVariantPathConstruction(
      ctx,
      path,
      segments,
      expectedType,
    );
    if (isSome(construction)) return construction.value;
  }
  if (segments.length > 2) {
    const type = emitError(
      ctx,
      { kind: "SemQualifiedPathsUnsupported" },
      path.tokenId,
    );
    return { ...path, type };
  }
  // A tuple or struct variant named without its fields, or an abstract
  // `Self::NAME`.
  const [name] = segments;
  if (segments.length !== 1 || name === undefined) {
    return { ...path, type: NO_TYPE_YET };
  }
  const resolvedType = resolve(ctx, name);
  if (isSome(resolvedType)) {
    recordLocalUse(ctx, path.tokenId, name, resolvedType.value.declaration);
    return { ...path, type: resolvedType.value.type };
  }
  // Post-parser-gate, a bare `self` can only appear inside a trait/impl method
  // body; unbound there means the method has no receiver.
  const unresolvedKind: DiagnosticKind =
    name === "self"
      ? { kind: "SemSelfWithoutReceiver" }
      : { kind: "SemCannotFindName", name };
  const type = emitError(ctx, unresolvedKind, path.tokenId);
  return { ...path, type };
}
