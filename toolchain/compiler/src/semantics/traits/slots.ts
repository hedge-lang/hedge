import { resolveSlice1Type } from "../types/resolve.js";
import { typesEqual } from "../type-equality.js";
import { bindingOrDefault, resolveTargetArgSlotType } from "../substitute.js";
import { bareTypeName } from "../names.js";
import type {
  AnalysisContext,
  GenericBindings,
  ImplGenericParamPositions,
  ImplParamPathStep,
  RegisteredImpl,
} from "../model.js";
import type {
  DropImplEntry,
  FreeMethodTarget,
  TargetArgSlot,
} from "../facts.js";
import type { DiagnosticKind } from "../../diagnostics/index.js";
import type * as Parser from "../../parser/ast.js";
import type * as Semantics from "../ast.js";

/** The `Drop` impl applicable to a constructed value of `typeName<typeArguments>`,
 * if any - codegen's own read side of `SemanticFacts.dropImpls`, matching
 * `findRegisteredImpl`'s target-pattern matching so a generic impl's
 * `Wildcard` target still resolves for every concrete instantiation. */
export function findDropTarget(
  dropImpls: ReadonlyMap<string, readonly DropImplEntry[]>,
  typeName: string,
  typeArguments: readonly Semantics.Type[],
): FreeMethodTarget | undefined {
  return (dropImpls.get(typeName) ?? []).find((entry) =>
    requestedTraitArgumentsSatisfied(
      entry.targetTypeArguments,
      typeArguments,
      new Map(),
    ),
  )?.target;
}

/** `TargetArgSlot` with every `Wildcard.paramName` made globally unique
 * across the two impl patterns being compared, via a `side#name` key -
 * needed because the two patterns' own wildcards are independent variables
 * even when they share a literal name (`impl<T> ...` vs `impl<U> ...`, or
 * even `impl<T> ...` vs `impl<T> ...` from two unrelated impls), so a single
 * shared binding map can only track them correctly once the key itself
 * carries which side a wildcard came from - see `slotsOverlap`'s own doc
 * comment for why a single shared map (rather than one map per side) is
 * required in the first place. */
interface NominalTaggedSlot {
  readonly kind: "Nominal";
  readonly nominalKind: "StructType" | "EnumType";
  readonly name: string;
  readonly typeArguments: readonly TaggedTargetArgSlot[];
}

interface ArrayTaggedSlot {
  readonly kind: "Array";
  readonly length: number;
  readonly elementType: TaggedTargetArgSlot;
}

interface ReferenceTaggedSlot {
  readonly kind: "Reference";
  readonly mutable: boolean;
  readonly referent: TaggedTargetArgSlot;
}

type TaggedTargetArgSlot =
  | { readonly kind: "Wildcard"; readonly key: string }
  | { readonly kind: "Concrete"; readonly type: Semantics.Type }
  | NominalTaggedSlot
  | ArrayTaggedSlot
  | ReferenceTaggedSlot;

function tagTargetArgSlot(
  slot: TargetArgSlot,
  side: "a" | "b",
): TaggedTargetArgSlot {
  if (slot.kind === "Wildcard") {
    return { kind: "Wildcard", key: `${side}#${slot.paramName}` };
  }
  if (slot.kind === "Nominal") {
    return {
      kind: "Nominal",
      nominalKind: slot.nominalKind,
      name: slot.name,
      typeArguments: slot.typeArguments.map((arg) =>
        tagTargetArgSlot(arg, side),
      ),
    };
  }
  if (slot.kind === "Array") {
    return {
      kind: "Array",
      length: slot.length,
      elementType: tagTargetArgSlot(slot.elementType, side),
    };
  }
  if (slot.kind === "Reference") {
    return {
      kind: "Reference",
      mutable: slot.mutable,
      referent: tagTargetArgSlot(slot.referent, side),
    };
  }
  return slot;
}

/** Whether every position of two impl targets' own type-argument lists
 * overlaps - a mismatched length can't happen for two impls of the same
 * declared struct/enum (both instantiate the same fixed generic arity), but
 * is treated as overlapping rather than silently missing a real conflict if
 * it somehow did. `bindings` is caller-supplied (not created fresh here) so
 * `implsOverlap` can reuse one shared map across its own trait-argument and
 * target-argument checks - see that function's own doc comment for why. */
