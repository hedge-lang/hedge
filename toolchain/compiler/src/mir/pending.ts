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

/** Notes which of a call's or literal's operands a later one could throw past
 * with nothing else owning them: new values, and moves from a place that a later
 * one assigns over. A named binding otherwise has its flag for that. `borrowed`
 * is an operand that is not handed over. */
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
    if (!builder.needsDrop(each.type)) return [];
    // Only a place needs to know what is assigned later.
    if (
      !isNewValue(builder, each) &&
      !isReplaced(builder, each, assignedIn(builder, operands.slice(index + 1)))
    ) {
      return [];
    }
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

interface Path {
  readonly local: number;
  /** The fields stepped through. Any two elements may be the same one. */
  readonly steps: readonly string[];
}

/** Where a place starts and how it gets there, if it is one. */
function pathOf(
  builder: Builder,
  place: Semantics.Expression,
): Path | undefined {
  if (place.kind === "PathExpression") {
    const local = boundPlace(builder, place)?.local.index;
    return local === undefined ? undefined : { local, steps: [] };
  }
  if (place.kind === "FieldAccessExpression") {
    return stepped(builder, place.object, place.field.text);
  }
  if (place.kind === "IndexExpression") {
    return stepped(builder, place.object, "[]");
  }
  return undefined;
}

function stepped(
  builder: Builder,
  object: Semantics.Expression,
  step: string,
): Path | undefined {
  const path = pathOf(builder, object);
  if (path === undefined) return undefined;
  return { local: path.local, steps: [...path.steps, step] };
}

/** Whether assigning to `assigned` replaces what is at `moved`. */
function replaces(assigned: Path, moved: Path): boolean {
  if (assigned.local !== moved.local) return false;
  return assigned.steps.every((step, at) => step === moved.steps[at]);
}

/** The places that `expressions` assign to. */
function assignedIn(
  builder: Builder,
  expressions: readonly Semantics.Expression[],
): readonly Path[] {
  return expressions.flatMap(within).flatMap((each) => {
    if (each.kind !== "AssignExpression") return [];
    const path = pathOf(builder, each.lhs);
    return path === undefined ? [] : [path];
  });
}

/** Whether `expression` is a place that one of `assigned` replaces. */
function isReplaced(
  builder: Builder,
  expression: Semantics.Expression,
  assigned: readonly Path[],
): boolean {
  const moved = pathOf(builder, expression);
  if (moved === undefined) return false;
  return assigned.some((place) => replaces(place, moved));
}

/** Notes what is moved in `operand` from a place that `later` assigns over,
 * which has to be given up before the assignment runs. */
export function noteReassigned(
  builder: Builder,
  operand: Semantics.Expression,
  later: readonly Semantics.Expression[],
): void {
  const assigned = assignedIn(builder, later);
  if (assigned.length === 0) return;
  for (const each of within(operand)) {
    if (isReplaced(builder, each, assigned)) {
      builder.handedAtOnce.add(each.tokenId);
    }
  }
}
