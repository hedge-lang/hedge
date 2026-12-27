import {
  abstractSelfType,
  analyzeFunctionSignature,
  buildFunctionSignature,
  checkFunctionReturnType,
  recordDefaultMethodTarget,
  recordWitnessParams,
  resolveImplSelfTargetType,
  syntheticSelfParam,
} from "./signature.js";
import {
  checkNoInherentImplOnPrimitive,
  checkOperatorImplHasNoRhsArgument,
  checkOperatorOutputIsSelf,
} from "./operator-impls.js";
import {
  checkGenericNamedField,
  checkGenericPositionalArg,
  checkGenericUnitStructConstruction,
  placeholderPathCallee,
  rawNamedFieldValues,
  reconcileOrdinaryNamedField,
  substituteStructFieldType,
} from "./construction.js";
import { checkedValueViolates, finishIfExpression } from "./branches.js";
import {
  analyzeConstReference,
  analyzeStaticReference,
  buildImplDecl,
  fnSignatureType,
  foldArrayLength,
  resolveStaticType,
  validateSlice1Type,
  acceptConstFold,
  foldWidthOf,
  resolveConstRef,
} from "../types/validate.js";
import {
  declaredAssociatedTypeNames,
  isSelfType,
  mergedGenericScope,
  resolveBoundNames,
  resolveSelfAwareName,
  toMethodReceiver,
} from "../types/resolve.js";
import {
  isAmbiguousUnitExpr,
  isErrorRecoveryUnitValue,
  typesEqual,
} from "../type-equality.js";
import { hasCapability } from "../type-capabilities.js";
import {
  analyzeAssociatedCall,
  checkMethodCallArgs,
  methodCallResultType,
  resolveMethodCall,
} from "../traits/methods.js";
import {
  recordDropImpl,
  recordDropWitnesses,
  recordImplMethodTarget,
  recordMethodCallWitnesses,
  recordMethodDispatch,
} from "../traits/dispatch.js";
import {
  bindingOrDefault,
  constructionResultType,
  getReturnType,
  involvesGenericParam,
  mentionsGenericParamAnywhere,
  substituteGenericType,
  withTypeArguments,
} from "../substitute.js";
import {
  analyzeConstStatement,
  registerConstsAndStatics,
} from "../register.js";
import { reconcileExpressionType } from "../reconcile.js";
import {
  checkIsAssignablePlace,
  checkLhsMutability,
  checkMutBorrowRootDeclaredMut,
  checkMutBorrowRootIsNotItem,
  isBorrowablePlace,
  placeMutabilityViolation,
} from "../places.js";
import {
  analyzeLetOrParamPattern,
  analyzePattern,
  defaultBindingModeForScrutinee,
} from "../patterns.js";
import { analyzePath } from "../paths.js";
import {
  checkMatchExhaustiveness,
  checkUnreachableArms,
} from "../exhaustiveness.js";
import {
  checkCompoundAssignOperands,
  inferBinaryType,
  unaryNegResultType,
  unaryNotResultType,
} from "../operators.js";
import {
  UNIT,
  USIZE_TYPE,
  analyzeIdentifier,
  bareTypeName,
  calleeName,
  describeType,
} from "../names.js";
import type {
  AnalysisContext,
  CallSiteDescription,
  DeclGenerics,
  GenericBinding,
  GenericBindings,
  PatternBindingMode,
} from "../model.js";
import {
  analyzeBoolLiteral,
  analyzeCharLiteral,
  analyzeExpressionPlaceholder,
  analyzeFloatLiteral,
  analyzeIntLiteral,
  analyzeStringLiteral,
  checkCoercedLiteralRange,
  checkNegLiteralRange,
  checkPosLiteralRange,
  coerceToIntegerType,
  isUnsuffixedLiteralExpr,
} from "../literals.js";
import {
  placeholderBindUnbound,
  placeholderBindUnresolvedGenericParam,
  resolveOrReportGenericTypeArguments,
  seedConstructionExpectedType,
  seedExpectedReturnType,
  seedTurbofishBindings,
  seedTurbofishBindingsFromArgs,
} from "../infer.js";
import { tryAnalyzeDowncast } from "../dyn.js";
import {
  analyzeAttribute,
  analyzeEnum,
  analyzeStruct,
  buildTraitDecl,
  checkGenericDefaultForwardReferences,
  registerTypeDecls,
} from "../declare.js";
import {
  bind,
  emitError,
  genericParamBoundNames,
  genericParamNames,
  getType,
  lookupEnum,
  lookupStruct,
  lookupTrait,
  popFrame,
  popGenericParams,
  popSelfContext,
  pushFrame,
  pushGenericParams,
  pushSelfContext,
  resolve,
} from "../context.js";
import { intLiteralValue, foldConstExpression } from "../const-eval.js";
import { checkCallGenericBounds, recordSpecialization } from "../calls.js";
import { type Option, isSome, mapSome, none, some } from "../../option.js";
import { assert, assertNever } from "../../assert.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

interface AnalyzedMethod {
  readonly params: readonly Semantics.Type[];
  readonly returnType: Semantics.Type;
  /** A `FunctionDef` view of a bodied method with `self` prepended as a
   * parameter, for the ownership passes to walk; `none()` for a bodiless
   * trait method. */
  readonly ownershipView: Option<Semantics.FunctionDef>;
  /** Resolved under this method's own merged (outer-plus-method) generic
   * scope, before that scope is popped - a trait method's own bound naming
   * a sibling or outer generic parameter only resolves correctly while it's
   * still active. Only `analyzeTraitDecl` (a trait method's own bounds
   * carry real meaning) reads this; `analyzeImplDecl`'s `Semantics.ImplMethod`
   * has no such field to fill. */
  readonly genericParamBounds: ReadonlyMap<
    string,
    readonly Semantics.BoundTraitRef[]
  >;
}

/** Resolves a trait/impl method's signature types and, for a bodied method,
 * analyzes its body with `self` bound to the receiver type
 * (`Target`/`&Target`/`&mut Target` for an impl, an abstract `Self` for a
 * trait default method). One frame per method, like `analyzeFunction`, so the
 * signature and body share a scope. The caller owns the enclosing
 * `SelfContext`. */
function analyzeMethodItem(
  ctx: AnalysisContext,
  method: Parser.FunctionDef | Parser.FunctionSignature,
  outerGenerics: readonly Parser.GenericParam[],
  outerWhereClause: Option<Parser.WhereClause>,
  selfBaseType: Semantics.Type,
): AnalyzedMethod {
  const sig = method.kind === "Function" ? method.signature : method;
  pushFrame(ctx, "method");
  const merged = mergedGenericScope(
    outerGenerics,
    outerWhereClause,
    sig.generics,
    sig.whereClause,
  );
  pushGenericParams(ctx, merged.generics, merged.whereClause);
  const { signature, expectedReturnType, suppressReturnTypeMismatch } =
    buildFunctionSignature(ctx, sig);
  const selfParam = isSome(sig.receiver)
    ? syntheticSelfParam(sig.receiver.value, selfBaseType, sig.tokenId)
    : undefined;
  let ownershipView: Option<Semantics.FunctionDef> = none();
  if (method.kind === "Function") {
    // The merged (impl/trait-plus-method) generic scope, same as an
    // ordinary generic `fn` - a bound used inside the body (an impl-level
    // `T: Draw` or the method's own `U: Draw`) needs this to get its hidden
    // witness parameter at all, not just to resolve cleanly.
    recordWitnessParams(
      ctx,
      method.tokenId,
      merged.generics,
      merged.whereClause,
    );
    if (selfParam !== undefined) {
      bind(ctx, "self", {
        type: selfParam.type,
        mutable:
          selfParam.pattern.kind === "BindingPattern"
            ? selfParam.pattern.mutable
            : false,
      });
    }
    const body = checkFunctionReturnType(
      ctx,
      analyzeBlock(
        ctx,
        method.body,
        isSome(sig.returnType) && !suppressReturnTypeMismatch
          ? expectedReturnType
          : undefined,
      ),
      expectedReturnType,
      suppressReturnTypeMismatch,
    );
    ownershipView = some({
      kind: "Function",
      tokenId: method.tokenId,
      signature: {
        ...signature,
        params: selfParam ? [selfParam, ...signature.params] : signature.params,
      },
      body,
    });
  }
  const genericParamBounds = resolveBoundNames(
    ctx,
    genericParamBoundNames(merged.generics, merged.whereClause),
  );
  popGenericParams(ctx);
  popFrame(ctx);
  return {
    params: signature.params.map((p) => p.type),
    returnType: expectedReturnType,
    ownershipView,
    genericParamBounds,
  };
}

/** The real, diagnostic-emitting counterpart to `buildTraitDecl` - resolves
 * every method's own `params`/`returnType` for real (and analyzes each
 * default method's body), with `Self`/`Self::Assoc` resolving against this
 * trait's own abstract `SelfContext`. */
function analyzeTraitDecl(
  ctx: AnalysisContext,
  item: Parser.TraitDecl,
): Semantics.TraitDecl {
  const shallow = buildTraitDecl(item);
  pushSelfContext(ctx, {
    kind: "Trait",
    traitName: shallow.traitId,
    associatedTypes: shallow.associatedTypes,
  });
  const abstractSelf = abstractSelfType(item.tokenId);
  const methodBodies: Semantics.FunctionDef[] = [];
  const methods = item.items.flatMap(
    (decl): readonly Semantics.TraitMethod[] => {
      if (decl.kind !== "FunctionSignature" && decl.kind !== "Function") {
        return [];
      }
      const sig = decl.kind === "Function" ? decl.signature : decl;
      const analyzed = analyzeMethodItem(
        ctx,
        decl,
        item.generics,
        item.whereClause,
        abstractSelf,
      );
      if (decl.kind === "Function" && isSome(analyzed.ownershipView)) {
        methodBodies.push(analyzed.ownershipView.value);
        recordDefaultMethodTarget(ctx, decl, shallow.traitId);
      }
      return [
        {
          name: sig.name.text,
          isDefault: decl.kind === "Function",
          receiver: toMethodReceiver(sig.receiver),
          params: analyzed.params,
          returnType: analyzed.returnType,
          genericParams: genericParamNames(sig.generics),
          genericParamBounds: analyzed.genericParamBounds,
        },
      ];
    },
  );
  pushGenericParams(ctx, item.generics, item.whereClause);
  for (const decl of item.items) {
    if (decl.kind === "Const") checkAssociatedConst(ctx, decl);
  }
  popGenericParams(ctx);
  popSelfContext(ctx);
  return { ...shallow, methods, methodBodies };
}

/** The real, diagnostic-emitting counterpart to `buildImplDecl` - resolves
 * each `type Name = Value;` definition first (against a concrete `Self` but
 * no associated types yet, since one definition referencing a sibling isn't
 * supported), then resolves every method's own signature against the now-
 * complete associated-type map, so `Self::Item` inside a method substitutes
 * directly to the concrete definition rather than staying a `ProjectionType`
 * - each method's own generics merged alongside the impl's own (see
 * `mergedGenericScope`). */