function tagAndOverlap(
  a: readonly TargetArgSlot[],
  b: readonly TargetArgSlot[],
  bindings: Map<string, TaggedTargetArgSlot>,
): boolean {
  return taggedSlotListsOverlap(
    a.map((slot) => tagTargetArgSlot(slot, "a")),
    b.map((slot) => tagTargetArgSlot(slot, "b")),
    bindings,
  );
}

function taggedSlotListsOverlap(
  a: readonly TaggedTargetArgSlot[],
  b: readonly TaggedTargetArgSlot[],
  bindings: Map<string, TaggedTargetArgSlot>,
): boolean {
  if (a.length !== b.length) return true;
  return a.every((slot, i) => {
    const other = b[i];
    return other === undefined || slotsOverlap(slot, other, bindings);
  });
}

/** Chases a wildcard's binding chain to its current end - `bindings` only
 * ever records one hop per `slotsOverlap` call, so a wildcard bound earlier
 * in the same comparison (`a#T -> b#U`) needs a fresh walk here to reach
 * `b#U`'s own binding, if any, rather than the caller re-deriving it via
 * recursion (see `slotsOverlap`'s own doc comment for why that recursion
 * used to be able to loop forever). */
function resolveTaggedSlot(
  slot: TaggedTargetArgSlot,
  bindings: ReadonlyMap<string, TaggedTargetArgSlot>,
): TaggedTargetArgSlot {
  let current = slot;
  while (current.kind === "Wildcard") {
    const next = bindings.get(current.key);
    if (next === undefined) return current;
    current = next;
  }
  return current;
}

function nominalSlotsOverlap(
  ra: NominalTaggedSlot,
  rb: NominalTaggedSlot,
  bindings: Map<string, TaggedTargetArgSlot>,
): boolean {
  return (
    ra.nominalKind === rb.nominalKind &&
    ra.name === rb.name &&
    taggedSlotListsOverlap(ra.typeArguments, rb.typeArguments, bindings)
  );
}

function arraySlotsOverlap(
  ra: ArrayTaggedSlot,
  rb: ArrayTaggedSlot,
  bindings: Map<string, TaggedTargetArgSlot>,
): boolean {
  return (
    ra.length === rb.length &&
    slotsOverlap(ra.elementType, rb.elementType, bindings)
  );
}

function referenceSlotsOverlap(
  ra: ReferenceTaggedSlot,
  rb: ReferenceTaggedSlot,
  bindings: Map<string, TaggedTargetArgSlot>,
): boolean {
  return (
    ra.mutable === rb.mutable &&
    slotsOverlap(ra.referent, rb.referent, bindings)
  );
}

/** `slotsOverlap`'s own comparison once neither side is an unresolved
 * `Wildcard` - split out, and each compound case split out again into its
 * own named function, to keep every function under the complexity cap now
 * that `Array`/`Reference` joined `Nominal`/`Concrete`. */
function nonWildcardSlotsOverlap(
  ra: TaggedTargetArgSlot,
  rb: TaggedTargetArgSlot,
  bindings: Map<string, TaggedTargetArgSlot>,
): boolean {
  if (ra.kind === "Nominal" && rb.kind === "Nominal") {
    return nominalSlotsOverlap(ra, rb, bindings);
  }
  if (ra.kind === "Array" && rb.kind === "Array") {
    return arraySlotsOverlap(ra, rb, bindings);
  }
  if (ra.kind === "Reference" && rb.kind === "Reference") {
    return referenceSlotsOverlap(ra, rb, bindings);
  }
  if (ra.kind === "Concrete" && rb.kind === "Concrete") {
    return typesEqual(ra.type, rb.type);
  }
  return false;
}

