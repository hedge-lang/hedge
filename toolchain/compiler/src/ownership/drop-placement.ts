/**
 * @module
 *
 * Scope-end drop placement.
 *
 * Follows where each binding's value goes, to decide what is left to release
 * when its scope ends. It does not judge whether a use is allowed; the move
 * checker over the MIR does, so a use never changes what is owned. The one
 * exception is a binding a pattern had to take whole (see `takeWhole`).
 *
 * This is a second, independent recursive walk over the same
 * Semantics.FunctionDef that buildControlFlowGraph() lowers. Merging
 * state at an `if`/`else` join requires knowing which block is the matching
 * join for a given fork; reconstructing that from a flat successors[] array
 * is fiddly, whereas recursing over the AST's own branch structure gets it
 * for free.
 *
 * The graph is built and returned per function (as
 * {@link FunctionOwnership.graph}), but this pass does not use it.
 *
 * Which declaration each use names comes from the analyzer's record; move
 * state is keyed by BindingId (a declaration's own tokenId).
 */

import { assert, assertNever } from "../assert.js";
import {
  type Diagnostic,
  type DiagnosticKind,
  errorDiagnostic,
  renderDiagnosticMessage,
  warningDiagnostic,
} from "../diagnostics/index.js";
import type { Token } from "../lexer/token.js";
import type { Span } from "../span.js";
import { isSome, none, some, type Option } from "../option.js";
import { hasCapability } from "../semantics/type-capabilities.js";
import type * as Semantics from "../semantics/ast.js";
import { collectOwnedFunctions } from "../semantics/walk.js";
import type {
  BindingId,
  Bindings,
  ControlFlowGraph,
  Declaration,
} from "./control-flow-graph.js";
import { buildControlFlowGraph } from "./control-flow-graph.js";

/**
 * A binding's move state within one function body. This vocabulary is
 * specific to this pass, not spec-quoted: the full post-Slice-2 region
 * lattice (specification/0002-execution-model.md, 0004-mutability.md) is
 * OWNED/SHARED/EXCLUSIVE-BORROW/UNBOUND with `let` eagerly OWNED. Slice 1
 * adds UNINITIALIZED because it alone has deferred-init bindings
 * (`let mut x: i32;` with no initializer).
 *
 * `Unbound` and `ConditionallyMoved` are deliberately distinct states, not
 * one state with a comment explaining the difference: `Unbound` means moved
 * on every reachable path (nothing to drop, unambiguously);
 * `ConditionallyMoved` means moved on some reachable path but not others -
 * the binding may still be Owned depending on which branch actually ran.
 * `Uninitialized` and `PossiblyUninitialized` are the same distinction on
 * the other axis: `Uninitialized` means never constructed on any reachable
 * path; `PossiblyUninitialized` means constructed on some path but not
 * others - the binding may still be Owned depending on which branch ran.
 * Slice 1 has no drop-flag mechanism (that's Slice 2, per ROADMAP.md), so it
 * cannot correctly decide whether to drop a `ConditionallyMoved` or
 * `PossiblyUninitialized` binding; collapsing either into its "definitely
 * gone" sibling (`Unbound`/`Uninitialized`) would silently under-drop on the
 * branch that did construct it. Keeping these separate `kind`s forces every
 * consumer of `MoveState` (see `moveBinding`, `dropDecision`) to make an
 * explicit decision via exhaustive matching instead of one being able to
 * quietly forget them.
 */
type MoveState =
  | { readonly kind: "Uninitialized" }
  | { readonly kind: "Owned" }
  | {
      readonly kind: "Unbound";
      readonly moveStatementTokenId: number;
    }
  | {
      readonly kind: "ConditionallyMoved";
      readonly moveStatementTokenId: number;
    }
  | { readonly kind: "PossiblyUninitialized" }
  | { readonly kind: "PartiallyMoved"; readonly moved: readonly MovedPlace[] };

/**
 * A field path moved out of a binding, e.g. `["i", "x"]` for `o.i.x`.
 * `siblings[k]` is every declared field of the struct that owns `path[k]`,
 * so the fields a partial move leaves behind can be computed without a
 * second struct lookup.
 */
interface MovedPlace {
  readonly path: readonly string[];
  readonly siblings: readonly (readonly Semantics.OwnerField[])[];
  readonly moveStatementTokenId: number;
  /**
   * Set once a branch merge has reported this place as moved on only some
   * paths, so an enclosing merge does not report it again.
   */
  readonly conditional?: true;
}

type StateMap = Map<BindingId, MoveState>;

/**
 * A declaration whose scope-end drop can't be statically decided: it was
 * moved on some reachable path but not others (see the `MoveState` doc
 * comment's `ConditionallyMoved` case), and unlike `BranchDrop` below, no
 * single fork's branches can be shown to fully account for it (chiefly:
 * loops, ROADMAP Slice 6 -- a value moved on some iterations but not others
 * can't be attributed to a specific static branch, since the same code point
 * is reached with different history across iterations). `moveStatementTokenId`
 * names the exact statement whose move makes this ambiguous, so JSIM lowering
 * can inject the flag-clear write immediately after it. Currently unreachable
 * without loops -- see `attributeConditionalMoves`, which resolves every
 * fork-local conditional move statically before it ever reaches here.
 */
export interface ConditionalDrop {
  readonly declaration: Declaration;
  readonly moveStatementTokenId: number;
}

/**
 * A conditional move fully resolved by static duplication (matches rustc's
 * drop elaboration): `declaration` is Owned on exactly one side of the `if`
 * named by `ifTokenId` and definitely moved on the other, so the drop is
 * attributed directly to the still-owning `branch` instead of needing a
 * runtime flag. See `attributeConditionalMoves`.
 */
export interface BranchDrop {
  readonly declaration: Declaration;
  readonly ifTokenId: number;
  readonly branch: "then" | "else";
}

/**
 * A binding with some fields moved out: it is not disposed whole, only the
 * fields still owned at scope end are, each at `declaration`'s own position
 * in the drop order. `remaining` is in the order its entries are declared as
 * `using` bindings, so the last one releases first: field declaration order
 * for a struct, descending index order for an array. One entry per owned
 * field path that has something to release.
 */
export interface PartialDrop {
  readonly declaration: Declaration;
  readonly remaining: readonly RemainingPlace[];
}

/**
 * `guarded` marks a place whose type is an abstract generic parameter: at
 * runtime it may hold a value with nothing to release, so its release must
 * tolerate that instead of assuming a disposable object.
 */
interface RemainingPlace {
  readonly path: readonly string[];
  readonly guarded: boolean;
}

export interface FunctionOwnership {
  readonly graph: ControlFlowGraph;
  /**
   * Drop points keyed by the owning `Semantics.Block`'s own tokenId,
   * in reverse declaration order.
   */
  readonly drops: ReadonlyMap<number, readonly Declaration[]>;
  /**
   * Conditionally-dropped declarations, keyed the same way as `drops`.
   * These need a drop-flag guard at codegen instead of a plain `using`.
   * Currently always empty without loops -- see `ConditionalDrop`.
   */
  readonly conditionalDrops: ReadonlyMap<number, readonly ConditionalDrop[]>;
  /** Partially-moved declarations, keyed the same way as `drops`. */
  readonly partialDrops: ReadonlyMap<number, readonly PartialDrop[]>;
  /** Conditional moves resolved via static duplication. See `BranchDrop`. */
  readonly branchDrops: readonly BranchDrop[];
}

export interface OwnershipCheckResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly functions: ReadonlyMap<string, FunctionOwnership>;
}

interface Ctx {
  readonly tokens: readonly Token[];
  readonly diagnostics: Diagnostic[];
  readonly drops: Map<number, Declaration[]>;
  readonly conditionalDrops: Map<number, ConditionalDrop[]>;
  readonly partialDrops: Map<number, PartialDrop[]>;
  readonly branchDrops: BranchDrop[];
  /**
   * Every declaration in the function currently being walked, keyed by its
   * own `BindingId`. Populated incrementally as `walkStatement`'s
   * `LetStatement` case and `walkFunction`'s param loop each discover a
   * real `Declaration` -- not derived from `collectDeclarations(graph)`,
   * which only reads a `BasicBlock`'s own `scopeExit.declarations` and so
   * has a documented blind spot for declarations made inside a confined
   * (value-position) scope (see `control-flow-graph.ts`'s
   * `recordConfinedScope`, which never sets a `scopeExit` at all). This
   * walk visits every `LetStatement` uniformly regardless of confinement,
   * so building the map here has no equivalent gap.
   */
  readonly declarationsById: Map<BindingId, Declaration>;
  /**
   * Bindings of an abstract type that took a non-`Copy` field out of its
   * owner. The owner stops releasing that field, so the binding takes over,
   * through a release that tolerates a value with nothing to release.
   */
  readonly guardedDestinations: Set<BindingId>;
  /** Bindings declared before the innermost branch being walked. */
  outsideBranch: ReadonlySet<BindingId>;
  /** Bindings a pattern took whole though it binds only parts of them. */
  readonly takenWhole: Set<BindingId>;
  /** See `CompileOptions.warnDropFlags` in driver.ts. */
  readonly warnDropFlags: boolean;
  readonly hasDropImpl: (type: Semantics.StructType) => boolean;
  /**
   * The tokenId of the statement currently being walked, updated at the top
   * of `walkStatement`. Read by `moveBinding` to stamp a move's
   * `moveStatementTokenId` -- the granularity JSIM lowering needs to inject a
   * drop-flag-clear write right after the statement that performed the move.
   */
  currentStatementTokenId: number;
}

