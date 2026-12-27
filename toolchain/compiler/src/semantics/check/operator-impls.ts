import { typesEqual } from "../type-equality.js";
import { bareTypeName, describeType, isPrimitiveType } from "../names.js";
import type { AnalysisContext } from "../model.js";
import { emitError, lookupPreludeTrait } from "../context.js";
import { type Option, isSome } from "../../option.js";
import { isPreludeToken } from "../../lexer/synthetic-span.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

/** The ten binary arithmetic/bitwise/shift traits, each declared
 * `<Rhs = Self>` - the only prelude traits an impl's own trait ref can
 * carry a (currently unsupported) type argument for. */
const BINARY_OPERATOR_TRAIT_NAMES: ReadonlySet<string> = new Set([
  "Add",
  "Sub",
  "Mul",
  "Div",
  "Rem",
  "BitAnd",
  "BitOr",
  "BitXor",
  "Shl",
  "Shr",
]);

/** Every prelude trait whose result type `analyzer.ts` assumes is `Self`
 * (the homogeneous case: unary `Neg`/`Not`, plus `BINARY_OPERATOR_TRAIT_NAMES`)
 * - an impl declaring a different `Output` for any of these would silently
 * mistype the result rather than reflect what the impl body actually
 * returns, since nothing resolves a heterogeneous `Output` at the call
 * site. `*Assign` traits are excluded - they declare no `Output` at all. */
const HOMOGENEOUS_OPERATOR_TRAIT_NAMES: ReadonlySet<string> = new Set([
  "Neg",
  "Not",
  ...BINARY_OPERATOR_TRAIT_NAMES,
]);

/** The ten compound-assignment traits, each declared `<Rhs = Self>` like
 * their binary counterparts - the same non-default-`Rhs` gap applies here,
 * since `buildImplDecl` drops a trait ref's type arguments regardless of
 * which trait it names. */
const ASSIGN_OPERATOR_TRAIT_NAMES: ReadonlySet<string> = new Set([
  "AddAssign",
  "SubAssign",
  "MulAssign",
  "DivAssign",
  "RemAssign",
  "BitAndAssign",
  "BitOrAssign",
  "BitXorAssign",
  "ShlAssign",
  "ShrAssign",
]);

/** Every prelude trait whose impl-site `Rhs` type argument
 * `checkOperatorImplHasNoRhsArgument` rejects - both operator families
 * declare `<Rhs = Self>`, and neither has impl-site substitution for it
 * yet. */
const RHS_CHECKED_OPERATOR_TRAIT_NAMES: ReadonlySet<string> = new Set([
  ...BINARY_OPERATOR_TRAIT_NAMES,
  ...ASSIGN_OPERATOR_TRAIT_NAMES,
]);

/** Whether `traitId` is the prelude's own registration of a trait in
 * `names` - a bare-name pre-filter against the `Set` first, so an impl of
 * an unrelated trait (`Clone`, `PartialEq`, a block-local trait sharing
 * one of these names, ...) costs no `lookupPreludeTrait` call at all, and
 * a plausible name match still costs at most one, confirming scoped
 * identity rather than trusting the name alone. */
function isTraitInSet(
  ctx: AnalysisContext,
  traitId: string,
  names: ReadonlySet<string>,
): boolean {
  const bareName = bareTypeName(traitId);
  if (!names.has(bareName)) return false;
  return traitId === lookupPreludeTrait(ctx, bareName);
}

function isHomogeneousOperatorTrait(
  ctx: AnalysisContext,
  traitId: string,
): boolean {
  return isTraitInSet(ctx, traitId, HOMOGENEOUS_OPERATOR_TRAIT_NAMES);
}

/** An impl's own trait ref carrying an explicit type argument
 * (`impl Add<bool> for V`, `impl AddAssign<bool> for V`) is silently
 * dropped by `buildImplDecl` today, so it resolves identically to the
 * homogeneous `impl Add for V` - letting `V + V` (or `a += b`) dispatch
 * through a method whose `rhs` doesn't match. There's no mechanism yet to
 * substitute a trait's own generic default at an impl site, so any
 * explicit type argument here is rejected outright, not just a non-`Self`
 * one - there's nothing to validate it against. */
export function checkOperatorImplHasNoRhsArgument(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitName: Option<string>,
): void {
  if (
    !isSome(item.traitRef) ||
    item.traitRef.value.typeArguments.length === 0
  ) {
    return;
  }
  if (
    !isSome(traitName) ||
    !isTraitInSet(ctx, traitName.value, RHS_CHECKED_OPERATOR_TRAIT_NAMES)
  ) {
    return;
  }
  emitError(
    ctx,
    {
      kind: "SemOperatorRhsMustBeSelf",
      trait: bareTypeName(traitName.value),
    },
    item.traitRef.value.tokenId,
  );
}

/** `unaryNegResultType`/`unaryNotResultType`/`inferArithmeticType`/
 * `inferBitwiseType`/`inferShiftType` always type the trait-dispatched
 * result as the operand's own type (the homogeneous case). Reject a
 * declared `Output` that disagrees here, where a real `Self` resolves to
 * the impl's own concrete target (unlike the eager coherence pre-pass,
 * where `Self` is still an unresolved placeholder). */
export function checkOperatorOutputIsSelf(
  ctx: AnalysisContext,
  traitName: Option<string>,
  targetType: Semantics.Type,
  outputType: Semantics.Type,
  tokenId: number,
): void {
  if (!isSome(traitName)) return;
  const isOperatorTrait = isHomogeneousOperatorTrait(ctx, traitName.value);
  if (!isOperatorTrait || typesEqual(outputType, targetType)) return;
  emitError(
    ctx,
    {
      kind: "SemOperatorOutputMustBeSelf",
      trait: bareTypeName(traitName.value),
    },
    tokenId,
  );
}

/** Only the prelude may add inherent methods to a primitive: user code
 * extending `i32` would be a program-wide change to a std type, which the
 * orphan rule forbids once modules exist. A trait impl on a primitive stays
 * legal (the trait is the user's own). */
export function checkNoInherentImplOnPrimitive(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  shallow: Semantics.ImplDecl,
  targetType: Semantics.Type,
): void {
  if (
    isSome(shallow.traitRef) ||
    !isPrimitiveType(targetType) ||
    isPreludeToken(ctx.tokens, item.tokenId)
  ) {
    return;
  }
  emitError(
    ctx,
    { kind: "SemInherentImplOnPrimitive", typeName: describeType(targetType) },
    item.type.tokenId,
  );
}
