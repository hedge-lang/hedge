import { validateSlice1Type } from "./types/validate.js";
import { resolveTraitBound } from "./traits/solver.js";
import { traitMethodSet } from "./traits/methods.js";
import { placeMutabilityViolation } from "./places.js";
import {
  bareTypeName,
  describeType,
  isNominalType,
  typeIdentity,
} from "./names.js";
import type { AnalysisContext } from "./model.js";
import type { DowncastForm } from "./facts.js";
import { emitError } from "./context.js";
import { type Option, isSome, none, some } from "../option.js";
import { assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

const DOWNCAST_FORMS: ReadonlyMap<string, DowncastForm> = new Map<
  string,
  DowncastForm
>([
  ["downcast_ref", "ref"],
  ["downcast_mut", "mut"],
  ["downcast", "owned"],
]);

function downcastPayloadType(
  form: DowncastForm,
  target: Semantics.Type,
  tokenId: number,
): Semantics.Type {
  switch (form) {
    case "owned":
      return target;
    case "ref":
      return {
        kind: "ReferenceType",
        mutable: false,
        referent: target,
        tokenId,
      };
    case "mut":
      return {
        kind: "ReferenceType",
        mutable: true,
        referent: target,
        tokenId,
      };
    default:
      return assertNever(form);
  }
}

function downcastReceiverKind(form: DowncastForm): Semantics.MethodReceiver {
  switch (form) {
    case "owned":
      return { byRef: false, mutable: false };
    case "ref":
      return { byRef: true, mutable: false };
    case "mut":
      return { byRef: true, mutable: true };
    default:
      return assertNever(form);
  }
}

function preludeOptionOf(
  ctx: AnalysisContext,
  payload: Semantics.Type,
  tokenId: number,
): Semantics.Type {
  const optionType = ctx.frames[0]?.enums.get("Option")?.type;
  return optionType?.kind === "EnumType"
    ? { ...optionType, typeArguments: [payload] }
    : { kind: "UnitType", tokenId };
}

/** Trailing `$`s keep the field from colliding with a trait method of the
 * same name, which would overwrite the tag in the emitted witness. */
function registerDowncastTagField(ctx: AnalysisContext, traitId: string): void {
  if (ctx.facts.downcastTagFields.has(traitId)) return;
  const methodNames = new Set(traitMethodSet(ctx, traitId).map((m) => m.name));
  let field = "$type";
  while (methodNames.has(field)) field += "$";
  ctx.facts.downcastTagFields.set(traitId, field);
}

/** A generic parameter, an unresolved associated-type projection, or an
 * instantiated generic type: erased generics give every instantiation one
 * shared witness, so none of them has a runtime identity. */
function isGenericDowncastTarget(target: Semantics.Type): boolean {
  switch (target.kind) {
    case "NamedType":
    case "Projection":
      return true;
    case "ArrayType":
      return isGenericDowncastTarget(target.elementType);
    case "ReferenceType":
      return isGenericDowncastTarget(target.referent);
    default:
      return isNominalType(target) && target.typeArguments.length > 0;
  }
}

function downcastTypeArgument(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
): Parser.Type | undefined {
  const { typeArguments, method } = expression;
  if (expression.arguments.length > 0) {
    emitError(
      ctx,
      {
        kind: "SemConstructorArgCountMismatch",
        calleeKind: "method",
        name: method.text,
        expected: 0,
        count: expression.arguments.length,
      },
      expression.tokenId,
    );
  }
  const [typeArgument] = typeArguments;
  if (typeArguments.length === 1) return typeArgument;
  emitError(
    ctx,
    {
      kind: "SemTurbofishArgCountMismatch",
      calleeName: method.text,
      declared: 1,
      supplied: typeArguments.length,
    },
    expression.tokenId,
  );
  return undefined;
}

function checkDowncastTarget(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
  traitId: string,
  target: Semantics.Type,
): void {
  const [written] = expression.typeArguments;
  if (target.kind === "UnitType" && written?.kind !== "UnitType") return;
  if (isGenericDowncastTarget(target)) {
    emitError(
      ctx,
      { kind: "SemDowncastTargetGeneric", target: describeType(target) },
      expression.tokenId,
    );
    return;
  }
  if (isSome(resolveTraitBound(ctx, target, traitId))) return;
  emitError(
    ctx,
    {
      kind: "SemTraitBoundNotSatisfied",
      typeName: describeType(target),
      trait: bareTypeName(traitId),
    },
    expression.tokenId,
  );
}

function receiverRootName(expr: Semantics.Expression): string {
  switch (expr.kind) {
    case "PathExpression":
      return expr.path.segments[0] ?? "";
    case "FieldAccessExpression":
    case "IndexExpression":
      return receiverRootName(expr.object);
    case "DereferenceExpression":
      return receiverRootName(expr.operand);
    default:
      return "";
  }
}

function checkOwnedDowncastMutReceiver(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
  receiver: Semantics.Expression,
): void {
  const violation = placeMutabilityViolation(ctx, receiver, true);
  if (!isSome(violation)) return;
  const method = expression.method.text;
  emitError(
    ctx,
    violation.value === "immutable-binding"
      ? {
          kind: "SemMutMethodOnImmutableBinding",
          method,
          binding: receiverRootName(receiver),
        }
      : { kind: "SemMutMethodThroughSharedRef", method },
    expression.tokenId,
  );
}

function checkDowncastReceiver(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
  form: DowncastForm,
  receiver: Semantics.Expression,
): void {
  const receiverAsWritten = receiver.type;
  if (receiverAsWritten.kind !== "ReferenceType") {
    if (form === "mut")
      checkOwnedDowncastMutReceiver(ctx, expression, receiver);
    return;
  }
  switch (form) {
    case "owned":
      emitError(
        ctx,
        { kind: "SemDowncastOwnedThroughReference" },
        expression.tokenId,
      );
      return;
    case "mut":
      if (receiverAsWritten.mutable) return;
      emitError(
        ctx,
        {
          kind: "SemMutMethodThroughSharedRef",
          method: expression.method.text,
        },
        expression.tokenId,
      );
      return;
    case "ref":
      return;
    default:
      assertNever(form);
  }
}

/** A trait's own method of the same name wins over the built-in, so a user
 * trait can still declare `downcast_ref` without being shadowed. */
export function tryAnalyzeDowncast(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
  base: Semantics.MethodCallExpression,
  receiver: Semantics.Expression,
): Option<Semantics.MethodCallExpression> {
  const receiverType =
    receiver.type.kind === "ReferenceType"
      ? receiver.type.referent
      : receiver.type;
  const form = DOWNCAST_FORMS.get(expression.method.text);
  if (
    receiverType.kind !== "DynType" ||
    form === undefined ||
    traitMethodSet(ctx, receiverType.traitId).some(
      (m) => m.name === expression.method.text,
    )
  ) {
    return none();
  }
  checkDowncastReceiver(ctx, expression, form, receiver);
  const typeArgument = downcastTypeArgument(ctx, expression);
  if (typeArgument === undefined) return some(base);
  const target = validateSlice1Type(ctx, typeArgument, expression.tokenId);
  checkDowncastTarget(ctx, expression, receiverType.traitId, target);
  ctx.facts.methodTargets.set(expression.method.tokenId, {
    kind: "downcast",
    traitId: receiverType.traitId,
    targetTypeId: typeIdentity(target),
    form,
  });
  registerDowncastTagField(ctx, receiverType.traitId);
  const payload = downcastPayloadType(form, target, expression.tokenId);
  return some({
    ...base,
    type: preludeOptionOf(ctx, payload, expression.tokenId),
    receiverKind: some(downcastReceiverKind(form)),
  });
}
