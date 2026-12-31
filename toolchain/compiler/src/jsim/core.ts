import { declarationsOf } from "../ownership/control-flow-graph.js";
import { methodOwnershipKey } from "../ownership/drop-placement.js";
import {
  defaultBodyWitnessArg,
  downcastPayload,
  jsimEnumPayloadVariant,
  jsimEnumUnitVariantConstruction,
  methodCallWitnessArgs,
  reserveWitnessParamName,
  resolvedMethodFreeFnName,
  resolvedWitnessParamName,
  specializedCalleeName,
  structDropFn,
  typeTagFor,
  witnessArguments,
  witnessRefName,
} from "./witnesses.js";
import {
  arrayElementNumericKind,
  hedgeTypeToNumericKind,
  isArrayIndexTarget,
  isMutableReferenceType,
  isRepeatablePlace,
  nonCopyFieldNames,
  peelReferences,
  readSharedBindingThroughMutRef,
  throughMutableReferenceCell,
} from "./types.js";
import {
  emitFunctionParams,
  parseFunctionSignature,
  signatureFields,
} from "./signatures.js";
import {
  bindLocalName,
  emittedNameForUse,
  popRenameFrame,
  pushRenameFrame,
  recordEmittedName,
  reserveLocalName,
  withFunctionCtx,
  redirectUses,
  emittedNameForBinding,
} from "./rename.js";
import {
  type DispatchedArm,
  type MatchScrutinee,
  type OrAlternativeResult,
  type PatternContinuation,
  bindPatternName,
  composeContinuations,
  declarePatternBinding,
  guardedBy,
  isSimpleBindingPattern,
  simpleBindingIdentity,
  simpleBindingMutable,
  topLevelPatternDispatch,
  truncateAtFirstUnconditionalArm,
  variantTagOf,
} from "./patterns.js";
import {
  findExpressionEndTokenId,
  findMatchingCloseBraceTokenId,
  findStatementEndTokenId,
  leftmostExpressionTokenId,
  resolveSpan,
} from "./parts/span.js";
import { toDocComment } from "./parts/doc-comment.js";
import {
  ARITHMETIC_OPERATOR_METHODS,
  ARITHMETIC_OPS,
  EQUALITY_OPERATORS,
  RELATIONAL_OPERATORS,
  compoundAssignMethodName,
  eitherOperandTraitDispatched,
  isTraitDispatchOperandType,
  orderingTagsFor,
  traitDispatchCall,
  unaryTraitDispatchCall,
} from "./operators.js";
import {
  ENUM_PAYLOAD_DISPOSABLE_FIELDS,
  fillMissingElseBranch,
  jsimArraySliceView,
  jsimBinaryExpression,
  jsimBranchHasResult,
  jsimEnumDataField,
  jsimEnumTagField,
  jsimField,
  jsimFieldAccess,
  jsimIntLiteral,
  makeSpread,
  tagComparison,
  variantTagCondition,
  withDefenseInDepthThrow,
  withRefutablePatternThrow,
} from "./nodes.js";
import {
  allConditionalDrops,
  branchAttributedDropDeclarations,
  destructuredPatternDropShadows,
  dropCheckStatements,
  dropFlagClearStatement,
  dropFlagDeclareStatement,
  trailingMoveClears,
  dropParamShadows,
  mismatchedReceiverCleanup,
  partialDropShadows,
  scopeDrops,
} from "./drops.js";
import type { JsimContext } from "./context.js";
import { hasCapability } from "../semantics/type-capabilities.js";
import type { MethodTarget, UnsizeCoercion } from "../semantics/facts.js";
import type { Declaration } from "../ownership/control-flow-graph.js";
import { type Option, isSome, mapSome, none, some } from "../option.js";
import { assert, assertNever } from "../assert.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/**
 * `let Wrapper::Only(x) = w;` - evaluates the initializer once into a
 * synthesized temp, then reuses `compilePatternInto` (built for match) to
 * destructure it, with an empty `rest` (nothing needs to happen "after" a
 * `let`). `isIrrefutablePattern` (the semantics check that accepted this
 * pattern) only checks its top-level shape, not nested sub-patterns, so a
 * real conditional can still occur here - see `withRefutablePatternThrow`.
 */
function lowerDestructuringLetStatement(
  ctx: JsimContext,
  statement: Semantics.LetStatement,
  scopeDropsForBlock: readonly Declaration[],
): JSIM.Statement[] {
  const value = mapSome(statement.initializer, (expr) =>
    parseExpression(ctx, expr),
  );
  assert(isSome(value), "A destructuring let must have an initializer");
  const tempName = reserveLocalName(ctx, "letDestructure");
  const tempDecl: JSIM.LetStatement = {
    kind: "LetStatement",
    name: tempName,
    mutable: false,
    value,
    docComment: none(),
    span: resolveSpan(
      ctx.tokens,
      statement.tokenId,
      findStatementEndTokenId(ctx.tokens, statement.tokenId),
    ),
    dispose: false,
  };
  const tempIdent: JSIM.Expression = {
    kind: "Identifier",
    value: tempName,
    type: none(),
  };
  // Assign-mode (see `compilePatternInto`'s own doc comment): a bound
  // name's `let` predeclares outside any conditional structure, so it's
  // still in scope for code after this statement even when
  // `withRefutablePatternThrow` below nests the actual assignment inside a
  // defensive `if`.
  const predecls: JSIM.LetStatement[] = [];
  const bindsMutRef =
    isSome(statement.initializer) &&
    isMutableReferenceType(statement.initializer.value.type);
  ctx.patternBindings.mutRef = bindsMutRef;
  const continuation = compilePatternInto(
    ctx,
    statement.pattern,
    bindsMutRef ? jsimFieldAccess(tempIdent, "v") : tempIdent,
    false,
    false,
    predecls,
  );
  ctx.patternBindings.mutRef = false;
  return [
    tempDecl,
    ...predecls,
    ...withRefutablePatternThrow(continuation([])),
    ...destructuredPatternDropShadows(
      ctx,
      statement.pattern,
      scopeDropsForBlock,
    ),
  ];
}

/**
 * Lowers one source statement to one-or-more JSIM statements: the statement
 * itself, plus any synthesized drop-flag machinery it triggers --
 * `let mut <flag> = true;` right after the declaration of a binding that
 * ends up conditionally dropped, and a `<flag> = false;` right after the
 * statement that actually performed the move making it conditional (see
 * `dropFlagDeclareStatement`/`dropFlagClearStatement`). Depends on
 * `parseStatement` for the lowering of `statement` itself.
 */
function lowerStatementWithDropFlags(
  ctx: JsimContext,
  statement: Semantics.Statement,
  scopeDropsForBlock: readonly Declaration[],
): JSIM.Statement[] {
  const lowered = parseStatement(ctx, statement, scopeDropsForBlock);
  if (
    statement.kind === "LetStatement" &&
    !isSimpleBindingPattern(statement.pattern)
  ) {
    // A destructuring `let` - conditional-drop/drop-flag integration for
    // individual destructured bindings is a known gap (see
    // `lowerDestructuringLetStatement`), so there's nothing to layer on
    // top of the statements it already produced.
    return lowered;
  }
  const result: JSIM.Statement[] = [...lowered];
  const first = lowered[0];

  if (statement.kind === "LetStatement" && first?.kind === "LetStatement") {
    const conditional = allConditionalDrops(ctx).find(
      (c) =>
        c.declaration.id === simpleBindingIdentity(statement.pattern).tokenId,
    );
    if (conditional !== undefined) {
      result.push(
        dropFlagDeclareStatement(ctx, conditional.declaration, first.span),
      );
    }
  }

  for (const conditional of allConditionalDrops(ctx)) {
    if (conditional.moveStatementTokenId === statement.tokenId) {
      result.push(dropFlagClearStatement(ctx, conditional.declaration));
    }
  }

  return result;
}

/** Lowers a statement list, threading drop-flag synthesis through `lowerStatementWithDropFlags`. */
function lowerStatementsWithDropFlags(
  ctx: JsimContext,
  statements: readonly Semantics.Statement[],
  scopeDropsForBlock: readonly Declaration[],
): JSIM.Statement[] {
  return statements.flatMap((stmt) =>
    lowerStatementWithDropFlags(ctx, stmt, scopeDropsForBlock),
  );
}

function parseCallee(
  ctx: JsimContext,
  call: Semantics.CallExpression,
): JSIM.Expression {
  const specialized = specializedCalleeName(ctx, call.tokenId);
  return isSome(specialized)
    ? { kind: "PathExpression", path: [specialized.value] }
    : parseExpression(ctx, call.callee);
}

export function parseFunction(
  ctx: JsimContext,
  fn: Semantics.FunctionDef,
  ownershipKey: string = fn.signature.name.text,
): JSIM.FunctionDef {
  return withFunctionCtx(ctx, ownershipKey, () => {
    const emittedParams = emitFunctionParams(ctx, fn.signature.params);
    return parseFunctionBody(ctx, fn, emittedParams);
  });
}

/** A destructuring parameter's real JS parameter is a synthesized plain
 * name (see `parseFunction`); builds the statements that destructure it,
 * mirroring `lowerDestructuringLetStatement`. A simple param contributes
 * nothing here. */
function destructureFunctionParams(
  ctx: JsimContext,
  emittedParams: ReadonlyArray<{
    param: Semantics.Param;
    emittedName: string;
  }>,
): JSIM.Statement[] {
  return emittedParams.flatMap(({ param, emittedName }) => {
    if (isSimpleBindingPattern(param.pattern)) return [];
    const paramIdent: JSIM.Expression = {
      kind: "Identifier",
      value: emittedName,
      type: none(),
    };
    const predecls: JSIM.LetStatement[] = [];
    const continuation = compilePatternInto(
      ctx,
      param.pattern,
      paramIdent,
      false,
      false,
      predecls,
    );
    return [...predecls, ...withRefutablePatternThrow(continuation([]))];
  });
}

