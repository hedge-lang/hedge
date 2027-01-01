import { reserveLocalName } from "./rename.js";
import { tagComparison } from "./nodes.js";
import {
  methodCallWitnessArgs,
  resolvedMethodFreeFnName,
  resolvedWitnessParamName,
} from "./witnesses.js";
import type { JsimContext } from "./context.js";
import type { MethodTarget } from "../semantics/facts.js";
import { none, some } from "../option.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

export const ARITHMETIC_OPS = new Set<JSIM.BinaryOperator>([
  "Add",
  "Sub",
  "Mul",
  "Div",
  "Rem",
  "Shl",
  "Shr",
  "BitAnd",
  "BitXor",
  "BitOr",
]);

/** A struct/enum operand, a reference to one, or a generic parameter, that
 * reached lowering under `==`/`!=`/`-`/`!` resolved through a trait impl
 * (`PartialEq` or `Neg`/`Not`) - the capability table covers no such type,
 * so a clean analysis leaves no other possibility. */
export function isTraitDispatchOperandType(type: Semantics.Type): boolean {
  const operandType = type.kind === "ReferenceType" ? type.referent : type;
  return (
    operandType.kind === "StructType" ||
    operandType.kind === "EnumType" ||
    (operandType.kind === "NamedType" && operandType.path.segments.length === 1)
  );
}

/** The `x.<method>(y)`-shaped call a trait-dispatched binary comparison
 * lowers to: a concrete free function, a generic body's witness slot, or
 * (no resolved target - a type whose trait impl is not yet reachable) the
 * interim `left.<method>(right)` method call. Shared by `==`/`!=`'s `eq`
 * dispatch and the ordering operators' `partial_cmp` dispatch - the two
 * differ only in which method name they call. `tokenId` resolves a
 * `blanket` target's own bound witnesses (`methodCallWitnessArgs`) - a
 * no-op for every other target kind, since only `blanket` ever populates
 * that table for an operator dispatch. */
export function traitDispatchCall(
  ctx: JsimContext,
  target: MethodTarget | undefined,
  methodName: string,
  left: JSIM.Expression,
  right: JSIM.Expression,
  tokenId: number,
): JSIM.Expression {
  if (target?.kind === "free") {
    return {
      kind: "CallExpression",
      callee: {
        kind: "Identifier",
        value: resolvedMethodFreeFnName(ctx, target),
        type: none(),
      },
      arguments: [left, right, ...methodCallWitnessArgs(ctx, tokenId)],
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
      method: methodName,
      arguments: [left, right],
    };
  }
  return {
    kind: "MethodCallExpression",
    receiver: left,
    method: methodName,
    arguments: [right],
  };
}

/** The `Ordering` tags each ordering operator accepts - `<=`/`>=` need two,
 * since `PartialOrd` exposes only `partial_cmp`: deriving all four operators
 * from that single result, rather than requiring an impl to hand-write four
 * independently-checkable methods, is what makes a `lt`/`gt` disagreement
 * structurally impossible. */
const ORDERING_OPERATOR_TAGS: ReadonlyMap<
  Semantics.BinaryExpression["operator"],
  readonly string[]
> = new Map([
  ["Lt", ["Less"]],
  ["Gt", ["Greater"]],
  ["Le", ["Less", "Equal"]],
  ["Ge", ["Greater", "Equal"]],
]);

function orderingTagsFor(
  operator: Semantics.BinaryExpression["operator"],
): readonly string[] {
  const tags = ORDERING_OPERATOR_TAGS.get(operator);
  if (tags === undefined) {
    throw new Error(`ICE: no Ordering tags for operator ${operator}`);
  }
  return tags;
}

/** The trait method an arithmetic/bitwise/shift operator dispatches to once
 * resolved - `semantics/operators.ts`'s per-operator `OperatorTraitFallback`
 * literals mirror this same fixed mapping for diagnostics/witness-recording. */
export const ARITHMETIC_OPERATOR_METHODS: ReadonlyMap<
  Semantics.BinaryExpression["operator"],
  string
> = new Map([
  ["Add", "add"],
  ["Sub", "sub"],
  ["Mul", "mul"],
  ["Div", "div"],
  ["Rem", "rem"],
  ["BitAnd", "bitand"],
  ["BitOr", "bitor"],
  ["BitXor", "bitxor"],
  ["Shl", "shl"],
  ["Shr", "shr"],
]);