function analyzeImplDecl(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
): Semantics.ImplDecl {
  const shallow = buildImplDecl(item);
  pushGenericParams(ctx, item.generics, item.whereClause);
  const targetType = resolveImplSelfTargetType(ctx, item, shallow);
  popGenericParams(ctx);
  checkNoInherentImplOnPrimitive(ctx, item, shallow, targetType);
  // Reuses the coherence prepass's own already-resolved trait-argument
  // slots (`registerOneImpl`, which ran before this whole pass) instead of
  // re-resolving them here - `item`'s own generic-param scope is no longer
  // pushed at the point this impl's methods are recorded below.
  const registeredImpl = ctx.implRegistry.find(
    (impl) => impl.tokenId === item.tokenId,
  );
  const traitName = mapSome(
    shallow.traitRef,
    (t) => lookupTrait(ctx, t.name) ?? t.name,
  );
  checkOperatorImplHasNoRhsArgument(ctx, item, traitName);

  pushGenericParams(ctx, item.generics, item.whereClause);
  pushSelfContext(ctx, {
    kind: "Impl",
    targetType,
    traitName,
    associatedTypes: new Map(),
  });
  const declaredNames = isSome(traitName)
    ? declaredAssociatedTypeNames(ctx, traitName.value)
    : undefined;
  const associatedTypeDefs = new Map<string, Semantics.Type>();
  for (const decl of item.items) {
    if (decl.kind !== "TypeAlias" || !isSome(decl.value)) continue;
    const resolvedValue = validateSlice1Type(
      ctx,
      decl.value.value,
      decl.value.value.tokenId,
    );
    if (
      declaredNames !== undefined &&
      !declaredNames.includes(decl.name.text)
    ) {
      continue;
    }
    associatedTypeDefs.set(decl.name.text, resolvedValue);
    if (decl.name.text === "Output") {
      checkOperatorOutputIsSelf(
        ctx,
        traitName,
        targetType,
        resolvedValue,
        decl.value.value.tokenId,
      );
    }
  }
  popSelfContext(ctx);
  popGenericParams(ctx);

  pushSelfContext(ctx, {
    kind: "Impl",
    targetType,
    traitName,
    associatedTypes: associatedTypeDefs,
  });
  const methodBodies: Semantics.FunctionDef[] = [];
  const resolvedMethods = item.items.flatMap(
    (decl): readonly Semantics.ImplMethod[] => {
      if (decl.kind !== "Function") return [];
      const analyzed = analyzeMethodItem(
        ctx,
        decl,
        item.generics,
        item.whereClause,
        targetType,
      );
      if (isSome(analyzed.ownershipView)) {
        methodBodies.push(analyzed.ownershipView.value);
        recordImplMethodTarget(
          ctx,
          decl,
          targetType,
          traitName,
          registeredImpl?.traitTypeArguments ?? [],
          shallow.isBlanket,
        );
        recordDropImpl(
          ctx,
          decl,
          targetType,
          traitName,
          registeredImpl?.traitTypeArguments ?? [],
          registeredImpl?.targetTypeArguments ?? [],
        );
      }
      return [
        {
          name: decl.signature.name.text,
          receiver: toMethodReceiver(decl.signature.receiver),
          params: analyzed.params,
          returnType: analyzed.returnType,
        },
      ];
    },
  );
  for (const decl of item.items) {
    if (decl.kind === "Const") checkAssociatedConst(ctx, decl);
  }
  popSelfContext(ctx);

  const nestedImpls = item.items.flatMap((decl) =>
    decl.kind === "Impl" ? [analyzeImplDecl(ctx, decl)] : [],
  );

  return {
    ...shallow,
    resolvedMethods,
    associatedTypeDefs,
    methodBodies,
    nestedImpls,
  };
}

/** Holds an associated const's initializer to the same constant-expression
 * rule as any other const. The index publishes an impl's `T::N` from the
 * declared type regardless (recover-as-declared), so a bad initializer is one
 * diagnostic, not two. */
function checkAssociatedConst(
  ctx: AnalysisContext,
  decl: Parser.ConstDecl,
): void {
  const declaredType = validateSlice1Type(ctx, decl.type, decl.type.tokenId);
  const outcome = foldConstExpression(
    decl.value,
    foldWidthOf(declaredType),
    (refName, refTokenId) => resolveConstRef(ctx, refName, refTokenId),
  );
  const value = acceptConstFold(
    ctx,
    decl.name.text,
    declaredType,
    outcome,
    decl.value.tokenId,
  );
  // Folding wraps to the declared width, so only type-checking the expression
  // itself catches a literal of another width or out of range.
  if (isSome(value)) checkConstInitializerType(ctx, decl, declaredType);
}

function checkConstInitializerType(
  ctx: AnalysisContext,
  decl: Parser.ConstDecl,
  declaredType: Semantics.Type,
): void {
  const { mismatch } = reconcileExpressionType(
    ctx,
    analyzeExpression(ctx, decl.value),
    declaredType,
    decl.value.tokenId,
    false,
  );
  if (mismatch) {
    emitError(
      ctx,
      {
        kind: "SemConstInitializerTypeMismatch",
        name: decl.name.text,
        declaredType: describeType(declaredType),
      },
      decl.value.tokenId,
    );
  }
}

function analyzeStaticDecl(
  ctx: AnalysisContext,
  item: Parser.StaticDecl,
): Semantics.StaticDecl {
  const declaredType = resolveStaticType(ctx, item.name.text);
  const analyzedValue = analyzeExpression(ctx, item.value);
  const { expr: value, mismatch } = reconcileExpressionType(
    ctx,
    analyzedValue,
    declaredType,
    item.value.tokenId,
  );
  if (mismatch) {
    emitError(ctx, { kind: "SemStaticTypeMismatch" }, item.value.tokenId);
  }
  if (value.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, value, declaredType);
  }
  return {
    kind: "Static",
    tokenId: item.tokenId,
    visibility: item.visibility,
    name: { ...item.name, type: declaredType },
    value,
    attributes: item.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    type: declaredType,
  };
}

function analyzeMatchArm(
  ctx: AnalysisContext,
  arm: Parser.MatchArm,
  effectiveScrutineeType: Semantics.Type,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
  expected?: Semantics.Type,
): Semantics.MatchArm {
  pushFrame(ctx);
  try {
    const pattern = analyzePattern(
      ctx,
      arm.pattern,
      effectiveScrutineeType,
      defaultMode,
      rootMutable,
    );
    const guard = mapSome(arm.guard, (g) => analyzeExpression(ctx, g));
    const body =
      expected === undefined
        ? analyzeExpression(ctx, arm.body)
        : checkExpressionAgainst(ctx, arm.body, expected);
    return { ...arm, pattern, guard, body };
  } finally {
    popFrame(ctx);
  }
}

function analyzeMatchExpression(
  ctx: AnalysisContext,
  matchExpr: Parser.MatchExpression,
  expected?: Semantics.Type,
): Semantics.MatchExpression {
  const scrutinee = analyzeExpression(ctx, matchExpr.scrutinee);
  const scrutineeType = getType(scrutinee);
  const { mode: defaultMode, effectiveType } =
    defaultBindingModeForScrutinee(scrutineeType);
  // Only ever consulted when `defaultMode === "owned"` (see
  // `checkMutOverrideLegality`) - a &mut-override's legality under a
  // reference-typed scrutinee never depends on the scrutinee expression's
  // own place mutability, only on the reference's own mutability
  // (`defaultMode` itself already captures that).
  const rootMutable = !isSome(placeMutabilityViolation(ctx, scrutinee, true));
  const arms = matchExpr.arms.map((arm) =>
    analyzeMatchArm(
      ctx,
      arm,
      effectiveType,
      defaultMode,
      rootMutable,
      expected,
    ),
  );

  // A `UnitType` scrutinee is ambiguous (see `isAmbiguousUnitExpr`'s doc
  // comment): it's either a genuine unit value or the error-recovery
  // placeholder for an already-diagnosed failure (an unresolved name, a
  // failed arithmetic operand, ...). Skipping both checks in the
  // placeholder case avoids piling a second, spurious "non-exhaustive"
  // diagnostic on top of whatever already failed to resolve the scrutinee.
  // Checked against the raw `scrutineeType`, not `effectiveType` - a
  // reference-wrapped scrutinee is never itself the `UnitType` placeholder
  // (it would be a `ReferenceType`), so unwrapping first couldn't change
  // this check's outcome, only its own doesn't-apply-here type.
  if (!(scrutineeType.kind === "UnitType" && isAmbiguousUnitExpr(scrutinee))) {
    checkUnreachableArms(ctx, arms);
    checkMatchExhaustiveness(ctx, matchExpr, arms, effectiveType);
  }

  if (expected !== undefined) {
    // Each arm body was already checked against `expected` in
    // `analyzeMatchArm`, replacing the arm-to-arm agreement check below. One
    // diagnostic for the first arm that doesn't fit.
    const bad = arms.find((arm) => checkedValueViolates(arm.body, expected));
    if (bad !== undefined) {
      emitError(
        ctx,
        {
          kind: "SemCheckedBranchTypeMismatch",
          expected: describeType(expected),
          found: describeType(getType(bad.body)),
        },
        bad.body.tokenId,
      );
    }
    return { ...matchExpr, scrutinee, arms, type: expected };
  }

  let resultType: Semantics.Type = {
    kind: "UnitType",
    tokenId: matchExpr.tokenId,
  };
  for (const arm of arms) {
    const armType = getType(arm.body);
    if (armType.kind === "UnitType") continue;
    if (resultType.kind === "UnitType") {
      resultType = armType;
      continue;
    }
    if (!typesEqual(resultType, armType)) {
      emitError(ctx, { kind: "SemMatchArmsIncompatible" }, matchExpr.tokenId);
      break;
    }
  }

  return { ...matchExpr, scrutinee, arms, type: resultType };
}

// eslint-disable-next-line complexity -- Routing function over the full Item union
export function analyzeItem(
  ctx: AnalysisContext,
  item: Parser.Item,
): Semantics.Item {
  switch (item.kind) {
    case "Function":
      return analyzeFunction(ctx, item);
    case "FunctionSignature":
      emitError(ctx, { kind: "SemSignatureNoBodyTopLevel" }, item.tokenId);
      return analyzeFunctionSignature(ctx, item);
    case "Struct": {
      const cached = lookupStruct(ctx, item.name.text);
      return cached?.tokenId === item.tokenId
        ? cached
        : analyzeStruct(ctx, item);
    }
    case "Enum": {
      const cached = lookupEnum(ctx, item.name.text);
      return cached?.tokenId === item.tokenId ? cached : analyzeEnum(ctx, item);
    }
    case "Trait":
      return analyzeTraitDecl(ctx, item);
    case "Impl":
      return analyzeImplDecl(ctx, item);
    case "TypeAlias":
      return { kind: "TypeAlias", tokenId: item.tokenId };
    case "Const":
      return analyzeConstStatement(ctx, item);
    case "Static":
      return analyzeStaticDecl(ctx, item);
    case "LetStatement":
    case "ExpressionStatement": {
      emitError(ctx, { kind: "SemTopLevelItemRestriction" }, item.tokenId);
      const prevLen = ctx.diagnostics.length;
      const analyzed = analyzeStatement(ctx, item);
      ctx.diagnostics.splice(prevLen); // suppress cascading errors - the restriction error is good enough
      return analyzed;
    }
    case "StringLiteral":
    case "IntLiteral":
    case "FloatLiteral":
    case "BoolLiteral":
    case "CharLiteral":
    case "PathExpression":
    case "CallExpression":
    case "ReferenceExpression":
    case "DereferenceExpression":
    case "BinaryExpression":
    case "UnaryExpression":
    case "AssignExpression":
    case "CompoundAssignExpression":
    case "FieldAccessExpression":
    case "MethodCallExpression":
    case "IndexExpression":
    case "TupleExpression":
    case "ArrayExpression":
    case "ArrayRepeatExpression":
    case "StructExpression":
    case "RangeExpression":
    case "IfExpression":
    case "LetExpression":
    case "MatchExpression":
    case "WhileExpression":
    case "Block":
    case "Identifier":
      // A bare expression at top level: rejected, then analyzed anyway so a
      // reference inside it does not cascade a second diagnostic.
      emitError(ctx, { kind: "SemTopLevelItemRestriction" }, item.tokenId);
      return analyzeExpression(ctx, item);
    default:
      return assertNever(item, `Unexpected item: ${JSON.stringify(item)}`);
  }
}