function parseFunctionBody(
  ctx: JsimContext,
  fn: Semantics.FunctionDef,
  emittedParams: ReadonlyArray<{
    param: Semantics.Param;
    emittedName: string;
  }>,
): JSIM.FunctionDef {
  const { scope, params, declaredReturnType, returnType } = signatureFields(
    fn.signature,
    emittedParams,
  );
  // Reserved before the body lowers, so a colliding body-local (e.g.
  // `let _witness_T_Draw = 5;`) is the one that gets alpha-renamed. Every
  // dispatch/forwarding reference resolves through `resolvedWitnessParamName`,
  // never the raw `wp.name` string.
  const witnessParams: readonly JSIM.FunctionParam[] = (
    ctx.facts.witnessParams.get(fn.tokenId) ?? []
  ).map((wp) => ({
    kind: "FunctionParam",
    name: reserveWitnessParamName(ctx, wp.name),
    type: none(),
    synthetic: true,
  }));
  const block = fn.body;
  const innerDoc = toDocComment(block.innerAttributes);
  const outerDoc = toDocComment(fn.signature.attributes);
  const docComment = isSome(innerDoc) ? innerDoc : outerDoc;

  // Param shadows must be computed (and their `bindLocalName` side effects
  // applied) before the body is lowered, so a use inside the
  // body resolves references to the shadow, not the original parameter.
  const rootDrops = scopeDrops(ctx, block.tokenId);
  const paramDestructures = destructureFunctionParams(ctx, emittedParams);
  const paramShadows = dropParamShadows(ctx, emittedParams, rootDrops);
  const statements: JSIM.Statement[] = [
    ...paramDestructures,
    ...paramShadows,
    ...lowerStatementsWithDropFlags(ctx, block.statements, rootDrops),
  ];
  // The guard-check must run before any `return` the trailing expression
  // produces, or it would be dead code -- but after everything else, so it
  // sees whichever branch actually ran. A declared return type turns the
  // trailing expression into a real `return` (via jsimTailStatements), so
  // the guard goes immediately before it; otherwise the trailing expression
  // is just evaluated in place and the guard can safely follow it.
  if (isSome(block.trailingExpression)) {
    const trailing = block.trailingExpression.value;
    if (isSome(declaredReturnType)) {
      statements.push(
        ...dropCheckStatements(ctx, block.tokenId),
        ...jsimTailStatements(ctx, trailing),
      );
    } else {
      statements.push(
        parseExpression(ctx, trailing),
        ...dropCheckStatements(ctx, block.tokenId),
      );
    }
  } else {
    statements.push(...dropCheckStatements(ctx, block.tokenId));
  }

  return {
    kind: "Function",
    scope,
    name: fn.signature.name.text,
    params: [...params, ...witnessParams],
    returnType,
    span: resolveSpan(
      ctx.tokens,
      fn.tokenId,
      findMatchingCloseBraceTokenId(ctx.tokens, block.tokenId),
    ),
    body: statements,
    docComment,
  };
}

/**
 * `scopeDrops` is the enclosing block's own scope-end drop list, passed
 * in by the caller (rather than looked up here) because `parseStatement`
 * itself doesn't know which `Semantics.Block` it's being lowered for;
 * only the block-lowering call sites (`parseFunctionBody`,
 * `jsimBlockStatement`, `jsimBranchBody`) do.
 */
// eslint-disable-next-line complexity -- Routing function
export function parseStatement(
  ctx: JsimContext,
  statement: Semantics.Statement,
  scopeDrops: readonly Declaration[] = [],
): JSIM.Statement[] {
  switch (statement.kind) {
    case "LetStatement": {
      if (!isSimpleBindingPattern(statement.pattern)) {
        return lowerDestructuringLetStatement(ctx, statement, scopeDrops);
      }
      // Evaluate the initializer BEFORE binding the name so that
      // `let x = x + 1` resolves the RHS `x` to the *outer* binding.
      const value = mapSome(statement.initializer, (expr) =>
        readSharedBindingThroughMutRef(
          statement.pattern,
          expr,
          parseExpression(ctx, expr),
        ),
      );
      const identity = simpleBindingIdentity(statement.pattern);
      const mutable = simpleBindingMutable(statement.pattern);
      const name = bindLocalName(ctx, identity.text);
      recordEmittedName(ctx, identity.tokenId, name);
      const dispose =
        !mutable && scopeDrops.some((d) => d.id === identity.tokenId);
      return [
        {
          kind: "LetStatement",
          name,
          mutable,
          value,
          docComment: toDocComment(statement.attributes),
          span: resolveSpan(
            ctx.tokens,
            statement.tokenId,
            findStatementEndTokenId(ctx.tokens, statement.tokenId),
          ),
          dispose,
        },
        ...partialDropShadows(ctx, identity, name),
      ];
    }
    case "ExpressionStatement":
      if (statement.expression.kind === "Block") {
        return [jsimBlockStatement(ctx, statement.expression)];
      }
      if (statement.expression.kind === "IfExpression") {
        return jsimIfExpressionAsStatement(ctx, statement.expression);
      }
      if (
        statement.expression.kind === "AssignExpression" ||
        statement.expression.kind === "CompoundAssignExpression"
      ) {
        return [parseAssignStatement(ctx, statement.expression)];
      }
      return [parseExpression(ctx, statement.expression)];
    case "Function":
      return [
        parseFunction(ctx, statement, methodOwnershipKey(statement.tokenId)),
      ];
    case "FunctionSignature":
      return [parseFunctionSignature(ctx, statement)];
    case "Struct":
      // Struct declarations are type-only - no JS runtime representation.
      return [{ kind: "BlockStatement", body: [] }];
    case "Enum":
      // A local enum's own declaration is still type-only, same as a
      // struct's - `.d.ts` generation only ever walks top-level
      // `program.items`, so a block-scoped enum has no `.d.ts`-visible
      // consequence regardless. Construction (`Local::Variant`) and match
      // against it both lower independently of this declaration, driven
      // entirely by the Semantics AST's own type info.
      return [{ kind: "BlockStatement", body: [] }];
    case "Const":
      // Same erasure as a top-level const (see `parseItem`) - every
      // reference already lowered to a literal at analysis time.
      return [{ kind: "BlockStatement", body: [] }];
    case "Trait":
    case "Impl":
      // Same erasure as a top-level trait/impl (see `parseItem`) - no
      // semantic content exists to lower yet.
      return [{ kind: "BlockStatement", body: [] }];
    case "Static":
      // The parser rejects `static` in block position (see
      // `parser/statement.ts`'s local item dispatch) - a local static's
      // initializer could otherwise capture an enclosing call's local
      // state despite only ever running once. This case can't be reached
      // by a real parse.
      throw new Error(
        "a Static statement reached JSIM lowering, which should be structurally impossible",
      );
    default:
      assertNever(
        statement,
        `JSIM lowering for "${JSON.stringify(statement)}" is not yet implemented`,
      );
  }
}

function jsimBlockStatement(
  ctx: JsimContext,
  block: Semantics.Block,
): JSIM.Statement {
  if (isSome(block.trailingExpression)) return jsimBlockExpression(ctx, block);
  pushRenameFrame(ctx);
  try {
    const drops = scopeDrops(ctx, block.tokenId);
    const body = [
      ...lowerStatementsWithDropFlags(ctx, block.statements, drops),
      ...dropCheckStatements(ctx, block.tokenId),
    ];
    return { kind: "BlockStatement", body };
  } finally {
    popRenameFrame(ctx);
  }
}

function jsimIfExpressionAsStatement(
  ctx: JsimContext,
  ifExpr: Semantics.IfExpression,
): JSIM.Statement[] {
  const hasResult =
    jsimBranchHasResult(ifExpr.thenBranch) ||
    (isSome(ifExpr.elseBranch) && jsimBranchHasResult(ifExpr.elseBranch.value));
  if (hasResult) return [jsimIfExpression(ctx, ifExpr)];
  return jsimIfStatement(ctx, ifExpr);
}

export function parseExpression(
  ctx: JsimContext,
  expression: Semantics.Expression,
): JSIM.Expression {
  const coercion = ctx.facts.unsizeCoercions.get(expression.tokenId);
  if (coercion !== undefined) {
    return jsimUnsizeBox(ctx, expression, coercion);
  }
  return parseExpressionDispatch(ctx, expression);
}

/** Wraps a concrete value being unsize-coerced to `dyn Trait` as
 * `{ value, witness }` (see `SemanticFacts.unsizeCoercions`). Borrowedness
 * comes from `expression.type` (already rewritten to the `dyn` target - a
 * `ReferenceType` iff the source was too, per `refnessSatisfiesDynTarget`),
 * not `expression.kind`: a `&mut T` param/local passed straight through is a
 * borrow too, even though it's a bare `PathExpression`, not a fresh
 * `&mut x`. See `dynBoxPlace` for how each case's place is built.
 * `sourceType` is restored on an owned (by-value) wrapped node for
 * struct/enum lowering (drop glue, the tagged-object shape). */
function jsimUnsizeBox(
  ctx: JsimContext,
  expression: Semantics.Expression,
  coercion: UnsizeCoercion,
): JSIM.Expression {
  const witness: JSIM.Expression = {
    kind: "Identifier",
    value: witnessRefName(ctx, coercion.witness),
    type: none(),
  };
  const isBorrow = expression.type.kind === "ReferenceType";
  const mutableCell = isBorrow && expression.type.mutable;
  const place = dynBoxPlace(ctx, expression, isBorrow, coercion.sourceType);
  return {
    kind: "DynBoxExpression",
    place,
    witness,
    mutableCell,
    owned: !isBorrow,
  };
}

