import { emittableMethods, resolvedMethodFreeFnName } from "./witnesses.js";
import { enumFieldDtsType, semanticTypeToJsPrimitive } from "./types.js";
import { parseFunctionSignature } from "./signatures.js";
import { staticBackingName, staticInitFlagName } from "./rename.js";
import { findStatementEndTokenId, resolveSpan } from "./parts/span.js";
import { toDocComment } from "./parts/doc-comment.js";
import { parseExpression, parseFunction, parseStatement } from "./core.js";
import type { JsimContext } from "./context.js";
import { constValueToLiteralExpression } from "../semantics/literals.js";
import { methodOwnershipKey } from "../ownership/drop-placement.js";
import { isSome, none } from "../option.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/** One module-private copy of each queued callee's already-lowered erased
 * function under its specialized name, in first-use order. */
export function specializedFunctionCopies(
  ctx: JsimContext,
  bodyItems: readonly JSIM.Item[],
): readonly JSIM.FunctionDef[] {
  return [...ctx.specializedNames.values()].flatMap((copy) => {
    const erased = bodyItems.find(
      (item): item is JSIM.FunctionDef =>
        item.kind === "Function" && item.name === copy.calleeName,
    );
    return erased === undefined
      ? []
      : [{ ...erased, name: copy.name, scope: none() }];
  });
}

/** Lowers each marked method body to a top-level free function with `self` as
 * the first parameter (a trait default method also gets a trailing
 * `_witness_Self_<Trait>` parameter from `witnessParams`). */
export function parseMethodBodies(
  ctx: JsimContext,
  owner: Semantics.ImplDecl | Semantics.TraitDecl,
): JSIM.Item[] {
  return emittableMethods(ctx, owner).map(({ method, target }): JSIM.Item => ({
    ...parseFunction(ctx, method, methodOwnershipKey(method.tokenId)),
    name: resolvedMethodFreeFnName(ctx, target),
  }));
}

// eslint-disable-next-line complexity -- Routing function over the full Item union
export function parseItem(
  ctx: JsimContext,
  item: Semantics.Item,
): JSIM.Item | JSIM.Item[] {
  if (item.kind === "Function") return parseFunction(ctx, item);
  if (item.kind === "FunctionSignature")
    return parseFunctionSignature(ctx, item);
  if (item.kind === "LetStatement" || item.kind === "ExpressionStatement")
    return parseStatement(ctx, item);
  if (item.kind === "Struct") return parseStruct(item);
  if (item.kind === "Enum") return [jsimEnumDecl(item)];
  // Every reference to a const already lowered to a literal at analysis
  // time (see `semantics/types/validate.ts`'s `analyzeConstReference`), so a
  // non-pub const's own declaration has no external consumer and erases
  // entirely (spec 0008: no runtime storage). A pub const still needs one real
  // exported JS binding for a plain-JS consumer, built the same way a
  // reference site's literal is (`constValueToLiteralExpression`).
  if (item.kind === "Const") {
    if (!isSome(item.visibility)) return [];
    return [
      {
        kind: "ConstDecl",
        name: item.name.text,
        type: semanticTypeToJsPrimitive(item.type),
        value: parseExpression(
          ctx,
          constValueToLiteralExpression(item.value, item.type, item.tokenId),
        ),
        span: resolveSpan(
          ctx.tokens,
          item.tokenId,
          findStatementEndTokenId(ctx.tokens, item.tokenId),
        ),
      },
    ];
  }
  if (item.kind === "Static") return parseStaticDecl(ctx, item);
  // Impl methods emit as top-level free functions from `toJsim` (via
  // `collectMethodOwners`), so a block-local impl's methods are reachable too;
  // the item itself erases at its own position.
  if (
    item.kind === "Trait" ||
    item.kind === "Impl" ||
    item.kind === "TypeAlias"
  )
    return [];
  return parseExpression(ctx, item);
}

function parseStaticDecl(
  ctx: JsimContext,
  decl: Semantics.StaticDecl,
): JSIM.StaticDecl {
  return {
    kind: "StaticDecl",
    name: decl.name.text,
    backingName: staticBackingName(ctx, decl.name.text),
    initFlagName: staticInitFlagName(ctx, decl.name.text),
    init: parseExpression(ctx, decl.value),
    docComment: toDocComment(decl.attributes),
    span: resolveSpan(
      ctx.tokens,
      decl.tokenId,
      findStatementEndTokenId(ctx.tokens, decl.tokenId),
    ),
  };
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- This is here as a placeholder
function parseStruct(_struct: Semantics.StructDecl): JSIM.Item[] {
  // TODO(Hedge-90): Implement how structs are represented in JS (interface for .d.ts)
  return [];
}

function jsimEnumDecl(enumDecl: Semantics.EnumDecl): JSIM.EnumDecl {
  return {
    kind: "EnumDecl",
    name: enumDecl.name.text,
    variants: enumDecl.variants.map((variant): JSIM.EnumDeclVariant => {
      const tag = variant.name.text;
      if (!isSome(variant.body)) return { kind: "UnitVariant", tag };
      if (variant.body.value.kind === "TupleFields") {
        return {
          kind: "TupleVariant",
          tag,
          dataTypes: variant.body.value.fields.map((f) =>
            enumFieldDtsType(f.type),
          ),
        };
      }
      return {
        kind: "StructVariant",
        tag,
        dataFields: variant.body.value.fields.map((f) => ({
          name: f.name.text,
          type: enumFieldDtsType(f.type),
        })),
      };
    }),
  };
}