/** Whether two impl targets' own argument slots could describe the same
 * concrete instantiation - real unification against one shared `bindings`
 * map, keyed by each wildcard's already side-tagged identity (see
 * `TaggedTargetArgSlot`). A single shared map is required, not one per
 * side: once a wildcard from one side binds to a wildcard from the other
 * (`T` vs `U`), a later occurrence of *either* one must resolve through the
 * same substitution, or two patterns that both contain variables can
 * silently interpret a slot captured from the opposite side against the
 * wrong side's own bindings - unsound for a case like `Triple<T, T, i32>`
 * vs `Triple<U, str, U>`, whose equations (`T = U`, `T = str`, `i32 = U`)
 * only satisfy if `i32 == str`, which they don't.
 *
 * Both sides are resolved to their current binding-chain end *before*
 * comparing or binding anything - binding a not-yet-resolved slot directly
 * (the earlier shape of this function) could set a wildcard's own entry to
 * something that itself resolves back to that same wildcard (`Triple<T, T,
 * T>` vs `Triple<U, U, U>`: comparing the second `T`/`U` pair looks up `T`'s
 * existing binding to `U`, then binds `U` to itself), and every later
 * lookup of that key would recurse into the same self-reference forever. */
function slotsOverlap(
  a: TaggedTargetArgSlot,
  b: TaggedTargetArgSlot,
  bindings: Map<string, TaggedTargetArgSlot>,
): boolean {
  const ra = resolveTaggedSlot(a, bindings);
  const rb = resolveTaggedSlot(b, bindings);
  if (ra.kind === "Wildcard") {
    if (rb.kind === "Wildcard" && rb.key === ra.key) return true;
    bindings.set(ra.key, rb);
    return true;
  }
  if (rb.kind === "Wildcard") {
    bindings.set(rb.key, ra);
    return true;
  }
  return nonWildcardSlotsOverlap(ra, rb, bindings);
}

/** An impl's own target, as a single `TargetArgSlot` unifiable against the
 * trait-argument check's own bindings - a blanket impl's target *is* its
 * own bare generic parameter (`impl<T> Convert<T> for T`'s target is `T`
 * itself), so it's a `Wildcard` under that same parameter name; a concrete
 * impl's target is its declared struct/enum, reusing the already-classified
 * `targetTypeArguments` for its own nested slots. */
function implTargetSlot(impl: RegisteredImpl): TargetArgSlot {
  if (impl.isBlanket) {
    return { kind: "Wildcard", paramName: impl.targetTypeName };
  }
  const nominalKind = impl.resolvedTargetType.kind;
  if (nominalKind !== "StructType" && nominalKind !== "EnumType") {
    return { kind: "Concrete", type: impl.resolvedTargetType };
  }
  return {
    kind: "Nominal",
    nominalKind,
    name: impl.targetTypeName,
    typeArguments: impl.targetTypeArguments,
  };
}

/**
 * Two impls of the same trait overlap when their own trait-argument
 * patterns overlap, and (either is blanket, or they target the same base
 * type with overlapping target-argument patterns too). The trait-argument
 * check runs unconditionally, before the blanket bypass - a blanket impl's
 * own trait argument can still rule out overlap with a differently-
 * parameterized trait (`impl<T> Convert<str> for T` never conflicts with
 * `impl Convert<i32> for P`), so a blanket impl isn't a free pass past it.
 * One shared `bindings` map carries a matched generic parameter's binding
 * from the trait-argument check into the target-argument check, since both
 * patterns come from the same single impl's own generic scope
 * (`impl<T> Convert<T> for Box<T>`'s `T` means the same thing in both
 * positions) - two independently-fresh maps would let `T` resolve to a
 * different concrete type on each side without the two ever being compared.
 *
 * The blanket branch unifies each side's own target (`implTargetSlot`) into
 * that same shared map rather than returning `true` outright - a blanket
 * impl's target parameter can itself be constrained by the trait-argument
 * check just resolved (`impl<T> Convert<T> for T`'s `T` is both its trait
 * argument and its target), so `impl Convert<i32> for P` only actually
 * overlaps it when `P` is also consistent with that same binding, not
 * merely because the trait arguments matched.
 */
