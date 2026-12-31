/**
 * @module
 *
 * The new values a call or literal has to keep while a later operand is
 * evaluated: it may throw, and nothing else owns them yet.
 */

import { isSome } from "../option.js";
import {
  type Builder,
  boundPlace,
  isPlaceExpression,
  runsCode,
} from "./builder.js";
import { childExpressions } from "../semantics/walk.js";
import { constructorPath } from "./shapes.js";
import type * as Semantics from "../semantics/ast.js";

/** Whether `expression` is a new value, or a place inside one. */
function isNewValue(
  builder: Builder,
  expression: Semantics.Expression,
): boolean {
  if (!isPlaceExpression(builder, expression)) return true;
  if (
    expression.kind !== "FieldAccessExpression" &&
    expression.kind !== "IndexExpression"
  ) {
    return false;
  }
  const { object } = expression;
  return object.type.kind !== "ReferenceType" && isNewValue(builder, object);
}

/** Whether evaluating `expression` can throw. Building a value out of values
 * that are already there cannot. */
function mayThrow(builder: Builder, expression: Semantics.Expression): boolean {
  if (!runsCode(builder, expression)) return false;
  const parts = literalParts(expression);
  if (parts === undefined) return true;
  return parts.some((each) => mayThrow(builder, each));
}

/** What a literal or constructor is built from, if `expression` is one. */
function literalParts(
  expression: Semantics.Expression,
): readonly Semantics.Expression[] | undefined {
  if (expression.kind === "ArrayExpression") return expression.elements;
  if (expression.kind === "StructExpression") {
    const values = expression.fields.map((field) => field.value);
    if (isSome(expression.base)) return [...values, expression.base.value];
    return values;
  }
  if (
    expression.kind === "CallExpression" &&
    isSome(constructorPath(expression))
  ) {
    return expression.arguments;
  }
  return undefined;
}

/** Notes which of a call's or literal's operands are new values that a later
 * one could throw past. A named binding has its flag for that. `borrowed` is an
 * operand that is not handed over. */
export function notePending(
  builder: Builder,
  key: number,
  operands: readonly Semantics.Expression[],
  { borrowed }: { borrowed?: number } = {},
): void {
  const passAt = operands
    .map((each) => mayThrow(builder, each))
    .lastIndexOf(true);
  const held = operands.flatMap((each, index) => {
    if (index >= passAt || index === borrowed) return [];
    if (!builder.needsDrop(each.type) || !isNewValue(builder, each)) return [];
    return [{ index, type: each.type }];
  });
  if (held.length > 0) builder.pending.set(key, { held, passAt });
}

export function noteStructPending(
  builder: Builder,
  expression: Semantics.StructExpression,
): void {
  const values = expression.fields.map((field) => field.value);
  const bases = [expression.base].filter(isSome).map((base) => base.value);
  notePending(builder, expression.tokenId, [...values, ...bases]);
}

/** `expression` and every expression inside it. */
function within(
  expression: Semantics.Expression,
): readonly Semantics.Expression[] {
  return [expression, ...childExpressions(expression).flatMap(within)];
}

/** The binding a place starts from, if it is one. */
function rootLocal(
  builder: Builder,
  place: Semantics.Expression,
): number | undefined {
  if (place.kind === "PathExpression") {
    return boundPlace(builder, place)?.local.index;
  }
  if (place.kind === "FieldAccessExpression") {
    return rootLocal(builder, place.object);
  }
  if (place.kind === "IndexExpression") {
    return rootLocal(builder, place.object);
  }
  return undefined;
}

/** Notes what is moved in `operand` from a binding that `later` assigns to,
 * which has to be given up before the assignment runs. */
export function noteReassigned(
  builder: Builder,
  operand: Semantics.Expression,
  later: readonly Semantics.Expression[],
): void {
  const assigned = new Set(
    later.flatMap(within).flatMap((each) => {
      if (each.kind !== "AssignExpression") return [];
      return [rootLocal(builder, each.lhs)];
    }),
  );
  for (const each of within(operand)) {
    const local = rootLocal(builder, each);
    if (local !== undefined && assigned.has(local)) {
      builder.handedAtOnce.add(each.tokenId);
    }
  }
}
