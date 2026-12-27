import { assertNever } from "../assert.js";
import { type Option, isNone, isSome, none, some } from "../option.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";
import {
  emitError,
  lastPathSegment,
  resolveEnumDecl,
  resolveStructDecl,
} from "./context.js";
import type { AnalysisContext } from "./model.js";

/** A pattern reduced to what decides which values it matches. */
type Shape =
  | { readonly kind: "Any" }
  /** Matches some values, but which ones is not tracked (an integer literal,
   * a range), so no set of these ever covers a type. */
  | { readonly kind: "Partial" }
  | ConstructorShape
  | ArrayShape
  | { readonly kind: "Or"; readonly alternatives: readonly Shape[] };

/** One of the finitely many forms a type's values take: an enum variant, a
 * bool value, or a struct's only form. `siblings` names all of them. */
interface ConstructorShape {
  readonly kind: "Constructor";
  readonly name: string;
  readonly siblings: readonly string[];
  readonly fields: readonly Shape[];
}

/** An array pattern: elements from the front and, after a rest, from the back.
 * Without a rest, `front` holds all `length` elements. */
interface ArrayShape {
  readonly kind: "Array";
  readonly length: number;
  readonly front: readonly Shape[];
  readonly back: readonly Shape[];
}

/** The shapes of several values matched together, one per value. */
type Row = readonly Shape[];

const ANY: Shape = { kind: "Any" };
const PARTIAL: Shape = { kind: "Partial" };
const BOOL_NAMES: readonly string[] = ["true", "false"];

function wildcards(count: number): readonly Shape[] {
  return Array.from({ length: count }, () => ANY);
}

function literalShape(literal: Semantics.LiteralPattern["literal"]): Shape {
  return literal.kind === "BoolLiteral"
    ? {
        kind: "Constructor",
        name: String(literal.value),
        siblings: BOOL_NAMES,
        fields: [],
      }
    : PARTIAL;
}

function arrayShape(
  ctx: AnalysisContext,
  pattern: Semantics.SlicePattern,
): Shape {
  if (pattern.type.kind !== "ArrayType") return PARTIAL;
  const { length } = pattern.type;
  const front: Shape[] = [];
  const back: Shape[] = [];
  let restCount = 0;
  for (const element of pattern.elements) {
    if (element.kind === "RestPattern") {
      restCount += 1;
    } else {
      (restCount === 0 ? front : back).push(nestedShapeOf(ctx, element));
    }
  }
  // Several rests are ill-formed and already reported; matching everything
  // keeps that from causing a second diagnostic.
  if (restCount > 1) return ANY;
  const named = front.length + back.length;
  // Array length is static, so a pattern of the wrong arity never matches.
  const fits = restCount === 1 ? named <= length : named === length;
  return fits ? { kind: "Array", length, front, back } : PARTIAL;
}

function constructorShape(
  ctx: AnalysisContext,
  type: Semantics.Type,
  path: Parser.Path,
  fields: readonly Shape[],
): Shape {
  const enumDecl = resolveEnumDecl(ctx, type);
  if (isSome(enumDecl)) {
    return {
      kind: "Constructor",
      name: lastPathSegment(path),
      siblings: enumDecl.value.variants.map((variant) => variant.name.text),
      fields,
    };
  }
  return isSome(resolveStructDecl(ctx, type))
    ? { kind: "Constructor", name: "", siblings: [""], fields }
    : PARTIAL;
}

function namedFieldShapes(
  ctx: AnalysisContext,
  pattern: Semantics.StructPattern,
): readonly Shape[] {
  return pattern.ownerFields.map((owner) => {
    const field = pattern.fields.find((f) => f.name.text === owner.name);
    return field !== undefined && isSome(field.pattern)
      ? nestedShapeOf(ctx, field.pattern.value)
      : ANY;
  });
}

/** The shape of a pattern inside another. Alternatives that together match
 * every value are a wildcard: kept apart, each such position doubles the work
 * of checking coverage. */
function nestedShapeOf(
  ctx: AnalysisContext,
  pattern: Semantics.Pattern,
): Shape {
  const shape = shapeOf(ctx, pattern);
  if (shape.kind !== "Or") return shape;
  const rows = shape.alternatives.map((alternative): Row => [alternative]);
  return isUseful(rows, [ANY]) ? shape : ANY;
}