export function implsOverlap(a: RegisteredImpl, b: RegisteredImpl): boolean {
  const bindings = new Map<string, TaggedTargetArgSlot>();
  if (!tagAndOverlap(a.traitTypeArguments, b.traitTypeArguments, bindings)) {
    return false;
  }
  if (a.isBlanket || b.isBlanket) {
    return slotsOverlap(
      tagTargetArgSlot(implTargetSlot(a), "a"),
      tagTargetArgSlot(implTargetSlot(b), "b"),
      bindings,
    );
  }
  if (a.targetTypeName !== b.targetTypeName) return false;
  return tagAndOverlap(a.targetTypeArguments, b.targetTypeArguments, bindings);
}

export function implOverlapKind(
  traitId: string,
  incoming: RegisteredImpl,
  existing: RegisteredImpl,
): DiagnosticKind {
  const trait = bareTypeName(traitId);
  if (incoming.isBlanket && existing.isBlanket) {
    return { kind: "SemConflictingImpls", trait };
  }
  if (incoming.isBlanket || existing.isBlanket) {
    const concrete = incoming.isBlanket ? existing : incoming;
    return {
      kind: "SemConflictingImplsForType",
      trait,
      typeName: bareTypeName(concrete.targetTypeName),
    };
  }
  return {
    kind: "SemTraitAlreadyImplementedForType",
    trait,
    typeName: bareTypeName(incoming.targetTypeName),
  };
}

/** Whether an impl's own resolved trait type arguments satisfy a bound's
 * requested ones. An unparameterized request (`requested` empty - every
 * existing caller except a real `T: Trait<Args>` bound, including every
 * operator-trait dispatch built on the prelude's own `Rhs = Self`-defaulted
 * traits) matches any impl regardless of its own declared arguments -
 * operator dispatch always looks up its trait bare and separately validates
 * the found impl's own `Rhs`/`Output`, so a real (non-default) `Rhs` impl
 * must stay findable this way. Only a genuinely parameterized request does
 * per-position matching, where a mismatch is a real non-match, not (unlike
 * `implsOverlap`'s coherence use) something to conservatively treat as a
 * conflict. `bindings` is caller-supplied so `findRegisteredImpl` can reuse
 * one shared map across its own trait-argument and target-argument checks -
 * both patterns come from the same single impl's own generic scope, so a
 * shared parameter (`impl<T> Convert<T> for Box<T>`'s `T`) must resolve
 * consistently across both checks, not independently per check. */
export function requestedTraitArgumentsSatisfied(
  implSlots: readonly TargetArgSlot[],
  requested: readonly Semantics.Type[],
  bindings: Map<string, Semantics.Type>,
): boolean {
  if (requested.length === 0) return true;
  if (implSlots.length !== requested.length) return false;
  return implSlots.every((slot, i) => {
    const type = requested[i];
    return type !== undefined && slotSatisfiesType(slot, type, bindings);
  });
}

/** `slotSatisfiesType`'s own comparison once `slot` isn't a `Wildcard` -
 * split out for the same reason as `nonWildcardSlotsOverlap`. */
function nonWildcardSlotSatisfiesType(
  slot: TargetArgSlot,
  type: Semantics.Type,
  bindings: Map<string, Semantics.Type>,
): boolean {
  if (slot.kind === "Nominal") {
    return (
      type.kind === slot.nominalKind &&
      type.name === slot.name &&
      type.typeArguments.length === slot.typeArguments.length &&
      slot.typeArguments.every((s, i) => {
        const t = type.typeArguments[i];
        return t !== undefined && slotSatisfiesType(s, t, bindings);
      })
    );
  }
  if (slot.kind === "Array") {
    return (
      type.kind === "ArrayType" &&
      type.length === slot.length &&
      slotSatisfiesType(slot.elementType, type.elementType, bindings)
    );
  }
  if (slot.kind === "Reference") {
    return (
      type.kind === "ReferenceType" &&
      type.mutable === slot.mutable &&
      slotSatisfiesType(slot.referent, type.referent, bindings)
    );
  }
  return slot.kind === "Concrete" && typesEqual(slot.type, type);
}

