import type { Option } from "../option.js";
import type * as Semantics from "./ast.js";

/** A call to a `#[monomorphize]` generic function whose every type argument
 * is ground: `calleeTokenId` is the callee signature's `tokenId`, and
 * `typeKey` is an identifier-safe encoding of the instantiation that keeps
 * each nominal type's declaration identity, so it is the dedupe key;
 * `nameSuffix` is the readable encoding used only to name the copy. */
export interface Specialization {
  readonly calleeTokenId: number;
  readonly typeKey: string;
  readonly nameSuffix: string;
}

/** One hidden witness parameter of a generic function: `_witness_T_Draw` for
 * a `T: Draw` bound. */
export interface WitnessParam {
  readonly name: string;
  readonly paramName: string;
  readonly traitName: string;
}

/** Which free function a `FreeMethodTarget` names: `concrete` -
 * `<typeName>$<methodName>` (inherent) / `<typeName>$<traitName>$<methodName>`
 * (trait impl), keyed by `typeId`; `default` - `<traitName>$<methodName>$default`,
 * one per trait, for a trait default body no concrete/blanket impl overrides;
 * `blanket` - `<traitName>$<methodName>$blanket`, one per trait (coherence
 * guarantees at most one blanket impl per trait), for a method a blanket
 * impl provides directly. */
type MethodEmitKind = "concrete" | "default" | "blanket";

/**
 * How a resolved method call (or trait-dispatched `==`) lowers.
 *
 * `free` - a call on a concrete type, to an emitted free function - see
 * `MethodEmitKind`. `typeId` is a concrete `StructType`/`EnumType` identity
 * for `emitKind: "concrete"`, or the *receiver's own* concrete identity for
 * a call-site `"default"` target (paired with `traitName` to look up the
 * hoisted `(type, trait)` witness object `defaultBodyWitnessArg` passes) -
 * neither is what disambiguates the free function's own reserved name,
 * which is `scopeId`'s job (see below). `witness`/`blanket`'s own `typeId`
 * is otherwise unused past display.
 *
 * `scopeId` is the identity `methodKey` actually keys the name-reservation
 * map on: a `StructType`/`EnumType`'s own scoped identity for `concrete`
 * (distinct per declaration even when two types share `typeName`), or the
 * *declaring trait's own* scoped `traitRegistry` key
 * for `default`/`blanket` - two block-local traits sharing a bare name (each
 * with their own blanket impl, say) must not collide on `methodKey`, even
 * though their readable names and `traitName` display text both do.
 *
 * `witness` - a call inside a generic body, dispatched through the witness
 * parameter `witnessName` (`_witness_T_Draw`, or `_witness_Self_Foo` in a
 * trait default body).
 */
export interface FreeMethodTarget {
  readonly kind: "free";
  /** The witness a `default` call passes. */
  readonly witness: Option<WitnessRef>;
  readonly scopeId: string;
  readonly typeName: string;
  readonly traitName: Option<string>;
  readonly methodName: string;
  readonly emitKind: MethodEmitKind;
}

/** One position in an impl target's own type-argument list, for overlap
 * checking - `Wildcard` when the position is filled by the impl's own
 * declared generic parameter (`impl<T> Draw for Pair<T>`, which covers
 * every instantiation of `Pair` and so conflicts with any other impl of the
 * same trait for `Pair`, concrete or wildcard alike), `Nominal` when it's a
 * struct/enum instantiation whose own type arguments recurse into this same
 * representation (`impl<T> Draw for Pair<Wrapper<T>>` - the `T` nested
 * inside `Wrapper<T>` is itself a `Wildcard` slot, so it's recognized as
 * overlapping `Pair<Wrapper<i32>>` structurally, not misclassified as one
 * opaque concrete type), `Concrete` when it's any other fully resolved type
 * (`impl Draw for Pair<i32>`, which conflicts only with an identical
 * concrete type in the same position). */
export type TargetArgSlot =
  | { readonly kind: "Wildcard"; readonly paramName: string }
  | { readonly kind: "Concrete"; readonly type: Semantics.Type }
  | {
      readonly kind: "Nominal";
      readonly nominalKind: "StructType" | "EnumType";
      readonly name: string;
      readonly typeArguments: readonly TargetArgSlot[];
    }
  | {
      readonly kind: "Array";
      readonly length: number;
      readonly elementType: TargetArgSlot;
    }
  | {
      readonly kind: "Reference";
      readonly mutable: boolean;
      readonly referent: TargetArgSlot;
    };