function analyzeFunction(
  ctx: AnalysisContext,
  decl: Parser.FunctionDef,
): Semantics.FunctionDef {
  checkGenericDefaultForwardReferences(ctx, decl.signature.generics);
  pushFrame(ctx);
  pushGenericParams(ctx, decl.signature.generics, decl.signature.whereClause);
  recordWitnessParams(
    ctx,
    decl.tokenId,
    decl.signature.generics,
    decl.signature.whereClause,
  );
  const { signature, expectedReturnType, suppressReturnTypeMismatch } =
    buildFunctionSignature(ctx, decl.signature);
  const body = checkFunctionReturnType(
    ctx,
    analyzeBlock(
      ctx,
      decl.body,
      isSome(decl.signature.returnType) && !suppressReturnTypeMismatch
        ? expectedReturnType
        : undefined,
    ),
    expectedReturnType,
    suppressReturnTypeMismatch,
  );
  const result: Semantics.FunctionDef = {
    kind: "Function",
    tokenId: decl.tokenId,
    signature,
    body,
  };
  popGenericParams(ctx);
  popFrame(ctx);
  return result;
}

/** `expectedType`, when given, seeds a trailing expression that's directly
 * a call to a generic callee - the enclosing function's own declared return
 * type, threaded down only from `analyzeFunction`'s own top-level call.
 * Every other caller (an `if`/`else` branch, a nested block, ...) omits it,
 * unaffected. */
function analyzeBlock(
  ctx: AnalysisContext,
  block: Parser.Block,
  expectedType?: Semantics.Type,
): Semantics.Block {
  pushFrame(ctx);
  registerTypeDecls(ctx, block.statements);
  registerConstsAndStatics(ctx, block.statements);
  const analyzedStatements = block.statements.map((statement) =>
    analyzeStatement(ctx, statement),
  );
  const analyzedTrailing = mapSome(block.trailingExpression, (expr) =>
    checkExpression(
      ctx,
      expr,
      expectedType === undefined
        ? { kind: "None" }
        : { kind: "HasType", type: expectedType },
    ),
  );
  const type: Semantics.Type = isSome(analyzedTrailing)
    ? getType(analyzedTrailing.value)
    : { kind: "UnitType", tokenId: block.tokenId };
  const result: Semantics.Block = {
    ...block,
    innerAttributes: block.innerAttributes.map((attr) =>
      analyzeAttribute(ctx, attr),
    ),
    statements: analyzedStatements,
    trailingExpression: analyzedTrailing,
    type,
  };
  popFrame(ctx);
  return result;
}

function analyzeStatement(
  ctx: AnalysisContext,
  statement: Parser.Statement,
): Semantics.Statement {
  switch (statement.kind) {
    case "LetStatement":
      return analyzeLetStatement(ctx, statement);
    case "ExpressionStatement":
      return {
        ...statement,
        expression: analyzeExpression(ctx, statement.expression),
        type: { kind: "UnitType", tokenId: statement.tokenId },
      };
    case "Function": {
      // Bind the function name into the current scope before analyzing the body
      // so the function is callable from subsequent statements in the same block.
      bind(ctx, statement.signature.name.text, {
        type: fnSignatureType(ctx, statement.signature),
        mutable: false,
      });
      return analyzeFunction(ctx, statement);
    }
    case "FunctionSignature": {
      emitError(ctx, { kind: "SemSignatureNoBodyInBlock" }, statement.tokenId);
      bind(ctx, statement.name.text, {
        type: fnSignatureType(ctx, statement),
        mutable: false,
      });
      return analyzeFunctionSignature(ctx, statement);
    }
    case "Struct": {
      const analyzed = lookupStruct(ctx, statement.name.text);
      assert(analyzed !== undefined, "struct not registered for this scope");
      return analyzed;
    }
    case "Enum": {
      const analyzed = lookupEnum(ctx, statement.name.text);
      assert(analyzed !== undefined, "enum not registered for this scope");
      return analyzed;
    }
    case "Const":
      // Already registered and folded by `registerConstsAndStatics`, at the
      // start of this block, so every reference within the block - before
      // or after this statement - resolves regardless of order.
      return analyzeConstStatement(ctx, statement);
    case "Static":
      // Name and type already registered by `registerConstsAndStatics`;
      // this analyzes the (runtime, not const-folded) initializer itself.
      return analyzeStaticDecl(ctx, statement);
    case "Trait":
      return analyzeTraitDecl(ctx, statement);
    case "Impl":
      return analyzeImplDecl(ctx, statement);
    default:
      assertNever(
        statement,
        `Unexpected AST node: ${JSON.stringify(statement)}`,
      );
  }
}

function analyzeLetStatement(
  ctx: AnalysisContext,
  statement: Parser.LetStatement,
): Semantics.LetStatement {
  // Resolved once up front (rather than only after the initializer, as
  // every other branch below still effectively did) so a call initializer
  // can seed it into its own unification before argument-driven inference
  // runs - see `analyzeCall`'s `expectedType` parameter. Bundled with
  // `isSelf` so every use site below carries both in lockstep, rather than
  // separately re-checking `isSome(statement.type)` alongside
  // `isSome(annotation)` to prove they agree.
  const annotation: Option<{
    readonly type: Semantics.Type;
    readonly isSelf: boolean;
  }> = mapSome(statement.type, (type) => ({
    type: validateSlice1Type(ctx, type, statement.tokenId),
    isSelf: isSelfType(type),
  }));
  const analyzedInitializer: Option<Semantics.Expression> = mapSome(
    statement.initializer,
    (initializer) =>
      checkExpression(
        ctx,
        initializer,
        isSome(annotation) && !annotation.value.isSelf
          ? { kind: "HasType", type: annotation.value.type }
          : { kind: "None" },
      ),
  );

  let coercedInitializer: Option<Semantics.Expression> = analyzedInitializer;
  let bindingType: Semantics.Type;
  if (isSome(analyzedInitializer)) {
    bindingType = getType(analyzedInitializer.value);
    if (isSome(annotation)) {
      const { expr, mismatch } = reconcileExpressionType(
        ctx,
        analyzedInitializer.value,
        annotation.value.type,
        statement.tokenId,
      );
      coercedInitializer = some(expr);
      if (mismatch && !annotation.value.isSelf) {
        emitError(ctx, { kind: "SemLetAnnotationMismatch" }, statement.tokenId);
      }
      bindingType = annotation.value.type;
    } else if (
      analyzedInitializer.value.kind === "ArrayExpression" &&
      analyzedInitializer.value.elements.length === 0
    ) {
      emitError(
        ctx,
        { kind: "SemCannotInferEmptyArrayElementType" },
        statement.tokenId,
      );
    }
  } else if (isSome(annotation)) {
    bindingType = annotation.value.type;
  } else {
    bindingType = { kind: "UnitType", tokenId: statement.tokenId };
  }

  if (
    isSome(coercedInitializer) &&
    coercedInitializer.value.kind === "IntLiteral"
  ) {
    checkPosLiteralRange(ctx, coercedInitializer.value, bindingType);
  }

  const pattern = analyzeLetOrParamPattern(
    ctx,
    statement.pattern,
    bindingType,
    coercedInitializer,
  );

  return {
    ...statement,
    pattern,
    attributes: statement.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    initializer: coercedInitializer,
    type: { kind: "UnitType", tokenId: statement.tokenId },
  };
}

/**
 * What a position expects of the expression that fills it. The `HasType` type
 * is carried into analysis so a nested construct can be checked against it
 * rather than synthesised in isolation. Left open for a third variant if a
 * coercion-vs-exact distinction is ever needed.
 */
type Expectation =
  | { readonly kind: "None" }
  | { readonly kind: "HasType"; readonly type: Semantics.Type };

/**
 * Check-mode expression analysis. Given a `HasType` expectation, a construct
 * whose type is otherwise synthesised from its parts is checked against the
 * expected type instead: a call seeds generic inference from it; an array's
 * elements and an if/match's branches are each checked against it
 * independently, replacing the "siblings must agree with each other" rule
 * (they need only agree with the expectation). Every other expression is
 * synthesised. Callers still run {@link reconcileExpressionType} on the
 * result for scalar coercion and the mismatch flag.
 */
function checkExpression(
  ctx: AnalysisContext,
  expr: Parser.Expression,
  expectation: Expectation,
): Semantics.Expression {
  if (expectation.kind === "None") return analyzeExpression(ctx, expr);
  const type = expectation.type;
  switch (expr.kind) {
    case "CallExpression":
      return analyzeCall(ctx, expr, type);
    case "ArrayExpression":
      return analyzeArrayExpression(ctx, expr, type);
    case "IfExpression":
      return analyzeIfExpression(ctx, expr, type);
    case "MatchExpression":
      return analyzeMatchExpression(ctx, expr, type);
    case "Block":
      return analyzeBlock(ctx, expr, type);
    case "StructExpression":
      return analyzeStructExpression(ctx, expr, type);
    case "PathExpression":
      return analyzePathExpression(ctx, expr, type);
    default:
      return analyzeExpression(ctx, expr);
  }
}

/**
 * One child of a checked array / match: analysed against `expected`
 * (kind-directed) then reconciled and range-checked. Does not emit - a
 * checked construct reports at most one child mismatch, so its callers emit
 * once against the first violating child rather than per child.
 */
function checkExpressionAgainst(
  ctx: AnalysisContext,
  child: Parser.Expression,
  expected: Semantics.Type,
): Semantics.Expression {
  const analyzed = checkExpression(ctx, child, {
    kind: "HasType",
    type: expected,
  });
  const { expr } = reconcileExpressionType(
    ctx,
    analyzed,
    expected,
    child.tokenId,
  );
  if (expr.kind === "IntLiteral") checkPosLiteralRange(ctx, expr, expected);
  return expr;
}

function analyzePathExpression(
  ctx: AnalysisContext,
  expression: Parser.PathExpression,
  expectedType?: Semantics.Type,
): Semantics.Expression {
  const constRef = analyzeConstReference(ctx, expression);
  if (isSome(constRef)) return constRef.value;
  const staticRef = analyzeStaticReference(ctx, expression);
  if (isSome(staticRef)) return staticRef.value;
  return analyzePath(ctx, expression, expectedType);
}

