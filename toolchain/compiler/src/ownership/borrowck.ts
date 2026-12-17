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
  | { readonly kind: "Deref" };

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
type BorrowSite = Semantics.LetStatement | Semantics.LetExpression;

/**
 * Flatten a borrow operand's expression tree into its base identifier and
 * projection chain, or `undefined` if `expr` isn't a place expression at
 * all (mirrors `semantics/analyzer.ts`'s `isBorrowablePlace`, which already
 * guarantees every `&`/`&mut` operand reaching this pass is one). Projections
 * are discovered outer-to-inner while descending toward the base, so they're
 * collected in reverse application order and reversed once before returning.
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
        current = current.object;
        continue;
      case "IndexExpression":
        projections.push({ kind: "Index" });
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

/** Render a place path as diagnostic-facing source text, e.g. `s.a.b`, `*r`, `(*r).field`. Field/Index access on a `Deref`-rooted place needs parens (`*r.field` would otherwise mean `*(r.field)`); `Deref` itself never does, since unary `*` already binds looser than a following projection in Rust-like precedence. */
function describePlace(path: PlacePath): string {
  let rendered = path.baseName;
  for (const projection of path.projections) {
    switch (projection.kind) {
      case "Field":
        rendered = rendered.startsWith("*")
          ? `(${rendered}).${projection.name}`
          : `${rendered}.${projection.name}`;
        break;
      case "Index":
        rendered = rendered.startsWith("*")
          ? `(${rendered})[_]`
          : `${rendered}[_]`;
        break;
      case "Deref":
        rendered = `*${rendered}`;
        break;
      default:
        assertNever(projection);
    }
  }
  return rendered;
}

/**
 * Whether two places' projection chains can alias. Diverging at a `Field`
 * with different names proves disjointness (spec 0013 "Borrowing fields");
 * two `Index` projections at the same depth always overlap, since a dynamic
 * index is never statically provable distinct; `Deref` is transparent and
 * never itself introduces disjointness. One chain running out before the
 * other (a prefix relationship, including the equal-length case) means one
 * place contains or is exactly the other, which always overlaps.
 */
