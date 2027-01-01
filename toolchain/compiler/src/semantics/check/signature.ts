import { assert } from "../../assert.js";
import { validateSlice1Type } from "../types/validate.js";
import {
  materializeTraitTypeArguments,
  resolveSlice1Type,
  returnTypeResistsBodyCheck,
} from "../types/resolve.js";
import { reconcileExpressionType } from "../reconcile.js";
import { analyzeLetOrParamPattern } from "../patterns.js";
import {
  UNIT,
  bareTypeName,
  describeType,
  witnessParamName,
} from "../names.js";
import type { AnalysisContext } from "../model.js";
import { checkPosLiteralRange } from "../literals.js";
import type { WitnessParam } from "../facts.js";
import { checkEscapingReference } from "../escape.js";
import { analyzeAttribute } from "../declare.js";
import {
  emitError,
  genericParamBoundNames,
  genericParamNames,
  getType,
  lookupTrait,
  popFrame,
  popGenericParams,
  pushFrame,
  pushGenericParams,
} from "../context.js";
import {
  type Option,
  isSome,
  mapSome,
  none,
  some,
  unwrapSomeOr,
} from "../../option.js";
import { typesAgree } from "../type-equality.js";
import { fillSignatureLifetimes } from "../lifetimes.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

export function syntheticSelfParam(
  receiver: Parser.Receiver,
  selfBaseType: Semantics.Type,
  tokenId: number,
): Semantics.Param {
  const selfType: Semantics.Type = receiver.byRef
    ? {
        kind: "ReferenceType",
        tokenId,
        mutable: receiver.mutable,
        lifetime: mapSome(receiver.lifetime, (lifetime) => lifetime.name),
        referent: selfBaseType,
      }
    : selfBaseType;
  return {
    kind: "Param",
    tokenId,
    type: selfType,
    pattern: {
      kind: "BindingPattern",
      tokenId,
      type: selfType,
      mutable: receiver.mutable && !receiver.byRef,
      byRef: false,
      name: { kind: "Identifier", tokenId, type: UNIT, text: "self" },
      subpattern: none(),
    },
  };
}

/** The abstract `Self` type a trait default-method body is analyzed against. */
export function abstractSelfType(tokenId: number): Semantics.Type {
  return {
    kind: "NamedType",
    tokenId,
    path: { absolute: false, segments: ["Self"] },
  };
}

/** A bodied trait method emits as `Trait$m$default(self, ...args,
 * _witness_Self_<Trait>, ...ownBoundWitnesses)` - a `free` `MethodTarget`
 * (`emitKind: "default"`), plus a trailing `_witness_Self_<Trait>` its own
 * `self.other()` sibling calls dispatch through, ahead of whatever witness
 * parameters the method's own bounded generics already need (matching the
 * call site's own argument order - `defaultBodyWitnessArg` before
 * `methodCallWitnessArgs`). Prepends rather than overwrites
 * `facts.witnessParams`: `analyzeMethodItem`'s own `recordWitnessParams` call,
 * just before this one runs, already populated it for a default method with
 * its own generic bound (`fn g<U: C>(&self, u: U) { ... }`) - overwriting
 * that entry silently dropped `_witness_U_C` from the emitted signature
 * while the call site still passed it. */
export function recordDefaultMethodTarget(
  ctx: AnalysisContext,
  decl: Parser.FunctionDef,
  traitId: string,
): void {
  const trait = bareTypeName(traitId);
  ctx.facts.implMethodTargets.set(decl.tokenId, {
    kind: "free",
    witness: none(),
    scopeId: traitId,
    typeName: trait,
    traitName: some(trait),
    methodName: decl.signature.name.text,
    emitKind: "default",
  });
  const ownBoundParams = ctx.facts.witnessParams.get(decl.tokenId) ?? [];
  ctx.facts.witnessParams.set(decl.tokenId, [
    {
      name: witnessParamName("Self", trait),
      paramName: "Self",
      traitName: trait,
    },
    ...ownBoundParams,
  ]);
}

/** The impl's own concrete `Self` type, resolved from the impl's own
 * declared target (`item.type`) under its own pushed generic-param scope -
 * a blanket impl's bare `T` resolves to the same abstract `NamedType` a
 * declared generic parameter always does (see `ProjectionType`'s own doc
 * comment), and a concrete impl's target resolves through the same
 * `validateSlice1Type` a field/param/return type reference would, so its own
 * type arguments (`Pair<i32>`) carry through to `Self` instead of collapsing
 * to the struct's bare declaration identity - needed for `recordImplMethodTarget`/
 * `recordDropImpl`'s own per-instantiation codegen identity, not just method
 * body type-checking. Must be called with the impl's own generic scope
 * already pushed. */
export function resolveImplSelfTargetType(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
): Semantics.Type {
  return validateSlice1Type(ctx, item.type, item.type.tokenId);
}