function shapeOf(ctx: AnalysisContext, pattern: Semantics.Pattern): Shape {
  switch (pattern.kind) {
    case "WildcardPattern":
      return ANY;
    case "BindingPattern":
      return isNone(pattern.subpattern) ? ANY : PARTIAL;
    case "LiteralPattern":
      return literalShape(pattern.literal);
    case "RangePattern":
    case "TuplePattern":
      return PARTIAL;
    case "SlicePattern":
      return arrayShape(ctx, pattern);
    case "PathPattern":
      return constructorShape(ctx, pattern.type, pattern.path, []);
    case "TupleStructPattern":
      return constructorShape(
        ctx,
        pattern.type,
        pattern.path,
        pattern.elements.map((element) => nestedShapeOf(ctx, element)),
      );
    case "StructPattern":
      return constructorShape(
        ctx,
        pattern.type,
        pattern.path,
        namedFieldShapes(ctx, pattern),
      );
    case "OrPattern":
      return {
        kind: "Or",
        alternatives: pattern.alternatives.map((alt) => shapeOf(ctx, alt)),
      };
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

/** `rows` with every row that starts with an or-pattern replaced by one row
 * per alternative. */
function splitAlternatives(rows: readonly Row[]): readonly Row[] {
  return rows.flatMap((row): readonly Row[] => {
    const [head, ...rest] = row;
    return head?.kind === "Or"
      ? splitAlternatives(head.alternatives.map((alt) => [alt, ...rest]))
      : [row];
  });
}

/** The rows that still apply once the first value is known to have a form that
 * no pattern in the first column names. */
function rowsMatchingAnything(rows: readonly Row[]): readonly Row[] {
  return rows.flatMap(([head, ...rest]) =>
    head?.kind === "Any" ? [rest] : [],
  );
}

/** The rows that still apply once the first value is known to be constructor
 * `name`, with that value replaced by its `arity` fields. A pattern with a
 * field count already reported as wrong is padded or cut to fit. */
function rowsMatchingConstructor(
  rows: readonly Row[],
  name: string,
  arity: number,
): readonly Row[] {
  return rows.flatMap(([head, ...rest]): readonly Row[] => {
    if (head?.kind === "Any") return [[...wildcards(arity), ...rest]];
    if (head?.kind !== "Constructor" || head.name !== name) return [];
    const missing = Math.max(arity - head.fields.length, 0);
    return [[...head.fields.slice(0, arity), ...wildcards(missing), ...rest]];
  });
}

/** Replaces a leading array with its elements. Only the first `front` and last
 * `back` are kept: no pattern looks at the others, and an array type can be
 * far too long to list. */
function rowsMatchingArray(
  rows: readonly Row[],
  front: number,
  back: number,
): readonly Row[] {
  return rows.flatMap(([head, ...rest]): readonly Row[] => {
    if (head?.kind === "Any") {
      return [[...wildcards(front + back), ...rest]];
    }
    if (head?.kind !== "Array") return [];
    const gap = front + back - head.front.length - head.back.length;
    return [[...head.front, ...wildcards(gap), ...head.back, ...rest]];
  });
}

function headsOf(rows: readonly Row[]): readonly Shape[] {
  return rows.flatMap((row) => row.slice(0, 1));
}

function isArrayUseful(
  rows: readonly Row[],
  candidate: Row,
  arrays: readonly ArrayShape[],
  length: number,
): boolean {
  const front = Math.max(...arrays.map((array) => array.front.length));
  const back = Math.max(...arrays.map((array) => array.back.length));
  // Past the array's own length the two ends overlap, so list every element.
  const [keptFront, keptBack] =
    front + back >= length ? [length, 0] : [front, back];
  return rowsMatchingArray([candidate], keptFront, keptBack).some((row) =>
    isUseful(rowsMatchingArray(rows, keptFront, keptBack), row),
  );
}

function isConstructorUseful(
  rows: readonly Row[],
  candidate: Row,
  name: string,
): boolean {
  const arity = Math.max(
    0,
    ...headsOf([...rows, candidate]).map((head) =>
      head.kind === "Constructor" && head.name === name
        ? head.fields.length
        : 0,
    ),
  );
  return rowsMatchingConstructor([candidate], name, arity).some((row) =>
    isUseful(rowsMatchingConstructor(rows, name, arity), row),
  );
}

/** {@link isUseful} for a candidate whose first pattern matches anything: one
 * form of the first value has to be found that the rows leave open. */
function isWildcardUseful(rows: readonly Row[], candidate: Row): boolean {
  const named = headsOf(rows).flatMap((head) =>
    head.kind === "Constructor" ? [head] : [],
  );
  const siblings = named[0]?.siblings ?? [];
  const isComplete =
    siblings.length > 0 &&
    siblings.every((name) => named.some((head) => head.name === name));
  return isComplete
    ? siblings.some((name) => isConstructorUseful(rows, candidate, name))
    : isUseful(rowsMatchingAnything(rows), candidate.slice(1));
}

/**
 * True when some combination of values matches `candidate` and none of `rows`.
 * Every coverage question is this one: an arm is reachable when it is useful
 * after the arms before it, and a match is exhaustive when a wildcard is not
 * useful after all of them. It works on one value at a time, replacing a
 * constructor by its fields until no values are left.
 */
function isUseful(unsplitRows: readonly Row[], candidate: Row): boolean {
  const [head, ...rest] = candidate;
  if (head === undefined) return unsplitRows.length === 0;
  if (head.kind === "Or") {
    return head.alternatives.some((alt) =>
      isUseful(unsplitRows, [alt, ...rest]),
    );
  }
  const rows = splitAlternatives(unsplitRows);
  if (head.kind === "Constructor") {
    return isConstructorUseful(rows, candidate, head.name);
  }
  const arrays = headsOf([...rows, candidate]).flatMap((shape) =>
    shape.kind === "Array" ? [shape] : [],
  );
  const [firstArray] = arrays;
  if (firstArray !== undefined && head.kind !== "Partial") {
    return isArrayUseful(rows, candidate, arrays, firstArray.length);
  }
  return head.kind === "Any"
    ? isWildcardUseful(rows, candidate)
    : isUseful(rowsMatchingAnything(rows), rest);
}

/** True when `pattern` matches every value of its type. */
export function isIrrefutablePattern(
  ctx: AnalysisContext,
  pattern: Semantics.Pattern,
): boolean {
  return !isUseful([[shapeOf(ctx, pattern)]], [ANY]);
}

/** Reports each arm that matches nothing the arms before it leave over. A
 * guarded arm may decline a value, so it covers nothing for later arms. */
export function checkUnreachableArms(
  ctx: AnalysisContext,
  arms: readonly Semantics.MatchArm[],
): void {
  const covered: Row[] = [];
  let hasCatchAll = false;
  for (const arm of arms) {
    const shape = shapeOf(ctx, arm.pattern);
    // A final catch-all is allowed even when the arms before it already cover
    // every value, unless one of them is a catch-all itself.
    const mayBeRedundant = shape.kind === "Any" && !hasCatchAll;
    if (!mayBeRedundant && !isUseful(covered, [shape])) {
      emitError(ctx, { kind: "SemUnreachablePattern" }, arm.tokenId);
    }
    if (isNone(arm.guard)) {
      covered.push([shape]);
      hasCatchAll = hasCatchAll || !isUseful([[shape]], [ANY]);
    }
  }
}

/** The forms of `type` worth naming in a diagnostic, or `none()` for a type
 * whose uncovered values are reported as `_`. */
function reportableNames(
  ctx: AnalysisContext,
  type: Semantics.Type,
): Option<readonly string[]> {
  const enumDecl = resolveEnumDecl(ctx, type);
  if (isSome(enumDecl)) {
    return some(enumDecl.value.variants.map((variant) => variant.name.text));
  }
  return type.kind === "PrimitiveBooleanType" ? some(BOOL_NAMES) : none();
}

function missingPatternNames(
  ctx: AnalysisContext,
  covered: readonly Row[],
  scrutineeType: Semantics.Type,
): readonly string[] {
  const names = reportableNames(ctx, scrutineeType);
  if (!isSome(names)) return isUseful(covered, [ANY]) ? ["_"] : [];
  const siblings = names.value;
  return siblings.filter((name) =>
    isUseful(covered, [{ kind: "Constructor", name, siblings, fields: [] }]),
  );
}

export function checkMatchExhaustiveness(
  ctx: AnalysisContext,
  matchExpr: Parser.MatchExpression,
  arms: readonly Semantics.MatchArm[],
  scrutineeType: Semantics.Type,
): void {
  const covered = arms.flatMap((arm): readonly Row[] =>
    isNone(arm.guard) ? [[shapeOf(ctx, arm.pattern)]] : [],
  );
  const missing = missingPatternNames(ctx, covered, scrutineeType);
  if (missing.length === 0) return;
  emitError(
    ctx,
    { kind: "SemNonExhaustivePatterns", missing: missing.join("`, `") },
    matchExpr.tokenId,
  );
}
