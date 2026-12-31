import {
  bindLocalName,
  redirectUses,
  emittedNameForBinding,
  reserveLocalName,
} from "./rename.js";
import {
  isSimpleBindingPattern,
  simpleBindingIdentity,
  simpleBindingMutable,
} from "./patterns.js";
import { resolveSpan } from "./parts/span.js";
import { jsimFieldAccess } from "./nodes.js";
import type { JsimContext } from "./context.js";
import type { Span } from "../span.js";
import type { DowncastForm } from "../semantics/facts.js";
import type { ConditionalDrop } from "../ownership/drop-placement.js";
import {
  type Declaration,
  declarationsOf,
} from "../ownership/control-flow-graph.js";
import { none, some } from "../option.js";
import { assert } from "../assert.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/** Tuple-struct elements are named by position and lowered as index access. */
function partialDropFieldAccess(
  object: JSIM.Expression,
  field: string,
): JSIM.Expression {
  if (!/^\d+$/.test(field)) return jsimFieldAccess(object, field);
  return {
    kind: "IndexExpression",
    object,
    index: { kind: "NumberLiteral", value: field },
    isArrayIndex: false,
  };
}

/**
 * `using dropShadow_<name>_<field> = <name>.<field>;` for each field a
 * partially-moved binding still owns, in declaration order so `using`
 * releases them in the same reverse order a whole-struct disposer would.
 * The binding itself is declared plain `const`: disposing it whole would
 * release the fields that moved out.
 */
export function partialDropShadows(
  ctx: JsimContext,
  identity: { readonly text: string; readonly tokenId: number },
  emittedName: string,
): JSIM.LetStatement[] {
  const drop = ctx.partialDrops.at(-1)?.get(identity.tokenId);
  return (drop?.remaining ?? []).map(({ path, guarded }): JSIM.LetStatement => {
    const place = path.reduce<JSIM.Expression>(
      (object, field) => partialDropFieldAccess(object, field),
      { kind: "Identifier", value: emittedName, type: none() },
    );
    return {
      kind: "LetStatement",
      name: reserveLocalName(
        ctx,
        ["dropShadow", identity.text, ...path].join("_"),
      ),
      mutable: false,
      value: some(
        guarded ? { kind: "DisposableOrNullExpression", value: place } : place,
      ),
      docComment: none(),
      span: resolveSpan(ctx.tokens, identity.tokenId, identity.tokenId),
      dispose: true,
    };
  });
}

/**
 * `using dropShadow_<name> = <name>;` for every sub-binding still owed a
 * scope-end drop and not reassignable (`using` can't wrap a `mut` local).
 * `declarationsOf` walks the whole pattern, so this fires per sub-binding,
 * not once for the pattern as a whole.
 */
export function destructuredPatternDropShadows(
  ctx: JsimContext,
  pattern: Semantics.Pattern,
  scopeDropsForBlock: readonly Declaration[],
): JSIM.LetStatement[] {
  return declarationsOf(pattern)
    .filter((d) => !d.mutable)
    .flatMap((d): JSIM.LetStatement[] => {
      if (ctx.partialDrops.at(-1)?.has(d.id) === true) {
        return partialDropShadows(
          ctx,
          { text: d.name, tokenId: d.tokenId },
          emittedNameForBinding(ctx, d),
        );
      }
      if (!scopeDropsForBlock.some((sd) => sd.id === d.id)) return [];
      return [
        {
          kind: "LetStatement",
          name: reserveLocalName(ctx, `dropShadow_${d.name}`),
          mutable: false,
          value: some({
            kind: "Identifier",
            value: emittedNameForBinding(ctx, d),
            type: none(),
          }),
          docComment: none(),
          span: resolveSpan(ctx.tokens, d.tokenId, d.tokenId),
          dispose: true,
        },
      ];
    });
}

/**
 * Declarations that need scope-end drop in the block owning
 * `blockTokenId`, for the function currently being lowered.
 */
export function scopeDrops(
  ctx: JsimContext,
  blockTokenId: number,
): readonly Declaration[] {
  return ctx.drops.at(-1)?.get(blockTokenId) ?? [];
}

/**
 * Conditionally-dropped declarations owned by the block owning
 * `blockTokenId`, for the function currently being lowered.
 */
function scopeConditionalDrops(
  ctx: JsimContext,
  blockTokenId: number,
): readonly ConditionalDrop[] {
  return ctx.conditionalDrops.at(-1)?.get(blockTokenId) ?? [];
}