export function checkFunctionReturnType(
  ctx: AnalysisContext,
  body: Semantics.Block,
  expectedReturnType: Semantics.Type,
  suppressMismatch: boolean,
): Semantics.Block {
  if (!isSome(body.trailingExpression)) {
    if (!typesAgree(expectedReturnType, UNIT)) {
      emitError(
        ctx,
        {
          kind: "SemMissingReturnValue",
          expected: describeType(expectedReturnType),
        },
        body.tokenId,
      );
    }
    return body;
  }
  const trailing = body.trailingExpression.value;

  const { expr, mismatch } = reconcileExpressionType(
    ctx,
    trailing,
    expectedReturnType,
    trailing.tokenId,
  );
  if (expr.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, expr, expectedReturnType);
  }
  if (mismatch) {
    if (!suppressMismatch) {
      emitError(
        ctx,
        {
          kind: "SemReturnTypeMismatch",
          expected: describeType(expectedReturnType),
          found: describeType(getType(expr)),
        },
        trailing.tokenId,
      );
    }
  } else {
    checkEscapingReference(ctx, expr);
  }

  return expr === trailing
    ? body
    : { ...body, trailingExpression: some(expr), type: getType(expr) };
}

/**
 * Analyzes everything a signature owns (params, return type, name,
 * attributes, generics) - shared by a bodiless `FunctionSignature` and a
 * bodied `FunctionDef`'s own signature. Caller owns `pushFrame`/
 * `pushGenericParams` and their `pop` counterparts, since a bodied
 * function's body analysis must still run inside that same scope.
 */
export function buildFunctionSignature(
  ctx: AnalysisContext,
  decl: Parser.FunctionSignature,
  selfType: Option<Semantics.Type> = none(),
): {
  signature: Semantics.FunctionSignature;
  expectedReturnType: Semantics.Type;
  suppressReturnTypeMismatch: boolean;
  filledSelfType: Option<Semantics.Type>;
} {
  const paramTypes = decl.params.map((param: Parser.Param): Semantics.Type =>
    validateSlice1Type(ctx, param.type, param.type.tokenId),
  );
  const returnType: Option<Semantics.Type> = mapSome(
    decl.returnType,
    (rt: Parser.Type): Semantics.Type =>
      validateSlice1Type(ctx, rt, rt.tokenId),
  );
  const filled = fillSignatureLifetimes(
    decl.receiver,
    { params: paramTypes, returnType },
    selfType,
  );
  // Patterns bind after filling, so their types carry the same lifetimes.
  const params = decl.params.map(
    (param: Parser.Param, index): Semantics.Param => {
      const paramType = filled.params[index];
      assert(paramType !== undefined, "Expected a type for every parameter");
      const pattern = analyzeLetOrParamPattern(
        ctx,
        param.pattern,
        paramType,
        none(),
      );
      return { ...param, type: paramType, pattern };
    },
  );
  const expectedReturnType: Semantics.Type = unwrapSomeOr(filled.returnType, {
    kind: "UnitType",
    tokenId: decl.tokenId,
  });
  const suppressReturnTypeMismatch =
    isSome(decl.returnType) &&
    returnTypeResistsBodyCheck(ctx, decl.returnType.value);
  const signature: Semantics.FunctionSignature = {
    kind: "FunctionSignature",
    tokenId: decl.tokenId,
    visibility: decl.visibility,
    name: {
      ...decl.name,
      type: { kind: "UnitType", tokenId: decl.name.tokenId },
    },
    attributes: decl.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    generics: genericParamNames(decl.generics),
    whereClause: none(),
    params,
    returnType: filled.returnType,
  };
  return {
    signature,
    expectedReturnType,
    suppressReturnTypeMismatch,
    filledSelfType: filled.selfType,
  };
}

export function analyzeFunctionSignature(
  ctx: AnalysisContext,
  decl: Parser.FunctionSignature,
): Semantics.FunctionSignature {
  // Pushed in lockstep with `scopes` (matching `analyzeBlock`'s own
  // invariant) even though a const/static can never actually be declared
  // in param position - `resolvedNameIsStatic` and the const-shadowing
  // check in `analyzeConstReference` both compare frame *indices* across
  // `scopes` and these stacks, which only lines up if every `scopes` push
  // has a matching push here, everywhere, not just in `analyzeBlock`.
  pushFrame(ctx);
  pushGenericParams(ctx, decl.generics);
  const { signature } = buildFunctionSignature(ctx, decl);
  popGenericParams(ctx);
  popFrame(ctx);
  return signature;
}

/** Records a generic function's hidden witness parameters
 * (`SemanticFacts.witnessParams`) - one per declared trait bound, in
 * `(param-declaration, bound)` order, named `_witness_<Param>_<Trait>`. */
export function recordWitnessParams(
  ctx: AnalysisContext,
  fnTokenId: number,
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause>,
): void {
  const params: WitnessParam[] = [];
  for (const [paramName, traitRefs] of genericParamBoundNames(
    generics,
    whereClause,
  )) {
    for (const traitRef of traitRefs) {
      const resolvedTraitName =
        lookupTrait(ctx, traitRef.name) ?? traitRef.name;
      const typeArguments = materializeTraitTypeArguments(
        ctx,
        resolvedTraitName,
        traitRef.typeArguments.map((arg) =>
          resolveSlice1Type(ctx, arg, arg.tokenId),
        ),
        0,
      );
      params.push({
        name: witnessParamName(paramName, traitRef.name, typeArguments),
        paramName,
        traitName: traitRef.name,
      });
    }
  }
  if (params.length > 0) ctx.facts.witnessParams.set(fnTokenId, params);
}