function diagnosticSpan(
  tokens: readonly Token[],
  tokenId: number,
): Option<Span> {
  const token = tokens[tokenId];
  return token !== undefined ? some(token.span) : none();
}

function emitDiagnostic(ctx: Ctx, kind: DiagnosticKind, tokenId: number): void {
  ctx.diagnostics.push(
    errorDiagnostic(kind, diagnosticSpan(ctx.tokens, tokenId)),
  );
}

function emitWarning(ctx: Ctx, kind: DiagnosticKind, tokenId: number): void {
  ctx.diagnostics.push(
    warningDiagnostic(kind, diagnosticSpan(ctx.tokens, tokenId)),
  );
}

/**
 * The --warn-drop-flags message for a conditionally dropped declaration
 * (see CompileOptions.warnDropFlags in driver.ts). A pure function, kept
 * independently testable from the code path that calls it -- which, with no
 * loops yet (ROADMAP Slice 6), no program compilable today can reach; see
 * ConditionalDrop's own doc comment.
 */
export function conditionalDropFlagWarning(name: string): string {
  return renderDiagnosticMessage({ kind: "OwnConditionalDropFlag", name });
}

/**
 * Seed the move state of the binding `identifier` declares.
 * Wildcard (`_`) patterns bind no name and are silently skipped - they can
 * never be read back, so there is nothing to track.
 */
function registerBinding(
  state: StateMap,
  identifier: Semantics.Identifier,
  initialized: boolean,
): void {
  if (identifier.text === "_") {
    return;
  }
  state.set(
    identifier.tokenId,
    initialized ? { kind: "Owned" } : { kind: "Uninitialized" },
  );
}

interface ResolvedBinding {
  readonly id: BindingId;
  readonly name: string;
}

/**
 * `undefined` for a use that names no local of the enclosing function:
 * functions, builtins and already-diagnosed names.
 */
function resolveBinding(
  pathExpr: Semantics.PathExpression,
  bindings: Bindings,
): ResolvedBinding | undefined {
  const id = bindings.get(pathExpr.tokenId);
  const name = pathExpr.path.segments[0];
  if (id === undefined || name === undefined) return undefined;
  return { id, name };
}

function reportGone(
  ctx: Ctx,
  name: string,
  current: MoveState,
  tokenId: number,
): void {
  if (current.kind === "Unbound") {
    emitDiagnostic(ctx, { kind: "OwnUseOfMovedValue", name }, tokenId);
  } else if (current.kind === "ConditionallyMoved") {
    emitDiagnostic(ctx, { kind: "OwnUseOfPossiblyMovedValue", name }, tokenId);
  } else if (current.kind === "PartiallyMoved") {
    const [first] = current.moved;
    assert(first !== undefined, "PartiallyMoved carries a moved place");
    const moved = placeDescription(name, first.path);
    emitDiagnostic(
      ctx,
      { kind: "OwnUseOfPartiallyMovedValue", name, moved },
      tokenId,
    );
  }
}

/** Nothing of a binding a pattern took whole may be used again. */
function checkUse(
  ctx: Ctx,
  pathExpr: Semantics.PathExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  const resolved = resolveBinding(pathExpr, bindings);
  if (resolved === undefined || !ctx.takenWhole.has(resolved.id)) return;
  const current = state.get(resolved.id);
  if (current === undefined || current.kind === "Owned") return;
  reportGone(ctx, resolved.name, current, pathExpr.tokenId);
  ctx.takenWhole.delete(resolved.id);
}

/** A `Copy` value is duplicated, so only the others leave their binding. */
function moveBinding(
  ctx: Ctx,
  pathExpr: Semantics.PathExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  checkUse(ctx, pathExpr, state, bindings);
  const resolved = resolveBinding(pathExpr, bindings);
  if (resolved === undefined || hasCapability(pathExpr.type, "copy")) return;
  if (state.get(resolved.id)?.kind !== "Owned") return;
  state.set(resolved.id, {
    kind: "Unbound",
    moveStatementTokenId: ctx.currentStatementTokenId,
  });
}

/** `x = value;` resets `x` to `Owned` unconditionally, regardless of prior state. */
function reassign(
  pathExpr: Semantics.PathExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  const resolved = resolveBinding(pathExpr, bindings);
  if (resolved === undefined) {
    return;
  }
  state.set(resolved.id, { kind: "Owned" });
}

function cloneState(state: StateMap): StateMap {
  return new Map(state);
}

/**
 * Combine two predecessor states for the same binding at a branch merge.
 * Exhaustive over both sides' `kind` (nested switch, each with an
 * `assertNever` default) so a future 6th `MoveState` can't be silently
 * half-handled here - see the `MoveState` doc comment for why `Unbound`/
 * `ConditionallyMoved` and `Uninitialized`/`PossiblyUninitialized` must each
 * stay distinct rather than collapsing into their "definitely gone" sibling.
 *
 * The one invariant every branch here must preserve: if either side "could
 * still be Owned" (that's `Owned` itself, or either ambiguous state), the
 * result must also "could still be Owned" - never silently resolve to a
 * side that's definitely-not-owned (`Uninitialized`/`Unbound`) just because
 * the OTHER side happens to be definitely-not-owned too but for a different
 * reason. `Owned` + `Uninitialized` collapsing to plain `Uninitialized` was
 * exactly this mistake in an earlier version of this function - it silently
 * discarded the fact that the binding genuinely was constructed on one path.
 */
// eslint-disable-next-line complexity -- exhaustive over a 5x5 state pairing, not incidental branching
function combineStates(av: MoveState, bv: MoveState): MoveState {
  if (av.kind === "PartiallyMoved" || bv.kind === "PartiallyMoved") {
    return combinePartiallyMoved(av, bv);
  }
  switch (av.kind) {
    case "Owned":
      switch (bv.kind) {
        case "Owned":
          return { kind: "Owned" };
        case "Uninitialized":
          return { kind: "PossiblyUninitialized" };
        case "Unbound":
        case "ConditionallyMoved":
          return {
            kind: "ConditionallyMoved",
            moveStatementTokenId: bv.moveStatementTokenId,
          };
        case "PossiblyUninitialized":
          return { kind: "PossiblyUninitialized" };
        default:
          return assertNever(bv);
      }
    case "Uninitialized":
      switch (bv.kind) {
        case "Owned":
          return { kind: "PossiblyUninitialized" };
        case "Uninitialized":
          return { kind: "Uninitialized" };
        case "Unbound":
          // Neither path ever leaves the binding genuinely Owned (one never
          // constructed it, the other moved it away), so there is nothing
          // to drop either way - fold to Unbound rather than inventing a
          // third "doubly dead" state for a case with no drop-safety
          // consequence.
          return {
            kind: "Unbound",
            moveStatementTokenId: bv.moveStatementTokenId,
          };
        case "ConditionallyMoved":
          // `bv` may still be Owned on one of its own sub-paths - that
          // possibility must survive the merge, not be discarded just
          // because `av` is definitely-uninitialized.
          return {
            kind: "ConditionallyMoved",
            moveStatementTokenId: bv.moveStatementTokenId,
          };
        case "PossiblyUninitialized":
          return { kind: "PossiblyUninitialized" };
        default:
          return assertNever(bv);
      }
    case "Unbound":
      switch (bv.kind) {
        case "Uninitialized":
        case "Unbound":
          return {
            kind: "Unbound",
            moveStatementTokenId: av.moveStatementTokenId,
          };
        case "Owned":
        case "ConditionallyMoved":
          return {
            kind: "ConditionallyMoved",
            moveStatementTokenId: av.moveStatementTokenId,
          };
        case "PossiblyUninitialized":
          // `av` is definitely moved (never owned from here on); `bv` may
          // still be Owned on one of its own sub-paths, which must survive.
          return { kind: "PossiblyUninitialized" };
        default:
          return assertNever(bv);
      }
    case "ConditionallyMoved":
      switch (bv.kind) {
        case "Owned":
        case "Unbound":
        case "ConditionallyMoved":
        case "Uninitialized":
        case "PossiblyUninitialized":
          return {
            kind: "ConditionallyMoved",
            moveStatementTokenId: av.moveStatementTokenId,
          };
        default:
          return assertNever(bv);
      }
    case "PossiblyUninitialized":
      switch (bv.kind) {
        case "Owned":
        case "Uninitialized":
        case "Unbound":
          return { kind: "PossiblyUninitialized" };
        case "ConditionallyMoved":
          return {
            kind: "ConditionallyMoved",
            moveStatementTokenId: bv.moveStatementTokenId,
          };
        case "PossiblyUninitialized":
          return { kind: "PossiblyUninitialized" };
        default:
          return assertNever(bv);
      }
    default:
      return assertNever(av);
  }
}

/**
 * The merge rule for a side that has had a field moved out. Two partial
 * sides keep every place either side moved; against `Owned` the partial
 * side stands unchanged; against any other state the weaker guarantee wins,
 * since the binding is no longer provably holding all its fields.
 */