/** Every conditional drop recorded anywhere in the function currently being lowered. */
export function allConditionalDrops(
  ctx: JsimContext,
): readonly ConditionalDrop[] {
  return ctx.allConditionalDrops.at(-1) ?? [];
}

/**
 * The synthesized boolean flag name for `declaration`, allocated through the
 * usual alpha-rename collision-avoidance machinery on first reference so it
 * can never collide with a real user binding, and cached so every later
 * reference (declare, move-site clear, scope-exit guard) agrees on the name.
 */
function dropFlagName(ctx: JsimContext, declaration: Declaration): string {
  const names = ctx.dropFlagNames.at(-1);
  assert(names !== undefined, "dropFlagName called outside a function context");
  const existing = names.get(declaration.id);
  if (existing !== undefined) {
    return existing;
  }
  const allocated = reserveLocalName(ctx, `dropFlag_${declaration.name}`);
  names.set(declaration.id, allocated);
  return allocated;
}

/** `let mut <flag> = true;` -- synthesized right after the binding's own declaration. */
export function dropFlagDeclareStatement(
  ctx: JsimContext,
  declaration: Declaration,
  span: Span,
): JSIM.LetStatement {
  return {
    kind: "LetStatement",
    name: dropFlagName(ctx, declaration),
    mutable: true,
    value: some({ kind: "BooleanLiteral", value: true }),
    docComment: none(),
    span,
    dispose: false,
  };
}

/** `<flag> = false;` -- synthesized immediately after the statement that performed the move. */
export function dropFlagClearStatement(
  ctx: JsimContext,
  declaration: Declaration,
): JSIM.Statement {
  return {
    kind: "AssignExpression",
    operator: "Assign",
    lhs: {
      kind: "Identifier",
      value: dropFlagName(ctx, declaration),
      type: none(),
    },
    rhs: { kind: "BooleanLiteral", value: false },
    numericKind: none(),
    span: none(),
  };
}

/**
 * `if (<flag>) { <binding>[Symbol.dispose](); }` for every conditionally
 * dropped declaration owned by the block owning `blockTokenId`, in reverse
 * declaration order (matching unconditional drops). Must be spliced in
 * before any statement that can exit the block early (a trailing-expression
 * `return`) -- placed after, it would never run. These are ordinary
 * statements, not `using`, so unlike unconditional drops they do not run on
 * an exceptional (thrown) exit from the block; that gap is a known,
 * deliberately deferred limitation (`using` can't express a drop flag at
 * all -- ADR 0003 -- and wrapping every conditional drop site in try/finally
 * is unscoped extra work beyond what conditional-move tracking itself asks
 * for).
 *
 * A second, related gap: every caller (`parseFunctionBody`,
 * `jsimBlockStatement`, `jsimBranchBody`) places this call's output
 * unconditionally before a trailing-expression `return`, never after the
 * trailing expression has actually *run*. If the trailing expression is
 * itself what would clear the flag this call reads (e.g. a nested
 * conditional move inside it), the guard fires before the clear ever has a
 * chance to happen -- a real correctness bug, not just an ordering nuance.
 * It's currently unreachable: `drop-placement.ts`'s `attributeConditionalMoves`
 * resolves every conditional move a loop-free program can express via
 * static duplication before it ever reaches `ConditionalDrop`/this
 * function, regardless of how deeply the move is nested or confined
 * (verified directly, not just argued). Once loops (ROADMAP Slice 6) make
 * this function reachable for real, this ordering needs a proper fix --
 * likely computing the trailing value into a temporary, running the checks,
 * then returning the temporary -- rather than the current unconditional
 * "checks, then return" order.
 */
export function dropCheckStatements(
  ctx: JsimContext,
  blockTokenId: number,
): JSIM.Statement[] {
  return scopeConditionalDrops(ctx, blockTokenId).map(
    (conditional): JSIM.Statement => ({
      kind: "IfStatement",
      condition: {
        kind: "Identifier",
        value: dropFlagName(ctx, conditional.declaration),
        type: none(),
      },
      thenBranch: [
        {
          kind: "DisposeCallStatement",
          target: emittedNameForBinding(ctx, conditional.declaration),
        },
      ],
      elseBranch: none(),
    }),
  );
}

/**
 * A struct-typed parameter still owned (unconditionally, per
 * `analyzeOwnership`) at the function's own top-level scope end needs
 * scope-end drop, but a JS `using` binding can't reuse its own parameter's
 * name (`using p = p;` is a `SyntaxError`) and can't be reassigned (so a
 * `mut` parameter is excluded, matching the same restriction on local
 * `let` bindings, see `emitLet`). Re-binds the parameter to a fresh
 * alpha-rename shadow via the existing collision-avoidance
 * machinery, then returns a synthetic `using <shadow> = <original>;`
 * statement to prepend to the body: every later use of the
 * parameter is redirected to the shadow.
 */