/** The `dyn` box's own place: a syntactic `&x`/`&mut x` unwraps to its
 * operand directly; an already reference-typed expression lowers normally
 * and hops through its own `.v` cell if mutable (a shared reference stays
 * transparent, matching how any other read through one already does); a
 * by-value source lowers with `sourceType` restored. */
function dynBoxPlace(
  ctx: JsimContext,
  expression: Semantics.Expression,
  isBorrow: boolean,
  sourceType: Semantics.Type,
): JSIM.Expression {
  if (!isBorrow) {
    return parseExpressionDispatch(ctx, { ...expression, type: sourceType });
  }
  if (expression.kind === "ReferenceExpression") {
    return parseExpression(ctx, expression.operand);
  }
  // `parseExpressionDispatch`, not `parseExpression` - `expression` is still
  // registered in `ctx.facts.unsizeCoercions` under its own tokenId, so routing it
  // back through `parseExpression`'s coercion intercept would re-enter
  // `jsimUnsizeBox` on the same node and recurse forever.
  const lowered = parseExpressionDispatch(ctx, expression);
  // The expression's type is already the `dyn` target, so the cell test
  // cannot go through `isMutableReferenceTyped`: a coercion source is never
  // itself a `dyn`, so a mutable reference here is a real cell.
  return expression.type.kind === "ReferenceType" && expression.type.mutable
    ? { kind: "FieldAccessExpression", object: lowered, field: "v" }
    : lowered;
}

// eslint-disable-next-line complexity -- This is a routing function
function parseExpressionDispatch(
  ctx: JsimContext,
  expression: Semantics.Expression,
): JSIM.Expression {
  switch (expression.kind) {
    case "StringLiteral":
      return { kind: "StringLiteral", value: expression.value };
    case "IntLiteral":
      return jsimIntLiteral(expression);
    case "FloatLiteral":
      return { kind: "NumberLiteral", value: expression.value };
    case "BoolLiteral":
      return { kind: "BooleanLiteral", value: expression.value };
    case "CharLiteral":
      return { kind: "StringLiteral", value: expression.value };
    case "PathExpression":
      if (
        expression.path.segments.length === 2 &&
        expression.type.kind === "EnumType"
      ) {
        return jsimEnumUnitVariantConstruction(expression.path.segments);
      }
      if (expression.path.segments.length === 1 && !expression.path.absolute) {
        const value = expression.path.segments[0];
        assert(value !== undefined, "Unexpected undefined segment");
        return {
          kind: "Identifier",
          value: emittedNameForUse(ctx, expression.tokenId, value),
          type: none(),
        };
      }
      return { kind: "PathExpression", path: expression.path.segments };
    case "CallExpression":
      if (
        expression.type.kind === "EnumType" &&
        expression.callee.kind === "PathExpression" &&
        expression.callee.path.segments.length === 2
      ) {
        return jsimEnumTupleVariantConstruction(
          ctx,
          expression.callee.path.segments,
          expression.arguments,
        );
      }
      // A tuple struct constructor call - checked on the *callee's* type,
      // not the call's result type, so `fn makePoint() -> Point` (a
      // FunctionType callee) isn't misread as construction.
      if (
        expression.callee.kind === "PathExpression" &&
        expression.callee.type.kind === "StructType"
      ) {
        return jsimTupleStructConstruction(
          ctx,
          expression.arguments,
          expression.type,
          expression.tokenId,
        );
      }
      return {
        kind: "CallExpression",
        callee: parseCallee(ctx, expression),
        arguments: [
          ...expression.arguments.map((arg) => parseExpression(ctx, arg)),
          ...witnessArguments(ctx, expression.tokenId),
        ],
      };
    case "ReferenceExpression":
      // A shared borrow is transparent in JS - emit the operand directly. A
      // `&mut` borrow needs the getter/setter cell.
      return expression.mutable
        ? parseMutableReferenceExpression(ctx, expression)
        : parseExpression(ctx, expression.operand);
    case "DereferenceExpression":
      // A shared borrow's referent reads transparently; a `&mut` borrow
      // reads through the cell's `.v` accessor.
      return throughMutableReferenceCell(
        parseExpression(ctx, expression.operand),
        expression.operand,
      );
    case "BinaryExpression":
      return parseBinaryExpression(ctx, expression);
    case "UnaryExpression":
      return parseUnaryExpression(ctx, expression);
    case "AssignExpression":
      return parseAssignExpression(ctx, expression);
    case "CompoundAssignExpression":
      return parseCompoundAssignExpression(ctx, expression);
    case "FieldAccessExpression":
      return parseFieldAccessExpression(ctx, expression);
    case "MethodCallExpression":
      return jsimMethodCallExpression(ctx, expression);
    case "IndexExpression":
      return jsimIndexExpression(ctx, expression);
    case "TupleExpression":
      return jsimTupleExpression(ctx, expression);
    case "ArrayExpression":
      return jsimArrayExpression(ctx, expression);
    case "ArrayRepeatExpression":
      return jsimArrayRepeatExpression(ctx, expression);
    case "RangeExpression":
      return jsimRangeExpression(ctx, expression);
    case "StructExpression":
      return jsimStructExpression(ctx, expression);
    case "IfExpression":
      return jsimIfExpression(ctx, expression);
    case "LetExpression":
      // Only ever consumed as an IfExpression's own condition, handled by
      // jsimIfStatement before reaching here - impossible otherwise.
      throw new Error(
        "a LetExpression reached generic JSIM expression lowering outside an if condition, which should be structurally impossible",
      );
    case "MatchExpression":
      return jsimMatchExpression(ctx, expression);
    case "Block":
      return jsimBlockExpression(ctx, expression);

    default:
      assertNever(
        expression,
        `JSIM codegen for "${JSON.stringify(expression)}" is not yet implemented`,
      );
  }
}

/** The receiver, lowered as the free function's first argument. A `&mut self`
 * method needs an accessor cell so writes to `self` reach the caller's
 * binding - unless the receiver is already a `&mut` reference, in which case
 * it is that cell already. `&self` erases and by-value `self` is passed
 * (and moved) directly. */
function selfArgument(
  ctx: JsimContext,
  call: Semantics.MethodCallExpression,
): JSIM.Expression {
  const receiver = parseExpression(ctx, call.receiver);
  const wantsMutCell =
    isSome(call.receiverKind) &&
    call.receiverKind.value.byRef &&
    call.receiverKind.value.mutable &&
    call.receiver.type.kind !== "ReferenceType";
  return wantsMutCell
    ? { kind: "RefCellExpression", place: receiver }
    : receiver;
}

function jsimMethodCallExpression(
  ctx: JsimContext,
  methodCallExpression: Semantics.MethodCallExpression,
): JSIM.Expression {
  const loweredArgs = methodCallExpression.arguments.map((arg) =>
    parseExpression(ctx, arg),
  );
  const target = ctx.facts.methodTargets.get(
    methodCallExpression.method.tokenId,
  );
  if (target?.kind === "free") {
    return {
      kind: "CallExpression",
      callee: {
        kind: "Identifier",
        value: resolvedMethodFreeFnName(ctx, target),
        type: none(),
      },
      arguments: [
        selfArgument(ctx, methodCallExpression),
        ...loweredArgs,
        ...defaultBodyWitnessArg(ctx, target),
        ...methodCallWitnessArgs(ctx, methodCallExpression.method.tokenId),
      ],
    };
  }
  if (target?.kind === "witness") {
    return {
      kind: "MethodCallExpression",
      receiver: {
        kind: "Identifier",
        value: resolvedWitnessParamName(ctx, target.witnessName),
        type: none(),
      },
      method: target.methodName,
      arguments: [
        selfArgument(ctx, methodCallExpression),
        ...loweredArgs,
        ...methodCallWitnessArgs(ctx, methodCallExpression.method.tokenId),
      ],
    };
  }
  if (target?.kind === "dyn") {
    return jsimDynDispatch(ctx, methodCallExpression, target, loweredArgs);
  }
  if (target?.kind === "downcast") {
    return jsimDowncast(ctx, methodCallExpression, target);
  }
  // No resolved target - keep the plain JS method call.
  return {
    kind: "MethodCallExpression",
    receiver: parseExpression(ctx, methodCallExpression.receiver),
    method: methodCallExpression.method.text,
    arguments: loweredArgs,
  };
}

/** `d.witness.m(d.value, ...args)` for a `dyn Trait` method call, wrapped as a
 * fresh `dyn` box (reusing `d.witness`) when the method returns `Self`. A
 * side-effect-free place receiver is emitted twice; anything computed is
 * bound once in an IIFE so it runs once. */