export const EQUALITY_OPERATORS: ReadonlySet<
  Semantics.BinaryExpression["operator"]
> = new Set(["Eq", "Ne"]);

export const RELATIONAL_OPERATORS: ReadonlySet<
  Semantics.BinaryExpression["operator"]
> = new Set(["Lt", "Gt", "Le", "Ge"]);

export function eitherOperandTraitDispatched(
  binExp: Semantics.BinaryExpression,
): boolean {
  return (
    isTraitDispatchOperandType(binExp.left.type) ||
    isTraitDispatchOperandType(binExp.right.type)
  );
}

/** The `v.neg()`/`v.not()`-shaped call a trait-dispatched unary `-`/`!`
 * lowers to: a concrete free function, a generic body's witness slot, or
 * (no resolved target) the interim `operand.<method>()` method call,
 * mirroring `traitDispatchCall`. */
export function unaryTraitDispatchCall(
  ctx: JsimContext,
  target: MethodTarget | undefined,
  methodName: "neg" | "not",
  operand: JSIM.Expression,
  tokenId: number,
): JSIM.Expression {
  if (target?.kind === "free") {
    return {
      kind: "CallExpression",
      callee: {
        kind: "Identifier",
        value: resolvedMethodFreeFnName(ctx, target),
        type: none(),
      },
      arguments: [operand, ...methodCallWitnessArgs(ctx, tokenId)],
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
      method: methodName,
      arguments: [operand],
    };
  }
  return {
    kind: "MethodCallExpression",
    receiver: operand,
    method: methodName,
    arguments: [],
  };
}

const COMPOUND_ASSIGN_METHOD_NAMES: ReadonlyMap<
  Semantics.CompoundAssignExpression["operator"],
  string
> = new Map([
  ["AddAssign", "add_assign"],
  ["SubAssign", "sub_assign"],
  ["MulAssign", "mul_assign"],
  ["DivAssign", "div_assign"],
  ["RemAssign", "rem_assign"],
  ["BitAndAssign", "bitand_assign"],
  ["BitOrAssign", "bitor_assign"],
  ["BitXorAssign", "bitxor_assign"],
  ["ShlAssign", "shl_assign"],
  ["ShrAssign", "shr_assign"],
]);

function compoundAssignMethodName(
  op: Semantics.CompoundAssignExpression["operator"],
): string {
  const name = COMPOUND_ASSIGN_METHOD_NAMES.get(op);
  if (name === undefined) {
    throw new Error(`ICE: no method name for compound-assign operator ${op}`);
  }
  return name;
}

/** `a += b` through an impl, which takes `a` by mutable reference. */
export function compoundAssignCall(
  ctx: JsimContext,
  { operator, lhs, tokenId }: Semantics.CompoundAssignExpression,
  left: JSIM.Expression,
  right: JSIM.Expression,
): JSIM.Expression {
  const target = ctx.facts.methodTargets.get(tokenId);
  // A value that is already a mutable reference is the cell itself.
  const isCell = lhs.type.kind === "ReferenceType";
  const receiver: JSIM.Expression =
    target === undefined || isCell
      ? left
      : { kind: "RefCellExpression", place: left };
  const method = compoundAssignMethodName(operator);
  return traitDispatchCall(ctx, target, method, receiver, right, tokenId);
}

/** Turns what `partial_cmp` returned into what the operator asks. */
export function orderingResult(
  ctx: JsimContext,
  call: JSIM.Expression,
  { operator, tokenId }: Semantics.BinaryExpression,
): JSIM.Expression {
  const tags = orderingTagsFor(operator);
  if (tags.length === 1) return tagComparison(ctx, call, tags, tokenId);
  const name = reserveLocalName(ctx, "ord");
  const result: JSIM.Expression = {
    kind: "Identifier",
    value: name,
    type: none(),
  };
  const test = tagComparison(ctx, result, tags, tokenId);
  return {
    kind: "CallExpression",
    callee: {
      kind: "ArrowFunctionExpression",
      params: [name],
      body: [{ kind: "ReturnStatement", value: some(test) }],
    },
    arguments: [call],
  };
}