function analyzeBinaryExpression(
  ctx: AnalysisContext,
  expression: Parser.BinaryExpression,
): Semantics.BinaryExpression {
  let left = analyzeExpression(ctx, expression.left);
  let right = analyzeExpression(ctx, expression.right);
  const isLeftUnsuffixed = isUnsuffixedLiteralExpr(left);
  const isRightUnsuffixed = isUnsuffixedLiteralExpr(right);
  if (isLeftUnsuffixed && !isRightUnsuffixed) {
    left = coerceToIntegerType(left, getType(right));
    checkCoercedLiteralRange(ctx, left);
  } else if (!isLeftUnsuffixed && isRightUnsuffixed) {
    right = coerceToIntegerType(right, getType(left));
    checkCoercedLiteralRange(ctx, right);
  }
  const type = inferBinaryType(
    ctx,
    expression.operator,
    left,
    right,
    expression.tokenId,
  );
  return { ...expression, left, right, type };
}

function analyzeUnaryExpression(
  ctx: AnalysisContext,
  expression: Parser.UnaryExpression,
): Semantics.UnaryExpression {
  const operand =
    expression.operator === "Neg" && expression.operand.kind === "IntLiteral"
      ? analyzeIntLiteral(ctx, expression.operand, true)
      : analyzeExpression(ctx, expression.operand);
  const type: Semantics.Type =
    expression.operator === "Not"
      ? unaryNotResultType(ctx, operand, expression.tokenId)
      : unaryNegResultType(ctx, operand, expression.tokenId);
  if (
    expression.operator === "Neg" &&
    operand.kind === "IntLiteral" &&
    isSome(operand.suffix)
  ) {
    const rangeError = checkNegLiteralRange(operand, type);
    if (isSome(rangeError)) emitError(ctx, rangeError.value, operand.tokenId);
  }
  return { ...expression, operand, type };
}

function analyzeMethodCallExpression(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
): Semantics.MethodCallExpression {
  const receiver = analyzeExpression(ctx, expression.receiver);
  const args = expression.arguments.map((arg) => analyzeExpression(ctx, arg));
  const unit: Semantics.Type = {
    kind: "UnitType",
    tokenId: expression.tokenId,
  };
  const base: Semantics.MethodCallExpression = {
    ...expression,
    receiver,
    method: {
      ...expression.method,
      type: { kind: "UnitType", tokenId: expression.method.tokenId },
    },
    arguments: args,
    type: unit,
    receiverKind: none(),
  };
  // A shared borrow is transparent for method lookup; look through it (and
  // through a `&mut`) to the referent. Autoderef past one level, and checking
  // the receiver place actually permits `&mut`, are left to the ownership
  // passes, which walk the method body separately.
  const lookupType =
    receiver.type.kind === "ReferenceType"
      ? receiver.type.referent
      : receiver.type;
  if (lookupType.kind === "UnitType" && isAmbiguousUnitExpr(receiver)) {
    return base;
  }
  const downcast = tryAnalyzeDowncast(ctx, expression, base, receiver);
  if (isSome(downcast)) return downcast.value;
  const method = resolveMethodCall(
    ctx,
    lookupType,
    expression.method.text,
    expression.tokenId,
  );
  if (method === undefined) return base;
  if (
    isSome(method.receiver) &&
    method.receiver.value.byRef &&
    method.receiver.value.mutable &&
    receiver.type.kind === "ReferenceType" &&
    !receiver.type.mutable
  ) {
    emitError(
      ctx,
      {
        kind: "SemMutMethodThroughSharedRef",
        method: expression.method.text,
      },
      expression.tokenId,
    );
  }
  recordMethodDispatch(
    ctx,
    expression.method.tokenId,
    lookupType,
    method,
    expression.method.text,
  );
  // A no-op for anything but a nominal receiver's own bounded generic
  // params - `method.genericParamBounds` is only ever populated for those
  // (see `IndexedMethod`'s own doc comment).
  recordMethodCallWitnesses(
    ctx,
    expression.method.tokenId,
    method,
    args,
    lookupType,
  );
  const resultType = methodCallResultType(lookupType, method.returnType);
  return {
    ...base,
    arguments: [
      ...checkMethodCallArgs(
        ctx,
        expression.tokenId,
        expression.method.text,
        method.params,
        method.genericParams,
        args,
      ),
    ],
    type: resultType,
    receiverKind: method.receiver,
  };
}

function analyzeTupleExpression(
  ctx: AnalysisContext,
  expression: Parser.TupleExpression,
): Semantics.TupleExpression {
  return {
    ...expression,
    elements: expression.elements.map((elem) => analyzeExpression(ctx, elem)),
    type: { kind: "UnitType", tokenId: expression.tokenId },
  };
}

function analyzeRangeExpression(
  ctx: AnalysisContext,
  expression: Parser.RangeExpression,
): Semantics.RangeExpression {
  return {
    ...expression,
    start: mapSome(expression.start, (expr) => analyzeExpression(ctx, expr)),
    end: mapSome(expression.end, (expr) => analyzeExpression(ctx, expr)),
    type: { kind: "UnitType", tokenId: expression.tokenId },
  };
}

function analyzeIdentifierExpression(
  ctx: AnalysisContext,
  expression: Parser.Identifier,
): Semantics.Expression {
  return analyzePath(ctx, {
    ...expression,
    kind: "PathExpression",
    path: { absolute: false, segments: [expression.text] },
    typeArguments: [],
  });
}

// eslint-disable-next-line complexity -- Routing function; each case is one line dispatching to a named helper
function analyzeExpression(
  ctx: AnalysisContext,
  expression: Parser.Expression,
): Semantics.Expression {
  switch (expression.kind) {
    case "StringLiteral":
      return analyzeStringLiteral(ctx, expression);
    case "IntLiteral":
      return analyzeIntLiteral(ctx, expression);
    case "FloatLiteral":
      return analyzeFloatLiteral(ctx, expression);
    case "BoolLiteral":
      return analyzeBoolLiteral(ctx, expression);
    case "CharLiteral":
      return analyzeCharLiteral(ctx, expression);
    case "PathExpression":
      return analyzePathExpression(ctx, expression);
    case "CallExpression":
      return analyzeCall(ctx, expression);
    case "ReferenceExpression":
      return analyzeReferenceExpression(ctx, expression);
    case "DereferenceExpression":
      return analyzeDereferenceExpression(ctx, expression);
    case "BinaryExpression":
      return analyzeBinaryExpression(ctx, expression);
    case "UnaryExpression":
      return analyzeUnaryExpression(ctx, expression);
    case "AssignExpression":
      return analyzeAssignmentExpression(ctx, expression);
    case "CompoundAssignExpression":
      return analyzeCompoundAssignmentExpression(ctx, expression);
    case "FieldAccessExpression":
      return analyzeFieldAccessExpression(ctx, expression);
    case "MethodCallExpression":
      return analyzeMethodCallExpression(ctx, expression);
    case "IndexExpression":
      return analyzeIndexExpression(ctx, expression);
    case "TupleExpression":
      return analyzeTupleExpression(ctx, expression);
    case "ArrayExpression":
      return analyzeArrayExpression(ctx, expression);
    case "ArrayRepeatExpression":
      return analyzeArrayRepeatExpression(ctx, expression);
    case "RangeExpression":
      return analyzeRangeExpression(ctx, expression);
    case "StructExpression":
      return analyzeStructExpression(ctx, expression);
    case "IfExpression":
      return analyzeIfExpression(ctx, expression);
    case "LetExpression":
      // The parser only constructs a LetExpression as an if/while condition,
      // and analyzeIfExpression intercepts it first - reaching here should
      // be impossible.
      throw new Error(
        "a LetExpression reached generic expression analysis outside an if condition, which should be structurally impossible",
      );
    case "MatchExpression":
      return analyzeMatchExpression(ctx, expression);
    case "WhileExpression":
      return analyzeExpressionPlaceholder(ctx, expression.tokenId, {
        kind: "SemWhileNotYetSupported",
      });
    case "Block":
      return analyzeBlock(ctx, expression);
    case "Identifier":
      return analyzeIdentifierExpression(ctx, expression);
    default:
      assertNever(
        expression,
        `Unexpected AST node: ${JSON.stringify(expression)}`,
      );
  }
}

function analyzeReferenceExpression(
  ctx: AnalysisContext,
  expression: Parser.ReferenceExpression,
): Semantics.ReferenceExpression {
  const operand = analyzeExpression(ctx, expression.operand);

  if (!isBorrowablePlace(expression.operand)) {
    emitError(ctx, { kind: "SemNotABorrowablePlace" }, expression.tokenId);
    return {
      ...expression,
      operand,
      type: { kind: "UnitType", tokenId: expression.tokenId },
    };
  }

  if (expression.mutable) {
    checkMutBorrowRootDeclaredMut(ctx, operand, expression.tokenId);
    checkMutBorrowRootIsNotItem(ctx, expression.operand, expression.tokenId);
  }

  return {
    ...expression,
    operand,
    type: {
      kind: "ReferenceType",
      tokenId: expression.tokenId,
      mutable: expression.mutable,
      referent: getType(operand),
    },
  };
}

function analyzeDereferenceExpression(
  ctx: AnalysisContext,
  expression: Parser.DereferenceExpression,
): Semantics.DereferenceExpression {
  const operand = analyzeExpression(ctx, expression.operand);
  const operandType = getType(operand);

  if (operandType.kind !== "ReferenceType") {
    // A UnitType operand from one of `isAmbiguousUnitExpr`'s buckets is
    // itself an error-recovery placeholder (e.g. an unresolved name) that
    // already emitted its own diagnostic - reporting a second one here would
    // be a cascade, not a genuine second fault.
    if (!(operandType.kind === "UnitType" && isAmbiguousUnitExpr(operand))) {
      emitError(
        ctx,
        { kind: "SemCannotDereferenceNonReference" },
        expression.tokenId,
      );
    }
    return {
      ...expression,
      operand,
      type: { kind: "UnitType", tokenId: expression.tokenId },
    };
  }

  return { ...expression, operand, type: operandType.referent };
}

/**
 * `[a, b, c]` infers its element type from the first element and requires
 * every other element to match it (no fallback to `UnitType` per element -
 * a genuinely mismatched element gets its own diagnostic, not a cascade). An
 * empty literal (`[]`) has no element to infer from; its `type` here is an
 * ambiguous placeholder (`elementType: UnitType`) that only resolves
 * successfully when `analyzeLetStatement` reconciles it against an explicit
 * `[T; 0]` annotation - see that function's own handling. An element type
 * need not be `Copy` - `[T; N]` is itself always move-only regardless of
 * `T` (see `type-capabilities.ts`), and a non-Copy element disposes via the
 * recursive array-disposal helper (`codegen/generator.ts`'s
 * `ARRAY_DISPOSE_HELPER`), so there is nothing left for this function to
 * reject on that basis.
 */
