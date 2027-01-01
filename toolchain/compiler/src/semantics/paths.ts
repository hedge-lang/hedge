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
  lookupEnum,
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

/** The module a path's prefix names, and the segments after it. None when the
 * path has no prefix or climbs above the root. */
function splitModulePrefix(
  ctx: AnalysisContext,
  segments: readonly string[],
): Option<{ base: readonly string[]; rest: string[] }> {
  const [head, ...rest] = segments;
  if (head === "self") return some({ base: ctx.modulePath, rest });
  if (head === "package") return some({ base: [], rest });
  if (head !== "super") return none();
  let climbed = 1;
  while (rest[0] === "super") {
    rest.shift();
    climbed += 1;
  }
  const depth = ctx.modulePath.length - climbed;
  if (depth < 0) return none();
  return some({ base: ctx.modulePath.slice(0, depth), rest });
}

/** A `self::` path to a function, which is then known by its own name. */
function analyzeModulePath(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
): Option<Semantics.PathExpression> {
  const prefix = splitModulePrefix(ctx, path.path.segments);
  if (!isSome(prefix)) return none();
  const { base, rest } = prefix.value;
  const name = rest.pop();
  if (name === undefined) return none();
  const module = ctx.modules.get([...base, ...rest].join("::"));
  if (module?.functionNames.has(name) !== true) return none();
  const found = module.frame.vars.get(name);
  if (found === undefined) return none();
  ctx.facts.moduleUses.set(path.tokenId, name);
  return some({
    ...path,
    path: { absolute: false, segments: [name] },
    type: found.type,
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