/** One `Drop` impl bucketed under its target's bare type name
 * (`SemanticFacts.dropImpls`) - `targetTypeArguments` is the impl's own
 * declared target-argument pattern (concrete or an impl-level `Wildcard`,
 * same shape coherence already uses for overlap checking), so a generic
 * impl covering every instantiation (`impl<T> Drop for Pair<T>`) and a
 * concrete one covering a single instantiation (`impl Drop for Pair<i32>`)
 * can coexist in the same bucket and `findDropTarget` can tell which one a
 * given constructed value's own type arguments actually match. */
export interface DropImplEntry {
  readonly targetTypeArguments: readonly TargetArgSlot[];
  readonly target: FreeMethodTarget;
}

interface WitnessMethodTarget {
  readonly kind: "witness";
  readonly witnessName: string;
  readonly methodName: string;
}

/** A call on a `dyn Trait` receiver: dispatched through the receiver's own
 * `.witness` field against its `.value`. `returnsSelf` re-wraps the result as
 * a fresh `dyn` box reusing that witness. */
interface DynMethodTarget {
  readonly kind: "dyn";
  readonly methodName: string;
  readonly returnsSelf: boolean;
}

export type DowncastForm = "ref" | "mut" | "owned";

/** `d.downcast_ref::<T>()` / `downcast_mut` / `downcast` on a `dyn Trait`
 * receiver: matches when the receiver witness's concrete type is
 * `targetTypeId`. */
interface DowncastMethodTarget {
  readonly kind: "downcast";
  readonly traitId: string;
  readonly targetTypeId: string;
  readonly form: DowncastForm;
}

export type MethodTarget =
  | FreeMethodTarget
  | WitnessMethodTarget
  | DynMethodTarget
  | DowncastMethodTarget;

/** One trait method a witness carries, flattened across the trait's
 * supertrait chain. `definingTrait` is the bare name of the trait that
 * actually declares the method (so codegen names its free function
 * `<Type>$<definingTrait>$<name>` / `<definingTrait>$<name>$default`);
 * `source` is whether the relevant impl provides it or it falls back to a
 * default body. */
export interface WitnessMethod {
  readonly name: string;
  readonly source: "impl" | "default";
  readonly definingTrait: string;
  /** `definingTrait`'s own scoped `traitRegistry` key - what codegen's
   * `methodKey` actually disambiguates on, since two shadowed traits can
   * share a bare `definingTrait` name. */
  readonly definingTraitId: string;
  /** `some(...)` only when `source === "impl"` and the impl providing this
   * specific method is itself blanket - the concrete type's own witness for
   * each of that impl's own bounds, in declaration order. Determined per
   * method (not inferred from whatever the enclosing witness happens to be),
   * since one witness can flatten methods from more than one impl of more
   * than one trait in its supertrait chain, and those impls need not agree
   * on blanket-ness - a method a *concrete* impl provides has no bound
   * witnesses to thread even when a *sibling* method in the same flattened
   * witness comes from a genuinely blanket impl elsewhere in the chain. */
  readonly blanketBoundWitnesses: Option<readonly WitnessRef[]>;
  /** `some(...)` under the exact same condition as `blanketBoundWitnesses`
   * - the providing blanket impl's own trait arguments folded into
   * `definingTraitId`, so two legal blanket impls of different
   * instantiations of the same trait (`impl<T> Tag<i32> for T` /
   * `impl<T> Tag<str> for T`) get distinct free-function identities instead
   * of colliding on the bare trait name. Kept separate from
   * `definingTraitId` itself rather than widening that field in place,
   * since a default-method body's own free-function identity is the
   * trait's alone and has no per-impl instantiation to fold in. */
  readonly blanketImplScopeId: Option<string>;
  /** `some(...)` only when `source === "impl"` and the impl providing this
   * specific method is a *concrete* (non-blanket) one - that impl's own
   * `typeId#traitId` scope, matching `recordImplMethodTarget`'s emission-side
   * key for it. A flattened supertrait method's providing impl need not be
   * the same impl - or even the same declared target pattern - as whatever
   * impl satisfies the enclosing witness's own top-level trait, so codegen
   * can't derive this from the enclosing witness alone. */
  readonly concreteImplScopeId: Option<string>;
  /** The concrete receiver's own witness for each of a *concrete, generic*
   * impl's own bounds (`impl<T: Marker> Show for Wrapper<T>`'s `T: Marker`),
   * mirroring `blanketBoundWitnesses` for the non-blanket case - the free
   * function this method resolves to still gets the same trailing
   * `_witness_<param>_<bound>` parameters `recordWitnessParams` gives any
   * other impl-level bound, so a witness-object slot dispatching to it needs
   * these threaded through as extra closure arguments too, not just a
   * concrete blanket-provided one. `none()` for an impl with no generic
   * parameters of its own, so an ordinary non-generic impl's method keeps
   * its simpler direct slot. */
  readonly concreteBoundWitnesses: Option<readonly WitnessRef[]>;
  /** How many trailing witness arguments a call to this method passes for
   * its *own* declared generic bounds (one per `(param, bound trait)` pair,
   * matching `recordWitnessParams`'s own count for the identical merged
   * scope) - a witness-object closure slot needs this to correctly insert
   * its own fixed extra witness(es) *before* these rather than after, since
   * the free function's own declared parameter order is fixed-extra-first. */
  readonly ownWitnessParamCount: number;
}