function analyzeArrayExpression(
  ctx: AnalysisContext,
  expression: Parser.ArrayExpression,
  expected?: Semantics.Type,
): Semantics.ArrayExpression {
  if (expected?.kind === "ArrayType") {
    // Checked against `[E; N]`: each element is reconciled against `E`
    // independently (no "all elements agree" rule), and the literal's type is
    // `[E; k]` even when `k != N` - the outer reconcile still reports the
    // length mismatch. One diagnostic for the first element that doesn't fit.
    const elementType = expected.elementType;
    const elements = expression.elements.map((elem) =>
      checkExpressionAgainst(ctx, elem, elementType),
    );
    const bad = elements.find((elem) =>
      checkedValueViolates(elem, elementType),
    );
    if (bad !== undefined) {
      emitError(
        ctx,
        {
          kind: "SemCheckedArrayElementTypeMismatch",
          expected: describeType(elementType),
          found: describeType(bad.type),
        },
        bad.tokenId,
      );
    }
    return {
      ...expression,
      elements,
      type: { kind: "ArrayType", elementType, length: elements.length },
    };
  }
  const elements = expression.elements.map((elem) =>
    analyzeExpression(ctx, elem),
  );
  const first = elements[0];
  if (first === undefined) {
    return {
      ...expression,
      elements,
      type: { kind: "ArrayType", elementType: UNIT, length: 0 },
    };
  }
  // An unsuffixed literal has no fixed type of its own - if another
  // element in the same array literal does (a different expression kind,
  // or an explicitly-suffixed literal), every unsuffixed literal coerces
  // to match it before the "elements must agree" check runs, the same way
  // a generic call argument's own unsuffixed literals already get a
  // second chance to coerce against context elsewhere. An array of
  // unsuffixed literals only keeps its plain default (from `first`).
  const anchor = elements.find((elem) => !isUnsuffixedLiteralExpr(elem));
  const coercedElements =
    anchor === undefined
      ? elements
      : elements.map((elem) => {
          if (!isUnsuffixedLiteralExpr(elem)) return elem;
          const coerced = coerceToIntegerType(elem, getType(anchor));
          checkCoercedLiteralRange(ctx, coerced);
          return coerced;
        });
  const elementType = anchor === undefined ? getType(first) : getType(anchor);
  for (const elem of coercedElements) {
    const elemType = getType(elem);
    if (!typesEqual(elementType, elemType)) {
      emitError(
        ctx,
        {
          kind: "SemArrayElementsSameType",
          expected: describeType(elementType),
          found: describeType(elemType),
        },
        elem.tokenId,
      );
      break;
    }
  }
  return {
    ...expression,
    elements: coercedElements,
    type: {
      kind: "ArrayType",
      elementType,
      length: coercedElements.length,
    },
  };
}

/** `[value; count]` - `count` must const-fold to a known integer (see `foldArrayLength`). */
function analyzeArrayRepeatExpression(
  ctx: AnalysisContext,
  expression: Parser.ArrayRepeatExpression,
): Semantics.ArrayRepeatExpression {
  const value = analyzeExpression(ctx, expression.value);
  const valueType = getType(value);
  if (!hasCapability(valueType, "copy")) {
    // Unlike the list form (each element its own expression), `value` is
    // evaluated once and codegen reuses the same result for every slot via
    // `.fill(value)` - a non-Copy value would alias the identical JS object
    // reference across the whole array instead of each slot holding a
    // distinct value. Matches Rust's own `[expr; N]` rule (`expr: Copy`, or
    // a const item - a const reference here is already inlined to a Copy
    // literal by `analyzeConstReference` before this check runs, so a
    // primitive const's value naturally passes; a struct-typed const isn't
    // in this ticket's const-eval scope, so still hits this diagnostic).
    emitError(
      ctx,
      {
        kind: "SemRepeatArrayElementMustBeCopy",
        found: describeType(valueType),
      },
      expression.value.tokenId,
    );
    return { ...expression, value, count: 0, type: UNIT };
  }
  const count = foldArrayLength(ctx, expression.count);
  if (!isSome(count)) {
    return { ...expression, value, count: 0, type: UNIT };
  }
  return {
    ...expression,
    value,
    count: count.value,
    type: {
      kind: "ArrayType",
      elementType: getType(value),
      length: count.value,
    },
  };
}

function analyzeIndexExpression(
  ctx: AnalysisContext,
  expression: Parser.IndexExpression,
): Semantics.IndexExpression {
  const object = analyzeExpression(ctx, expression.object);
  const rawIndex = analyzeExpression(ctx, expression.index);
  const { expr: index, mismatch: indexMismatch } = reconcileExpressionType(
    ctx,
    rawIndex,
    USIZE_TYPE,
    expression.index.tokenId,
  );
  const objectType = getType(object);

  if (objectType.kind === "UnitType") {
    return { ...expression, object, index, type: UNIT };
  }

  // Indexing reaches through a borrow automatically (spec 0005), mirroring
  // field access - resolve against the referent's type.
  const arrayType =
    objectType.kind === "ReferenceType" ? objectType.referent : objectType;

  if (arrayType.kind !== "ArrayType") {
    emitError(
      ctx,
      { kind: "SemCannotIndexNonArray", found: describeType(objectType) },
      expression.tokenId,
    );
    return { ...expression, object, index, type: UNIT };
  }

  if (indexMismatch) {
    emitError(
      ctx,
      { kind: "SemArrayIndexMustBeUsize", found: describeType(getType(index)) },
      expression.index.tokenId,
    );
    return { ...expression, object, index, type: arrayType.elementType };
  }

  if (index.kind === "IntLiteral") {
    const literalIndex = Number(intLiteralValue(index));
    if (literalIndex < 0 || literalIndex >= arrayType.length) {
      emitError(
        ctx,
        {
          kind: "SemArrayIndexOutOfBounds",
          index: String(literalIndex),
          length: String(arrayType.length),
        },
        expression.index.tokenId,
      );
    }
  }

  return { ...expression, object, index, type: arrayType.elementType };
}

function analyzeFieldAccessExpression(
  ctx: AnalysisContext,
  expression: Parser.FieldAccessExpression,
): Semantics.FieldAccessExpression {
  const object = analyzeExpression(ctx, expression.object);
  const objectType = getType(object);
  const unresolved = (): Semantics.FieldAccessExpression => ({
    ...expression,
    object,
    field: { ...expression.field, type: UNIT },
    ownerFields: [],
    type: UNIT,
  });

  if (objectType.kind === "UnitType") return unresolved();

  // Field access reaches through a borrow automatically (spec 0005),
  // shared or mutable alike - resolve against the referent's type.
  const structType =
    objectType.kind === "ReferenceType" ? objectType.referent : objectType;

  if (structType.kind !== "StructType") {
    emitError(
      ctx,
      { kind: "SemFieldAccessOnNonStruct" },
      expression.field.tokenId,
    );
    return unresolved();
  }

  const structName = structType.name.split("::").pop() ?? structType.name;
  const structDecl = lookupStruct(ctx, structName);
  const fieldName = expression.field.text;

  if (structDecl === undefined) {
    return unresolved();
  }
  if (structDecl.body.kind !== "NamedFields") {
    emitError(
      ctx,
      { kind: "SemNoFieldOnStruct", field: fieldName, structName },
      expression.field.tokenId,
    );
    return unresolved();
  }

  const matchedField = structDecl.body.fields.find(
    (f) => f.name.text === fieldName,
  );
  if (matchedField === undefined) {
    emitError(
      ctx,
      { kind: "SemNoFieldOnStruct", field: fieldName, structName },
      expression.field.tokenId,
    );
    return unresolved();
  }

  const fieldType = substituteStructFieldType(
    matchedField.type,
    structDecl,
    structType,
    expression.field.tokenId,
  );
  return {
    ...expression,
    object,
    field: { ...expression.field, type: fieldType },
    ownerFields: structDecl.body.fields.map((f) => ({
      name: f.name.text,
      type: substituteStructFieldType(
        f.type,
        structDecl,
        structType,
        expression.field.tokenId,
      ),
    })),
    type: fieldType,
  };
}

function analyzeAssignmentExpression(
  ctx: AnalysisContext,
  assignExpression: Parser.AssignExpression,
): Semantics.AssignExpression {
  const lhs = analyzeExpression(ctx, assignExpression.lhs);
  if (
    !checkIsAssignablePlace(ctx, assignExpression.lhs, assignExpression.tokenId)
  ) {
    return {
      ...assignExpression,
      lhs,
      rhs: analyzeExpression(ctx, assignExpression.rhs),
      type: { kind: "UnitType", tokenId: assignExpression.tokenId },
    };
  }
  checkLhsMutability(ctx, lhs, assignExpression.tokenId);
  const lhsType = getType(lhs);
  const dynPlaceTrait =
    lhs.kind === "DereferenceExpression" && lhsType.kind === "DynType"
      ? lhsType.traitId
      : undefined;
  if (dynPlaceTrait !== undefined) {
    emitError(
      ctx,
      { kind: "SemAssignThroughDynPlace", trait: bareTypeName(dynPlaceTrait) },
      assignExpression.tokenId,
    );
  }
  // Checked against `lhsType`, mirroring `analyzeLetStatement`'s own
  // initializer-against-annotation shape - a plain type mismatch (`x = "s"`
  // for `x: i32`) was previously accepted with zero diagnostics, and,
  // narrower but worse, a direct `dyn`-typed rebind (`d = Square { .. };`)
  // recorded no unsize coercion, so codegen assigned the raw struct where a
  // `{ value, witness }` box belonged and the next dispatch read missing
  // fields.
  //
  // Two cases stay unchecked:
  // - The LHS itself didn't resolve (`isAmbiguousUnitExpr`) - `lhsType` is
  //   then the error-recovery placeholder, already-diagnosed, and checking
  //   the RHS against it would cascade a bogus second mismatch.
  // - An assignment through a `dyn` place, already rejected above - the
  //   place has no assignable storage regardless of the RHS's type, so a
  //   type-mismatch diagnostic on top would just be noise on an assignment
  //   that's already fully rejected.
  let rhs: Semantics.Expression;
  if (
    (lhsType.kind === "UnitType" && isAmbiguousUnitExpr(lhs)) ||
    dynPlaceTrait !== undefined
  ) {
    rhs = analyzeExpression(ctx, assignExpression.rhs);
  } else {
    const analyzedRhs = checkExpression(ctx, assignExpression.rhs, {
      kind: "HasType",
      type: lhsType,
    });
    const reconciled = reconcileExpressionType(
      ctx,
      analyzedRhs,
      lhsType,
      assignExpression.tokenId,
    );
    rhs = reconciled.expr;
    if (reconciled.mismatch) {
      emitError(
        ctx,
        {
          kind: "SemAssignmentTypeMismatch",
          expected: describeType(lhsType),
          found: describeType(getType(rhs)),
        },
        assignExpression.tokenId,
      );
    }
    if (rhs.kind === "IntLiteral") checkPosLiteralRange(ctx, rhs, lhsType);
  }
  return {
    ...assignExpression,
    lhs,
    rhs,
    type: { kind: "UnitType", tokenId: assignExpression.tokenId },
  };
}