export function dropParamShadows(
  ctx: JsimContext,
  emittedParams: ReadonlyArray<{
    param: Semantics.Param;
    emittedName: string;
  }>,
  rootDrops: readonly Declaration[],
): JSIM.LetStatement[] {
  const shadows: JSIM.LetStatement[] = [];
  for (const { param, emittedName } of emittedParams) {
    if (!isSimpleBindingPattern(param.pattern)) {
      shadows.push(
        ...destructuredPatternDropShadows(ctx, param.pattern, rootDrops),
      );
      continue;
    }
    if (simpleBindingMutable(param.pattern)) continue;
    const identity = simpleBindingIdentity(param.pattern);
    shadows.push(...partialDropShadows(ctx, identity, emittedName));
    const needsDrop = rootDrops.some((d) => d.id === identity.tokenId);
    if (!needsDrop) continue;
    const shadowName = bindLocalName(ctx, identity.text);
    redirectUses(ctx, identity.tokenId, shadowName);
    shadows.push({
      kind: "LetStatement",
      name: shadowName,
      mutable: false,
      value: some({ kind: "Identifier", value: emittedName, type: none() }),
      docComment: none(),
      span: resolveSpan(ctx.tokens, identity.tokenId, identity.tokenId),
      dispose: true,
    });
  }
  return shadows;
}

/** A consuming downcast that does not match hands its receiver to nobody, so
 * the receiver is released here; a borrowing one leaves it with its owner. */
export function mismatchedReceiverCleanup(
  receiver: string,
  form: DowncastForm,
): readonly JSIM.Statement[] {
  return form === "owned"
    ? [{ kind: "DisposeCallStatement", target: receiver }]
    : [];
}

/**
 * `using <shadow> = <original>;` declarations for every declaration a
 * static duplication (`drop-placement.ts`'s `attributeConditionalMoves`)
 * attributed to `branch` of the `if` expression `ifTokenId` names.
 * Prepended to the front of the branch's own statement list (see
 * `jsimIfStatement`) rather than emitted as an explicit dispose call at the
 * end: within its own branch the drop is unconditional (that's the whole
 * point of static duplication), so `using`'s native scope-exit semantics
 * handle every exit path correctly -- normal fall-through, an early
 * `return`, a thrown exception -- without the branch needing to track
 * where its own last statement is. An explicit call placed near the end
 * would also run *before* a more-nested `using`-declared local's own
 * scope-exit disposal, inverting reverse-declaration-order; a `using`
 * declared first in the branch disposes last, which is correct since the
 * original binding is always the "oldest" declaration in scope here.
 * Mirrors `dropParamShadows`'s existing shadow-rebind pattern -- the
 * original binding can't itself become `using` (`using x = x;` is a
 * `SyntaxError`, and rebinding the same name would just shadow it).
 */
export function branchAttributedDropDeclarations(
  ctx: JsimContext,
  ifTokenId: number,
  branch: "then" | "else",
): JSIM.LetStatement[] {
  const drops = ctx.branchDrops.at(-1) ?? [];
  return drops
    .filter((d) => d.ifTokenId === ifTokenId && d.branch === branch)
    .map((d): JSIM.LetStatement => ({
      kind: "LetStatement",
      name: reserveLocalName(ctx, `dropShadow_${d.declaration.name}`),
      mutable: false,
      value: some({
        kind: "Identifier",
        value: emittedNameForBinding(ctx, d.declaration),
        type: none(),
      }),
      docComment: none(),
      span: resolveSpan(
        ctx.tokens,
        d.declaration.tokenId,
        d.declaration.tokenId,
      ),
      dispose: true,
    }));
}

/**
 * The flags of values the last expression of a block moves, cleared ahead of
 * it since nothing runs after. One that forks is left alone: clearing ahead of
 * it would also clear the flag on the paths that keep the value.
 */
export function trailingMoveClears(
  ctx: JsimContext,
  trailing: Semantics.Expression,
): JSIM.Statement[] {
  const forks =
    trailing.kind === "IfExpression" ||
    trailing.kind === "MatchExpression" ||
    trailing.kind === "Block" ||
    trailing.kind === "BinaryExpression";
  if (forks) return [];
  return allConditionalDrops(ctx)
    .filter((c) => c.moveStatementTokenId === trailing.tokenId)
    .map((c) => dropFlagClearStatement(ctx, c.declaration));
}