/**
 * How one generic call site's declared bound resolved. `Impl` names the
 * registered *concrete* impl that satisfies it, plus its own method list -
 * `Composed` is the parallel case for a *blanket* impl, see its own doc
 * comment. `Forwarded` covers a still-abstract argument (the enclosing
 * declaration's own generic parameter) - there is no impl to reference yet,
 * since the concrete type isn't known until whatever calls the enclosing
 * function supplies it; codegen forwards the enclosing function's own
 * received witness for `paramName` instead of resolving a new one.
 * `Primitive` covers a primitive argument satisfying `PartialEq`/`Eq`, which
 * has no impl - codegen synthesizes the witness.
 */
export type WitnessRef =
  | {
      readonly kind: "Impl";
      readonly traitName: string;
      /** `traitName`'s own scoped `traitRegistry` key - what codegen's
       * hoisted-witness lookup key actually disambiguates on, since two
       * shadowed traits can share a bare `traitName` (two block-local
       * traits named the same, each concretely impl'd for the same
       * concrete type, would otherwise collapse onto one hoisted const). */
      readonly traitId: string;
      /** Bare readable type name (`Point`). */
      readonly typeName: string;
      /** Scope-qualified type identity, matching `FreeMethodTarget.typeId` -
       * so codegen resolves the same collision-safe free-function names the
       * impl's own methods emitted under. */
      readonly typeId: string;
      readonly implTokenId: number;
      readonly methods: readonly WitnessMethod[];
    }
  | {
      readonly kind: "Composed";
      readonly traitName: string;
      /** Same role as `Impl.traitId` - see its own doc comment. */
      readonly traitId: string;
      /** Bare readable type name (`Point`) - the *concrete* type the witness
       * is for, not the blanket impl's own abstract parameter. */
      readonly typeName: string;
      readonly typeId: string;
      readonly implTokenId: number;
      readonly methods: readonly WitnessMethod[];
      /** The concrete type's own witness for each of the blanket impl's own
       * bounds (`impl<T: A + B> Trait for T` needs both, in declaration
       * order) - recursively another `Composed` when a bound is itself only
       * blanket-satisfied. */
      readonly boundWitnesses: readonly WitnessRef[];
    }
  | {
      readonly kind: "Forwarded";
      readonly traitName: string;
      readonly paramName: string;
      readonly typeArguments: readonly Semantics.Type[];
    }
  | {
      readonly kind: "Primitive";
      readonly traitName: string;
    };

/** A recorded unsize coercion of a concrete value to `dyn Trait`: the
 * resolved impl witness, plus the pre-coercion concrete type (the coerced
 * node's own `.type` is rewritten to the `dyn` target). */
export interface UnsizeCoercion {
  readonly witness: WitnessRef;
  readonly sourceType: Semantics.Type;
}

/** A field its struct's disposer releases. An `abstract` one is of a generic
 * type, so it may hold a value with no disposer. */
export interface DisposableField {
  readonly name: string;
  readonly abstract: boolean;
}

/**
 * Everything analysis resolves that the AST does not carry, for lowering to
 * read. Adding a table here fails to compile until {@link FactTables} and
 * {@link emptyFacts} have it too, and no other file needs to change.
 */