/** Whether `type` matches `slot`'s pattern - a repeated wildcard (the same
 * impl-level generic parameter at more than one position, e.g. `Pair<T, T>`)
 * must bind to the same concrete type at every occurrence, tracked in
 * `bindings` across the whole call (threaded through nested `Nominal`
 * recursion, and across sibling calls when a caller shares one map - see
 * `requestedTraitArgumentsSatisfied`'s own doc comment). `type` is always
 * fully concrete here (a real receiver/operand), unlike `slotsOverlap`'s
 * two-pattern coherence comparison. */
export function slotSatisfiesType(
  slot: TargetArgSlot,
  type: Semantics.Type,
  bindings: Map<string, Semantics.Type>,
): boolean {
  if (slot.kind === "Wildcard") {
    const existing = bindings.get(slot.paramName);
    if (existing === undefined) {
      bindings.set(slot.paramName, type);
      return true;
    }
    return typesEqual(existing, type);
  }
  return nonWildcardSlotSatisfiesType(slot, type, bindings);
}

/** `resolveSlice1Type` resolves an unbound impl-level generic parameter to
 * its own abstract `NamedType`, wherever it appears - including nested
 * inside a further struct/enum instantiation - so recognizing that shape is
 * enough to recurse correctly without a separate parser-level walk. */
export function classifyTargetArgSlot(
  resolvedType: Semantics.Type,
  implGenericNames: ReadonlySet<string>,
): TargetArgSlot {
  if (
    resolvedType.kind === "NamedType" &&
    resolvedType.path.segments.length === 1
  ) {
    const name = resolvedType.path.segments[0];
    if (name !== undefined && implGenericNames.has(name)) {
      return { kind: "Wildcard", paramName: name };
    }
  }
  if (resolvedType.kind === "StructType" || resolvedType.kind === "EnumType") {
    return {
      kind: "Nominal",
      nominalKind: resolvedType.kind,
      name: resolvedType.name,
      typeArguments: resolvedType.typeArguments.map((arg) =>
        classifyTargetArgSlot(arg, implGenericNames),
      ),
    };
  }
  if (resolvedType.kind === "ArrayType") {
    return {
      kind: "Array",
      length: resolvedType.length,
      elementType: classifyTargetArgSlot(
        resolvedType.elementType,
        implGenericNames,
      ),
    };
  }
  if (resolvedType.kind === "ReferenceType") {
    return {
      kind: "Reference",
      mutable: resolvedType.mutable,
      referent: classifyTargetArgSlot(resolvedType.referent, implGenericNames),
    };
  }
  return { kind: "Concrete", type: resolvedType };
}

/** The shared resolver behind both `resolveTargetTypeArguments` (an impl's
 * own `Pair<...>` target) and an impl's `TraitRef<...>` - either one's raw
 * argument list, resolved into `TargetArgSlot`s under the impl's own
 * generic-param scope (must be called with that scope already pushed). */
export function resolveTypeArgumentSlots(
  ctx: AnalysisContext,
  typeArguments: readonly Parser.Type[],
  implGenericNames: ReadonlySet<string>,
): readonly TargetArgSlot[] {
  return typeArguments.map((arg) =>
    classifyTargetArgSlot(
      resolveSlice1Type(ctx, arg, arg.tokenId),
      implGenericNames,
    ),
  );
}

export function resolveTargetTypeArguments(
  ctx: AnalysisContext,
  targetType: Parser.Type,
  implGenericNames: ReadonlySet<string>,
): readonly TargetArgSlot[] {
  if (targetType.kind !== "NamedType") return [];
  return resolveTypeArgumentSlots(
    ctx,
    targetType.typeArguments,
    implGenericNames,
  );
}

/** Fills in any trailing trait generic parameter(s) an impl's own trait
 * reference omits (`impl Thing for P` against `trait Thing<T = i32>`) with
 * the trait's own declared default, classified back into a `TargetArgSlot`
 * under this impl's own generic names - the `TargetArgSlot` analog of
 * `materializeTrailingGenericDefaults`, needed so `requestedTraitArgumentsSatisfied`
 * sees the same argument-count identity for `impl Thing for P` as it would
 * for an explicit `impl Thing<i32> for P`, instead of rejecting a real
 * `Thing<i32>` bound against this impl (or, symmetrically, letting an
 * unparameterized `Thing` request wrongly match a *different* impl's
 * explicit `Thing<str>`) on an argument-count mismatch that the default
 * alone resolves. */