function analyzeCompoundAssignmentExpression(
  ctx: AnalysisContext,
  compoundAssignExpression: Parser.CompoundAssignExpression,
): Semantics.CompoundAssignExpression {
  const lhs = analyzeExpression(ctx, compoundAssignExpression.lhs);
  if (
    !checkIsAssignablePlace(
      ctx,
      compoundAssignExpression.lhs,
      compoundAssignExpression.tokenId,
    )
  ) {
    return {
      ...compoundAssignExpression,
      lhs,
      rhs: analyzeExpression(ctx, compoundAssignExpression.rhs),
      type: { kind: "UnitType", tokenId: compoundAssignExpression.tokenId },
    };
  }
  checkLhsMutability(ctx, lhs, compoundAssignExpression.tokenId);
  let rhs = analyzeExpression(ctx, compoundAssignExpression.rhs);
  if (isUnsuffixedLiteralExpr(rhs)) {
    rhs = coerceToIntegerType(rhs, getType(lhs));
    checkCoercedLiteralRange(ctx, rhs);
  }
  checkCompoundAssignOperands(
    ctx,
    compoundAssignExpression.operator,
    lhs,
    rhs,
    compoundAssignExpression.tokenId,
  );
  return {
    ...compoundAssignExpression,
    lhs,
    rhs,
    type: { kind: "UnitType", tokenId: compoundAssignExpression.tokenId },
  };
}

/**
 * `Message::Write { text: "hi" }`-shaped construction struct-literals.
 * `none()` unless the path is a known enum + variant, falling back to
 * ordinary `StructExpression` analysis. Reuses `analyzeStructNamedFields`
 * directly, since a variant's `NamedFieldsBody` is the same node shape a
 * struct's own body is - only the diagnostic wording says "struct" rather
 * than "variant" (an accepted minor imprecision).
 */
function analyzeEnumVariantStructConstruction(
  ctx: AnalysisContext,
  structExpression: Parser.StructExpression,
  fields: readonly Semantics.FieldInit[],
  hasBase: boolean,
  rawFieldValues: ReadonlyMap<string, Parser.Expression>,
  expected: Semantics.Type | undefined,
): Option<{
  readonly type: Semantics.Type;
  readonly fields: Semantics.FieldInit[];
}> {
  const { segments } = structExpression.path;
  const [enumName, variantName] = segments;
  if (enumName === undefined || variantName === undefined) return none();
  const enumDecl = lookupEnum(ctx, enumName);
  // Diagnosed directly here, not via `analyzePath` - a struct-literal path
  // never routes through it, so it needs its own unknown-enum/unknown-variant
  // checks.
  if (enumDecl === undefined) {
    emitError(
      ctx,
      { kind: "SemCannotFindEnum", name: enumName },
      structExpression.tokenId,
    );
    return some({ type: UNIT, fields: [...fields] });
  }
  const variant = enumDecl.variants.find((v) => v.name.text === variantName);
  if (variant === undefined) {
    emitError(
      ctx,
      { kind: "SemNoVariantOnEnum", variant: variantName, enumName },
      structExpression.tokenId,
    );
    return some({ type: enumDecl.type, fields: [...fields] });
  }
  if (!isSome(variant.body) || variant.body.value.kind !== "NamedFields") {
    emitError(
      ctx,
      isSome(variant.body)
        ? { kind: "SemVariantIsTupleVariantConstruct", variant: variantName }
        : { kind: "SemVariantIsUnitVariantConstruct", variant: variantName },
      structExpression.tokenId,
    );
    return some({ type: enumDecl.type, fields: [...fields] });
  }
  const {
    fields: checkedFields,
    typeArguments,
    expectedTypeConflicted,
  } = analyzeStructNamedFields(
    ctx,
    variantName,
    fields,
    hasBase,
    {
      tokenId: structExpression.tokenId,
      typeArguments: structExpression.typeArguments,
      rawFieldValues,
      declaredType: enumDecl.type,
      expectedType: expected,
    },
    variant.body.value,
    { params: enumDecl.generics, defaults: enumDecl.genericParamDefaults },
  );
  return some({
    type: constructionResultType(
      expectedTypeConflicted,
      expected,
      enumDecl.type,
      typeArguments,
    ),
    fields: checkedFields,
  });
}

function analyzeStructExpression(
  ctx: AnalysisContext,
  structExpression: Parser.StructExpression,
  expected?: Semantics.Type,
): Semantics.StructExpression {
  const analyzedFields = structExpression.fields.map(
    (field: Parser.FieldInit): Semantics.FieldInit => {
      // Shorthand `Foo { x }` (field.value is none()) means `x` refers to a
      // binding of the same name in scope - resolve it the same way a bare
      // `x` expression would, so it gets the same name resolution and typing
      // as an explicit `Foo { x: x }` would.
      const analyzedValue = isSome(field.value)
        ? analyzeExpression(ctx, field.value.value)
        : analyzeIdentifierExpression(ctx, field.name);
      return {
        ...field,
        name: analyzeIdentifier(ctx, field.name, UNIT),
        value: analyzedValue,
        type: getType(analyzedValue),
      };
    },
  );
  const rawFieldValues = rawNamedFieldValues(structExpression.fields);

  const analyzedBase = mapSome(structExpression.base, (base) =>
    analyzeExpression(ctx, base),
  );

  if (structExpression.path.segments.length === 2) {
    const construction = analyzeEnumVariantStructConstruction(
      ctx,
      structExpression,
      analyzedFields,
      isSome(analyzedBase),
      rawFieldValues,
      expected,
    );
    if (isSome(construction)) {
      return {
        ...structExpression,
        fields: construction.value.fields,
        base: analyzedBase,
        type: construction.value.type,
      };
    }
  }

  if (structExpression.path.segments.length !== 1) {
    return {
      ...structExpression,
      fields: analyzedFields,
      base: analyzedBase,
      type: UNIT,
    };
  }
  const rawStructName = structExpression.path.segments[0];
  if (rawStructName === undefined) {
    return {
      ...structExpression,
      fields: analyzedFields,
      base: analyzedBase,
      type: UNIT,
    };
  }
  const structName = resolveSelfAwareName(ctx, rawStructName) ?? rawStructName;

  const structDecl = lookupStruct(ctx, structName);
  if (structDecl === undefined) {
    emitError(
      ctx,
      { kind: "SemCannotFindStruct", name: structName },
      structExpression.tokenId,
    );
    return {
      ...structExpression,
      fields: analyzedFields,
      base: analyzedBase,
      type: UNIT,
    };
  }

  let checkedFields = analyzedFields;
  let resolvedType = structDecl.type;
  if (structDecl.body.kind === "NamedFields") {
    const result = analyzeStructNamedFields(
      ctx,
      structName,
      analyzedFields,
      isSome(analyzedBase),
      {
        tokenId: structExpression.tokenId,
        typeArguments: structExpression.typeArguments,
        rawFieldValues,
        declaredType: structDecl.type,
        expectedType: expected,
      },
      structDecl.body,
      {
        params: structDecl.generics,
        defaults: structDecl.genericParamDefaults,
      },
    );
    checkedFields = result.fields;
    resolvedType = constructionResultType(
      result.expectedTypeConflicted,
      expected,
      structDecl.type,
      result.typeArguments,
    );
  } else if (structDecl.body.kind === "Unit") {
    for (const field of structExpression.fields) {
      emitError(
        ctx,
        {
          kind: "SemFieldProvidedForUnitStruct",
          field: field.name.text,
          structName,
        },
        field.name.tokenId,
      );
    }
    resolvedType = withTypeArguments(
      structDecl.type,
      checkGenericUnitStructConstruction(
        ctx,
        structExpression.tokenId,
        structExpression.typeArguments,
        structName,
        {
          params: structDecl.generics,
          defaults: structDecl.genericParamDefaults,
        },
      ),
    );
  }

  recordDropWitnesses(ctx, structExpression.tokenId, resolvedType);
  return {
    ...structExpression,
    fields: checkedFields,
    base: analyzedBase,
    type: resolvedType,
  };
}

/** Where and how a named-field construction was written - its own token
 * (for a diagnostic with no more specific span) and any explicit turbofish
 * type arguments, bundled for the same parameter-count reason as
 * `DeclGenerics`. */
interface NamedFieldConstructionSite {
  readonly tokenId: number;
  readonly typeArguments: readonly Parser.Type[];
  readonly rawFieldValues: ReadonlyMap<string, Parser.Expression>;
  /** The struct/enum's own bare declared type (e.g. `Wrapper<T>`'s `T`
   * un-substituted) - needed to seed `expectedType` against, the same way
   * `checkGenericPositionalConstruction` builds an abstract return type to
   * unify a call's own expected type against. */
  readonly declaredType: Semantics.Type;
  /** An outer expected type this construction should unify its own
   * generics against before field inference (a `let` annotation or
   * function return type), mirroring the tuple-construction/enum-call
   * paths - `undefined` when there is no such context (an isolated
   * expression). */
  readonly expectedType: Semantics.Type | undefined;
}

/**
 * Checks each provided field against the struct's declaration: duplicate
 * names, unknown names, value-type mismatches (coercing an unsuffixed-
 * integer-literal value first, and unifying a field naming one of
 * `generics.params` instead of a plain `typesEqual` check), and - unless a
 * `..base` spread is present - missing required fields. A spread never seeds
 * or is checked against inference: a field it would have supplied is simply
 * absent from `fields`, so it contributes no unification constraint, same as
 * omitting that field's only occurrence of a parameter entirely. Returns the
 * fields with any coerced values threaded back in, since downstream JSIM
 * lowering reads each field value's `.type` to pick numeric wrapping.
 */