function combinePartiallyMoved(av: MoveState, bv: MoveState): MoveState {
  if (av.kind === "PartiallyMoved" && bv.kind === "PartiallyMoved") {
    const extra = bv.moved.filter(
      (m) => !av.moved.some((a) => pathsOverlap(a.path, m.path)),
    );
    return { kind: "PartiallyMoved", moved: [...av.moved, ...extra] };
  }
  const partial = av.kind === "PartiallyMoved" ? av : bv;
  const other = av.kind === "PartiallyMoved" ? bv : av;
  switch (other.kind) {
    case "Owned":
    case "PartiallyMoved":
      return partial;
    case "Unbound":
    case "ConditionallyMoved":
      return {
        kind: "ConditionallyMoved",
        moveStatementTokenId: other.moveStatementTokenId,
      };
    case "Uninitialized":
    case "PossiblyUninitialized":
      return { kind: "PossiblyUninitialized" };
    default:
      return assertNever(other);
  }
}

function pathsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && pathStartsWith(a, b);
}

/** A moved place present on one side of a merge but not the other. */
function divergingMove(av: MoveState, bv: MoveState): MovedPlace | undefined {
  const movedOf = (state: MoveState): readonly MovedPlace[] | undefined => {
    if (state.kind === "PartiallyMoved") return state.moved;
    return state.kind === "Owned" ? [] : undefined;
  };
  const aMoved = movedOf(av);
  const bMoved = movedOf(bv);
  if (aMoved === undefined || bMoved === undefined) return undefined;
  const unmatched = (
    xs: readonly MovedPlace[],
    ys: readonly MovedPlace[],
  ): MovedPlace | undefined =>
    xs.find(
      (x) =>
        x.conditional !== true && !ys.some((y) => pathsEqual(x.path, y.path)),
    );
  return unmatched(aMoved, bMoved) ?? unmatched(bMoved, aMoved);
}

/**
 * A field moved on one side while the other side moved or may have moved the
 * whole binding: the field's owner is gone on one path only, so it cannot be
 * released statically on both.
 */
function partialAgainstWholeMove(
  av: MoveState,
  bv: MoveState,
): MovedPlace | undefined {
  const wholeMove = (state: MoveState): boolean =>
    state.kind === "Unbound" || state.kind === "ConditionallyMoved";
  const unconditional = (state: MoveState): MovedPlace | undefined =>
    state.kind === "PartiallyMoved"
      ? state.moved.find((m) => m.conditional !== true)
      : undefined;
  if (wholeMove(bv)) return unconditional(av);
  return wholeMove(av) ? unconditional(bv) : undefined;
}

/**
 * Reports a field moved on only some of the paths merging into `id`, then
 * marks every moved place so an enclosing merge does not report it again.
 */
function resolveDivergingMove(
  ctx: Ctx,
  id: BindingId,
  av: MoveState,
  bv: MoveState,
  combined: MoveState,
): MoveState {
  const name = ctx.declarationsById.get(id)?.name ?? "_";
  const againstWholeMove = partialAgainstWholeMove(av, bv);
  if (againstWholeMove !== undefined) {
    emitDiagnostic(
      ctx,
      {
        kind: "OwnConditionalPartialMove",
        place: placeDescription(name, againstWholeMove.path),
      },
      againstWholeMove.moveStatementTokenId,
    );
    return combined;
  }
  const diverging = divergingMove(av, bv);
  if (diverging === undefined || combined.kind !== "PartiallyMoved") {
    return combined;
  }
  emitDiagnostic(
    ctx,
    {
      kind: "OwnConditionalPartialMove",
      place: placeDescription(name, diverging.path),
    },
    diverging.moveStatementTokenId,
  );
  return {
    kind: "PartiallyMoved",
    moved: combined.moved.map((m) => ({ ...m, conditional: true })),
  };
}

/** Branch-merge (meet) rule, applied per binding via `combineStates`. */
function mergeStates(ctx: Ctx, a: StateMap, b: StateMap): StateMap {
  const merged: StateMap = new Map();
  const ids = new Set<BindingId>([...a.keys(), ...b.keys()]);
  for (const id of ids) {
    const av = a.get(id);
    const bv = b.get(id);
    if (av === undefined || bv === undefined) {
      // Declared only within one branch's own (now-closed) scope; its name
      // is no longer resolvable outside that branch, so the merged value
      // here is never looked up again.
      const only = av ?? bv;
      assert(only !== undefined, "id came from a's or b's keys");
      merged.set(id, only);
      continue;
    }
    merged.set(
      id,
      resolveDivergingMove(ctx, id, av, bv, combineStates(av, bv)),
    );
  }
  return merged;
}

function walkStructExpression(
  ctx: Ctx,
  expression: Semantics.StructExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  for (const field of expression.fields) {
    walkExpression(ctx, field.value, state, bindings);
  }
  if (isSome(expression.base)) {
    walkExpression(ctx, expression.base.value, state, bindings);
  }
}

function walkAssignExpression(
  ctx: Ctx,
  expression: Semantics.AssignExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  walkExpression(ctx, expression.rhs, state, bindings);
  if (expression.lhs.kind === "PathExpression") {
    reassign(expression.lhs, state, bindings);
  } else {
    walkNonMovingPlace(ctx, expression.lhs, state, bindings);
  }
}

function placeDescription(name: string, path: readonly string[]): string {
  return [name, ...path].join(".");
}

function pathStartsWith(
  path: readonly string[],
  prefix: readonly string[],
): boolean {
  return prefix.every((segment, i) => path[i] === segment);
}

/**
 * One path names the other or an ancestor of it: moving or using either one
 * touches the other.
 */
function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  return pathStartsWith(a, b) || pathStartsWith(b, a);
}

interface FieldChain {
  readonly root: Semantics.PathExpression;
  readonly fields: readonly Semantics.FieldAccessExpression[];
}

/**
 * `o.a.b` rooted in a bare local, reached only through owned struct fields.
 * A hop through a reference is not a chain: nothing moves out of one.
 */
function fieldChainOf(
  expression: Semantics.Expression,
  bindings: Bindings,
): FieldChain | undefined {
  const fields: Semantics.FieldAccessExpression[] = [];
  let current = expression;
  while (current.kind === "FieldAccessExpression") {
    if (current.object.type.kind === "ReferenceType") return undefined;
    fields.unshift(current);
    current = current.object;
  }
  if (current.kind !== "PathExpression" || fields.length === 0) {
    return undefined;
  }
  if (resolveBinding(current, bindings) === undefined) return undefined;
  return { root: current, fields };
}

function chainPath(chain: FieldChain): readonly string[] {
  return chain.fields.map((f) => f.field.text);
}

/**
 * Whether no field can leave `resolved` through `owners`: one of them has a
 * `Drop` impl to run on the whole value, or a `mut` binding holds it.
 */
function staysWithOwner(
  ctx: Ctx,
  resolved: ResolvedBinding,
  owners: readonly Semantics.Type[],
): boolean {
  const dropImpl = owners.some(
    (owner) => owner.kind === "StructType" && ctx.hasDropImpl(owner),
  );
  return dropImpl || ctx.declarationsById.get(resolved.id)?.mutable === true;
}

/**
 * Record `moved` against the binding, unless it already overlaps a moved
 * place.
 */
function recordMovedPlace(
  state: StateMap,
  id: BindingId,
  moved: MovedPlace,
): void {
  const current = state.get(id);
  if (current?.kind === "PartiallyMoved") {
    if (current.moved.some((m) => pathsOverlap(m.path, moved.path))) return;
    state.set(id, {
      kind: "PartiallyMoved",
      moved: [...current.moved, moved],
    });
  } else if (current?.kind === "Owned") {
    state.set(id, { kind: "PartiallyMoved", moved: [moved] });
  }
}

/**
 * Move a non-`Copy` field path out of a tracked local, leaving its siblings
 * owned.
 */
function moveFieldPlace(
  ctx: Ctx,
  chain: FieldChain,
  state: StateMap,
  bindings: Bindings,
): void {
  const resolved = resolveBinding(chain.root, bindings);
  if (resolved === undefined) return;
  const owners = chain.fields.map((f) => f.object.type);
  if (staysWithOwner(ctx, resolved, owners)) return;
  recordMovedPlace(state, resolved.id, {
    path: chainPath(chain),
    siblings: chain.fields.map((f) => f.ownerFields),
    moveStatementTokenId: ctx.currentStatementTokenId,
  });
}

function walkFieldAccessMove(
  ctx: Ctx,
  expression: Semantics.FieldAccessExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  const chain = fieldChainOf(expression, bindings);
  if (chain === undefined) {
    walkNonMovingPlace(ctx, expression.object, state, bindings);
    return;
  }
  checkUse(ctx, chain.root, state, bindings);
  if (!hasCapability(expression.type, "copy")) {
    moveFieldPlace(ctx, chain, state, bindings);
  }
}

/**
 * Walk a place expression that is being read or written *through*, not
 * moved out of. Only what it computes on the way, such as an index or a
 * call, can move anything.
 */
