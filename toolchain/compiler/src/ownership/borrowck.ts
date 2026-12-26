/**
 * @module
 *
 * NLL borrow checking (spec 0005, 0006, 0002): enforces the four borrow
 * rules over a per-function {@link ControlFlowGraph}/{@link Liveness} (from
 * `control-flow-graph.ts`/`liveness.ts`), so a borrow's extent ends at its
 * last use rather than its lexical scope, across block boundaries as well as
 * within one.
 *
 * A borrow's base is resolved to the {@link BindingId} it actually refers to
 * via {@link resolveBorrowBases}, a second, independent scope-stack walk over
 * the same {@link Semantics.FunctionDecl} - mirroring `move-check.ts`'s own
 * rationale for a separate walk: {@link collectBorrowsFromGraph} itself
 * iterates the already-built CFG's flat block list, which doesn't preserve
 * nested lexical scope, so two same-named bindings in different `if`-branches
 * {@link Semantics.IfExpression} would otherwise be indistinguishable by name
 * alone.
 */
import { assert, assertNever } from "../assert.js";
import { type Diagnostic, errorDiagnostic } from "../diagnostics/index.js";
import type { Span, Token } from "../lexer/token.js";
import { isSome, none, some, type Option } from "../option.js";
import type * as Semantics from "../semantics/ast.js";
import type {
  BasicBlock,
  BindingId,
  ControlFlowGraph,
  Declaration,
} from "./control-flow-graph.js";
import {
  buildControlFlowGraph,
  collectDeclarations,
  declarationsOf,
} from "./control-flow-graph.js";
import { computeLiveness, type Liveness } from "./liveness.js";
import { collectOwnedFunctions } from "./owned-functions.js";

/**
 * A single step in a place's projection chain, applied outward from the
 * base: `(*r).field` is `r`'s base with projections
 * `[Deref, Field("field")]`. `Index` deliberately carries no expression - conflict-checking
 * never needs to compare two index values (dynamic indices are never
 * statically provable distinct; see `placesOverlap`), and the borrow-check
 * pass has no use for the index expression's own runtime value.
 */
type Projection =
  | { readonly kind: "Field"; readonly name: string }
  | { readonly kind: "Index" }
  | { readonly kind: "Deref" }
  | { readonly kind: "Element"; readonly position: number }
  | { readonly kind: "Range"; readonly start: number; readonly end: number };

/** A place's base identifier plus its projection chain, independent of whether the base resolved to a tracked `BindingId` - the shape `placeOf` produces and `describePlace`/`placesOverlap` consume. */
interface PlacePath {
  readonly baseName: string;
  readonly projections: readonly Projection[];
}

/** A `PlacePath` whose base has also been resolved to the `BindingId` it refers to at the point of borrow (see `resolveBorrowBases`), or `undefined` if it didn't resolve to a tracked local binding. */
interface Place extends PlacePath {
  readonly baseId: BindingId | undefined;
}

/**
 * A borrow's base is resolved from either a `let`'s own initializer
 * expression or an `if let`'s own scrutinee expression - both register into
 * the same `resolved`/`baseIds` map, keyed by object identity.
 */
type BorrowSite =
  Semantics.LetStatement | Semantics.LetExpression | Semantics.AssignExpression;

/**
 * Flatten a borrow operand's expression tree into its base identifier and
 * projection chain, or `undefined` if `expr` isn't a place expression at
 * all (mirrors `semantics/analyzer.ts`'s `isBorrowablePlace`, which already
 * guarantees every `&`/`&mut` operand reaching this pass is one). Projections
 * are discovered outer-to-inner while descending toward the base, so they're
 * collected in reverse application order and reversed once before returning.
 * Field and index access through a reference dereferences it implicitly, so
 * that step is recorded as the same `Deref` an explicit `*` produces.
 */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
