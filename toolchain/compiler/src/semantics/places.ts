import { resolvedNameIsStatic, resolvesToConst } from "./types/validate.js";
import { findModuleItem } from "./module-paths.js";
import type { AnalysisContext } from "./model.js";
import { emitError, getType, resolve, currentFrame } from "./context.js";
import { type Option, isSome, mapSome, none, some } from "../option.js";
import { assert, assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import { hasCapability } from "./type-capabilities.js";
import type * as Semantics from "./ast.js";

/**
 * A borrow's operand is a legal place when it is a projection chain - any
 * combination of `FieldAccessExpression`/`IndexExpression`/
 * `DereferenceExpression` - grounded at its root in a bare local binding or
 * parameter name (a single-segment, non-absolute `PathExpression`), or in a
 * const or static reached by a module path. This
 * widens the original bare-local-only restriction on a borrow's operand;
 * `resolveBorrowBases` in `ownership/borrowck.ts` and the place model in
 * `ownership/place.ts` widen in lockstep to resolve the same root to a `BindingId` and walk the same
 * projection chain for conflict-checking and write-capability checking, so
 * accepting a wider set of operands here never outpaces what `borrowck.ts`
 * can actually reason about - the soundness gap this guard originally
 * existed to prevent.
 */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
function isBorrowablePlace(
  ctx: AnalysisContext,
  expr: Parser.Expression,
): boolean {
  switch (expr.kind) {
    case "PathExpression":
      return (
        bareName(expr.path) !== undefined ||
        isSome(constOrStaticRoot(ctx, expr))
      );
    case "FieldAccessExpression":
      return isBorrowablePlace(ctx, expr.object);
    case "IndexExpression":
      return isBorrowablePlace(ctx, expr.object);
    case "DereferenceExpression":
      return isBorrowablePlace(ctx, expr.operand);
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
    case "StructExpression":
    case "RangeExpression":
    case "IfExpression":
    case "LetExpression":
    case "MatchExpression":
    case "WhileExpression":
    case "Block":
    case "Identifier":
      // Not grounded in a binding, so there is no place to borrow.
      return false;
    default:
      return assertNever(
        expr,
        `Unexpected expression: ${JSON.stringify(expr)}`,
      );
  }
}

/** A `&mut` borrow needs its root binding declared `mut`, wherever the
 * borrow appears (a `let` initializer, a call argument, a `match`
 * scrutinee). Borrowing through a shared reference is a separate rule,
 * reported by the borrow checker. */
export function checkMutBorrowRootDeclaredMut(
  ctx: AnalysisContext,
  operand: Semantics.Expression,
  tokenId: number,
): void {
  const violation = placeMutabilityViolation(ctx, operand, true);
  if (!isSome(violation) || violation.value !== "immutable-binding") return;
  const place = rootPathName(operand);
  if (place === undefined) return;
  emitError(
    ctx,
    { kind: "OwnBorrowMutNotDeclaredMut", baseName: place },
    tokenId,
  );
}

/** A const is inlined and a static is rewritten into an accessor call before the operand is analyzed, so the resolved operand no longer names them; the root has to be read from the parser operand. Neither has storage a `&mut` could write through, and there is no `static mut`. */
export function checkMutBorrowRootIsNotItem(
  ctx: AnalysisContext,
  operand: Parser.Expression,
  tokenId: number,
): void {
  const item = constOrStaticRoot(ctx, operand);
  if (!isSome(item)) return;
  emitError(
    ctx,
    { kind: "OwnBorrowMutNotDeclaredMut", baseName: item.value },
    tokenId,
  );
}

function parserProjectionRoot(
  expr: Parser.Expression,
): Parser.Path | undefined {
  switch (expr.kind) {
    case "PathExpression":
      return expr.path;
    case "FieldAccessExpression":
    case "IndexExpression":
      return parserProjectionRoot(expr.object);
    default:
      return undefined;
  }
}

function bareName(path: Parser.Path | undefined): string | undefined {
  if (path === undefined || path.absolute || path.segments.length !== 1) {
    return undefined;
  }
  return path.segments[0];
}

/** The const or static `expr` is a place in, as written: by name or by module
 * path. */
function constOrStaticRoot(
  ctx: AnalysisContext,
  expr: Parser.Expression,
): Option<string> {
  const path = parserProjectionRoot(expr);
  if (path === undefined) return none();
  const written = path.segments.join("::");
  const name = bareName(path);
  if (name !== undefined) {
    const isItem =
      resolvesToConst(ctx, name) || resolvedNameIsStatic(ctx, name);
    return isItem ? some(written) : none();
  }
  const target = findModuleItem(ctx, path.segments);
  if (!isSome(target)) return none();
  const { kind } = target.value.item;
  return kind === "Const" || kind === "Static" ? some(written) : none();
}

function wasReported(expression: Semantics.Expression): boolean {
  const type = getType(expression);
  return type.kind === "ErrorType" && type.reported;
}

/** Whether `&` may take `operand`, reporting why not. */
export function checkIsBorrowable(
  ctx: AnalysisContext,
  operand: Parser.Expression,
  analyzed: Semantics.Expression,
  tokenId: number,
): boolean {
  if (isBorrowablePlace(ctx, operand)) return true;
  if (!wasReported(analyzed)) {
    emitError(ctx, { kind: "SemNotABorrowablePlace" }, tokenId);
  }
  return false;
}

function rootPathName(expr: Semantics.Expression): string | undefined {
  switch (expr.kind) {
    case "PathExpression":
      return expr.path.segments.length === 1
        ? expr.path.segments[0]
        : undefined;
    case "FieldAccessExpression":
    case "IndexExpression":
      return rootPathName(expr.object);
    case "DereferenceExpression":
      return rootPathName(expr.operand);
    default:
      return undefined;
  }
}

type PlaceMutabilityViolation = "immutable-binding" | "shared-reference";

/**
 * A place expression's writability, checked recursively:
 * - Any place reached *through* a projection (`isRoot: false`) whose own
 *   type is a reference stops the walk immediately: write permission comes
 *   from that reference's own mutability from that point on, regardless of
 *   what contains it (`let mut r = &foo;` still can't write through the
 *   shared `r`; conversely `foo.b.value = 2` is fine when `foo.b: &mut Bar`
 *   even though `foo` itself isn't `mut` - the reference field's own
 *   mutability is what governs, not the struct holding it).
 * - A bare identifier at the *root* of the lhs (not reached through a
 *   projection) is writable exactly when its own binding is `let mut` -
 *   this is the "rebind the binding itself" case (`r = &mut y;`), which
 *   never gets the reference-type bypass above since it's never `isRoot:
 *   false`.
 * - `place.field`/`place[index]` is writable exactly when `place` is
 *   (falling through to the recursive call when the reference-type check
 *   above didn't already resolve it).
 * - `*r` is writable exactly when `r`'s own type is a mutable reference -
 *   this doesn't recurse into whether `r` itself is a writable place, since
 *   what matters is the pointer's type, not how it was produced. (`*r`'s
 *   own type is always the referent, never a reference itself, so this
 *   never overlaps with the reference-type check above.)
 *
 * Returns `undefined` for a genuinely writable place, or for any lhs shape
 * this function doesn't track (multi-segment paths, an unresolved name) -
 * matching this check's original permissive default.
 */
// eslint-disable-next-line complexity -- This is a routing function
export function placeMutabilityViolation(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
  isRoot: boolean,
): Option<PlaceMutabilityViolation> {
  const exprType = getType(expr);
  if (!isRoot && exprType.kind === "ReferenceType") {
    return exprType.mutable ? none() : some("shared-reference");
  }

  switch (expr.kind) {
    case "PathExpression": {
      if (expr.path.segments.length !== 1) return none();
      const name = expr.path.segments[0];
      assert(name !== undefined, "Name segment missing");
      const resolved = resolve(ctx, name);
      if (!isSome(resolved)) return none();
      return resolved.value.mutable ? none() : some("immutable-binding");
    }
    case "FieldAccessExpression":
      return placeMutabilityViolation(ctx, expr.object, false);
    case "IndexExpression":
      return placeMutabilityViolation(ctx, expr.object, false);
    case "DereferenceExpression": {
      const operandType = getType(expr.operand);
      if (operandType.kind === "ReferenceType" && !operandType.mutable) {
        return some("shared-reference");
      }
      return none();
    }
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
      // Not a place, so there is no binding whose mutability could be violated.
      return none();
    default:
      return assertNever(
        expr,
        `Unexpected expression: ${JSON.stringify(expr)}`,
      );
  }
}

export function checkLhsMutability(
  ctx: AnalysisContext,
  lhs: Semantics.Expression,
  tokenId: number,
): void {
  checkAssignInGuard(ctx, lhs, tokenId);
  const violation = placeMutabilityViolation(ctx, lhs, true);
  if (isSome(violation)) {
    switch (violation.value) {
      case "immutable-binding":
        emitError(ctx, { kind: "SemCannotAssignToImmutableBinding" }, tokenId);
        break;
      case "shared-reference":
        emitError(
          ctx,
          { kind: "SemCannotAssignThroughSharedReference" },
          tokenId,
        );
        break;
      default:
        assertNever(
          violation.value,
          `Unexpected place mutability violation: ${String(violation.value)}`,
        );
    }
  }
}

/** Reads a guard, noting which frame holds the bindings of its arm. */
export function analyzeGuard(
  ctx: AnalysisContext,
  guard: Option<Parser.Expression>,
  analyze: (
    ctx: AnalysisContext,
    expression: Parser.Expression,
  ) => Semantics.Expression,
): Option<Semantics.Expression> {
  ctx.guardFrames.push(currentFrame(ctx));
  const analyzed = mapSome(guard, (each) => analyze(ctx, each));
  ctx.guardFrames.pop();
  return analyzed;
}

/** The name `place` is, if it is one that would move out of the value being
 * matched by an arm whose guard is being read. */
function movingGuardBinding(
  ctx: AnalysisContext,
  place: Semantics.Expression,
): Option<string> {
  if (place.kind !== "PathExpression" || place.path.segments.length !== 1) {
    return none();
  }
  const [name] = place.path.segments;
  if (name === undefined || hasCapability(getType(place), "copy")) {
    return none();
  }
  const resolved = resolve(ctx, name);
  if (!isSome(resolved)) return none();
  const bound = ctx.guardFrames.some(
    (frame) => frame.vars.get(name) === resolved.value,
  );
  if (!bound) return none();
  return some(name);
}

/** A binding that moves has nowhere of its own until its arm is chosen, so
 * what is written to it there is lost. */
function checkAssignInGuard(
  ctx: AnalysisContext,
  lhs: Semantics.Expression,
  tokenId: number,
): void {
  const name = movingGuardBinding(ctx, lhs);
  if (!isSome(name)) return;
  emitError(ctx, { kind: "SemAssignInGuard", name: name.value }, tokenId);
}

export function checkMutBorrowInGuard(
  ctx: AnalysisContext,
  operand: Semantics.Expression,
  tokenId: number,
): void {
  const name = movingGuardBinding(ctx, operand);
  if (!isSome(name)) return;
  emitError(ctx, { kind: "SemMutBorrowInGuard", name: name.value }, tokenId);
}

/** `=`/`op=` both require the same syntactic shape on the left as a borrow
 * does (`isBorrowablePlace`), since either one ultimately needs a real
 * assignable JS reference to lower to. A const or static, or a field or
 * element of one, is never assignable; a dereference of one is left to the
 * reference's own mutability. Checked on the raw
 * parser node, before mutability/operand validation, so a non-place LHS
 * (`(x + 1) = 2`) gets exactly this one diagnostic instead of a
 * nonsensical follow-on type/trait mismatch. */
export function checkIsAssignablePlace(
  ctx: AnalysisContext,
  rawLhs: Parser.Expression,
  lhs: Semantics.Expression,
  tokenId: number,
): boolean {
  if (isSome(constOrStaticRoot(ctx, rawLhs))) {
    emitError(ctx, { kind: "SemCannotAssignToImmutableBinding" }, tokenId);
    return false;
  }
  if (isBorrowablePlace(ctx, rawLhs)) return true;
  if (!wasReported(lhs)) {
    emitError(ctx, { kind: "SemInvalidAssignmentTarget" }, tokenId);
  }
  return false;
}
