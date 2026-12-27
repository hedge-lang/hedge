import { isAmbiguousUnitExpr, typesEqual } from "./type-equality.js";
import { type TypeCapability, hasCapability } from "./type-capabilities.js";
import {
  boundsImplyTrait,
  resolveTraitBound,
  resolveTraitBoundForTypeName,
} from "./traits/solver.js";
import { methodCandidatesForNominalType } from "./traits/methods.js";
import {
  abstractWitnessParamName,
  recordBlanketDispatchTarget,
  recordMethodCallWitnesses,
} from "./traits/dispatch.js";
import {
  bareTypeName,
  describeType,
  isNominalType,
  monomorphizedTypeIdentity,
} from "./names.js";
import type { AnalysisContext } from "./model.js";
import {
  currentSelfContext,
  emitError,
  getType,
  lookupPreludeTrait,
} from "./context.js";
import { type Option, isSome, some } from "../option.js";
import type { DiagnosticKind } from "../diagnostics/index.js";
import { assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

interface ComparisonOperand {
  readonly type: Semantics.Type;
  readonly isValid: boolean;
}

/** The prelude trait/method an operand with no native capability falls back
 * to - `PartialEq`/`eq` for `Eq`/`Ne`, `PartialOrd`/`partial_cmp` for
 * `Lt`/`Gt`/`Le`/`Ge`. */
interface ComparisonTraitFallback {
  readonly trait: string;
  readonly method: string;
}

interface ComparisonSpec {
  readonly capability: TypeCapability;
  readonly errorKind: DiagnosticKind;
  /** An operand with no native capability is still comparable when its type
   * has a resolved impl of this trait (directly, or a generic parameter
   * bound by it or a subtrait of it). */
  readonly traitFallback: Option<ComparisonTraitFallback>;
}

/** Whether `type` (or, through one borrow, its referent) resolves
 * `requiredTrait` - a concrete impl, a bound generic parameter, or an
 * abstract `Self` inside `requiredTrait`'s own default-method body (via the
 * enclosing trait's supertrait chain, since no concrete impl can exist for
 * `Self` there). Shared by every prelude-trait operator fallback (`==`'s
 * `PartialEq`, unary `-`/`!`'s `Neg`/`Not`) so they all resolve an operand
 * the same way. */
function resolvesViaTraitBound(
  ctx: AnalysisContext,
  type: Semantics.Type,
  requiredTrait: string,
): boolean {
  const referent = type.kind === "ReferenceType" ? type.referent : type;
  if (
    referent.kind === "NamedType" &&
    referent.path.segments.length === 1 &&
    referent.path.segments[0] === "Self"
  ) {
    const selfContext = currentSelfContext(ctx);
    if (
      selfContext?.kind === "Trait" &&
      boundsImplyTrait(ctx, [selfContext.traitName], requiredTrait)
    ) {
      return true;
    }
  }
  return isSome(resolveTraitBound(ctx, referent, requiredTrait));
}

/** Whether one operand may take part in this comparison - via its own
 * capability-table entry, or a resolved `spec.traitFallback` impl on the
 * operand's type or, through one borrow, its referent (`&Point == &Point`
 * when `Point: PartialEq`; `&Point < &Point` when `Point: PartialOrd`). */
function comparisonOperandResolves(
  ctx: AnalysisContext,
  spec: ComparisonSpec,
  operand: ComparisonOperand,
): boolean {
  if (!operand.isValid) return true;
  if (hasCapability(operand.type, spec.capability)) return true;
  const fallback = spec.traitFallback;
  if (!isSome(fallback)) return false;
  const trait = lookupPreludeTrait(ctx, fallback.value.trait);
  if (trait === undefined) return false;
  return resolvesViaTraitBound(ctx, operand.type, trait);
}

/**
 * Shared shape for `Eq`/`Ne` and `Lt`/`Gt`/`Le`/`Ge`: a missing capability
 * on either side is one error (`spec.errorMessage`); two individually valid
 * but differently-typed operands is a second, shared error - this text is
 * identical for both operator groups in the original code, not a
 * coincidence being papered over here.
 */
function inferComparisonType(
  ctx: AnalysisContext,
  spec: ComparisonSpec,
  left: ComparisonOperand,
  right: ComparisonOperand,
  tokenId: number,
): Semantics.Type {
  const leftOk = comparisonOperandResolves(ctx, spec, left);
  const rightOk = comparisonOperandResolves(ctx, spec, right);
  if (!leftOk || !rightOk) {
    emitError(ctx, spec.errorKind, tokenId);
  } else if (
    left.isValid &&
    right.isValid &&
    !typesEqual(left.type, right.type)
  ) {
    emitError(ctx, { kind: "SemComparisonOperandsSameType" }, tokenId);
  } else {
    recordComparisonTraitTarget(ctx, spec, left, tokenId);
  }
  return { kind: "PrimitiveBooleanType" };
}

/** The free-fn/witness recording shared by every `record*TraitTarget`
 * variant (comparison, unary, arithmetic/bitwise/shift): a concrete
 * non-blanket impl records a `free` `MethodTarget`; a bound generic
 * parameter records a `witness` one; a blanket-satisfied impl records the
 * trait-scoped `blanket` free function plus its own bound witnesses
 * (`methodCallWitnesses`), mirroring `recordMethodTarget`'s identical split
 * for a concrete-receiver method call. By the time this runs, the caller's
 * own resolution check (`resolvesViaOperatorTrait`/`resolvesViaTraitBound`)
 * has already confirmed the operand resolves, so `resolveTraitBoundForTypeName`
 * here is only ever building the witness for a nominal operand it already
 * knows exists. `operandType` is already unwrapped to its referent. */
function recordOperatorDispatchTarget(
  ctx: AnalysisContext,
  trait: string,
  methodName: string,
  operandType: Semantics.Type,
  tokenId: number,
): void {
  if (isNominalType(operandType)) {
    const witness = resolveTraitBoundForTypeName(ctx, operandType, trait, []);
    if (!isSome(witness)) return;
    if (witness.value.kind === "Composed") {
      recordBlanketDispatchTarget(
        ctx,
        tokenId,
        trait,
        witness.value.traitId,
        methodName,
        witness.value.boundWitnesses,
      );
      return;
    }
    // Only `Impl` is reachable here - `resolveTraitBoundForTypeName` never
    // returns `Forwarded`/`Primitive` (a concrete nominal operand, already
    // confirmed above, is neither an abstract bound nor a primitive), and
    // `Composed` already returned - but the type is the general `WitnessRef`
    // union, so narrow explicitly before reading `Impl`-only fields.
    if (witness.value.kind !== "Impl") return;
    const monomorphizedTypeId = monomorphizedTypeIdentity(operandType);
    ctx.facts.methodTargets.set(tokenId, {
      kind: "free",
      typeId: monomorphizedTypeId,
      scopeId: `${witness.value.typeId}#${witness.value.traitId}`,
      typeName: bareTypeName(operandType.name),
      traitName: some(bareTypeName(trait)),
      methodName,
      emitKind: "concrete",
    });
    // The dispatched impl may itself be generic (`impl<T: Bound> Trait for
    // Wrapper<T>`) - its own bound is only ever reachable through the
    // operand, never a positional argument, so this resolves the same way
    // a method call's own impl-level bound does. Filtered by trait origin,
    // not just name - an inherent method or another trait's own same-named
    // method would otherwise shadow the operator trait's own indexed
    // method, silently dropping its bound witness.
    const indexedMethod = methodCandidatesForNominalType(ctx, operandType).find(
      (m) =>
        m.name === methodName &&
        m.origin.kind === "trait" &&
        m.origin.traitId === trait,
    );
    if (indexedMethod !== undefined) {
      recordMethodCallWitnesses(ctx, tokenId, indexedMethod, [], operandType);
    }
    return;
  }
  const witnessName = abstractWitnessParamName(ctx, operandType, trait);
  if (witnessName !== undefined) {
    ctx.facts.methodTargets.set(tokenId, {
      kind: "witness",
      witnessName,
      methodName,
    });
  }
}

/** For an `==`/`!=`/`<`/`>`/`<=`/`>=` that resolves through a concrete impl
 * of `spec.traitFallback`'s trait for `<operand type>` (not the native
 * capability, not a generic parameter), records the impl's method as a free
 * function so `jsim.ts`'s trait-dispatch lowering calls it directly - a
 * blanket-satisfied operand records the trait-scoped `blanket` free
 * function and its own bound witnesses instead (see
 * `recordOperatorDispatchTarget`). Anything else dispatches through a
 * witness parameter and keeps that interim shape. */
function recordComparisonTraitTarget(
  ctx: AnalysisContext,
  spec: ComparisonSpec,
  left: ComparisonOperand,
  tokenId: number,
): void {
  const fallback = spec.traitFallback;
  if (!isSome(fallback) || !left.isValid) return;
  const { trait: traitName, method: methodName } = fallback.value;
  const operandType =
    left.type.kind === "ReferenceType" ? left.type.referent : left.type;
  if (hasCapability(operandType, spec.capability)) return;
  const trait = lookupPreludeTrait(ctx, traitName);
  if (trait === undefined) return;
  recordOperatorDispatchTarget(ctx, trait, methodName, operandType, tokenId);
}

/** For a `-`/`!` that resolves through a concrete `impl Neg`/`Not for
 * <operand type>`, records the impl's method as a free function so
 * `jsim.ts`'s unary lowering calls it directly - see
 * `recordOperatorDispatchTarget` for the generic-parameter and
 * blanket-impl cases. */
function recordUnaryTraitTarget(
  ctx: AnalysisContext,
  traitName: string,
  methodName: "neg" | "not",
  operandType: Semantics.Type,
  tokenId: number,
): void {
  const referent =
    operandType.kind === "ReferenceType" ? operandType.referent : operandType;
  recordOperatorDispatchTarget(ctx, traitName, methodName, referent, tokenId);
}

function inferLogicalType(
  ctx: AnalysisContext,
  leftType: Semantics.Type,
  rightType: Semantics.Type,
  isLeftTypeValid: boolean,
  isRightTypeValid: boolean,
  tokenId: number,
): Semantics.Type {
  if (isLeftTypeValid && !hasCapability(leftType, "logical")) {
    emitError(ctx, { kind: "SemLogicalOperandsMustBeBool" }, tokenId);
  }
  if (isRightTypeValid && !hasCapability(rightType, "logical")) {
    emitError(ctx, { kind: "SemLogicalOperandsMustBeBool" }, tokenId);
  }
  return { kind: "PrimitiveBooleanType" };
}

/** The prelude trait/method an arithmetic/bitwise/shift operand with no
 * native capability falls back to in the homogeneous case (`Rhs = Self`,
 * `Output = Self`) - `Add`/`add` for `+`, `BitAnd`/`bitand` for `&`, etc. */
interface OperatorTraitFallback {
  readonly trait: string;
  readonly method: string;
}

/** One binary operator's operand pair, bundled so the arithmetic/bitwise
 * helpers below stay under the max-params ceiling instead of threading
 * four related values as separate positional arguments. */
interface BinaryOperandPair {
  readonly leftType: Semantics.Type;
  readonly rightType: Semantics.Type;
  readonly isLeftTypeValid: boolean;
  readonly isRightTypeValid: boolean;
}

/** `BinaryOperandPair` plus each side's own already-computed resolution
 * result, for the one caller (`finishArithmeticOrBitwiseCheck`) that needs
 * both. */
interface BinaryOperandResolution extends BinaryOperandPair {
  readonly leftResolves: boolean;
  readonly rightResolves: boolean;
}

/** One `{trait, method}` pair per arithmetic/bitwise/shift operator - a
 * `ReadonlyMap` rather than a per-case literal in `inferBinaryType`'s own
 * switch, since a long run of near-identical `case "X": return
 * inferArithmeticType(ctx, { trait: "X", method: "x" }, ...)` blocks reads
 * as copy-paste duplication to static analysis even though every case
 * differs. */
const OPERATOR_TRAIT_FALLBACKS: ReadonlyMap<
  Parser.BinaryOperator,
  OperatorTraitFallback
> = new Map([
  ["Add", { trait: "Add", method: "add" }],
  ["Sub", { trait: "Sub", method: "sub" }],
  ["Mul", { trait: "Mul", method: "mul" }],
  ["Div", { trait: "Div", method: "div" }],
  ["Rem", { trait: "Rem", method: "rem" }],
  ["BitAnd", { trait: "BitAnd", method: "bitand" }],
  ["BitOr", { trait: "BitOr", method: "bitor" }],
  ["BitXor", { trait: "BitXor", method: "bitxor" }],
  ["Shl", { trait: "Shl", method: "shl" }],
  ["Shr", { trait: "Shr", method: "shr" }],
]);

function operatorTraitFallback(
  op: Parser.BinaryOperator,
): OperatorTraitFallback {
  const fallback = OPERATOR_TRAIT_FALLBACKS.get(op);
  if (fallback === undefined) {
    throw new Error(`ICE: no operator trait fallback for ${op}`);
  }
  return fallback;
}

/** Whether `type` resolves `fallback`'s trait, via the same one-borrow/
 * generic-bound resolution every other operator fallback (`==`'s
 * `PartialEq`, unary `-`/`!`'s `Neg`/`Not`) shares. */
function resolvesViaOperatorTrait(
  ctx: AnalysisContext,
  fallback: OperatorTraitFallback,
  type: Semantics.Type,
): boolean {
  const trait = lookupPreludeTrait(ctx, fallback.trait);
  if (trait === undefined) return false;
  return resolvesViaTraitBound(ctx, type, trait);
}

/** The result type of a trait-dispatched binary arithmetic/bitwise/shift
 * operator (`Output = Self`): the concrete type the operand's own referent
 * names, not the borrow it arrived through - mirrors `unaryNegResultType`'s
 * own unwrap. A no-op for the native-capability case, since no primitive
 * ever carries `arithmetic`/`bitwise` through a `ReferenceType` wrapper. */
function arithmeticOperatorResultType(
  primaryType: Semantics.Type,
): Semantics.Type {
  return primaryType.kind === "ReferenceType"
    ? primaryType.referent
    : primaryType;
}

/** For a `+`/`-`/`*`/`/`/`%`/`&`/`|`/`^`/`<<`/`>>` that resolves through a
 * concrete impl of `fallback`'s trait for `operandRawType` (not the native
 * `capability`, not a generic parameter), records the impl's method as a
 * free function so `jsim.ts`'s trait-dispatch lowering calls it directly -
 * mirrors `recordComparisonTraitTarget`/`recordUnaryTraitTarget`'s own
 * free/witness/blanket split for this operator family. */
function recordArithmeticTraitTarget(
  ctx: AnalysisContext,
  fallback: OperatorTraitFallback,
  capability: TypeCapability,
  operandRawType: Semantics.Type,
  tokenId: number,
): void {
  const operandType =
    operandRawType.kind === "ReferenceType"
      ? operandRawType.referent
      : operandRawType;
  if (hasCapability(operandType, capability)) return;
  const trait = lookupPreludeTrait(ctx, fallback.trait);
  if (trait === undefined) return;
  recordOperatorDispatchTarget(
    ctx,
    trait,
    fallback.method,
    operandType,
    tokenId,
  );
}

/** Whether one arithmetic/bitwise operand may take part - via its own
 * `capability` entry, or a resolved `fallback` impl on the operand's own
 * type - independent of the other operand's type, mirroring
 * `comparisonOperandResolves`'s own per-operand shape. */
function arithmeticOperandResolves(
  ctx: AnalysisContext,
  capability: TypeCapability,
  fallback: OperatorTraitFallback,
  type: Semantics.Type,
  isValid: boolean,
): boolean {
  if (!isValid) return true;
  if (hasCapability(type, capability)) return true;
  return resolvesViaOperatorTrait(ctx, fallback, type);
}

/** The same-type-or-record tail of `checkArithmeticOrBitwiseOperands`, split
 * out purely to keep that function's own branch count under the lint
 * complexity cap - see its own doc comment for what each branch means. A
 * single leading guard clause (rather than testing `isLeftTypeValid`/
 * `isRightTypeValid` separately in each of the two branches below) keeps
 * each validity flag read exactly once, not used to pick between outcomes
 * at two different points in the function. */
function finishArithmeticOrBitwiseCheck(
  ctx: AnalysisContext,
  capability: TypeCapability,
  fallback: OperatorTraitFallback,
  sameTypeKind: DiagnosticKind,
  resolution: BinaryOperandResolution,
  tokenId: number,
): void {
  if (!resolution.isLeftTypeValid || !resolution.isRightTypeValid) return;
  if (!typesEqual(resolution.leftType, resolution.rightType)) {
    emitError(ctx, sameTypeKind, tokenId);
    return;
  }
  if (resolution.leftResolves && resolution.rightResolves) {
    recordArithmeticTraitTarget(
      ctx,
      fallback,
      capability,
      resolution.leftType,
      tokenId,
    );
  }
}

/** Shared per-operand-error/same-type/record flow behind `inferArithmeticType`
 * and `inferBitwiseType`, which differ only in `capability`/`sameTypeKind`.
 * A failing side always reports `SemTraitBoundNotSatisfied` naming
 * `fallback.trait` directly (`Add`, `Sub`, `BitAnd`, ...) rather than a
 * family-generic "arithmetic"/"bitwise" message - a struct can implement
 * `Add` without `Sub`, so naming the operator family instead of the specific
 * trait it actually needs is no more accurate than the "must be numeric"
 * wording this replaced. */
function checkArithmeticOrBitwiseOperands(
  ctx: AnalysisContext,
  capability: TypeCapability,
  fallback: OperatorTraitFallback,
  sameTypeKind: DiagnosticKind,
  operands: BinaryOperandPair,
  tokenId: number,
): Semantics.Type {
  const { leftType, rightType, isLeftTypeValid, isRightTypeValid } = operands;
  const leftResolves = arithmeticOperandResolves(
    ctx,
    capability,
    fallback,
    leftType,
    isLeftTypeValid,
  );
  const rightResolves = arithmeticOperandResolves(
    ctx,
    capability,
    fallback,
    rightType,
    isRightTypeValid,
  );

  if (isLeftTypeValid && !leftResolves) {
    emitError(
      ctx,
      {
        kind: "SemTraitBoundNotSatisfied",
        typeName: describeType(leftType),
        trait: fallback.trait,
      },
      tokenId,
    );
  }
  if (isRightTypeValid && !rightResolves) {
    emitError(
      ctx,
      {
        kind: "SemTraitBoundNotSatisfied",
        typeName: describeType(rightType),
        trait: fallback.trait,
      },
      tokenId,
    );
  }
  finishArithmeticOrBitwiseCheck(
    ctx,
    capability,
    fallback,
    sameTypeKind,
    {
      ...operands,
      leftResolves,
      rightResolves,
    },
    tokenId,
  );
  return arithmeticOperatorResultType(isLeftTypeValid ? leftType : rightType);
}

function inferArithmeticType(
  ctx: AnalysisContext,
  fallback: OperatorTraitFallback,
  leftType: Semantics.Type,
  rightType: Semantics.Type,
  isLeftTypeValid: boolean,
  isRightTypeValid: boolean,
  tokenId: number,
): Semantics.Type {
  return checkArithmeticOrBitwiseOperands(
    ctx,
    "arithmetic",
    fallback,
    { kind: "SemArithmeticOperandsSameType" },
    { leftType, rightType, isLeftTypeValid, isRightTypeValid },
    tokenId,
  );
}

/**
 * A shift amount is independent of the shifted value's type (matching
 * Rust), unlike the other bitwise operators below, which combine two
 * values of one type - so unlike `inferBitwiseType`, there is no same-type
 * check here. The shift amount's own native check is skipped entirely once
 * the shifted value resolves only through `fallback`'s trait: `Shl`/`Shr`'s
 * `Rhs` isn't checked against anything at a call site yet (homogeneous
 * scope, no argument-type validation for a trait-dispatched shift amount),
 * so validating it against the unrelated native `bitwise` rule would just
 * be a misleading diagnostic, not a real one.
 */
function inferShiftType(
  ctx: AnalysisContext,
  fallback: OperatorTraitFallback,
  leftType: Semantics.Type,
  rightType: Semantics.Type,
  isLeftTypeValid: boolean,
  isRightTypeValid: boolean,
  tokenId: number,
): Semantics.Type {
  const leftNative = hasCapability(leftType, "bitwise");
  const traitResolves =
    isLeftTypeValid &&
    !leftNative &&
    resolvesViaOperatorTrait(ctx, fallback, leftType);
  if (isLeftTypeValid && !leftNative && !traitResolves) {
    emitError(
      ctx,
      {
        kind: "SemTraitBoundNotSatisfied",
        typeName: describeType(leftType),
        trait: fallback.trait,
      },
      tokenId,
    );
  }
  if (
    !traitResolves &&
    isRightTypeValid &&
    !hasCapability(rightType, "bitwise")
  ) {
    emitError(ctx, { kind: "SemShiftAmountMustBeInteger" }, tokenId);
  }
  if (traitResolves) {
    recordArithmeticTraitTarget(ctx, fallback, "bitwise", leftType, tokenId);
  }
  return arithmeticOperatorResultType(isLeftTypeValid ? leftType : rightType);
}

function inferBitwiseType(
  ctx: AnalysisContext,
  fallback: OperatorTraitFallback,
  leftType: Semantics.Type,
  rightType: Semantics.Type,
  isLeftTypeValid: boolean,
  isRightTypeValid: boolean,
  tokenId: number,
): Semantics.Type {
  return checkArithmeticOrBitwiseOperands(
    ctx,
    "bitwise",
    fallback,
    { kind: "SemBitwiseOperandsSameType" },
    { leftType, rightType, isLeftTypeValid, isRightTypeValid },
    tokenId,
  );
}

// eslint-disable-next-line complexity -- Routing function; each case is one line dispatching to a named helper
export function inferBinaryType(
  ctx: AnalysisContext,
  op: Parser.BinaryOperator,
  left: Semantics.Expression,
  right: Semantics.Expression,
  tokenId: number,
): Semantics.Type {
  const leftType = getType(left);
  const rightType = getType(right);

  // UnitType is ambiguous: it's either the error-recovery placeholder from a
  // failed sub-analysis, or a genuine unit value (e.g. a `print(...)` call).
  // Only suppress cascading type errors for the former - see
  // isAmbiguousUnitExpr.
  const isLeftTypeValid =
    leftType.kind !== "UnitType" || !isAmbiguousUnitExpr(left);
  const isRightTypeValid =
    rightType.kind !== "UnitType" || !isAmbiguousUnitExpr(right);

  switch (op) {
    case "Eq":
    case "Ne":
      return inferComparisonType(
        ctx,
        {
          capability: "equality",
          errorKind: {
            kind: "SemComparisonNotSupported",
            relation: "equality",
          },
          traitFallback: some({ trait: "PartialEq", method: "eq" }),
        },
        { type: leftType, isValid: isLeftTypeValid },
        { type: rightType, isValid: isRightTypeValid },
        tokenId,
      );
    case "Lt":
    case "Gt":
    case "Le":
    case "Ge":
      return inferComparisonType(
        ctx,
        {
          capability: "ordering",
          errorKind: {
            kind: "SemComparisonNotSupported",
            relation: "ordering",
          },
          traitFallback: some({ trait: "PartialOrd", method: "partial_cmp" }),
        },
        { type: leftType, isValid: isLeftTypeValid },
        { type: rightType, isValid: isRightTypeValid },
        tokenId,
      );
    case "And":
    case "Or":
      return inferLogicalType(
        ctx,
        leftType,
        rightType,
        isLeftTypeValid,
        isRightTypeValid,
        tokenId,
      );
    case "Add":
    case "Sub":
    case "Mul":
    case "Div":
    case "Rem":
      return inferArithmeticType(
        ctx,
        operatorTraitFallback(op),
        leftType,
        rightType,
        isLeftTypeValid,
        isRightTypeValid,
        tokenId,
      );
    case "Shl":
    case "Shr":
      return inferShiftType(
        ctx,
        operatorTraitFallback(op),
        leftType,
        rightType,
        isLeftTypeValid,
        isRightTypeValid,
        tokenId,
      );
    case "BitAnd":
    case "BitXor":
    case "BitOr":
      return inferBitwiseType(
        ctx,
        operatorTraitFallback(op),
        leftType,
        rightType,
        isLeftTypeValid,
        isRightTypeValid,
        tokenId,
      );
    default:
      return assertNever(
        op,
        `Unexpected binary operator: ${JSON.stringify(op)}`,
      );
  }
}

/**
 * Unary `-` keeps the operand's type for a numeric operand. Anything else
 * (a struct/enum with no `Neg` impl) is a trait-bound failure, not a silent
 * pass-through - `reconcileExpressionType`'s own callers (a `let`
 * annotation) need `operandType` back unchanged on failure so a downstream
 * mismatch doesn't cascade a second diagnostic on top of this one.
 */
export function unaryNegResultType(
  ctx: AnalysisContext,
  operand: Semantics.Expression,
  tokenId: number,
): Semantics.Type {
  const operandType = getType(operand);
  if (hasCapability(operandType, "arithmetic")) {
    return operandType;
  }
  if (operandType.kind === "UnitType" && isAmbiguousUnitExpr(operand)) {
    return operandType;
  }
  const negTrait = lookupPreludeTrait(ctx, "Neg");
  if (
    negTrait !== undefined &&
    resolvesViaTraitBound(ctx, operandType, negTrait)
  ) {
    recordUnaryTraitTarget(ctx, negTrait, "neg", operandType, tokenId);
    // Homogeneous case (Output == Self): the result is the concrete type
    // Neg is implemented for, not the borrow the operand happened to be.
    return operandType.kind === "ReferenceType"
      ? operandType.referent
      : operandType;
  }
  emitError(
    ctx,
    {
      kind: "SemTraitBoundNotSatisfied",
      typeName: describeType(operandType),
      trait: "Neg",
    },
    tokenId,
  );
  return operandType;
}

/**
 * `!` is logical negation on `bool` and bitwise negation on an integer;
 * either way the result keeps the operand's type. Anything else has no
 * native meaning to give it.
 */
export function unaryNotResultType(
  ctx: AnalysisContext,
  operand: Semantics.Expression,
  tokenId: number,
): Semantics.Type {
  const operandType = getType(operand);
  if (
    hasCapability(operandType, "logical") ||
    hasCapability(operandType, "bitwise")
  ) {
    return operandType;
  }
  if (operandType.kind === "UnitType" && isAmbiguousUnitExpr(operand)) {
    return operandType;
  }
  const notTrait = lookupPreludeTrait(ctx, "Not");
  if (
    notTrait !== undefined &&
    resolvesViaTraitBound(ctx, operandType, notTrait)
  ) {
    recordUnaryTraitTarget(ctx, notTrait, "not", operandType, tokenId);
    return operandType.kind === "ReferenceType"
      ? operandType.referent
      : operandType;
  }
  emitError(
    ctx,
    { kind: "SemNotRequiresBoolOrInteger", found: describeType(operandType) },
    tokenId,
  );
  return { kind: "PrimitiveBooleanType" };
}

/** The `*Assign` trait method a compound-assignment operator dispatches to
 * once resolved - `jsim.ts`'s `COMPOUND_ASSIGN_METHOD_NAMES` mirrors this
 * same fixed mapping for codegen; this copy is for diagnostic text only. */
const COMPOUND_ASSIGN_METHOD_NAMES: ReadonlyMap<
  Parser.CompoundAssignOperator,
  string
> = new Map([
  ["AddAssign", "add_assign"],
  ["SubAssign", "sub_assign"],
  ["MulAssign", "mul_assign"],
  ["DivAssign", "div_assign"],
  ["RemAssign", "rem_assign"],
  ["BitAndAssign", "bitand_assign"],
  ["BitOrAssign", "bitor_assign"],
  ["BitXorAssign", "bitxor_assign"],
  ["ShlAssign", "shl_assign"],
  ["ShrAssign", "shr_assign"],
]);

function compoundAssignMethodName(op: Parser.CompoundAssignOperator): string {
  const name = COMPOUND_ASSIGN_METHOD_NAMES.get(op);
  if (name === undefined) {
    throw new Error(`ICE: no method name for compound-assign operator ${op}`);
  }
  return name;
}

/** The native capability a compound-assignment operator's left operand must
 * have to skip trait resolution entirely - mirrors `inferBinaryType`'s own
 * three-way split (arithmetic / bitwise / shift), collapsed to the two
 * capabilities `hasCapability` actually tracks (a shift amount's own
 * capability is checked independently by `inferShiftType` below). */
function compoundAssignNativeCapability(
  op: Parser.CompoundAssignOperator,
): TypeCapability {
  switch (op) {
    case "AddAssign":
    case "SubAssign":
    case "MulAssign":
    case "DivAssign":
    case "RemAssign":
      return "arithmetic";
    case "BitAndAssign":
    case "BitOrAssign":
    case "BitXorAssign":
    case "ShlAssign":
    case "ShrAssign":
      return "bitwise";
    default:
      return assertNever(
        op,
        `Unexpected compound-assign operator: ${JSON.stringify(op)}`,
      );
  }
}

/** The native-only half of `checkArithmeticOrBitwiseOperands`/
 * `finishArithmeticOrBitwiseCheck`, without the trait-resolution machinery
 * either side of it: `checkCompoundAssignNativeOperands`'s own left-operand
 * gate already guarantees the left operand has `capability`, so its own
 * check here is unreachable in practice - `traitName` (`Add`, `BitAnd`, ...,
 * the operator's own base trait, e.g. `Add` for `AddAssign` since the native
 * path validates `x += y` as `x = x + y`, never through `AddAssign` itself)
 * still names the real requirement for the *right* operand, which has no
 * such guarantee (`x: i32; x += true;` reaches this). */
function checkNativeArithmeticOrBitwiseOperands(
  ctx: AnalysisContext,
  capability: TypeCapability,
  traitName: string,
  sameTypeKind: DiagnosticKind,
  operands: BinaryOperandPair,
  tokenId: number,
): void {
  const { leftType, rightType, isLeftTypeValid, isRightTypeValid } = operands;
  if (isLeftTypeValid && !hasCapability(leftType, capability)) {
    emitError(
      ctx,
      {
        kind: "SemTraitBoundNotSatisfied",
        typeName: describeType(leftType),
        trait: traitName,
      },
      tokenId,
    );
  }
  if (isRightTypeValid && !hasCapability(rightType, capability)) {
    emitError(
      ctx,
      {
        kind: "SemTraitBoundNotSatisfied",
        typeName: describeType(rightType),
        trait: traitName,
      },
      tokenId,
    );
  }
  if (isLeftTypeValid && isRightTypeValid && !typesEqual(leftType, rightType)) {
    emitError(ctx, sameTypeKind, tokenId);
  }
}

/** The native-only half of `inferShiftType`'s own shifted-value/shift-amount
 * checks, without the trait fallback - see `checkNativeArithmeticOrBitwiseOperands`'s
 * own doc comment for why `checkCompoundAssignNativeOperands` never needs one
 * for the shifted value. The shift amount's own check is never trait-backed
 * at all (`inferShiftType`'s own doc comment), so it's unaffected. */
function checkNativeShiftOperands(
  ctx: AnalysisContext,
  traitName: string,
  operands: BinaryOperandPair,
  tokenId: number,
): void {
  const { leftType, rightType, isLeftTypeValid, isRightTypeValid } = operands;
  if (isLeftTypeValid && !hasCapability(leftType, "bitwise")) {
    emitError(
      ctx,
      {
        kind: "SemTraitBoundNotSatisfied",
        typeName: describeType(leftType),
        trait: traitName,
      },
      tokenId,
    );
  }
  if (isRightTypeValid && !hasCapability(rightType, "bitwise")) {
    emitError(ctx, { kind: "SemShiftAmountMustBeInteger" }, tokenId);
  }
}

/** The base trait each compound-assign operator's native path names when a
 * side fails (`Add` for `AddAssign`, ...) - a `ReadonlyMap` for the same
 * reason `OPERATOR_TRAIT_FALLBACKS` is one: a switch with one near-identical
 * literal per case reads as copy-paste duplication to static analysis. */
const COMPOUND_ASSIGN_BASE_TRAIT_NAMES: ReadonlyMap<
  Parser.CompoundAssignOperator,
  string
> = new Map([
  ["AddAssign", "Add"],
  ["SubAssign", "Sub"],
  ["MulAssign", "Mul"],
  ["DivAssign", "Div"],
  ["RemAssign", "Rem"],
  ["BitAndAssign", "BitAnd"],
  ["BitOrAssign", "BitOr"],
  ["BitXorAssign", "BitXor"],
  ["ShlAssign", "Shl"],
  ["ShrAssign", "Shr"],
]);

function compoundAssignBaseTraitName(
  op: Parser.CompoundAssignOperator,
): string {
  const name = COMPOUND_ASSIGN_BASE_TRAIT_NAMES.get(op);
  if (name === undefined) {
    throw new Error(
      `ICE: no base trait name for compound-assign operator ${op}`,
    );
  }
  return name;
}

/** Diagnoses a native-path compound assignment (the left operand already has
 * the capability `compoundAssignNativeCapability` requires, so no operator
 * trait is ever consulted here - unlike `x = x op y`, which always threads a
 * trait fallback through `inferArithmeticType`/`inferBitwiseType`/
 * `inferShiftType` since a plain binary operator has no such guarantee).
 * Wording and same-type/shift-independence rules still match `x = x op y`'s
 * own native path exactly. The compound assignment's own result type is
 * always `()`, so no type is returned. */
function checkCompoundAssignNativeOperands(
  ctx: AnalysisContext,
  op: Parser.CompoundAssignOperator,
  lhsType: Semantics.Type,
  rhsType: Semantics.Type,
  isLhsValid: boolean,
  isRhsValid: boolean,
  tokenId: number,
): void {
  const operands: BinaryOperandPair = {
    leftType: lhsType,
    rightType: rhsType,
    isLeftTypeValid: isLhsValid,
    isRightTypeValid: isRhsValid,
  };
  switch (op) {
    case "AddAssign":
    case "SubAssign":
    case "MulAssign":
    case "DivAssign":
    case "RemAssign":
      checkNativeArithmeticOrBitwiseOperands(
        ctx,
        "arithmetic",
        compoundAssignBaseTraitName(op),
        { kind: "SemArithmeticOperandsSameType" },
        operands,
        tokenId,
      );
      return;
    case "BitAndAssign":
    case "BitOrAssign":
    case "BitXorAssign":
      checkNativeArithmeticOrBitwiseOperands(
        ctx,
        "bitwise",
        compoundAssignBaseTraitName(op),
        { kind: "SemBitwiseOperandsSameType" },
        operands,
        tokenId,
      );
      return;
    case "ShlAssign":
    case "ShrAssign":
      checkNativeShiftOperands(
        ctx,
        compoundAssignBaseTraitName(op),
        operands,
        tokenId,
      );
      return;
    default:
      assertNever(
        op,
        `Unexpected compound-assign operator: ${JSON.stringify(op)}`,
      );
  }
}

/** `x op= y` validates like `x = x op y` for a native (numeric/bitwise)
 * left operand; otherwise it falls through to the matching `*Assign` prelude
 * trait (the operator name doubles as the trait name), the same frame-0
 * `lookupPreludeTrait` rule `==`/`-`/`!` already use so a block-local trait
 * of the same name can neither hijack nor break it. */
export function checkCompoundAssignOperands(
  ctx: AnalysisContext,
  op: Parser.CompoundAssignOperator,
  lhs: Semantics.Expression,
  rhs: Semantics.Expression,
  tokenId: number,
): void {
  const lhsType = getType(lhs);
  const rhsType = getType(rhs);
  const isLhsValid = lhsType.kind !== "UnitType" || !isAmbiguousUnitExpr(lhs);
  const isRhsValid = rhsType.kind !== "UnitType" || !isAmbiguousUnitExpr(rhs);
  if (!isLhsValid) return;

  if (hasCapability(lhsType, compoundAssignNativeCapability(op))) {
    checkCompoundAssignNativeOperands(
      ctx,
      op,
      lhsType,
      rhsType,
      isLhsValid,
      isRhsValid,
      tokenId,
    );
    return;
  }

  const traitId = lookupPreludeTrait(ctx, op);
  if (traitId !== undefined && resolvesViaTraitBound(ctx, lhsType, traitId)) {
    const lhsReferent =
      lhsType.kind === "ReferenceType" ? lhsType.referent : lhsType;
    if (isRhsValid && !typesEqual(lhsReferent, rhsType)) {
      emitError(
        ctx,
        {
          kind: "SemArgumentTypeMismatch",
          argIndex: 1,
          calleeKind: "method",
          calleeName: compoundAssignMethodName(op),
          expected: describeType(lhsReferent),
          found: describeType(rhsType),
        },
        tokenId,
      );
    }
    return;
  }

  emitError(
    ctx,
    {
      kind: "SemTraitBoundNotSatisfied",
      typeName: describeType(lhsType),
      trait: op,
    },
    tokenId,
  );
}