function placeOf(expr: Semantics.Expression): PlacePath | undefined {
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
        return { baseName, projections };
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
function describePlace(path: PlacePath): string {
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
function placesOverlap(a: PlacePath, b: PlacePath): boolean {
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
function samePlaceBase(a: Place, b: Place): boolean {
  return a.baseId !== undefined && b.baseId !== undefined
    ? a.baseId === b.baseId
    : a.baseName === b.baseName;
}

/**
 * Whether a `&mut` borrow's operand is actually writable, mirroring
 * `semantics/analyzer.ts`'s `placeMutabilityViolation` (used for assignment
 * lhs) - taking `&mut` of a place and assigning through it require the same
 * capability, so the recursion shape is identical: a non-root place whose
 * own type is a reference decides write permission from that reference's
 * own mutability from that point on, regardless of what contains it
 * (`&mut (*r).x` is fine when `r: &mut T`, even if `r` itself isn't `let
 * mut` - the reference's own mutability governs, not the local variable
 * holding it). Reaching the root without ever crossing a reference type
 * defers to the existing root-binding-mut check (`checkCapabilities`'s
 * `root-mut-required` case), unchanged from before this ticket.
 */
type CapabilityDecision =
  | { readonly kind: "allowed" }
  | { readonly kind: "blocked"; readonly through: string }
  | { readonly kind: "root-mut-required" };

// eslint-disable-next-line complexity -- Routing function over the full Expression union
function capabilityDecision(
  expr: Semantics.Expression,
  isRoot: boolean,
): CapabilityDecision {
  const exprType = expr.type;
  if (!isRoot && exprType.kind === "ReferenceType") {
    return exprType.mutable
      ? { kind: "allowed" }
      : {
          kind: "blocked",
          through: describePlace(
            placeOf(expr) ?? { baseName: "_", projections: [] },
          ),
        };
  }
  switch (expr.kind) {
    case "FieldAccessExpression":
      return capabilityDecision(expr.object, false);
    case "IndexExpression":
      return capabilityDecision(expr.object, false);
    case "DereferenceExpression":
      return capabilityDecision(expr.operand, false);
    case "PathExpression":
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
      // Anything that is not a projection is the root of the chain.
      return { kind: "root-mut-required" };
    default:
      return assertNever(
        expr,
        `Unexpected expression: ${JSON.stringify(expr)}`,
      );
  }
}

/** Not a valid identifier, so no statement can ever "use" a transient borrow and extend its extent past its own statement. */
const TRANSIENT_BORROW_NAME = "<initializer>";

/**
 * A borrow introduced by `let r = &[mut] place;`, tagged with the CFG block
 * and intra-block statement index it was declared at (see `collectBorrowsFromGraph`).
 */
interface Borrow {
  /** The borrowing binding's own name. */
  readonly name: string;
  /** The borrowing binding's own `BindingId` (its declaration's tokenId). */
  readonly bindingId: BindingId;
  /** What a borrow derived from this one lists in `through`: the binding for an ordinary borrow, the assignment for the loan a reassigned binding takes, so replacing a holder does not exempt its new loan from copies of the old one. */
  readonly loanId: BindingId;
  /** The borrowed place, for conflict-checking and diagnostic messages. */
  readonly place: Place;
  /** Whether this borrow's own write-capability is satisfied (see `capabilityDecision`); only consulted for a `mutable` borrow. */
  readonly capability: CapabilityDecision;
  readonly mutable: boolean;
  /** An explicit `&`/`&mut` expression has its root `mut`-ness checked by the semantic pass, including a pattern destructuring one; a pattern sub-binding of an owned scrutinee is not a `ReferenceExpression`, so only this pass sees it. */
  readonly origin: "expression" | "pattern";
  /** A borrow held only for its own statement (a destructuring `let`'s `&`/`&mut` initializer, whose sub-bindings carry the lasting extent); it never conflicts with the sub-bindings declared by that same statement. */
  readonly transient: boolean;
  readonly blockId: number;
  /** Index into `block.statements` where this borrow's own `let` lands. */
  readonly declIndex: number;
  /** The token ID of the reference, used for diagnostics. */
  readonly tokenId: number;
  /** The reference bindings this borrow was taken through (`&mut *c` where `c` copies `a`, destructured out of `r`), which it never conflicts with: it reborrows what each already holds. */
  readonly through: readonly BindingId[];
  /** Set only on the loan a reassigned binding takes (`c = d;`): whether some path skips that assignment. */
  readonly reassignment?: { readonly conditional: boolean };
}

/** Lexical scope stack for resolving a borrow's base name to the `BindingId` it refers to at that point; innermost frame wins (mirrors `move-check.ts`'s own `resolve`/`registerBinding`). */
type ScopeStack = Map<string, BindingId>[];

function resolveScopedName(
  scopeStack: ScopeStack,
  name: string,
): BindingId | undefined {
  for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
    const id = scopeStack[i]?.get(name);
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

function registerScopedName(
  scopeStack: ScopeStack,
  name: string,
  id: BindingId,
): void {
  const frame = scopeStack.at(-1);
  if (frame === undefined) {
    throw new Error("No active scope frame");
  }
  frame.set(name, id);
}

/**
 * Where a binding that holds a reference leads: dereferencing it reaches
 * `prefix` applied to the binding `id` (named `baseName`). Reference types are
 * `Copy`, so `let s = r;` duplicates the pointer, not the referent - `s` and
 * `r` alias the exact same place once dereferenced, and a binding destructured
 * out of `r` (`let P { a, .. } = r;`) leads to one field of it. A reborrow
 * through such a binding is resolved to that place, so `&mut *a` and
 * `&mut r.b` can be compared for overlap. A binding holding a borrow
 * of a place (`let r = &mut x;`) is deliberately not aliased: its own borrow
 * already covers the place, and resolving a reborrow through it would flag
 * `let a = &mut *r;` as conflicting with `r` at the statement where `r`'s
 * extent ends and `a`'s begins.
 */
interface AliasTarget {
  readonly id: BindingId;
  readonly baseName: string;
  readonly prefix: readonly Projection[];
  /** The bindings this reference derives from, itself included: a copy's reborrow is still a reborrow of what the binding it was copied from holds. */
  readonly holders: readonly BindingId[];
  /** Set on the entries of an array binding built from a literal of references: slot `n` of the array holds a copy of the reference that leads here. Such an entry says nothing about where the array binding itself leads. */
  readonly slot?: number;
}

/**
 * `head` followed by `tail`, with a trailing `Range` of `head` folded into the
 * first step of `tail`: an `Element` or `Range` of a rest binding is a position
 * of the array it was sliced from, so it must be comparable with the source's
 * own positions rather than stop at the whole range.
 */
function joinProjections(
  head: readonly Projection[],
  tail: readonly Projection[],
): readonly Projection[] {
  const last = head.at(-1);
  const first = tail[0];
  if (last?.kind !== "Range" || first === undefined) {
    return [...head, ...tail];
  }
  const rest = tail.slice(1);
  if (first.kind === "Element") {
    return [
      ...head.slice(0, -1),
      { kind: "Element", position: last.start + first.position },
      ...rest,
    ];
  }
  if (first.kind === "Range") {
    return [
      ...head.slice(0, -1),
      {
        kind: "Range",
        start: last.start + first.start,
        end: last.start + first.end,
      },
      ...rest,
    ];
  }
  return [...head, ...tail];
}

/** What dereferencing the reference binding `id` may reach, leaving out the per-slot entries an array of references carries. */
function targetsOf(
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
  id: BindingId,
): readonly AliasTarget[] | undefined {
  const own = aliases.get(id)?.filter((target) => target.slot === undefined);
  return own === undefined || own.length === 0 ? undefined : own;
}

/** The targets of the reference stored in slot `position` of the array binding `id`, if its literal recorded one. */
function slotTargetsOf(
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
  id: BindingId,
  position: number,
): readonly AliasTarget[] {
  return (aliases.get(id) ?? []).filter((target) => target.slot === position);
}

/** Every place a reference binding may lead to at one point: more than one only after a branch reassigned it. */
type Aliases = Map<BindingId, readonly AliasTarget[]>;

/** A borrow's root binding, plus every alias it dereferences to when that root is a reference binding. */
interface ResolvedBase {
  readonly id: BindingId;
  readonly aliases: readonly AliasTarget[];
  /** The binding a reassignment hands this base's reference to (`c` in `c = b;`); `undefined` for a base that only roots a borrow. */
  readonly holder: ReferenceBinding | undefined;
  /** Where the references an array literal stored in this base's slots lead, when the base is such an array. */
  readonly slots: readonly AliasTarget[];
}

interface PlaceVia {
  readonly place: Place;
  readonly through: readonly BindingId[];
}

/**
 * `path` as a `Place`, resolved through each of `base`'s aliases when `path`
 * dereferences the root binding, with the root binding it was reached through.
 */
function placesFrom(
  path: PlacePath,
  base: ResolvedBase | undefined,
): readonly PlaceVia[] {
  if (
    base !== undefined &&
    base.aliases.length > 0 &&
    path.projections[0]?.kind === "Deref"
  ) {
    return base.aliases.map((alias) => ({
      place: {
        baseName: alias.baseName,
        projections: joinProjections(alias.prefix, path.projections.slice(1)),
        baseId: alias.id,
      },
      through: alias.holders,
    }));
  }
  return [{ place: { ...path, baseId: base?.id }, through: [] }];
}

/** `path` with the dereference of its aliased root replaced by where that alias leads; a path that does not dereference the root (the reference binding itself) has no such place. */
function placeThroughAlias(
  path: PlacePath,
  alias: AliasTarget,
): PlacePath | undefined {
  if (path.projections[0]?.kind !== "Deref") {
    return undefined;
  }
  return {
    baseName: alias.baseName,
    projections: joinProjections(alias.prefix, path.projections.slice(1)),
  };
}

/** Which sub-bindings of a destructuring `let` get an alias, and where the pattern starts relative to the initializer's own place. */
interface AliasMode {
  readonly keep: (site: PatternBindingSite) => boolean;
  readonly lead: (place: PlacePath) => PlacePath;
  /** What dereferencing the sub-binding reaches beyond the site's own place: nothing for a binding of the place itself, a `Deref` for one that holds a reference stored there. */
  readonly through: (site: PatternBindingSite) => readonly Projection[];
  /** Whether a plain binding of the whole place gets an alias: true when it holds a copy of a reference, false when it would hold the borrow itself. */
  readonly keepWhole: boolean;
  /** Whether a by-value sub-binding of reference type reads the reference an array literal stored in that slot, which only a copy out of an owned array does: one borrowing the slot keeps the slot as its place. */
  readonly readsSlots: boolean;
}

/** `let P { a, .. } = &mut p;`: every sub-binding leads into the borrowed place. */
const BORROWED_PLACE: AliasMode = {
  keep: () => true,
  lead: (place) => place,
  through: () => [],
  keepWhole: false,
  readsSlots: false,
};

function holdsReference(site: PatternBindingSite): boolean {
  return site.name.type.kind === "ReferenceType";
}

/** `..rest` of an array literal's own references (`let [a, ..rest] = refs;`): where the rest binding's slots begin in the array it was taken from. */
function restOfReferencesStart(site: PatternBindingSite): number | undefined {
  const { type } = site.name;
  const range = site.path.projections[0];
  return !site.byRef &&
    type.kind === "ArrayType" &&
    type.elementType.kind === "ReferenceType" &&
    site.path.projections.length === 1 &&
    range?.kind === "Range"
    ? range.start
    : undefined;
}

/** `let [&mut x, _] = a;`: a by-reference sub-binding holds a reference into the owned place, and a by-value one of reference type holds a copy of a reference stored there. */
const OWNED_PLACE: AliasMode = {
  keep: (site) =>
    site.byRef ||
    holdsReference(site) ||
    restOfReferencesStart(site) !== undefined,
  lead: (place) => place,
  through: (site) => (site.byRef ? [] : [{ kind: "Deref" }]),
  keepWhole: false,
  readsSlots: true,
};

/** `let P { a, .. } = r[0];` where the place holds a reference: the pattern matches through it. */
const REFERENCE_PLACE: AliasMode = {
  keep: () => true,
  lead: (place) => projectedPath(place, { kind: "Deref" }),
  through: () => [],
  keepWhole: true,
  readsSlots: false,
};

/**
 * A binding destructured out of a borrow of a place (`let P { a, .. } = &mut p;`)
 * leads to that field of the place, so a reborrow through it is compared
 * against `p.a`. A plain binding of the whole borrow is excluded for the
 * reason on `AliasTarget`.
 */
function recordBorrowedPlaceAliases(
  statement: Semantics.LetStatement,
  operand: Semantics.Expression,
  scopeStack: ScopeStack,
  aliases: Aliases,
  mode: AliasMode,
): void {
  const bySite = new Map<BindingId, AliasTarget[]>();
  for (const target of resolveBorrowedOperand(operand, scopeStack, aliases)) {
    for (const [id, alias] of aliasesThroughTarget(
      statement,
      target,
      mode,
      aliases,
    )) {
      bySite.set(id, [...(bySite.get(id) ?? []), alias]);
    }
  }
  for (const [id, targets] of bySite) {
    aliases.set(id, targets);
  }
}

function aliasesThroughTarget(
  statement: Semantics.LetStatement,
  target: BorrowedOperand,
  mode: AliasMode,
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): readonly (readonly [BindingId, AliasTarget])[] {
  const place = mode.lead(target.place);
  return patternBindingSites(statement.pattern, place)
    .filter(
      (site) =>
        (mode.keepWhole ||
          site.path.projections.length > place.projections.length) &&
        mode.keep(site),
    )
    .flatMap((site): readonly (readonly [BindingId, AliasTarget])[] => {
      const restStart = mode.readsSlots
        ? restOfReferencesStart(site)
        : undefined;
      if (restStart !== undefined) {
        return restSlotTargets(restStart, site, place, target, aliases);
      }
      const stored = mode.readsSlots
        ? storedSlotTargets(site, place, target, aliases)
        : [];
      if (stored.length > 0) {
        return stored.map((alias): readonly [BindingId, AliasTarget] => [
          site.name.tokenId,
          {
            id: alias.id,
            baseName: alias.baseName,
            prefix: alias.prefix,
            holders: [...alias.holders, site.name.tokenId],
          },
        ]);
      }
      return [
        [
          site.name.tokenId,
          {
            id: target.id,
            baseName: place.baseName,
            prefix: joinProjections(place.projections, [
              ...site.path.projections.slice(place.projections.length),
              ...mode.through(site),
            ]),
            holders: [...(target.source?.holders ?? []), site.name.tokenId],
          },
        ],
      ];
    });
}

/** The slots a rest binding inherits from the array it was taken from: slot `n` of that array is slot `n - start` of the rest binding, for the slots the rest range covers. */
function shiftedRestSlots(
  slots: readonly AliasTarget[],
  site: PatternBindingSite,
  start: number,
  end: number,
): readonly AliasTarget[] {
  return slots.flatMap((alias) =>
    alias.slot === undefined || alias.slot < start || alias.slot >= end
      ? []
      : [
          {
            ...alias,
            slot: alias.slot - start,
            holders: [...alias.holders, site.name.tokenId],
          },
        ],
  );
}

function restSlotTargets(
  start: number,
  site: PatternBindingSite,
  place: PlacePath,
  target: BorrowedOperand,
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): readonly (readonly [BindingId, AliasTarget])[] {
  const range = site.path.projections[0];
  if (place.projections.length !== 0 || range?.kind !== "Range") {
    return [];
  }
  return shiftedRestSlots(
    aliases.get(target.id) ?? [],
    site,
    start,
    range.end,
  ).map((alias): readonly [BindingId, AliasTarget] => [
    site.name.tokenId,
    alias,
  ]);
}

/** Where the reference a by-value sub-binding copies out of an array's slot leads, when that array's literal stored a reference binding there. */
function storedSlotTargets(
  site: PatternBindingSite,
  place: PlacePath,
  target: BorrowedOperand,
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): readonly AliasTarget[] {
  const slot = site.path.projections[place.projections.length];
  if (
    site.byRef ||
    !holdsReference(site) ||
    place.projections.length !== 0 ||
    site.path.projections.length !== 1 ||
    slot?.kind !== "Element"
  ) {
    return [];
  }
  return slotTargetsOf(aliases, target.id, slot.position);
}

/** A place a borrowed operand denotes, with the root binding and (when reached through a reference binding) the alias that led to it. */
interface BorrowedOperand {
  readonly place: PlacePath;
  readonly id: BindingId;
  readonly source: AliasTarget | undefined;
}

/** The places a borrowed operand denotes, one per alias its root reference binding may lead to. */
function resolveBorrowedOperand(
  operand: Semantics.Expression,
  scopeStack: ScopeStack,
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): readonly BorrowedOperand[] {
  const operandPath = placeOf(operand);
  const operandId =
    operandPath === undefined
      ? undefined
      : resolveScopedName(scopeStack, operandPath.baseName);
  if (operandPath === undefined || operandId === undefined) {
    return [];
  }
  const sources = targetsOf(aliases, operandId);
  if (sources === undefined) {
    return [{ place: operandPath, id: operandId, source: undefined }];
  }
  return sources.flatMap((source) => {
    const place = placeThroughAlias(operandPath, source);
    return place === undefined ? [] : [{ place, id: source.id, source }];
  });
}

/** The slot-tagged targets an array literal stores: slot `n` holds a copy of the reference its `n`th element names, when that element names a reference binding. */
function literalSlots(
  literal: Semantics.ArrayExpression,
  scopeStack: ScopeStack,
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): readonly AliasTarget[] {
  return literal.elements.flatMap((element, position) => {
    const reference = resolveReferenceBinding(element, scopeStack);
    return reference === undefined
      ? []
      : referenceAliasesOf(reference, aliases).map((source) => ({
          ...source,
          slot: position,
        }));
  });
}

/** The slot a by-value sub-binding of reference type reads out of an array literal's own pattern (`let [a, b] = [r, s];`), if its path is exactly one element. */
function readSlotOf(site: PatternBindingSite): number | undefined {
  const slot = site.path.projections[0];
  return !site.byRef &&
    holdsReference(site) &&
    site.path.projections.length === 1 &&
    slot?.kind === "Element"
    ? slot.position
    : undefined;
}

/** The pattern root a destructuring `let` over an array literal matches against: the literal has no place of its own. */
const LITERAL_ROOT: PlacePath = { baseName: "", projections: [] };

/** `let [a, ..rest] = [r, s];`: the rest binding holds the literal's slots its range covers, so a later `let [b] = rest;` leads where that element's reference does. */
function recordLiteralRestSlots(
  site: PatternBindingSite,
  slots: readonly AliasTarget[],
  aliases: Aliases,
): void {
  const start = restOfReferencesStart(site);
  const range = site.path.projections[0];
  if (start === undefined || range?.kind !== "Range") {
    return;
  }
  const inherited = shiftedRestSlots(slots, site, start, range.end);
  if (inherited.length > 0) {
    aliases.set(site.name.tokenId, inherited);
  }
}

/** `let refs = [r, s];`: slot `n` of `refs` holds a copy of the reference its `n`th element names, so a binding destructured out of that slot leads where that reference does. A write to the array drops what was recorded for its slots (`forgetWrittenSlots`), since the recorded source would be stale. `let [a, b] = [r, s];` has no array binding, so each sub-binding leads straight to its element's reference. */
function recordStoredReferences(
  statement: Semantics.LetStatement,
  literal: Semantics.ArrayExpression,
  scopeStack: ScopeStack,
  aliases: Aliases,
): void {
  const slots = literalSlots(literal, scopeStack, aliases);
  if (!isPlainBinding(statement.pattern)) {
    for (const site of patternBindingSites(statement.pattern, LITERAL_ROOT)) {
      recordLiteralRestSlots(site, slots, aliases);
      const position = readSlotOf(site);
      const sources = slots.filter((target) => target.slot === position);
      if (position !== undefined && sources.length > 0) {
        aliases.set(
          site.name.tokenId,
          deriveAliases(
            sources.map(({ id, baseName, prefix, holders }) => ({
              id,
              baseName,
              prefix,
              holders,
            })),
            [],
            [site.name.tokenId],
          ),
        );
      }
    }
    return;
  }
  const declaration = declarationsOf(statement.pattern)[0];
  if (declaration !== undefined && slots.length > 0) {
    aliases.set(
      declaration.id,
      slots.map((slot) => ({
        ...slot,
        holders: [...slot.holders, declaration.id],
      })),
    );
  }
}

/** `let moved = refs;`: the new array holds the same references, so it inherits the slots `refs` recorded, with itself added as a holder. Returns whether it did, so an array with no recorded slots falls through to the ordinary owned-place handling. */
function recordMovedArraySlots(
  statement: Semantics.LetStatement,
  init: Semantics.Expression,
  scopeStack: ScopeStack,
  aliases: Aliases,
): boolean {
  const source = resolveReferenceBinding(init, scopeStack);
  const declaration = declarationsOf(statement.pattern)[0];
  if (
    source === undefined ||
    declaration === undefined ||
    !isPlainBinding(statement.pattern)
  ) {
    return false;
  }
  const slots = (aliases.get(source.id) ?? []).filter(
    (target) => target.slot !== undefined,
  );
  if (slots.length === 0) {
    return false;
  }
  aliases.set(
    declaration.id,
    slots.map((slot) => ({
      ...slot,
      holders: [...slot.holders, declaration.id],
    })),
  );
  return true;
}

function recordAliases(
  statement: Semantics.LetStatement,
  scopeStack: ScopeStack,
  aliases: Aliases,
): void {
  if (!isSome(statement.initializer)) {
    return;
  }
  const init = statement.initializer.value;
  if (
    init.type.kind === "ArrayType" &&
    recordMovedArraySlots(statement, init, scopeStack, aliases)
  ) {
    return;
  }
  if (init.kind === "ArrayExpression") {
    recordStoredReferences(statement, init, scopeStack, aliases);
    return;
  }
  if (init.kind === "ReferenceExpression") {
    recordBorrowedPlaceAliases(
      statement,
      init.operand,
      scopeStack,
      aliases,
      BORROWED_PLACE,
    );
    return;
  }
  if (init.type.kind !== "ReferenceType") {
    recordBorrowedPlaceAliases(
      statement,
      init,
      scopeStack,
      aliases,
      OWNED_PLACE,
    );
    return;
  }
  if (init.kind !== "PathExpression") {
    recordBorrowedPlaceAliases(
      statement,
      init,
      scopeStack,
      aliases,
      REFERENCE_PLACE,
    );
    return;
  }
  const reference = resolveReferenceBinding(init, scopeStack);
  if (reference === undefined) {
    return;
  }
  const sources = referenceAliasesOf(reference, aliases);
  for (const site of patternBindingSites(statement.pattern, {
    baseName: reference.name,
    projections: [],
  })) {
    aliases.set(
      site.name.tokenId,
      deriveAliases(sources, site.path.projections, [site.name.tokenId]),
    );
  }
}

interface ReferenceBinding {
  readonly name: string;
  readonly id: BindingId;
}

/** The binding a bare path expression names, if it is a single-segment name in scope. */
function resolveReferenceBinding(
  expression: Semantics.Expression,
  scopeStack: ScopeStack,
): ReferenceBinding | undefined {
  if (expression.kind !== "PathExpression") {
    return undefined;
  }
  const { segments } = expression.path;
  const name = segments.length === 1 ? segments[0] : undefined;
  const id =
    name === undefined ? undefined : resolveScopedName(scopeStack, name);
  return name === undefined || id === undefined ? undefined : { name, id };
}

/** Where a reference binding leads: its own aliases, or the referent of the binding itself when it has none. */
function referenceAliasesOf(
  reference: ReferenceBinding,
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): readonly AliasTarget[] {
  return (
    targetsOf(aliases, reference.id) ?? [
      {
        id: reference.id,
        baseName: reference.name,
        prefix: [{ kind: "Deref" }],
        holders: [],
      },
    ]
  );
}

/** `holders` lists loan ids, which are binding ids except for a reassignment, whose new loan is identified by the assignment's own token as well. */
function deriveAliases(
  sources: readonly AliasTarget[],
  projections: readonly Projection[],
  holders: readonly BindingId[],
): readonly AliasTarget[] {
  return sources.map((source) => ({
    ...source,
    prefix: joinProjections(source.prefix, projections),
    holders: [...source.holders, ...holders],
  }));
}

/** Whether writing `place` puts a new value in a slot of an array (`refs[0] = s;`, `rest[0] = s;` through a reference to the array, or the whole array) rather than reaching past the slot into what it holds. */
function replacesSlot(place: PlacePath): boolean {
  const [first, ...rest] = place.projections;
  const projections = first?.kind === "Deref" ? rest : place.projections;
  return (
    projections.length === 0 ||
    (projections.length === 1 && projections[0]?.kind === "Index")
  );
}

function dropStoredSlots(aliases: Aliases, id: BindingId): void {
  const own = aliases.get(id);
  if (own === undefined) {
    return;
  }
  const kept = own.filter((target) => target.slot === undefined);
  if (kept.length === own.length) {
    return;
  }
  if (kept.length === 0) {
    aliases.delete(id);
  } else {
    aliases.set(id, kept);
  }
}

/** `refs[0] = s;` or `refs = [s, s];`: the references an array literal stored in `refs` may no longer be there, so nothing is claimed about its slots afterward. A write through a binding that aliases the array (`rest[0] = s;` with `rest` taken as `..&mut rest`) reaches the array it aliases too, but rebinding that binding (`c = &mut other;`) does not. A write that continues past the slot (`*refs[0] = 0;`) changes the referent, not the stored reference, so the slots stand. */
function forgetWrittenSlots(
  assignment: Semantics.AssignExpression,
  scopeStack: ScopeStack,
  aliases: Aliases,
): void {
  const written = placeOf(assignment.lhs);
  if (written === undefined || !replacesSlot(written)) {
    return;
  }
  const id = resolveScopedName(scopeStack, written.baseName);
  if (id === undefined) {
    return;
  }
  const sources =
    written.projections.length === 0
      ? []
      : (targetsOf(aliases, id) ?? []).map((target) => target.id);
  for (const owner of [id, ...sources]) {
    dropStoredSlots(aliases, owner);
  }
}

/** `c = b;` where `c` already leads somewhere and `b` is a reference: `c` now leads where `b` does. */
function recordReassignedAlias(
  assignment: Semantics.AssignExpression,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: Aliases,
): void {
  const target = resolveReferenceBinding(assignment.lhs, scopeStack);
  if (
    target === undefined ||
    assignment.rhs.type.kind !== "ReferenceType" ||
    !aliases.has(target.id)
  ) {
    return;
  }
  const state = { scopeStack, resolved, aliases };
  if (assignment.rhs.kind === "ReferenceExpression") {
    recordReassignedToPlace(
      assignment,
      { operand: assignment.rhs.operand, lead: (place) => place },
      target,
      state,
    );
    return;
  }
  if (assignment.rhs.kind !== "PathExpression") {
    recordReassignedToPlace(
      assignment,
      {
        operand: assignment.rhs,
        lead: (place) => projectedPath(place, { kind: "Deref" }),
      },
      target,
      state,
    );
    return;
  }
  const source = resolveReferenceBinding(assignment.rhs, scopeStack);
  if (source === undefined) {
    return;
  }
  resolved.set(assignment, {
    id: source.id,
    aliases: targetsOf(aliases, source.id) ?? [],
    holder: target,
    slots: [],
  });
  aliases.set(
    target.id,
    deriveAliases(
      referenceAliasesOf(source, aliases),
      [],
      [target.id, assignment.lhs.tokenId],
    ),
  );
}

interface ReassignmentState {
  readonly scopeStack: ScopeStack;
  readonly resolved: Map<BorrowSite, ResolvedBase>;
  readonly aliases: Aliases;
}

/** What a reassignment's right-hand side points at: the operand place, and where dereferencing the reference reaches from it. */
interface ReassignedPlace {
  readonly operand: Semantics.Expression;
  readonly lead: (place: PlacePath) => PlacePath;
}

/** `c = &mut r.b;` or `c = r[1];`: `c` now leads to the place the right-hand side points at, resolved through its root's own alias when it has one. A right-hand side with no place (a call result) leaves `c` leading nowhere known, so its old targets are cleared rather than kept stale; the empty entry keeps `c` eligible for a later reassignment to a known place. */
function recordReassignedToPlace(
  assignment: Semantics.AssignExpression,
  reassigned: ReassignedPlace,
  holder: ReferenceBinding,
  state: ReassignmentState,
): void {
  const { scopeStack, resolved, aliases } = state;
  const path = placeOf(reassigned.operand);
  const rootId =
    path === undefined
      ? undefined
      : resolveScopedName(scopeStack, path.baseName);
  const operands = resolveBorrowedOperand(
    reassigned.operand,
    scopeStack,
    aliases,
  );
  if (rootId === undefined || operands.length === 0) {
    aliases.set(holder.id, []);
    return;
  }
  resolved.set(assignment, {
    id: rootId,
    aliases: targetsOf(aliases, rootId) ?? [],
    holder,
    slots: [],
  });
  aliases.set(
    holder.id,
    operands.map((operand) => ({
      id: operand.id,
      baseName: operand.place.baseName,
      prefix: reassigned.lead(operand.place).projections,
      holders: [
        ...(operand.source?.holders ?? []),
        holder.id,
        assignment.lhs.tokenId,
      ],
    })),
  );
}

/** The slot positions `targets` records a stored reference for. */
function slotPositionsOf(targets: readonly AliasTarget[]): ReadonlySet<number> {
  return new Set(
    targets.flatMap((target) =>
      target.slot === undefined ? [] : [target.slot],
    ),
  );
}

/** Whether `id` has an entry that holds no targets on either side: it was cleared there, not merely absent. */
function clearedOnEitherSide(
  ours: ReadonlyMap<BindingId, readonly AliasTarget[]>,
  theirs: ReadonlyMap<BindingId, readonly AliasTarget[]>,
  id: BindingId,
): boolean {
  return ours.get(id)?.length === 0 || theirs.get(id)?.length === 0;
}

/** `target` with every alias of `other` it does not already hold: a binding reassigned in only one branch may lead to either afterward. A place reached on both sides keeps only the ancestry common to both, since an exemption from a loan holds only when every path derives from it; one entry per place also keeps the list from doubling at each conditional. A slot recorded on only one side was written on the other, so it is dropped. An entry cleared on either side stays an empty entry, so the binding remains eligible for a later reassignment to a known place. */
function mergeAliases(
  target: Aliases,
  other: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): void {
  for (const id of new Set([...target.keys(), ...other.keys()])) {
    const ours = target.get(id) ?? [];
    const theirs = other.get(id) ?? [];
    const ourSlots = slotPositionsOf(ours);
    const theirSlots = slotPositionsOf(theirs);
    const merged = new Map<string, AliasTarget>();
    for (const alias of [...ours, ...theirs]) {
      if (
        alias.slot !== undefined &&
        !(ourSlots.has(alias.slot) && theirSlots.has(alias.slot))
      ) {
        continue;
      }
      const key = JSON.stringify([
        alias.id,
        alias.baseName,
        alias.prefix,
        alias.slot,
      ]);
      const seen = merged.get(key);
      merged.set(
        key,
        seen === undefined
          ? alias
          : {
              ...seen,
              holders: seen.holders.filter((holder) =>
                alias.holders.includes(holder),
              ),
            },
      );
    }
    if (merged.size > 0 || clearedOnEitherSide(target, other, id)) {
      target.set(id, [...merged.values()]);
    } else {
      target.delete(id);
    }
  }
}

/**
 * Resolve `scrutinee`'s own base name to the `BindingId` it refers to at
 * this point, keyed by `site` (object identity). Used both for a `let`'s
 * `&[mut] place` initializer (`site` is the `LetStatement` itself, scrutinee
 * is the reference's operand) and for a plain scrutinee read whose *pattern*
 * carries a `&`/`&mut` sub-binding sigil (`let`/`if let`, scrutinee is the
 * initializer/condition's own expression) - see `collectRefBorrowsFromPattern`
 * for why the latter needs this base resolved at all.
 */
function recordScrutineeBase(
  scrutinee: Semantics.Expression,
  site: BorrowSite,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): void {
  const place = placeOf(scrutinee);
  if (place === undefined) {
    return;
  }
  const id = resolveScopedName(scopeStack, place.baseName);
  if (id !== undefined) {
    resolved.set(site, {
      id,
      aliases: targetsOf(aliases, id) ?? [],
      holder: undefined,
      slots: (aliases.get(id) ?? []).filter(
        (target) => target.slot !== undefined,
      ),
    });
  }
}

function recordBorrowBase(
  statement: Semantics.LetStatement,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: ReadonlyMap<BindingId, readonly AliasTarget[]>,
): void {
  if (!isSome(statement.initializer)) {
    return;
  }
  const init = statement.initializer.value;
  if (init.kind === "ArrayExpression" && !isPlainBinding(statement.pattern)) {
    resolved.set(statement, {
      id: init.tokenId,
      aliases: [],
      holder: undefined,
      slots: literalSlots(init, scopeStack, aliases),
    });
    return;
  }
  const scrutinee = init.kind === "ReferenceExpression" ? init.operand : init;
  recordScrutineeBase(scrutinee, statement, scopeStack, resolved, aliases);
}

function walkStatementForBorrowBases(
  statement: Semantics.Statement,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: Aliases,
): void {
  switch (statement.kind) {
    case "LetStatement": {
      recordBorrowBase(statement, scopeStack, resolved, aliases);
      recordAliases(statement, scopeStack, aliases);
      for (const declaration of declarationsOf(statement.pattern)) {
        registerScopedName(scopeStack, declaration.name, declaration.id);
      }
      return;
    }
    case "ExpressionStatement":
      walkStatementPositionExpression(
        statement.expression,
        scopeStack,
        resolved,
        aliases,
      );
      return;
    case "Function":
    case "FunctionSignature":
    case "Struct":
    case "Enum":
    case "Trait":
    case "Impl":
    case "Const":
    case "Static":
      return;
    default:
      assertNever(
        statement,
        `Unexpected AST node: ${JSON.stringify(statement)}`,
      );
  }
}

function walkIfLetThenBranch(
  condition: Semantics.LetExpression,
  thenBranch: Semantics.Block,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: Aliases,
): void {
  // The condition's own scrutinee base is recorded against the
  // `LetExpression` itself - needed when its pattern carries a
  // `&`/`&mut` sub-binding (see `collectRefBorrowsFromPattern`).
  const { scrutinee } = condition;
  recordScrutineeBase(
    scrutinee.kind === "ReferenceExpression" ? scrutinee.operand : scrutinee,
    condition,
    scopeStack,
    resolved,
    aliases,
  );
  // Pattern bindings must resolve inside thenBranch - pushed here,
  // popped before elseBranch, so a borrow of one resolves its base
  // correctly instead of silently failing.
  scopeStack.push(new Map<string, BindingId>());
  for (const declaration of declarationsOf(condition.pattern)) {
    registerScopedName(scopeStack, declaration.name, declaration.id);
  }
  walkScopeForBorrowBases(thenBranch, scopeStack, resolved, aliases);
  scopeStack.pop();
}

/**
 * Only statement-position `if`/nested `{ }` introduce lexical scope that
 * `collectBorrowsFromGraph`'s own CFG-block scan can see (see
 * `control-flow-graph.ts`'s "confined vs. forking" note) - a value-position
 * `if`/`Block` isn't reachable there either, so it's out of scope here too.
 */
function walkStatementPositionExpression(
  expression: Semantics.Expression,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: Aliases,
): void {
  if (expression.kind === "AssignExpression") {
    forgetWrittenSlots(expression, scopeStack, aliases);
    recordReassignedAlias(expression, scopeStack, resolved, aliases);
    return;
  }
  if (expression.kind === "IfExpression") {
    walkIfExpression(expression, scopeStack, resolved, aliases);
    return;
  }
  if (expression.kind === "Block") {
    walkScopeForBorrowBases(expression, scopeStack, resolved, aliases);
  }
}

/** Each branch starts from the aliases in force before the `if`; afterward a binding may lead wherever either branch left it. */
function walkIfExpression(
  expression: Semantics.IfExpression,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: Aliases,
): void {
  const before = new Map(aliases);
  if (expression.condition.kind === "LetExpression") {
    walkIfLetThenBranch(
      expression.condition,
      expression.thenBranch,
      scopeStack,
      resolved,
      aliases,
    );
  } else {
    walkScopeForBorrowBases(
      expression.thenBranch,
      scopeStack,
      resolved,
      aliases,
    );
  }
  const afterThen = new Map(aliases);
  aliases.clear();
  for (const [id, targets] of before) {
    aliases.set(id, targets);
  }
  if (isSome(expression.elseBranch)) {
    const elseBranch = expression.elseBranch.value;
    if (elseBranch.kind === "Block") {
      walkScopeForBorrowBases(elseBranch, scopeStack, resolved, aliases);
    } else {
      walkStatementPositionExpression(
        elseBranch,
        scopeStack,
        resolved,
        aliases,
      );
    }
  }
  mergeAliases(aliases, afterThen);
}

function walkScopeForBorrowBases(
  scope: Semantics.Block,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: Aliases,
): void {
  scopeStack.push(new Map<string, BindingId>());
  walkScopeContentsForBorrowBases(scope, scopeStack, resolved, aliases);
  scopeStack.pop();
}

/**
 * A scope's statements, then its trailing expression: a trailing `if` is
 * lowered into the graph like a statement-position one, so its borrows need
 * their bases resolved the same way.
 */
function walkScopeContentsForBorrowBases(
  scope: Semantics.Block,
  scopeStack: ScopeStack,
  resolved: Map<BorrowSite, ResolvedBase>,
  aliases: Aliases,
): void {
  for (const statement of scope.statements) {
    walkStatementForBorrowBases(statement, scopeStack, resolved, aliases);
  }
  if (isSome(scope.trailingExpression)) {
    walkStatementPositionExpression(
      scope.trailingExpression.value,
      scopeStack,
      resolved,
      aliases,
    );
  }
}

/**
 * Resolve every borrow's base `PathExpression` to the `BindingId` it refers
 * to at that point, keyed by the borrow's own `LetStatement`/`LetExpression`
 * (object identity - `buildControlFlowGraph` never clones nodes, so the same
 * statement/condition objects appear in `graph.blocks[]`). Reference-typed
 * plain-copy aliases (see `recordAlias`) are resolved internally and never
 * exposed - callers only ever see the canonical `BindingId` a borrow's base
 * ultimately names.
 */
function resolveBorrowBases(
  fn: Semantics.FunctionDef,
): ReadonlyMap<BorrowSite, ResolvedBase> {
  const resolved = new Map<BorrowSite, ResolvedBase>();
  const aliases = new Map<BindingId, readonly AliasTarget[]>();
  const scopeStack: ScopeStack = [new Map<string, BindingId>()];
  for (const param of fn.signature.params) {
    for (const declaration of declarationsOf(param.pattern)) {
      registerScopedName(scopeStack, declaration.name, declaration.id);
    }
  }
  walkScopeContentsForBorrowBases(fn.body, scopeStack, resolved, aliases);
  return resolved;
}

/**
 * Uses in a block's own statements plus its trailing expression, if any -
 * shared by the `Block` case below and an `IfExpression`'s `thenBranch`.
 */
function collectBlockUses(block: Semantics.Block, out: Set<string>): void {
  for (const stmt of block.statements) statementUses(stmt, out);
  if (isSome(block.trailingExpression)) {
    collectUses(block.trailingExpression.value, out);
  }
}

/**
 * Uses in a call-like expression's callee/receiver and its arguments -
 * shared by `CallExpression` and `MethodCallExpression`, which differ only
 * in the field name holding the thing being called.
 */
function collectCallLikeUses(
  target: Semantics.Expression,
  args: readonly Semantics.Expression[],
  out: Set<string>,
): void {
  collectUses(target, out);
  for (const argument of args) collectUses(argument, out);
}

function collectRangeExpressionUses(
  expression: Semantics.RangeExpression,
  out: Set<string>,
): void {
  if (isSome(expression.start)) {
    collectUses(expression.start.value, out);
  }
  if (isSome(expression.end)) {
    collectUses(expression.end.value, out);
  }
}

function collectStructExpressionUses(
  expression: Semantics.StructExpression,
  out: Set<string>,
): void {
  for (const field of expression.fields) {
    collectUses(field.value, out);
  }
  if (isSome(expression.base)) collectUses(expression.base.value, out);
}

function collectIfExpressionUses(
  expression: Semantics.IfExpression,
  out: Set<string>,
): void {
  collectUses(expression.condition, out);
  collectBlockUses(expression.thenBranch, out);
  if (isSome(expression.elseBranch))
    collectUses(expression.elseBranch.value, out);
}

/**
 * Same unscoped, name-only over-approximation this file already applies to
 * a Block's own `let`-bound names (see `statementUses`'s `LetStatement`
 * case) - a pattern-bound name referenced in a guard or body is collected
 * the same as any other name, with no attempt to distinguish it from an
 * outer binding of the same name.
 */
function collectMatchExpressionUses(
  expression: Semantics.MatchExpression,
  out: Set<string>,
): void {
  collectUses(expression.scrutinee, out);
  for (const arm of expression.arms) {
    if (isSome(arm.guard)) collectUses(arm.guard.value, out);
    collectUses(arm.body, out);
  }
}

/**
 * Collect the names of single-segment paths referenced in an expression.
 * Deliberately name-based, not `BindingId`-based: matching by resolved
 * binding identity is the CFG's job, but a borrow's own last-use tracking
 * only needs to know whether its name is mentioned again later in the same
 * block.
 */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
function collectUses(expression: Semantics.Expression, out: Set<string>): void {
  switch (expression.kind) {
    case "PathExpression": {
      const { segments } = expression.path;
      const name = segments.length === 1 ? segments[0] : undefined;
      if (name !== undefined) {
        out.add(name);
      }
      return;
    }
    case "CallExpression":
      collectCallLikeUses(expression.callee, expression.arguments, out);
      return;
    case "ReferenceExpression":
    case "DereferenceExpression":
      collectUses(expression.operand, out);
      return;
    case "BinaryExpression":
      collectUses(expression.left, out);
      collectUses(expression.right, out);
      return;
    case "UnaryExpression":
      collectUses(expression.operand, out);
      return;
    case "AssignExpression":
    case "CompoundAssignExpression":
      collectUses(expression.lhs, out);
      collectUses(expression.rhs, out);
      return;
    case "FieldAccessExpression":
      collectUses(expression.object, out);
      return;
    case "MethodCallExpression":
      collectCallLikeUses(expression.receiver, expression.arguments, out);
      return;
    case "IndexExpression":
      collectUses(expression.object, out);
      collectUses(expression.index, out);
      return;
    case "TupleExpression":
    case "ArrayExpression":
      for (const element of expression.elements) collectUses(element, out);
      return;
    case "ArrayRepeatExpression":
      collectUses(expression.value, out);
      return;
    case "RangeExpression":
      collectRangeExpressionUses(expression, out);
      return;
    case "StructExpression":
      collectStructExpressionUses(expression, out);
      return;
    case "IfExpression":
      collectIfExpressionUses(expression, out);
      return;
    case "LetExpression":
      // Same unscoped over-approximation as MatchExpression below - a
      // pattern-bound name referenced in `thenBranch` is already collected
      // by the `IfExpression` case's own statement walk, same as any other
      // name.
      collectUses(expression.scrutinee, out);
      return;
    case "MatchExpression":
      collectMatchExpressionUses(expression, out);
      return;
    case "Block":
      collectBlockUses(expression, out);
      return;
    case "StringLiteral":
    case "IntLiteral":
    case "FloatLiteral":
    case "BoolLiteral":
    case "CharLiteral":
      return;
    default:
      assertNever(
        expression,
        `Unexpected AST node: ${JSON.stringify(expression)}`,
      );
  }
}

/** Collect the names of single-segment paths referenced in a statement. */
function statementUses(statement: Semantics.Statement, out: Set<string>): void {
  switch (statement.kind) {
    case "LetStatement":
      if (isSome(statement.initializer)) {
        collectUses(statement.initializer.value, out);
      }
      return;
    case "ExpressionStatement":
      collectUses(statement.expression, out);
      return;
    case "Function":
    case "FunctionSignature":
    case "Struct":
    case "Enum":
    case "Trait":
    case "Impl":
    case "Const":
    case "Static":
      // Local item declarations do not directly use outer bindings in Slice 1/2.
      return;
    default:
      assertNever(
        statement,
        `Unexpected AST node: ${JSON.stringify(statement)}`,
      );
  }
}

/** Names used by a block's own fork condition and/or trailing expression - the "tail" past its own statement list. */
function tailUses(block: BasicBlock): Set<string> {
  const uses = new Set<string>();
  if (isSome(block.forkCondition)) {
    collectUses(block.forkCondition.value, uses);
  }
  if (isSome(block.trailingExpression)) {
    collectUses(block.trailingExpression.value, uses);
  }
  return uses;
}

/**
 * The last statement index (within `block.statements`) at which `name` is
 * used, starting the scan just after `declIndex`. Returns `block.statements.length`
 * (a sentinel past the last real index) if `name` is only used in the block's
 * own tail (fork condition / trailing expression), or `declIndex` itself if
 * `name` is never used again in this block.
 */
function localLastUseIndex(
  block: BasicBlock,
  name: string,
  declIndex: number,
): number {
  let last = declIndex;
  for (let index = declIndex + 1; index < block.statements.length; index += 1) {
    const statement = block.statements[index];
    if (statement === undefined) {
      continue;
    }
    const uses = new Set<string>();
    statementUses(statement, uses);
    if (uses.has(name)) {
      last = index;
    }
  }
  if (tailUses(block).has(name)) {
    last = block.statements.length;
  }
  return last;
}

/**
 * A binding's extent within a single block: its last use starting just after
 * `fromIndex` (see `localLastUseIndex`), or `+Infinity` if the binding is
 * still live out of this block (its extent continues into a successor
 * block, handled by `borrowsOverlap` via `reachSets`/`reachableWhileLive`).
 *
 * @param name - The binding's source name.
 * @param bindingId - The binding's own `BindingId`.
 * @param block - The block to compute the extent within.
 * @param liveness - The enclosing function's liveness dataflow result.
 * @param fromIndex - Where to start scanning for uses: the binding's own
 *   `declIndex` when `block` is where it was declared (`borrowLocalExtent`),
 *   or `-1` to scan the whole block when the binding merely enters `block`
 *   already live, from an earlier block (`borrowReachesInto`).
 *
 * @returns The last statement index at which `name` is used within `block`,
 *   or `Number.POSITIVE_INFINITY` if the binding remains live past it.
 */
function extentWithinBlock(
  name: string,
  bindingId: BindingId,
  block: BasicBlock,
  liveness: Liveness,
  fromIndex: number,
): number {
  const last = localLastUseIndex(block, name, fromIndex);
  const liveOut =
    liveness.blocks.get(block.id)?.liveOut ?? new Set<BindingId>();
  return liveOut.has(bindingId) ? Number.POSITIVE_INFINITY : last;
}

function borrowLocalExtent(
  borrow: Borrow,
  block: BasicBlock,
  liveness: Liveness,
): number {
  return extentWithinBlock(
    borrow.name,
    borrow.bindingId,
    block,
    liveness,
    borrow.declIndex,
  );
}

/**
 * Every block reachable from `startBlockId`'s successors while `bindingId`
 * remains live-in - the cross-block boundary condition `liveness.ts`'s module
 * doc describes as the missing half of NLL extent computation (the other half
 * being `borrowLocalExtent`'s intra-block last-use). Expansion stops the
 * moment a path's liveIn no longer contains `bindingId`, since that means the
 * binding is already dead along that path by the dataflow's own fixpoint.
 */
function requireBlock(
  blockById: ReadonlyMap<number, BasicBlock>,
  id: number,
): BasicBlock {
  const block = blockById.get(id);
  if (block === undefined) {
    throw new Error(`Unknown block ${String(id)}`);
  }
  return block;
}

function reachableWhileLive(
  startBlockId: number,
  bindingId: BindingId,
  blockById: ReadonlyMap<number, BasicBlock>,
  liveness: Liveness,
): ReadonlySet<number> {
  const visited = new Set<number>();
  const stack = [...requireBlock(blockById, startBlockId).successors];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || visited.has(id)) {
      continue;
    }
    const liveIn = liveness.blocks.get(id)?.liveIn ?? new Set<BindingId>();
    if (!liveIn.has(bindingId)) {
      continue;
    }
    visited.add(id);
    stack.push(...requireBlock(blockById, id).successors);
  }
  return visited;
}

/** Every borrow's own `reachableWhileLive` set, computed once so `checkExclusivity`'s pairwise loop never recomputes the same borrow's reach set against every other borrow it's compared to. */
function reachSetsOf(
  borrows: readonly Borrow[],
  blockById: ReadonlyMap<number, BasicBlock>,
  liveness: Liveness,
): ReadonlyMap<Borrow, ReadonlySet<number>> {
  return new Map(
    borrows.map((borrow) => [
      borrow,
      reachableWhileLive(borrow.blockId, borrow.bindingId, blockById, liveness),
    ]),
  );
}

/**
 * Whether `borrow` is still alive at `atBlock`'s own `declIndex`, for some
 * other borrow declared there. `reach` (from `reachableWhileLive`) only
 * establishes that `borrow` is live-in to `atBlock` - it says nothing about
 * *where within* `atBlock` `borrow` actually dies. Scanning `atBlock` from
 * its start (`extentWithinBlock(..., -1)`) answers that, so a borrow whose
 * last use falls early in a shared block isn't mistaken for still conflicting
 * with a later, unrelated borrow declared further down that same block.
 */
function borrowReachesInto(
  borrow: Borrow,
  reach: ReadonlySet<number>,
  atBlock: BasicBlock,
  declIndex: number,
  liveness: Liveness,
): boolean {
  if (!reach.has(atBlock.id)) {
    return false;
  }
  const extent = extentWithinBlock(
    borrow.name,
    borrow.bindingId,
    atBlock,
    liveness,
    -1,
  );
  return declIndex <= extent;
}

/**
 * Whether two borrows' extents overlap. Same-block borrows compare
 * declaration/end indices directly (`borrowLocalExtent`); cross-block borrows
 * overlap iff either borrow's binding is still live at the other's own
 * declaration point (`borrowReachesInto`), not merely live-in to its block.
 */
function borrowsOverlap(
  a: Borrow,
  b: Borrow,
  blockById: ReadonlyMap<number, BasicBlock>,
  liveness: Liveness,
  reachSets: ReadonlyMap<Borrow, ReadonlySet<number>>,
): boolean {
  if (a.blockId === b.blockId) {
    const block = requireBlock(blockById, a.blockId);
    const aEnd = borrowLocalExtent(a, block, liveness);
    const bEnd = borrowLocalExtent(b, block, liveness);
    return a.declIndex <= bEnd && b.declIndex <= aEnd;
  }
  const aReach = reachSets.get(a) ?? new Set<number>();
  const bReach = reachSets.get(b) ?? new Set<number>();
  return (
    borrowReachesInto(
      a,
      aReach,
      requireBlock(blockById, b.blockId),
      b.declIndex,
      liveness,
    ) ||
    borrowReachesInto(
      b,
      bReach,
      requireBlock(blockById, a.blockId),
      a.declIndex,
      liveness,
    )
  );
}

/** A name bound inside a destructuring pattern, paired with the place its position matches. */
interface PatternBindingSite {
  readonly name: Semantics.Identifier;
  readonly byRef: boolean;
  readonly mutable: boolean;
  readonly path: PlacePath;
}

/** A bare `let name = ...` binding, as opposed to a `&name` one or a destructuring pattern. */
function isPlainBinding(pattern: Semantics.Pattern): boolean {
  return pattern.kind === "BindingPattern" && !pattern.byRef;
}

function projectedPath(base: PlacePath, projection: Projection): PlacePath {
  return {
    baseName: base.baseName,
    projections: [...base.projections, projection],
  };
}

function arrayLengthOf(type: Semantics.Type): number | undefined {
  const inner = type.kind === "ReferenceType" ? type.referent : type;
  return inner.kind === "ArrayType" ? inner.length : undefined;
}

interface SliceShape {
  readonly restAt: number;
  readonly count: number;
  readonly length: number | undefined;
}

/** A fixed-length array's positions are statically distinct, counted from the end for those after a rest; without a known length they fall back to a dynamic index. */
function sliceElementProjection(
  position: number,
  shape: SliceShape,
): Projection {
  if (shape.restAt < 0 || position < shape.restAt) {
    return { kind: "Element", position };
  }
  if (shape.length === undefined) {
    return { kind: "Index" };
  }
  return { kind: "Element", position: shape.length - (shape.count - position) };
}

function sliceRestProjection(shape: SliceShape): Projection {
  if (shape.length === undefined) {
    return { kind: "Index" };
  }
  return {
    kind: "Range",
    start: shape.restAt,
    end: shape.length - (shape.count - 1 - shape.restAt),
  };
}

function sliceBindingSites(
  pattern: Semantics.SlicePattern,
  basePath: PlacePath,
): readonly PatternBindingSite[] {
  const shape: SliceShape = {
    restAt: pattern.elements.findIndex(
      (element) => element.kind === "RestPattern",
    ),
    count: pattern.elements.length,
    length: arrayLengthOf(pattern.type),
  };
  return pattern.elements.flatMap((element, position) => {
    if (element.kind !== "RestPattern") {
      return patternBindingSites(
        element,
        projectedPath(basePath, sliceElementProjection(position, shape)),
      );
    }
    return isSome(element.name)
      ? [
          {
            name: element.name.value,
            byRef: element.byRef,
            mutable: element.mutable,
            path: projectedPath(basePath, sliceRestProjection(shape)),
          },
        ]
      : [];
  });
}

function structFieldBindingSites(
  field: Semantics.FieldPattern,
  basePath: PlacePath,
): readonly PatternBindingSite[] {
  const path = projectedPath(basePath, {
    kind: "Field",
    name: field.name.text,
  });
  if (isSome(field.pattern)) {
    return patternBindingSites(field.pattern.value, path);
  }
  return field.name.text === "_"
    ? []
    : [{ name: field.name, byRef: false, mutable: false, path }];
}

function bindingPatternSites(
  pattern: Semantics.BindingPattern,
  basePath: PlacePath,
): readonly PatternBindingSite[] {
  const own: readonly PatternBindingSite[] =
    pattern.name.text === "_"
      ? []
      : [
          {
            name: pattern.name,
            byRef: pattern.byRef,
            mutable: pattern.mutable,
            path: basePath,
          },
        ];
  return isSome(pattern.subpattern)
    ? [...own, ...patternBindingSites(pattern.subpattern.value, basePath)]
    : own;
}

/**
 * Every name a pattern binds, with the place its position matches, projected
 * from `basePath` (the place the pattern is matched against). A tuple or
 * tuple-struct position is as statically distinct as a named field, and a
 * fixed-length array's positions get their own `Element` projections.
 */
function patternBindingSites(
  pattern: Semantics.Pattern,
  basePath: PlacePath,
): readonly PatternBindingSite[] {
  switch (pattern.kind) {
    case "BindingPattern":
      return bindingPatternSites(pattern, basePath);
    case "TuplePattern":
    case "TupleStructPattern":
      return pattern.elements.flatMap((element, position) =>
        patternBindingSites(
          element,
          projectedPath(basePath, { kind: "Field", name: String(position) }),
        ),
      );
    case "StructPattern":
      return pattern.fields.flatMap((field) =>
        structFieldBindingSites(field, basePath),
      );
    case "OrPattern":
      return pattern.alternatives.flatMap((alt) =>
        patternBindingSites(alt, basePath),
      );
    case "SlicePattern":
      return sliceBindingSites(pattern, basePath);
    case "WildcardPattern":
    case "LiteralPattern":
    case "RangePattern":
    case "PathPattern":
      return [];
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

/** What a pattern is matched against: the place its positions project from, and how a name not written as `&`/`&mut` binds. */
interface PatternScrutinee {
  readonly referent: PlacePath;
  /** `true`/`false` when matching through a `&mut`/`&` reference binds every unmarked name as a reference of that kind; `undefined` when names bind by value. */
  readonly implicitMutable: boolean | undefined;
  readonly capability: CapabilityDecision;
  readonly origin: "expression" | "pattern";
  /** The initializer is an owned place, neither a borrow of one nor a reference to one, so a by-value sub-binding of reference type copies a reference stored in it. */
  readonly owned: boolean;
}

/**
 * Matching through a reference reaches its referent: an `&place` initializer
 * already names that place, and a reference-typed place is dereferenced.
 */
function patternScrutinee(
  initializer: Semantics.Expression,
): PatternScrutinee | undefined {
  const isReference = initializer.kind === "ReferenceExpression";
  const expression = isReference ? initializer.operand : initializer;
  const path = placeOf(expression);
  if (path === undefined) {
    return undefined;
  }
  const { type } = initializer;
  const reference = type.kind === "ReferenceType" ? type : undefined;
  const throughReference = reference !== undefined && !isReference;
  return {
    referent: throughReference ? projectedPath(path, { kind: "Deref" }) : path,
    implicitMutable: reference?.mutable,
    capability: throughReference
      ? referenceCapability(reference, path)
      : capabilityDecision(expression, true),
    origin: isReference ? "expression" : "pattern",
    owned: reference === undefined && !isReference,
  };
}

/** Writing through a reference-typed place is decided by that reference's own kind, not by whether the binding holding it is declared `mut`. */
function referenceCapability(
  reference: { readonly mutable: boolean },
  path: PlacePath,
): CapabilityDecision {
  if (reference.mutable) {
    return { kind: "allowed" };
  }
  return { kind: "blocked", through: describePlace(path) };
}

interface BorrowLocation {
  readonly blockId: number;
  readonly declIndex: number;
  readonly base: ResolvedBase | undefined;
}

/** The reference a by-value sub-binding copies out of an owned place (`let [p] = r;` with `r: [&mut P; 1]`): it holds a loan on that stored reference's referent until its last use. */
function storedReferenceOf(
  site: PatternBindingSite,
  scrutinee: PatternScrutinee,
): { readonly mutable: boolean } | undefined {
  const { type } = site.name;
  return !site.byRef && scrutinee.owned && type.kind === "ReferenceType"
    ? type
    : undefined;
}

/** The loan a by-value copy of a stored reference holds, on the place the array literal's recorded reference leads to when it recorded one for that slot, and on the slot's own referent otherwise. */
function storedReferenceBorrows(
  site: PatternBindingSite,
  stored: { readonly mutable: boolean },
  scrutinee: PatternScrutinee,
  location: BorrowLocation,
): readonly Borrow[] {
  const slot = site.path.projections[0];
  const recorded =
    site.path.projections.length === 1 && slot?.kind === "Element"
      ? (location.base?.slots ?? []).filter(
          (target) => target.slot === slot.position,
        )
      : [];
  const places: readonly PlaceVia[] =
    recorded.length > 0
      ? recorded.map((target) => ({
          place: {
            baseName: target.baseName,
            projections: target.prefix,
            baseId: target.id,
          },
          through: target.holders,
        }))
      : placesFrom(projectedPath(site.path, { kind: "Deref" }), location.base);
  return places.map(({ place, through }) => ({
    name: site.name.text,
    bindingId: site.name.tokenId,
    loanId: site.name.tokenId,
    place,
    capability: { kind: "allowed" },
    mutable: stored.mutable,
    origin: scrutinee.origin,
    transient: false,
    blockId: location.blockId,
    declIndex: location.declIndex,
    tokenId: site.name.tokenId,
    through,
  }));
}

/** The borrow a bound name holds, or `undefined` when it binds by value. An explicit `&`/`&mut` name checks its scrutinee's capability itself; one bound by the matching mode follows its reference's kind. */
function patternSiteBorrows(
  site: PatternBindingSite,
  scrutinee: PatternScrutinee,
  location: BorrowLocation,
): readonly Borrow[] {
  const stored = storedReferenceOf(site, scrutinee);
  const mutable = site.byRef ? site.mutable : scrutinee.implicitMutable;
  if (stored !== undefined) {
    return storedReferenceBorrows(site, stored, scrutinee, location);
  }
  if (mutable === undefined) {
    return [];
  }
  return placesFrom(site.path, location.base).map(({ place, through }) => ({
    name: site.name.text,
    bindingId: site.name.tokenId,
    loanId: site.name.tokenId,
    place,
    capability: site.byRef ? scrutinee.capability : { kind: "allowed" },
    mutable,
    origin: scrutinee.origin,
    transient: false,
    blockId: location.blockId,
    declIndex: location.declIndex,
    tokenId: site.name.tokenId,
    through,
  }));
}

function pushPatternBorrows(
  borrows: Borrow[],
  pattern: Semantics.Pattern,
  scrutinee: PatternScrutinee,
  location: BorrowLocation,
): void {
  for (const site of patternBindingSites(pattern, scrutinee.referent)) {
    borrows.push(...patternSiteBorrows(site, scrutinee, location));
  }
}

/**
 * The single-binding `let r = &[mut] base;` borrow, or, for a destructuring
 * pattern, a transient borrow of the whole initializer place: it has to be
 * exclusive (or shared) against every borrow live at this statement, even one
 * of a field the sub-bindings don't touch, but its lasting extent belongs to
 * the sub-bindings (`pushLetPatternBorrows`). A pattern binding several names
 * against a single-binding `&expr` initializer is only ever a destructuring.
 */
function pushExplicitReferenceBorrow(
  borrows: Borrow[],
  statement: Semantics.LetStatement,
  block: BasicBlock,
  index: number,
  baseIds: ReadonlyMap<BorrowSite, ResolvedBase>,
): void {
  const destructuring = !isPlainBinding(statement.pattern);
  const declarations = declarationsOf(statement.pattern);
  const declaration = declarations[0];
  if (
    !destructuring &&
    (declaration === undefined || declarations.length !== 1)
  ) {
    return;
  }
  const { initializer } = statement;
  if (!isSome(initializer)) {
    return;
  }
  const init = initializer.value;
  if (init.kind !== "ReferenceExpression") {
    return;
  }
  const holder =
    destructuring || declaration === undefined
      ? { name: TRANSIENT_BORROW_NAME, id: init.tokenId }
      : { name: declaration.name, id: declaration.id };
  const path = placeOf(init.operand);
  if (path === undefined) {
    return;
  }
  // A mutable `&`/`&mut` sub-binding checks this same scrutinee's capability
  // itself, so the transient borrow would only repeat its report.
  const capability: CapabilityDecision = patternBindingSites(
    statement.pattern,
    path,
  ).some((site) => site.byRef && site.mutable)
    ? { kind: "allowed" }
    : capabilityDecision(init.operand, true);
  for (const { place, through } of placesFrom(path, baseIds.get(statement))) {
    borrows.push({
      name: holder.name,
      bindingId: holder.id,
      loanId: holder.id,
      place,
      capability,
      mutable: init.mutable,
      origin: "expression",
      transient: destructuring,
      blockId: block.id,
      declIndex: index,
      tokenId: init.tokenId,
      through,
    });
  }
}

/** `r[0]` or `s.link`: a place inside a value that holds a reference, so copying it duplicates a reference that something else still holds. */
function readsStoredReference(expression: Semantics.Expression): boolean {
  const path = placeOf(expression);
  return (
    expression.type.kind === "ReferenceType" &&
    path !== undefined &&
    path.projections.length > 0
  );
}

/** `let [a, b] = [r, s];`: each by-value sub-binding holds a loan on the place its element's recorded reference leads to. An element that names no reference binding records nothing, so it holds no loan. */
function pushLiteralDestructuringBorrows(
  borrows: Borrow[],
  statement: Semantics.LetStatement,
  block: BasicBlock,
  index: number,
  baseIds: ReadonlyMap<BorrowSite, ResolvedBase>,
): void {
  const base = baseIds.get(statement);
  if (base === undefined || isPlainBinding(statement.pattern)) {
    return;
  }
  const scrutinee: PatternScrutinee = {
    referent: LITERAL_ROOT,
    implicitMutable: undefined,
    capability: { kind: "allowed" },
    origin: "pattern",
    owned: true,
  };
  for (const site of patternBindingSites(statement.pattern, LITERAL_ROOT)) {
    const position = readSlotOf(site);
    const stored = storedReferenceOf(site, scrutinee);
    if (
      stored !== undefined &&
      base.slots.some((target) => target.slot === position)
    ) {
      borrows.push(
        ...storedReferenceBorrows(site, stored, scrutinee, {
          blockId: block.id,
          declIndex: index,
          base,
        }),
      );
    }
  }
}

/** Every name a destructuring `let` binds as a reference into its scrutinee, whether written `&`/`&mut` or bound that way by matching through a reference. A plain binding is the single-binding borrow `pushExplicitReferenceBorrow` already records. */
function pushLetPatternBorrows(
  borrows: Borrow[],
  statement: Semantics.LetStatement,
  block: BasicBlock,
  index: number,
  baseIds: ReadonlyMap<BorrowSite, ResolvedBase>,
): void {
  const { initializer } = statement;
  if (!isSome(initializer)) {
    return;
  }
  if (initializer.value.kind === "ArrayExpression") {
    pushLiteralDestructuringBorrows(borrows, statement, block, index, baseIds);
    return;
  }
  const scrutinee = patternScrutinee(initializer.value);
  if (scrutinee === undefined) {
    return;
  }
  const base = baseIds.get(statement);
  const copiesReference =
    initializer.value.kind !== "ReferenceExpression" &&
    ((base?.aliases.length ?? 0) > 0 ||
      readsStoredReference(initializer.value));
  const plain = isPlainBinding(statement.pattern) && !copiesReference;
  pushPatternBorrows(
    borrows,
    statement.pattern,
    plain ? { ...scrutinee, implicitMutable: undefined } : scrutinee,
    { blockId: block.id, declIndex: index, base },
  );
}

/**
 * Every `&`/`&mut` pattern sub-binding of an `if let` condition's own
 * scrutinee. The binding only lives inside the then-branch, so the borrow is
 * attached to the then-block (`block.successors[0]`) rather than the forking
 * block itself, with `declIndex: -1` - the same "scan the whole block from
 * its start" sentinel `borrowReachesInto` already uses for a binding that
 * merely enters a block already live from an earlier one, since this borrow
 * is likewise live from before the then-block's first real statement.
 */
function pushConditionPatternRefBorrows(
  borrows: Borrow[],
  condition: Semantics.LetExpression,
  block: BasicBlock,
  baseIds: ReadonlyMap<BorrowSite, ResolvedBase>,
): void {
  const scrutinee = patternScrutinee(condition.scrutinee);
  const thenBlockId = block.successors[0];
  if (scrutinee === undefined || thenBlockId === undefined) {
    return;
  }
  pushPatternBorrows(
    borrows,
    condition.pattern,
    { ...scrutinee, implicitMutable: undefined, origin: "pattern" },
    { blockId: thenBlockId, declIndex: -1, base: baseIds.get(condition) },
  );
}

/**
 * Collect borrows created anywhere in the graph, either by `let r = &[mut]
 * base;` or by a `&`/`&mut` sub-binding inside a `let`/`if let` pattern.
 * Discovers borrows in every block, not just the entry block - fixes a real
 * gap where a borrow declared inside an `if`/`else` branch was previously
 * invisible to the checker entirely (see the module's own history).
 */
/** The place a reassignment's right-hand side lends: a `&place` lends that place, a reference-typed place lends what it points to. */
function loanedPath(rhs: Semantics.Expression): PlacePath | undefined {
  if (rhs.kind === "ReferenceExpression") {
    return placeOf(rhs.operand);
  }
  const path = placeOf(rhs);
  return path === undefined
    ? undefined
    : projectedPath(path, { kind: "Deref" });
}

/** `c = b;` hands `c` the loan `b` holds, from this statement on. */
function pushReassignmentBorrows(
  borrows: Borrow[],
  assignment: Semantics.AssignExpression,
  at: {
    readonly blockId: number;
    readonly declIndex: number;
    readonly conditional: boolean;
  },
  baseIds: ReadonlyMap<BorrowSite, ResolvedBase>,
): void {
  const base = baseIds.get(assignment);
  const path = loanedPath(assignment.rhs);
  const { type } = assignment.rhs;
  if (
    base?.holder === undefined ||
    path === undefined ||
    type.kind !== "ReferenceType"
  ) {
    return;
  }
  const { holder } = base;
  for (const { place, through } of placesFrom(path, base)) {
    borrows.push({
      name: holder.name,
      bindingId: holder.id,
      loanId: assignment.lhs.tokenId,
      place,
      capability: { kind: "allowed" },
      mutable: type.mutable,
      origin: "pattern",
      transient: false,
      blockId: at.blockId,
      declIndex: at.declIndex,
      tokenId: assignment.lhs.tokenId,
      through,
      reassignment: { conditional: at.conditional },
    });
  }
}

/** Whether some path from entry to a function exit skips `blockId`: a block on every path always runs. */
function isSkippable(graph: ControlFlowGraph, blockId: number): boolean {
  if (graph.entry === blockId) {
    return false;
  }
  const byId = new Map(graph.blocks.map((block) => [block.id, block]));
  const seen = new Set<number>([graph.entry]);
  const pending = [graph.entry];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const successors = byId.get(id)?.successors ?? [];
    if (successors.length === 0) {
      return true;
    }
    for (const next of successors) {
      if (next !== blockId && !seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return false;
}

function collectBorrowsFromGraph(
  graph: ControlFlowGraph,
  baseIds: ReadonlyMap<BorrowSite, ResolvedBase>,
): Borrow[] {
  const borrows: Borrow[] = [];
  for (const block of graph.blocks) {
    let skippable: boolean | undefined;
    const conditional = (): boolean => {
      skippable ??= isSkippable(graph, block.id);
      return skippable;
    };
    if (
      isSome(block.forkCondition) &&
      block.forkCondition.value.kind === "LetExpression"
    ) {
      pushConditionPatternRefBorrows(
        borrows,
        block.forkCondition.value,
        block,
        baseIds,
      );
    }
    for (let index = 0; index < block.statements.length; index += 1) {
      const statement = block.statements[index];
      if (statement?.kind === "LetStatement") {
        pushExplicitReferenceBorrow(borrows, statement, block, index, baseIds);
        pushLetPatternBorrows(borrows, statement, block, index, baseIds);
      } else if (
        statement?.kind === "ExpressionStatement" &&
        statement.expression.kind === "AssignExpression"
      ) {
        pushReassignmentBorrows(
          borrows,
          statement.expression,
          {
            blockId: block.id,
            declIndex: index,
            conditional: conditional(),
          },
          baseIds,
        );
      }
    }
    pushTrailingReassignmentBorrows(borrows, { block, conditional }, baseIds);
  }
  return borrows;
}

/** A block's last expression is not a statement when it has no semicolon, but an assignment there still hands its binding a loan. */
function pushTrailingReassignmentBorrows(
  borrows: Borrow[],
  where: {
    readonly block: BasicBlock;
    readonly conditional: () => boolean;
  },
  baseIds: ReadonlyMap<BorrowSite, ResolvedBase>,
): void {
  const { block, conditional } = where;
  if (
    isSome(block.trailingExpression) &&
    block.trailingExpression.value.kind === "AssignExpression"
  ) {
    pushReassignmentBorrows(
      borrows,
      block.trailingExpression.value,
      {
        blockId: block.id,
        declIndex: block.statements.length,
        conditional: conditional(),
      },
      baseIds,
    );
  }
}

/** Map each reachable declaration (params and every block-owned `let`) to whether it was declared with the `mut` capability, keyed by `BindingId` so same-named bindings in different scopes never collide (see the module doc). */
function capabilitiesFromDeclarations(
  declarations: readonly Declaration[],
): Map<BindingId, boolean> {
  const capabilities = new Map<BindingId, boolean>();
  for (const declaration of declarations) {
    capabilities.set(declaration.id, declaration.mutable);
  }
  return capabilities;
}

/**
 * Describe a borrow for diagnostic messages.
 */
function describeBorrow(borrow: Borrow): string {
  return borrow.mutable ? "&mut" : "&";
}

function spanOf(tokens: readonly Token[], id: number): Option<Span> {
  const token = tokens[id];
  return token !== undefined ? some(token.span) : none();
}

/** `id` always comes from a real parsed `ReferenceExpression`'s own `tokenId`, so a missing token here is unreachable given a well-formed compile - an ICE, not a legitimate "unknown offset" (offset `0` would otherwise look like a plausible real location). */
function offsetOf(tokens: readonly Token[], id: number): number {
  const token = tokens[id];
  assert(token !== undefined, `Unknown token ${String(id)}`);
  return token.span.start;
}

/** The direct sub-expressions of `expression`, including those held in a nested block's statements and a match arm. A nested function or impl is not entered: `collectOwnedFunctions` already visits each one on its own. */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
function childExpressions(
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

/**
 * A `&mut` taken through a shared reference anywhere other than a `let`
 * initializer, which `collectBorrowsFromGraph` already reports (its token ids
 * arrive as `handled`). A call argument, a method receiver and a downcast
 * receiver reach the borrow checker only through this walk.
 */
function checkNestedMutableBorrows(
  expression: Semantics.Expression,
  handled: ReadonlySet<number>,
  diagnostics: Diagnostic[],
  tokens: readonly Token[],
): void {
  if (
    expression.kind === "ReferenceExpression" &&
    expression.mutable &&
    !handled.has(expression.tokenId)
  ) {
    const capability = capabilityDecision(expression.operand, true);
    if (capability.kind === "blocked") {
      diagnostics.push(
        errorDiagnostic(
          {
            kind: "OwnBorrowMutThroughShared",
            place: describePlace(
              placeOf(expression.operand) ?? { baseName: "_", projections: [] },
            ),
            through: capability.through,
          },
          spanOf(tokens, expression.tokenId),
        ),
      );
    }
  }
  for (const child of childExpressions(expression)) {
    checkNestedMutableBorrows(child, handled, diagnostics, tokens);
  }
}

function checkCapabilities(
  borrows: readonly Borrow[],
  capabilities: ReadonlyMap<BindingId, boolean>,
  diagnostics: Diagnostic[],
  tokens: readonly Token[],
): void {
  for (const borrow of borrows) {
    if (!borrow.mutable) {
      continue;
    }
    switch (borrow.capability.kind) {
      case "allowed":
        continue;
      case "blocked":
        diagnostics.push(
          errorDiagnostic(
            {
              kind: "OwnBorrowMutThroughShared",
              place: describePlace(borrow.place),
              through: borrow.capability.through,
            },
            spanOf(tokens, borrow.tokenId),
          ),
        );
        continue;
      case "root-mut-required":
        if (
          borrow.origin === "pattern" &&
          borrow.place.baseId !== undefined &&
          capabilities.get(borrow.place.baseId) === false
        ) {
          diagnostics.push(
            errorDiagnostic(
              {
                kind: "OwnBorrowMutNotDeclaredMut",
                baseName: borrow.place.baseName,
              },
              spanOf(tokens, borrow.tokenId),
            ),
          );
        }
        continue;
      default:
        assertNever(borrow.capability);
    }
  }
}

/** A transient borrow and the sub-bindings of its own `let` describe one borrow, so they never conflict with each other. */
function sameStatementAsTransient(a: Borrow, b: Borrow): boolean {
  return (
    (a.transient || b.transient) &&
    a.blockId === b.blockId &&
    a.declIndex === b.declIndex
  );
}

/** One reference binding holds one loan at a time: the several places it may lead to, and the loans it takes on reassignment, are never two borrows to compare. */
function alternativeTargetsOfOneBorrow(a: Borrow, b: Borrow): boolean {
  return a.bindingId === b.bindingId;
}

/** A reassignment loan the assignment may skip (`if cond { c = d; }`): it exists only on the paths that ran that assignment. An unconditional one is on every path, so nothing is taken without it. */
function takenByConditionalReassignment(loan: Borrow): boolean {
  return loan.reassignment?.conditional === true;
}

/** `borrow` comes after `earlier` in the order blocks are built, which is source order for structured control flow. */
function followsInFlow(borrow: Borrow, earlier: Borrow): boolean {
  return (
    borrow.blockId > earlier.blockId ||
    (borrow.blockId === earlier.blockId && borrow.declIndex > earlier.declIndex)
  );
}

/** Every copy of the reassigned binding that `borrow` was derived through (what follows it in the ancestry chain) was made after the assignment, by source order of the ids: a copy made earlier holds the old reference whether or not the assignment ran. */
function copiedOnlyAfter(borrow: Borrow, reassignment: Borrow): boolean {
  const at = borrow.through.lastIndexOf(reassignment.bindingId);
  return (
    at >= 0 &&
    borrow.through.slice(at + 1).every((id) => id > reassignment.loanId)
  );
}

/** `borrow` derives from the binding `reassignment` belongs to, after that assignment in flow, yet not through it: it was taken on a path where the assignment did not run. */
function takenWithoutReassignment(
  borrow: Borrow,
  reassignment: Borrow,
): boolean {
  return (
    takenByConditionalReassignment(reassignment) &&
    followsInFlow(borrow, reassignment) &&
    borrow.through.includes(reassignment.bindingId) &&
    !borrow.through.includes(reassignment.loanId) &&
    copiedOnlyAfter(borrow, reassignment)
  );
}

/**
 * Whether `a` and `b` outright conflict: same base, at least one mutable,
 * their places statically overlap, and their extents are simultaneously
 * live. Each check below is a separate, independent reason two borrows of
 * the same base can still coexist - see `borrowsOverlap` for the extent
 * check's own intra-block/cross-block split.
 */
function borrowsConflict(
  a: Borrow,
  b: Borrow,
  blockById: ReadonlyMap<number, BasicBlock>,
  liveness: Liveness,
  reachSets: ReadonlyMap<Borrow, ReadonlySet<number>>,
): boolean {
  if (!samePlaceBase(a.place, b.place)) {
    return false;
  }
  if (sameStatementAsTransient(a, b) || alternativeTargetsOfOneBorrow(a, b)) {
    return false;
  }
  if (a.through.includes(b.loanId) || b.through.includes(a.loanId)) {
    return false;
  }
  if (takenWithoutReassignment(a, b) || takenWithoutReassignment(b, a)) {
    return false;
  }
  if (!a.mutable && !b.mutable) {
    return false; // any number of shared borrows may coexist
  }
  if (!placesOverlap(a.place, b.place)) {
    return false; // statically distinct places (e.g. disjoint fields) never conflict
  }
  return borrowsOverlap(a, b, blockById, liveness, reachSets);
}

function buildConflictingBorrowsDiagnostic(
  a: Borrow,
  b: Borrow,
  tokens: readonly Token[],
): Diagnostic {
  const firstBorrowSpan = spanOf(tokens, a.tokenId);
  return {
    ...errorDiagnostic(
      {
        kind: "OwnConflictingBorrows",
        place: describePlace(a.place),
        first: describeBorrow(a),
        firstOffset: String(offsetOf(tokens, a.tokenId)),
        second: describeBorrow(b),
        secondOffset: String(offsetOf(tokens, b.tokenId)),
      },
      spanOf(tokens, b.tokenId),
    ),
    relatedSpans: isSome(firstBorrowSpan)
      ? [
          {
            span: firstBorrowSpan.value,
            label: { kind: "LabelBorrowHere", borrow: describeBorrow(a) },
          },
        ]
      : [],
  };
}

/**
 * Whether a transient borrow's conflict with another borrow is already
 * reported through a sub-binding of the same `let` that conflicts with it too,
 * so one mistake is not reported twice.
 */
function reportedBySubBinding(
  a: Borrow,
  b: Borrow,
  borrows: readonly Borrow[],
  blockById: ReadonlyMap<number, BasicBlock>,
  liveness: Liveness,
  reachSets: ReadonlyMap<Borrow, ReadonlySet<number>>,
): boolean {
  if (a.transient === b.transient) {
    return false;
  }
  const [transient, other] = a.transient ? [a, b] : [b, a];
  return borrows.some(
    (sibling) =>
      !sibling.transient &&
      sibling.blockId === transient.blockId &&
      sibling.declIndex === transient.declIndex &&
      borrowsConflict(sibling, other, blockById, liveness, reachSets),
  );
}

/**
 * Conflicts are checked pairwise, over every borrow anywhere in the function
 * (not just its entry block - see `collectBorrowsFromGraph`), using
 * `borrowsOverlap` to combine intra-block last-use with cross-block liveness
 * as the extent's boundary condition.
 */
function checkExclusivity(
  borrows: readonly Borrow[],
  blockById: ReadonlyMap<number, BasicBlock>,
  liveness: Liveness,
  diagnostics: Diagnostic[],
  tokens: readonly Token[],
): void {
  const reachSets = reachSetsOf(borrows, blockById, liveness);
  for (let i = 0; i < borrows.length; i += 1) {
    const a = borrows[i];
    if (a === undefined) {
      continue;
    }
    for (let j = i + 1; j < borrows.length; j += 1) {
      const b = borrows[j];
      if (b === undefined) {
        continue;
      }
      if (
        borrowsConflict(a, b, blockById, liveness, reachSets) &&
        !reportedBySubBinding(a, b, borrows, blockById, liveness, reachSets)
      ) {
        diagnostics.push(buildConflictingBorrowsDiagnostic(a, b, tokens));
      }
    }
  }
}

function checkFunction(
  fn: Semantics.FunctionDef,
  diagnostics: Diagnostic[],
  tokens: readonly Token[],
): void {
  const graph = buildControlFlowGraph(fn);
  const liveness = computeLiveness(graph);
  const blockById = new Map<number, BasicBlock>(
    graph.blocks.map((block) => [block.id, block]),
  );
  const baseIds = resolveBorrowBases(fn);
  const borrows = collectBorrowsFromGraph(graph, baseIds);
  const capabilities = capabilitiesFromDeclarations(collectDeclarations(graph));
  checkCapabilities(borrows, capabilities, diagnostics, tokens);
  checkNestedMutableBorrows(
    fn.body,
    new Set(borrows.map((borrow) => borrow.tokenId)),
    diagnostics,
    tokens,
  );
  checkExclusivity(borrows, blockById, liveness, diagnostics, tokens);
}

/**
 * NLL ownership analysis: enforces `&mut` capability and borrow exclusivity
 * (at most one `&mut` xor any number of `&`) using per-function CFG/liveness
 * (`control-flow-graph.ts`/`liveness.ts`, from #21) so that borrow extents end
 * at last use across block boundaries, not just within one straight-line list.
 *
 * @param program The semantically analyzed program.
 * @param tokens The array of tokens.
 *
 * @returns An array of diagnostics indicating any borrow-checking violations found in the program.
 */
export function checkBorrows(
  program: Semantics.Program,
  tokens: readonly Token[],
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const fn of collectOwnedFunctions(program)) {
    checkFunction(fn, diagnostics, tokens);
  }
  return diagnostics;
}
