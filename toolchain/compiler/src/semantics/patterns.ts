import { isIntegerType, typesEqual } from "./type-equality.js";
import { substituteGenericType } from "./substitute.js";
import { placeMutabilityViolation } from "./places.js";
import { UNIT, describeType } from "./names.js";
import type {
  AnalysisContext,
  GenericBindings,
  PatternBindingMode,
} from "./model.js";
import {
  analyzeBoolLiteral,
  analyzeCharLiteral,
  analyzeFloatLiteral,
  analyzeIntLiteral,
  analyzeStringLiteral,
  checkPosLiteralRange,
} from "./literals.js";
import { bind, emitError, lookupEnum, lookupStruct } from "./context.js";
import { intLiteralValue } from "./const-eval.js";
import { type Option, isNone, isSome, none, some } from "../option.js";
import type { DiagnosticKind } from "../diagnostics/index.js";
import { assert, assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/**
 * Analyzes a `let`/parameter pattern exactly like a match arm's own pattern
 * (via `analyzePattern`, which binds every name the pattern structurally
 * contains - a destructuring pattern kind (struct/tuple-struct/slice/etc.)
 * is real syntax as of Slice 3, see `parser/pattern.ts`), then rejects it if
 * it's refutable - a `let`/parameter position has no "didn't match" branch
 * to fall back to, unlike `match`/`if let`/`while let` (spec 0016). The
 * rejection is layered on top of, not instead of, the real analysis: every
 * name the pattern binds is still in scope afterward, so a reference to one
 * of them doesn't cascade into a second, unrelated "cannot find name"
 * diagnostic on top of this one. `analyzePattern` itself still guardrails
 * `TuplePattern` and a dynamic-length `SlicePattern` (no real tuple/slice
 * value type exists yet) and an `@`-subpattern binding - those keep hitting
 * `analyzePatternGuardrail`'s own "not yet supported" diagnostic instead of
 * this one, unchanged.
 */
export function analyzeLetOrParamPattern(
  ctx: AnalysisContext,
  pattern: Parser.Pattern,
  type: Semantics.Type,
  rootExpression: Option<Semantics.Expression>,
): Semantics.Pattern {
  const { mode, effectiveType } = defaultBindingModeForScrutinee(type);
  // A parameter has no initializer expression to check root place
  // mutability against at all (`rootExpression` is `none()`) - the only way
  // to make a &mut field override legal there is the pattern's own `mut`
  // marker, applied by `analyzePattern` itself once it reaches a
  // `mutable: true` struct/tuple-struct pattern node.
  const rootMutable = isSome(rootExpression)
    ? !isSome(placeMutabilityViolation(ctx, rootExpression.value, true))
    : false;
  const result = analyzePattern(ctx, pattern, effectiveType, mode, rootMutable);
  if (!isIrrefutablePattern(ctx, result)) {
    emitError(ctx, { kind: "SemRefutableLetOrParamPattern" }, pattern.tokenId);
  }
  return result;
}

function analyzeLiteralValue(
  ctx: AnalysisContext,
  literal:
    | Parser.StringLiteral
    | Parser.IntLiteral
    | Parser.FloatLiteral
    | Parser.CharLiteral
    | Parser.BoolLiteral,
):
  | Semantics.StringLiteral
  | Semantics.IntLiteral
  | Semantics.FloatLiteral
  | Semantics.CharLiteral
  | Semantics.BoolLiteral {
  switch (literal.kind) {
    case "StringLiteral":
      return analyzeStringLiteral(ctx, literal);
    case "IntLiteral":
      return analyzeIntLiteral(ctx, literal);
    case "FloatLiteral":
      return analyzeFloatLiteral(ctx, literal);
    case "CharLiteral":
      return analyzeCharLiteral(ctx, literal);
    case "BoolLiteral":
      return analyzeBoolLiteral(ctx, literal);
    default:
      return assertNever(
        literal,
        `Unexpected literal: ${JSON.stringify(literal)}`,
      );
  }
}

// TuplePattern/SlicePattern (dynamic-length)/an `@`-subpattern binding stay
// out of scope entirely, in match, `let`, and parameter position alike
// (struct, tuple-struct and fixed-length-slice patterns are supported,
// but not these). The message deliberately doesn't name a specific position -
// `analyzePattern` is shared by all three, so a position-specific wording
// would be wrong two-thirds of the time.
/** Substitutes a placeholder `WildcardPattern` rather than propagating the
 * original (unsupported) kind - deliberately, so a guardrail-rejected arm
 * still counts as an exhaustiveness catch-all instead of also tripping a
 * separate, redundant "non-exhaustive" diagnostic on top of the guardrail
 * one (the same cascade-avoidance shape as `analyzeExpressionPlaceholder`
 * elsewhere in this file). */
function analyzePatternGuardrail(
  ctx: AnalysisContext,
  pattern: Parser.Pattern,
  scrutineeType: Semantics.Type,
): Semantics.WildcardPattern {
  emitError(ctx, { kind: "SemPatternKindNotYetSupported" }, pattern.tokenId);
  return {
    kind: "WildcardPattern",
    tokenId: pattern.tokenId,
    type: scrutineeType,
  };
}

type PatternLiteral =
  | Semantics.StringLiteral
  | Semantics.IntLiteral
  | Semantics.FloatLiteral
  | Semantics.CharLiteral
  | Semantics.BoolLiteral;

/**
 * An unsuffixed integer literal in pattern position adopts the scrutinee's
 * type, matching spec 0010's rule for value position - without it
 * `match x { 1 => ... }` against a `u8` would compare an `i32`.
 */
function coercePatternLiteral(
  literal: PatternLiteral,
  scrutineeType: Semantics.Type,
): PatternLiteral {
  return literal.kind === "IntLiteral" &&
    !isSome(literal.suffix) &&
    isIntegerType(scrutineeType)
    ? { ...literal, type: scrutineeType }
    : literal;
}

/**
 * A literal or range pattern only ever matches values of its own type, so a
 * mismatch here can never match and is rejected rather than compiled into a
 * comparison that is statically false.
 *
 * A `UnitType` scrutinee is skipped: pattern position has no expression to
 * hand `isAmbiguousUnitExpr`, and the placeholder a failed scrutinee
 * analysis produces is far more common than a genuine `match ()`.
 */
function checkPatternLiteralType(
  ctx: AnalysisContext,
  literalType: Semantics.Type,
  scrutineeType: Semantics.Type,
  tokenId: number,
): void {
  if (scrutineeType.kind === "UnitType") return;
  if (typesEqual(literalType, scrutineeType)) return;
  emitError(
    ctx,
    {
      kind: "SemPatternTypeMismatch",
      expected: describeType(scrutineeType),
      found: describeType(literalType),
    },
    tokenId,
  );
}

/** Signed value of a range bound, or `undefined` for a non-integer bound. */
function rangeBoundValue(
  bound: Semantics.RangePatternBound,
): bigint | undefined {
  if (bound.literal.kind !== "IntLiteral") return undefined;
  const magnitude = intLiteralValue(bound.literal);
  return bound.negative ? -magnitude : magnitude;
}

/** Derives the default binding mode + the "effective" (already-dereferenced)
 * type every pattern position should see, from a scrutinee's own resolved
 * type (spec 0016): `match x` binds by value/move, `match &x` binds by
 * shared reference, `match &mut x` binds by mutable reference - and that
 * default applies uniformly to every binding the pattern contains (not just
 * a top-level one), overridable per-binding by an explicit `&`/`&mut` sigil
 * (see `effectiveBindingType`). Called once per match/`let`/parameter at the
 * pattern-analysis entry point (`analyzeMatchExpression`,
 * `analyzeLetOrParamPattern`); `analyzePattern` and everything it resolves
 * against (`resolveEnumDecl`, `resolveStructDecl`, ...) only ever sees the
 * already-unwrapped `effectiveType` from here on, so those never need their
 * own reference-unwrapping logic. Only one layer of `ReferenceType` is
 * peeled off - a reference to a reference isn't real syntax yet (no nested
 * reference types anywhere in the type system), so this doesn't loop. */
export function defaultBindingModeForScrutinee(scrutineeType: Semantics.Type): {
  readonly mode: PatternBindingMode;
  readonly effectiveType: Semantics.Type;
} {
  if (scrutineeType.kind === "ReferenceType") {
    return {
      mode: scrutineeType.mutable ? "mut" : "shared",
      effectiveType: scrutineeType.referent,
    };
  }
  return { mode: "owned", effectiveType: scrutineeType };
}

/** The type + local-mutability a single `BindingPattern`/shorthand-field
 * binding gets, combining `defaultMode` (inherited from the scrutinee
 * unless overridden) with the binding's own sigils. An explicit `byRef`
 * (`&`/`&mut`) always overrides the mode outright, ignoring `defaultMode`
 * entirely - the spec's own "borrowing one field of an owned scrutinee
 * while moving another" example. Without `byRef`, `mutable` never changes
 * mode - a plain `mut name` still inherits whatever the scrutinee's default
 * says, only marking the resulting local slot as reassignable - mirroring
 * how `mut` and `ref`/`ref mut` are independent modifiers in Rust's own
 * match ergonomics (there's no fifth sigil combination for "mutably
 * rebindable `&mut` borrow" - `&mut name`'s own `mutable` bit is entirely
 * consumed by "this is a mutable borrow", not a separate local-slot
 * concern). */
function effectiveBindingType(
  fieldType: Semantics.Type,
  defaultMode: PatternBindingMode,
  byRef: boolean,
  mutable: boolean,
  tokenId: number,
): { readonly type: Semantics.Type; readonly localMutable: boolean } {
  const mode: PatternBindingMode = byRef
    ? mutable
      ? "mut"
      : "shared"
    : defaultMode;
  const type: Semantics.Type =
    mode === "owned"
      ? fieldType
      : {
          kind: "ReferenceType",
          tokenId,
          mutable: mode === "mut",
          referent: fieldType,
        };
  return { type, localMutable: byRef ? false : mutable };
}

/**
 * Whether a `&mut` binding-mode override (`x: &mut bx`, or a bare `&mut
 * name`) is legal at this point in a pattern. `defaultMode === "shared"`
 * rejects it unconditionally - capability comes from the reference already
 * being crossed (spec 0005's rule for `&mut` through a `Deref` of a shared
 * reference), regardless of `rootMutable`. `defaultMode === "mut"` always
 * allows it (an `&mut` scrutinee's own chain permits further `&mut`
 * sub-borrows). `defaultMode === "owned"` defers to `rootMutable` - whether
 * the scrutinee/initializer's own root place is mutable (from
 * `placeMutabilityViolation`), or a `mut`-marked ancestor struct/tuple-struct
 * pattern stood in for it.
 */
function checkMutOverrideLegality(
  ctx: AnalysisContext,
  name: string,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
  tokenId: number,
): void {
  if (defaultMode === "shared") {
    emitError(ctx, { kind: "SemCannotBindMutThroughSharedRef", name }, tokenId);
    return;
  }
  if (defaultMode === "owned" && !rootMutable) {
    emitError(ctx, { kind: "SemCannotBindMutPlaceNotMutable", name }, tokenId);
  }
}

/** `none()` if `scrutineeType` isn't an enum, or names an enum this context
 * never registered (an unresolved/erroneous scrutinee type) - callers treat
 * both the same way, falling back to the generic pattern-kind guardrail.
 * Only ever called with an already-dereferenced `effectiveType`
 * (`defaultBindingModeForScrutinee`) - never needs its own reference
 * unwrapping. */
function resolveEnumDecl(
  ctx: AnalysisContext,
  scrutineeType: Semantics.Type,
): Option<Semantics.EnumDecl> {
  if (scrutineeType.kind !== "EnumType") return none();
  const name = scrutineeType.name.split("::").pop() ?? scrutineeType.name;
  const decl = lookupEnum(ctx, name);
  return decl === undefined ? none() : some(decl);
}

function lastPathSegment(path: Parser.Path): string {
  const segment = path.segments.at(-1);
  assert(segment !== undefined, "ICE: path pattern has no segments");
  return segment;
}

/** `none()` if `scrutineeType` isn't a plain (non-enum) `StructType`, or names
 * a struct this context never registered - callers treat both the same way,
 * falling back to enum resolution or the generic pattern-kind guardrail.
 * Mirrors `resolveEnumDecl` structurally, but a struct pattern has no variant
 * layer to delegate its own name-check to, so `resolvePlainStructForPattern`
 * (below) must separately verify the pattern's own path names this exact
 * struct, not just any struct sharing its field shape. */
function resolveStructDecl(
  ctx: AnalysisContext,
  scrutineeType: Semantics.Type,
): Option<Semantics.StructDecl> {
  if (scrutineeType.kind !== "StructType") return none();
  const name = scrutineeType.name.split("::").pop() ?? scrutineeType.name;
  const decl = lookupStruct(ctx, name);
  return decl === undefined ? none() : some(decl);
}

/** The three things that differ between resolving a `Foo(..)` tuple pattern
 * and a `Foo { .. }` named pattern against an enum variant or a plain
 * struct: which body shape counts as a match, and the two "wrong shape"
 * diagnostics. Everything else in the resolution is identical. */
interface PatternFieldSpec<F> {
  readonly bodyFields: (body: Semantics.StructBody) => Option<readonly F[]>;
  readonly notVariant: (variant: string) => DiagnosticKind;
  readonly notPlainStruct: (name: string) => DiagnosticKind;
}

const TUPLE_PATTERN_SPEC: PatternFieldSpec<Semantics.TupleField> = {
  bodyFields: (body) =>
    body.kind === "TupleFields" ? some(body.fields) : none(),
  notVariant: (variant) => ({ kind: "SemVariantNotTupleVariant", variant }),
  notPlainStruct: (name) => ({ kind: "SemStructNotTupleStruct", name }),
};

const NAMED_PATTERN_SPEC: PatternFieldSpec<Semantics.StructField> = {
  bodyFields: (body) =>
    body.kind === "NamedFields" ? some(body.fields) : none(),
  notVariant: (variant) => ({ kind: "SemVariantNotStructVariant", variant }),
  notPlainStruct: (name) => ({ kind: "SemStructNoNamedFields", name }),
};

type PathRootedPattern = Parser.TupleStructPattern | Parser.StructPattern;

/** Substitutes a struct/enum declaration's own generic parameters (in
 * declaration order) for the scrutinee's real, concrete type arguments -
 * `Wrapper { value }` against a `Wrapper<i32>` scrutinee binds `value` to
 * `i32`, not the declaration's bare `T`. A non-generic declaration's
 * scrutinee carries no type arguments, leaving every field untouched. */
function substitutePatternFieldTypes<
  F extends { readonly type: Semantics.Type },
>(
  fields: readonly F[],
  declGenerics: readonly string[],
  typeArguments: readonly Semantics.Type[],
  tokenId: number,
): readonly F[] {
  if (typeArguments.length === 0) return fields;
  const bindings: GenericBindings = new Map();
  declGenerics.forEach((name, i) => {
    const type = typeArguments[i];
    if (type !== undefined) bindings.set(name, { type, tokenId });
  });
  return fields.map((field) => ({
    ...field,
    type: substituteGenericType(field.type, bindings),
  }));
}

// A qualified path in enum-scrutinee position is genuinely supported syntax
// now, so a wrong variant name/shape here gets its own real diagnostic
// rather than falling back to `analyzePatternGuardrail`'s generic one.
function resolveEnumVariantForPattern<
  F extends { readonly type: Semantics.Type },
>(
  ctx: AnalysisContext,
  pattern: PathRootedPattern,
  scrutineeType: Semantics.Type,
  spec: PatternFieldSpec<F>,
): Option<readonly F[]> {
  const enumDecl = resolveEnumDecl(ctx, scrutineeType);
  if (!isSome(enumDecl)) return none();
  const variantName = lastPathSegment(pattern.path);
  const variant = enumDecl.value.variants.find(
    (v) => v.name.text === variantName,
  );
  if (variant === undefined) {
    emitError(
      ctx,
      {
        kind: "SemNoVariantOnEnum",
        variant: variantName,
        enumName: describeType(scrutineeType),
      },
      pattern.tokenId,
    );
    return none();
  }
  const fields = isSome(variant.body)
    ? spec.bodyFields(variant.body.value)
    : none<readonly F[]>();
  if (!isSome(fields)) {
    emitError(ctx, spec.notVariant(variantName), pattern.tokenId);
    return none();
  }
  const typeArguments =
    scrutineeType.kind === "EnumType" ? scrutineeType.typeArguments : [];
  return some(
    substitutePatternFieldTypes(
      fields.value,
      enumDecl.value.generics,
      typeArguments,
      pattern.tokenId,
    ),
  );
}

interface ResolvedPatternFields<F> {
  readonly fields: readonly F[];
  /** Diagnostic-facing descriptor - `` variant `Move` `` or `` struct `Point` ``
   * - so the arity/field-name errors below read naturally for either
   * source. */
  readonly label: string;
  /** `true` when the resolver already emitted its own diagnostic (wrong
   * struct name, wrong shape) - `fields` is an empty error-recovery
   * placeholder in this case, not a genuine zero-field struct, so the
   * caller must skip its own arity/field-name diagnostics (they'd just be
   * redundant noise on top of the one already emitted) while still binding
   * every name the pattern mentions against the placeholder, so a
   * reference to one of those names in the arm body doesn't cascade into a
   * further "cannot find name" error. */
  readonly alreadyErrored: boolean;
}

/** Plain-struct arm of pattern resolution - only reachable when
 * `scrutineeType` isn't an enum (the enum resolver already ran and returned
 * `none()`). Unlike an enum variant, a struct has no name-disambiguating
 * layer of its own, so the pattern's path is checked directly against the
 * struct named by `scrutineeType` itself, never trusting the pattern's own
 * path as a lookup key - otherwise a pattern naming an unrelated,
 * differently-typed struct that merely shares a field shape would silently
 * "resolve". */
function resolvePlainStructForPattern<
  F extends { readonly type: Semantics.Type },
>(
  ctx: AnalysisContext,
  pattern: PathRootedPattern,
  scrutineeType: Semantics.Type,
  spec: PatternFieldSpec<F>,
): Option<ResolvedPatternFields<F>> {
  const structDecl = resolveStructDecl(ctx, scrutineeType);
  if (!isSome(structDecl)) return none();
  const patternName = lastPathSegment(pattern.path);
  const label = `struct \`${patternName}\``;
  if (patternName !== structDecl.value.name.text) {
    emitError(
      ctx,
      {
        kind: "SemPatternExpectedStruct",
        expected: structDecl.value.name.text,
        found: patternName,
      },
      pattern.tokenId,
    );
    return some({ fields: [], label, alreadyErrored: true });
  }
  const fields = spec.bodyFields(structDecl.value.body);
  if (!isSome(fields)) {
    emitError(ctx, spec.notPlainStruct(patternName), pattern.tokenId);
    return some({ fields: [], label, alreadyErrored: true });
  }
  const typeArguments =
    scrutineeType.kind === "StructType" ? scrutineeType.typeArguments : [];
  const substituted = substitutePatternFieldTypes(
    fields.value,
    structDecl.value.generics,
    typeArguments,
    pattern.tokenId,
  );
  return some({ fields: substituted, label, alreadyErrored: false });
}

/** Tries enum-variant resolution first, then plain-struct resolution -
 * mutually exclusive since a scrutinee type is never both `EnumType` and
 * `StructType`, so trying both never risks a duplicate diagnostic. */
function resolvePatternFields<F extends { readonly type: Semantics.Type }>(
  ctx: AnalysisContext,
  pattern: PathRootedPattern,
  scrutineeType: Semantics.Type,
  spec: PatternFieldSpec<F>,
): Option<ResolvedPatternFields<F>> {
  const variantFields = resolveEnumVariantForPattern(
    ctx,
    pattern,
    scrutineeType,
    spec,
  );
  if (isSome(variantFields)) {
    return some({
      fields: variantFields.value,
      label: `variant \`${lastPathSegment(pattern.path)}\``,
      alreadyErrored: false,
    });
  }
  return resolvePlainStructForPattern(ctx, pattern, scrutineeType, spec);
}

function resolveTupleFieldsForPattern(
  ctx: AnalysisContext,
  pattern: Parser.TupleStructPattern,
  scrutineeType: Semantics.Type,
): Option<ResolvedPatternFields<Semantics.TupleField>> {
  return resolvePatternFields(ctx, pattern, scrutineeType, TUPLE_PATTERN_SPEC);
}

function resolveNamedFieldsForPattern(
  ctx: AnalysisContext,
  pattern: Parser.StructPattern,
  scrutineeType: Semantics.Type,
): Option<ResolvedPatternFields<Semantics.StructField>> {
  return resolvePatternFields(ctx, pattern, scrutineeType, NAMED_PATTERN_SPEC);
}

// eslint-disable-next-line complexity -- Routing function
export function analyzePattern(
  ctx: AnalysisContext,
  pattern: Parser.Pattern,
  scrutineeType: Semantics.Type,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
): Semantics.Pattern {
  switch (pattern.kind) {
    case "WildcardPattern":
      return analyzeWildcardPattern(pattern, scrutineeType);
    case "BindingPattern":
      return isSome(pattern.subpattern)
        ? analyzePatternGuardrail(ctx, pattern, scrutineeType)
        : analyzeBindingPattern(
            ctx,
            pattern,
            scrutineeType,
            defaultMode,
            rootMutable,
          );
    case "LiteralPattern":
      return analyzeLiteralPattern(ctx, pattern, scrutineeType);
    case "RangePattern":
      return analyzeRangePattern(ctx, pattern, scrutineeType);
    case "OrPattern":
      return orPattern(ctx, pattern, scrutineeType, defaultMode, rootMutable);
    case "PathPattern": {
      const enumDecl = resolveEnumDecl(ctx, scrutineeType);
      return isSome(enumDecl)
        ? analyzePathPattern(ctx, pattern, scrutineeType, enumDecl.value)
        : analyzePatternGuardrail(ctx, pattern, scrutineeType);
    }
    case "TupleStructPattern": {
      const resolved = resolveTupleFieldsForPattern(
        ctx,
        pattern,
        scrutineeType,
      );

      return isSome(resolved)
        ? analyzeTupleStructPattern(
            ctx,
            pattern,
            scrutineeType,
            defaultMode,
            rootMutable,
            resolved.value,
          )
        : analyzePatternGuardrail(ctx, pattern, scrutineeType);
    }
    case "StructPattern": {
      const resolved = resolveNamedFieldsForPattern(
        ctx,
        pattern,
        scrutineeType,
      );

      return isSome(resolved)
        ? analyzeStructPattern(
            ctx,
            pattern,
            scrutineeType,
            defaultMode,
            rootMutable,
            resolved.value,
          )
        : analyzePatternGuardrail(ctx, pattern, scrutineeType);
    }
    case "SlicePattern": {
      // A dynamic-length scrutinee has no real type to destructure against
      // yet (no `Vec`/slice type exists - Slice 5), so only a fixed-length
      // `ArrayType` is promoted to real semantics here; anything else still
      // falls to the generic guardrail, unchanged.
      return scrutineeType.kind !== "ArrayType"
        ? analyzePatternGuardrail(ctx, pattern, scrutineeType)
        : analyzeSlicePattern(
            ctx,
            pattern,
            scrutineeType,
            defaultMode,
            rootMutable,
          );
    }
    case "TuplePattern":
      return analyzePatternGuardrail(ctx, pattern, scrutineeType);
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

function analyzeWildcardPattern(
  pattern: Parser.WildcardPattern,
  scrutineeType: Semantics.Type,
): Semantics.WildcardPattern {
  return {
    ...pattern,
    type: scrutineeType,
  };
}

function analyzeBindingPattern(
  ctx: AnalysisContext,
  pattern: Parser.BindingPattern,
  scrutineeType: Semantics.Type,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
): Semantics.BindingPattern {
  if (pattern.byRef && pattern.mutable) {
    checkMutOverrideLegality(
      ctx,
      pattern.name.text,
      defaultMode,
      rootMutable,
      pattern.tokenId,
    );
  }
  const { type: boundType, localMutable } = effectiveBindingType(
    scrutineeType,
    defaultMode,
    pattern.byRef,
    pattern.mutable,
    pattern.tokenId,
  );
  bind(ctx, pattern.name.text, { type: boundType, mutable: localMutable });
  return {
    ...pattern,
    name: { ...pattern.name, type: boundType },
    subpattern: none(),
    type: boundType,
  };
}

function analyzeLiteralPattern(
  ctx: AnalysisContext,
  pattern: Parser.LiteralPattern,
  scrutineeType: Semantics.Type,
): Semantics.LiteralPattern {
  const literal = coercePatternLiteral(
    analyzeLiteralValue(ctx, pattern.literal),
    scrutineeType,
  );
  checkPatternLiteralType(ctx, literal.type, scrutineeType, pattern.tokenId);
  if (literal.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, literal, literal.type);
  }
  return {
    ...pattern,
    literal,
    type: literal.type,
  };
}

function analyzeRangePattern(
  ctx: AnalysisContext,
  pattern: Parser.RangePattern,
  scrutineeType: Semantics.Type,
): Semantics.RangePattern {
  const start = coercePatternLiteral(
    analyzeLiteralValue(ctx, pattern.start.literal),
    scrutineeType,
  );
  const end = coercePatternLiteral(
    analyzeLiteralValue(ctx, pattern.end.literal),
    scrutineeType,
  );
  const startBound: Semantics.RangePatternBound = {
    ...pattern.start,
    literal: start,
  };
  const endBound: Semantics.RangePatternBound = {
    ...pattern.end,
    literal: end,
  };
  if (!typesEqual(start.type, end.type)) {
    emitError(
      ctx,
      {
        kind: "SemRangeBoundsSameType",
        start: describeType(start.type),
        end: describeType(end.type),
      },
      pattern.tokenId,
    );
  } else {
    checkPatternLiteralType(ctx, start.type, scrutineeType, pattern.tokenId);
  }
  const low = rangeBoundValue(startBound);
  const high = rangeBoundValue(endBound);
  if (low !== undefined && high !== undefined && low > high) {
    emitError(
      ctx,
      {
        kind: "SemRangeLowerGreaterThanUpper",
        low: String(low),
        high: String(high),
      },
      pattern.tokenId,
    );
  }
  return {
    ...pattern,
    start: startBound,
    end: endBound,
    type: start.type,
  };
}

function orPattern(
  ctx: AnalysisContext,
  pattern: Parser.OrPattern,
  scrutineeType: Semantics.Type,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
): Semantics.OrPattern {
  // Each alternative is analyzed independently, so `Foo(a) | Bar(b)`
  // binds both `a` and `b` into the arm's scope regardless of which
  // alternative actually matches at runtime - `checkOrPatternConsistency`
  // (below) is what actually enforces spec 0016's requirement that every
  // alternative bind the same names/types/modes, rather than this
  // analysis step silently accepting the mismatch.
  const alternatives = pattern.alternatives.map((alt) =>
    analyzePattern(ctx, alt, scrutineeType, defaultMode, rootMutable),
  );
  const result: Semantics.OrPattern = {
    ...pattern,
    alternatives,
    type: scrutineeType,
  };
  checkOrPatternConsistency(ctx, result);
  checkOrPatternReachability(ctx, result);
  return result;
}

function analyzePathPattern(
  ctx: AnalysisContext,
  pattern: Parser.PathPattern,
  scrutineeType: Semantics.Type,
  enumDecl: Semantics.EnumDecl,
): Semantics.PathPattern | Semantics.WildcardPattern {
  const variantName = lastPathSegment(pattern.path);
  const variant = enumDecl.variants.find((v) => v.name.text === variantName);
  if (variant === undefined) {
    emitError(
      ctx,
      {
        kind: "SemNoVariantOnEnum",
        variant: variantName,
        enumName: describeType(scrutineeType),
      },
      pattern.tokenId,
    );
    return analyzePatternGuardrail(ctx, pattern, scrutineeType);
  }
  if (isSome(variant.body)) {
    emitError(
      ctx,
      {
        kind: "SemVariantHasFieldsPattern",
        variant: variantName,
      },
      pattern.tokenId,
    );
    return analyzePatternGuardrail(ctx, pattern, scrutineeType);
  }
  return { ...pattern, type: scrutineeType };
}

function analyzeTupleStructPattern(
  ctx: AnalysisContext,
  pattern: Parser.TupleStructPattern,
  scrutineeType: Semantics.Type,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
  resolved: ResolvedPatternFields<Semantics.TupleField>,
): Semantics.TupleStructPattern {
  const { fields, label, alreadyErrored } = resolved;
  if (!alreadyErrored && fields.length !== pattern.elements.length) {
    emitError(
      ctx,
      {
        kind: "SemPatternFieldCountMismatch",
        label,
        fieldCount: fields.length,
        patternCount: pattern.elements.length,
      },
      pattern.tokenId,
    );
  }
  // A `mut` sigil on this whole tuple-struct pattern treats
  // the destructured value as mutable for every field reached through
  // it, regardless of the ambient `rootMutable` - it never demotes an
  // already-mutable ambient context back to immutable, only ever adds
  // mutability.
  const effectiveRootMutable = pattern.mutable || rootMutable;
  const elements = pattern.elements.map((el, i) =>
    analyzePattern(
      ctx,
      el,
      fields[i]?.type ?? UNIT,
      defaultMode,
      effectiveRootMutable,
    ),
  );
  return {
    ...pattern,
    elements,
    ownerFields: fields.map((f, i) => ({ name: String(i), type: f.type })),
    type: scrutineeType,
  };
}

function analyzeStructPattern(
  ctx: AnalysisContext,
  pattern: Parser.StructPattern,
  scrutineeType: Semantics.Type,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
  resolved: ResolvedPatternFields<Semantics.StructField>,
): Semantics.StructPattern {
  const { fields: declaredFields, label, alreadyErrored } = resolved;
  // See the identical note in the `TupleStructPattern` case above.
  const effectiveRootMutable = pattern.mutable || rootMutable;
  const fields = pattern.fields.map((field): Semantics.FieldPattern => {
    const declared = declaredFields.find(
      (f) => f.name.text === field.name.text,
    );
    const fieldType = declared?.type ?? UNIT;
    if (declared === undefined && !alreadyErrored) {
      emitError(
        ctx,
        { kind: "SemNoFieldOnLabeled", field: field.name.text, label },
        field.name.tokenId,
      );
    }
    if (isSome(field.pattern)) {
      return {
        ...field,
        name: { ...field.name, type: fieldType },
        pattern: some(
          analyzePattern(
            ctx,
            field.pattern.value,
            fieldType,
            defaultMode,
            effectiveRootMutable,
          ),
        ),
      };
    }
    // Shorthand (`Point { x }`) has no sigil position of its own - it
    // always inherits `defaultMode` unconditionally (byRef=false,
    // mutable=false), matching a bare `name` binding pattern with no
    // sigil at all.
    const { type: boundType, localMutable } = effectiveBindingType(
      fieldType,
      defaultMode,
      false,
      false,
      field.name.tokenId,
    );
    bind(ctx, field.name.text, { type: boundType, mutable: localMutable });
    return {
      ...field,
      name: { ...field.name, type: boundType },
      pattern: none<Semantics.Pattern>(),
    };
  });
  return {
    ...pattern,
    fields,
    ownerFields: declaredFields.map((f) => ({
      name: f.name.text,
      type: f.type,
    })),
    type: scrutineeType,
  };
}

function analyzeSlicePattern(
  ctx: AnalysisContext,
  pattern: Parser.SlicePattern,
  scrutineeType: Semantics.ArrayType,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
): Semantics.SlicePattern {
  const { elementType, length } = scrutineeType;
  const restCount = pattern.elements.filter(
    (el) => el.kind === "RestPattern",
  ).length;
  const nonRestCount = pattern.elements.length - restCount;
  const alreadyErrored = restCount > 1;
  if (alreadyErrored) {
    emitError(
      ctx,
      { kind: "SemSlicePatternMultipleRest", restCount },
      pattern.tokenId,
    );
  } else {
    const hasRest = restCount === 1;
    const arityOk = hasRest ? nonRestCount <= length : nonRestCount === length;
    if (!arityOk) {
      emitError(
        ctx,
        hasRest
          ? {
              kind: "SemSlicePatternLengthAtLeast",
              length,
              minCount: nonRestCount,
            }
          : {
              kind: "SemSlicePatternLengthExactly",
              length,
              exactCount: nonRestCount,
            },
        pattern.tokenId,
      );
    }
  }
  // Only used when a rest is present; harmless otherwise. Clamped to 0
  // since an array length is a `usize` (never negative) - it only goes
  // negative when `!arityOk` above already diagnosed the mismatch.
  const restLength = Math.max(0, length - nonRestCount);
  const elements = pattern.elements.map(
    (el): Semantics.Pattern | Semantics.RestPattern => {
      if (el.kind !== "RestPattern") {
        return analyzePattern(ctx, el, elementType, defaultMode, rootMutable);
      }
      if (!isSome(el.name)) {
        return { ...el, name: none() };
      }
      if (el.byRef && el.mutable) {
        checkMutOverrideLegality(
          ctx,
          el.name.value.text,
          defaultMode,
          rootMutable,
          el.tokenId,
        );
      }
      const restArrayType: Semantics.Type = {
        kind: "ArrayType",
        elementType,
        length: restLength,
      };
      const { type: boundType, localMutable } = effectiveBindingType(
        restArrayType,
        defaultMode,
        el.byRef,
        el.mutable,
        el.tokenId,
      );
      bind(ctx, el.name.value.text, {
        type: boundType,
        mutable: localMutable,
      });
      return {
        ...el,
        name: some({ ...el.name.value, type: boundType }),
      };
    },
  );
  return {
    ...pattern,
    elements,
    type: scrutineeType,
  };
}

interface OrPatternBinding {
  readonly name: string;
  readonly type: Semantics.Type;
  readonly byRef: boolean;
  readonly mutable: boolean;
}

/**
 * Every name one or-pattern alternative binds, with enough per-binding info
 * (`type`, `byRef`, `mutable`) for `checkOrPatternConsistency` to compare
 * alternatives against each other - mirrors `ownership/control-flow-graph.ts`'s
 * `declarationsOf`/`ownership/move-check.ts`'s `collectPatternDeclarations`
 * structurally, but adds `byRef` (neither of those needs it) since a
 * `&name`/`&mut name` override changes a binding's mode independently of its
 * `type` and local `mutable` flag. A struct pattern's shorthand field
 * (`Point { x }`) synthesizes `byRef: false, mutable: false` - the grammar
 * has no sigil position for shorthand, so it's always equivalent to a plain
 * `name` binding pattern with no sigil at all.
 */
// eslint-disable-next-line complexity -- Routing function over the full Pattern union
function collectOrPatternBindings(
  pattern: Semantics.Pattern,
): readonly OrPatternBinding[] {
  switch (pattern.kind) {
    case "WildcardPattern":
    case "LiteralPattern":
    case "RangePattern":
    case "PathPattern":
      return [];
    case "BindingPattern": {
      const own: OrPatternBinding[] =
        pattern.name.text === "_"
          ? []
          : [
              {
                name: pattern.name.text,
                type: pattern.type,
                byRef: pattern.byRef,
                mutable: pattern.mutable,
              },
            ];
      return isSome(pattern.subpattern)
        ? [...own, ...collectOrPatternBindings(pattern.subpattern.value)]
        : own;
    }
    case "OrPattern":
      // Not reachable in practice - the grammar flattens `|` to one level,
      // so an alternative is never itself an `OrPattern` - but handled
      // consistently (recursing through its own alternatives) rather than
      // asserted against, in case that ever changes.
      return pattern.alternatives.flatMap((alt) =>
        collectOrPatternBindings(alt),
      );
    case "TuplePattern":
    case "TupleStructPattern":
      return pattern.elements.flatMap((el) => collectOrPatternBindings(el));
    case "StructPattern":
      return pattern.fields.flatMap((field): readonly OrPatternBinding[] => {
        if (isSome(field.pattern)) {
          return collectOrPatternBindings(field.pattern.value);
        }
        if (field.name.text === "_") return [];
        return [
          {
            name: field.name.text,
            type: field.name.type,
            byRef: false,
            mutable: false,
          },
        ];
      });
    case "SlicePattern":
      return pattern.elements.flatMap((el): readonly OrPatternBinding[] => {
        if (el.kind === "RestPattern") {
          if (!isSome(el.name)) return [];
          return [
            {
              name: el.name.value.text,
              type: el.name.value.type,
              byRef: el.byRef,
              mutable: el.mutable,
            },
          ];
        }
        return collectOrPatternBindings(el);
      });
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

/**
 * Spec 0016: every or-pattern alternative must bind the same names, with
 * the same type and mode, since only one alternative's bindings actually
 * exist at runtime but the arm body can't know which. Emits at most one
 * "different names" diagnostic (naming every name that isn't universal,
 * not one diagnostic per name) and at most one "different type/mode"
 * diagnostic per name that every alternative does bind but not
 * identically.
 */
function checkOrPatternConsistency(
  ctx: AnalysisContext,
  pattern: Semantics.OrPattern,
): void {
  const perAlternative = pattern.alternatives.map((alt) =>
    collectOrPatternBindings(alt),
  );
  const nameSets = perAlternative.map(
    (bindings) => new Set(bindings.map((b) => b.name)),
  );
  const allNames = new Set(nameSets.flatMap((s) => [...s]));

  const inconsistentNames = [...allNames].filter(
    (name) => !nameSets.every((set) => set.has(name)),
  );
  if (inconsistentNames.length > 0) {
    emitError(
      ctx,
      {
        kind: "SemOrPatternInconsistentNames",
        names: inconsistentNames.join("`, `"),
        single: inconsistentNames.length === 1,
      },
      pattern.tokenId,
    );
  }

  for (const name of allNames) {
    if (inconsistentNames.includes(name)) continue;
    // Every alternative's own bindings are guaranteed to include `name` at
    // this point (it isn't in `inconsistentNames`), so `undefined` entries
    // are filtered out defensively rather than expected.
    const occurrences = perAlternative
      .map((bindings) => bindings.find((b) => b.name === name))
      .filter((b) => b !== undefined);
    const [first, ...rest] = occurrences;
    if (first === undefined) continue;
    // Compare the resulting type (mode-aware already, see
    // `effectiveBindingType`) and derived local mutability, not the raw
    // sigils: under a shared-reference scrutinee, `name` and `&name` both
    // bind an immutable `&T` - different syntax, same result.
    const localMutable = (b: OrPatternBinding): boolean =>
      !b.byRef && b.mutable;
    const consistent = rest.every(
      (occ) =>
        typesEqual(first.type, occ.type) &&
        localMutable(first) === localMutable(occ),
    );
    if (!consistent) {
      emitError(
        ctx,
        { kind: "SemOrPatternInconsistentBinding", name },
        pattern.tokenId,
      );
    }
  }
}

/** Once one alternative is irrefutable, everything after it in the same
 * or-pattern is dead. */
function checkOrPatternReachability(
  ctx: AnalysisContext,
  pattern: Semantics.OrPattern,
): void {
  let sawIrrefutable = false;
  for (const alt of pattern.alternatives) {
    if (sawIrrefutable) {
      emitError(ctx, { kind: "SemUnreachablePattern" }, alt.tokenId);
    } else if (isIrrefutablePattern(ctx, alt)) {
      sawIrrefutable = true;
    }
  }
}

/** A slice pattern's own arity check, re-derived from `analyzePattern`
 * rather than stored as a redundant flag. Array length is statically
 * known, so an arity mismatch is a precise "never matches" - not
 * assume-best-case like the struct/enum cases below - so it must not
 * count as a catch-all or subsume a later arm. Multiple rests (`[a, ..,
 * b, .., c]`) are ill-formed regardless of arity - already diagnosed
 * separately - so that case stays assume-best-case (`true`), unlike the
 * real check below it. */
function isSliceArityIrrefutable(
  elements: readonly (Semantics.Pattern | Semantics.RestPattern)[],
  type: Semantics.Type,
): boolean {
  if (type.kind !== "ArrayType") return false;
  const restCount = elements.filter((el) => el.kind === "RestPattern").length;
  if (restCount > 1) return true;
  const nonRestCount = elements.length - restCount;
  return restCount === 1
    ? nonRestCount <= type.length
    : nonRestCount === type.length;
}

function isIrrefutablePattern(
  ctx: AnalysisContext,
  pattern: Semantics.Pattern,
): boolean {
  switch (pattern.kind) {
    case "WildcardPattern":
      return true;
    case "BindingPattern":
      return isNone(pattern.subpattern);
    case "LiteralPattern":
    case "RangePattern":
    case "TuplePattern":
      return false;
    case "SlicePattern":
      return isSliceArityIrrefutable(pattern.elements, pattern.type);
    case "StructPattern":
    case "TupleStructPattern":
    case "PathPattern": {
      // A plain (non-enum) struct has exactly one shape, so any pattern
      // that resolved against one is unconditionally irrefutable - there's
      // no other variant for it to fail to match. An enum-variant pattern
      // is irrefutable only when its enum has exactly one variant (that
      // variant is the only possible value, mirroring Rust's own treatment
      // of a single-variant enum); a multi-variant enum's pattern only ever
      // names one variant, leaving the others uncovered.
      const enumDecl = resolveEnumDecl(ctx, pattern.type);
      if (isSome(enumDecl)) return enumDecl.value.variants.length === 1;
      return isSome(resolveStructDecl(ctx, pattern.type));
    }
    case "OrPattern":
      // Matching tries each alternative in turn and succeeds at the first
      // one that matches, so a single irrefutable alternative (e.g. `_` in
      // `_ | Message::Quit`) makes the whole or-pattern always match.
      return pattern.alternatives.some((alt) => isIrrefutablePattern(ctx, alt));
    default:
      return assertNever(
        pattern,
        `Unexpected pattern: ${JSON.stringify(pattern)}`,
      );
  }
}

/** Every enum-variant name a pattern covers, recursing through `OrPattern`
 * alternatives - every other pattern kind contributes nothing (a wildcard/
 * binding catch-all is handled separately by `checkMatchExhaustiveness`'s
 * own base rule, and every other kind either doesn't apply to an enum
 * scrutinee or (once `analyzePattern` resolves it) can only ever name a
 * real variant of it). */
function collectCoveredVariantNames(
  pattern: Semantics.Pattern,
  out: Set<string>,
): void {
  switch (pattern.kind) {
    case "PathPattern":
    case "TupleStructPattern":
    case "StructPattern": {
      out.add(lastPathSegment(pattern.path));
      return;
    }
    case "OrPattern":
      for (const alt of pattern.alternatives) {
        collectCoveredVariantNames(alt, out);
      }
      return;
    case "WildcardPattern":
    case "BindingPattern":
    case "LiteralPattern":
    case "RangePattern":
    case "TuplePattern":
    case "SlicePattern":
      return;
    default:
      assertNever(pattern, `Unexpected pattern: ${JSON.stringify(pattern)}`);
  }
}

/** Every bool value a pattern covers, recursing through `OrPattern`
 * alternatives - mirrors `collectCoveredVariantNames` for the bool
 * scrutinee case. */
// eslint-disable-next-line complexity -- Routing function over the full Pattern union
function collectCoveredBoolValues(
  pattern: Semantics.Pattern,
  out: Set<boolean>,
): void {
  switch (pattern.kind) {
    case "LiteralPattern":
      if (pattern.literal.kind === "BoolLiteral")
        out.add(pattern.literal.value);
      return;
    case "OrPattern":
      for (const alt of pattern.alternatives) {
        collectCoveredBoolValues(alt, out);
      }
      return;
    case "WildcardPattern":
    case "BindingPattern":
    case "RangePattern":
    case "TuplePattern":
    case "StructPattern":
    case "TupleStructPattern":
    case "PathPattern":
    case "SlicePattern":
      return;
    default:
      assertNever(pattern, `Unexpected pattern: ${JSON.stringify(pattern)}`);
  }
}

/**
 * At most one of `enumDecl`/`isBool` is ever relevant for a given
 * scrutinee - every other scrutinee type only hits the irrefutable
 * catch-all rule, never real subsumption tracking.
 */
interface UnreachableArmsCoverage {
  readonly enumDecl: Option<Semantics.EnumDecl>;
  readonly isBool: boolean;
  readonly coveredVariants: Set<string>;
  readonly coveredBools: Set<boolean>;
}

function isArmUnreachable(
  coverage: UnreachableArmsCoverage,
  arm: Semantics.MatchArm,
  hasCatchAllSoFar: boolean,
): boolean {
  if (hasCatchAllSoFar) return true;

  if (isSome(coverage.enumDecl)) {
    const thisArmVariants = new Set<string>();
    collectCoveredVariantNames(arm.pattern, thisArmVariants);
    return (
      thisArmVariants.size > 0 &&
      [...thisArmVariants].every((name) => coverage.coveredVariants.has(name))
    );
  }

  if (coverage.isBool) {
    const thisArmBools = new Set<boolean>();
    collectCoveredBoolValues(arm.pattern, thisArmBools);
    return (
      thisArmBools.size > 0 &&
      [...thisArmBools].every((v) => coverage.coveredBools.has(v))
    );
  }

  return false;
}

/**
 * A guarded arm never contributes coverage - a guard means "maybe
 * matches", so it can't unconditionally cover anything for arms after it.
 */
function recordArmCoverage(
  ctx: AnalysisContext,
  coverage: UnreachableArmsCoverage,
  arm: Semantics.MatchArm,
): boolean {
  if (isSome(arm.guard)) return false;
  if (isIrrefutablePattern(ctx, arm.pattern)) return true;

  if (isSome(coverage.enumDecl)) {
    collectCoveredVariantNames(arm.pattern, coverage.coveredVariants);
  } else if (coverage.isBool) {
    collectCoveredBoolValues(arm.pattern, coverage.coveredBools);
  }
  return false;
}

/**
 * Reports an arm as unreachable when it is fully subsumed by the arms
 * before it, in source order.
 */
export function checkUnreachableArms(
  ctx: AnalysisContext,
  arms: readonly Semantics.MatchArm[],
  scrutineeType: Semantics.Type,
): void {
  const coverage: UnreachableArmsCoverage = {
    enumDecl: resolveEnumDecl(ctx, scrutineeType),
    isBool: scrutineeType.kind === "PrimitiveBooleanType",
    coveredVariants: new Set<string>(),
    coveredBools: new Set<boolean>(),
  };
  let hasCatchAll = false;

  for (const arm of arms) {
    if (isArmUnreachable(coverage, arm, hasCatchAll)) {
      emitError(ctx, { kind: "SemUnreachablePattern" }, arm.tokenId);
    }
    hasCatchAll = hasCatchAll || recordArmCoverage(ctx, coverage, arm);
  }
}

function missingEnumVariants(
  arms: readonly Semantics.MatchArm[],
  enumDecl: Semantics.EnumDecl,
): readonly string[] {
  const covered = new Set<string>();
  for (const arm of arms) {
    if (isNone(arm.guard)) collectCoveredVariantNames(arm.pattern, covered);
  }
  return enumDecl.variants
    .map((v) => v.name.text)
    .filter((name) => !covered.has(name));
}

function missingBoolValues(
  arms: readonly Semantics.MatchArm[],
): readonly string[] {
  const covered = new Set<boolean>();
  for (const arm of arms) {
    if (isNone(arm.guard)) collectCoveredBoolValues(arm.pattern, covered);
  }
  const missing: string[] = [];
  if (!covered.has(true)) missing.push("true");
  if (!covered.has(false)) missing.push("false");
  return missing;
}

/**
 * Only enum-variant and bool coverage get real per-value tracking (mirrors
 * `UnreachableArmsCoverage`) - every other scrutinee type falls to the
 * "`_` covers everything" fallback.
 */
function missingPatternNames(
  ctx: AnalysisContext,
  arms: readonly Semantics.MatchArm[],
  scrutineeType: Semantics.Type,
): readonly string[] {
  const enumDecl = resolveEnumDecl(ctx, scrutineeType);
  if (isSome(enumDecl)) return missingEnumVariants(arms, enumDecl.value);
  if (scrutineeType.kind === "PrimitiveBooleanType")
    return missingBoolValues(arms);
  return ["_"];
}

export function checkMatchExhaustiveness(
  ctx: AnalysisContext,
  matchExpr: Parser.MatchExpression,
  arms: readonly Semantics.MatchArm[],
  scrutineeType: Semantics.Type,
): void {
  const hasCatchAll = arms.some(
    (arm) => isNone(arm.guard) && isIrrefutablePattern(ctx, arm.pattern),
  );
  if (hasCatchAll) return;

  const missing = missingPatternNames(ctx, arms, scrutineeType);
  if (missing.length === 0) return;

  emitError(
    ctx,
    { kind: "SemNonExhaustivePatterns", missing: missing.join("`, `") },
    matchExpr.tokenId,
  );
}
