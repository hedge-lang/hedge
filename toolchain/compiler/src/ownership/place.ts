import type { BindingId } from "./control-flow-graph.js";
import { assertNever } from "../assert.js";
import type * as Semantics from "../semantics/ast.js";

/**
 * A single step in a place's projection chain, applied outward from the
 * base: `(*r).field` is `r`'s base with projections
 * `[Deref, Field("field")]`. `Index` deliberately carries no expression - conflict-checking
 * never needs to compare two index values (dynamic indices are never
 * statically provable distinct; see `placesOverlap`), and the borrow-check
 * pass has no use for the index expression's own runtime value.
 */
export type Projection =
  | { readonly kind: "Field"; readonly name: string }
  | { readonly kind: "Index" }
  | { readonly kind: "Deref" }
  | { readonly kind: "Element"; readonly position: number }
  | { readonly kind: "Range"; readonly start: number; readonly end: number };

/** A place's base identifier plus its projection chain, independent of whether the base resolved to a tracked `BindingId` - the shape `placeOf` produces and `describePlace`/`placesOverlap` consume. */
export interface PlacePath {
  readonly baseName: string;
  readonly projections: readonly Projection[];
}

/** A place written in source, which also knows which use names its base. */
export interface SourcePlace extends PlacePath {
  readonly rootTokenId: number;
}

/** A `PlacePath` whose base has also been resolved to the `BindingId` it refers to at the point of borrow (see `resolveBorrowBases`), or `undefined` if it didn't resolve to a tracked local binding. */
export interface Place extends PlacePath {
  readonly baseId: BindingId | undefined;
}

/**
 * Flatten a borrow operand's expression tree into its base identifier and
 * projection chain, or `undefined` if `expr` isn't a place expression at
 * all (mirrors `semantics/places.ts`'s `isBorrowablePlace`, which already
 * guarantees every `&`/`&mut` operand reaching this pass is one). Projections
 * are discovered outer-to-inner while descending toward the base, so they're
 * collected in reverse application order and reversed once before returning.
 * Field and index access through a reference dereferences it implicitly, so
 * that step is recorded as the same `Deref` an explicit `*` produces.
 */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
export function placeOf(expr: Semantics.Expression): SourcePlace | undefined {
  const projections: Projection[] = [];
  let current = expr;
  for (;;) {
    switch (current.kind) {
      case "PathExpression": {
        const { segments } = current.path;
        const baseName = segments.length === 1 ? segments[0] : undefined;
        if (baseName === undefined) {
          return undefined;
        }
        projections.reverse();
        return { baseName, projections, rootTokenId: current.tokenId };
      }
      case "FieldAccessExpression":
        projections.push({ kind: "Field", name: current.field.text });
        pushImplicitDeref(current.object, projections);
        current = current.object;
        continue;
      case "IndexExpression":
        projections.push({ kind: "Index" });
        pushImplicitDeref(current.object, projections);
        current = current.object;
        continue;
      case "DereferenceExpression":
        projections.push({ kind: "Deref" });
        current = current.operand;
        continue;
      case "StringLiteral":
      case "IntLiteral":
      case "FloatLiteral":
      case "BoolLiteral":
      case "CharLiteral":
      case "CallExpression":
      case "ReferenceExpression":
      case "BinaryExpression":
      case "UnaryExpression":
      case "AssignExpression":
      case "CompoundAssignExpression":
      case "MethodCallExpression":
      case "TupleExpression":
      case "ArrayExpression":
      case "ArrayRepeatExpression":
      case "RangeExpression":
      case "StructExpression":
      case "IfExpression":
      case "LetExpression":
      case "MatchExpression":
      case "Block":
        // Not a place: nothing to project from.
        return undefined;
      default:
        return assertNever(
          current,
          `Unexpected expression: ${JSON.stringify(current)}`,
        );
    }
  }
}

function pushImplicitDeref(
  object: Semantics.Expression,
  projections: Projection[],
): void {
  if (object.type.kind === "ReferenceType") {
    projections.push({ kind: "Deref" });
  }
}