export interface SemanticFacts {
  /** Each use of a local binding, keyed by the use's own `tokenId`, to the
   * `tokenId` of the identifier that declared it. */
  readonly bindings: ReadonlyMap<number, number>;
  /** The `tokenId` of each use of a `static`, which is rewritten to a call and
   * would otherwise pass for a call to a function or a constructor. */
  readonly staticReads: ReadonlySet<number>;
  /** The name `tokenId` of each function or method that analysis reported an
   * error in, not counting errors in a function nested inside it. */
  readonly failedFunctions: ReadonlySet<number>;
  /** Each call that should lower to a specialized copy of its callee, keyed
   * by the call's own `tokenId`. A call with any non-ground type argument
   * (an enclosing generic parameter, `dyn Trait`) carries no entry. */
  readonly specializations: ReadonlyMap<number, Specialization>;
  /** Every resolved trait bound at every generic call site, keyed by the
   * call's own `tokenId` - one entry per declared generic parameter's bound
   * that resolved, in the same order the callee declares them, for codegen
   * to turn into a hidden witness argument later. A call with unresolved
   * bounds carries no entry (analysis already reported the diagnostic). */
  readonly witnesses: ReadonlyMap<number, readonly WitnessRef[]>;
  /** Where codegen finds the free function backing a resolved method call
   * (keyed by the method-name token) and a trait-dispatched `==`/`!=` (keyed
   * by the operator token). Absent when the call/operator did not resolve
   * through a concrete impl. */
  readonly methodTargets: ReadonlyMap<number, MethodTarget>;
  /** The same `MethodTarget` for each impl-provided method that should emit
   * as a free function, keyed by its own body `tokenId`. Produced here (not
   * re-derived in codegen) so an emission and its call sites always agree,
   * shadowed local types included. */
  readonly implMethodTargets: ReadonlyMap<number, FreeMethodTarget>;
  /** The hidden witness parameters a generic function body carries, keyed by
   * the function body's `tokenId`, one per resolved trait bound in
   * `(param-declaration, bound)` order - the shape codegen appends after the
   * real parameters. Absent for a function with no bounded type parameter. */
  readonly witnessParams: ReadonlyMap<number, readonly WitnessParam[]>;
  /** Witness objects codegen must still hoist even though no generic *call*
   * site referenced them - a concrete receiver calling a trait default
   * method needs the `(type, trait)` witness passed to `Trait$m$default`. */
  readonly extraWitnesses: readonly WitnessRef[];
  /** Each expression that is unsize-coerced to `dyn Trait` in the position it
   * fills, keyed by the expression's own `tokenId`. Codegen wraps the
   * expression as `{ value, witness }` using `witness`, and restores
   * `sourceType` on the wrapped node (its own `.type` was rewritten to the
   * `dyn` target here) so struct/enum lowering still sees the concrete type. */
  readonly unsizeCoercions: ReadonlyMap<number, UnsizeCoercion>;
  /** Structs with a `Drop` impl, bucketed by their target's bare type name
   * (so both a generic impl and one or more concrete instantiation impls
   * for the same struct share a bucket) - see `findDropTarget` for how
   * codegen picks the entry matching a given constructed value's own type
   * arguments, called from the type's `[Symbol.dispose]` before releasing
   * the fields. */
  readonly dropImpls: ReadonlyMap<string, readonly DropImplEntry[]>;
  /** Scoped trait key -> the witness field holding the concrete type's tag,
   * for each trait some `downcast*` call targets: only those traits'
   * witnesses are tagged. */
  readonly downcastTagFields: ReadonlyMap<string, string>;
  /** Witnesses resolved for a concrete-receiver method call's own bounded
   * generic parameters (the method's own `<U: Trait>`), keyed by the
   * method-name token (same convention as `methodTargets`), one entry per
   * satisfied bound in declared-parameter order. Codegen passes these as
   * trailing arguments alongside the call, mirroring an ordinary generic
   * function call's `witnesses`. */
  readonly methodCallWitnesses: ReadonlyMap<number, readonly WitnessRef[]>;
  /** Witnesses resolved for a generic `Drop` impl's own bound(s) (`impl<T:
   * Marker> Drop for Wrapper<T>`'s `T: Marker`), keyed by the disposed
   * value's own construction-expression tokenId - `drop` has no explicit
   * call site in user source for `methodCallWitnesses` to key against, so
   * this resolves once, at construction time, from the constructed value's
   * own concrete type arguments. Codegen passes these as trailing arguments
   * to the matched drop free function, alongside the self-cell. */
  readonly dropWitnesses: ReadonlyMap<number, readonly WitnessRef[]>;
  /** Construction-expression tokenIds whose only matching `Drop` impl's own
   * bound is not satisfied by the constructed value (`Wrapper<Plain>`
   * against `impl<T: Marker> Drop for Wrapper<T>`) - that impl simply
   * doesn't apply here, so codegen falls back to the ordinary no-op/
   * field-only disposer instead of attaching a call missing its required
   * witness argument. */
  readonly dropBoundsUnsatisfied: ReadonlySet<number>;
  /** The fields the result of each struct update releases, in declaration
   * order, keyed by the literal's own `tokenId`. */
  readonly updateReleases: ReadonlyMap<number, readonly DisposableField[]>;
  /** Each function named through a module path, keyed by the path's own
   * `tokenId`. Lowering must reach the module's function even where a nested
   * one takes its name. */
  readonly moduleUses: ReadonlyMap<number, string>;
  /** The names of the functions declared inside a block. */
  readonly nestedFunctionNames: ReadonlySet<string>;
}