function analyzeStructNamedFields(
  ctx: AnalysisContext,
  structName: string,
  fields: readonly Semantics.FieldInit[],
  hasBase: boolean,
  site: NamedFieldConstructionSite,
  namedFieldsBody: Semantics.NamedFieldsBody,
  generics: DeclGenerics,
): {
  readonly fields: Semantics.FieldInit[];
  readonly typeArguments: readonly Semantics.Type[];
  /** `true` when `seedExpectedReturnType` already reported a conflict
   * between the constructed type and an outer expected type - mirrors
   * `checkGenericPositionalConstruction`'s own field of the same name and
   * purpose (see its doc comment); the caller feeds this into
   * `constructionResultType` instead of double-reporting the same conflict
   * via the enclosing `let`/return reconciliation. */
  readonly expectedTypeConflicted: boolean;
} {
  const declaredFields = new Map(
    namedFieldsBody.fields.map((f): [string, Semantics.StructField] => [
      f.name.text,
      f,
    ]),
  );
  const genericNames = new Set(generics.params);
  const bindings: GenericBindings = new Map();
  seedTurbofishBindingsFromArgs(
    ctx,
    site.tokenId,
    site.typeArguments,
    structName,
    generics,
    bindings,
  );
  const expectedTypeConflicted =
    site.expectedType !== undefined &&
    seedExpectedReturnType(
      ctx,
      site.tokenId,
      structName,
      withTypeArguments(
        site.declaredType,
        generics.params.map((name): Semantics.Type => ({
          kind: "NamedType",
          tokenId: site.tokenId,
          path: { absolute: false, segments: [name] },
        })),
      ),
      site.expectedType,
      genericNames,
      bindings,
    );

  const seenFields = new Set<string>();
  const checkedFields = fields.map((field): Semantics.FieldInit => {
    if (seenFields.has(field.name.text)) {
      emitError(
        ctx,
        { kind: "SemFieldSpecifiedMoreThanOnce", field: field.name.text },
        field.name.tokenId,
      );
    }
    seenFields.add(field.name.text);

    const declaredField = declaredFields.get(field.name.text);
    if (declaredField === undefined) {
      emitError(
        ctx,
        {
          kind: "SemUnknownFieldForStruct",
          field: field.name.text,
          structName,
        },
        field.name.tokenId,
      );
      return field;
    }

    const value = field.value;
    const isGenericField =
      genericNames.size > 0 &&
      involvesGenericParam(declaredField.type, genericNames);
    if (isGenericField && isErrorRecoveryUnitValue(ctx, value)) {
      // An already-diagnosed error-recovery value carries no real type to
      // unify against - placeholder-bind so a downstream "cannot infer"
      // check doesn't cascade a second diagnostic on top of the error
      // already reported for this field's own value, while still letting a
      // later valid occurrence of the same parameter replace the placeholder.
      placeholderBindUnresolvedGenericParam(
        declaredField.type,
        value.tokenId,
        genericNames,
        bindings,
      );
    } else if (isGenericField) {
      const expr = checkGenericNamedField(
        ctx,
        field.name.text,
        declaredField.type,
        value,
        genericNames,
        bindings,
      );
      return expr === value
        ? field
        : { ...field, value: expr, type: getType(expr) };
    }
    if (genericNames.size > 0) {
      const substituted = substituteGenericType(declaredField.type, bindings);
      if (mentionsGenericParamAnywhere(substituted, genericNames)) {
        return field;
      }
      // Re-analyze the raw field value against the now-concrete substituted
      // type, rather than reconciling the already-analyzed `value` - see
      // the identical note on the positional-argument path. Never for an
      // already-error-recovery value (e.g. an unresolved name) - it fell
      // through the placeholder-binding branch above precisely because
      // nothing more can be learned from it, so re-analyzing it here would
      // just re-run the same failed lookup and double-report it.
      const rawValue = site.rawFieldValues.get(field.name.text);
      const recheckedValue =
        rawValue !== undefined && !isErrorRecoveryUnitValue(ctx, value)
          ? checkExpression(ctx, rawValue, {
              kind: "HasType",
              type: substituted,
            })
          : value;
      return reconcileOrdinaryNamedField(
        ctx,
        field,
        substituted,
        recheckedValue,
      );
    }
    return reconcileOrdinaryNamedField(ctx, field, declaredField.type, value);
  });

  if (!hasBase) {
    for (const [fieldName, declaredField] of declaredFields) {
      if (seenFields.has(fieldName)) continue;
      // An entirely omitted field supplies no unification information at
      // all - placeholder-bind any generic parameter it would have been the
      // only occurrence of, so the loop below doesn't also report it as
      // unsolved on top of the missing-field diagnostic for the same cause.
      if (genericNames.size > 0) {
        placeholderBindUnresolvedGenericParam(
          declaredField.type,
          site.tokenId,
          genericNames,
          bindings,
        );
      }
      emitError(
        ctx,
        { kind: "SemMissingRequiredField", field: fieldName, structName },
        site.tokenId,
      );
    }
  }

  const typeArguments = generics.params.map((paramName): Semantics.Type => {
    const binding = bindingOrDefault(
      paramName,
      generics.defaults,
      bindings,
      site.tokenId,
    );
    if (binding !== undefined) return binding.type;
    emitError(
      ctx,
      { kind: "SemCannotInferGenericParam", paramName },
      site.tokenId,
    );
    return { kind: "UnitType", tokenId: site.tokenId };
  });

  return { fields: checkedFields, typeArguments, expectedTypeConflicted };
}

function analyzeIfExpression(
  ctx: AnalysisContext,
  ifExpression: Parser.IfExpression,
  expected?: Semantics.Type,
): Semantics.IfExpression {
  if (ifExpression.condition.kind === "LetExpression") {
    return analyzeIfLetExpression(
      ctx,
      ifExpression,
      ifExpression.condition,
      expected,
    );
  }
  const condition = analyzeExpression(ctx, ifExpression.condition);
  const rawThen = analyzeBlock(ctx, ifExpression.thenBranch, expected);
  const rawElse = mapSome(ifExpression.elseBranch, (elseBranch) =>
    elseBranch.kind === "IfExpression"
      ? analyzeIfExpression(ctx, elseBranch, expected)
      : analyzeBlock(ctx, elseBranch, expected),
  );

  const condType = getType(condition);
  if (
    condType.kind !== "UnitType" &&
    condType.kind !== "PrimitiveBooleanType"
  ) {
    emitError(ctx, { kind: "SemIfConditionMustBeBool" }, ifExpression.tokenId);
  }

  return finishIfExpression(
    ctx,
    ifExpression,
    condition,
    rawThen,
    rawElse,
    expected,
  );
}

/**
 * Sugar over a single-arm `match` - the pattern is analyzed like a match
 * arm's (refutable allowed, binding mode via `defaultBindingModeForScrutinee`),
 * scoped to `thenBranch` only: pushed before it's analyzed, popped before
 * `elseBranch`'s. `condition.type` is always `PrimitiveBooleanType` -
 * inherently boolean by construction, so no bool-check is needed here.
 */
function analyzeIfLetExpression(
  ctx: AnalysisContext,
  ifExpression: Parser.IfExpression,
  letExpression: Parser.LetExpression,
  expected?: Semantics.Type,
): Semantics.IfExpression {
  const scrutinee = analyzeExpression(ctx, letExpression.scrutinee);
  const scrutineeType = getType(scrutinee);
  const { mode: defaultMode, effectiveType } =
    defaultBindingModeForScrutinee(scrutineeType);
  const rootMutable = !isSome(placeMutabilityViolation(ctx, scrutinee, true));

  let condition: Semantics.LetExpression;
  let thenBranch: Semantics.Block;
  pushFrame(ctx);
  try {
    const pattern = analyzePattern(
      ctx,
      letExpression.pattern,
      effectiveType,
      defaultMode,
      rootMutable,
    );
    condition = {
      ...letExpression,
      pattern,
      scrutinee,
      type: { kind: "PrimitiveBooleanType" },
    };
    thenBranch = analyzeBlock(ctx, ifExpression.thenBranch, expected);
  } finally {
    popFrame(ctx);
  }

  const rawElse = mapSome(ifExpression.elseBranch, (elseBranch) =>
    elseBranch.kind === "IfExpression"
      ? analyzeIfExpression(ctx, elseBranch, expected)
      : analyzeBlock(ctx, elseBranch, expected),
  );

  return finishIfExpression(
    ctx,
    ifExpression,
    condition,
    thenBranch,
    rawElse,
    expected,
  );
}

function analyzeCall(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  expectedType?: Semantics.Type,
): Semantics.CallExpression {
  const args = call.arguments.map((arg) => analyzeExpression(ctx, arg));
  // Must run before ordinary path analysis on `call.callee`, which would
  // otherwise emit "Cannot find name" for an unresolved single-segment name.
  const structConstruction = analyzeTupleStructCallConstruction(
    ctx,
    call,
    args,
    expectedType,
  );
  if (isSome(structConstruction)) {
    return {
      ...call,
      callee: structConstruction.value.callee,
      arguments: structConstruction.value.args,
      type: structConstruction.value.type,
    };
  }
  const associated = analyzeAssociatedCall(ctx, call, args);
  if (isSome(associated) && call.callee.kind === "PathExpression") {
    const associatedCallee = placeholderPathCallee(call.callee);
    return {
      ...call,
      callee: associatedCallee,
      arguments: [...associated.value.args],
      type: associated.value.type,
    };
  }
  // Must also run before ordinary path analysis on `call.callee`: for a
  // generic enum's unit variant, that analysis would otherwise report its
  // own "cannot infer" diagnostic (it has no turbofish/argument info to
  // seed from) before this construction's own turbofish-and-argument-aware
  // resolution gets a chance to run, double-reporting the same construction.
  const enumConstruction = analyzeEnumVariantCallConstruction(
    ctx,
    call,
    args,
    expectedType,
  );
  if (isSome(enumConstruction)) {
    return {
      ...call,
      callee: enumConstruction.value.callee,
      arguments: enumConstruction.value.args,
      type: enumConstruction.value.type,
    };
  }
  const callee = analyzeExpression(ctx, call.callee);
  const calleeType = getType(callee);
  if (calleeType.kind !== "FunctionType") {
    return {
      ...call,
      callee,
      arguments: args,
      type: { kind: "UnitType", tokenId: call.tokenId },
    };
  }
  if (calleeType.paramsArePlaceholder) {
    return {
      ...call,
      callee,
      arguments: [...args],
      type: calleeType.returnType,
    };
  }
  const turbofishBindings: GenericBindings = new Map();
  seedTurbofishBindings(
    ctx,
    call,
    calleeType.genericParams,
    calleeType.genericParamDefaults,
    turbofishBindings,
  );
  const expectedTypeConflicted =
    expectedType !== undefined &&
    seedExpectedReturnType(
      ctx,
      call.tokenId,
      calleeName(call),
      calleeType.returnType,
      expectedType,
      new Set(calleeType.genericParams),
      turbofishBindings,
    );
  const { args: checkedArgs, bindings } = checkPositionalCallArgs(
    ctx,
    call,
    { kindLabel: "function", name: calleeName(call) },
    calleeType.params.map((type) => ({ type })),
    args,
    calleeType.genericParams,
    turbofishBindings,
  );
  checkCallGenericBounds(ctx, call, calleeType, bindings);
  recordSpecialization(ctx, call, calleeType, bindings);
  // A conflict already reported by `seedExpectedReturnType` means the
  // enclosing `let`/return reconciliation would otherwise see a return type
  // that still disagrees with `expectedType` and double-report the same
  // problem - report the call's own type as `expectedType` itself instead,
  // so that reconciliation trivially agrees.
  const returnType = expectedTypeConflicted
    ? expectedType
    : getReturnType(calleeType, bindings);
  return {
    ...call,
    callee,
    arguments: checkedArgs,
    type: returnType,
  };
}

/**
 * `Message::Move(1, 2)`-shaped construction calls. `none()` when
 * `call.callee` isn't a two-segment path naming a known enum + variant,
 * falling back to ordinary call analysis. Unlike the path resolver, this
 * one resolves regardless of the variant's body shape - only a call site
 * can validate arity, so a unit variant called with args or a struct
 * variant called with parens are both diagnosed here.
 */
