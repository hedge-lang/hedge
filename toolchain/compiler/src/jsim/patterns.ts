import { declarationsOf } from "../ownership/control-flow-graph.js";
import { jsimFieldAccess } from "./nodes.js";
import {
  isMutableDynReference,
  isMutableReferenceType,
  peelReferences,
} from "./types.js";
import {
  bindLocalName,
  recordEmittedName,
  redirectUses,
  emittedNameForBinding,
} from "./rename.js";
import { resolveSpan } from "./parts/span.js";
import type { JsimContext } from "./context.js";
import { type Option, isSome, none, some } from "../option.js";
import { assert, assertNever } from "../assert.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

export function isSimpleBindingPattern(pattern: Semantics.Pattern): boolean {
  return (
    pattern.kind === "BindingPattern" || pattern.kind === "WildcardPattern"
  );
}

/**
 * The single name+token a plain (non-destructuring) `let`/parameter
 * pattern binds: a `BindingPattern`, or `WildcardPattern` (emitted as a
 * real `_`-named JS binding). Callers check `isSimpleBindingPattern` first
 * and route anything else to real destructuring lowering instead.
 */
export function simpleBindingIdentity(pattern: Semantics.Pattern): {
  readonly text: string;
  readonly tokenId: number;
} {
  if (pattern.kind === "BindingPattern") {
    return { text: pattern.name.text, tokenId: pattern.name.tokenId };
  }
  if (pattern.kind === "WildcardPattern") {
    return { text: "_", tokenId: pattern.tokenId };
  }
  throw new Error(
    "JSIM codegen for destructuring let/parameter patterns is not yet implemented",
  );
}

/** A `WildcardPattern` binding is never mutable - mirrors the earlier
 * behavior, where a wildcard `let`/param was never given `mut`. A `byRef`
 * binding's own `mutable` sigil (`&mut name`) means "this is a mutable
 * *borrow*", not "this local slot is reassignable" - there's no sigil
 * combination that makes a `&`/`&mut` binding's own local slot separately
 * rebindable (see `semantics/patterns.ts`'s `effectiveBindingType`, the single
 * source of truth this mirrors: `localMutable: byRef ? false : mutable`). Only
 * a plain `mut name` (no `byRef`) actually makes the local slot mutable. */
export function simpleBindingMutable(pattern: Semantics.Pattern): boolean {
  return pattern.kind === "BindingPattern" && !pattern.byRef && pattern.mutable;
}

export interface MatchScrutinee {
  readonly expr: JSIM.Expression;
  readonly bindsMutRef: boolean;
}

/** One arm resolved to a sub-pattern applicable for a given tag. A top-level
 * or-pattern yields one of these for each alternative that names the tag. */
export interface DispatchedArm {
  readonly pattern: Semantics.Pattern;
  /** The source arm's whole pattern, of which `pattern` may be one
   * alternative. */
  readonly armPattern: Semantics.Pattern;
  readonly guard: Option<Semantics.Expression>;
  readonly body: Semantics.Expression;
}

type TagDispatch =
  "universal" | ReadonlyMap<string, readonly Semantics.Pattern[]>;

/** Which tag(s) an arm's pattern dispatches on, or `"universal"` for a
 * wildcard/binding catch-all. Only sees pattern kinds real semantic
 * analysis produces for an enum scrutinee - anything else was already
 * guardrail-substituted to `WildcardPattern` upstream. */
export function topLevelPatternDispatch(
  pattern: Semantics.Pattern,
): TagDispatch {
  if (pattern.kind === "WildcardPattern" || pattern.kind === "BindingPattern") {
    return "universal";
  }
  if (pattern.kind === "OrPattern") {
    const map = new Map<string, readonly Semantics.Pattern[]>();
    for (const alt of pattern.alternatives) {
      if (alt.kind === "WildcardPattern" || alt.kind === "BindingPattern") {
        return "universal";
      }
      const tag = variantTagOf(alt);
      map.set(tag, [...(map.get(tag) ?? []), alt]);
    }
    return map;
  }
  return new Map([[variantTagOf(pattern), [pattern]]]);
}

export function variantTagOf(pattern: Semantics.Pattern): string {
  if (
    pattern.kind !== "PathPattern" &&
    pattern.kind !== "TupleStructPattern" &&
    pattern.kind !== "StructPattern"
  ) {
    throw new Error(
      `JSIM codegen for a match arm's top-level pattern kind "${pattern.kind}" against an enum scrutinee is not yet implemented`,
    );
  }
  const tag = pattern.path.segments.at(-1);
  assert(tag !== undefined, "Unexpected empty path segments");
  return tag;
}

/**
 * Drops every arm after the first provably-unconditional one - anything
 * past it is dead code, since match evaluates arms top-to-bottom. Without
 * this, a tag whose own arm is already unconditional still drags in every
 * later wildcard arm's statements.
 */
export function truncateAtFirstUnconditionalArm(
  arms: readonly DispatchedArm[],
): DispatchedArm[] {
  const index = arms.findIndex(
    (arm) => !isSome(arm.guard) && isPatternUnconditional(arm.pattern, true),
  );
  return index === -1 ? [...arms] : arms.slice(0, index + 1);
}

/**
 * `true` only when `pattern` is guaranteed to match with no runtime test -
 * conservatively `false` otherwise (including every `OrPattern`, not worth
 * the extra analysis here). `isTopLevel` mirrors `compilePatternInto`'s
 * `includeOwnTag`.
 */