function jsimDynDispatch(
  ctx: JsimContext,
  call: Semantics.MethodCallExpression,
  target: Extract<MethodTarget, { kind: "dyn" }>,
  loweredArgs: readonly JSIM.Expression[],
): JSIM.Expression {
  // `d.value` is the raw concrete value; a `&mut self` method body reads it
  // through a `.v` cell (see L1), so wrap it in one whose setter writes back
  // through the box.
  const wantsMutCell =
    isSome(call.receiverKind) &&
    call.receiverKind.value.byRef &&
    call.receiverKind.value.mutable;
  const dispatch = (box: JSIM.Expression): JSIM.Expression => {
    const selfArg: JSIM.Expression = wantsMutCell
      ? { kind: "RefCellExpression", place: jsimField(box, "value") }
      : jsimField(box, "value");
    const inner: JSIM.Expression = {
      kind: "MethodCallExpression",
      receiver: jsimField(box, "witness"),
      method: target.methodName,
      arguments: [
        selfArg,
        ...loweredArgs,
        ...methodCallWitnessArgs(ctx, call.method.tokenId),
      ],
    };
    return target.returnsSelf
      ? {
          kind: "DynBoxExpression",
          place: inner,
          witness: jsimField(box, "witness"),
          mutableCell: false,
          // The call's own result type is already the receiver's byval
          // `DynType` regardless of whether the method returns `Self`,
          // `&Self`, or `&mut Self` (`analyzeMethodCallExpression` doesn't
          // distinguish them either) - `owned` has to agree with that type,
          // or a bound result crashes with no `[Symbol.dispose]` to call.
          owned: true,
        }
      : inner;
  };
  if (isRepeatablePlace(call.receiver)) {
    return dispatch(parseExpression(ctx, call.receiver));
  }
  const recvName = reserveLocalName(ctx, "dynRecv");
  return {
    kind: "CallExpression",
    callee: {
      kind: "ArrowFunctionExpression",
      params: [recvName],
      body: [
        {
          kind: "ReturnStatement",
          value: some(
            dispatch({ kind: "Identifier", value: recvName, type: none() }),
          ),
        },
      ],
    },
    arguments: [parseExpression(ctx, call.receiver)],
  };
}

function jsimDowncast(
  ctx: JsimContext,
  call: Semantics.MethodCallExpression,
  target: Extract<MethodTarget, { kind: "downcast" }>,
): JSIM.Expression {
  const recvName = reserveLocalName(ctx, "dynRecv");
  const box: JSIM.Expression = {
    kind: "Identifier",
    value: recvName,
    type: none(),
  };
  const tagField = ctx.facts.downcastTagFields.get(target.traitId);
  assert(tagField !== undefined, "downcast on a trait with no tag field");
  const tagMatches = jsimBinaryExpression(
    ctx,
    "Eq",
    jsimField(jsimField(box, "witness"), tagField),
    { kind: "StringLiteral", value: typeTagFor(ctx, target.targetTypeId) },
    call.tokenId,
  );
  return {
    kind: "CallExpression",
    callee: {
      kind: "ArrowFunctionExpression",
      params: [recvName],
      body: [
        {
          kind: "IfStatement",
          condition: tagMatches,
          thenBranch: [
            {
              kind: "ReturnStatement",
              value: some(
                jsimEnumPayloadVariant(
                  ["Option", "Some"],
                  [downcastPayload(box, target.form)],
                  target.form === "owned",
                ),
              ),
            },
          ],
          elseBranch: some([
            ...mismatchedReceiverCleanup(recvName, target.form),
            {
              kind: "ReturnStatement",
              value: some(jsimEnumUnitVariantConstruction(["Option", "None"])),
            },
          ]),
        },
      ],
    },
    arguments: [parseExpression(ctx, call.receiver)],
  };
}

function jsimBlockExpression(
  ctx: JsimContext,
  block: Semantics.Block,
): JSIM.Expression {
  return {
    kind: "CallExpression",
    callee: {
      kind: "ArrowFunctionExpression",
      params: [],
      body: jsimBranchBody(ctx, block),
    },
    arguments: [],
  };
}

function jsimBranchBody(
  ctx: JsimContext,
  block: Semantics.Block,
): JSIM.Statement[] {
  pushRenameFrame(ctx);
  try {
    const drops = scopeDrops(ctx, block.tokenId);
    const stmts: JSIM.Statement[] = [
      ...lowerStatementsWithDropFlags(ctx, block.statements, drops),
      ...dropCheckStatements(ctx, block.tokenId),
    ];
    if (isSome(block.trailingExpression)) {
      stmts.push(...trailingMoveClears(ctx, block.trailingExpression.value), {
        kind: "ReturnStatement",
        value: some(parseExpression(ctx, block.trailingExpression.value)),
      });
    }
    return stmts;
  } finally {
    popRenameFrame(ctx);
  }
}

function jsimBranchElse(
  ctx: JsimContext,
  branch: Semantics.IfExpression | Semantics.Block,
): JSIM.Statement[] {
  if (branch.kind === "IfExpression") return jsimIfStatement(ctx, branch);
  return jsimBranchBody(ctx, branch);
}

function jsimIfStatement(
  ctx: JsimContext,
  ifExpr: Semantics.IfExpression,
): JSIM.Statement[] {
  if (ifExpr.condition.kind === "LetExpression") {
    return jsimIfLetStatement(ctx, ifExpr, ifExpr.condition);
  }
  const condition = parseExpression(ctx, ifExpr.condition);
  const thenBranch = [
    ...branchAttributedDropDeclarations(ctx, ifExpr.tokenId, "then"),
    ...jsimBranchBody(ctx, ifExpr.thenBranch),
  ];
  return [
    {
      kind: "IfStatement",
      condition,
      thenBranch,
      elseBranch: jsimElseBranch(ctx, ifExpr),
    },
  ];
}

/** The `else` branch's own statements (shadows + lowered else-body), shared
 * by the plain-`if` and `if let` lowering paths. `none()` only when there's
 * truly nothing to carry - no source `else` and no attributed shadows. */
function jsimElseBranch(
  ctx: JsimContext,
  ifExpr: Semantics.IfExpression,
): Option<JSIM.Statement[]> {
  const elseShadows = branchAttributedDropDeclarations(
    ctx,
    ifExpr.tokenId,
    "else",
  );

  if (isSome(ifExpr.elseBranch)) {
    return some([
      ...elseShadows,
      ...jsimBranchElse(ctx, ifExpr.elseBranch.value),
    ]);
  }

  return elseShadows.length > 0 ? some(elseShadows) : none();
}

/** The pattern test and bindings of an `if let` around its then-branch, in a
 * rename frame of their own: the bindings must be registered before the
 * branch that reads them is lowered, and must not be visible to the else. */
function jsimIfLetThenBranch(
  ctx: JsimContext,
  ifExpr: Semantics.IfExpression,
  pattern: Semantics.Pattern,
  scrutinee: MatchScrutinee,
): readonly JSIM.Statement[] {
  pushRenameFrame(ctx);
  try {
    ctx.patternBindings.mutRef = scrutinee.bindsMutRef;
    const continuation = compilePatternInto(
      ctx,
      pattern,
      scrutinee.expr,
      false,
    );
    ctx.patternBindings.mutRef = false;
    const thenBranch = [
      ...branchAttributedDropDeclarations(ctx, ifExpr.tokenId, "then"),
      ...jsimBranchBody(ctx, ifExpr.thenBranch),
    ];
    // `thenBranch` is user code, wrapped in its own block before entering
    // the continuation - `fillMissingElseBranch` fills any elseless
    // `IfStatement` it finds, and only pattern-generated guard `IfStatement`s
    // may lack an else at this point. Splicing `thenBranch` in flat would let
    // that same recursive fill reach into a user-written `if` with no else
    // and wrongly attach this `if let`'s own else-branch to it.
    return continuation([{ kind: "BlockStatement", body: thenBranch }]);
  } finally {
    popRenameFrame(ctx);
  }
}

/**
 * The scrutinee is evaluated once into a synthesized temp - re-emitting it
 * at every condition/destructure site would re-run a side-effecting
 * scrutinee multiple times. `compilePatternInto` nests conditions/bindings
 * around `thenBranch`'s statements; every mismatch falls through to the
 * real `else`-branch via `fillMissingElseBranch` - unlike match/`let`,
 * `if let` has one arm and a real `else` to fall back to.
 *
 * An unconditional pattern (e.g. a bare binding) leaves nothing to test,
 * so this falls back to a literal `true` condition - rare, but still a
 * valid `if` shape.
 */
function jsimIfLetStatement(
  ctx: JsimContext,
  ifExpr: Semantics.IfExpression,
  letExpr: Semantics.LetExpression,
): JSIM.Statement[] {
  pushRenameFrame(ctx);
  try {
    const scrutineeValue = parseExpression(ctx, letExpr.scrutinee);
    const scrutineeName = reserveLocalName(ctx, "ifLetScrutinee");
    const scrutineeDecl: JSIM.LetStatement = {
      kind: "LetStatement",
      name: scrutineeName,
      mutable: false,
      value: some(scrutineeValue),
      docComment: none(),
      span: resolveSpan(ctx.tokens, letExpr.tokenId, letExpr.tokenId),
      dispose: false,
    };
    const scrutineeIdent: JSIM.Expression = {
      kind: "Identifier",
      value: scrutineeName,
      type: none(),
    };

    const compiled = jsimIfLetThenBranch(
      ctx,
      ifExpr,
      letExpr.pattern,
      matchScrutineeOf(scrutineeIdent, letExpr.scrutinee.type),
    );

    const elseBranch = jsimElseBranch(ctx, ifExpr);
    const withElse = fillMissingElseBranch(
      compiled,
      isSome(elseBranch) ? elseBranch.value : [],
    );

    const first = withElse[0];
    if (withElse.length === 1 && first?.kind === "IfStatement") {
      return [scrutineeDecl, first];
    }
    return [
      scrutineeDecl,
      {
        kind: "IfStatement",
        condition: { kind: "BooleanLiteral", value: true },
        thenBranch: withElse,
        elseBranch: none(),
      },
    ];
  } finally {
    popRenameFrame(ctx);
  }
}

/**
 * Lowers a function's own trailing expression into tail-position statements
 * ending in `return`, used only when the function has a declared non-unit
 * return type. `IfExpression` and `Block` reuse the existing leaf-return
 * lowering (`jsimIfStatement` / `jsimBranchBody`) spliced directly into the
 * function body - no IIFE. Anything else becomes a single `ReturnStatement`.
 *
 * Scoped to exactly one level: a branch/block nested *inside* the function's
 * own trailing `Block`/`IfExpression` still goes through the general
 * IIFE-wrapping `parseExpression` path (e.g. a bare block whose own trailing
 * expression is itself an `if`). Deliberately not chased further - this is
 * an obscure, non-idiomatic construct.
 */
