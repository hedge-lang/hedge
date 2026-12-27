import { semanticTypeToJsPrimitive } from "./types.js";
import {
  bindLocalName,
  recordEmittedName,
  reserveLocalName,
  withFunctionCtx,
} from "./rename.js";
import { isSimpleBindingPattern, simpleBindingIdentity } from "./patterns.js";
import { resolveSpan } from "./parts/span.js";
import { toDocComment } from "./parts/doc-comment.js";
import type { JsimContext } from "./context.js";
import { type Option, isSome, mapSome, none } from "../option.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

// Pre-bind params so inner `let` with the same name gets a unique suffix.
// Capture the emitted name so the function declaration stays in sync with
// whatever the rename context assigns (defensive: currently always identity
// since params are the first things bound in a fresh function scope). A
// destructuring param gets a synthesized plain JS name; `destructureFunctionParams`
// unpacks it into its own bound names.
export function emitFunctionParams(
  ctx: JsimContext,
  params: readonly Semantics.Param[],
): ReadonlyArray<{ param: Semantics.Param; emittedName: string }> {
  return params.map((p) => {
    if (!isSimpleBindingPattern(p.pattern)) {
      return {
        param: p,
        emittedName: reserveLocalName(ctx, "paramDestructure"),
      };
    }
    const identity = simpleBindingIdentity(p.pattern);
    const emittedName = bindLocalName(ctx, identity.text);
    recordEmittedName(ctx, identity.tokenId, emittedName);
    return { param: p, emittedName };
  });
}

export function parseFunctionSignature(
  ctx: JsimContext,
  fn: Semantics.FunctionSignature,
): JSIM.FunctionSignature {
  return withFunctionCtx(ctx, fn.name.text, () => {
    const emittedParams = emitFunctionParams(ctx, fn.params);
    return ambientFunctionSignature(ctx, fn, emittedParams);
  });
}

export function signatureFields(
  signature: Semantics.FunctionSignature,
  emittedParams: ReadonlyArray<{
    param: Semantics.Param;
    emittedName: string;
  }>,
): {
  scope: Option<"public" | "package">;
  params: readonly JSIM.FunctionParam[];
  declaredReturnType: Option<Semantics.Type>;
  returnType: Option<JSIM.PrimitiveType>;
} {
  // A declared, non-unit return type. When Some, Gap-A's return-type-mismatch
  // check (checkFunctionReturnType in check/signature.ts) already guarantees
  // fn.body.trailingExpression is Some and its type matches - no defensive
  // handling needed here for "declared return type but missing/wrong trailing
  // expression."
  const declaredReturnType: Option<Semantics.Type> =
    isSome(signature.returnType) &&
    signature.returnType.value.kind !== "UnitType"
      ? signature.returnType
      : none();
  const scope: Option<"public" | "package"> = mapSome(
    signature.visibility,
    (visibility) =>
      isSome(visibility.scope) && visibility.scope.value === "package"
        ? "package"
        : "public",
  );
  const params = emittedParams.map(
    ({ param: p, emittedName }): JSIM.FunctionParam => ({
      kind: "FunctionParam",
      name: emittedName,
      type: semanticTypeToJsPrimitive(p.type),
    }),
  );
  const returnType: Option<JSIM.PrimitiveType> = isSome(declaredReturnType)
    ? semanticTypeToJsPrimitive(declaredReturnType.value)
    : none();
  return { scope, params, declaredReturnType, returnType };
}

function ambientFunctionSignature(
  ctx: JsimContext,
  fn: Semantics.FunctionSignature,
  emittedParams: ReadonlyArray<{
    param: Semantics.Param;
    emittedName: string;
  }>,
): JSIM.FunctionSignature {
  const { scope, params, returnType } = signatureFields(fn, emittedParams);
  return {
    kind: "FunctionSignature",
    scope,
    name: fn.name.text,
    params,
    returnType,
    // Placeholder span covering just the `fn` keyword token, not a real
    // source range - a FunctionSignature produces nothing in either output
    // (see jsim/ast.ts's own doc comment), so nothing reads this today.
    span: resolveSpan(ctx.tokens, fn.tokenId, fn.tokenId),
    docComment: toDocComment(fn.attributes),
  };
}
