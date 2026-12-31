import type { DisposableField } from "../semantics/facts.js";
import { resolveSpan } from "./parts/span.js";
import type { JsimContext } from "./context.js";
import { isSome, none, some } from "../option.js";
import { assert, assertNever } from "../assert.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/**
 * `compilePatternInto` may produce a real conditional even for a pattern
 * `let` treats as irrefutable (see `lowerDestructuringLetStatement`). A
 * `guardedBy`-produced `if` with no `else` is match's fallthrough shape,
 * meaningless for `let` - a false condition would silently skip the
 * bindings, leaving referenced names undefined. This recursively fills in
 * a throw wherever an `else` is missing. The common (genuinely
 * irrefutable) case has no conditionals at all, so this is a no-op walk.
 */
export function withRefutablePatternThrow(
  stmts: readonly JSIM.Statement[],
): JSIM.Statement[] {
  return fillMissingElseBranch(stmts, [
    { kind: "ThrowStatement", message: "refutable pattern did not match" },
  ]);
}

/** Recursively fills in `elseBranch` wherever `compilePatternInto` left one
 * missing. See `withRefutablePatternThrow`/`jsimIfLetStatement` for what
 * "on mismatch" means in each. */
export function fillMissingElseBranch(
  stmts: readonly JSIM.Statement[],
  onMismatch: readonly JSIM.Statement[],
): JSIM.Statement[] {
  return stmts.map((stmt): JSIM.Statement => {
    if (stmt.kind === "IfStatement" && !isSome(stmt.elseBranch)) {
      return {
        ...stmt,
        thenBranch: fillMissingElseBranch(stmt.thenBranch, onMismatch),
        elseBranch: some([...onMismatch]),
      };
    }
    return stmt;
  });
}

/** A JS expression string constructing the `Ordering` tagged object
 * `variantTagCondition` reads `.tag` off of, for one of the three
 * comparison outcomes - matches the shape a real `Ordering::<Variant>`
 * construction renders to (`jsimEnumUnitVariantConstruction`'s
 * `StructExpression` node, through `structDisposer`'s empty-fields case),
 * so a primitive witness's `partial_cmp` result is indistinguishable from
 * a hand-written impl's. */
export function orderingTagLiteral(tag: string): string {
  return `{tag: "${tag}", [Symbol.dispose]() {}}`;
}

export function jsimBranchHasResult(
  branch: Semantics.Block | Semantics.IfExpression,
): boolean {
  if (branch.kind === "IfExpression") {
    return (
      jsimBranchHasResult(branch.thenBranch) ||
      (isSome(branch.elseBranch) &&
        jsimBranchHasResult(branch.elseBranch.value))
    );
  }
  return isSome(branch.trailingExpression);
}

export function jsimField(
  object: JSIM.Expression,
  field: string,
): JSIM.Expression {
  return { kind: "FieldAccessExpression", object, field };
}

/** The view a slice pattern's rest binding (`..tail`) binds to - see
 * `JSIM.ArraySliceViewExpression` for the codegen split this defers to. */
export function jsimArraySliceView(
  source: JSIM.Expression,
  start: number,
  length: number,
  sourceLength: number,
): JSIM.Expression {
  return {
    kind: "ArraySliceViewExpression",
    source,
    start,
    length,
    sourceLength,
  };
}

export function jsimEnumTagField(variantName: string): JSIM.StructField {
  return {
    kind: "StructField",
    name: "tag",
    value: some({ kind: "StringLiteral", value: variantName }),
  };
}

const ENUM_DATA_FIELD_NAME = "data";

/**
 * The tagged wrapper disposes its payload as a whole; the payload object or
 * array in turn disposes whatever it owns, so a variant needs exactly one
 * entry here regardless of how many fields it carries.
 */
export const ENUM_PAYLOAD_DISPOSABLE_FIELDS: readonly DisposableField[] = [
  { name: ENUM_DATA_FIELD_NAME, abstract: false },
];

export function jsimEnumDataField(value: JSIM.Expression): JSIM.StructField {
  return {
    kind: "StructField",
    name: ENUM_DATA_FIELD_NAME,
    value: some(value),
  };
}

/**
 * Appends the throw only when `chain` isn't already guaranteed to return -
 * a trailing `ReturnStatement` (vs. `IfStatement`) proves every arm was
 * unconditional, avoiding dead code after it.
 */
export function withDefenseInDepthThrow(
  chain: readonly JSIM.Statement[],
): JSIM.Statement[] {
  if (chain.at(-1)?.kind === "ReturnStatement") return [...chain];
  return [...chain, { kind: "ThrowStatement", message: "unreachable" }];
}

export function variantTagCondition(
  ctx: JsimContext,
  valueExpr: JSIM.Expression,
  tag: string,
  tokenId: number,
): JSIM.Expression {
  return jsimBinaryExpression(
    ctx,
    "Eq",
    jsimFieldAccess(valueExpr, "tag"),
    { kind: "StringLiteral", value: tag },
    tokenId,
  );
}

export function jsimFieldAccess(
  object: JSIM.Expression,
  field: string,
): JSIM.Expression {
  return { kind: "FieldAccessExpression", object, field };
}

export function jsimBinaryExpression(
  ctx: JsimContext,
  operator: JSIM.BinaryOperator,
  left: JSIM.Expression,
  right: JSIM.Expression,
  tokenId: number,
): JSIM.Expression {
  return {
    kind: "BinaryExpression",
    operator,
    left,
    right,
    numericKind: none(),
    span: resolveSpan(ctx.tokens, tokenId, tokenId),
  };
}

export function makeSpread(expression: JSIM.Expression): JSIM.SpreadExpression {
  return { kind: "SpreadExpression", expression };
}

function getBasePrefix(base: 2 | 8 | 10 | 16): "0b" | "0o" | "0x" | "" {
  switch (base) {
    case 2:
      return "0b";
    case 8:
      return "0o";
    case 16:
      return "0x";
    case 10:
      return "";
    default:
      assertNever(base);
  }
}

export function jsimIntLiteral({
  base,
  value,
  type,
}: Semantics.IntLiteral): JSIM.Expression {
  const basePrefix = getBasePrefix(base);
  const isBigInt =
    type.kind === "PrimitiveI64Type" || type.kind === "PrimitiveU64Type";
  const numStr = String(BigInt(basePrefix + value));
  return { kind: "NumberLiteral", value: isBigInt ? numStr + "n" : numStr };
}

export function tagComparison(
  ctx: JsimContext,
  value: JSIM.Expression,
  tags: readonly string[],
  tokenId: number,
): JSIM.Expression {
  const [first, ...rest] = tags.map((tag) =>
    variantTagCondition(ctx, value, tag, tokenId),
  );
  assert(first !== undefined, "ICE: tagComparison called with no tags");
  return rest.reduce(
    (acc, condition) =>
      jsimBinaryExpression(ctx, "Or", acc, condition, tokenId),
    first,
  );
}