function jsimTailStatements(
  ctx: JsimContext,
  expr: Semantics.Expression,
): JSIM.Statement[] {
  if (expr.kind === "IfExpression") return jsimIfStatement(ctx, expr);
  if (expr.kind === "Block") return jsimBranchBody(ctx, expr);
  return [{ kind: "ReturnStatement", value: some(parseExpression(ctx, expr)) }];
}

function jsimIndexExpression(
  ctx: JsimContext,
  indexExpression: Semantics.IndexExpression,
): JSIM.Expression {
  const object = parseExpression(ctx, indexExpression.object);
  // Indexing reaches through a borrow automatically (spec 0005), mirroring
  // field access.
  return {
    kind: "IndexExpression",
    object: throughMutableReferenceCell(object, indexExpression.object),
    index: parseExpression(ctx, indexExpression.index),
    isArrayIndex: isArrayIndexTarget(indexExpression.object.type),
  };
}

function jsimTupleExpression(
  ctx: JsimContext,
  tupleExpression: Semantics.TupleExpression,
): JSIM.Expression {
  return {
    kind: "TupleExpression",
    elements: tupleExpression.elements.map((elem) =>
      parseExpression(ctx, elem),
    ),
  };
}

/**
 * A successfully-analyzed `ArrayExpression`'s own `type` is always
 * `ArrayType` - an otherwise-rejected element type (e.g. a mismatched or
 * unresolved one) is a compile error, so `driver.compile()` never reaches
 * JSIM lowering for it. A non-Copy element type is not itself rejected -
 * `[T; N]` is always move-only regardless of `T`, and a non-Copy element
 * disposes via the recursive array-disposal helper
 * (`codegen/generator.ts`'s `ARRAY_DISPOSE_HELPER`).
 */
function jsimArrayExpression(
  ctx: JsimContext,
  arrayExpression: Semantics.ArrayExpression,
): JSIM.Expression {
  assert(
    arrayExpression.type.kind === "ArrayType",
    `Expected an ArrayExpression to resolve to ArrayType, got "${arrayExpression.type.kind}"`,
  );
  return {
    kind: "ArrayExpression",
    elements: arrayExpression.elements.map((elem) =>
      parseExpression(ctx, elem),
    ),
    numericKind: arrayElementNumericKind(arrayExpression.type.elementType),
  };
}

function jsimArrayRepeatExpression(
  ctx: JsimContext,
  repeatExpression: Semantics.ArrayRepeatExpression,
): JSIM.Expression {
  assert(
    repeatExpression.type.kind === "ArrayType",
    `Expected an ArrayRepeatExpression to resolve to ArrayType, got "${repeatExpression.type.kind}"`,
  );
  return {
    kind: "ArrayRepeatExpression",
    value: parseExpression(ctx, repeatExpression.value),
    count: repeatExpression.count,
    numericKind: arrayElementNumericKind(repeatExpression.type.elementType),
  };
}

function jsimRangeExpression(
  ctx: JsimContext,
  rangeExpression: Semantics.RangeExpression,
): JSIM.Expression {
  return {
    kind: "RangeExpression",
    start: mapSome(rangeExpression.start, (expr) => parseExpression(ctx, expr)),
    end: mapSome(rangeExpression.end, (expr) => parseExpression(ctx, expr)),
    inclusive: rangeExpression.inclusive,
  };
}

function jsimStructExpression(
  ctx: JsimContext,
  { base, fields, path, type, tokenId }: Semantics.StructExpression,
): JSIM.Expression {
  const spreads = [base]
    .filter(isSome)
    .map((b) => parseExpression(ctx, b.value))
    .map(makeSpread);
  const ownFields = [...spreads, ...fields.map((f) => makeStructField(ctx, f))];
  const disposableFields = nonCopyFieldNames(fields);
  if (path.segments.length === 2 && type.kind === "EnumType") {
    const variantName = path.segments[1];
    assert(variantName !== undefined, "Unexpected undefined segment");
    return {
      kind: "StructExpression",
      fields: [
        jsimEnumTagField(variantName),
        jsimEnumDataField({
          kind: "StructExpression",
          fields: ownFields,
          disposableFields,
          dropFn: none(),
        }),
      ],
      disposableFields: ENUM_PAYLOAD_DISPOSABLE_FIELDS,
      dropFn: none(),
    };
  }
  return {
    kind: "StructExpression",
    fields: ownFields,
    disposableFields,
    dropFn: structDropFn(ctx, type, tokenId),
  };
}

function jsimEnumTupleVariantConstruction(
  ctx: JsimContext,
  segments: readonly string[],
  args: readonly Semantics.Expression[],
): JSIM.Expression {
  return jsimEnumPayloadVariant(
    segments,
    args.map((arg) => parseExpression(ctx, arg)),
    args.some((arg) => arg.type.kind !== "ReferenceType"),
  );
}

/** `Pair(3, 4)` lowers to `{"0": 3, "1": 4, [Symbol.dispose]() {}}` - the
 * numeric-string keys are what `TupleStructPattern` reads back via
 * `dataExpr[i]`, reusing the same `StructExpression` codegen. */
function jsimTupleStructConstruction(
  ctx: JsimContext,
  args: readonly Semantics.Expression[],
  type: Semantics.Type,
  tokenId: number,
): JSIM.Expression {
  return {
    kind: "StructExpression",
    fields: args.map((arg, i): JSIM.StructField => ({
      kind: "StructField",
      name: String(i),
      value: some(parseExpression(ctx, arg)),
    })),
    disposableFields: args
      .map((arg, i) => ({ arg, name: String(i) }))
      .filter(({ arg }) => !hasCapability(arg.type, "copy"))
      .map(({ name }) => name),
    dropFn: structDropFn(ctx, type, tokenId),
  };
}

/* ---------- match -> switch lowering ---------- */
function jsimMatchExpression(
  ctx: JsimContext,
  matchExpr: Semantics.MatchExpression,
): JSIM.Expression {
  return {
    kind: "CallExpression",
    callee: {
      kind: "ArrowFunctionExpression",
      params: [],
      body: jsimMatchBody(ctx, matchExpr),
    },
    arguments: [],
  };
}

/** How a pattern reads a scrutinee held in the local `ident`: a `&mut` one is
 * an accessor cell, so its place is behind `.v`, except that a `&mut dyn` one
 * is the trait object's own box. */
function matchScrutineeOf(
  ident: JSIM.Expression,
  type: Semantics.Type,
): MatchScrutinee {
  const bindsMutRef =
    isMutableReferenceType(type) && peelReferences(type).kind !== "DynType";
  return {
    expr: bindsMutRef ? jsimFieldAccess(ident, "v") : ident,
    bindsMutRef,
  };
}

/** Evaluates the scrutinee once into a synthesized local, then lowers to a
 * `switch` on its `.tag` for an enum scrutinee, or an `if` chain
 * (`buildNonEnumMatchChain`) for anything else. */
function jsimMatchBody(
  ctx: JsimContext,
  matchExpr: Semantics.MatchExpression,
): JSIM.Statement[] {
  pushRenameFrame(ctx);
  try {
    const scrutineeValue = parseExpression(ctx, matchExpr.scrutinee);
    const scrutineeName = reserveLocalName(ctx, "matchScrutinee");
    const span = resolveSpan(ctx.tokens, matchExpr.tokenId, matchExpr.tokenId);
    const scrutineeDecl: JSIM.LetStatement = {
      kind: "LetStatement",
      name: scrutineeName,
      mutable: false,
      value: some(scrutineeValue),
      docComment: none(),
      span,
      dispose: false,
    };
    const scrutineeIdent: JSIM.Expression = {
      kind: "Identifier",
      value: scrutineeName,
      type: none(),
    };
    const scrutineeType = matchExpr.scrutinee.type;
    const scrutinee = matchScrutineeOf(scrutineeIdent, scrutineeType);
    const dispatch: JSIM.Statement[] =
      peelReferences(scrutineeType).kind === "EnumType"
        ? [buildEnumMatchSwitch(ctx, matchExpr, scrutinee)]
        : buildNonEnumMatchChain(ctx, matchExpr, scrutinee);
    return [scrutineeDecl, ...dispatch];
  } finally {
    popRenameFrame(ctx);
  }
}

function buildEnumMatchSwitch(
  ctx: JsimContext,
  matchExpr: Semantics.MatchExpression,
  scrutinee: MatchScrutinee,
): JSIM.SwitchStatement {
  const dispatched = matchExpr.arms.map((arm) => ({
    arm,
    dispatch: topLevelPatternDispatch(arm.pattern),
  }));

  const explicitTags = new Set<string>();
  for (const { dispatch } of dispatched) {
    if (dispatch !== "universal") {
      for (const tag of dispatch.keys()) explicitTags.add(tag);
    }
  }

  const armsForTag = (tag: string): DispatchedArm[] => {
    const applicable = dispatched.flatMap(
      ({ arm, dispatch }): DispatchedArm[] => {
        if (dispatch === "universal") {
          return [
            {
              pattern: arm.pattern,
              armPattern: arm.pattern,
              guard: arm.guard,
              body: arm.body,
            },
          ];
        }
        return (dispatch.get(tag) ?? []).map((pattern): DispatchedArm => ({
          pattern,
          armPattern: arm.pattern,
          guard: arm.guard,
          body: arm.body,
        }));
      },
    );
    return truncateAtFirstUnconditionalArm(applicable);
  };

  // Every chain gets its own defense-in-depth throw, not just the switch's
  // overall default. Exhaustiveness checking rejects a chain that can fail
  // to match, but a value from a plain-JS caller is unchecked, and falling
  // off the end would silently run the next case.
  const cases: JSIM.SwitchCase[] = [...explicitTags].map((tag) => ({
    kind: "SwitchCase",
    tag,
    body: withDefenseInDepthThrow(
      lowerMatchArmChain(ctx, armsForTag(tag), scrutinee),
    ),
  }));

  const universalArms: DispatchedArm[] = truncateAtFirstUnconditionalArm(
    dispatched
      .filter(({ dispatch }) => dispatch === "universal")
      .map(({ arm }) => ({
        pattern: arm.pattern,
        armPattern: arm.pattern,
        guard: arm.guard,
        body: arm.body,
      })),
  );

  const defaultBody: JSIM.Statement[] =
    universalArms.length > 0
      ? withDefenseInDepthThrow(
          lowerMatchArmChain(ctx, universalArms, scrutinee),
        )
      : [{ kind: "ThrowStatement", message: "unreachable" }];

  return {
    kind: "SwitchStatement",
    discriminant: jsimFieldAccess(scrutinee.expr, "tag"),
    cases,
    defaultBody,
  };
}