function walkNonMovingPlace(
  ctx: Ctx,
  expression: Semantics.Expression,
  state: StateMap,
  bindings: Bindings,
): void {
  switch (expression.kind) {
    case "PathExpression":
      checkUse(ctx, expression, state, bindings);
      return;
    case "DereferenceExpression":
      walkNonMovingPlace(ctx, expression.operand, state, bindings);
      return;
    case "FieldAccessExpression":
      walkNonMovingPlace(ctx, expression.object, state, bindings);
      return;
    case "IndexExpression":
      walkNonMovingPlace(ctx, expression.object, state, bindings);
      walkExpression(ctx, expression.index, state, bindings);
      return;
    default:
      walkExpression(ctx, expression, state, bindings);
  }
}

const COMPARISON_OPERATORS: ReadonlySet<
  Semantics.BinaryExpression["operator"]
> = new Set(["Eq", "Ne", "Lt", "Gt", "Le", "Ge"]);

/**
 * Recurse through `expression`, walking every sub-expression through the
 * same moving path a bare `PathExpression` gets (see `moveBinding`).
 * This is safe to apply almost uniformly because Hedge's type-capability
 * system already restricts which types can appear where: only `Copy` types
 * can be an operand of an arithmetic, bitwise, or logical operator, so
 * walking `x` inside `x + 1` as a "move" is a no-op - `moveBinding` only
 * actually transitions a binding to `Unbound` when its type has no `copy`
 * capability. The comparison operators (`==`/`!=`/`<`/`>`/`<=`/`>=`) are the
 * exception among operators: a struct or enum operand reaches them
 * (dispatching through `PartialEq::eq`/`PartialOrd::partial_cmp`, both
 * `&self`/`&Self`), so `walkExpression`'s `BinaryExpression` case routes
 * every comparison operator's operands through `walkNonMovingPlace` - a
 * comparison borrows, never moves.
 * `ReferenceExpression`/`AssignExpression`/`IndexExpression` and the object
 * of a field access are routed through `walkNonMovingPlace` instead: they
 * are read or written through, not moved.
 */
// eslint-disable-next-line complexity -- This is a routing function
function walkExpression(
  ctx: Ctx,
  expression: Semantics.Expression,
  state: StateMap,
  bindings: Bindings,
): void {
  switch (expression.kind) {
    case "PathExpression":
      moveBinding(ctx, expression, state, bindings);
      return;
    case "FieldAccessExpression":
      walkFieldAccessMove(ctx, expression, state, bindings);
      return;
    case "CallExpression":
      walkExpression(ctx, expression.callee, state, bindings);
      for (const argument of expression.arguments) {
        walkExpression(ctx, argument, state, bindings);
      }
      return;
    case "AssignExpression":
      walkAssignExpression(ctx, expression, state, bindings);
      return;
    case "CompoundAssignExpression":
      // Unlike plain `=`, a compound assignment never replaces the LHS's own
      // identity - `x += y` desugars to a `&mut self` call, so the LHS is
      // always a borrow, never a whole-value reassignment eligible for
      // `walkAssignExpression`'s own `reassign` treatment.
      walkExpression(ctx, expression.rhs, state, bindings);
      walkNonMovingPlace(ctx, expression.lhs, state, bindings);
      return;
    case "BinaryExpression":
      if (COMPARISON_OPERATORS.has(expression.operator)) {
        // Every comparison operator borrows its operands (see this
        // function's doc comment).
        walkNonMovingPlace(ctx, expression.left, state, bindings);
        walkNonMovingPlace(ctx, expression.right, state, bindings);
        return;
      }
      walkExpression(ctx, expression.left, state, bindings);
      walkExpression(ctx, expression.right, state, bindings);
      return;
    case "UnaryExpression":
    case "DereferenceExpression":
      walkExpression(ctx, expression.operand, state, bindings);
      return;
    case "ReferenceExpression":
      // Borrowing (`&`/`&mut`) is a *use*, not a move: the operand's
      // ownership never transfers, matching FieldAccessExpression's own
      // use-not-move treatment above.
      walkNonMovingPlace(ctx, expression.operand, state, bindings);
      return;
    case "MethodCallExpression":
      walkMethodCall(ctx, expression, state, bindings);
      return;
    case "IndexExpression":
      walkNonMovingPlace(ctx, expression.object, state, bindings);
      walkExpression(ctx, expression.index, state, bindings);
      return;
    case "TupleExpression":
    case "ArrayExpression":
      for (const element of expression.elements) {
        walkExpression(ctx, element, state, bindings);
      }
      return;
    case "ArrayRepeatExpression":
      walkExpression(ctx, expression.value, state, bindings);
      return;
    case "RangeExpression":
      if (isSome(expression.start)) {
        walkExpression(ctx, expression.start.value, state, bindings);
      }
      if (isSome(expression.end)) {
        walkExpression(ctx, expression.end.value, state, bindings);
      }
      return;
    case "StructExpression":
      walkStructExpression(ctx, expression, state, bindings);
      return;
    case "IfExpression":
      walkIf(ctx, expression, state, bindings);
      return;
    case "LetExpression":
      // Only the scrutinee is walked here - `walkIf` handles registering
      // the pattern's own bindings, scoped to `thenBranch` alone.
      walkCondition(ctx, expression, state, bindings);
      return;
    case "MatchExpression":
      walkMatchExpression(ctx, expression, state, bindings);
      return;
    case "Block":
      walkScope(ctx, expression, state, bindings);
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
        `Unexpected expression: ${JSON.stringify(expression)}`,
      );
  }
}

// A `self` (by-value) receiver moves the place it names, exactly like passing
// it to a function; a `&self`/`&mut self` receiver only borrows it.
function walkMethodCall(
  ctx: Ctx,
  expression: Semantics.MethodCallExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  const byValueReceiver =
    isSome(expression.receiverKind) && !expression.receiverKind.value.byRef;
  if (byValueReceiver) {
    walkExpression(ctx, expression.receiver, state, bindings);
  } else {
    walkNonMovingPlace(ctx, expression.receiver, state, bindings);
  }
  for (const argument of expression.arguments) {
    walkExpression(ctx, argument, state, bindings);
  }
}

interface PatternDeclaration {
  readonly identifier: Semantics.Identifier;
  readonly mutable: boolean;
}

/**
 * `true` when binding `pattern` needs ownership of its scrutinee - `false`
 * only when it binds at least one name and every bound name is `Copy` (a
 * `byRef` sub-binding, or a plain `Copy` field like `Point { x, y }`'s
 * `i32`s). A pattern with no bindings (`_`) still counts as moving,
 * preserving prior behavior.
 */
function patternRequiresScrutineeMove(pattern: Semantics.Pattern): boolean {
  const declarations = collectPatternDeclarations(pattern);
  if (declarations.length === 0) return true;
  return declarations.some(
    ({ identifier }) => !hasCapability(identifier.type, "copy"),
  );
}

/**
 * Every name a pattern binds, deepest-first - shared by match arms and, as
 * `let`/`Param` too (mirroring `control-flow-graph.ts`'s own
 * `declarationsOf`, which returns the CFG's `Declaration` shape instead of
 * this file's own `PatternDeclaration`).
 * `SlicePattern` is real (against a fixed-length array
 * scrutinee); `TuplePattern` still isn't (no real tuple value type exists
 * yet) - `semantics/patterns.ts`'s `analyzePattern` always substitutes a
 * `WildcardPattern` for it (see `analyzePatternGuardrail`), so that one case
 * alone stays unreached.
 */
