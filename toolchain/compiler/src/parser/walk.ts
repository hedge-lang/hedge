import { assertNever } from "../assert.js";
import { isSome, mapSome } from "../option.js";
import type { Block, Expression, IfExpression, Statement } from "./ast.js";

function statementExpressions(statement: Statement): readonly Expression[] {
  if (statement.kind === "ExpressionStatement") return [statement.expression];
  return statement.kind === "LetStatement" && isSome(statement.initializer)
    ? [statement.initializer.value]
    : [];
}

/**
 * The direct sub-expressions of `expression`, including those held in a
 * nested block's statements and a match arm. An item declared in a block is
 * not entered; a caller that wants those handles `Block` itself.
 */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
export function childExpressions(
  expression: Expression,
): readonly Expression[] {
  switch (expression.kind) {
    case "CallExpression":
      return [expression.callee, ...expression.arguments];
    case "MethodCallExpression":
      return [expression.receiver, ...expression.arguments];
    case "AssignExpression":
    case "CompoundAssignExpression":
      return [expression.lhs, expression.rhs];
    case "BinaryExpression":
      return [expression.left, expression.right];
    case "UnaryExpression":
    case "ReferenceExpression":
    case "DereferenceExpression":
      return [expression.operand];
    case "FieldAccessExpression":
      return [expression.object];
    case "IndexExpression":
      return [expression.object, expression.index];
    case "TupleExpression":
    case "ArrayExpression":
      return expression.elements;
    case "ArrayRepeatExpression":
      return [expression.value, expression.count];
    case "RangeExpression":
      return [
        ...(isSome(expression.start) ? [expression.start.value] : []),
        ...(isSome(expression.end) ? [expression.end.value] : []),
      ];
    case "StructExpression":
      return [
        ...expression.fields.flatMap((field) =>
          isSome(field.value) ? [field.value.value] : [],
        ),
        ...(isSome(expression.base) ? [expression.base.value] : []),
      ];
    case "IfExpression":
      return [
        expression.condition,
        expression.thenBranch,
        ...(isSome(expression.elseBranch) ? [expression.elseBranch.value] : []),
      ];
    case "LetExpression":
      return [expression.scrutinee];
    case "MatchExpression":
      return [
        expression.scrutinee,
        ...expression.arms.flatMap((arm) => [
          ...(isSome(arm.guard) ? [arm.guard.value] : []),
          arm.body,
        ]),
      ];
    case "WhileExpression":
      return [expression.condition, expression.body];
    case "Block":
      return [
        ...expression.statements.flatMap(statementExpressions),
        ...(isSome(expression.trailingExpression)
          ? [expression.trailingExpression.value]
          : []),
      ];
    case "PathExpression":
    case "Identifier":
    case "StringLiteral":
    case "IntLiteral":
    case "FloatLiteral":
    case "BoolLiteral":
    case "CharLiteral":
      return [];
    default:
      return assertNever(
        expression,
        `Unexpected expression: ${JSON.stringify(expression)}`,
      );
  }
}

/** How {@link mapChildExpressions} rewrites each child. Blocks are separate
 * because some positions (an `if` branch) hold only a block. */
export interface ExpressionMapper {
  readonly expression: (expression: Expression) => Expression;
  readonly block: (block: Block) => Block;
}

function mapIfExpression(
  expression: IfExpression,
  mapper: ExpressionMapper,
): IfExpression {
  return {
    ...expression,
    condition: mapper.expression(expression.condition),
    thenBranch: mapper.block(expression.thenBranch),
    elseBranch: mapSome(expression.elseBranch, (branch) =>
      branch.kind === "IfExpression"
        ? mapIfExpression(branch, mapper)
        : mapper.block(branch),
    ),
  };
}

/** `expression` with each direct sub-expression replaced by `mapper`'s result
 * for it: the rewriting counterpart of {@link childExpressions}. */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
export function mapChildExpressions(
  expression: Expression,
  mapper: ExpressionMapper,
): Expression {
  const map = mapper.expression;
  switch (expression.kind) {
    case "CallExpression":
      return {
        ...expression,
        callee: map(expression.callee),
        arguments: expression.arguments.map(map),
      };
    case "MethodCallExpression":
      return {
        ...expression,
        receiver: map(expression.receiver),
        arguments: expression.arguments.map(map),
      };
    case "AssignExpression":
    case "CompoundAssignExpression":
      return {
        ...expression,
        lhs: map(expression.lhs),
        rhs: map(expression.rhs),
      };
    case "BinaryExpression":
      return {
        ...expression,
        left: map(expression.left),
        right: map(expression.right),
      };
    case "UnaryExpression":
    case "ReferenceExpression":
    case "DereferenceExpression":
      return { ...expression, operand: map(expression.operand) };
    case "FieldAccessExpression":
      return { ...expression, object: map(expression.object) };
    case "IndexExpression":
      return {
        ...expression,
        object: map(expression.object),
        index: map(expression.index),
      };
    case "TupleExpression":
    case "ArrayExpression":
      return { ...expression, elements: expression.elements.map(map) };
    case "ArrayRepeatExpression":
      return {
        ...expression,
        value: map(expression.value),
        count: map(expression.count),
      };
    case "RangeExpression":
      return {
        ...expression,
        start: mapSome(expression.start, map),
        end: mapSome(expression.end, map),
      };
    case "StructExpression":
      return {
        ...expression,
        fields: expression.fields.map((field) => ({
          ...field,
          value: mapSome(field.value, map),
        })),
        base: mapSome(expression.base, map),
      };
    case "IfExpression":
      return mapIfExpression(expression, mapper);
    case "LetExpression":
      return { ...expression, scrutinee: map(expression.scrutinee) };
    case "MatchExpression":
      return {
        ...expression,
        scrutinee: map(expression.scrutinee),
        arms: expression.arms.map((arm) => ({
          ...arm,
          guard: mapSome(arm.guard, map),
          body: map(arm.body),
        })),
      };
    case "WhileExpression":
      return {
        ...expression,
        condition: map(expression.condition),
        body: mapper.block(expression.body),
      };
    case "Block":
      return mapper.block(expression);
    case "PathExpression":
    case "Identifier":
    case "StringLiteral":
    case "IntLiteral":
    case "FloatLiteral":
    case "BoolLiteral":
    case "CharLiteral":
      return expression;
    default:
      return assertNever(
        expression,
        `Unexpected expression: ${JSON.stringify(expression)}`,
      );
  }
}
