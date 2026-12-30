/** The value an assignment stores, and the type it gives a `let` that had
 * neither a value nor a type. */

import { isSome, none, some, type Option } from "../option.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";
import { emitError, getType, resolve } from "./context.js";
import { checkPosLiteralRange } from "./literals.js";
import type { AnalysisContext } from "./model.js";
import { bareTypeName, describeType } from "./names.js";
import { reconcileExpressionType } from "./reconcile.js";

/** Analyzes `expression`, against `expected` when there is one. */
type Check = (
  ctx: AnalysisContext,
  expression: Parser.Expression,
  expected: Option<Semantics.Type>,
) => Semantics.Expression;

/** Records a `let` that is waiting for an assignment to give it a type. */
export function noteUntypedLet(
  ctx: AnalysisContext,
  statement: Parser.LetStatement,
): void {
  const { pattern, type, initializer } = statement;
  if (isSome(type) || isSome(initializer)) return;
  if (pattern.kind !== "BindingPattern") return;
  const variable = resolve(ctx, pattern.name.text);
  if (!isSome(variable) || !isSome(variable.value.declaration)) return;
  ctx.untypedLets.set(variable.value.declaration.value, none());
}

interface Untyped {
  readonly name: string;
  readonly declaration: number;
}

function untypedTarget(
  ctx: AnalysisContext,
  lhs: Semantics.Expression,
): Option<Untyped> {
  if (lhs.kind !== "PathExpression") return none();
  const { segments } = lhs.path;
  if (segments.length !== 1) return none();
  const [name] = segments;
  if (name === undefined) return none();
  const variable = resolve(ctx, name);
  if (!isSome(variable) || !isSome(variable.value.declaration)) return none();
  const declaration = variable.value.declaration.value;
  const awaiting = ctx.untypedLets.get(declaration);
  if (awaiting === undefined || isSome(awaiting)) return none();
  return some({ name, declaration });
}

/** Gives the binding `type` wherever it is read from here on. */
function adopt(
  ctx: AnalysisContext,
  untyped: Untyped,
  type: Semantics.Type,
): void {
  const { name, declaration } = untyped;
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const frame = ctx.frames[i];
    const variable = frame?.vars.get(name);
    if (frame === undefined || variable === undefined) continue;
    frame.vars.set(name, { ...variable, type });
    ctx.untypedLets.set(declaration, some(type));
    return;
  }
}

function withInferredType(
  ctx: AnalysisContext,
  statement: Semantics.Statement,
): Semantics.Statement {
  if (statement.kind !== "LetStatement") return statement;
  const { pattern } = statement;
  if (pattern.kind !== "BindingPattern") return statement;
  const inferred = ctx.untypedLets.get(pattern.name.tokenId);
  if (inferred === undefined) return statement;
  if (!isSome(inferred)) {
    const name = pattern.name.text;
    const kind = "SemTypeAnnotationNeeded";
    emitError(ctx, { kind, name }, pattern.name.tokenId);
    return statement;
  }
  return { ...statement, pattern: { ...pattern, type: inferred.value } };
}

/** The statements of a block, once everything that could assign to their
 * `let`s has been read. What reads a binding's declared type, ownership and
 * the MIR, then sees the one it was given. */
export function withInferredTypes(
  ctx: AnalysisContext,
  statements: readonly Semantics.Statement[],
): Semantics.Statement[] {
  return statements.map((statement) => withInferredType(ctx, statement));
}

interface Assigned {
  readonly lhs: Semantics.Expression;
  readonly rhs: Semantics.Expression;
}

/** An empty array says nothing about its elements. */
function checkElements(
  ctx: AnalysisContext,
  value: Semantics.Expression,
  tokenId: number,
): Semantics.Type {
  if (value.kind !== "ArrayExpression" || value.elements.length > 0) {
    return getType(value);
  }
  const elementType = emitError(
    ctx,
    { kind: "SemCannotInferEmptyArrayElementType" },
    tokenId,
  );
  return { kind: "ArrayType", elementType, length: 0 };
}

/** A value that already failed still settles the type, so that the binding is
 * not reported a second time for lacking one. */
function firstAssigned(
  ctx: AnalysisContext,
  lhs: Semantics.Expression,
  untyped: Untyped,
  rhs: Semantics.Expression,
): Assigned {
  const type = checkElements(ctx, rhs, lhs.tokenId);
  adopt(ctx, untyped, type);
  if (rhs.kind === "IntLiteral") checkPosLiteralRange(ctx, rhs, type);
  return { lhs: { ...lhs, type }, rhs };
}

export function analyzeAssignedValue(
  ctx: AnalysisContext,
  lhs: Semantics.Expression,
  assignment: Parser.AssignExpression,
  check: Check,
): Assigned {
  const untyped = untypedTarget(ctx, lhs);
  if (isSome(untyped)) {
    const rhs = check(ctx, assignment.rhs, none());
    return firstAssigned(ctx, lhs, untyped.value, rhs);
  }
  const lhsType = getType(lhs);
  // An assignment through a `dyn` place is rejected, and stays unchecked: the
  // place has no assignable storage whatever the value's type, so a type
  // mismatch on top would just be noise.
  if (lhs.kind === "DereferenceExpression" && lhsType.kind === "DynType") {
    const trait = bareTypeName(lhsType.traitId);
    emitError(
      ctx,
      { kind: "SemAssignThroughDynPlace", trait },
      assignment.tokenId,
    );
    return { lhs, rhs: check(ctx, assignment.rhs, none()) };
  }
  // Checked against the place's type, as an initializer is against an
  // annotation, so that a mismatch is reported and a `dyn` rebind is boxed.
  const analyzed = check(ctx, assignment.rhs, some(lhsType));
  const { expr: rhs, mismatch } = reconcileExpressionType(
    ctx,
    analyzed,
    lhsType,
    assignment.tokenId,
  );
  if (mismatch) {
    const expected = describeType(lhsType);
    const found = describeType(getType(rhs));
    emitError(
      ctx,
      { kind: "SemAssignmentTypeMismatch", expected, found },
      assignment.tokenId,
    );
  }
  if (rhs.kind === "IntLiteral") checkPosLiteralRange(ctx, rhs, lhsType);
  return { lhs, rhs };
}
