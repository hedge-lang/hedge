/**
 * @module
 *
 * A value is handed over only once everything it is handed over with has been
 * evaluated: a later operand may throw, and the value is still owned then.
 */

import { isSome, mapSome } from "../option.js";
import type * as JSIM from "./ast.js";

function cannotThrow(expression: JSIM.Expression): boolean {
  switch (expression.kind) {
    case "BooleanLiteral":
    case "StringLiteral":
    case "NumberLiteral":
    case "Identifier":
      return true;
    case "FieldAccessExpression":
      return cannotThrow(expression.object);
    case "ClearFlagsExpression":
      return !expression.after && cannotThrow(expression.value);
    default:
      return false;
  }
}

interface Clears {
  readonly flags: readonly string[];
  readonly slots: readonly JSIM.Expression[];
}

interface Lifted {
  readonly clears: Clears;
  readonly value: JSIM.Expression;
}

function joined(all: readonly Clears[]): Clears {
  return {
    flags: all.flatMap(({ flags }) => flags),
    slots: all.flatMap(({ slots }) => slots),
  };
}

function isEmpty({ flags, slots }: Clears): boolean {
  return flags.length === 0 && slots.length === 0;
}

/** Takes out the clears of the values `expression` is built from. A call has
 * already been handed its own. */
function lift(expression: JSIM.Expression): Lifted {
  if (expression.kind === "ClearFlagsExpression" && !expression.fixed) {
    const inner = lift(expression.value);
    const clears = joined([expression, inner.clears]);
    return { clears, value: inner.value };
  }
  const found: Clears[] = [];
  const value = overOperands(expression, (operands) =>
    operands.map((operand) => {
      const lifted = lift(operand);
      found.push(lifted.clears);
      return lifted.value;
    }),
  );
  return { clears: joined(found), value };
}

type OnOperands = (
  operands: readonly JSIM.Expression[],
) => readonly JSIM.Expression[];

/** Rebuilds a literal from its operands, in the order they are evaluated.
 * Anything else is left as it is. */
function overOperands(
  expression: JSIM.Expression,
  rebuild: OnOperands,
): JSIM.Expression {
  if (expression.kind === "ArrayExpression") {
    return { ...expression, elements: rebuild(expression.elements) };
  }
  if (expression.kind === "TupleExpression") {
    return { ...expression, elements: rebuild(expression.elements) };
  }
  if (expression.kind === "StructExpression") {
    return overFields(expression, rebuild);
  }
  if (expression.kind === "FieldAccessExpression") {
    const [object = expression.object] = rebuild([expression.object]);
    return { ...expression, object };
  }
  return expression;
}

function fieldValue(
  field: JSIM.StructExpression["fields"][number],
): JSIM.Expression[] {
  if (field.kind === "SpreadExpression") return [field.expression];
  return isSome(field.value) ? [field.value.value] : [];
}

function overFields(
  expression: JSIM.StructExpression,
  rebuild: OnOperands,
): JSIM.StructExpression {
  const rebuilt = rebuild(expression.fields.flatMap(fieldValue)).values();
  const next = (old: JSIM.Expression): JSIM.Expression =>
    rebuilt.next().value ?? old;
  const fields = expression.fields.map((field) => {
    if (field.kind === "SpreadExpression") {
      return { ...field, expression: next(field.expression) };
    }
    return { ...field, value: mapSome(field.value, next) };
  });
  return { ...expression, fields };
}

/** A literal inside a literal was not necessarily lowered as an expression of
 * its own, so its clears are still where its values are. */
function deferWithin(operand: JSIM.Expression): JSIM.Expression {
  return overOperands(operand, defer);
}

function lastThatMayThrow(operands: readonly JSIM.Expression[]): number {
  return operands.reduce((found, operand, at) => {
    if (cannotThrow(operand)) return found;
    return at;
  }, -1);
}

/** Moves each operand's clears past the last operand, where a later one may
 * throw. */
function defer(nested: readonly JSIM.Expression[]): readonly JSIM.Expression[] {
  const operands = nested.map(deferWithin);
  const unsafe = lastThatMayThrow(operands);
  const found: Clears[] = [];
  const held = operands.map((operand, at) => {
    if (at >= unsafe) return operand;
    const lifted = lift(operand);
    found.push(lifted.clears);
    return lifted.value;
  });
  const clears = joined(found);
  const last = held.at(-1);
  if (isEmpty(clears) || last === undefined) return operands;
  const cleared: JSIM.ClearFlagsExpression = {
    kind: "ClearFlagsExpression",
    ...clears,
    fixed: false,
    value: last,
    // A slot may be read by `value` itself.
    after: clears.slots.length > 0 || !cannotThrow(last),
  };
  return [...held.slice(0, -1), cleared];
}

export function deferClears(expression: JSIM.Expression): JSIM.Expression {
  if (expression.kind === "CallExpression") {
    return { ...expression, arguments: defer(expression.arguments) };
  }
  if (expression.kind === "MethodCallExpression") {
    const [receiver = expression.receiver, ...rest] = defer([
      expression.receiver,
      ...expression.arguments,
    ]);
    return { ...expression, receiver, arguments: rest };
  }
  return overOperands(expression, defer);
}