/** {@link SemanticFacts} while analysis is still filling it in. */
export interface FactTables {
  readonly bindings: Map<number, number>;
  readonly staticReads: Set<number>;
  readonly failedFunctions: Set<number>;
  readonly specializations: Map<number, Specialization>;
  readonly witnesses: Map<number, WitnessRef[]>;
  readonly methodTargets: Map<number, MethodTarget>;
  readonly implMethodTargets: Map<number, FreeMethodTarget>;
  readonly witnessParams: Map<number, readonly WitnessParam[]>;
  readonly extraWitnesses: WitnessRef[];
  readonly unsizeCoercions: Map<number, UnsizeCoercion>;
  readonly dropImpls: Map<string, DropImplEntry[]>;
  readonly downcastTagFields: Map<string, string>;
  readonly methodCallWitnesses: Map<number, readonly WitnessRef[]>;
  readonly dropWitnesses: Map<number, readonly WitnessRef[]>;
  readonly dropBoundsUnsatisfied: Set<number>;
  readonly updateReleases: Map<number, readonly DisposableField[]>;
  readonly moduleUses: Map<number, string>;
  readonly nestedFunctionNames: Set<string>;
}

export function emptyFacts(): FactTables {
  return {
    bindings: new Map(),
    staticReads: new Set(),
    failedFunctions: new Set(),
    specializations: new Map(),
    witnesses: new Map(),
    methodTargets: new Map(),
    implMethodTargets: new Map(),
    witnessParams: new Map(),
    extraWitnesses: [],
    unsizeCoercions: new Map(),
    dropImpls: new Map(),
    downcastTagFields: new Map(),
    methodCallWitnesses: new Map(),
    dropWitnesses: new Map(),
    dropBoundsUnsatisfied: new Set(),
    updateReleases: new Map(),
    moduleUses: new Map(),
    nestedFunctionNames: new Set(),
  };
}

/** Tables that start with what `facts` holds and are filled in apart from it. */
export function copyFacts(facts: FactTables): FactTables {
  return {
    bindings: new Map(facts.bindings),
    staticReads: new Set(facts.staticReads),
    failedFunctions: new Set(facts.failedFunctions),
    specializations: new Map(facts.specializations),
    witnesses: new Map(facts.witnesses),
    methodTargets: new Map(facts.methodTargets),
    implMethodTargets: new Map(facts.implMethodTargets),
    witnessParams: new Map(facts.witnessParams),
    extraWitnesses: [...facts.extraWitnesses],
    unsizeCoercions: new Map(facts.unsizeCoercions),
    dropImpls: new Map(
      [...facts.dropImpls].map(([name, entries]) => [name, [...entries]]),
    ),
    downcastTagFields: new Map(facts.downcastTagFields),
    methodCallWitnesses: new Map(facts.methodCallWitnesses),
    dropWitnesses: new Map(facts.dropWitnesses),
    dropBoundsUnsatisfied: new Set(facts.dropBoundsUnsatisfied),
    updateReleases: new Map(facts.updateReleases),
    moduleUses: new Map(facts.moduleUses),
    nestedFunctionNames: new Set(facts.nestedFunctionNames),
  };
}