/** Non-enum scrutinee (e.g. `bool`): no `.tag` to bucket on, so every arm is
 * tried in order via the same `compilePatternInto`/`lowerMatchArmChain`
 * machinery the enum switch's per-tag chains already use. */
function buildNonEnumMatchChain(
  ctx: JsimContext,
  matchExpr: Semantics.MatchExpression,
  scrutinee: MatchScrutinee,
): JSIM.Statement[] {
  const arms: DispatchedArm[] = truncateAtFirstUnconditionalArm(
    matchExpr.arms.map((arm) => ({
      pattern: arm.pattern,
      armPattern: arm.pattern,
      guard: arm.guard,
      body: arm.body,
    })),
  );
  return withDefenseInDepthThrow(lowerMatchArmChain(ctx, arms, scrutinee));
}

/** Lowers a tag's (or the default's) applicable arms, in order, to a flat
 * sequence of destructure-then-conditionally-return statements - a guard's
 * failure (or a nested sub-pattern's own tag mismatch) falls through
 * textually to the next arm, matching `match`'s own top-to-bottom
 * evaluation order. Callers append their own defense-in-depth throw (see
 * `withDefenseInDepthThrow`) since this chain isn't always guaranteed to
 * end in a match. */
function lowerMatchArmChain(
  ctx: JsimContext,
  arms: readonly DispatchedArm[],
  scrutinee: MatchScrutinee,
): JSIM.Statement[] {
  const stmts: JSIM.Statement[] = [];
  for (const arm of arms) {
    pushRenameFrame(ctx);
    try {
      // `continuation`'s call registers every name the pattern binds
      // before the guard is parsed, so a guard referencing one resolves
      // normally.
      ctx.patternBindings.mutRef = scrutinee.bindsMutRef;
      const continuation = compilePatternInto(
        ctx,
        arm.pattern,
        scrutinee.expr,
        false,
        false,
      );
      ctx.patternBindings.mutRef = false;
      redirectOrPatternUses(ctx, arm);
      const returnStmt: JSIM.Statement = {
        kind: "ReturnStatement",
        value: some(parseExpression(ctx, arm.body)),
      };
      const rest: JSIM.Statement[] = isSome(arm.guard)
        ? [
            {
              kind: "IfStatement",
              condition: parseExpression(ctx, arm.guard.value),
              thenBranch: [returnStmt],
              elseBranch: none(),
            },
          ]
        : [returnStmt];
      stmts.push(...continuation(rest));
    } finally {
      popRenameFrame(ctx);
    }
  }
  return stmts;
}

/** A name bound by several alternatives has one declaration in each, and uses
 * are recorded against only one of them, so every declaration of the name has
 * to read whatever the emitted alternative bound. */
function redirectOrPatternUses(ctx: JsimContext, arm: DispatchedArm): void {
  if (arm.armPattern.kind !== "OrPattern") return;
  const bound = declarationsOf(arm.pattern);
  for (const declaration of declarationsOf(arm.armPattern)) {
    const emitted = bound.find(({ name }) => name === declaration.name);
    if (emitted === undefined) continue;
    redirectUses(ctx, declaration.id, emittedNameForBinding(ctx, emitted));
  }
}

function compileRangePatternInto(
  ctx: JsimContext,
  pattern: Semantics.RangePattern,
  valueExpr: JSIM.Expression,
): PatternContinuation {
  const startExpr = literalPatternExpression(
    ctx,
    pattern.start.literal,
    pattern.start.negative,
  );
  const endExpr = literalPatternExpression(
    ctx,
    pattern.end.literal,
    pattern.end.negative,
  );
  const condition = jsimBinaryExpression(
    ctx,
    "And",
    jsimBinaryExpression(ctx, "Ge", valueExpr, startExpr, pattern.tokenId),
    jsimBinaryExpression(ctx, "Le", valueExpr, endExpr, pattern.tokenId),
    pattern.tokenId,
  );
  return guardedBy(condition);
}

function compileTupleStructPatternInto(
  ctx: JsimContext,
  pattern: Semantics.TupleStructPattern,
  valueExpr: JSIM.Expression,
  ambientMutable: boolean,
  includeOwnTag: boolean,
  predecls?: JSIM.LetStatement[],
): PatternContinuation {
  const isEnumVariant = pattern.type.kind === "EnumType";
  const effectiveMutable = pattern.mutable || ambientMutable;
  const dataExpr = isEnumVariant
    ? jsimFieldAccess(valueExpr, "data")
    : valueExpr;
  const elementsContinuation = composeContinuations(
    pattern.elements.map((el, i) =>
      compilePatternInto(
        ctx,
        el,
        {
          kind: "IndexExpression",
          object: dataExpr,
          index: { kind: "NumberLiteral", value: String(i) },
          isArrayIndex: false,
        },
        effectiveMutable,
        true,
        predecls,
      ),
    ),
  );
  if (!isEnumVariant || !includeOwnTag) return elementsContinuation;
  const tagCondition = variantTagCondition(
    ctx,
    valueExpr,
    variantTagOf(pattern),
    pattern.tokenId,
  );
  return (rest) => guardedBy(tagCondition)(elementsContinuation(rest));
}

function compileStructPatternInto(
  ctx: JsimContext,
  pattern: Semantics.StructPattern,
  valueExpr: JSIM.Expression,
  ambientMutable: boolean,
  includeOwnTag: boolean,
  predecls?: JSIM.LetStatement[],
): PatternContinuation {
  const isEnumVariant = pattern.type.kind === "EnumType";
  const effectiveMutable = pattern.mutable || ambientMutable;
  const dataExpr = isEnumVariant
    ? jsimFieldAccess(valueExpr, "data")
    : valueExpr;
  const fieldsContinuation = composeContinuations(
    pattern.fields.map((field): PatternContinuation => {
      const fieldValueExpr = jsimFieldAccess(dataExpr, field.name.text);
      if (isSome(field.pattern)) {
        return compilePatternInto(
          ctx,
          field.pattern.value,
          fieldValueExpr,
          effectiveMutable,
          true,
          predecls,
        );
      }
      const binding = bindPatternName(
        ctx,
        field.name,
        fieldValueExpr,
        effectiveMutable,
        false,
        predecls,
      );
      return (rest) => [binding, ...rest];
    }),
  );
  if (!isEnumVariant || !includeOwnTag) return fieldsContinuation;
  const tagCondition = variantTagCondition(
    ctx,
    valueExpr,
    variantTagOf(pattern),
    pattern.tokenId,
  );
  return (rest) => guardedBy(tagCondition)(fieldsContinuation(rest));
}

function compileOrPatternInto(
  ctx: JsimContext,
  pattern: Semantics.OrPattern,
  valueExpr: JSIM.Expression,
): PatternContinuation {
  // Reachable for a nested or-pattern, and also top-level for a
  // non-enum scrutinee (no tag to dispatch on there). Only binding-free
  // alternatives are supported; a binding one would need a conditional
  // merge this pass doesn't build.
  const altResults = pattern.alternatives.map((alt) =>
    patternCondition(alt, ctx, valueExpr),
  );
  if (altResults.some((r) => r.kind === "unsupported")) {
    throw new Error(
      "JSIM codegen for a nested or-pattern that binds names is not yet implemented",
    );
  }
  // Any unconditional alternative makes the whole disjunction
  // unconditional - mirrors `isIrrefutablePattern`'s `.some`, not
  // `.every`.
  if (altResults.some((r) => r.kind === "unconditional")) return (rest) => rest;
  let disjunction: Option<JSIM.Expression> = none();
  for (const r of altResults) {
    if (r.kind !== "condition") continue;
    disjunction = isSome(disjunction)
      ? some(
          jsimBinaryExpression(
            ctx,
            "Or",
            disjunction.value,
            r.expr,
            pattern.tokenId,
          ),
        )
      : some(r.expr);
  }
  return isSome(disjunction)
    ? guardedBy(disjunction.value)
    : (rest: readonly JSIM.Statement[]): readonly JSIM.Statement[] => rest;
}

