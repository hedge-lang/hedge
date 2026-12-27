import { assertNever } from "../assert.js";
import { isSome } from "../option.js";
import type * as Semantics from "./ast.js";

/**
 * The direct sub-expressions of `expression`, including those held in a
 * nested block's statements and a match arm. A nested function or impl is
 * not entered: `collectOwnedFunctions` visits each one on its own.
 */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
export function childExpressions(
  expression: Semantics.Expression,
): readonly Semantics.Expression[] {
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
      return [expression.value];
    case "RangeExpression":
      return [
        ...(isSome(expression.start) ? [expression.start.value] : []),
        ...(isSome(expression.end) ? [expression.end.value] : []),
      ];
    case "StructExpression":
      return [
        ...expression.fields.map((field) => field.value),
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
    case "Block":
      return [
        ...expression.statements.flatMap((statement) => {
          switch (statement.kind) {
            case "LetStatement":
              return isSome(statement.initializer)
                ? [statement.initializer.value]
                : [];
            case "ExpressionStatement":
              return [statement.expression];
            default:
              return [];
          }
        }),
        ...(isSome(expression.trailingExpression)
          ? [expression.trailingExpression.value]
          : []),
      ];
    case "PathExpression":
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

type ItemNode =
  Semantics.FunctionDef | Semantics.ImplDecl | Semantics.TraitDecl;

/**
 * Calls `onNode` for every `Function` (top-level, method body, or nested),
 * `Impl`, and `Trait` node anywhere in the program - at any expression
 * depth. Document order, with a method body visited
 * right before its own body is descended. Coherence makes even a block-local
 * `impl` program-wide, so its methods must emit and be ownership-checked the
 * same as a top-level one's.
 */
function eachItemNode(
  program: Semantics.Program,
  onNode: (node: ItemNode) => void,
): void {
  const visitBlock = (block: Semantics.Block): void => {
    visitStatements(block.statements);
    if (isSome(block.trailingExpression)) {
      visitExpression(block.trailingExpression.value);
    }
  };
  const visitExpression = (expr: Semantics.Expression): void => {
    if (expr.kind === "Block") {
      visitBlock(expr);
      return;
    }
    childExpressions(expr).forEach(visitExpression);
  };
  const visitStatements = (
    nodes: readonly (Semantics.Item | Semantics.Statement)[],
  ): void => {
    for (const node of nodes) {
      if (node.kind === "Function") {
        onNode(node);
        visitBlock(node.body);
      } else if (node.kind === "Impl" || node.kind === "Trait") {
        onNode(node);
        visitAssociatedConstValues(node, onNode);
        if (node.kind === "Impl") visitStatements(node.nestedImpls);
        for (const method of node.methodBodies) {
          onNode(method);
          visitBlock(method.body);
        }
      } else if (node.kind === "ExpressionStatement") {
        visitExpression(node.expression);
      } else if (node.kind === "LetStatement" && isSome(node.initializer)) {
        visitExpression(node.initializer.value);
      } else if (node.kind === "Static") {
        visitExpression(node.value);
      }
    }
  };
  visitStatements(program.items);

  function visitAssociatedConstValues(
    owner: Semantics.ImplDecl | Semantics.TraitDecl,
    report: (node: ItemNode) => void,
  ): void {
    // Associated consts are never emitted and an impl inside one is never
    // registered, so only its functions matter, for the ownership passes.
    for (const value of owner.associatedConstValues) {
      eachItemNode(
        { ...program, items: [constValueStatement(value)] },
        (node) => {
          if (node.kind === "Function") report(node);
        },
      );
    }
  }
}

function constValueStatement(
  expression: Semantics.Expression,
): Semantics.Statement {
  return {
    kind: "ExpressionStatement",
    tokenId: expression.tokenId,
    expression,
    type: { kind: "UnitType", tokenId: expression.tokenId },
  };
}

/**
 * Every `FunctionDef` the ownership passes should walk: the program's
 * top-level functions plus every trait/impl method body, at any nesting
 * depth (a method body may itself declare a nested `impl`).
 */
export function collectOwnedFunctions(
  program: Semantics.Program,
): readonly Semantics.FunctionDef[] {
  const functions: Semantics.FunctionDef[] = [];
  eachItemNode(program, (node) => {
    if (node.kind === "Function") functions.push(node);
  });
  return functions;
}

/**
 * Every `impl` and `trait` in the program with methods codegen must emit
 * (an impl's provided methods, a trait's default bodies), at any nesting
 * depth.
 */
export function collectMethodOwners(
  program: Semantics.Program,
): readonly (Semantics.ImplDecl | Semantics.TraitDecl)[] {
  const owners: (Semantics.ImplDecl | Semantics.TraitDecl)[] = [];
  eachItemNode(program, (node) => {
    if (node.kind !== "Function") owners.push(node);
  });
  return owners;
}