/** Render a place path as diagnostic-facing source text, e.g. `s.a.b`, `*r`, `r.field`. A `Deref` followed by a field or index access is the dereference that access performs on a reference, so it is left implicit, which also means no parentheses are ever needed around a dereferenced place. */
export function describePlace(path: PlacePath): string {
  let rendered = path.baseName;
  path.projections.forEach((projection, position) => {
    switch (projection.kind) {
      case "Field":
        rendered = `${rendered}.${projection.name}`;
        break;
      case "Index":
        rendered = `${rendered}[_]`;
        break;
      case "Element":
        rendered = `${rendered}[${String(projection.position)}]`;
        break;
      case "Range":
        rendered = `${rendered}[${String(projection.start)}..${String(projection.end)}]`;
        break;
      case "Deref": {
        const next = path.projections[position + 1];
        if (next === undefined || next.kind === "Deref") {
          rendered = `*${rendered}`;
        }
        break;
      }
      default:
        assertNever(projection);
    }
  });
  return rendered;
}

/** How two projection steps at the same depth relate: statically distinct places, the same place (so the rest of both chains decides), or places that may alias. */
type StepRelation = "disjoint" | "same" | "overlap";

function positionSpan(
  projection: Projection,
): readonly [number, number] | undefined {
  if (projection.kind === "Element") {
    return [projection.position, projection.position + 1];
  }
  return projection.kind === "Range"
    ? [projection.start, projection.end]
    : undefined;
}

/** A fixed-length array's `Element` and `Range` positions can be provably distinct from each other, but never from a dynamic `Index`. */
function arrayStepRelation(a: Projection, b: Projection): StepRelation {
  const spanA = positionSpan(a);
  const spanB = positionSpan(b);
  if (spanA === undefined || spanB === undefined) {
    return "overlap";
  }
  if (spanA[1] <= spanB[0] || spanB[1] <= spanA[0]) {
    return "disjoint";
  }
  if (a.kind === "Element" && b.kind === "Element") {
    return "same";
  }
  return a.kind === "Range" &&
    b.kind === "Range" &&
    spanA[0] === spanB[0] &&
    spanA[1] === spanB[1]
    ? "same"
    : "overlap";
}

function stepRelation(a: Projection, b: Projection): StepRelation {
  if (a.kind === "Field" && b.kind === "Field") {
    return a.name === b.name ? "same" : "disjoint";
  }
  if (a.kind === "Deref" && b.kind === "Deref") {
    return "same";
  }
  if (positionSpan(a) !== undefined && positionSpan(b) !== undefined) {
    return arrayStepRelation(a, b);
  }
  // Two dynamic indices are never provably distinct. Two places sharing a base
  // and both well-typed can't diverge in projection *kind* at the same depth
  // otherwise - unreached in practice, but conservatively overlapping rather
  // than silently disjoint if it ever were.
  return "overlap";
}

/**
 * Whether two places' projection chains can alias. Diverging at a `Field`
 * with different names, or at distinct array positions, proves disjointness
 * (spec 0013 "Borrowing fields"); two `Index` projections at the same depth
 * always overlap, since a dynamic index is never statically provable
 * distinct; `Deref` is transparent and never itself introduces disjointness.
 * One chain running out before the other (a prefix relationship, including
 * the equal-length case) means one place contains or is exactly the other,
 * which always overlaps.
 */
export function placesOverlap(a: PlacePath, b: PlacePath): boolean {
  const len = Math.min(a.projections.length, b.projections.length);
  for (let i = 0; i < len; i += 1) {
    const pa = a.projections[i];
    const pb = b.projections[i];
    if (pa === undefined || pb === undefined) {
      break;
    }
    const relation = stepRelation(pa, pb);
    if (relation === "disjoint") {
      return false;
    }
    if (relation === "overlap") {
      return true;
    }
  }
  return true;
}

/** Whether two borrows share the same root binding - by resolved `BindingId` when both resolved, else by base name (the fallback for an unresolved base). */
export function samePlaceBase(a: Place, b: Place): boolean {
  return a.baseId !== undefined && b.baseId !== undefined
    ? a.baseId === b.baseId
    : a.baseName === b.baseName;
}