function compileSlicePatternInto(
  ctx: JsimContext,
  pattern: Semantics.SlicePattern,
  valueExpr: JSIM.Expression,
  ambientMutable: boolean,
  predecls?: JSIM.LetStatement[],
): PatternContinuation {
  // Always resolved against a same-length ArrayType, so it's
  // statically irrefutable - no guard needed, unlike an enum variant.
  assert(
    pattern.type.kind === "ArrayType",
    `Expected a SlicePattern to resolve to ArrayType, got "${pattern.type.kind}"`,
  );
  const { length: totalLength } = pattern.type;
  const restIndex = pattern.elements.findIndex(
    (el) => el.kind === "RestPattern",
  );
  const hasRest = restIndex !== -1;
  const beforeCount = hasRest ? restIndex : pattern.elements.length;
  const afterCount = hasRest ? pattern.elements.length - restIndex - 1 : 0;
  const continuations = pattern.elements.map((el, i): PatternContinuation => {
    if (el.kind !== "RestPattern") {
      const index =
        i < beforeCount ? i : totalLength - (pattern.elements.length - i);
      return compilePatternInto(
        ctx,
        el,
        {
          kind: "IndexExpression",
          object: valueExpr,
          index: { kind: "NumberLiteral", value: String(index) },
          isArrayIndex: true,
        },
        ambientMutable,
        true,
        predecls,
      );
    }
    // Anonymous rest (`..`) - nothing to bind.
    if (!isSome(el.name)) return (rest) => rest;
    const restLength = totalLength - beforeCount - afterCount;
    const viewExpr = jsimArraySliceView(valueExpr, beforeCount, restLength);
    const restMutable = el.mutable || ambientMutable;
    // Only a `&mut` rest binding's accessor cell needs a real lvalue
    // to close over (the view expression itself isn't assignable) -
    // every other rest binding can bind straight to the view.
    const borrowsAsCell = ctx.patternBindings.mutRef && !el.byRef;
    if (!borrowsAsCell && !(el.byRef && restMutable)) {
      const binding = bindPatternName(
        ctx,
        el.name.value,
        viewExpr,
        restMutable,
        el.byRef,
        predecls,
      );
      return (rest) => [binding, ...rest];
    }
    // Assigning a whole array through the cell must write into the sliced
    // source, which a cell over a temporary holding the view would not.
    const binding = declarePatternBinding(
      ctx,
      el.name.value,
      {
        value: {
          kind: "ArraySliceCellExpression",
          view: viewExpr,
          length: restLength,
        },
        mutable: false,
      },
      predecls,
    );
    return (rest) => [binding, ...rest];
  });
  return composeContinuations(continuations);
}

/**
 * Recursively compiles a pattern against a lowered value expression -
 * shared by the top-level arm-chain builder and any nested sub-pattern.
 * Only sees pattern kinds `analyzePattern` actually produces (see
 * `topLevelPatternDispatch`'s doc comment).
 */