export function materializeTraitTypeArgumentSlots(
  ctx: AnalysisContext,
  traitId: string,
  suppliedSlots: readonly TargetArgSlot[],
  implGenericNames: ReadonlySet<string>,
  tokenId: number,
): readonly TargetArgSlot[] {
  const trait = ctx.traitRegistry.get(traitId);
  if (
    trait === undefined ||
    suppliedSlots.length >= trait.genericParams.length
  ) {
    return suppliedSlots;
  }
  const bindings: GenericBindings = new Map();
  for (const [i, name] of trait.genericParams
    .slice(0, suppliedSlots.length)
    .entries()) {
    const slot = suppliedSlots[i];
    if (slot !== undefined) {
      bindings.set(name, {
        type: resolveTargetArgSlotType(slot, new Map(), tokenId),
        tokenId,
      });
    }
  }
  const result: TargetArgSlot[] = [...suppliedSlots];
  for (const name of trait.genericParams.slice(suppliedSlots.length)) {
    const binding = bindingOrDefault(
      name,
      trait.genericParamDefaults,
      bindings,
      tokenId,
    );
    if (binding === undefined) break;
    result.push(classifyTargetArgSlot(binding.type, implGenericNames));
  }
  return result;
}

/** Maps each of the impl's own declared generic parameter names to its
 * access path within the impl's own *target* type (`impl<A, B> Pair<B, A>`
 * maps `A -> [Arg 1]`, `B -> [Arg 0]`; `impl<T> Outer<Wrapper<T>>` maps
 * `T -> [Arg 0, Arg 0]`; `impl<T> Outer<[T; 1]>` maps `T -> [Arg 0,
 * ArrayElement]`) - the path a receiver's own concrete type-argument tree
 * carries that parameter's binding at, which is not necessarily the
 * parameter's own declaration order or nesting depth. Mirrors the
 * wildcard-position detection `resolveTypeArgumentSlots` already does for
 * coherence, reading positions instead of building `TargetArgSlot`s. */
export function implGenericParamTargetPositions(
  implGenericNames: ReadonlySet<string>,
  targetType: Parser.Type,
): ImplGenericParamPositions {
  const positions = new Map<string, readonly ImplParamPathStep[]>();
  if (targetType.kind !== "NamedType") return positions;
  collectImplGenericParamPositions(
    implGenericNames,
    targetType.typeArguments,
    [],
    positions,
  );
  return positions;
}

function collectImplGenericParamPositions(
  implGenericNames: ReadonlySet<string>,
  typeArguments: readonly Parser.Type[],
  prefix: readonly ImplParamPathStep[],
  positions: Map<string, readonly ImplParamPathStep[]>,
): void {
  typeArguments.forEach((arg, index) => {
    recordImplGenericParamPosition(
      implGenericNames,
      arg,
      [...prefix, { kind: "Arg", index }],
      positions,
    );
  });
}

function recordImplGenericParamPosition(
  implGenericNames: ReadonlySet<string>,
  arg: Parser.Type,
  path: readonly ImplParamPathStep[],
  positions: Map<string, readonly ImplParamPathStep[]>,
): void {
  if (arg.kind === "NamedType") {
    if (arg.path.segments.length === 1 && arg.typeArguments.length === 0) {
      const name = arg.path.segments[0];
      if (name !== undefined && implGenericNames.has(name)) {
        positions.set(name, path);
      }
      return;
    }
    collectImplGenericParamPositions(
      implGenericNames,
      arg.typeArguments,
      path,
      positions,
    );
    return;
  }
  if (arg.kind === "ArrayType") {
    recordImplGenericParamPosition(
      implGenericNames,
      arg.elementType,
      [...path, { kind: "ArrayElement" }],
      positions,
    );
    return;
  }
  if (arg.kind === "ReferenceType") {
    recordImplGenericParamPosition(
      implGenericNames,
      arg.referent,
      [...path, { kind: "Reference" }],
      positions,
    );
  }
}
