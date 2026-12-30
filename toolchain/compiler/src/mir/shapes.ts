/** What an expression or type is, decided without lowering anything. */

import { isSome, none, some, type Option } from "../option.js";
import {
  type BinaryOperator,
  type Fields,
  type Place,
  type OrderingOperator,
  type Projection,
  type Rvalue,
  type Operand,
} from "./ast.js";
import { type Evaluated } from "./builder.js";
import type * as Semantics from "../semantics/ast.js";

/** `place`, seen through however many references `type` wraps it in. */
export function throughReferences(
  place: Place,
  type: Semantics.Type,
): { readonly place: Place; readonly type: Semantics.Type } {
  if (type.kind !== "ReferenceType") return { place, type };
  return throughReferences(project(place, { kind: "Deref" }), type.referent);
}

export function project(place: Place, projection: Projection): Place {
  return {
    local: place.local,
    projections: [...place.projections, projection],
  };
}

export function referenceTo(
  referent: Semantics.Type,
  mutable: boolean,
  tokenId: number,
): Semantics.ReferenceType {
  return {
    kind: "ReferenceType",
    tokenId,
    mutable,
    lifetime: none(),
    referent,
  };
}

export function construct(path: string, fields: Fields): Evaluated {
  const value: Rvalue = { kind: "Construct", path, fields };
  return { kind: "Rvalue", value, mayThrow: false };
}

/** The path a call builds, if its callee is a constructor. */
export function constructorPath(
  expression: Semantics.CallExpression,
): Option<string> {
  const { callee, type } = expression;
  if (callee.kind !== "PathExpression") return none();
  const isStruct = callee.type.kind === "StructType";
  const isVariant = type.kind === "EnumType" && callee.type.kind === "UnitType";
  if (!isStruct && !isVariant) return none();
  return some(callee.path.segments.join("::"));
}

/** Whether an operator on `type` runs an impl's method. */
export function callsImpl(type: Semantics.Type): boolean {
  return (
    type.kind === "StructType" ||
    type.kind === "EnumType" ||
    type.kind === "NamedType" ||
    type.kind === "Projection"
  );
}

export function referent(type: Semantics.Type): Semantics.Type {
  if (type.kind !== "ReferenceType") return type;
  return referent(type.referent);
}

export const ORDERING_OPERATORS: ReadonlyMap<string, OrderingOperator> =
  new Map([
    ["Lt", "Lt"],
    ["Gt", "Gt"],
    ["Le", "Le"],
    ["Ge", "Ge"],
  ]);

export function isComparison(
  operator: Semantics.BinaryExpression["operator"],
): boolean {
  return (
    operator === "Eq" || operator === "Ne" || ORDERING_OPERATORS.has(operator)
  );
}

/** A literal built out of other values. */
export type PartsLiteral =
  | Semantics.RangeExpression
  | Semantics.TupleExpression
  | Semantics.StructExpression
  | Semantics.ArrayExpression
  | Semantics.ArrayRepeatExpression;

export function isLiteralOfParts(
  expression: Semantics.Expression,
): expression is PartsLiteral {
  // Unit is a constant, not a tuple of nothing.
  if (expression.kind === "TupleExpression") {
    return expression.type.kind !== "UnitType";
  }
  return (
    expression.kind === "RangeExpression" ||
    expression.kind === "StructExpression" ||
    expression.kind === "ArrayExpression" ||
    expression.kind === "ArrayRepeatExpression"
  );
}

export function isShortCircuit(
  expression: Semantics.Expression,
): expression is Semantics.BinaryExpression {
  return (
    expression.kind === "BinaryExpression" &&
    (expression.operator === "And" || expression.operator === "Or")
  );
}

export function branches(expression: Semantics.Expression): boolean {
  return (
    expression.kind === "IfExpression" ||
    expression.kind === "Block" ||
    expression.kind === "MatchExpression" ||
    expression.kind === "AssignExpression" ||
    expression.kind === "CompoundAssignExpression" ||
    isShortCircuit(expression)
  );
}

export const COMPOUND_OPERATORS: ReadonlyMap<
  Semantics.CompoundAssignExpression["operator"],
  BinaryOperator
> = new Map([
  ["AddAssign", "Add"],
  ["SubAssign", "Sub"],
  ["MulAssign", "Mul"],
  ["DivAssign", "Div"],
  ["RemAssign", "Rem"],
  ["BitAndAssign", "BitAnd"],
  ["BitOrAssign", "BitOr"],
  ["BitXorAssign", "BitXor"],
  ["ShlAssign", "Shl"],
  ["ShrAssign", "Shr"],
]);

/** The first top-level `Ordering` is the prelude's, which precedes the
 * program's own items. */
export function orderingType(
  program: Semantics.Program,
): Option<Semantics.Type> {
  for (const item of program.items) {
    if (item.kind === "Enum" && item.name.text === "Ordering") {
      return some(item.type);
    }
  }
  return none();
}

export function isDeclaration(statement: Semantics.Statement): boolean {
  return (
    statement.kind !== "LetStatement" &&
    statement.kind !== "ExpressionStatement"
  );
}

/** The last reference followed in looking through `type`, if it is one. */
export function innermostReference(
  type: Semantics.Type,
): Option<Semantics.ReferenceType> {
  if (type.kind !== "ReferenceType") return none();
  const inner = innermostReference(type.referent);
  if (isSome(inner)) return inner;
  return some(type);
}

export function named(name: string): Operand {
  return { kind: "Const", value: name };
}

export function structsByName(
  decls: readonly (Semantics.StructDecl | Semantics.EnumDecl)[],
): ReadonlyMap<string, Semantics.StructDecl> {
  const byName = new Map<string, Semantics.StructDecl>();
  for (const decl of decls) {
    if (decl.kind === "Struct" && decl.type.kind === "StructType") {
      byName.set(decl.type.name, decl);
    }
  }
  return byName;
}