// eslint-disable-next-line complexity -- Routing function over the full Pattern union
function compilePatternInto(
  ctx: JsimContext,
  pattern: Semantics.Pattern,
  valueExpr: JSIM.Expression,
  ambientMutable: boolean,
  // `false` only for a match arm's top-level pattern - the switch case
  // already guarantees the tag. Every recursive call leaves this at `true`.
  includeOwnTag: boolean = true,
  // `undefined` (match's usage): each binding declares its own `const`/`let`
  // inline, scoped to wherever it's nested - fine, since an arm's bindings
  // are only used within that arm. An array (let's usage): each binding
  // instead pre-declares an uninitialized `let` into it and assigns in
  // place, since a destructured name must stay visible after the whole
  // statement even when nested inside a defensive `if`.
  predecls?: JSIM.LetStatement[],
): PatternContinuation {
  switch (pattern.kind) {
    case "WildcardPattern":
      return (rest) => rest;
    case "BindingPattern": {
      const binding = bindPatternName(
        ctx,
        pattern.name,
        valueExpr,
        pattern.mutable || ambientMutable,
        pattern.byRef,
        predecls,
      );
      return (rest) => [binding, ...rest];
    }
    case "LiteralPattern": {
      const literalExpr = literalPatternExpression(
        ctx,
        pattern.literal,
        pattern.negative,
      );
      return guardedBy(
        jsimBinaryExpression(
          ctx,
          "Eq",
          valueExpr,
          literalExpr,
          pattern.tokenId,
        ),
      );
    }
    case "RangePattern":
      return compileRangePatternInto(ctx, pattern, valueExpr);
    case "PathPattern":
      return includeOwnTag
        ? guardedBy(
            variantTagCondition(
              ctx,
              valueExpr,
              variantTagOf(pattern),
              pattern.tokenId,
            ),
          )
        : (rest: readonly JSIM.Statement[]): readonly JSIM.Statement[] => rest;
    case "TupleStructPattern":
      return compileTupleStructPatternInto(
        ctx,
        pattern,
        valueExpr,
        ambientMutable,
        includeOwnTag,
        predecls,
      );
    case "StructPattern":
      return compileStructPatternInto(
        ctx,
        pattern,
        valueExpr,
        ambientMutable,
        includeOwnTag,
        predecls,
      );
    case "OrPattern":
      return compileOrPatternInto(ctx, pattern, valueExpr);
    case "SlicePattern":
      return compileSlicePatternInto(
        ctx,
        pattern,
        valueExpr,
        ambientMutable,
        predecls,
      );
    case "TuplePattern":
      throw new Error(
        `JSIM codegen for enum-match pattern kind "${pattern.kind}" is not yet implemented`,
      );
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

/**
 * A binding-free pattern's own match condition, used only for an
 * `OrPattern`'s alternatives (see `compilePatternInto`'s `OrPattern` case)
 * - `"unsupported"` for any pattern kind that would bind a name, since
 * this helper never registers bindings itself.
 */
function patternCondition(
  pattern: Semantics.Pattern,
  ctx: JsimContext,
  valueExpr: JSIM.Expression,
): OrAlternativeResult {
  switch (pattern.kind) {
    case "WildcardPattern":
      return { kind: "unconditional" };
    case "LiteralPattern":
      return {
        kind: "condition",
        expr: jsimBinaryExpression(
          ctx,
          "Eq",
          valueExpr,
          literalPatternExpression(ctx, pattern.literal, pattern.negative),
          pattern.tokenId,
        ),
      };
    case "RangePattern": {
      const startExpr = literalPatternExpression(
        ctx,
        pattern.start.literal,
        pattern.start.negative,
      );
      const endExpr = literalPatternExpression(
        ctx,
        pattern.end.literal,
        pattern.end.negative,
      );
      return {
        kind: "condition",
        expr: jsimBinaryExpression(
          ctx,
          "And",
          jsimBinaryExpression(
            ctx,
            "Ge",
            valueExpr,
            startExpr,
            pattern.tokenId,
          ),
          jsimBinaryExpression(ctx, "Le", valueExpr, endExpr, pattern.tokenId),
          pattern.tokenId,
        ),
      };
    }
    case "PathPattern":
      return {
        kind: "condition",
        expr: variantTagCondition(
          ctx,
          valueExpr,
          variantTagOf(pattern),
          pattern.tokenId,
        ),
      };
    case "BindingPattern":
    case "OrPattern":
    case "TuplePattern":
    case "StructPattern":
    case "TupleStructPattern":
    case "SlicePattern":
      return { kind: "unsupported" };
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

function literalPatternExpression(
  ctx: JsimContext,
  literal:
    | Semantics.StringLiteral
    | Semantics.IntLiteral
    | Semantics.FloatLiteral
    | Semantics.CharLiteral
    | Semantics.BoolLiteral,
  negative: boolean,
): JSIM.Expression {
  const lowered = parseExpression(ctx, literal);
  if (!negative) return lowered;
  return {
    kind: "UnaryExpression",
    operator: "Neg",
    operand: lowered,
    numericKind: hedgeTypeToNumericKind(literal.type),
  };
}

function makeStructField(
  ctx: JsimContext,
  field: Semantics.FieldInit,
): JSIM.StructField {
  return {
    kind: "StructField",
    name: field.name.text,
    value: some(parseExpression(ctx, field.value)),
  };
}

function jsimIfExpression(
  ctx: JsimContext,
  ifExpression: Semantics.IfExpression,
): JSIM.Expression {
  return {
    kind: "CallExpression",
    callee: {
      kind: "ArrowFunctionExpression",
      params: [],
      body: jsimIfStatement(ctx, ifExpression),
    },
    arguments: [],
  };
}

/**
 * A shift's amount need not share the shifted value's type, but JS refuses to
 * mix a BigInt with a Number, so a non-bigint amount is converted when the
 * shifted value is `i64`/`u64`. Every other operand passes through unchanged.
 * Shared by binary `<<`/`>>` and the native lowering of `<<=`/`>>=`, since
 * both desugar to the same JS shift operator and need the same conversion.
 */
function shiftAmountFor(
  ctx: JsimContext,
  isShift: boolean,
  shiftedType: Semantics.Type,
  amountExpr: Semantics.Expression,
): JSIM.Expression {
  const right = parseExpression(ctx, amountExpr);
  if (!isShift) return right;
  const shifted = hedgeTypeToNumericKind(shiftedType);
  const amount = hedgeTypeToNumericKind(amountExpr.type);
  const shiftedIsBigint = isSome(shifted) && shifted.value.kind === "bigint";
  const amountIsBigint = isSome(amount) && amount.value.kind === "bigint";
  if (!shiftedIsBigint || amountIsBigint) return right;
  return {
    kind: "CallExpression",
    callee: { kind: "Identifier", value: "BigInt", type: none() },
    arguments: [right],
  };
}

function shiftAmount(
  ctx: JsimContext,
  binExp: Semantics.BinaryExpression,
): JSIM.Expression {
  return shiftAmountFor(
    ctx,
    binExp.operator === "Shl" || binExp.operator === "Shr",
    binExp.left.type,
    binExp.right,
  );
}

function parseTraitEqualityComparison(
  ctx: JsimContext,
  binExp: Semantics.BinaryExpression,
): JSIM.Expression {
  const target = ctx.facts.methodTargets.get(binExp.tokenId);
  const left = parseExpression(ctx, binExp.left);
  const right = parseExpression(ctx, binExp.right);
  const call = traitDispatchCall(
    ctx,
    target,
    "eq",
    left,
    right,
    binExp.tokenId,
  );
  if (binExp.operator === "Ne") {
    return {
      kind: "UnaryExpression",
      operator: "Not",
      operand: call,
      numericKind: none(),
    };
  }
  return call;
}

function parseTraitOrderingComparison(
  ctx: JsimContext,
  binExp: Semantics.BinaryExpression,
): JSIM.Expression {
  const target = ctx.facts.methodTargets.get(binExp.tokenId);
  const left = parseExpression(ctx, binExp.left);
  const right = parseExpression(ctx, binExp.right);
  const call = traitDispatchCall(
    ctx,
    target,
    "partial_cmp",
    left,
    right,
    binExp.tokenId,
  );
  const tags = orderingTagsFor(binExp.operator);
  if (tags.length === 1) {
    return tagComparison(ctx, call, tags, binExp.tokenId);
  }
  const ordName = reserveLocalName(ctx, "ord");
  return {
    kind: "CallExpression",
    callee: {
      kind: "ArrowFunctionExpression",
      params: [ordName],
      body: [
        {
          kind: "ReturnStatement",
          value: some(
            tagComparison(
              ctx,
              { kind: "Identifier", value: ordName, type: none() },
              tags,
              binExp.tokenId,
            ),
          ),
        },
      ],
    },
    arguments: [call],
  };
}

/** The `x.<method>(y)`-shaped call a trait-dispatched arithmetic/bitwise/
 * shift operator lowers to - reuses `traitDispatchCall`, the same shared
 * free-fn/witness/interim-call dispatch `==`'s `eq` and the ordering
 * operators' `partial_cmp` already go through. */
function parseTraitArithmeticOperator(
  ctx: JsimContext,
  binExp: Semantics.BinaryExpression,
  methodName: string,
): JSIM.Expression {
  const target = ctx.facts.methodTargets.get(binExp.tokenId);
  const left = parseExpression(ctx, binExp.left);
  const right = parseExpression(ctx, binExp.right);
  return traitDispatchCall(
    ctx,
    target,
    methodName,
    left,
    right,
    binExp.tokenId,
  );
}

function parseBinaryExpression(
  ctx: JsimContext,
  binExp: Semantics.BinaryExpression,
): JSIM.Expression {
  const traitDispatched = eitherOperandTraitDispatched(binExp);
  if (EQUALITY_OPERATORS.has(binExp.operator) && traitDispatched) {
    return parseTraitEqualityComparison(ctx, binExp);
  }
  if (RELATIONAL_OPERATORS.has(binExp.operator) && traitDispatched) {
    return parseTraitOrderingComparison(ctx, binExp);
  }
  const arithmeticMethodName = ARITHMETIC_OPERATOR_METHODS.get(binExp.operator);
  if (arithmeticMethodName !== undefined && traitDispatched) {
    return parseTraitArithmeticOperator(ctx, binExp, arithmeticMethodName);
  }
  const numericKind: Option<JSIM.NumericKind> = ARITHMETIC_OPS.has(
    binExp.operator,
  )
    ? hedgeTypeToNumericKind(binExp.type)
    : none();
  const startTokenId = leftmostExpressionTokenId(binExp);
  return {
    kind: binExp.kind,
    operator: binExp.operator,
    left: parseExpression(ctx, binExp.left),
    right: shiftAmount(ctx, binExp),
    numericKind,
    span: resolveSpan(
      ctx.tokens,
      startTokenId,
      findExpressionEndTokenId(ctx.tokens, startTokenId),
    ),
  };
}

function parseUnaryExpression(
  ctx: JsimContext,
  unaryExp: Semantics.UnaryExpression,
): JSIM.Expression {
  if (isTraitDispatchOperandType(unaryExp.operand.type)) {
    const target = ctx.facts.methodTargets.get(unaryExp.tokenId);
    const methodName = unaryExp.operator === "Neg" ? "neg" : "not";
    return unaryTraitDispatchCall(
      ctx,
      target,
      methodName,
      parseExpression(ctx, unaryExp.operand),
      unaryExp.tokenId,
    );
  }
  const numericKind = hedgeTypeToNumericKind(unaryExp.type);
  // A numeric `!` is bitwise, and needs the same width wrapping `Neg` gets.
  const operator: JSIM.UnaryOperator =
    unaryExp.operator === "Not" && isSome(numericKind)
      ? "BitNot"
      : unaryExp.operator;
  return {
    kind: unaryExp.kind,
    operator,
    operand: parseExpression(ctx, unaryExp.operand),
    numericKind: operator === "Not" ? none() : numericKind,
  };
}

function parseAssignExpression(
  ctx: JsimContext,
  assignExp: Semantics.AssignExpression,
): JSIM.AssignExpression {
  return {
    kind: "AssignExpression",
    operator: "Assign",
    lhs: parseExpression(ctx, assignExp.lhs),
    rhs: parseExpression(ctx, assignExp.rhs),
    numericKind: none(),
    span: none(),
  };
}

/** The native (non-trait-dispatch) lowering: a plain JS compound-assignment
 * operator, wrapped/truncated at codegen time via `numericKind` the same way
 * a binary `x = x op y` is. */
function parseNativeCompoundAssignExpression(
  ctx: JsimContext,
  compoundAssignExp: Semantics.CompoundAssignExpression,
): JSIM.AssignExpression {
  const isShift =
    compoundAssignExp.operator === "ShlAssign" ||
    compoundAssignExp.operator === "ShrAssign";
  return {
    kind: "AssignExpression",
    operator: compoundAssignExp.operator,
    lhs: parseExpression(ctx, compoundAssignExp.lhs),
    rhs: shiftAmountFor(
      ctx,
      isShift,
      compoundAssignExp.lhs.type,
      compoundAssignExp.rhs,
    ),
    numericKind: hedgeTypeToNumericKind(compoundAssignExp.lhs.type),
    span: none(),
  };
}

/** `a op= b` on a struct/enum/generic-parameter/reference operand lowers to
 * the interim `a.<method>_assign(b)` call (mirroring `==`'s own interim
 * `a.eq(b)` shape before it got free-fn dispatch) - free-fn/witness
 * dispatch is left for later, since impl/trait method bodies still erase in
 * codegen and the call has nothing real to reach yet. */
function parseCompoundAssignExpression(
  ctx: JsimContext,
  compoundAssignExp: Semantics.CompoundAssignExpression,
): JSIM.Expression {
  if (isTraitDispatchOperandType(compoundAssignExp.lhs.type)) {
    return {
      kind: "MethodCallExpression",
      receiver: parseExpression(ctx, compoundAssignExp.lhs),
      method: compoundAssignMethodName(compoundAssignExp.operator),
      arguments: [parseExpression(ctx, compoundAssignExp.rhs)],
    };
  }
  return parseNativeCompoundAssignExpression(ctx, compoundAssignExp);
}

/**
 * An assignment used as a bare statement (`*r = 1;`) gets its own
 * source-map span, from its lhs's leftmost token through the matching
 * depth-0 `;` - the same technique `LetStatement` already uses. A nested
 * occurrence (inside a larger expression) keeps `span: none()` from
 * `parseAssignExpression`/`parseCompoundAssignExpression` instead, since it
 * has no statement-level `;` of its own to bound a span with. A
 * trait-dispatched compound assignment lowers to a bare `MethodCallExpression`
 * instead, which carries no span field at all - the same convention every
 * other bare-expression statement gets - so the span is only ever added onto
 * a genuine `AssignExpression` result, checked on the lowered node itself
 * rather than re-derived from the input.
 */
function parseAssignStatement(
  ctx: JsimContext,
  expression: Semantics.AssignExpression | Semantics.CompoundAssignExpression,
): JSIM.Statement {
  const lowered =
    expression.kind === "AssignExpression"
      ? parseAssignExpression(ctx, expression)
      : parseCompoundAssignExpression(ctx, expression);
  if (lowered.kind !== "AssignExpression") return lowered;
  return {
    ...lowered,
    span: some(
      resolveSpan(
        ctx.tokens,
        expression.lhs.tokenId,
        findStatementEndTokenId(ctx.tokens, expression.lhs.tokenId),
      ),
    ),
  };
}

/**
 * The analyzer's borrowable-place check ({@link isBorrowablePlace}) guarantees
 * a `&mut` borrow's operand is always some place - a bare local/parameter, or
 * a {@link FieldAccessExpression}/{@link IndexExpression}/{@link DereferenceExpression}
 * projection chain grounded in one - by the time a program reaches
 * JSIM lowering. Lowering the operand the same way an ordinary read of that
 * place would ({@link parseExpression}, already `.v`-hop-aware via
 * {@link parseFieldAccessExpression}/`parseDereferenceExpression`)
 * gives the cell's own get/set body: closing over a bare local's
 * {@link Identifier} is the degenerate one-node case of the same mechanism.
 */
function parseMutableReferenceExpression(
  ctx: JsimContext,
  expression: Semantics.ReferenceExpression,
): JSIM.Expression {
  const place = parseExpression(ctx, expression.operand);
  // A `dyn` box is already the shape every `&mut dyn` consumer reads, and a
  // write through the place is rejected, so no cell is needed to write back.
  if (expression.operand.type.kind === "DynType") return place;
  return { kind: "RefCellExpression", place };
}

function parseFieldAccessExpression(
  ctx: JsimContext,
  fieldAccessExp: Semantics.FieldAccessExpression,
): JSIM.Expression {
  const object = parseExpression(ctx, fieldAccessExp.object);
  // Field access reaches through a borrow automatically (spec 0005).
  return {
    kind: "FieldAccessExpression",
    object: throughMutableReferenceCell(object, fieldAccessExp.object),
    field: fieldAccessExp.field.text,
  };
}