// eslint-disable-next-line complexity -- Routing function over the full Pattern union
function isPatternUnconditional(
  pattern: Semantics.Pattern,
  isTopLevel: boolean,
): boolean {
  switch (pattern.kind) {
    case "WildcardPattern":
    case "BindingPattern":
      return true;
    case "PathPattern":
      return isTopLevel;
    case "TupleStructPattern":
      if (pattern.type.kind === "EnumType" && !isTopLevel) return false;
      return pattern.elements.every((el) => isPatternUnconditional(el, false));
    case "StructPattern":
      if (pattern.type.kind === "EnumType" && !isTopLevel) return false;
      return pattern.fields.every(
        (f) =>
          !isSome(f.pattern) || isPatternUnconditional(f.pattern.value, false),
      );
    case "LiteralPattern":
    case "RangePattern":
    case "OrPattern":
    case "TuplePattern":
    case "SlicePattern":
      return false;
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

/**
 * A pattern compiled against a value expression, as a function from
 * "statements once this pattern is confirmed" to "the full sequence
 * including its own checks/bindings". Continuation-passing (not flat
 * condition/binding lists) keeps nested binding extraction inside the `if`
 * that confirmed it's safe - `Outer::Wrap(Inner::A(x))` must check
 * `data[0].tag === "A"` before reading `data[0].data[0]`, or a mismatched
 * `Inner::B` throws a raw `TypeError` instead of falling through.
 */
export type PatternContinuation = (
  rest: readonly JSIM.Statement[],
) => readonly JSIM.Statement[];

export function guardedBy(condition: JSIM.Expression): PatternContinuation {
  return (rest) => [
    { kind: "IfStatement", condition, thenBranch: rest, elseBranch: none() },
  ];
}

export function composeContinuations(
  continuations: readonly PatternContinuation[],
): PatternContinuation {
  return (rest) =>
    continuations.reduceRight(
      (acc: readonly JSIM.Statement[], cont) => cont(acc),
      rest,
    );
}

export type OrAlternativeResult =
  | { readonly kind: "unconditional" }
  | { readonly kind: "condition"; readonly expr: JSIM.Expression }
  | { readonly kind: "unsupported" };

/**
 * `byRef && mutable` (`&mut name`) gets the same getter/setter accessor
 * cell a top-level `&mut` expression does; `byRef && !mutable` (`&name`)
 * reads transparently. A declared `byRef` binding's JS binding is never
 * `let` - its local slot is never reassignable, only the place behind it
 * is. `predecls` modes: see `compilePatternInto`. In assign mode, the
 * pre-declared `let` (vs `const`) is a mechanical necessity, not a change
 * in the binding's own Hedge-level mutability.
 */
export function bindPatternName(
  ctx: JsimContext,
  name: Semantics.Identifier,
  valueExpr: JSIM.Expression,
  mutable: boolean,
  byRef: boolean,
  predecls: JSIM.LetStatement[] | undefined,
): JSIM.Statement {
  ctx.boundFrom.set(name.tokenId, valueExpr);
  const borrowsMut = ctx.patternBindings.mutRef && !byRef;
  const boundValue: JSIM.Expression =
    ((byRef && mutable) || borrowsMut) && !isMutableDynReference(name.type)
      ? { kind: "RefCellExpression", place: valueExpr }
      : valueExpr;
  return declarePatternBinding(
    ctx,
    name,
    { value: boundValue, mutable: !byRef && !borrowsMut && mutable },
    predecls,
  );
}

/** Declares `name` holding `binding.value`, either inline or as an assignment to a pre-declared `let` (see `compilePatternInto`'s `predecls`). */
export function declarePatternBinding(
  ctx: JsimContext,
  name: Semantics.Identifier,
  binding: { readonly value: JSIM.Expression; readonly mutable: boolean },
  predecls: JSIM.LetStatement[] | undefined,
): JSIM.Statement {
  const emittedName = bindLocalName(ctx, name.text);
  recordEmittedName(ctx, name.tokenId, emittedName);
  const span = resolveSpan(ctx.tokens, name.tokenId, name.tokenId);
  if (predecls === undefined) {
    return {
      kind: "LetStatement",
      name: emittedName,
      mutable: binding.mutable,
      value: some(binding.value),
      docComment: none(),
      span,
      dispose: false,
    };
  }
  predecls.push({
    kind: "LetStatement",
    name: emittedName,
    mutable: true,
    value: none(),
    docComment: none(),
    span,
    dispose: false,
  });
  return {
    kind: "AssignExpression",
    operator: "Assign",
    lhs: { kind: "Identifier", value: emittedName, type: none() },
    rhs: binding.value,
    numericKind: none(),
    span: none(),
  };
}

/** How a pattern reads a scrutinee held in the local `ident`: a `&mut` one is
 * an accessor cell, so its place is behind `.v`, except that a `&mut dyn` one
 * is the trait object's own box. */
export function matchScrutineeOf(
  ident: JSIM.Expression,
  type: Semantics.Type,
): MatchScrutinee {
  const bindsMutRef =
    isMutableReferenceType(type) && peelReferences(type).kind !== "DynType";
  return {
    expr: bindsMutRef ? jsimFieldAccess(ident, "v") : ident,
    bindsMutRef,
  };
}

/** A name bound by several alternatives has one declaration in each, and uses
 * are recorded against only one of them, so every declaration of the name has
 * to read whatever the emitted alternative bound. */
export function redirectOrPatternUses(
  ctx: JsimContext,
  arm: DispatchedArm,
): void {
  if (arm.armPattern.kind !== "OrPattern") return;
  const bound = declarationsOf(arm.pattern);
  for (const declaration of declarationsOf(arm.armPattern)) {
    const emitted = bound.find(({ name }) => name === declaration.name);
    if (emitted === undefined) continue;
    redirectUses(ctx, declaration.id, emittedNameForBinding(ctx, emitted));
  }
}