function analyzeEnumVariantCallConstruction(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  args: readonly Semantics.Expression[],
  expectedType: Semantics.Type | undefined,
): Option<{
  readonly callee: Semantics.PathExpression;
  readonly type: Semantics.Type;
  readonly args: Semantics.Expression[];
}> {
  if (call.callee.kind !== "PathExpression") return none();
  const callee = placeholderPathCallee(call.callee);
  const { segments } = call.callee.path;
  if (segments.length !== 2) return none();
  const [enumName, variantName] = segments;
  if (enumName === undefined || variantName === undefined) return none();
  const enumDecl = lookupEnum(ctx, enumName);
  if (enumDecl === undefined) return none();
  const variant = enumDecl.variants.find((v) => v.name.text === variantName);
  // Already diagnosed by `analyzePath`'s analysis of `call.callee` in
  // `analyzeCall` - not repeated here, to avoid a duplicate cascade.
  if (variant === undefined) return none();

  if (!isSome(variant.body)) {
    if (args.length > 0) {
      emitError(
        ctx,
        {
          kind: "SemVariantTakesNoArguments",
          variant: variantName,
          count: args.length,
        },
        call.tokenId,
      );
      return some({ callee, type: enumDecl.type, args: [...args] });
    }
    const { typeArguments, expectedTypeConflicted } =
      checkGenericPositionalConstruction(
        ctx,
        call,
        { kindLabel: "variant", name: variantName },
        [],
        [],
        { params: enumDecl.generics, defaults: enumDecl.genericParamDefaults },
        { declaredType: enumDecl.type, expectedType },
      );
    return some({
      callee,
      type: constructionResultType(
        expectedTypeConflicted,
        expectedType,
        enumDecl.type,
        typeArguments,
      ),
      args: [...args],
    });
  }
  if (variant.body.value.kind !== "TupleFields") {
    emitError(
      ctx,
      { kind: "SemVariantHasNamedFields", variant: variantName },
      call.tokenId,
    );
    return some({ callee, type: enumDecl.type, args: [...args] });
  }
  const {
    args: checkedArgs,
    typeArguments,
    expectedTypeConflicted,
  } = checkGenericPositionalConstruction(
    ctx,
    call,
    { kindLabel: "variant", name: variantName },
    variant.body.value.fields,
    args,
    { params: enumDecl.generics, defaults: enumDecl.genericParamDefaults },
    { declaredType: enumDecl.type, expectedType },
  );
  return some({
    callee,
    type: constructionResultType(
      expectedTypeConflicted,
      expectedType,
      enumDecl.type,
      typeArguments,
    ),
    args: checkedArgs,
  });
}

/** `declaredType` (the struct/enum's own bare declaration type,
 * `typeArguments: []`) and the caller's own already-known `expectedType` (a
 * `let` annotation or enclosing return type, when known) - bundled to keep
 * `checkGenericPositionalConstruction` under the params-count cap. */
interface GenericConstructionContext {
  readonly declaredType: Semantics.Type;
  readonly expectedType: Semantics.Type | undefined;
}

/** Seeds turbofish, then an outer expected type (post Layer A, a
 * constructed value's own type carries real type arguments, so this can
 * unify the same way `analyzeCall` seeds an ordinary function's own
 * declared return type), then argument-driven unification, then checks
 * every declared generic parameter got resolved. `context.declaredType`'s
 * abstract per-param `NamedType`s are substituted in here so it can be
 * unified against `context.expectedType` - the same "declared shape, still
 * abstract" role an ordinary function's own return type already plays.
 * Shared by `analyzeEnumVariantCallConstruction` and
 * `analyzeTupleStructCallConstruction`. */
function checkGenericPositionalConstruction(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  site: CallSiteDescription,
  params: readonly { readonly type: Semantics.Type }[],
  args: readonly Semantics.Expression[],
  generics: DeclGenerics,
  context: GenericConstructionContext,
): {
  readonly args: Semantics.Expression[];
  readonly typeArguments: readonly Semantics.Type[];
  /** `true` when `seedExpectedReturnType` already reported a conflict
   * between the constructed type and an outer expected type - the caller
   * reports the construction's own type as `expectedType` itself in that
   * case (matching `analyzeCall`'s identical handling), so the enclosing
   * `let`/return reconciliation doesn't double-report the same conflict. */
  readonly expectedTypeConflicted: boolean;
} {
  const { declaredType, expectedType } = context;
  const turbofishBindings: GenericBindings = new Map();
  seedTurbofishBindings(
    ctx,
    call,
    generics.params,
    generics.defaults,
    turbofishBindings,
  );
  const expectedTypeConflicted =
    expectedType !== undefined &&
    seedConstructionExpectedType(
      ctx,
      call.tokenId,
      calleeName(call),
      declaredType,
      expectedType,
      generics.params,
      turbofishBindings,
    );
  const { args: checkedArgs, bindings } = checkPositionalCallArgs(
    ctx,
    call,
    site,
    params,
    args,
    generics.params,
    turbofishBindings,
  );
  const typeArguments = resolveOrReportGenericTypeArguments(
    ctx,
    call.tokenId,
    generics,
    bindings,
  );
  return { args: checkedArgs, typeArguments, expectedTypeConflicted };
}

/** Arity, then per-argument type checking, for any call whose callee has a
 * known positional parameter list. `params` is anything carrying a
 * declared type per position, so a `TupleField[]` and a `FunctionType`'s
 * own `Type[]` both satisfy it. `genericParams` is the callee's own
 * declared type-parameter names (empty for a non-generic callee); a
 * position naming one of them unifies instead of a plain `typesEqual`
 * check. Returns the bindings unification produced alongside the checked
 * arguments, so a caller can substitute them into a return type.
 * `seedBindings`, when given, is unified into (e.g. a turbofish's
 * already-resolved argument list) rather than starting empty, so a later
 * argument that disagrees with a seed is reported as the conflict. */
function checkPositionalCallArgs(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  site: CallSiteDescription,
  params: readonly { readonly type: Semantics.Type }[],
  args: readonly Semantics.Expression[],
  genericParams: readonly string[],
  seedBindings?: GenericBindings,
): {
  readonly args: Semantics.Expression[];
  readonly bindings: GenericBindings;
} {
  const fields = params;
  const genericNames = new Set(genericParams);
  const bindings: GenericBindings =
    seedBindings ?? new Map<string, GenericBinding>();
  if (fields.length !== args.length) {
    emitError(
      ctx,
      {
        kind: "SemConstructorArgCountMismatch",
        calleeKind: site.kindLabel,
        name: site.name,
        expected: fields.length,
        count: args.length,
      },
      call.tokenId,
    );
    // Arity mismatch means the per-argument loop below never runs, so
    // nothing would otherwise bind a generic parameter that isn't already
    // seeded (turbofish, expected return type).
    placeholderBindUnbound(bindings, genericNames, call.tokenId);
    return { args: [...args], bindings };
  }
  const checkedArgs = args.map((arg, i) => {
    const field = fields[i];
    if (field === undefined) return arg;
    const argType = getType(arg);
    if (
      genericNames.size > 0 &&
      involvesGenericParam(field.type, genericNames) &&
      !(argType.kind === "UnitType" && isAmbiguousUnitExpr(arg))
    ) {
      return checkGenericPositionalArg(
        ctx,
        site,
        i,
        field.type,
        arg,
        genericNames,
        bindings,
      );
    }
    return reconcileOrdinaryPositionalArg(
      ctx,
      site,
      { index: i, declaredType: field.type, arg, rawArg: call.arguments[i] },
      genericNames,
      bindings,
    );
  });
  return { args: checkedArgs, bindings };
}

/** A positional argument's own site data - bundled to keep
 * `reconcileOrdinaryPositionalArg` under the params-count cap. `rawArg` is
 * the unanalyzed `Parser.Expression` at this position (for re-analysis under
 * a substituted expected type), separate from `arg`, its already-analyzed
 * `Semantics.Expression` form. */
interface PositionalArgSite {
  readonly index: number;
  readonly declaredType: Semantics.Type;
  readonly arg: Semantics.Expression;
  readonly rawArg: Parser.Expression | undefined;
}

/** The non-generic-unification path for a positional argument: substitute
 * any already-known bindings into the declared type, skip (contribute no
 * binding) if it's still genuinely abstract, else reconcile against it -
 * re-analyzing the raw argument first when doing so could change the
 * result (see the identical note on the named-field path). */
function reconcileOrdinaryPositionalArg(
  ctx: AnalysisContext,
  site: CallSiteDescription,
  argSite: PositionalArgSite,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): Semantics.Expression {
  const { index, declaredType, arg, rawArg } = argSite;
  const substitutedType =
    genericNames.size > 0
      ? substituteGenericType(declaredType, bindings)
      : declaredType;
  if (
    genericNames.size > 0 &&
    mentionsGenericParamAnywhere(substitutedType, genericNames)
  ) {
    return arg;
  }
  const isErrorRecoveryArg =
    getType(arg).kind === "UnitType" && isAmbiguousUnitExpr(arg);
  const recheckedArg =
    genericNames.size > 0 && rawArg !== undefined && !isErrorRecoveryArg
      ? checkExpression(ctx, rawArg, { kind: "HasType", type: substitutedType })
      : arg;
  const { expr, mismatch } = reconcileExpressionType(
    ctx,
    recheckedArg,
    substitutedType,
    arg.tokenId,
  );
  if (expr.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, expr, substitutedType);
  }
  if (mismatch) {
    emitError(
      ctx,
      {
        kind: "SemArgumentTypeMismatch",
        argIndex: index + 1,
        calleeKind: site.kindLabel,
        calleeName: site.name,
        expected: describeType(substitutedType),
        found: describeType(getType(expr)),
      },
      arg.tokenId,
    );
  }
  return expr;
}

/**
 * `Pair(3, 4)`-shaped construction for a plain tuple struct - the struct
 * counterpart to `analyzeEnumVariantCallConstruction`. `none()` when the
 * callee isn't a known tuple struct's name, or a function of that name
 * already resolves (`analyze()`'s own pass rejects that collision itself).
 */
function analyzeTupleStructCallConstruction(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  args: readonly Semantics.Expression[],
  expectedType: Semantics.Type | undefined,
): Option<{
  readonly callee: Semantics.PathExpression;
  readonly type: Semantics.Type;
  readonly args: Semantics.Expression[];
}> {
  if (call.callee.kind !== "PathExpression") return none();
  const { segments } = call.callee.path;
  if (segments.length !== 1) return none();
  const [rawStructName] = segments;
  if (rawStructName === undefined) return none();
  const structName = resolveSelfAwareName(ctx, rawStructName) ?? rawStructName;
  if (isSome(resolve(ctx, structName))) return none();
  const structDecl = lookupStruct(ctx, structName);
  if (structDecl === undefined) return none();
  const callee: Semantics.PathExpression = {
    ...call.callee,
    type: structDecl.type,
  };
  // Claim the call rather than falling through to `none()`, which would
  // otherwise surface a misleading "Cannot find name" for a real struct.
  if (structDecl.body.kind === "NamedFields") {
    emitError(
      ctx,
      { kind: "SemStructHasNamedFields", structName },
      call.tokenId,
    );
    return some({ callee, type: structDecl.type, args: [...args] });
  }
  if (structDecl.body.kind === "Unit") {
    // Unlike a unit enum variant, a unit struct has no construction syntax
    // yet at all - reject unconditionally rather than accepting `()`.
    emitError(
      ctx,
      { kind: "SemUnitStructCannotUseParens", structName },
      call.tokenId,
    );
    return some({ callee, type: structDecl.type, args: [...args] });
  }
  const {
    args: checkedArgs,
    typeArguments,
    expectedTypeConflicted,
  } = checkGenericPositionalConstruction(
    ctx,
    call,
    { kindLabel: "struct", name: structName },
    structDecl.body.fields,
    args,
    {
      params: structDecl.generics,
      defaults: structDecl.genericParamDefaults,
    },
    { declaredType: structDecl.type, expectedType },
  );
  const type = constructionResultType(
    expectedTypeConflicted,
    expectedType,
    structDecl.type,
    typeArguments,
  );
  recordDropWitnesses(ctx, call.tokenId, type);
  return some({ callee, type, args: checkedArgs });
}