// eslint-disable-next-line complexity -- Routing function over the full Pattern union
function collectPatternDeclarations(
  pattern: Semantics.Pattern,
): PatternDeclaration[] {
  switch (pattern.kind) {
    case "WildcardPattern":
    case "LiteralPattern":
    case "RangePattern":
    case "PathPattern":
      return [];
    case "BindingPattern": {
      if (pattern.name.text === "_") return [];
      const nested = isSome(pattern.subpattern)
        ? collectPatternDeclarations(pattern.subpattern.value)
        : [];
      // A `byRef` binding's own `mutable` sigil (`&mut name`) means "this is
      // a mutable *borrow*", not "this local slot is reassignable" - see
      // `semantics/patterns.ts`'s `effectiveBindingType`, the single source of
      // truth this mirrors (`localMutable: byRef ? false : mutable`).
      return [
        {
          identifier: pattern.name,
          mutable: !pattern.byRef && pattern.mutable,
        },
        ...nested,
      ];
    }
    case "OrPattern":
      return pattern.alternatives.flatMap((alt) =>
        collectPatternDeclarations(alt),
      );
    case "TuplePattern":
    case "TupleStructPattern":
      return pattern.elements.flatMap((el) => collectPatternDeclarations(el));
    case "StructPattern":
      return pattern.fields.flatMap((field) =>
        isSome(field.pattern)
          ? collectPatternDeclarations(field.pattern.value)
          : [{ identifier: field.name, mutable: false }],
      );
    case "SlicePattern":
      return pattern.elements.flatMap((el) => {
        if (el.kind !== "RestPattern") {
          return collectPatternDeclarations(el);
        }

        if (isSome(el.name)) {
          return [
            {
              identifier: el.name.value,
              mutable: !el.byRef && el.mutable,
            },
          ];
        }

        return [];
      });
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

/**
 * Special-cased like LetStatement (see walkLetInitializer) - moves only if
 * some arm binds a non-Copy name, checked across all arms up front since
 * this runs once before the fork.
 */
function walkMatchScrutinee(
  ctx: Ctx,
  expression: Semantics.MatchExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  if (expression.scrutinee.kind !== "PathExpression") {
    walkExpression(ctx, expression.scrutinee, state, bindings);
    return;
  }
  const patterns = expression.arms.map((arm) => arm.pattern);
  if (!patterns.some(patternRequiresScrutineeMove)) {
    checkUse(ctx, expression.scrutinee, state, bindings);
  } else if (patterns.every(bindsTheWhole)) {
    moveBinding(ctx, expression.scrutinee, state, bindings);
  } else {
    takeWhole(ctx, expression.scrutinee, state, bindings);
  }
}

/** The per-arm moves of a `match`, unless it has to take its scrutinee whole. */
function matchArmMoves(
  ctx: Ctx,
  source: PatternSource | undefined,
  arms: readonly Semantics.MatchArm[],
  bindings: Bindings,
): PatternMove[][] | undefined {
  const moves = armPatternMoves(source, arms);
  if (source === undefined || moves === undefined) return undefined;
  const every = moves.flat();
  return movesPartsInBranch(ctx, source, every, bindings) ? undefined : moves;
}

/**
 * Every binding a match arm's pattern introduces is seeded `Owned` (never
 * `Uninitialized`), mirroring `walkFunction`'s own parameter seeding - a
 * pattern only ever binds a name once its scrutinee has already been
 * matched against it.
 * Binding mode (spec 0016's `match x`/`&x`/`&mut x`) needs no threading here:
 * the analyzer already types a binding under a reference scrutinee as `&T`/
 * `&mut T`, and a reference is always `Copy`, so it never moves the referent.
 */
function walkMatchExpression(
  ctx: Ctx,
  expression: Semantics.MatchExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  const source = scrutineeSource(expression.scrutinee, bindings);
  const armMoves = matchArmMoves(ctx, source, expression.arms, bindings);
  if (armMoves === undefined) {
    walkMatchScrutinee(ctx, expression, state, bindings);
  }

  // Arms are mutually exclusive alternatives, not a sequence -- mirroring
  // `walkIf`, each arm is walked against its own clone of the pre-match
  // state, and the resulting per-arm states are merged back together
  // afterward. Walking every arm against one shared `state` (as this used
  // to do) would let a move in one arm leak into the next arm's analysis
  // and into the post-match state, when at runtime at most one arm ever
  // actually executes.
  let merged: StateMap | undefined;
  for (const [index, arm] of expression.arms.entries()) {
    const armState = cloneState(state);
    const moves = armMoves?.[index];
    if (source !== undefined && moves !== undefined) {
      moveStructPatternPlaces(
        ctx,
        { root: source.root, moves },
        armState,
        bindings,
      );
    }
    const declarations: Declaration[] = [];
    for (const { identifier, mutable } of collectPatternDeclarations(
      arm.pattern,
    )) {
      registerBinding(armState, identifier, true);
      const declaration: Declaration = {
        id: identifier.tokenId,
        name: identifier.text,
        type: identifier.type,
        tokenId: identifier.tokenId,
        mutable,
      };
      declarations.push(declaration);
      ctx.declarationsById.set(declaration.id, declaration);
    }
    inBranch(ctx, state, () => {
      if (isSome(arm.guard)) {
        walkExpression(ctx, arm.guard.value, armState, bindings);
      }
      walkExpression(ctx, arm.body, armState, bindings);
    });
    recordDrops(ctx, arm.tokenId, declarations, armState);
    merged =
      merged === undefined ? armState : mergeStates(ctx, merged, armState);
  }

  if (merged !== undefined) {
    state.clear();
    for (const [id, moveState] of merged) {
      state.set(id, moveState);
    }
  }
}

/**
 * If exactly one of `tv`/`ev` is `Owned` and the other is definitely
 * `Unbound`, the branch still holding it is unambiguous -- that side is
 * where a static drop belongs. Anything else (both Owned, both Unbound,
 * either side still ambiguous itself, either side Uninitialized-flavored)
 * is left for the ordinary merge in `combineStates` to handle unchanged.
 */
function resolveAttributionBranch(
  tv: MoveState,
  ev: MoveState,
): "then" | "else" | undefined {
  if (tv.kind === "Owned" && ev.kind === "Unbound") {
    return "then";
  }
  if (ev.kind === "Owned" && tv.kind === "Unbound") {
    return "else";
  }
  return undefined;
}

/**
 * Static duplication, matching rustc's drop elaboration: when a binding is
 * Owned on exactly one side of this fork and definitely moved on the other,
 * the moved/not-moved decision is already fully known here -- no runtime
 * flag is needed. Push a `BranchDrop` onto the still-owning side and
 * collapse *both* sides' state for this binding to the real `Unbound` that
 * already exists on the moved side, so the merge that follows sees a plain,
 * unconditional "already accounted for" instead of an ambiguity -- and so
 * does every consumer downstream of it (an outer `if` around this one, or
 * the enclosing scope's own `recordDrops`).
 *
 * Because `walkIf` recurses depth-first (an `else if` chain resolves its
 * own inner forks before this function ever sees their merged result), this
 * only ever needs to look one fork at a time: by the time either `thenState`
 * or `elseState` reaches here, any ambiguity nested inside it has already
 * been resolved to a definite `Owned`/`Unbound` by a deeper call to this
 * same function. With no loops yet (ROADMAP Slice 6), that means a "pure"
 * move-based `ConditionallyMoved` can never actually survive to
 * `recordDrops` -- every case is resolvable here. `ConditionalDrop` (the
 * runtime-flag path) stays in place for when loops make that no longer true.
 */
function attributeConditionalMoves(
  ctx: Ctx,
  ifExpr: Semantics.IfExpression,
  thenState: StateMap,
  elseState: StateMap,
): void {
  const ids = new Set<BindingId>([...thenState.keys(), ...elseState.keys()]);
  for (const id of ids) {
    const tv = thenState.get(id);
    const ev = elseState.get(id);
    if (tv === undefined || ev === undefined) {
      continue;
    }
    const branch = resolveAttributionBranch(tv, ev);
    if (branch === undefined) {
      continue;
    }
    const declaration = ctx.declarationsById.get(id);
    if (declaration === undefined) {
      continue; // wildcard `_` binding -- never tracked, never dropped.
    }
    const movedState = branch === "then" ? ev : tv;
    assert(
      movedState.kind === "Unbound",
      "resolveAttributionBranch guarantees the non-owning side is Unbound",
    );
    ctx.branchDrops.push({ declaration, ifTokenId: ifExpr.tokenId, branch });
    thenState.set(id, movedState);
    elseState.set(id, movedState);
  }
}

function walkThenBranch(
  ctx: Ctx,
  expression: Semantics.IfExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  if (expression.condition.kind !== "LetExpression") {
    walkScope(ctx, expression.thenBranch, state, bindings);
    return;
  }
  // Pattern bindings are declarations of thenBranch alone.
  const declarations: Declaration[] = [];
  for (const { identifier, mutable } of collectPatternDeclarations(
    expression.condition.pattern,
  )) {
    registerBinding(state, identifier, true);
    const declaration: Declaration = {
      id: identifier.tokenId,
      name: identifier.text,
      type: identifier.type,
      tokenId: identifier.tokenId,
      mutable,
    };
    declarations.push(declaration);
    ctx.declarationsById.set(declaration.id, declaration);
  }
  walkScope(ctx, expression.thenBranch, state, bindings, declarations);
}

function walkElseBranch(
  ctx: Ctx,
  expression: Semantics.IfExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  if (expression.elseBranch.kind !== "Some") return;
  const elseBranch = expression.elseBranch.value;
  if (elseBranch.kind === "Block") {
    walkScope(ctx, elseBranch, state, bindings);
  } else {
    walkIf(ctx, elseBranch, state, bindings);
  }
}

/**
 * Clone the incoming state once per branch, walk each branch to completion
 * against its own clone, then merge the two results back into `state` via
 * the meet rule (`mergeStates`). Cloning means the two branches can never
 * see each other's moves - e.g. moving `x` in `then` cannot affect the
 * state `else` starts from. A missing `else` still gets an `elseState`
 * clone of the pre-`if` state (unmodified), representing the "condition was
 * false, nothing in the body ran" path. `attributeConditionalMoves` runs
 * before the merge so a resolvable conditional move never becomes ambiguous
 * in the first place -- see its own doc comment.
 */
function walkIf(
  ctx: Ctx,
  expression: Semantics.IfExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  walkExpression(ctx, expression.condition, state, bindings);

  const thenState = cloneState(state);
  const elseState = cloneState(state);
  inBranch(ctx, state, () => {
    walkThenBranch(ctx, expression, thenState, bindings);
    walkElseBranch(ctx, expression, elseState, bindings);
  });

  attributeConditionalMoves(ctx, expression, thenState, elseState);

  const merged = mergeStates(ctx, thenState, elseState);
  state.clear();
  for (const [id, moveState] of merged) {
    state.set(id, moveState);
  }
}

interface PatternMove {
  readonly path: readonly string[];
  readonly siblings: readonly (readonly Semantics.OwnerField[])[];
  readonly owners: readonly Semantics.Type[];
}

interface PatternEntry {
  readonly name: string;
  /** `undefined` for a shorthand field, which binds the field's own name. */
  readonly pattern: Semantics.Pattern | undefined;
  readonly shorthandType: Semantics.Type;
}

interface PatternLevel {
  readonly entries: PatternEntry[];
  readonly owner: Semantics.Type;
  readonly fields: readonly Semantics.OwnerField[];
}

/**
 * An array pattern names its elements by index. A named rest (`..tail`)
 * binds a view of several elements at once, which is not a single place, so
 * it is left to move the array whole.
 */
function slicePatternLevel(
  pattern: Semantics.SlicePattern,
): PatternLevel | undefined {
  const { type } = pattern;
  if (type.kind !== "ArrayType") return undefined;
  const restIndex = pattern.elements.findIndex(
    (el) => el.kind === "RestPattern",
  );
  const entries: PatternEntry[] = [];
  for (const [i, element] of pattern.elements.entries()) {
    if (element.kind === "RestPattern") {
      if (isSome(element.name)) return undefined;
      continue;
    }
    const index =
      restIndex === -1 || i < restIndex
        ? i
        : type.length - (pattern.elements.length - i);
    entries.push({
      name: String(index),
      pattern: element,
      shorthandType: element.type,
    });
  }
  return { entries, owner: type, fields: arrayElementFields(type) };
}

/**
 * The array's elements as owner fields, last first: `using` releases the last
 * declaration first, and a whole array releases its elements in ascending
 * order. A `Copy` element leaves nothing to release, so no list is built for
 * it, which keeps a huge numeric array proportional to its pattern.
 */
function arrayElementFields(type: Semantics.ArrayType): Semantics.OwnerField[] {
  if (hasCapability(type.elementType, "copy")) return [];
  return Array.from({ length: type.length }, (_, i) => ({
    name: String(type.length - 1 - i),
    type: type.elementType,
  }));
}

function patternLevel(pattern: Semantics.Pattern): PatternLevel | undefined {
  if (pattern.kind === "SlicePattern") return slicePatternLevel(pattern);
  if (pattern.type.kind !== "StructType") return undefined;
  if (pattern.kind === "StructPattern") {
    const entries = pattern.fields.map((field): PatternEntry => ({
      name: field.name.text,
      pattern: isSome(field.pattern) ? field.pattern.value : undefined,
      shorthandType: field.name.type,
    }));
    return { entries, owner: pattern.type, fields: pattern.ownerFields };
  }
  if (pattern.kind === "TupleStructPattern") {
    const entries = pattern.elements.map((element, i): PatternEntry => ({
      name: String(i),
      pattern: element,
      shorthandType: element.type,
    }));
    return { entries, owner: pattern.type, fields: pattern.ownerFields };
  }
  return undefined;
}

/**
 * A literal or range leaf compares the field it names without binding it, so
 * it reads the place and never moves it.
 */
function isLiteralLeafPattern(pattern: Semantics.Pattern): boolean {
  return pattern.kind === "LiteralPattern" || pattern.kind === "RangePattern";
}

/**
 * The places one pattern entry moves out of its owner: itself for a bare or
 * renamed non-`Copy` binding, its descendants for a nested pattern, nothing
 * for a wildcard or `Copy` binding. `undefined` when the entry cannot be
 * accounted for field by field.
 */
function entryPatternMoves(
  entry: PatternEntry,
  here: PatternMove,
): PatternMove[] | undefined {
  const nested = entry.pattern;
  if (nested === undefined) {
    return hasCapability(entry.shorthandType, "copy") ? [] : [here];
  }
  if (nested.kind === "WildcardPattern") return [];
  if (isLiteralLeafPattern(nested)) return [];
  if (nested.kind === "BindingPattern") {
    if (isSome(nested.subpattern)) return undefined;
    const binds =
      nested.name.text !== "_" && !hasCapability(nested.name.type, "copy");
    return binds ? [here] : [];
  }
  return structPatternMoves(nested, here.path, here.siblings, here.owners);
}

/**
 * The non-`Copy` field places a by-value struct or tuple-struct pattern moves
 * out of its scrutinee. `undefined` for any pattern shape this does not
 * account for field by field, which then moves the scrutinee whole as before.
 */
function structPatternMoves(
  pattern: Semantics.Pattern,
  prefix: readonly string[],
  siblings: readonly (readonly Semantics.OwnerField[])[],
  owners: readonly Semantics.Type[],
): PatternMove[] | undefined {
  const level = patternLevel(pattern);
  if (level === undefined) return undefined;
  const levelSiblings = [...siblings, level.fields];
  const levelOwners = [...owners, level.owner];
  const moves: PatternMove[] = [];
  for (const entry of level.entries) {
    const path = [...prefix, entry.name];
    const here = { path, siblings: levelSiblings, owners: levelOwners };
    const entryMoves = entryPatternMoves(entry, here);
    if (entryMoves === undefined) return undefined;
    moves.push(...entryMoves);
  }
  return moves;
}

interface StructPatternBinding {
  readonly root: Semantics.PathExpression;
  readonly moves: readonly PatternMove[];
}

/** `let Pair { a, .. } = p;` moves only the fields it binds out of `p`. */
function moveStructPatternPlaces(
  ctx: Ctx,
  binding: StructPatternBinding,
  state: StateMap,
  bindings: Bindings,
): void {
  const { root, moves } = binding;
  checkUse(ctx, root, state, bindings);
  const resolved = resolveBinding(root, bindings);
  if (resolved === undefined) return;
  if (moves.some((move) => staysWithOwner(ctx, resolved, move.owners))) return;
  for (const move of moves) {
    recordMovedPlace(state, resolved.id, {
      path: move.path,
      siblings: move.siblings,
      moveStatementTokenId: ctx.currentStatementTokenId,
    });
  }
}

interface PatternSource {
  readonly root: Semantics.PathExpression;
  readonly prefix: readonly string[];
  readonly siblings: readonly (readonly Semantics.OwnerField[])[];
  readonly owners: readonly Semantics.Type[];
}

/**
 * Where a by-value pattern reads from: a bare local, or a field chain
 * rooted in one, whose owners and siblings the pattern's own levels extend.
 */
function patternSourceOf(
  initializer: Semantics.Expression,
  bindings: Bindings,
): PatternSource | undefined {
  if (initializer.kind === "PathExpression") {
    return {
      root: initializer,
      prefix: [],
      siblings: [],
      owners: [],
    };
  }
  const chain = fieldChainOf(initializer, bindings);
  if (chain === undefined) return undefined;
  const prefix = chainPath(chain);
  return {
    root: chain.root,
    prefix,
    siblings: chain.fields.map((f) => f.ownerFields),
    owners: chain.fields.map((f) => f.object.type),
  };
}

/**
 * `let x = o.f;` where `f` is a non-`Copy` field of an abstract type: the
 * binding is the only thing left that can release it. Evaluated before the
 * new binding is registered so a shadowing `let o = o.f;` still resolves the
 * root against the old one.
 */
function movesAbstractField(
  statement: Semantics.LetStatement,
  bindings: Bindings,
): boolean {
  if (!isSome(statement.initializer)) return false;
  const initializer = statement.initializer.value;
  return (
    statement.pattern.kind === "BindingPattern" &&
    initializer.kind === "FieldAccessExpression" &&
    isAbstractType(initializer.type) &&
    !hasCapability(initializer.type, "copy") &&
    fieldChainOf(initializer, bindings) !== undefined
  );
}

/**
 * Where a pattern reads a struct or array in place, so it can move only the
 * places it binds and leave the rest with their owner.
 */
function scrutineeSource(
  scrutinee: Semantics.Expression,
  bindings: Bindings,
): PatternSource | undefined {
  if (!isPatternOwner(scrutinee.type)) return undefined;
  return patternSourceOf(scrutinee, bindings);
}

function patternMovesFrom(
  source: PatternSource,
  pattern: Semantics.Pattern,
): PatternMove[] | undefined {
  return structPatternMoves(
    pattern,
    source.prefix,
    source.siblings,
    source.owners,
  );
}

function movesTheSame(
  a: readonly PatternMove[],
  b: readonly PatternMove[],
): boolean {
  return (
    a.length === b.length &&
    a.every((move) => b.some((other) => pathsEqual(move.path, other.path)))
  );
}

/**
 * The places each arm moves out of its scrutinee, or `undefined` when the
 * scrutinee has to move whole before the arms fork: an arm is not accounted
 * for field by field, or the arms take different places out of a local,
 * which no single release at scope end covers.
 */
function armPatternMoves(
  source: PatternSource | undefined,
  arms: readonly Semantics.MatchArm[],
): PatternMove[][] | undefined {
  if (source === undefined) return undefined;
  const all: PatternMove[][] = [];
  for (const arm of arms) {
    const moves = patternMovesFrom(source, arm.pattern);
    if (moves === undefined) return undefined;
    all.push(moves);
  }
  const [first] = all;
  const differs =
    first !== undefined && !all.every((moves) => movesTheSame(first, moves));
  if (source.prefix.length === 0 && differs) return undefined;
  return all;
}

function isPatternOwner(type: Semantics.Type): boolean {
  return type.kind === "StructType" || type.kind === "ArrayType";
}

/** Whether a value of `type` has parts that can be released one by one. */
function hasReleasableParts(type: Semantics.Type): boolean {
  if (type.kind === "ArrayType") {
    return !hasCapability(type.elementType, "copy");
  }
  return type.kind === "StructType";
}

/** A bare name binds the whole value, so nothing is left behind to track. */
function bindsTheWhole(pattern: Semantics.Pattern): boolean {
  return pattern.kind === "BindingPattern" && !isSome(pattern.subpattern);
}

/**
 * A pattern that cannot move parts out one by one takes the whole binding, so
 * the binding has to hold all of its value here and is not usable after.
 */
function takeWhole(
  ctx: Ctx,
  scrutinee: Semantics.PathExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  const resolved = resolveBinding(scrutinee, bindings);
  if (resolved !== undefined && hasReleasableParts(scrutinee.type)) {
    const current = state.get(resolved.id);
    if (current?.kind === "PartiallyMoved") {
      reportGone(ctx, resolved.name, current, scrutinee.tokenId);
    }
    moveBinding(ctx, scrutinee, state, bindings);
    ctx.takenWhole.add(resolved.id);
    return;
  }
  moveBinding(ctx, scrutinee, state, bindings);
}

/**
 * Moving only the bound parts out of a binding inside a branch would leave a
 * different set owned on each path, which no single release covers.
 */
function movesPartsInBranch(
  ctx: Ctx,
  source: PatternSource,
  moves: readonly PatternMove[],
  bindings: Bindings,
): boolean {
  const resolved = resolveBinding(source.root, bindings);
  if (resolved === undefined || source.prefix.length > 0) return false;
  return moves.length > 0 && ctx.outsideBranch.has(resolved.id);
}

/** Walk the paths of a fork, where `before` holds what was declared ahead. */
function inBranch(ctx: Ctx, before: StateMap, walk: () => void): void {
  const outer = ctx.outsideBranch;
  ctx.outsideBranch = new Set(before.keys());
  walk();
  ctx.outsideBranch = outer;
}

/**
 * A bare-identifier scrutinee is special-cased so an all-Copy destructuring
 * pattern doesn't move it - `walkExpression`'s own `PathExpression` case
 * always moves, with no visibility into the pattern being bound against.
 * Shared by `let` and `if let`.
 */
function walkScrutinee(
  ctx: Ctx,
  scrutinee: Semantics.Expression,
  pattern: Semantics.Pattern,
  state: StateMap,
  bindings: Bindings,
): void {
  const source = scrutineeSource(scrutinee, bindings);
  const moves =
    source === undefined ? undefined : patternMovesFrom(source, pattern);
  if (source !== undefined && moves !== undefined) {
    moveStructPatternPlaces(ctx, { root: source.root, moves }, state, bindings);
    return;
  }
  if (scrutinee.kind !== "PathExpression") {
    walkExpression(ctx, scrutinee, state, bindings);
    return;
  }
  if (!patternRequiresScrutineeMove(pattern)) {
    checkUse(ctx, scrutinee, state, bindings);
  } else if (bindsTheWhole(pattern)) {
    moveBinding(ctx, scrutinee, state, bindings);
  } else {
    takeWhole(ctx, scrutinee, state, bindings);
  }
}

/** `if let`, whose pattern may not move parts out of an outer binding. */
function walkCondition(
  ctx: Ctx,
  expression: Semantics.LetExpression,
  state: StateMap,
  bindings: Bindings,
): void {
  const { scrutinee, pattern } = expression;
  const source = scrutineeSource(scrutinee, bindings);
  const moves =
    source === undefined ? undefined : patternMovesFrom(source, pattern);
  const takes =
    source !== undefined &&
    moves !== undefined &&
    movesPartsInBranch(ctx, source, moves, bindings);
  if (takes) {
    takeWhole(ctx, source.root, state, bindings);
    return;
  }
  walkScrutinee(ctx, scrutinee, pattern, state, bindings);
}

// eslint-disable-next-line complexity -- Routing function over the full Statement union
function walkStatement(
  ctx: Ctx,
  statement: Semantics.Statement,
  state: StateMap,
  bindings: Bindings,
  declarations: Declaration[],
): void {
  ctx.currentStatementTokenId = statement.tokenId;
  switch (statement.kind) {
    case "LetStatement": {
      // Walked *before* registerBinding, so `let x = x;` resolves the rhs
      // `x` against whatever `x` was already in scope (shadowing an outer
      // binding, if any) rather than the new one being declared - the new
      // binding doesn't exist yet as far as `resolve` is concerned.
      if (isSome(statement.initializer)) {
        const initializer = statement.initializer.value;
        walkScrutinee(ctx, initializer, statement.pattern, state, bindings);
      }
      const takesAbstractField = movesAbstractField(statement, bindings);
      for (const { identifier, mutable } of collectPatternDeclarations(
        statement.pattern,
      )) {
        registerBinding(state, identifier, isSome(statement.initializer));
        const declaration: Declaration = {
          id: identifier.tokenId,
          name: identifier.text,
          type: identifier.type,
          tokenId: identifier.tokenId,
          mutable,
        };
        declarations.push(declaration);
        ctx.declarationsById.set(declaration.id, declaration);
        if (takesAbstractField) ctx.guardedDestinations.add(declaration.id);
      }
      return;
    }
    case "ExpressionStatement": {
      const { expression } = statement;
      if (expression.kind === "IfExpression") {
        walkIf(ctx, expression, state, bindings);
      } else if (expression.kind === "Block") {
        walkScope(ctx, expression, state, bindings);
      } else {
        walkExpression(ctx, expression, state, bindings);
      }
      return;
    }
    case "Function":
    case "FunctionSignature":
    case "Struct":
    case "Enum":
    case "Trait":
    case "Impl":
    case "Const":
    case "Static":
      // Local item declarations don't use outer bindings in Slice 1.
      return;
    default:
      assertNever(
        statement,
        `Unexpected statement: ${JSON.stringify(statement)}`,
      );
  }
}

type DropDecision =
  "Drop" | "NoDrop" | "ConditionalDrop" | "PartialDrop" | "Ambiguous";

/**
 * Exhaustive over `MoveState["kind"]` so a still-`ConditionallyMoved`
 * binding can't be silently treated as safe to skip (that was the actual
 * bug Codacy found: collapsing an ambiguous branch-merge state into
 * `Unbound` meant a binding still `Owned` on the untaken branch silently
 * never appeared in the drop list either). `ConditionallyMoved` resolves to
 * `"ConditionalDrop"`: Slice 2 has a drop-flag mechanism for exactly this
 * case (specification/0007-drop-and-raii.md's "Conditional moves" section),
 * so the caller emits a flag-guarded drop instead of rejecting it.
 * `PossiblyUninitialized` stays `"Ambiguous"` and is handled by the caller as
 * a hard error -- that's a different question (nothing was ever constructed
 * on some path, so there's nothing a drop flag could conditionally dispose
 * of), not one a drop flag resolves.
 */
function dropDecision(state: MoveState | undefined): DropDecision {
  if (state === undefined) {
    return "NoDrop"; // Unreachable given seeding at declaration time; safe default.
  }
  switch (state.kind) {
    case "Owned":
      return "Drop";
    case "Uninitialized":
    case "Unbound":
      return "NoDrop";
    case "ConditionallyMoved":
      return "ConditionalDrop";
    case "PartiallyMoved":
      return "PartialDrop";
    case "PossiblyUninitialized":
      return "Ambiguous";
    default:
      return assertNever(state);
  }
}

/**
 * Only ever called for `PossiblyUninitialized` -- `recordDrops` routes
 * `ConditionallyMoved` to a flag-guarded drop instead (see `dropDecision`).
 */
function ambiguousDropKind(name: string, state: MoveState): DiagnosticKind {
  switch (state.kind) {
    case "PossiblyUninitialized":
      return { kind: "OwnAmbiguousDrop", name };
    case "Owned":
    case "Uninitialized":
    case "Unbound":
    case "ConditionallyMoved":
    case "PartiallyMoved":
      throw new Error(
        `ICE: ambiguousDropKind called with non-ambiguous state ${state.kind}`,
      );
    default:
      return assertNever(state);
  }
}

/** A type that is move-only for tracking purposes but has no scope-end
 * `using` to emit (which would throw at runtime for a value with no
 * disposer). A bare generic parameter (`T`) and an unresolved trait
 * projection (`T::Item`) are this abstract-type case. A `dyn Trait` binding
 * is always an owned box carrying a `[Symbol.dispose]` (`&dyn`/`&mut dyn` are
 * `ReferenceType`, already skipped), so it does get one. */
function hasNoScopeEndDrop(type: Semantics.Type): boolean {
  return type.kind === "NamedType" || type.kind === "Projection";
}

/**
 * Reverse-order walk over `declarations` gives reverse-declaration-order
 * dropping for free. Skipping `Copy` types and keeping only bindings
 * `dropDecision` reports as `"Drop"` needs no special-casing for moved-away
 * values or values moved out via a trailing/return expression: both
 * leave the binding `Unbound` by the time this runs - walkScope calls this
 * only after walking the scope's trailing expression, so a
 * `fn f() -> Boxed { let x = ...; x }` body has already marked `x` `Unbound`
 * (moved out to the caller) before its drop list is computed, and it's
 * correctly excluded. A binding still `"ConditionalDrop"` at scope close
 * (moved on some branch but not others, and never resolved by a later use or
 * reassignment) gets a flag-guarded drop instead of an unconditional
 * `Declaration` entry -- see `ConditionalDrop`. A binding still `"Ambiguous"`
 * (possibly-uninitialized) is rejected here rather than silently dropped or
 * silently skipped -- see `dropDecision`'s doc comment.
 */
function recordDrops(
  ctx: Ctx,
  scopeTokenId: number,
  declarations: readonly Declaration[],
  state: StateMap,
): void {
  const drops: Declaration[] = [];
  const conditionalDrops: ConditionalDrop[] = [];
  const partialDrops: PartialDrop[] = [];
  for (let i = declarations.length - 1; i >= 0; i -= 1) {
    const declaration = declarations[i];
    if (declaration === undefined || !isDropTracked(ctx, declaration)) {
      continue;
    }
    const declState = state.get(declaration.id);
    const decision = scopeEndDecision(declaration, dropDecision(declState));
    switch (decision) {
      case "Drop":
        if (ctx.guardedDestinations.has(declaration.id)) {
          partialDrops.push(guardedWholeDrop(declaration));
        } else {
          drops.push(declaration);
        }
        break;
      case "NoDrop":
        break;
      case "ConditionalDrop": {
        assert(
          declState?.kind === "ConditionallyMoved",
          "ConditionalDrop implies a ConditionallyMoved state",
        );
        conditionalDrops.push({
          declaration,
          moveStatementTokenId: declState.moveStatementTokenId,
        });
        if (ctx.warnDropFlags) {
          emitWarning(
            ctx,
            { kind: "OwnConditionalDropFlag", name: declaration.name },
            declaration.tokenId,
          );
        }
        break;
      }
      case "PartialDrop":
        partialDrops.push(partialDropOf(declaration, declState));
        break;
      case "Ambiguous": {
        assert(declState !== undefined, "Ambiguous implies a known state");
        emitDiagnostic(
          ctx,
          ambiguousDropKind(declaration.name, declState),
          declaration.tokenId,
        );
        break;
      }
      default:
        assertNever(decision);
    }
  }
  ctx.drops.set(scopeTokenId, drops);
  ctx.conditionalDrops.set(scopeTokenId, conditionalDrops);
  ctx.partialDrops.set(scopeTokenId, partialDrops);
}

/**
 * A `Copy` binding never drops; an abstract one only when it took over a
 * moved field.
 */
function isDropTracked(ctx: Ctx, declaration: Declaration): boolean {
  if (hasCapability(declaration.type, "copy")) return false;
  return (
    !hasNoScopeEndDrop(declaration.type) ||
    ctx.guardedDestinations.has(declaration.id)
  );
}

/**
 * An abstract binding has no flag-guarded or ambiguous-state release to
 * emit, so only an unconditional drop survives for it.
 */
function scopeEndDecision(
  declaration: Declaration,
  decision: DropDecision,
): DropDecision {
  if (hasNoScopeEndDrop(declaration.type) && decision !== "Drop") {
    return "NoDrop";
  }
  return decision;
}

/**
 * The binding itself, released through the guard rather than assumed
 * disposable.
 */
function guardedWholeDrop(declaration: Declaration): PartialDrop {
  return { declaration, remaining: [{ path: [], guarded: true }] };
}

function partialDropOf(
  declaration: Declaration,
  state: MoveState | undefined,
): PartialDrop {
  assert(
    state?.kind === "PartiallyMoved",
    "PartialDrop implies a PartiallyMoved state",
  );
  return { declaration, remaining: remainingFieldPaths(state.moved, []) };
}

/**
 * The owned, releasable field paths under `prefix` once every place in
 * `moved` is gone, in `PartialDrop.remaining` order. A field that is itself
 * the parent of a moved place is expanded to its own remaining children
 * instead of being released whole.
 */
function remainingFieldPaths(
  moved: readonly MovedPlace[],
  prefix: readonly string[],
): readonly RemainingPlace[] {
  const beneath = moved.filter((m) => pathStartsWith(m.path, prefix));
  const fields = beneath[0]?.siblings[prefix.length] ?? [];
  return fields.flatMap((field): readonly RemainingPlace[] => {
    const path = [...prefix, field.name];
    if (
      beneath.some(
        (m) => m.path.length === path.length && pathStartsWith(m.path, path),
      )
    ) {
      return [];
    }
    if (beneath.some((m) => pathStartsWith(m.path, path))) {
      return remainingFieldPaths(moved, path);
    }
    if (hasCapability(field.type, "copy")) return [];
    return [{ path, guarded: isAbstractType(field.type) }];
  });
}

function isAbstractType(type: Semantics.Type): boolean {
  return type.kind === "NamedType" || type.kind === "Projection";
}

/**
 * Walk one lexical scope's statements and trailing expression, then close
 * its scope by recording drop annotations for its still-owned declarations.
 */
function walkScope(
  ctx: Ctx,
  scope: Semantics.Block,
  state: StateMap,
  bindings: Bindings,
  initialDeclarations: readonly Declaration[] = [],
): void {
  const declarations: Declaration[] = [...initialDeclarations];
  for (const statement of scope.statements) {
    walkStatement(ctx, statement, state, bindings, declarations);
  }
  if (isSome(scope.trailingExpression)) {
    // A move here is stamped with this expression, which lowering clears the
    // drop flag ahead of. The enclosing statement is restored afterwards, so a
    // later move in it is not cleared inside this block.
    const enclosing = ctx.currentStatementTokenId;
    ctx.currentStatementTokenId = scope.trailingExpression.value.tokenId;
    walkExpression(ctx, scope.trailingExpression.value, state, bindings);
    ctx.currentStatementTokenId = enclosing;
  }
  recordDrops(ctx, scope.tokenId, declarations, state);
}

/**
 * Fresh `state` per call - move state never crosses a function
 * boundary, so two functions can freely reuse the same binding name without
 * interference. Parameters are always seeded `Owned` (never `Uninitialized`):
 * a function can't be called without its arguments already existing.
 */
function walkFunction(
  ctx: Ctx,
  fn: Semantics.FunctionDef,
  bindings: Bindings,
): void {
  const state: StateMap = new Map();
  const paramDeclarations: Declaration[] = [];
  for (const param of fn.signature.params) {
    for (const { identifier, mutable } of collectPatternDeclarations(
      param.pattern,
    )) {
      registerBinding(state, identifier, true);
      const declaration: Declaration = {
        id: identifier.tokenId,
        name: identifier.text,
        type: identifier.type,
        tokenId: identifier.tokenId,
        mutable,
      };
      paramDeclarations.push(declaration);
      ctx.declarationsById.set(declaration.id, declaration);
    }
  }
  walkScope(ctx, fn.body, state, bindings, paramDeclarations);
}

/**
 * Ownership analysis: scope-end drop-point computation over a trivial CFG (ADR 0002). Runs on
 * the type-annotated `Semantics.Program`, one function at a time - move
 * state never crosses a function boundary.
 */
export interface OwnershipOptions {
  readonly warnDropFlags?: boolean;
  /** Whether a struct type has a `Drop` impl; a field cannot move out of one. */
  readonly hasDropImpl?: (type: Semantics.StructType) => boolean;
}

export function analyzeOwnership(
  program: Semantics.Program,
  tokens: readonly Token[],
  bindings: Bindings,
  options: OwnershipOptions = {},
): OwnershipCheckResult {
  const diagnostics: Diagnostic[] = [];
  const functions = new Map<string, FunctionOwnership>();
  const ownershipOf = (fn: Semantics.FunctionDef): FunctionOwnership => {
    const graph = buildControlFlowGraph(fn, bindings);
    const drops = new Map<number, Declaration[]>();
    const conditionalDrops = new Map<number, ConditionalDrop[]>();
    const partialDrops = new Map<number, PartialDrop[]>();
    const branchDrops: BranchDrop[] = [];
    const declarationsById = new Map<BindingId, Declaration>();
    const ctx: Ctx = {
      tokens,
      diagnostics,
      drops,
      conditionalDrops,
      partialDrops,
      branchDrops,
      declarationsById,
      guardedDestinations: new Set(),
      outsideBranch: new Set(),
      takenWhole: new Set(),
      warnDropFlags: options.warnDropFlags ?? false,
      hasDropImpl: options.hasDropImpl ?? ((): boolean => false),
      currentStatementTokenId: fn.tokenId,
    };
    walkFunction(ctx, fn, bindings);
    return { graph, drops, conditionalDrops, partialDrops, branchDrops };
  };
  // A top-level function is keyed by name (codegen looks it up that way);
  // anything else `collectOwnedFunctions` returns - a method body, a nested
  // `fn` - is keyed by its own tokenId, since those names are not unique
  // program-wide. Codegen consumes the method-body entries via
  // `methodOwnershipKey`; every function is walked for diagnostics regardless.
  const topLevel = new Set(
    program.items.filter((item) => item.kind === "Function"),
  );
  for (const fn of collectOwnedFunctions(program)) {
    const ownership = ownershipOf(fn);
    functions.set(
      topLevel.has(fn)
        ? fn.signature.name.text
        : methodOwnershipKey(fn.tokenId),
      ownership,
    );
  }
  return { diagnostics, functions };
}

/** The `analyzeOwnership` / `JsimContext.ownership` key for a non-top-level
 * function body - its own `tokenId`, since such names are not unique
 * program-wide. */
export function methodOwnershipKey(methodTokenId: number): string {
  return `method#${methodTokenId}`;
}