function placesOverlap(a: PlacePath, b: PlacePath): boolean {
  const len = Math.min(a.projections.length, b.projections.length);
  for (let i = 0; i < len; i += 1) {
    const pa = a.projections[i];
    const pb = b.projections[i];
    if (pa === undefined || pb === undefined) {
      break;
    }
    if (pa.kind === "Field" && pb.kind === "Field") {
      if (pa.name !== pb.name) {
        return false;
      }
      continue;
    }
    if (pa.kind === "Index" && pb.kind === "Index") {
      return true;
    }
    if (pa.kind === "Deref" && pb.kind === "Deref") {
      continue;
    }
    // Two places sharing the same base and both well-typed can't actually
    // diverge in projection *kind* at the same depth (the base's own type
    // fixes what kind of projection is even well-typed there) - unreached
    // in practice, but conservatively overlapping rather than silently
    // disjoint if it ever were.
    return true;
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
  /** The borrowed place, for conflict-checking and diagnostic messages. */
  readonly place: Place;
  /** Whether this borrow's own write-capability is satisfied (see `capabilityDecision`); only consulted for a `mutable` borrow. */
  readonly capability: CapabilityDecision;
  readonly mutable: boolean;
  /** An explicit `&`/`&mut` expression has its root `mut`-ness checked by the semantic pass, including a pattern destructuring one; a pattern sub-binding of an owned scrutinee is not a `ReferenceExpression`, so only this pass sees it. */
  readonly origin: "expression" | "pattern";
  /** A borrow held only for its own statement (a destructuring `let`'s `&`/`&mut` initializer, whose sub-bindings carry the lasting extent); it never conflicts with the sub-bindings declared by that same statement. */
  readonly transient: boolean;
  /** Set on the bindings one array pattern takes through a `&mut`. Each borrows the whole array, yet they name distinct elements, so they never conflict with each other. */
  readonly siblingGroup?: number | undefined;
  /** The destructured binding this borrow was reborrowed through; the two never conflict, one being taken out of the other. */
  readonly derivedFrom?: BindingId | undefined;
  readonly blockId: number;
  /** Index into `block.statements` where this borrow's own `let` lands. */
  readonly declIndex: number;
  /** The token ID of the reference, used for diagnostics. */
  readonly tokenId: number;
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
 * Reference types are `Copy`, so `let s = r;` duplicates the pointer, not
 * the referent - `s` and `r` are two independently-named bindings that alias
 * the exact same underlying place once dereferenced. `aliases` maps a binding
 * straight to the earliest binding in its own copy-chain (never through the
 * copied-from binding's own *borrow*, only through further plain-copy `let`s),
 * so `&mut *r` and `&mut *s` resolve to the same base and can be compared for
 * conflict (without also making a borrow's own base; e.g. `x` in
 * `let r = &mut x;`) comparable against a reborrow taken through it, which
 * would wrongly flag `let r = &mut x; let a = &mut *r;` as self-conflicting
 * at the exact statement where `r`'s own extent ends and `a`'s begins.
 */
function recordAlias(
  statement: Semantics.LetStatement,
  scopeStack: ScopeStack,
  newId: BindingId,
  aliases: Map<BindingId, BindingId>,
): void {
  // A destructuring pattern copies no reference: its bindings borrow places
  // behind the initializer, so they are not aliases of the whole of it.
  if (
    !isSome(statement.initializer) ||
    isDestructuringPattern(statement.pattern)
  ) {
    return;
  }
  const init = statement.initializer.value;
  if (init.kind !== "PathExpression" || init.type.kind !== "ReferenceType") {
    return;
  }
  const { segments } = init.path;
  const name = segments.length === 1 ? segments[0] : undefined;
  if (name === undefined) {
    return;
  }
  const id = resolveScopedName(scopeStack, name);
  if (id !== undefined) {
    aliases.set(newId, aliases.get(id) ?? id);
  }
}

/** The place behind a reference that a destructuring `let`'s binding holds. */
interface Origin {
  readonly place: Place;
  readonly siblingGroup: number | undefined;
}

/** What a borrow's base name turned out to refer to. */
interface BaseResolution {
  readonly baseId: BindingId;
  /** Set when the borrow goes through a destructured binding, along with that binding's own id. */
  readonly through?: { readonly binding: BindingId; readonly origin: Origin };
}

/** Lexical resolution state shared by the whole walk of a function body. */
interface BaseScope {
  readonly scopeStack: ScopeStack;
  readonly resolved: Map<BorrowSite, BaseResolution>;
  readonly aliases: Map<BindingId, BindingId>;
  readonly origins: Map<BindingId, Origin>;
}

/** Rewrites a path through a destructured binding into the place it really reaches. */
function placeFrom(
  path: PlacePath,
  resolution: BaseResolution | undefined,
): Place {
  if (resolution?.through === undefined) {
    return { ...path, baseId: resolution?.baseId };
  }
  const { place } = resolution.through.origin;
  const [first, ...rest] = path.projections;
  return {
    ...place,
    projections: [
      ...place.projections,
      ...(first?.kind === "Deref" ? rest : path.projections),
    ],
  };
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
  borrowsSlot: boolean,
  scope: BaseScope,
): void {
  const place = placeOf(scrutinee);
  if (place === undefined) {
    return;
  }
  const id = resolveScopedName(scope.scopeStack, place.baseName);
  if (id === undefined) {
    return;
  }
  const baseId = scope.aliases.get(id) ?? id;
  // `&x` borrows the slot holding the reference, not what it points at.
  const reachesThrough =
    place.projections.length > 0 ||
    (!borrowsSlot && scrutinee.type.kind === "ReferenceType");
  const origin = reachesThrough ? scope.origins.get(baseId) : undefined;
  scope.resolved.set(
    site,
    origin === undefined
      ? { baseId }
      : { baseId, through: { binding: baseId, origin } },
  );
}

function recordBorrowBase(
  statement: Semantics.LetStatement,
  scope: BaseScope,
): void {
  if (!isSome(statement.initializer)) {
    return;
  }
  const init = statement.initializer.value;
  if (init.kind === "ReferenceExpression") {
    recordScrutineeBase(init.operand, statement, true, scope);
    return;
  }
  recordScrutineeBase(init, statement, false, scope);
}

/** Notes which place behind the initializer each binding of a destructuring `let` holds, so a later reborrow through the binding is checked against it. */
function recordOrigins(
  statement: Semantics.LetStatement,
  scope: BaseScope,
): void {
  const { initializer } = statement;
  if (!isSome(initializer) || !isDestructuringPattern(statement.pattern)) {
    return;
  }
  const init = initializer.value;
  if (init.type.kind !== "ReferenceType") {
    return;
  }
  const path = placeOf(
    init.kind === "ReferenceExpression" ? init.operand : init,
  );
  const resolution = scope.resolved.get(statement);
  if (path === undefined || resolution === undefined) {
    return;
  }
  for (const held of collectRefBorrowsFromPattern(
    statement.pattern,
    path,
    true,
  )) {
    scope.origins.set(held.name.tokenId, {
      place: placeFrom(held.path, resolution),
      siblingGroup: siblingGroupOf(held, statement, resolution),
    });
  }
}

function walkStatementForBorrowBases(
  statement: Semantics.Statement,
  scope: BaseScope,
): void {
  switch (statement.kind) {
    case "LetStatement": {
      recordBorrowBase(statement, scope);
      recordOrigins(statement, scope);
      for (const declaration of declarationsOf(statement.pattern)) {
        recordAlias(statement, scope.scopeStack, declaration.id, scope.aliases);
        registerScopedName(scope.scopeStack, declaration.name, declaration.id);
      }
      return;
    }
    case "ExpressionStatement":
      walkStatementPositionExpression(statement.expression, scope);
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

/**
 * Only statement-position `if`/nested `{ }` introduce lexical scope that
 * `collectBorrowsFromGraph`'s own CFG-block scan can see (see
 * `control-flow-graph.ts`'s "confined vs. forking" note) - a value-position
 * `if`/`Block` isn't reachable there either, so it's out of scope here too.
 */
function walkStatementPositionExpression(
  expression: Semantics.Expression,
  scope: BaseScope,
): void {
  if (expression.kind === "IfExpression") {
    if (expression.condition.kind === "LetExpression") {
      // The condition's own scrutinee base is recorded against the
      // `LetExpression` itself - needed when its pattern carries a
      // `&`/`&mut` sub-binding (see `collectRefBorrowsFromPattern`).
      recordScrutineeBase(
        expression.condition.scrutinee,
        expression.condition,
        false,
        scope,
      );
      // Pattern bindings must resolve inside thenBranch - pushed here,
      // popped before elseBranch, so a borrow of one resolves its base
      // correctly instead of silently failing.
      scope.scopeStack.push(new Map<string, BindingId>());
      for (const declaration of declarationsOf(expression.condition.pattern)) {
        registerScopedName(scope.scopeStack, declaration.name, declaration.id);
      }
      walkScopeForBorrowBases(expression.thenBranch, scope);
      scope.scopeStack.pop();
    } else {
      walkScopeForBorrowBases(expression.thenBranch, scope);
    }
    if (isSome(expression.elseBranch)) {
      const elseBranch = expression.elseBranch.value;
      if (elseBranch.kind === "Block") {
        walkScopeForBorrowBases(elseBranch, scope);
      } else {
        walkStatementPositionExpression(elseBranch, scope);
      }
    }
    return;
  }
  if (expression.kind === "Block") {
    walkScopeForBorrowBases(expression, scope);
  }
}

function walkScopeForBorrowBases(
  block: Semantics.Block,
  scope: BaseScope,
): void {
  scope.scopeStack.push(new Map<string, BindingId>());
  walkScopeContentsForBorrowBases(block, scope);
  scope.scopeStack.pop();
}

/**
 * A scope's statements, then its trailing expression: a trailing `if` is
 * lowered into the graph like a statement-position one, so its borrows need
 * their bases resolved the same way.
 */
function walkScopeContentsForBorrowBases(
  block: Semantics.Block,
  scope: BaseScope,
): void {
  for (const statement of block.statements) {
    walkStatementForBorrowBases(statement, scope);
  }
  if (isSome(block.trailingExpression)) {
    walkStatementPositionExpression(block.trailingExpression.value, scope);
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
): ReadonlyMap<BorrowSite, BaseResolution> {
  const scope: BaseScope = {
    scopeStack: [new Map<string, BindingId>()],
    resolved: new Map(),
    aliases: new Map(),
    origins: new Map(),
  };
  for (const param of fn.signature.params) {
    for (const declaration of declarationsOf(param.pattern)) {
      registerScopedName(scope.scopeStack, declaration.name, declaration.id);
    }
  }
  walkScopeContentsForBorrowBases(fn.body, scope);
  return scope.resolved;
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

/** A top-level plain binding names the reference itself, not a place behind it, so only a destructuring pattern's own sub-bindings can borrow through one. */
function isDestructuringPattern(pattern: Semantics.Pattern): boolean {
  return pattern.kind !== "BindingPattern";
}

/** A pattern that destructures a reference value borrows through it, so the reference's own type decides what is allowed, not whether the slot holding it is `mut`. */
function destructuresReference(
  pattern: Semantics.Pattern,
  initializer: Semantics.Expression,
): boolean {
  return (
    isDestructuringPattern(pattern) &&
    initializer.kind !== "ReferenceExpression" &&
    initializer.type.kind === "ReferenceType"
  );
}

/** A `&`/`&mut` sub-binding found inside a destructuring pattern, paired with the place it borrows. */
interface PatternRefBorrow {
  readonly name: Semantics.Identifier;
  readonly mutable: boolean;
  readonly path: PlacePath;
  readonly wholeArray?: boolean;
}

function bindingRefBorrows(
  pattern: Semantics.BindingPattern,
  path: PlacePath,
  plainBorrowsMut: boolean,
): readonly PatternRefBorrow[] {
  if (pattern.byRef) {
    return [{ name: pattern.name, mutable: pattern.mutable, path }];
  }
  return plainBorrowsMut ? [{ name: pattern.name, mutable: true, path }] : [];
}

/** `Projection` cannot tell array positions apart, so every binding taken through a `&mut` array borrows the whole of it. */
function sliceRefBorrows(
  pattern: Semantics.SlicePattern,
  path: PlacePath,
): readonly PatternRefBorrow[] {
  return pattern.elements
    .flatMap((element) => {
      if (element.kind !== "RestPattern") {
        return collectRefBorrowsFromPattern(element, path, true);
      }
      return isSome(element.name)
        ? [
            {
              name: element.name.value,
              mutable: !element.byRef || element.mutable,
              path,
            },
          ]
        : [];
    })
    .map((borrow) => ({ ...borrow, path, wholeArray: true }));
}

function fieldRefBorrows(
  field: Semantics.FieldPattern,
  basePath: PlacePath,
  plainBorrowsMut: boolean,
): readonly PatternRefBorrow[] {
  const path: PlacePath = {
    baseName: basePath.baseName,
    projections: [
      ...basePath.projections,
      { kind: "Field", name: field.name.text },
    ],
  };
  if (isSome(field.pattern)) {
    return collectRefBorrowsFromPattern(
      field.pattern.value,
      path,
      plainBorrowsMut,
    );
  }
  return plainBorrowsMut ? [{ name: field.name, mutable: true, path }] : [];
}

/**
 * Finds every `&`/`&mut` sub-binding in a destructuring pattern (the `x` in
 * `Wrapper::Only(&mut x)`), paired with the place it borrows - projected
 * from `basePath` (the scrutinee's own place) through the pattern's own
 * tuple-index/field structure. A pattern's `byRef` sigil borrows through the
 * *scrutinee*, not through a `ReferenceExpression` initializer, so neither
 * `recordBorrowBase` nor `pushExplicitReferenceBorrow`'s single-binding
 * explicit-reference path (below) ever sees it on its own. When
 * `plainBorrowsMut` is set (the scrutinee is a `&mut` reference), a binding
 * without a sigil, including a shorthand field, also borrows its place
 * mutably: JSIM binds it to a cell over that place.
 */
function collectRefBorrowsFromPattern(
  pattern: Semantics.Pattern,
  basePath: PlacePath,
  plainBorrowsMut: boolean,
): readonly PatternRefBorrow[] {
  switch (pattern.kind) {
    case "BindingPattern":
      return bindingRefBorrows(pattern, basePath, plainBorrowsMut);
    case "TupleStructPattern":
      return pattern.elements.flatMap((element, position) =>
        collectRefBorrowsFromPattern(
          element,
          {
            baseName: basePath.baseName,
            // A position is as statically distinct as a named field.
            projections: [
              ...basePath.projections,
              { kind: "Field", name: String(position) },
            ],
          },
          plainBorrowsMut,
        ),
      );
    case "StructPattern":
      return pattern.fields.flatMap((field) =>
        fieldRefBorrows(field, basePath, plainBorrowsMut),
      );
    case "OrPattern":
      return pattern.alternatives.flatMap((alt) =>
        collectRefBorrowsFromPattern(alt, basePath, plainBorrowsMut),
      );
    case "SlicePattern":
      if (plainBorrowsMut) {
        return sliceRefBorrows(pattern, basePath);
      }
      // A slice pattern's positions are statically disjoint, but `Projection`
      // has no index to say so - every element would collapse to the same
      // `Index` place, which `placesOverlap` treats as always conflicting.
      // Recording them would reject `let [&a, ..&mut rest] = arr;`, which is
      // legal. Needs an offset-carrying projection before these can be
      // tracked.
      return [];
    case "WildcardPattern":
    case "LiteralPattern":
    case "RangePattern":
    case "PathPattern":
    case "TuplePattern":
      // Bind no names, so they can introduce no borrow.
      return [];
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

/** What a borrow of a place inherits from the destructured binding it goes through. */
function reborrowedThrough(
  resolution: BaseResolution | undefined,
): Pick<Borrow, "derivedFrom" | "siblingGroup"> {
  return {
    derivedFrom: resolution?.through?.binding,
    siblingGroup: resolution?.through?.origin.siblingGroup,
  };
}

/** The array destructuring a binding's element came from, inherited through any reborrow of it. */
function siblingGroupOf(
  held: PatternRefBorrow,
  statement: Semantics.LetStatement,
  resolution: BaseResolution | undefined,
): number | undefined {
  return held.wholeArray
    ? statement.tokenId
    : resolution?.through?.origin.siblingGroup;
}

/**
 * The single-binding `let r = &[mut] base;` borrow (unchanged from before
 * pattern-derived borrows existed). A bare `&`/`&mut` borrow initializer only
 * ever makes sense against a pattern binding exactly one name - a
 * destructuring pattern combined with a `&expr` initializer (e.g.
 * matching-by-reference through a struct pattern, spec 0016's binding-mode
 * forms) with several names is a distinct concern from this single-binding
 * borrow, so it's conservatively skipped here rather than guessed at. A
 * destructuring pattern with one name that is itself a `&`/`&mut`
 * sub-binding is recorded as a transient borrow of the whole initializer
 * place instead: it has to be exclusive (or shared) against every borrow live
 * at this statement, even one of a field the sub-bindings don't touch, but
 * its lasting extent belongs to the sub-bindings
 * (`pushLetPatternRefBorrows`), not to a borrow of the whole initializer.
 */
function pushExplicitReferenceBorrow(
  borrows: Borrow[],
  statement: Semantics.LetStatement,
  block: BasicBlock,
  index: number,
  baseIds: ReadonlyMap<BorrowSite, BaseResolution>,
): void {
  const { initializer } = statement;
  if (!isSome(initializer)) {
    return;
  }
  const init = initializer.value;
  if (init.kind !== "ReferenceExpression") {
    return;
  }
  const path = placeOf(init.operand);
  if (path === undefined) {
    return;
  }
  const subBorrows = collectRefBorrowsFromPattern(
    statement.pattern,
    path,
    init.mutable && isDestructuringPattern(statement.pattern),
  );
  const hasRefSubBinding = subBorrows.length > 0;
  const declarations = declarationsOf(statement.pattern);
  const declaration = declarations[0];
  if (declaration === undefined) {
    return;
  }
  if (declarations.length !== 1 && !hasRefSubBinding) {
    return;
  }
  // A mutable sub-binding checks this same scrutinee's capability itself, so
  // the transient borrow would only repeat its report.
  const capability: CapabilityDecision = subBorrows.some((sub) => sub.mutable)
    ? { kind: "allowed" }
    : capabilityDecision(init.operand, true);
  const resolution = baseIds.get(statement);
  borrows.push({
    name: hasRefSubBinding ? TRANSIENT_BORROW_NAME : declaration.name,
    bindingId: hasRefSubBinding ? init.tokenId : declaration.id,
    place: placeFrom(path, resolution),
    ...reborrowedThrough(resolution),
    capability,
    mutable: init.mutable,
    origin: "expression",
    transient: hasRefSubBinding,
    blockId: block.id,
    declIndex: index,
    tokenId: init.tokenId,
  });
}

/** Every `&`/`&mut` pattern sub-binding of a `let`'s own scrutinee (see `collectRefBorrowsFromPattern`). When a `let` has such sub-bindings, `pushExplicitReferenceBorrow` above records nothing, or a transient borrow of the initializer that `borrowsConflict` never checks against these. */
function pushLetPatternRefBorrows(
  borrows: Borrow[],
  statement: Semantics.LetStatement,
  block: BasicBlock,
  index: number,
  baseIds: ReadonlyMap<BorrowSite, BaseResolution>,
): void {
  const { initializer } = statement;
  if (!isSome(initializer)) {
    return;
  }
  const init = initializer.value;
  const scrutinee = init.kind === "ReferenceExpression" ? init.operand : init;
  const basePath = placeOf(scrutinee);
  if (basePath === undefined) {
    return;
  }
  for (const refBorrow of collectRefBorrowsFromPattern(
    statement.pattern,
    basePath,
    isDestructuringPattern(statement.pattern) &&
      init.type.kind === "ReferenceType" &&
      init.type.mutable,
  )) {
    borrows.push({
      name: refBorrow.name.text,
      bindingId: refBorrow.name.tokenId,
      place: placeFrom(refBorrow.path, baseIds.get(statement)),
      derivedFrom: baseIds.get(statement)?.through?.binding,
      capability: capabilityDecision(
        scrutinee,
        !destructuresReference(statement.pattern, init),
      ),
      mutable: refBorrow.mutable,
      origin: init.kind === "ReferenceExpression" ? "expression" : "pattern",
      transient: false,
      siblingGroup: siblingGroupOf(
        refBorrow,
        statement,
        baseIds.get(statement),
      ),
      blockId: block.id,
      declIndex: index,
      tokenId: refBorrow.name.tokenId,
    });
  }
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
  baseIds: ReadonlyMap<BorrowSite, BaseResolution>,
): void {
  const basePath = placeOf(condition.scrutinee);
  if (basePath === undefined) {
    return;
  }
  const thenBlockId = block.successors[0];
  if (thenBlockId === undefined) {
    return;
  }
  for (const refBorrow of collectRefBorrowsFromPattern(
    condition.pattern,
    basePath,
    false,
  )) {
    borrows.push({
      name: refBorrow.name.text,
      bindingId: refBorrow.name.tokenId,
      place: placeFrom(refBorrow.path, baseIds.get(condition)),
      derivedFrom: baseIds.get(condition)?.through?.binding,
      capability: capabilityDecision(condition.scrutinee, true),
      mutable: refBorrow.mutable,
      origin: "pattern",
      transient: false,
      blockId: thenBlockId,
      declIndex: -1,
      tokenId: refBorrow.name.tokenId,
    });
  }
}

/**
 * Collect borrows created anywhere in the graph, either by `let r = &[mut]
 * base;` or by a `&`/`&mut` sub-binding inside a `let`/`if let` pattern.
 * Discovers borrows in every block, not just the entry block - fixes a real
 * gap where a borrow declared inside an `if`/`else` branch was previously
 * invisible to the checker entirely (see the module's own history).
 */
function collectBorrowsFromGraph(
  graph: ControlFlowGraph,
  baseIds: ReadonlyMap<BorrowSite, BaseResolution>,
): Borrow[] {
  const borrows: Borrow[] = [];
  for (const block of graph.blocks) {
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
      if (statement?.kind !== "LetStatement") {
        continue;
      }
      pushExplicitReferenceBorrow(borrows, statement, block, index, baseIds);
      pushLetPatternRefBorrows(borrows, statement, block, index, baseIds);
    }
  }
  return borrows;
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

/**
 * Whether `a` and `b` outright conflict: same base, at least one mutable,
 * their places statically overlap, and their extents are simultaneously
 * live. Each check below is a separate, independent reason two borrows of
 * the same base can still coexist - see `borrowsOverlap` for the extent
 * check's own intra-block/cross-block split.
 */
function areSiblings(a: Borrow, b: Borrow): boolean {
  return (
    a.siblingGroup !== undefined &&
    a.siblingGroup === b.siblingGroup &&
    (a.derivedFrom ?? a.bindingId) !== (b.derivedFrom ?? b.bindingId)
  );
}

/** Whether one borrow was taken out of the binding holding the other. */
function isReborrowOf(a: Borrow, b: Borrow): boolean {
  return a.derivedFrom === b.bindingId || b.derivedFrom === a.bindingId;
}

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
  if (
    sameStatementAsTransient(a, b) ||
    areSiblings(a, b) ||
    isReborrowOf(a, b)
  ) {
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
