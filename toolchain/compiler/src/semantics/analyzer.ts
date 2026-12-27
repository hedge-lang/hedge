import { isPreludeToken } from "../lexer/synthetic-span.js";
import { assert, assertNever } from "../assert.js";
import {
  errorDiagnostic,
  warningDiagnostic,
  type Diagnostic,
  type DiagnosticKind,
  type RelatedLabelKind,
  type RelatedSpan,
} from "../diagnostics/index.js";
import type { IntSuffix, Token } from "../lexer/token.js";
import type { Span } from "../span.js";
import {
  isNone,
  isSome,
  mapSome,
  none,
  some,
  type Option,
  unwrapSomeOr,
} from "../option.js";
import type * as Parser from "../parser/ast.js";
import { childExpressions } from "../parser/walk.js";
import type * as Semantics from "./ast.js";
import {
  foldConstExpression,
  intLiteralValue,
  type ConstFoldOutcome,
  type FoldWidth,
} from "./const-eval.js";
import {
  hasCapability,
  primitiveImplementsEq,
  primitiveImplementsOrd,
  type TypeCapability,
} from "./type-capabilities.js";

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

export interface AnalysisResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly program: Semantics.Program;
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
  /** Whether a `Drop` impl applies to a struct type, bounds included. */
  readonly dropImplApplies: (type: Semantics.StructType) => boolean;
}

/** One hidden witness parameter of a generic function: `_witness_T_Draw` for
 * a `T: Draw` bound. */
export interface WitnessParam {
  readonly name: string;
  readonly paramName: string;
  readonly traitName: string;
}

/** An identifier-safe, injective encoding of `text` - every character outside
 * `[A-Za-z0-9_]` (`$` included, so it only ever appears as part of an escape)
 * becomes `$<code>$`. Unlike a lossy collapse (mapping every such character
 * to the same `_`), this never conflates two different structural identities
 * that happen to sanitize to the same text - see `witnessParamName`'s own
 * doc comment for the case that motivated it. */
function escapeForIdentifier(text: string): string {
  return text.replace(/\W/g, (ch) => `$${ch.codePointAt(0)}$`);
}

/** `escapeForIdentifier(text)`, length-prefixed (`<length>_<text>`) so
 * concatenating several of these stays injective - a plain `_`-join between
 * two already-escaped, multi-argument segments is not: `["A_B", "C"]` and
 * `["A", "B_C"]` both join to `"A_B_C"`, since the separator is just another
 * `_` indistinguishable from one already inside an escaped segment. The
 * length prefix fixes exactly where each segment ends, so decoding one
 * fixed way (read digits, then `_`, then exactly that many characters)
 * always recovers the original split. */
function lengthPrefixedIdentifier(text: string): string {
  const escaped = escapeForIdentifier(text);
  return `${escaped.length}_${escaped}`;
}

/** The one place the `_witness_<param>_<trait>` naming scheme is defined -
 * `param` is a type-parameter name or `Self` (a trait default body), `trait`
 * is a bare trait name. `typeArguments`, when non-empty, disambiguates two
 * bounds on the same parameter naming the same parameterized trait with
 * different arguments (`T: Convert<i32> + Convert<str>`) - without it both
 * would produce the identical raw name, and `reserveWitnessParamName`'s
 * `witnessParamNames` map would silently resolve every forwarding reference
 * to whichever bound was declared last. Each argument's `monomorphizedTypeIdentity`
 * (which preserves nesting via literal `<`/`>`/`,`) is escaped and
 * length-prefixed before concatenating - see `lengthPrefixedIdentifier`'s own
 * doc comment for why a plain `_`-join between multiple arguments isn't
 * enough on its own. */
export function witnessParamName(
  param: string,
  trait: string,
  typeArguments: readonly Semantics.Type[] = [],
): string {
  if (typeArguments.length === 0) return `_witness_${param}_${trait}`;
  const argsSuffix = typeArguments
    .map((arg) => lengthPrefixedIdentifier(monomorphizedTypeIdentity(arg)))
    .join("_");
  return `_witness_${param}_${trait}_${argsSuffix}`;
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
 * (distinct per declaration even when two types share `typeName`, matching
 * `typeId` there), or the *declaring trait's own* scoped `traitRegistry` key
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
  readonly typeId: string;
  readonly scopeId: string;
  readonly typeName: string;
  readonly traitName: Option<string>;
  readonly methodName: string;
  readonly emitKind: MethodEmitKind;
}

/** One `Drop` impl bucketed under its target's bare type name
 * (`AnalysisResult.dropImpls`) - `targetTypeArguments` is the impl's own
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

/** The `Drop` impl applicable to a constructed value of `typeName<typeArguments>`,
 * if any - codegen's own read side of `AnalysisResult.dropImpls`, matching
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

/**
 * Everything one lexical scope owns, in a single object so a scope is pushed
 * and popped as one unit. Frame *indices* are compared across these maps
 * (`scopeFrameIndexOf` against `findConstFrameIndex`,
 * `resolvedNameIsStatic`), so they must stay aligned; separate per-kind
 * stacks made that a convention rather than a guarantee.
 */
interface ScopeFrame {
  readonly vars: Map<string, ScopedVariable>;
  readonly constDecls: Map<string, Parser.ConstDecl>;
  readonly constValues: Map<string, ConstEntry>;
  readonly staticTypes: Map<string, Semantics.Type>;
  readonly types: Map<string, Semantics.StructDecl>;
  readonly enums: Map<string, Semantics.EnumDecl>;
  /** Trait name -> its declaration's name tokenId, so a reference resolves
   * to the lexically-visible declaration and `traitRegistry` (keyed by
   * `scopedTypeName`) is looked up by identity, not bare name. */
  readonly traits: Map<string, number>;
  /** A method is emitted at module scope, so it cannot reach a binding in
   * any frame between its own and the top-level one. */
  readonly kind: "block" | "method";
}

/**
 * Mutable analysis context threaded explicitly through every pass function.
 * Maps onto `struct AnalysisContext { scopes: ..., diagnostics: ... }` in Hedge.
 */
interface AnalysisContext {
  /** Innermost scope last. Frame 0 is the top-level program. */
  readonly frames: ScopeFrame[];
  readonly diagnostics: Diagnostic[];
  readonly tokens: readonly Token[];
  /**
   * Flat, not scoped - only tracks names currently mid-resolution on the
   * call stack for cycle detection, which never spans scopes (an outer
   * const's fold can't recurse into an inner block that hasn't been entered
   * yet).
   */
  readonly constResolving: Set<string>;
  /**
   * The currently-open item's own type-parameter names, pushed/popped per
   * `fn`/`struct`/`enum`. Only the top is ever consulted - a nested local
   * item is its own independent scope, not a closure, so it no more
   * inherits an enclosing item's generics than it would its locals.
   */
  readonly genericParamStack: ReadonlySet<string>[];
  /** Same lifecycle as `genericParamStack`, keyed the same way - each
   * declared type parameter's own inline trait bounds, so a call inside a
   * generic body can check a still-abstract argument's bound against the
   * enclosing declaration's own bound list instead of searching
   * `implRegistry` for a concrete impl that doesn't exist yet. */
  readonly genericParamBoundStack: ReadonlyMap<
    string,
    readonly ParsedBoundTraitRef[]
  >[];
  /**
   * Every trait impl registered anywhere in the program, flat and
   * program-wide rather than scoped to a frame - an impl's existence is a
   * fact needed by any generic call that resolves its bound, regardless of
   * how deeply the impl itself is nested, so scoping it like a type name
   * would make coherence checking depend on textual position.
   */
  readonly implRegistry: RegisteredImpl[];
  /** Structural overlaps between a bounded blanket impl and a concrete one,
   * decided only after every impl is registered. */
  readonly pendingBlanketOverlaps: PendingBlanketOverlap[];
  /** Every trait's own supertraits and required methods, keyed by trait
   * name - flat and program-wide for the same reason `implRegistry` is:
   * these are facts about the trait itself, not about where it happens to
   * be declared. */
  readonly traitRegistry: Map<string, RegisteredTrait>;
  /** Every method callable on a concrete struct/enum type, keyed by that
   * type's `typeIdentity` - inherent-impl methods and trait-impl methods
   * together, resolved eagerly (a call site can precede the impl in source).
   * A `dyn Trait` or bounded-generic receiver resolves against
   * `traitRegistry` instead. */
  readonly methodIndex: Map<string, readonly IndexedMethod[]>;
  /** Each concrete type's associated constants (`impl T { const N: U = ...; }`),
   * keyed by `typeIdentity` then constant name, holding the declared type. */
  readonly assocConstIndex: Map<string, Map<string, Semantics.Type>>;
  /** Mutable build-up of `AnalysisResult.witnesses`, keyed by call-site
   * `tokenId`. */
  readonly witnessTable: Map<number, WitnessRef[]>;
  /** Mutable build-up of `AnalysisResult.specializations`. */
  readonly specializationTable: Map<number, Specialization>;
  /** Mutable build-up of `AnalysisResult.methodTargets`. */
  readonly methodTargetTable: Map<number, MethodTarget>;
  /** Mutable build-up of `AnalysisResult.implMethodTargets`. */
  readonly implMethodTargetTable: Map<number, FreeMethodTarget>;
  /** Mutable build-up of `AnalysisResult.witnessParams`. */
  readonly witnessParamTable: Map<number, readonly WitnessParam[]>;
  readonly extraWitnessRefs: WitnessRef[];
  /** Mutable build-up of `AnalysisResult.unsizeCoercions`. */
  readonly unsizeCoercionTable: Map<number, UnsizeCoercion>;
  /** Mutable build-up of `AnalysisResult.dropImpls`. */
  readonly dropImplTable: Map<string, DropImplEntry[]>;
  readonly downcastTagFieldTable: Map<string, string>;
  /** Mutable build-up of `AnalysisResult.methodCallWitnesses`. */
  readonly methodCallWitnessTable: Map<number, readonly WitnessRef[]>;
  /** Mutable build-up of `AnalysisResult.dropWitnesses`. */
  readonly dropWitnessTable: Map<number, readonly WitnessRef[]>;
  /** Mutable build-up of `AnalysisResult.dropBoundsUnsatisfied`. */
  readonly dropBoundsUnsatisfiedTable: Set<number>;
  /**
   * What `Self` means at the innermost currently-open trait or impl body -
   * only the top is ever consulted, same lifecycle as `genericParamStack`. A
   * nested item inside a method body would be its own independent scope
   * (never populated today, since method bodies aren't analyzed), not a
   * closure over the enclosing trait/impl.
   */
  readonly selfContextStack: SelfContext[];
}

/**
 * `Trait`: `Self` is abstract (this trait's own name plus its directly
 * declared associated-type names - a `Self::X` reference searches this set
 * and each supertrait's own, transitively). `Impl`: `Self` is concrete (the
 * impl's own target type), and `associatedTypes` is this impl's own
 * `type Name = Value;` definitions, already resolved - a `Self::X` reference
 * inside an impl substitutes directly against this map rather than staying a
 * `ProjectionType`, since the target is no longer abstract.
 */
type SelfContext =
  | {
      readonly kind: "Trait";
      readonly traitName: string;
      readonly associatedTypes: readonly string[];
    }
  | {
      readonly kind: "Impl";
      readonly targetType: Semantics.Type;
      readonly traitName: Option<string>;
      readonly associatedTypes: ReadonlyMap<string, Semantics.Type>;
    };

/** The trait method that stops a `dyn` object from being formed: one that
 * takes `Self` in a non-receiver argument position. `declaringTrait` is the
 * trait that declares it - the `dyn`'d trait itself, or one of its
 * supertraits. A generic method and a `Self` return type both stay safe,
 * unlike in Rust. */
interface SelfArgMethod {
  readonly methodName: string;
  readonly declaringTrait: string;
}

/** One registered trait's own supertrait and required-method names, for
 * checking an impl of it against both, plus its own directly declared
 * associated-type names for projection resolution. */
interface RegisteredTrait {
  readonly supertraits: readonly string[];
  /** Each supertrait's own declared type arguments (`trait Ord<T>: Eq<T>`'s
   * `Eq<T>` - `T` here is this trait's *own* generic parameter, resolved
   * under its scope but not yet substituted against any particular impl's
   * instantiation), keyed by the same resolved id `supertraits` carries -
   * `checkSupertraitCompleteness` substitutes these against a specific
   * impl's own `traitTypeArguments` before checking the supertrait bound,
   * so `Ord<i32>` requires `Eq<i32>` specifically, not a bare `Eq`. */
  readonly supertraitArgs: ReadonlyMap<string, readonly Semantics.Type[]>;
  readonly methods: readonly Semantics.TraitMethod[];
  readonly associatedTypes: readonly string[];
  /** This trait's own declared type-parameter names - a call-site argument
   * against one of them can't be type-checked (no trait-argument
   * substitution yet), only arity-checked. */
  readonly genericParams: readonly string[];
  /** Each `genericParams` name's own default type, if declared
   * (`trait Shl<Rhs = Self>`'s `Rhs`) - `checkTraitArgCount` needs this to
   * know a trailing parameter can be omitted, not just how many are
   * declared in total. */
  readonly genericParamDefaults: ReadonlyMap<string, Semantics.Type>;
  /** `none()` when the trait is object-safe, accounting for its supertraits
   * (see `propagateSupertraitObjectSafety`). */
  readonly notObjectSafe: Option<SelfArgMethod>;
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
type TargetArgSlot =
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

/** Two structurally overlapping impls of one trait, one blanket and one
 * concrete, whose conflict depends on the blanket's bounds. */
interface PendingBlanketOverlap {
  readonly incoming: RegisteredImpl;
  readonly existing: RegisteredImpl;
}

/** One registered trait impl, extracted just far enough for coherence and
 * bound checking. */
interface RegisteredImpl {
  readonly traitName: string;
  readonly traitTypeArguments: readonly TargetArgSlot[];
  readonly targetTypeName: string;
  readonly targetTypeArguments: readonly TargetArgSlot[];
  /** The impl's own concrete `Self` type (mirrors `resolveImplSelfTargetType`
   * - see that function's own doc comment) - `checkSupertraitCompleteness`
   * needs the receiver's real type arguments, not just `targetTypeName`'s
   * bare identity, so a supertrait impl for one instantiation of a generic
   * struct doesn't get credited toward a different instantiation. */
  readonly resolvedTargetType: Semantics.Type;
  readonly isBlanket: boolean;
  readonly blanketBounds: readonly Semantics.BoundTraitRef[];
  /** A non-blanket impl's own declared bound(s) (`impl<T: A> Tag<i32> for
   * Wrapper<T>`'s `T: A`) and the position each bound parameter occupies
   * within the target's own type-argument tree - `applicableImplsForReceiver`
   * needs these to tell whether this impl genuinely applies to a given
   * receiver, the same way `methodCandidatesForNominalType` already checks
   * `IndexedMethod.implOnlyGenericParamBounds`. Always empty for a blanket
   * impl, which uses `blanketBounds` instead. */
  readonly genericParamBounds: ReadonlyMap<
    string,
    readonly Semantics.BoundTraitRef[]
  >;
  readonly implGenericParamPositions: ImplGenericParamPositions;
  readonly providedMethods: readonly string[];
  /** Every `type Name = Value;` this impl defines, resolved eagerly during
   * registration (not left for `analyzeImplDecl`'s own real pass) so a
   * *different* impl - of a supertrait, for the same target - can look this
   * one up regardless of which of the two gets analyzed first. */
  readonly associatedTypeDefs: ReadonlyMap<string, Semantics.Type>;
  readonly tokenId: number;
}

function newScopeFrame(kind: ScopeFrame["kind"] = "block"): ScopeFrame {
  return {
    vars: new Map(),
    constDecls: new Map(),
    constValues: new Map(),
    staticTypes: new Map(),
    types: new Map(),
    enums: new Map(),
    traits: new Map(),
    kind,
  };
}

function pushFrame(
  ctx: AnalysisContext,
  kind: ScopeFrame["kind"] = "block",
): void {
  ctx.frames.push(newScopeFrame(kind));
}

function popFrame(ctx: AnalysisContext): void {
  ctx.frames.pop();
}

/** The innermost frame. An empty stack is an internal invariant violation. */
function currentFrame(ctx: AnalysisContext): ScopeFrame {
  const frame = ctx.frames.at(-1);
  assert(frame !== undefined, "no active scope frame");
  return frame;
}

/** `TypeParam` names only, in declaration order - a `LifetimeParam` carries
 * no type identity a signature or field type could ever reference. */
function genericParamNames(
  generics: readonly Parser.GenericParam[],
): readonly string[] {
  return generics
    .filter((param): param is Parser.TypeParam => param.kind === "TypeParam")
    .map((param) => param.name.text);
}

/** Each `TypeParam`'s own inline trait-bound names (`T: Draw`), keyed by
 * parameter name - a `LifetimeTraitBound` (`T: 'a`) contributes nothing,
 * since it names no trait. Merges in any matching `where`-clause predicate
 * too (`where T: Draw`), since a bound written there is exactly as binding
 * as one written inline - only a `where` predicate whose own type is a bare
 * name matching a declared parameter is recognized, the same scope inline
 * bounds are already limited to. */
function genericParamBoundNames(
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause> = none(),
): ReadonlyMap<string, readonly ParsedBoundTraitRef[]> {
  const bounds = new Map<string, readonly ParsedBoundTraitRef[]>();
  for (const param of generics) {
    if (param.kind !== "TypeParam") continue;
    bounds.set(param.name.text, traitBoundRefs(param.bounds));
  }
  for (const predicate of isSome(whereClause)
    ? whereClause.value.predicates
    : []) {
    if (
      predicate.type.kind !== "NamedType" ||
      predicate.type.path.segments.length !== 1
    ) {
      continue;
    }
    const name = predicate.type.path.segments[0];
    const existing = name === undefined ? undefined : bounds.get(name);
    if (name === undefined || existing === undefined) continue;
    bounds.set(name, [...existing, ...traitBoundRefs(predicate.bounds)]);
  }
  return bounds;
}

/** `materializeTrailingGenericDefaults`, keyed by a trait's resolved
 * `traitRegistry` id instead of a `StructDecl`/`EnumDecl` - every reader of
 * a declared bound's own type arguments (the persisted `genericParamBounds`
 * built below, `declaredGenericParamBoundRefs`, `declaredBoundMatchesRequestedArguments`,
 * and `recordWitnessParams`' own witness naming) needs the same omitted
 * defaults filled in, or a bare `T: Thing` against `trait Thing<U = i32>`
 * persists as an unparameterized request that wrongly matches any
 * `Thing<...>` impl and leaves `Thing`'s own `U` unsubstituted in every
 * method resolved through the bound. `undefined`/not-yet-registered trait
 * is left alone - callers already treat an unresolvable trait name as a
 * separate problem. A default resolving to `Self` (`trait Add<Rhs = Self>`)
 * is excluded from the materialized set - unlike an impl's own trait-ref
 * default (a concrete receiver to resolve `Self` against always exists
 * there), a declared bound like `T: Add` has no receiver at all, so `Self`
 * would persist as a dangling, forever-unresolvable placeholder instead of
 * the pre-existing (and correct) "stays unparameterized" behavior. */
function materializeTraitTypeArguments(
  ctx: AnalysisContext,
  traitId: string,
  suppliedTypeArguments: readonly Semantics.Type[],
  tokenId: number,
): readonly Semantics.Type[] {
  const trait = ctx.traitRegistry.get(traitId);
  if (trait === undefined) return suppliedTypeArguments;
  const genericParamDefaults = new Map(
    [...trait.genericParamDefaults].filter(
      ([, type]) => !isAbstractSelfType(type),
    ),
  );
  return materializeTrailingGenericDefaults(
    { generics: trait.genericParams, genericParamDefaults },
    suppliedTypeArguments,
    tokenId,
  );
}

/** Resolves every bound name in a `param -> bound names` map to its
 * scope-qualified `traitRegistry` key (and each bound's own type arguments
 * to real resolved types, with any trailing default materialized - see
 * `materializeTraitTypeArguments`), against the scope in effect now - used
 * when building a signature's persisted `genericParamBounds`, so a later
 * call site checks the trait visible where the callee was declared, not
 * where it's called. `resolveTraitName` defaults to live-frame
 * `lookupTrait`; `registerTraits`'s own prepass passes a
 * `StructuralScope`-based resolver instead, since live frames don't yet
 * reflect a nested trait's own scope that early (see that resolver's own
 * doc comment). */
function resolveBoundNames(
  ctx: AnalysisContext,
  bounds: ReadonlyMap<string, readonly ParsedBoundTraitRef[]>,
  resolveTraitName: (name: string) => string = (name) =>
    lookupTrait(ctx, name) ?? name,
): ReadonlyMap<string, readonly Semantics.BoundTraitRef[]> {
  return new Map(
    [...bounds].map(([param, refs]) => [
      param,
      refs.map((ref) => {
        const name = resolveTraitName(ref.name);
        const typeArguments = ref.typeArguments.map((arg) =>
          resolveSlice1Type(ctx, arg, arg.tokenId),
        );
        return {
          name,
          typeArguments: materializeTraitTypeArguments(
            ctx,
            name,
            typeArguments,
            0,
          ),
        };
      }),
    ]),
  );
}

/** Resolves each declared generic parameter's own default type, called with
 * `generics`' own scope already pushed (mirrors `genericParamBoundNames` +
 * `resolveBoundNames`'s split) so a default naming an earlier sibling
 * parameter (`<T, U = T>`) resolves through the ordinary
 * `isDeclaredGenericParam` path to that parameter's own `NamedType`
 * reference, left for the call site to substitute against its own bindings. */
function resolveGenericParamDefaults(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
): ReadonlyMap<string, Semantics.Type> {
  const defaults = new Map<string, Semantics.Type>();
  for (const param of generics) {
    if (param.kind !== "TypeParam" || !isSome(param.default)) continue;
    defaults.set(
      param.name.text,
      resolveSlice1Type(ctx, param.default.value, param.default.value.tokenId),
    );
  }
  return defaults;
}

/** Extracts the trait names from a list of `TraitBound`s - a
 * `LifetimeTraitBound` (`T: 'a`) contributes nothing, since it names no
 * trait. Shared by inline (`T: Draw`) and `where`-clause (`where T: Draw`)
 * bound lists alike. */
interface ParsedBoundTraitRef {
  readonly name: string;
  readonly typeArguments: readonly Parser.Type[];
}

function traitBoundRefs(
  bounds: readonly Parser.TraitBound[],
): readonly ParsedBoundTraitRef[] {
  return bounds
    .filter(
      (bound): bound is Parser.PathTraitBound =>
        bound.kind === "PathTraitBound",
    )
    .map((bound) => ({
      name: bound.path.segments.at(-1) ?? "",
      typeArguments: bound.typeArguments,
    }));
}

/** Rejects a trait reference (a generic bound, an impl's own trait-ref)
 * whose own type-argument count doesn't fit the trait's declared
 * parameters, accounting for any trailing ones with a default
 * (`trait Shl<Rhs = Self>` accepts 0 or 1 arguments, not just 1) -
 * `resolveBoundNames`'s own per-argument resolution validates each
 * argument's own type but never checks the count against what the trait
 * actually declares, so `Convert<i32, str>` against `trait Convert<U>`
 * would otherwise persist silently. */
function checkTraitArgCount(
  ctx: AnalysisContext,
  traitId: string,
  bareName: string,
  supplied: number,
  tokenId: number,
): void {
  const trait = ctx.traitRegistry.get(traitId);
  if (trait === undefined) return;
  const declared = trait.genericParams.length;
  const required = trait.genericParams.filter(
    (name) => !trait.genericParamDefaults.has(name),
  ).length;
  if (supplied > declared || supplied < required) {
    emitError(
      ctx,
      { kind: "SemTraitArgCountMismatch", name: bareName, declared, supplied },
      tokenId,
    );
  }
}

/** Rejects any trait bound naming a trait that isn't declared, or whose own
 * type-argument count doesn't fit the trait's declared parameters (see
 * `checkTraitArgCount`) - a sibling of `traitBoundRefs`, which only
 * extracts names and never checks them. Callers run this once
 * `ctx.traitRegistry` is known to be fully populated for whatever it's
 * checking against (immediately for a bound list that can't forward-
 * reference anything still being registered, or after a dedicated first
 * pass when it can, as trait supertraits do) - exactly once per
 * declaration, so this is the only place a bound's own existence/arity
 * gets checked, not every place a bound gets resolved
 * (`resolveBoundNames` runs repeatedly, for different purposes, and must
 * never also emit here). `resolveTraitName` defaults to live-frame
 * `lookupTrait`; a prepass caller with no live scope yet
 * (`registerTraits`'s own supertrait pass, `registerOneImpl`'s own bound
 * validation) passes a `StructuralScope`-based resolver instead.
 * Deliberately *not* a bare scan of every registered trait's own key
 * regardless of nesting - that would wrongly accept a name only an
 * unrelated, inaccessible nested trait happens to share, passing
 * validation for a reference that would then fail to resolve for real. */
function validateTraitBoundNames(
  ctx: AnalysisContext,
  bounds: readonly Parser.TraitBound[],
  resolveTraitName: (name: string) => string = (n) => lookupTrait(ctx, n) ?? n,
): void {
  for (const bound of bounds) {
    if (bound.kind !== "PathTraitBound") continue;
    const name = bound.path.segments.at(-1) ?? "";
    const resolvedName = resolveTraitName(name);
    if (ctx.traitRegistry.has(resolvedName)) {
      checkTraitArgCount(
        ctx,
        resolvedName,
        name,
        bound.typeArguments.length,
        bound.tokenId,
      );
      for (const arg of bound.typeArguments) {
        validateSlice1Type(ctx, arg, arg.tokenId);
      }
      continue;
    }
    emitError(ctx, { kind: "SemCannotFindTrait", name }, bound.tokenId);
  }
}

/** Validates every trait bound named across `generics`' own inline bounds
 * and `whereClause`'s predicates - the same two sources
 * `genericParamBoundNames` merges names from, checked here instead of
 * silently trusted. `ctx.traitRegistry` must already be fully populated
 * when this runs. */
function validateGenericParamBounds(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause>,
  resolveTraitName?: (name: string) => string,
): void {
  for (const param of generics) {
    if (param.kind !== "TypeParam") continue;
    validateTraitBoundNames(ctx, param.bounds, resolveTraitName);
  }
  for (const predicate of isSome(whereClause)
    ? whereClause.value.predicates
    : []) {
    validateTraitBoundNames(ctx, predicate.bounds, resolveTraitName);
  }
}

/** Validates each declared generic parameter's own default type name, the
 * same way `validateGenericParamBounds` validates bound names - called
 * wherever that is (fn signatures, impls), not for struct/enum generics,
 * which don't validate bound names either. The resolved value itself still
 * comes from `resolveGenericParamDefaults`'s silent resolver; this call
 * exists purely for the diagnostic side effect. */
function validateGenericParamDefaults(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
): void {
  for (const param of generics) {
    if (param.kind !== "TypeParam" || !isSome(param.default)) continue;
    validateSlice1Type(ctx, param.default.value, param.default.value.tokenId);
  }
}

function pushGenericParams(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause> = none(),
): void {
  ctx.genericParamStack.push(new Set(genericParamNames(generics)));
  ctx.genericParamBoundStack.push(
    genericParamBoundNames(generics, whereClause),
  );
}

function popGenericParams(ctx: AnalysisContext): void {
  ctx.genericParamStack.pop();
  ctx.genericParamBoundStack.pop();
}

/** Only the innermost open item's own type parameters are visible. */
function isDeclaredGenericParam(ctx: AnalysisContext, name: string): boolean {
  const innermost = ctx.genericParamStack.at(-1);
  return innermost?.has(name) ?? false;
}

/** `receiverType`'s own declared generic-parameter name, when it's a bare
 * reference to one - shared by `methodCandidates` and
 * `applicableInstantiationCount`, which both need to tell an abstract
 * bounded receiver apart from a concrete one the same way. */
function abstractGenericParamName(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
): string | undefined {
  if (
    receiverType.kind !== "NamedType" ||
    receiverType.path.segments.length !== 1
  ) {
    return undefined;
  }
  const name = receiverType.path.segments[0];
  return name !== undefined && isDeclaredGenericParam(ctx, name)
    ? name
    : undefined;
}

/** The innermost open item's own declared bounds for one of its type
 * parameters, each resolved to its scope-qualified `traitRegistry` key -
 * empty for a parameter with no bounds, or one not declared by the innermost
 * item at all. */
function declaredGenericParamBounds(
  ctx: AnalysisContext,
  name: string,
): readonly string[] {
  const innermost = ctx.genericParamBoundStack.at(-1);
  return (innermost?.get(name) ?? []).map(
    (ref) => lookupTrait(ctx, ref.name) ?? ref.name,
  );
}

/** Same as `declaredGenericParamBounds`, but keeps each bound's own resolved
 * type arguments - `abstractWitnessParamName` needs them to reproduce
 * `recordWitnessParams`'s parameterized witness name exactly, not just the
 * bare trait name `declaredGenericParamBounds` reduces to. */
function declaredGenericParamBoundRefs(
  ctx: AnalysisContext,
  name: string,
): readonly {
  readonly traitName: string;
  readonly typeArguments: readonly Semantics.Type[];
}[] {
  const innermost = ctx.genericParamBoundStack.at(-1);
  return (innermost?.get(name) ?? []).map((ref) => {
    const traitName = lookupTrait(ctx, ref.name) ?? ref.name;
    const typeArguments = ref.typeArguments.map((arg) =>
      resolveSlice1Type(ctx, arg, arg.tokenId),
    );
    return {
      traitName,
      typeArguments: materializeTraitTypeArguments(
        ctx,
        traitName,
        typeArguments,
        0,
      ),
    };
  });
}

/** Whether `paramName`'s own declared bounds include `traitName` with type
 * arguments matching `requestedTypeArguments` exactly - `resolveTraitBound`'s
 * Forwarded-path counterpart to `requestedTraitArgumentsSatisfied`'s impl-side
 * check, since a still-abstract parameter has no impl to look arguments up
 * on, only its own declared bound list. Must be called with the
 * declaration's own generic-param scope still pushed, same as
 * `declaredGenericParamBounds`, since a bound's own type arguments resolve
 * against that scope (e.g. a declared `T: Convert<U>` naming a sibling
 * parameter). */
function declaredBoundMatchesRequestedArguments(
  ctx: AnalysisContext,
  paramName: string,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[],
): boolean {
  const innermost = ctx.genericParamBoundStack.at(-1);
  const refs = innermost?.get(paramName) ?? [];
  return refs.some((ref) => {
    const resolvedTraitName = lookupTrait(ctx, ref.name) ?? ref.name;
    if (resolvedTraitName !== traitName) return false;
    const declaredTypeArguments = materializeTraitTypeArguments(
      ctx,
      resolvedTraitName,
      ref.typeArguments.map((arg) => resolveSlice1Type(ctx, arg, arg.tokenId)),
      0,
    );
    if (declaredTypeArguments.length !== requestedTypeArguments.length) {
      return false;
    }
    return declaredTypeArguments.every((arg, i) => {
      const requested = requestedTypeArguments[i];
      return requested !== undefined && typesEqual(arg, requested);
    });
  });
}

function pushSelfContext(ctx: AnalysisContext, self: SelfContext): void {
  ctx.selfContextStack.push(self);
}

function popSelfContext(ctx: AnalysisContext): void {
  ctx.selfContextStack.pop();
}

function currentSelfContext(ctx: AnalysisContext): SelfContext | undefined {
  return ctx.selfContextStack.at(-1);
}

/**
 * Every trait among `seedTraitNames` or reachable from one through a
 * supertrait chain that declares an associated type named `assocName`,
 * preserving first-seen order so a caller can report a deterministic
 * ambiguity list. Shared by `Self::X` inside a trait's own declaration
 * (`seedTraitNames` is just that trait's own name) and `T::X` for a bound
 * generic parameter (`seedTraitNames` is every trait `T` is directly bound
 * to) - both are the same question: which of a known set of traits (plus
 * their own supertraits) declares this name.
 */
function collectAssociatedTypeTraits(
  ctx: AnalysisContext,
  seedTraitNames: readonly string[],
  assocName: string,
  visiting: ReadonlySet<string> = new Set(),
): readonly string[] {
  const found: string[] = [];
  for (const traitName of seedTraitNames) {
    if (visiting.has(traitName)) continue;
    const trait = ctx.traitRegistry.get(traitName);
    if (trait === undefined) continue;
    if (trait.associatedTypes.includes(assocName)) found.push(traitName);
    const nextVisiting = new Set(visiting).add(traitName);
    for (const viaSupertrait of collectAssociatedTypeTraits(
      ctx,
      trait.supertraits,
      assocName,
      nextVisiting,
    )) {
      if (!found.includes(viaSupertrait)) found.push(viaSupertrait);
    }
  }
  return found;
}

/** Which trait among a searched set declares an associated type - shared
 * result shape for every `Self::X`/`T::X` resolution site, so each caller
 * handles "found"/"ambiguous"/"not found" the same way instead of
 * re-deriving them from `collectAssociatedTypeTraits`'s own match list. */
type AssociatedTypeSearchResult =
  | { readonly kind: "Found"; readonly traitName: string }
  | { readonly kind: "Ambiguous"; readonly matches: readonly string[] }
  | { readonly kind: "NotFound" };

function resolveAssociatedTypeTrait(
  ctx: AnalysisContext,
  seedTraitNames: readonly string[],
  assocName: string,
): AssociatedTypeSearchResult {
  const matches = collectAssociatedTypeTraits(ctx, seedTraitNames, assocName);
  if (matches.length > 1) return { kind: "Ambiguous", matches };
  const match = matches[0];
  return match === undefined
    ? { kind: "NotFound" }
    : { kind: "Found", traitName: match };
}

/**
 * Warns when a generic parameter's name collides with an outer struct or
 * enum - the parameter still wins; this only flags the ambiguity for
 * the reader.
 */
function resolveDeclaredGenericParam(
  ctx: AnalysisContext,
  name: string,
  tokenId: number,
  path: Parser.Path,
): Semantics.Type {
  if (
    lookupStruct(ctx, name) !== undefined ||
    lookupEnum(ctx, name) !== undefined
  ) {
    emitWarning(ctx, { kind: "SemGenericParamShadowsType", name }, tokenId);
  }
  return { kind: "NamedType", tokenId, path };
}

/**
 * Syntactic, not semantic: walks every named-type mention in a field's own
 * declared type, regardless of whether that position type-checks. A generic
 * parameter mentioned only inside an array's element type or another type's
 * argument list still counts as used, so a position that isn't resolvable
 * yet (see `NamedType`'s own resolution above) doesn't also get flagged as
 * an unused-parameter error on top of its own rejection.
 */
function collectNamedTypeMentions(type: Parser.Type, names: Set<string>): void {
  switch (type.kind) {
    case "NamedType": {
      if (type.path.segments.length === 1) {
        const name = type.path.segments[0];
        if (name !== undefined) names.add(name);
      }
      for (const arg of type.typeArguments) {
        collectNamedTypeMentions(arg, names);
      }
      return;
    }
    case "ReferenceType":
      collectNamedTypeMentions(type.referent, names);
      return;
    case "ArrayType":
      collectNamedTypeMentions(type.elementType, names);
      return;
    case "UnitType":
      return;
    case "DynType":
      for (const arg of type.bound.typeArguments) {
        collectNamedTypeMentions(arg, names);
      }
      return;
    default:
      assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function structFieldUsedNames(body: Parser.StructBody): Set<string> {
  const names = new Set<string>();
  if (body.kind === "NamedFields" || body.kind === "TupleFields") {
    for (const field of body.fields) {
      collectNamedTypeMentions(field.type, names);
    }
  }
  return names;
}

function enumVariantUsedNames(
  variants: readonly Parser.Variant[],
): Set<string> {
  const names = new Set<string>();
  for (const variant of variants) {
    if (!isSome(variant.body)) continue;
    for (const field of variant.body.value.fields) {
      collectNamedTypeMentions(field.type, names);
    }
  }
  return names;
}

/**
 * Struct/enum only - a function's own type parameter is exempt (never
 * called from `analyzeFunctionDecl`), since a function has no type-identity
 * concern an unused parameter could leave unresolved, unlike a struct or
 * enum field. A bound alone (`T: Draw`) does not count as usage, since only
 * `usedNames` (collected from real field/variant types) is consulted here,
 * never `param.bounds`.
 */
function checkUnusedGenericParams(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
  usedNames: ReadonlySet<string>,
): void {
  for (const param of generics) {
    if (param.kind !== "TypeParam") continue;
    if (usedNames.has(param.name.text)) continue;
    emitError(
      ctx,
      { kind: "SemTypeParamNeverUsed", name: param.name.text },
      param.tokenId,
    );
  }
}

/**
 * A generic parameter's default may only reference a type parameter of the
 * same declaration that appears strictly earlier in `generics` - by the
 * point a later default would be substituted, only earlier ones are known.
 * A self-reference is rejected by the same rule (a param is never in
 * `declaredSoFar` while its own default is being checked). Reports at most
 * one diagnostic per param, and only the first bad name within that param's
 * own default, so a mutual forward reference (`<T = U, U = T>`) reports only
 * the genuinely-first violation rather than double-counting.
 */
function checkGenericDefaultForwardReferences(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
): void {
  const declaredNames = genericParamNames(generics);
  const declaredSoFar = new Set<string>();
  for (const param of generics) {
    if (param.kind !== "TypeParam") continue;
    if (isSome(param.default)) {
      const referenced = new Set<string>();
      collectNamedTypeMentions(param.default.value, referenced);
      for (const name of referenced) {
        if (!declaredNames.includes(name) || declaredSoFar.has(name)) continue;
        emitError(
          ctx,
          {
            kind: "SemGenericDefaultForwardReference",
            paramName: param.name.text,
            referencedName: name,
          },
          param.tokenId,
        );
        break;
      }
    }
    declaredSoFar.add(param.name.text);
  }
}

/** Innermost frame index whose `select`ed map declares `name`, or -1. */
function frameIndexOf(
  ctx: AnalysisContext,
  name: string,
  select: (frame: ScopeFrame) => ReadonlyMap<string, unknown>,
): number {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const frame = ctx.frames[i];
    if (frame !== undefined && select(frame).has(name)) {
      return i;
    }
  }
  return -1;
}

/** Innermost-first: an inner declaration shadows an outer one. */
function lookupStruct(
  ctx: AnalysisContext,
  name: string,
): Semantics.StructDecl | undefined {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const decl = ctx.frames[i]?.types.get(name);
    if (decl !== undefined) return decl;
  }
  return undefined;
}

/** Innermost-first: an inner declaration shadows an outer one. */
function lookupEnum(
  ctx: AnalysisContext,
  name: string,
): Semantics.EnumDecl | undefined {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const decl = ctx.frames[i]?.enums.get(name);
    if (decl !== undefined) return decl;
  }
  return undefined;
}

/** Innermost-first: the scope-qualified `traitRegistry` key a bare trait
 * name resolves to in the current scope, or `undefined` if no trait of that
 * name is visible. */
function lookupTrait(ctx: AnalysisContext, name: string): string | undefined {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const tokenId = ctx.frames[i]?.traits.get(name);
    if (tokenId !== undefined) return scopedTypeName(tokenId, name);
  }
  return undefined;
}

/** The scope-qualified key of a trait declared in the program's own top
 * scope - where the std prelude registers. Used to bind an operator to its
 * language trait (`==` to `PartialEq`) so a lexically closer user trait of
 * the same name can't hijack or break it. */
function lookupPreludeTrait(
  ctx: AnalysisContext,
  name: string,
): string | undefined {
  const tokenId = ctx.frames[0]?.traits.get(name);
  return tokenId === undefined ? undefined : scopedTypeName(tokenId, name);
}

/** A bare name's own resolved type if it names a struct or enum in scope -
 * `undefined` for anything else, leaving the caller to decide what "not a
 * struct or enum" means for it (an error, a further fallback, ...). */
function lookupStructOrEnumType(
  ctx: AnalysisContext,
  name: string,
): Semantics.Type | undefined {
  const structDecl = lookupStruct(ctx, name);
  if (structDecl !== undefined) return structDecl.type;
  const enumDecl = lookupEnum(ctx, name);
  if (enumDecl !== undefined) return enumDecl.type;
  return undefined;
}

interface ConstEntry {
  readonly declaredType: Semantics.Type;
  readonly value: Option<Semantics.ConstValue>;
}

interface ScopedVariable {
  readonly type: Semantics.Type;
  readonly mutable: boolean;
}

/** Synthetic unit type used for nodes that produce no value. */
const UNIT: Semantics.UnitType = { kind: "UnitType", tokenId: 0 };

function getType(expr: Semantics.Expression): Semantics.Type {
  return expr.type;
}

/**
 * Names and types available before any user code - Slice 1 prelude.
 *
 * TODO(Hedge-64): `print`'s declared parameter list is a stand-in, not its
 * real signature. Its runtime shim accepts any value and stringifies it,
 * and there is no conversion facility in the language yet, so a strict
 * `str` parameter would make it impossible to print a number at all. Once
 * `Display` exists, this should become a bound on it and
 * `paramsArePlaceholder` should go back to false so calls are checked like
 * any other.
 */
const BUILTIN_SCOPE: [string, ScopedVariable][] = [
  [
    "print",
    {
      type: {
        kind: "FunctionType",
        params: [{ kind: "PrimitiveStringType" }],
        returnType: UNIT,
        paramsArePlaceholder: true,
        genericParams: [],
        genericParamBounds: new Map(),
        genericParamDefaults: new Map(),
        monomorphizeDeclTokenId: none(),
      },
      mutable: false,
    },
  ],
];

/**
 * Binds a given {@link name} to a specific {@link type} within the current scope of the analysis context.
 *
 * @param ctx - The analysis context containing the scope stack.
 * @param name - The identifier to bind within the current scope.
 * @param scopedVariable - The type associated with the identifier.
 */
function bind(
  ctx: AnalysisContext,
  name: string,
  scopedVariable: ScopedVariable,
): void {
  currentFrame(ctx).vars.set(name, scopedVariable);
}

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
function analyzeLetOrParamPattern(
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

/**
 * Resolves the semantic type associated with a given {@link name} within the context's scopes.
 *
 * @param ctx - The analysis context containing scoped information.
 * @param name - The name of the entity to resolve within the context's scopes.
 * @return An optional semantic type if the name is found, or none if it is not.
 */
function resolve(ctx: AnalysisContext, name: string): Option<ScopedVariable> {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const scopedVariable = ctx.frames[i]?.vars.get(name);
    if (scopedVariable !== undefined) return some(scopedVariable);
  }
  return none();
}

/** Whether `name` resolves to a local declared outside the innermost method
 * that is being analyzed. */
function isOutsideEnclosingMethod(ctx: AnalysisContext, name: string): boolean {
  let leftMethod = false;
  for (let i = ctx.frames.length - 1; i > 0; i -= 1) {
    const frame = ctx.frames[i];
    if (frame?.vars.has(name) === true) return leftMethod;
    leftMethod ||= frame?.kind === "method";
  }
  return false;
}

/**
 * Emits an error diagnostic message for a given token in the analysis context.
 *
 * @param ctx - The analysis context where the error will be recorded.
 * @param message - The error message to emit.
 * @param tokenId - The identifier of the token associated with the error.
 * @param code - Stable identifier for this diagnostic, if it has one.
 * @param relatedSpans - Secondary source locations, e.g. the site a
 *   conflicting value was first bound at.
 */
function emitError(
  ctx: AnalysisContext,
  kind: DiagnosticKind,
  tokenId: number,
  relatedSpans?: readonly RelatedSpan[],
): void {
  pushDiagnostic(
    ctx,
    errorDiagnostic(kind, spanForToken(ctx, tokenId)),
    relatedSpans,
  );
}

function emitWarning(
  ctx: AnalysisContext,
  kind: DiagnosticKind,
  tokenId: number,
  relatedSpans?: readonly RelatedSpan[],
): void {
  pushDiagnostic(
    ctx,
    warningDiagnostic(kind, spanForToken(ctx, tokenId)),
    relatedSpans,
  );
}

function spanForToken(ctx: AnalysisContext, tokenId: number): Option<Span> {
  const token = ctx.tokens[tokenId];
  return token !== undefined ? some(token.span) : none();
}

function pushDiagnostic(
  ctx: AnalysisContext,
  diagnostic: Diagnostic,
  relatedSpans: readonly RelatedSpan[] | undefined,
): void {
  ctx.diagnostics.push(
    relatedSpans !== undefined ? { ...diagnostic, relatedSpans } : diagnostic,
  );
}

// eslint-disable-next-line complexity -- Routing function
function namedTypeToPrimitive(name: string): Option<Semantics.PrimitiveType> {
  switch (name) {
    case "bool":
      return some({ kind: "PrimitiveBooleanType" });
    case "str":
      return some({ kind: "PrimitiveStringType" });
    case "char":
      return some({ kind: "PrimitiveCharType" });
    case "i8":
      return some({ kind: "PrimitiveI8Type" });
    case "i16":
      return some({ kind: "PrimitiveI16Type" });
    case "i32":
      return some({ kind: "PrimitiveI32Type" });
    case "i64":
      return some({ kind: "PrimitiveI64Type" });
    case "u8":
      return some({ kind: "PrimitiveU8Type" });
    case "u16":
      return some({ kind: "PrimitiveU16Type" });
    case "u32":
      return some({ kind: "PrimitiveU32Type" });
    case "u64":
      return some({ kind: "PrimitiveU64Type" });
    case "usize":
      return some({ kind: "PrimitiveUsizeType" });
    case "isize":
      return some({ kind: "PrimitiveIsizeType" });
    case "f32":
      return some({ kind: "PrimitiveF32Type" });
    case "f64":
      return some({ kind: "PrimitiveF64Type" });
    default:
      return none();
  }
}

function intSuffixToPrimitive(suffix: IntSuffix): Semantics.PrimitiveType {
  switch (suffix) {
    case "i8":
      return { kind: "PrimitiveI8Type" };
    case "i16":
      return { kind: "PrimitiveI16Type" };
    case "i32":
      return { kind: "PrimitiveI32Type" };
    case "i64":
      return { kind: "PrimitiveI64Type" };
    case "isize":
      return { kind: "PrimitiveIsizeType" };
    case "u8":
      return { kind: "PrimitiveU8Type" };
    case "u16":
      return { kind: "PrimitiveU16Type" };
    case "u32":
      return { kind: "PrimitiveU32Type" };
    case "u64":
      return { kind: "PrimitiveU64Type" };
    case "usize":
      return { kind: "PrimitiveUsizeType" };
    default:
      return assertNever(suffix, `Unexpected int suffix: ${String(suffix)}`);
  }
}

/**
 * Const-folds an array type's length, or an array-repeat expression's
 * count, to a resolved `number` - `none()` if it isn't a compile-time
 * integer constant (after emitting the appropriate diagnostic; a
 * dependency-already-failed `AlreadyDiagnosed` outcome emits nothing new,
 * matching `resolveConstDecl`'s own cascade suppression). Folds unbounded
 * (no wrap) rather than at any fixed width - an array length has no
 * runtime width of its own, and wrapping an oversized value would turn it
 * into a deceptively "valid" small one instead of rejecting it. This
 * function range-checks the exact unwrapped result itself, before
 * `Number(bigint)` has a chance to silently produce `Infinity` or an
 * imprecise value - which would otherwise surface far from the mistake, as
 * a confusing runtime `RangeError` from `new Array(Infinity)` in the
 * *compiled* program rather than here.
 */
function foldArrayLength(
  ctx: AnalysisContext,
  length: Parser.Expression,
): Option<number> {
  const outcome = foldConstExpression(
    length,
    some({ kind: "unbounded" }),
    (name, tokenId) => resolveConstRef(ctx, name, tokenId),
  );
  switch (outcome.kind) {
    case "NotFoldable":
      emitError(ctx, { kind: "SemArrayLengthNotConstExpr" }, outcome.tokenId);
      return none();
    case "Undeclared":
      emitError(
        ctx,
        { kind: "SemCannotFindName", name: outcome.name },
        outcome.tokenId,
      );
      return none();
    case "DivideByZero":
      emitError(ctx, { kind: "SemConstDivideByZero" }, outcome.tokenId);
      return none();
    case "InvalidShift":
      emitError(ctx, { kind: "SemConstShiftOutOfRange" }, outcome.tokenId);
      return none();
    case "AlreadyDiagnosed":
      return none();
    case "Ok":
      break;
    default:
      assertNever(
        outcome,
        `Unexpected fold outcome: ${JSON.stringify(outcome)}`,
      );
  }
  if (outcome.value.kind !== "Int") {
    emitError(ctx, { kind: "SemArrayLengthNotInteger" }, length.tokenId);
    return none();
  }
  if (outcome.value.value < 0n) {
    emitError(ctx, { kind: "SemArrayLengthNegative" }, length.tokenId);
    return none();
  }
  // An index is a `usize`, so a longer array could not be indexed by the type
  // that describes its own length. Derived from `usize`'s own bounds rather
  // than restating a literal, so the two cannot drift apart.
  const usizeMax = INT_BOUNDS.get("PrimitiveUsizeType")?.[1];
  assert(usizeMax !== undefined, "usize has no declared bounds");
  if (outcome.value.value > usizeMax) {
    emitError(
      ctx,
      {
        kind: "SemArrayLengthExceedsMax",
        value: String(outcome.value.value),
        max: String(usizeMax),
      },
      length.tokenId,
    );
    return none();
  }
  return some(Number(outcome.value.value));
}

/**
 * True for `Self`, or `Self` under any number of `&`/`&mut` wrappers - used
 * to suppress a second, downstream type-mismatch diagnostic against
 * `validateSlice1Type`'s `UnitType` error-recovery placeholder for `Self`
 * (the placeholder is indistinguishable from a genuine unit type once
 * resolved, so a non-unit body/initializer would otherwise cascade a
 * spurious mismatch on top of `HEDGE-NAME-006`).
 */
function isSelfType(type: Parser.Type): boolean {
  if (type.kind === "ReferenceType") {
    return isSelfType(type.referent);
  }
  return (
    type.kind === "NamedType" &&
    type.path.segments.length === 1 &&
    type.path.segments[0] === "Self"
  );
}

/** A `Self`-rooted type decomposed: `assoc` is the projected name for
 * `Self::Assoc`, `undefined` for a bare `Self`. */
interface SelfRootedReturn {
  readonly assoc: string | undefined;
}

/** `Self`, `Self::Assoc`, or either under any number of `&`/`&mut` wrappers;
 * `undefined` for anything else. */
function selfRootedProjection(type: Parser.Type): SelfRootedReturn | undefined {
  if (type.kind === "ReferenceType") {
    return selfRootedProjection(type.referent);
  }
  if (type.kind !== "NamedType" || type.path.segments[0] !== "Self") {
    return undefined;
  }
  return { assoc: type.path.segments[1] };
}

/** A method body's trailing expression can't be structurally checked against
 * an abstract `Self` or an unresolved `Self::Assoc` projection, so the
 * return-type mismatch is suppressed rather than cascading. The check runs
 * only when the `Self`-rooted type actually resolved: a bare `Self` against a
 * nominal impl target, or a `Self::Assoc` the impl defines - checking
 * membership directly rather than inspecting the resolved type's kind, since
 * an impl may legitimately define `type Assoc = ();`. */
function returnTypeResistsBodyCheck(
  ctx: AnalysisContext,
  declaredReturnType: Parser.Type,
): boolean {
  const rooted = selfRootedProjection(declaredReturnType);
  if (rooted === undefined) return false;
  const self = currentSelfContext(ctx);
  if (self?.kind !== "Impl" || !isNominalType(self.targetType)) return true;
  return rooted.assoc !== undefined && !self.associatedTypes.has(rooted.assoc);
}

/** Shared by both `validateProjectionType` branches that search a set of
 * bound traits for one declaring `assocName` - two or more matches is
 * ambiguous either way, worded identically regardless of whether the search
 * came from `Self`'s own trait or a generic parameter's bounds. */
function emitAmbiguousAssociatedType(
  ctx: AnalysisContext,
  tokenId: number,
  assocName: string,
  matches: readonly string[],
): Semantics.Type {
  const matchList = matches.map((n) => `\`${bareTypeName(n)}\``).join(", ");
  emitError(
    ctx,
    { kind: "SemAssocTypeAmbiguous", assocName, traitList: matchList },
    tokenId,
  );
  return { kind: "UnitType", tokenId };
}

/** `HEDGE-TRAIT-005` plus the `UnitType` error-recovery placeholder - no
 * trait in the searched set declares the associated type. `message` is
 * caller-supplied because the phrasing depends on what the search was rooted
 * in (a concrete impl, a trait, a generic parameter's bounds). */
function emitUnresolvedAssociatedType(
  ctx: AnalysisContext,
  tokenId: number,
  kind: DiagnosticKind,
): Semantics.Type {
  emitError(ctx, kind, tokenId);
  return { kind: "UnitType", tokenId };
}

/** The shared tail of the two abstract projection paths (`Self::X` in a
 * trait, `T::X` for a bound parameter): search `seedTraitNames` and their
 * supertraits for the one declaring `assocName` - a lone match becomes a
 * projection node named after `projectionBaseName`, several are ambiguous,
 * none emits `notFoundMessage`. Callers differ only in the seed set and the
 * two diagnostic wordings. Never called with an empty seed set - that falls
 * through to the "unsupported qualified path" diagnostic instead. */
function resolveAbstractProjection(
  ctx: AnalysisContext,
  search: {
    readonly seedTraitNames: readonly string[];
    readonly projectionBaseName: string;
    readonly assocName: string;
    readonly tokenId: number;
    readonly notFoundKind: DiagnosticKind;
  },
): Semantics.Type {
  const { assocName, tokenId } = search;
  const result = resolveAssociatedTypeTrait(
    ctx,
    search.seedTraitNames,
    assocName,
  );
  switch (result.kind) {
    case "Ambiguous":
      return emitAmbiguousAssociatedType(
        ctx,
        tokenId,
        assocName,
        result.matches,
      );
    case "Found":
      return makeProjectionType(
        tokenId,
        result.traitName,
        assocName,
        search.projectionBaseName,
      );
    case "NotFound":
      return emitUnresolvedAssociatedType(ctx, tokenId, search.notFoundKind);
    default:
      return assertNever(result, "Unexpected associated-type search result");
  }
}

/** Builds the unresolved-projection node itself - shared by every site that
 * reaches a `Found` `AssociatedTypeSearchResult`, so the `NamedType`-shaped
 * `selfType` (see `ProjectionType`'s own doc comment) is only ever
 * constructed in one place. */
function makeProjectionType(
  tokenId: number,
  traitName: string,
  assocName: string,
  selfBaseName: string,
): Semantics.Type {
  return {
    kind: "Projection",
    tokenId,
    traitName,
    assocName,
    selfType: {
      kind: "NamedType",
      tokenId,
      path: { absolute: false, segments: [selfBaseName] },
    },
  };
}

/** `Self::assocName` when `self` is a concrete impl - direct hit on this
 * impl's own definitions, else a supertrait's own separate impl (see
 * `resolveAssociatedTypeViaSupertrait`), else the "not found" error. Split
 * out of `validateProjectionType` purely to keep that function's own
 * branching under the complexity cap - no shared behavior with anything
 * else. */
function validateSelfProjectionInImpl(
  ctx: AnalysisContext,
  self: SelfContext & { kind: "Impl" },
  assocName: string,
  tokenId: number,
): Semantics.Type {
  const resolved =
    self.associatedTypes.get(assocName) ??
    (isSome(self.traitName)
      ? resolveAssociatedTypeViaSupertrait(
          ctx,
          self.traitName.value,
          self.targetType,
          assocName,
        )
      : undefined);
  return (
    resolved ??
    emitUnresolvedAssociatedType(ctx, tokenId, {
      kind: "SemAssocTypeNotFoundOnType",
      assocName,
      typeName: describeType(self.targetType),
    })
  );
}

function emitUnsupportedQualifiedPath(
  ctx: AnalysisContext,
  tokenId: number,
): Semantics.Type {
  emitError(ctx, { kind: "SemQualifiedTypePathsUnsupported" }, tokenId);
  return { kind: "UnitType", tokenId };
}

/** `Self::assocName`, resolved against whichever trait or impl body is open
 * (`HEDGE-NAME-006` when none is). An impl that concretely defines the
 * associated type substitutes straight to it (`validateSelfProjectionInImpl`);
 * an abstract trait `Self` goes through the same trait-set search
 * `paramName::assocName` does. */
function validateSelfProjection(
  ctx: AnalysisContext,
  assocName: string,
  tokenId: number,
): Semantics.Type {
  const self = currentSelfContext(ctx);
  if (self === undefined) {
    emitError(ctx, { kind: "SemSelfOutsideTraitOrImpl" }, tokenId);
    return { kind: "UnitType", tokenId };
  }
  if (self.kind === "Impl") {
    return validateSelfProjectionInImpl(ctx, self, assocName, tokenId);
  }
  return resolveAbstractProjection(ctx, {
    seedTraitNames: [self.traitName],
    projectionBaseName: "Self",
    assocName,
    tokenId,
    notFoundKind: {
      kind: "SemAssocTypeNotFoundOnTrait",
      assocName,
      trait: bareTypeName(self.traitName),
    },
  });
}

/** `Self::assocName` or `paramName::assocName` - a projection. Only ever
 * reached from `validateNamedType` for a real 2-segment path. A base that is
 * neither `Self` nor a bound generic parameter falls through to the same
 * "unsupported qualified path" diagnostic a concrete `Foo::Bar` gets. */
function validateProjectionType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  tokenId: number,
): Semantics.Type {
  const baseName = type.path.segments[0];
  const assocName = type.path.segments[1];
  assert(
    baseName !== undefined && assocName !== undefined,
    "Projection path missing a segment",
  );

  if (baseName === "Self") {
    return validateSelfProjection(ctx, assocName, tokenId);
  }

  const bounds = isDeclaredGenericParam(ctx, baseName)
    ? declaredGenericParamBounds(ctx, baseName)
    : [];
  if (bounds.length === 0) {
    return emitUnsupportedQualifiedPath(ctx, tokenId);
  }
  return resolveAbstractProjection(ctx, {
    seedTraitNames: bounds,
    projectionBaseName: baseName,
    assocName,
    tokenId,
    notFoundKind: {
      kind: "SemAssocTypeNotFoundAmongBounds",
      assocName,
      baseName,
    },
  });
}

/** Resolves each of a struct/enum reference's own type arguments, emitting
 * their diagnostics and returning the resolved list so the caller can
 * attach it to the returned `StructType`/`EnumType`'s own `typeArguments`. */
function validateTypeArguments(
  ctx: AnalysisContext,
  typeArguments: readonly Parser.Type[],
): readonly Semantics.Type[] {
  return typeArguments.map((arg) => validateSlice1Type(ctx, arg, arg.tokenId));
}

/** Attaches a resolved type-argument list to a struct/enum's own type,
 * leaving any other `Semantics.Type` kind untouched. */
function withTypeArguments(
  type: Semantics.Type,
  typeArguments: readonly Semantics.Type[],
): Semantics.Type {
  return type.kind === "StructType" || type.kind === "EnumType"
    ? { ...type, typeArguments }
    : type;
}

/** Rejects a nominal type reference (`Wrapper<i32, str>`) whose own
 * type-argument count doesn't fit the struct/enum's declared parameters,
 * accounting for any trailing ones with a default - mirrors
 * `checkTraitArgCount`'s identical need for a trait reference. */
function checkNominalArgCount(
  ctx: AnalysisContext,
  name: string,
  supplied: number,
  tokenId: number,
): void {
  const decl = lookupStruct(ctx, name) ?? lookupEnum(ctx, name);
  if (decl === undefined) return;
  const declared = decl.generics.length;
  const required = decl.generics.filter(
    (paramName) => !decl.genericParamDefaults.has(paramName),
  ).length;
  if (supplied > declared || supplied < required) {
    emitError(
      ctx,
      { kind: "SemTypeArgCountMismatch", name, declared, supplied },
      tokenId,
    );
  }
}

/** Fills in any trailing generic parameter(s) a reference to `decl` omits
 * (`Marker` against `struct Marker<T = i32>`, or a declared bound `T: Thing`
 * against `trait Thing<U = i32>`) with their own declared default,
 * substituted against whatever earlier parameters the same reference did
 * supply (`bindingOrDefault`'s own forward-substitution rule) - so an
 * omitted-default reference and its fully explicit spelling resolve to the
 * identical `typeArguments` list, instead of comparing unequal via
 * `typesEqual`'s structural check (a nominal type reference) or being
 * treated as an unparameterized request that matches any instantiation (a
 * trait bound, via `materializeTraitTypeArguments` below). A no-op once
 * every declared parameter is already supplied. */
function materializeTrailingGenericDefaults(
  decl: {
    readonly generics: readonly string[];
    readonly genericParamDefaults: ReadonlyMap<string, Semantics.Type>;
  },
  typeArguments: readonly Semantics.Type[],
  tokenId: number,
): readonly Semantics.Type[] {
  if (typeArguments.length >= decl.generics.length) return typeArguments;
  const bindings: GenericBindings = new Map();
  for (const [i, name] of decl.generics
    .slice(0, typeArguments.length)
    .entries()) {
    const type = typeArguments[i];
    if (type !== undefined) bindings.set(name, { type, tokenId });
  }
  const result: Semantics.Type[] = [...typeArguments];
  for (const name of decl.generics.slice(typeArguments.length)) {
    const binding = bindingOrDefault(
      name,
      decl.genericParamDefaults,
      bindings,
      tokenId,
    );
    if (binding === undefined) break;
    result.push(binding.type);
  }
  return result;
}

function validateNamedType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  tokenId: number,
): Semantics.Type {
  if (type.path.segments.length === 2) {
    return validateProjectionType(ctx, type, tokenId);
  }
  if (type.path.segments.length !== 1) {
    emitError(ctx, { kind: "SemQualifiedTypePathsUnsupported" }, tokenId);
    return { kind: "UnitType", tokenId };
  }
  const name = type.path.segments[0];
  assert(name !== undefined, "Name segment missing");
  if (name === "Self") {
    const self = currentSelfContext(ctx);
    if (self === undefined) {
      emitError(ctx, { kind: "SemSelfOutsideTraitOrImpl" }, tokenId);
      return { kind: "UnitType", tokenId };
    }
    return self.kind === "Impl"
      ? self.targetType
      : {
          kind: "NamedType",
          tokenId,
          path: { absolute: false, segments: ["Self"] },
        };
  }
  if (isDeclaredGenericParam(ctx, name)) {
    if (type.typeArguments.length > 0) {
      emitError(ctx, { kind: "SemGenericTypeParamNoArguments", name }, tokenId);
      return { kind: "UnitType", tokenId };
    }
    return resolveDeclaredGenericParam(ctx, name, tokenId, type.path);
  }
  const prim = namedTypeToPrimitive(name);
  if (isSome(prim)) {
    return prim.value;
  }
  const resolved = lookupStructOrEnumType(ctx, name);
  if (resolved !== undefined) {
    checkNominalArgCount(ctx, name, type.typeArguments.length, tokenId);
    const suppliedTypeArguments = validateTypeArguments(
      ctx,
      type.typeArguments,
    );
    const decl = lookupStruct(ctx, name) ?? lookupEnum(ctx, name);
    const typeArguments =
      decl === undefined
        ? suppliedTypeArguments
        : materializeTrailingGenericDefaults(
            decl,
            suppliedTypeArguments,
            tokenId,
          );
    return withTypeArguments(resolved, typeArguments);
  }
  emitError(ctx, { kind: "SemCannotFindType", name }, tokenId);
  return { kind: "UnitType", tokenId };
}

/** Whether `elementType` is a bare declared generic parameter with no type
 * arguments - the shape that, as an array's element type behind a
 * reference, combines two individually-supported single hops (`&T`,
 * `[T; N]`) that are deliberately not supported together, since each hop's
 * own call-site inference/substitution only ever unwraps one level. Returns
 * the parameter's name when it matches, so the caller can reject the
 * combined shape deliberately instead of letting the ordinary recursive
 * resolution silently accept it. */
function bareGenericArrayElementName(
  ctx: AnalysisContext,
  elementType: Parser.Type,
): Option<string> {
  if (
    elementType.kind !== "NamedType" ||
    elementType.path.segments.length !== 1 ||
    elementType.typeArguments.length > 0
  ) {
    return none();
  }
  const name = elementType.path.segments[0];
  return name !== undefined && isDeclaredGenericParam(ctx, name)
    ? some(name)
    : none();
}

/**
 * `validateSlice1Type`'s own `ReferenceType` case for a referent that's
 * itself an `ArrayType` - split out so the array's length can be folded
 * exactly once. Folding it here first (rather than deferring to a plain
 * recursive call into the `ArrayType` case) means a malformed length
 * (undeclared name, non-constant expression) gets its own specific
 * diagnostic even when the element is also the deliberately-unsupported
 * generic-behind-reference shape - reporting the combined-shape rejection
 * on top would both be a real cascade and hide the array's own genuine
 * problem behind an unrelated one.
 */
function validateReferenceToArrayType(
  ctx: AnalysisContext,
  type: Parser.ReferenceType,
  arrayReferent: Parser.ArrayType,
  tokenId: number,
): Semantics.Type {
  const genericElementName = bareGenericArrayElementName(
    ctx,
    arrayReferent.elementType,
  );
  if (isSome(genericElementName)) {
    // The length is folded before this rejection, deliberately - a
    // malformed length gets its own specific diagnostic, and the
    // behind-reference rejection isn't added on top of it once that's
    // already reported. A non-generic element (below) skips this ordering
    // entirely and validates unconditionally, matching plain array
    // validation.
    if (!isSome(foldArrayLength(ctx, arrayReferent.length))) {
      return { kind: "UnitType", tokenId };
    }
    emitError(
      ctx,
      {
        kind: "SemGenericArrayElementBehindReference",
        name: genericElementName.value,
      },
      tokenId,
    );
    return { kind: "UnitType", tokenId };
  }
  const elementType = validateSlice1Type(
    ctx,
    arrayReferent.elementType,
    arrayReferent.elementType.tokenId,
  );
  const length = foldArrayLength(ctx, arrayReferent.length);
  return isSome(length)
    ? {
        kind: "ReferenceType",
        tokenId,
        mutable: type.mutable,
        referent: { kind: "ArrayType", elementType, length: length.value },
      }
    : { kind: "UnitType", tokenId };
}

function validateSlice1Type(
  ctx: AnalysisContext,
  type: Parser.Type,
  tokenId: number,
): Semantics.Type {
  switch (type.kind) {
    case "NamedType":
      return validateNamedType(ctx, type, tokenId);
    case "UnitType":
      return type;
    case "ReferenceType": {
      if (type.referent.kind === "ArrayType") {
        return validateReferenceToArrayType(ctx, type, type.referent, tokenId);
      }
      return {
        kind: "ReferenceType",
        tokenId,
        mutable: type.mutable,
        referent: validateSlice1Type(ctx, type.referent, type.referent.tokenId),
      };
    }
    case "ArrayType": {
      const elementType = validateSlice1Type(
        ctx,
        type.elementType,
        type.elementType.tokenId,
      );
      const length = foldArrayLength(ctx, type.length);
      return isSome(length)
        ? { kind: "ArrayType", elementType, length: length.value }
        : { kind: "UnitType", tokenId };
    }
    case "DynType":
      return validateDynType(ctx, type, tokenId);
    default:
      assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function validateDynType(
  ctx: AnalysisContext,
  type: Parser.DynType,
  tokenId: number,
): Semantics.Type {
  const bareName = type.bound.path.segments.at(-1) ?? "";
  const traitId = lookupTrait(ctx, bareName);
  const registered =
    traitId === undefined ? undefined : ctx.traitRegistry.get(traitId);
  if (registered === undefined || traitId === undefined) {
    const namesSomethingElse =
      isSome(namedTypeToPrimitive(bareName)) ||
      lookupStructOrEnumType(ctx, bareName) !== undefined;
    emitError(
      ctx,
      namesSomethingElse
        ? { kind: "SemNameIsNotATrait", name: bareName }
        : { kind: "SemCannotFindTrait", name: bareName },
      tokenId,
    );
    return { kind: "UnitType", tokenId };
  }
  if (isSome(registered.notObjectSafe)) {
    emitError(
      ctx,
      notObjectSafeKind(bareName, registered.notObjectSafe.value),
      tokenId,
    );
    return { kind: "UnitType", tokenId };
  }
  return { kind: "DynType", tokenId, traitId };
}

function notObjectSafeKind(
  traitName: string,
  offender: SelfArgMethod,
): DiagnosticKind {
  const method =
    offender.declaringTrait === traitName
      ? `method \`${offender.methodName}\``
      : `supertrait \`${offender.declaringTrait}\`'s method \`${offender.methodName}\``;
  return { kind: "SemTraitNotObjectSafe", trait: traitName, offender: method };
}

/** Maps a resolved declared type to the width const-folding wraps/rounds at; `none()` for a non-numeric type. */
// eslint-disable-next-line complexity -- This is a routing function
function foldWidthOf(type: Semantics.Type): Option<FoldWidth> {
  switch (type.kind) {
    case "PrimitiveI8Type":
      return some({ kind: "signed", bits: 8 });
    case "PrimitiveI16Type":
      return some({ kind: "signed", bits: 16 });
    case "PrimitiveI32Type":
    case "PrimitiveIsizeType":
      return some({ kind: "signed", bits: 32 });
    case "PrimitiveU8Type":
      return some({ kind: "unsigned", bits: 8 });
    case "PrimitiveU16Type":
      return some({ kind: "unsigned", bits: 16 });
    case "PrimitiveU32Type":
    case "PrimitiveUsizeType":
      return some({ kind: "unsigned", bits: 32 });
    case "PrimitiveI64Type":
      return some({ kind: "bigint", signed: true });
    case "PrimitiveU64Type":
      return some({ kind: "bigint", signed: false });
    case "PrimitiveF32Type":
      return some({ kind: "float", bits: 32 });
    case "PrimitiveF64Type":
      return some({ kind: "float", bits: 64 });
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
    case "NamedType":
    case "UnitType":
    case "StructType":
    case "EnumType":
    case "FunctionType":
    case "ReferenceType":
    case "ArrayType":
    case "Projection":
    case "DynType":
      return none();
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function valueMatchesDeclaredType(
  value: Semantics.ConstValue,
  declaredType: Semantics.Type,
): boolean {
  const width = foldWidthOf(declaredType);
  switch (value.kind) {
    case "Int":
      return isSome(width) && width.value.kind !== "float";
    case "Float":
      return isSome(width) && width.value.kind === "float";
    case "Bool":
      return declaredType.kind === "PrimitiveBooleanType";
    case "Char":
      return declaredType.kind === "PrimitiveCharType";
    case "Str":
      return declaredType.kind === "PrimitiveStringType";
    default:
      return assertNever(
        value,
        `Unexpected const value: ${JSON.stringify(value)}`,
      );
  }
}

/**
 * Builds the literal `Semantics.Expression` a const reference is inlined to
 * - a non-pub const has no runtime storage (spec 0008), so every reference
 * site becomes this literal directly rather than a `PathExpression`. Also
 * reused by `jsim.ts` for a `pub const`'s own exported JS value - unlike a
 * reference site, a `pub const` still needs one real runtime binding, since
 * a plain-JS (non-Hedge) consumer importing it has no inlining of its own.
 */
export function constValueToLiteralExpression(
  value: Semantics.ConstValue,
  type: Semantics.Type,
  tokenId: number,
): Semantics.Expression {
  switch (value.kind) {
    case "Int": {
      const negative = value.value < 0n;
      const literal: Semantics.IntLiteral = {
        kind: "IntLiteral",
        tokenId,
        value: (negative ? -value.value : value.value).toString(),
        base: 10,
        suffix: none(),
        type,
      };
      return negative
        ? {
            kind: "UnaryExpression",
            tokenId,
            operator: "Neg",
            operand: literal,
            type,
          }
        : literal;
    }
    case "Float": {
      const negative = value.value < 0 || Object.is(value.value, -0);
      const literal: Semantics.FloatLiteral = {
        kind: "FloatLiteral",
        tokenId,
        value: String(Math.abs(value.value)),
        suffix: none(),
        type,
      };
      return negative
        ? {
            kind: "UnaryExpression",
            tokenId,
            operator: "Neg",
            operand: literal,
            type,
          }
        : literal;
    }
    case "Bool":
      return { kind: "BoolLiteral", tokenId, value: value.value, type };
    case "Char":
      return { kind: "CharLiteral", tokenId, value: value.value, type };
    case "Str":
      return { kind: "StringLiteral", tokenId, value: value.value, type };
    default:
      return assertNever(
        value,
        `Unexpected const value: ${JSON.stringify(value)}`,
      );
  }
}

/** Innermost-to-outermost frame index declaring `name`, or -1 if none does. */
function findConstFrameIndex(ctx: AnalysisContext, name: string): number {
  return frameIndexOf(ctx, name, (frame) => frame.constDecls);
}

/**
 * Innermost frame index where `name` resolves as an ordinary binding
 * (let/param/function/static), or -1. Comparing this against
 * `findConstFrameIndex`'s result tells `analyzeConstReference` whether a
 * closer ordinary binding shadows an outer const of the same name - a
 * const's own name is never `bind()`-ed into `vars`, so without this check
 * a same-named parameter or local `let` would be silently ignored in favor
 * of the const's inlined value. Both indices address the same `frames`
 * stack, so they are directly comparable by construction.
 */
function scopeFrameIndexOf(ctx: AnalysisContext, name: string): number {
  return frameIndexOf(ctx, name, (frame) => frame.vars);
}

function findStaticFrameIndex(ctx: AnalysisContext, name: string): number {
  return frameIndexOf(ctx, name, (frame) => frame.staticTypes);
}

/** The declared type `registerConstsAndStatics` already resolved for a static - avoids re-validating it (and re-diagnosing a bad type) in `analyzeStaticDecl`. */
function resolveStaticType(ctx: AnalysisContext, name: string): Semantics.Type {
  const frameIndex = findStaticFrameIndex(ctx, name);
  assert(
    frameIndex >= 0,
    `resolveStaticType called for undeclared static \`${name}\``,
  );
  const type = ctx.frames[frameIndex]?.staticTypes.get(name);
  assert(
    type !== undefined,
    `resolveStaticType found no type for \`${name}\` in its own frame`,
  );
  return type;
}

/**
 * Resolves a bare-identifier reference inside a const-folded expression to
 * another const's value, a "references a static" rejection, or "undeclared"
 * - cycle-safe via `ctx.constResolving`. Shared by `resolveConstDecl`'s own
 * initializer fold and, later, array-length const-folding for `[T; N]`.
 */
function resolveConstRef(
  ctx: AnalysisContext,
  name: string,
  tokenId: number,
): ConstFoldOutcome {
  if (ctx.constResolving.has(name)) {
    emitError(ctx, { kind: "SemConstDefinedInTermsOfItself", name }, tokenId);
    return { kind: "AlreadyDiagnosed", tokenId };
  }
  const scopeFrameIndex = scopeFrameIndexOf(ctx, name);
  if (resolvesToConst(ctx, name)) {
    const entry = resolveConstDecl(ctx, name);
    return isSome(entry.value)
      ? { kind: "Ok", value: entry.value.value }
      : { kind: "AlreadyDiagnosed", tokenId };
  }
  if (scopeFrameIndex >= 0) {
    // Shadowed by (or resolves only to) an ordinary binding - a function,
    // parameter, or `let` - none of which is usable in a constant
    // expression.
    return { kind: "NotFoldable", tokenId };
  }
  if (findStaticFrameIndex(ctx, name) >= 0) {
    return { kind: "NotFoldable", tokenId };
  }
  return { kind: "Undeclared", tokenId, name };
}

/** The value a const's initializer folded to, reporting why when there is
 * none. */
function acceptConstFold(
  ctx: AnalysisContext,
  name: string,
  declaredType: Semantics.Type,
  outcome: ConstFoldOutcome,
  initializerTokenId: number,
): Option<Semantics.ConstValue> {
  let value: Option<Semantics.ConstValue> = none();
  switch (outcome.kind) {
    case "Ok":
      if (valueMatchesDeclaredType(outcome.value, declaredType)) {
        value = some(outcome.value);
      } else {
        emitError(
          ctx,
          {
            kind: "SemConstInitializerTypeMismatch",
            name,
            declaredType: describeType(declaredType),
          },
          initializerTokenId,
        );
      }
      break;
    case "NotFoldable":
      emitError(
        ctx,
        { kind: "SemConstInitializerNotConstExpr", name },
        outcome.tokenId,
      );
      break;
    case "DivideByZero":
      emitError(ctx, { kind: "SemConstDivideByZero" }, outcome.tokenId);
      break;
    case "InvalidShift":
      emitError(ctx, { kind: "SemConstShiftOutOfRange" }, outcome.tokenId);
      break;
    case "Undeclared":
      emitError(
        ctx,
        { kind: "SemCannotFindName", name: outcome.name },
        outcome.tokenId,
      );
      break;
    case "AlreadyDiagnosed":
      // The failure was already reported where it actually happened (the
      // cycle's own reference, or a broken dependency) - no new diagnostic.
      break;
    default:
      assertNever(
        outcome,
        `Unexpected fold outcome: ${JSON.stringify(outcome)}`,
      );
  }
  return value;
}

/**
 * Resolves (and memoizes) a const's folded value, in whichever scope frame
 * innermost-shadows `name`. Safe to call in any order - forward references
 * and const-to-const chains resolve recursively via `resolveConstRef`, with
 * `ctx.constResolving` guarding against cycles. Emits exactly one diagnostic
 * for a genuinely broken const, at the point the problem actually is;
 * anything that transitively depends on a broken const inherits
 * `value: none()` silently (no cascade).
 */
function resolveConstDecl(ctx: AnalysisContext, name: string): ConstEntry {
  const frameIndex = findConstFrameIndex(ctx, name);
  assert(
    frameIndex >= 0,
    `resolveConstDecl called for undeclared const \`${name}\``,
  );
  const valueFrame = ctx.frames[frameIndex]?.constValues;
  assert(valueFrame !== undefined, "const value scope frame missing");

  const cached = valueFrame.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const decl = ctx.frames[frameIndex]?.constDecls.get(name);
  assert(
    decl !== undefined,
    `resolveConstDecl found no decl for \`${name}\` in its own frame`,
  );

  // A local const is its own item, not a closure - it doesn't inherit an
  // enclosing function's generics any more than a nested fn/struct/enum
  // does (see genericParamStack's own doc comment).
  pushGenericParams(ctx, []);
  const declaredType = validateSlice1Type(ctx, decl.type, decl.type.tokenId);
  popGenericParams(ctx);
  const width = foldWidthOf(declaredType);
  ctx.constResolving.add(name);
  const outcome = foldConstExpression(
    decl.value,
    width,
    (refName, refTokenId) => resolveConstRef(ctx, refName, refTokenId),
  );
  ctx.constResolving.delete(name);

  const value = acceptConstFold(
    ctx,
    name,
    declaredType,
    outcome,
    decl.value.tokenId,
  );

  const entry: ConstEntry = { declaredType, value };
  valueFrame.set(name, entry);
  return entry;
}

/**
 * Whether `name` resolves to a declared const rather than an ordinary binding.
 * A const's own name is never `bind()`-ed into `vars`, so any ordinary binding
 * found in the same frame or a closer one is a shadowing `let`/param/function.
 */
function resolvesToConst(ctx: AnalysisContext, name: string): boolean {
  const constFrameIndex = findConstFrameIndex(ctx, name);
  return constFrameIndex >= 0 && scopeFrameIndexOf(ctx, name) < constFrameIndex;
}

/**
 * If `path` is a single-segment reference to a declared const, resolves and
 * inlines it - `none()` for anything else (a static, a function, an
 * undeclared name, a multi-segment path), so the caller falls back to
 * ordinary `analyzePath` scope resolution.
 */
function analyzeConstReference(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
): Option<Semantics.Expression> {
  if (path.path.absolute || path.path.segments.length !== 1) {
    return none();
  }
  const name = path.path.segments[0];
  if (name === undefined) {
    return none();
  }
  if (!resolvesToConst(ctx, name)) {
    // Not a const, or a let/param/function in the same or a closer frame
    // shadows it - fall back to ordinary scope resolution instead of
    // inlining the const's value.
    return none();
  }
  const entry = resolveConstDecl(ctx, name);
  return isSome(entry.value)
    ? some(
        constValueToLiteralExpression(
          entry.value.value,
          entry.declaredType,
          path.tokenId,
        ),
      )
    : some({ ...path, type: { kind: "UnitType", tokenId: path.tokenId } });
}

/**
 * Whether `name` resolves (innermost-first, matching `resolve()`'s own
 * search order) to a static's binding specifically, not a same-named local
 * variable shadowing it. A static is only ever declared at the top level,
 * which holds no `let`/param, so a `staticTypes` entry in the frame where
 * `name` is first found in `vars` means that binding is the static. This
 * stops holding if a static can ever share a frame with a `let`/param.
 */
function resolvedNameIsStatic(ctx: AnalysisContext, name: string): boolean {
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    const frame = ctx.frames[i];
    if (frame?.vars.has(name) === true) {
      return frame.staticTypes.has(name);
    }
  }
  return false;
}

/**
 * If `path` is a single-segment reference to a static (and not shadowed by
 * a same-named local), rewrites it into a zero-argument call to the
 * static's own name - a static has no plain-value JS binding (it's a
 * lazily-initialized accessor function, see `codegen/generator.ts`), so
 * every reference site needs to *call* it. Reuses the ordinary
 * `CallExpression` lowering/codegen path entirely; no new AST node needed.
 * `none()` for anything else, so the caller falls back to `analyzePath`.
 */
function analyzeStaticReference(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
): Option<Semantics.Expression> {
  if (path.path.absolute || path.path.segments.length !== 1) {
    return none();
  }
  const name = path.path.segments[0];
  if (name === undefined || !resolvedNameIsStatic(ctx, name)) {
    return none();
  }
  const resolved = resolve(ctx, name);
  if (!isSome(resolved)) {
    return none();
  }
  const type = resolved.value.type;
  const callee: Semantics.PathExpression = {
    kind: "PathExpression",
    tokenId: path.tokenId,
    path: path.path,
    type,
  };
  return some({
    kind: "CallExpression",
    tokenId: path.tokenId,
    callee,
    arguments: [],
    type,
  });
}

/**
 * A type's scope-qualified name. The declaring identifier's own `tokenId`
 * disambiguates two same-named declarations - a purely structural identity
 * assigned at parse time, so it distinguishes shadowed declarations at any
 * depth *and* same-depth siblings alike (frame depth alone conflated two
 * sibling blocks each declaring their own same-named local type, since both
 * see the same `ctx.frames.length` at declaration time).
 */
function scopedTypeName(nameTokenId: number, name: string): string {
  return `scoped(${nameTokenId})::${name}`;
}

/** Warns when a new struct/enum declaration shadows an outer one already
 * visible in an enclosing frame - matching `HEDGE-LINT-002`'s existing
 * precedent for a shadowed generic parameter. `relatedSpans` names the
 * shadowed declaration and any impl already registered against the
 * shadowing one, since that combination is exactly what makes shadowing
 * easy to get wrong (a value of the shadowing type carries a different
 * trait impl set than a same-named value from the outer scope would). */
function warnIfShadowsOuterDeclaration(
  ctx: AnalysisContext,
  kindLabel: "struct" | "enum",
  name: string,
  tokenId: number,
  ownIdentity: string,
  outerTokenId: number | undefined,
): void {
  if (outerTokenId === undefined) return;
  const relatedSpans = [
    ...relatedSpanAt(ctx, outerTokenId, { kind: "LabelShadowedDeclaration" }),
    ...ctx.implRegistry
      .filter((impl) => impl.targetTypeName === ownIdentity)
      .flatMap((impl) =>
        relatedSpanAt(ctx, impl.tokenId, {
          kind: "LabelImplForThisDeclaration",
        }),
      ),
  ];
  emitWarning(
    ctx,
    { kind: "SemDeclarationShadowsOuter", declKind: kindLabel, name },
    tokenId,
    relatedSpans,
  );
}

/**
 * Names first, then bodies. Resolving a type reference needs only the
 * declaration's own `type`, which its name alone determines, so the split is
 * what lets types be declared in any order and refer to each other.
 */
/** A struct known by name and identity only, for resolving a reference to it
 * before its body is analyzed. */
function structPlaceholder(
  item: Parser.StructDecl,
  type: Semantics.StructType,
): Semantics.StructDecl {
  return {
    ...item,
    name: { ...item.name, type },
    generics: genericParamNames(item.generics),
    genericParamDefaults: new Map(),
    body: { kind: "Unit" },
    attributes: [],
    type,
  };
}

function structTypeOf(name: string, tokenId: number): Semantics.StructType {
  return {
    kind: "StructType",
    name: scopedTypeName(tokenId, name),
    typeArguments: [],
  };
}

function declareStructName(
  ctx: AnalysisContext,
  frame: ScopeFrame,
  item: Parser.StructDecl,
): void {
  if (frame.types.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "struct",
        name: item.name.text,
      },
      item.name.tokenId,
    );
    return;
  }
  checkGenericDefaultForwardReferences(ctx, item.generics);
  const type = structTypeOf(item.name.text, item.name.tokenId);
  warnIfShadowsOuterDeclaration(
    ctx,
    "struct",
    item.name.text,
    item.name.tokenId,
    type.name,
    lookupStruct(ctx, item.name.text)?.name.tokenId,
  );
  frame.types.set(item.name.text, structPlaceholder(item, type));
}

/** A enum known by name and identity only, for resolving a reference to it
 * before its body is analyzed. */
function enumPlaceholder(
  item: Parser.EnumDecl,
  type: Semantics.EnumType,
): Semantics.EnumDecl {
  return {
    ...item,
    name: { ...item.name, type },
    generics: genericParamNames(item.generics),
    genericParamDefaults: new Map(),
    variants: [],
    attributes: [],
    type,
  };
}

function enumTypeOf(name: string, tokenId: number): Semantics.EnumType {
  return {
    kind: "EnumType",
    name: scopedTypeName(tokenId, name),
    typeArguments: [],
  };
}

function declareEnumName(
  ctx: AnalysisContext,
  frame: ScopeFrame,
  item: Parser.EnumDecl,
): void {
  if (frame.enums.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "enum",
        name: item.name.text,
      },
      item.name.tokenId,
    );
    return;
  }
  checkGenericDefaultForwardReferences(ctx, item.generics);
  const type = enumTypeOf(item.name.text, item.name.tokenId);
  warnIfShadowsOuterDeclaration(
    ctx,
    "enum",
    item.name.text,
    item.name.tokenId,
    type.name,
    lookupEnum(ctx, item.name.text)?.name.tokenId,
  );
  frame.enums.set(item.name.text, enumPlaceholder(item, type));
}

function declareTraitName(
  ctx: AnalysisContext,
  frame: ScopeFrame,
  item: Parser.TraitDecl,
): void {
  if (frame.traits.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "trait",
        name: item.name.text,
      },
      item.name.tokenId,
    );
    return;
  }
  checkGenericDefaultForwardReferences(ctx, item.generics);
  frame.traits.set(item.name.text, item.name.tokenId);
}

function registerTypeDecls(
  ctx: AnalysisContext,
  items: readonly (Parser.Item | Parser.Statement)[],
): void {
  registerTypeNames(ctx, items);
  registerTypeBodies(ctx, items);
}

function registerTypeNames(
  ctx: AnalysisContext,
  items: readonly (Parser.Item | Parser.Statement)[],
): void {
  const frame = currentFrame(ctx);
  for (const item of items) {
    if (item.kind === "Struct") {
      declareStructName(ctx, frame, item);
    } else if (item.kind === "Enum") {
      declareEnumName(ctx, frame, item);
    } else if (item.kind === "Trait") {
      declareTraitName(ctx, frame, item);
    }
  }
}

function registerTypeBodies(
  ctx: AnalysisContext,
  items: readonly (Parser.Item | Parser.Statement)[],
): void {
  const frame = currentFrame(ctx);
  // Defaults first, in dependency order, so every field and variant below
  // reads each type's final defaults; the bodies themselves keep source
  // order, since a field's own prerequisites are not default dependencies.
  for (const slot of orderDefaultSlots(ctx, items)) {
    installGenericParamDefault(ctx, slot);
  }
  // A declaration that lost the duplicate check is skipped rather than
  // overwriting the one that won it; `tokenId` distinguishes them, since
  // they share a name.
  for (const item of items) {
    if (item.kind === "Struct") {
      if (frame.types.get(item.name.text)?.name.tokenId === item.name.tokenId) {
        frame.types.set(item.name.text, analyzeStruct(ctx, item));
      }
    } else if (item.kind === "Enum") {
      if (frame.enums.get(item.name.text)?.name.tokenId === item.name.tokenId) {
        frame.enums.set(item.name.text, analyzeEnum(ctx, item));
      }
    }
  }
}

type DefaultedTypeDecl = Parser.StructDecl | Parser.EnumDecl;

/** One generic parameter's default, the unit the default ordering works in:
 * a reference that supplies some arguments reads only the defaults of the
 * parameters it omits, so a declaration's other defaults are not
 * dependencies. */
interface DefaultSlot {
  readonly declaration: DefaultedTypeDecl;
  readonly name: string;
  readonly position: number;
  readonly defaultType: Parser.Type;
}

interface DefaultSlotScope {
  readonly slotsFor: (name: string) => readonly DefaultSlot[];
  readonly own: ReadonlySet<string>;
}

interface DeclaredSlots {
  readonly declaration: DefaultedTypeDecl;
  readonly slots: readonly DefaultSlot[];
}

function defaultSlotsOf(
  declaration: DefaultedTypeDecl,
): readonly DefaultSlot[] {
  const slots: DefaultSlot[] = [];
  let position = 0;
  for (const param of declaration.generics) {
    if (param.kind !== "TypeParam") continue;
    if (isSome(param.default)) {
      slots.push({
        declaration,
        name: param.name.text,
        position,
        defaultType: param.default.value,
      });
    }
    position += 1;
  }
  return slots;
}

/** Resolves one default and adds it to its declaration's placeholder in the
 * current frame, so a default that names the declaration reads it. */
function installGenericParamDefault(
  ctx: AnalysisContext,
  slot: DefaultSlot,
): void {
  const frame = currentFrame(ctx);
  const { declaration } = slot;
  pushGenericParams(ctx, declaration.generics);
  const resolved = resolveSlice1Type(
    ctx,
    slot.defaultType,
    slot.defaultType.tokenId,
  );
  popGenericParams(ctx);
  const entry: readonly [string, Semantics.Type] = [slot.name, resolved];
  if (declaration.kind === "Struct") {
    const placeholder = frame.types.get(declaration.name.text);
    if (placeholder !== undefined) {
      frame.types.set(declaration.name.text, {
        ...placeholder,
        genericParamDefaults: new Map([
          ...placeholder.genericParamDefaults,
          entry,
        ]),
      });
    }
    return;
  }
  const placeholder = frame.enums.get(declaration.name.text);
  if (placeholder !== undefined) {
    frame.enums.set(declaration.name.text, {
      ...placeholder,
      genericParamDefaults: new Map([
        ...placeholder.genericParamDefaults,
        entry,
      ]),
    });
  }
}

/** The defaults, of other declarations or this one, that `slot`'s default
 * reads, in first-mention order. A reference supplying every argument reads
 * none of the named declaration's defaults, so it is not a dependency,
 * though its arguments are still searched. */
function defaultSlotDependencies(
  slot: DefaultSlot,
  slotsFor: (name: string) => readonly DefaultSlot[],
): readonly DefaultSlot[] {
  const own = new Set(genericParamNames(slot.declaration.generics));
  const consumed = new Set<DefaultSlot>();
  collectConsumedDefaults(slot.defaultType, { slotsFor, own }, consumed);
  return [...consumed];
}

function collectConsumedDefaults(
  type: Parser.Type,
  scope: DefaultSlotScope,
  consumed: Set<DefaultSlot>,
): void {
  switch (type.kind) {
    case "NamedType":
      recordConsumedDefaults(type, scope, consumed);
      for (const arg of type.typeArguments) {
        collectConsumedDefaults(arg, scope, consumed);
      }
      return;
    case "ReferenceType":
      collectConsumedDefaults(type.referent, scope, consumed);
      return;
    case "ArrayType":
      collectConsumedDefaults(type.elementType, scope, consumed);
      return;
    case "UnitType":
      return;
    case "DynType":
      for (const arg of type.bound.typeArguments) {
        collectConsumedDefaults(arg, scope, consumed);
      }
      return;
    default:
      assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** Adds the defaults of the parameters `type` omits from the declaration it
 * names. */
function recordConsumedDefaults(
  type: Parser.NamedType,
  scope: DefaultSlotScope,
  consumed: Set<DefaultSlot>,
): void {
  const name =
    type.path.segments.length === 1 ? type.path.segments[0] : undefined;
  if (name === undefined || scope.own.has(name)) return;
  for (const slot of scope.slotsFor(name)) {
    if (slot.position >= type.typeArguments.length) consumed.add(slot);
  }
}

/** Every generic default of the structs and enums in `items`, ordered after
 * each default it reads, so a default resolves against the named
 * declaration's own final defaults instead of its name-only placeholder
 * (`Outer<T = Inner>` with `Inner<U = i32>` declared later). A default that
 * leads back to itself is reported once, on the declaration the cycle
 * re-enters. */
function orderDefaultSlots(
  ctx: AnalysisContext,
  items: readonly (Parser.Item | Parser.Statement)[],
): readonly DefaultSlot[] {
  const structs = new Map<string, DeclaredSlots>();
  const enums = new Map<string, DeclaredSlots>();
  const roots: DefaultSlot[] = [];
  for (const item of items) {
    if (!isRegisteredTypeDecl(ctx, item)) continue;
    const slots = defaultSlotsOf(item);
    roots.push(...slots);
    (item.kind === "Struct" ? structs : enums).set(item.name.text, {
      declaration: item,
      slots,
    });
  }
  const slotsFor = (name: string): readonly DefaultSlot[] =>
    isSome(namedTypeToPrimitive(name))
      ? []
      : slotsOfResolvedName(name, {
          struct: { found: lookupStruct(ctx, name), declared: structs },
          enum: { found: lookupEnum(ctx, name), declared: enums },
        });
  const ordered: DefaultSlot[] = [];
  const placed = new Set<DefaultSlot>();
  const inProgress = new Set<DefaultSlot>();
  const reported = new Set<DefaultedTypeDecl>();
  const place = (slot: DefaultSlot): void => {
    if (placed.has(slot)) return;
    placed.add(slot);
    inProgress.add(slot);
    for (const dependency of defaultSlotDependencies(slot, slotsFor)) {
      if (!inProgress.has(dependency)) {
        place(dependency);
      } else if (!reported.has(dependency.declaration)) {
        reported.add(dependency.declaration);
        emitError(
          ctx,
          {
            kind: "SemGenericDefaultCycle",
            typeName: dependency.declaration.name.text,
            throughName: slot.declaration.name.text,
          },
          dependency.declaration.name.tokenId,
        );
      }
    }
    inProgress.delete(slot);
    ordered.push(slot);
  };
  for (const slot of roots) place(slot);
  return ordered;
}

/** The defaults of the declaration `name` resolves to, which is a struct
 * before an enum exactly as `resolveNamedType` picks one (a primitive name
 * is settled before either, by the caller). A name resolving to
 * a declaration of an enclosing scope has no slots here. */
function slotsOfResolvedName(
  name: string,
  candidates: {
    readonly struct: ResolvedCandidate;
    readonly enum: ResolvedCandidate;
  },
): readonly DefaultSlot[] {
  const { found, declared } =
    candidates.struct.found !== undefined ? candidates.struct : candidates.enum;
  if (found === undefined) return [];
  const entry = declared.get(name);
  return entry?.declaration.name.tokenId === found.name.tokenId
    ? entry.slots
    : [];
}

interface ResolvedCandidate {
  readonly found: Semantics.StructDecl | Semantics.EnumDecl | undefined;
  readonly declared: ReadonlyMap<string, DeclaredSlots>;
}

/** Whether `item` is the struct or enum that won its name's duplicate
 * check in the current frame, which is the only declaration whose body is
 * ever resolved. */
function isRegisteredTypeDecl(
  ctx: AnalysisContext,
  item: Parser.Item | Parser.Statement,
): item is DefaultedTypeDecl {
  const frame = currentFrame(ctx);
  if (item.kind === "Struct") {
    return frame.types.get(item.name.text)?.name.tokenId === item.name.tokenId;
  }
  if (item.kind === "Enum") {
    return frame.enums.get(item.name.text)?.name.tokenId === item.name.tokenId;
  }
  return false;
}

/** Every `type Name;` (no value) declared directly in an item list - a
 * trait's own required associated types. Shared with `providedAssociatedTypes`
 * below, which instead wants the `some(value)` half of the same filter. */
function requiredAssociatedTypeNames(
  items: readonly Parser.Item[],
): readonly string[] {
  return items.flatMap((decl) =>
    decl.kind === "TypeAlias" && !isSome(decl.value) ? [decl.name.text] : [],
  );
}

/** Extracts an `impl`'s trait/target identity from the parse tree, without
 * emitting any diagnostic - duplicate/coherence checking happens once, in
 * `registerImpls`, against the whole program's impl set. `resolvedMethods`/
 * `associatedTypeDefs` are left empty here - real resolution happens only in
 * `analyzeImplDecl`, once this impl reaches its own analysis pass with a
 * real `SelfContext` to resolve against. */
function buildImplDecl(item: Parser.ImplDecl): Semantics.ImplDecl {
  const targetTypeName: Option<string> =
    item.type.kind === "NamedType"
      ? some(item.type.path.segments.at(-1) ?? "")
      : none();
  return {
    kind: "Impl",
    tokenId: item.tokenId,
    traitRef: mapSome(item.traitRef, (traitRef) => ({
      name: traitRef.path.segments.at(-1) ?? "",
      tokenId: traitRef.tokenId,
    })),
    targetTypeName,
    isBlanket:
      isSome(targetTypeName) &&
      genericParamNames(item.generics).includes(targetTypeName.value),
    blanketBounds: isSome(targetTypeName)
      ? (genericParamBoundNames(item.generics, item.whereClause)
          .get(targetTypeName.value)
          ?.map((ref) => ref.name) ?? [])
      : [],
    providedMethods: item.items
      .filter((decl): decl is Parser.FunctionDef => decl.kind === "Function")
      .map((decl) => decl.signature.name.text),
    providedAssociatedTypes: item.items.flatMap((decl) =>
      decl.kind === "TypeAlias" && isSome(decl.value) ? [decl.name.text] : [],
    ),
    resolvedMethods: [],
    associatedTypeDefs: new Map(),
    methodBodies: [],
    nestedImpls: [],
  };
}

/** Extracts a `trait`'s name, its own supertrait names, its required
 * (bodiless) vs. default (bodied) method names, and its own directly
 * declared associated-type names from the parse tree - a `LifetimeTraitBound`
 * supertrait contributes nothing, since it names no trait. `methods`' own
 * `params`/`returnType` are left as unit placeholders here - real resolution
 * happens only in `analyzeTraitDecl`, once this trait reaches its own
 * analysis pass with a real `SelfContext` to resolve `Self`/`Self::Assoc`
 * against. */
function buildTraitDecl(item: Parser.TraitDecl): Semantics.TraitDecl {
  const unitType: Semantics.Type = { kind: "UnitType", tokenId: item.tokenId };
  return {
    kind: "Trait",
    tokenId: item.tokenId,
    name: item.name.text,
    traitId: scopedTypeName(item.name.tokenId, item.name.text),
    supertraits: item.supertraits
      .filter(
        (bound): bound is Parser.PathTraitBound =>
          bound.kind === "PathTraitBound",
      )
      .map((bound) => bound.path.segments.at(-1) ?? ""),
    methods: item.items.flatMap((decl): readonly Semantics.TraitMethod[] => {
      if (decl.kind === "FunctionSignature") {
        return [
          {
            name: decl.name.text,
            isDefault: false,
            receiver: toMethodReceiver(decl.receiver),
            params: [],
            returnType: unitType,
            genericParams: genericParamNames(decl.generics),
            genericParamBounds: new Map(),
          },
        ];
      }
      if (decl.kind === "Function") {
        return [
          {
            name: decl.signature.name.text,
            isDefault: true,
            receiver: toMethodReceiver(decl.signature.receiver),
            params: [],
            returnType: unitType,
            genericParams: genericParamNames(decl.signature.generics),
            genericParamBounds: new Map(),
          },
        ];
      }
      return [];
    }),
    associatedTypes: requiredAssociatedTypeNames(item.items),
    methodBodies: [],
  };
}

/** Combines an enclosing trait/impl's own generics with one of its own
 * methods' own - a method's type parameters need to be visible alongside
 * the enclosing item's while resolving that one method's signature, but
 * `genericParamStack` only ever consults its top frame (a deliberate
 * scoping choice elsewhere - a nested item doesn't inherit an enclosing
 * one's generics), so pushing the item's own generics once and the
 * method's own separately would just have the second push shadow the
 * first. One merged push, scoped to a single method's own resolution,
 * makes both visible together instead. */
function mergedGenericScope(
  outerGenerics: readonly Parser.GenericParam[],
  outerWhereClause: Option<Parser.WhereClause>,
  innerGenerics: readonly Parser.GenericParam[],
  innerWhereClause: Option<Parser.WhereClause>,
): {
  generics: readonly Parser.GenericParam[];
  whereClause: Option<Parser.WhereClause>;
} {
  const predicates = [
    ...(isSome(outerWhereClause) ? outerWhereClause.value.predicates : []),
    ...(isSome(innerWhereClause) ? innerWhereClause.value.predicates : []),
  ];
  return {
    generics: [...outerGenerics, ...innerGenerics],
    whereClause:
      predicates.length > 0
        ? some({ kind: "WhereClause", predicates })
        : none(),
  };
}

/** A method signature's `params`/`returnType`, resolved against the merged
 * outer-item/method generic scope. `resolveType` defaults to the emitting
 * `validateSlice1Type`; the trait-registry prepass passes the quiet
 * `resolveSlice1Type` so it doesn't double-report with `analyzeTraitDecl`. */
function resolveMethodSignatureTypes(
  ctx: AnalysisContext,
  outerGenerics: readonly Parser.GenericParam[],
  outerWhereClause: Option<Parser.WhereClause>,
  signature: Parser.FunctionSignature,
  resolveType: (
    ctx: AnalysisContext,
    type: Parser.Type,
    fallbackTokenId: number,
  ) => Semantics.Type = validateSlice1Type,
  resolveTraitName?: (name: string) => string,
): {
  params: readonly Semantics.Type[];
  returnType: Semantics.Type;
  genericParamBounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>;
} {
  const merged = mergedGenericScope(
    outerGenerics,
    outerWhereClause,
    signature.generics,
    signature.whereClause,
  );
  pushGenericParams(ctx, merged.generics, merged.whereClause);
  const result: {
    params: readonly Semantics.Type[];
    returnType: Semantics.Type;
    genericParamBounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>;
  } = {
    params: signature.params.map((p) =>
      resolveType(ctx, p.type, p.type.tokenId),
    ),
    returnType: isSome(signature.returnType)
      ? resolveType(
          ctx,
          signature.returnType.value,
          signature.returnType.value.tokenId,
        )
      : { kind: "UnitType", tokenId: signature.tokenId },
    // Resolved here, while `merged`'s own scope is still pushed - a bound
    // naming a sibling generic parameter (`V: Convert<U>`) only resolves
    // correctly with that scope active, and every caller of this function
    // needs the identical merged scope this function already computes.
    genericParamBounds: resolveBoundNames(
      ctx,
      genericParamBoundNames(merged.generics, merged.whereClause),
      resolveTraitName,
    ),
  };
  popGenericParams(ctx);
  return result;
}

function toMethodReceiver(
  receiver: Option<Parser.Receiver>,
): Option<Semantics.MethodReceiver> {
  return mapSome(receiver, (r) => ({ byRef: r.byRef, mutable: r.mutable }));
}

function resolveTraitMethodSignature(
  ctx: AnalysisContext,
  outerGenerics: readonly Parser.GenericParam[],
  outerWhereClause: Option<Parser.WhereClause>,
  signature: Parser.FunctionSignature,
  isDefault: boolean,
  resolveType?: (
    ctx: AnalysisContext,
    type: Parser.Type,
    fallbackTokenId: number,
  ) => Semantics.Type,
  resolveTraitName?: (name: string) => string,
): Semantics.TraitMethod {
  return {
    name: signature.name.text,
    isDefault,
    receiver: toMethodReceiver(signature.receiver),
    genericParams: genericParamNames(signature.generics),
    // genericParamBounds comes from the spread below, resolved under
    // resolveMethodSignatureTypes's own pushed scope - resolving it here
    // instead, before that scope exists, left a bound naming a sibling
    // generic parameter (or an outer trait/impl parameter) unresolved.
    ...resolveMethodSignatureTypes(
      ctx,
      outerGenerics,
      outerWhereClause,
      signature,
      resolveType,
      resolveTraitName,
    ),
  };
}

/** The concrete struct/enum name of the innermost open impl's `Self` target,
 * or `undefined` in a trait body (abstract `Self`) or a non-nominal impl
 * target. Used to resolve `Self { .. }` / `Self(..)` in a method body. */
function selfTargetName(ctx: AnalysisContext): string | undefined {
  const self = currentSelfContext(ctx);
  if (self?.kind !== "Impl" || !isNominalType(self.targetType))
    return undefined;
  return bareTypeName(self.targetType.name);
}

/** Substitutes a raw path-head name that's literally `Self` for the concrete
 * struct/enum name it stands for; any other name passes through unchanged.
 * `undefined` only for a `Self` with no concrete target in scope (a trait
 * body, or a non-nominal impl target) - callers decide their own fallback. */
function resolveSelfAwareName(
  ctx: AnalysisContext,
  rawName: string,
): string | undefined {
  return rawName === "Self" ? selfTargetName(ctx) : rawName;
}

/** The `SelfContext` a bodied inherent-impl item (a method, an associated
 * const) resolves `Self` against - no trait, no associated-type definitions. */
function inherentSelfContext(targetType: Semantics.Type): SelfContext {
  return {
    kind: "Impl",
    targetType,
    traitName: none(),
    associatedTypes: new Map(),
  };
}

interface AnalyzedMethod {
  readonly params: readonly Semantics.Type[];
  readonly returnType: Semantics.Type;
  /** A `FunctionDef` view of a bodied method with `self` prepended as a
   * parameter, for the ownership passes to walk; `none()` for a bodiless
   * trait method. */
  readonly ownershipView: Option<Semantics.FunctionDef>;
  /** Resolved under this method's own merged (outer-plus-method) generic
   * scope, before that scope is popped - a trait method's own bound naming
   * a sibling or outer generic parameter only resolves correctly while it's
   * still active. Only `analyzeTraitDecl` (a trait method's own bounds
   * carry real meaning) reads this; `analyzeImplDecl`'s `Semantics.ImplMethod`
   * has no such field to fill. */
  readonly genericParamBounds: ReadonlyMap<
    string,
    readonly Semantics.BoundTraitRef[]
  >;
}

function syntheticSelfParam(
  receiver: Parser.Receiver,
  selfBaseType: Semantics.Type,
  tokenId: number,
): Semantics.Param {
  const selfType: Semantics.Type = receiver.byRef
    ? {
        kind: "ReferenceType",
        tokenId,
        mutable: receiver.mutable,
        referent: selfBaseType,
      }
    : selfBaseType;
  return {
    kind: "Param",
    tokenId,
    type: selfType,
    pattern: {
      kind: "BindingPattern",
      tokenId,
      type: selfType,
      mutable: receiver.mutable && !receiver.byRef,
      byRef: false,
      name: { kind: "Identifier", tokenId, type: UNIT, text: "self" },
      subpattern: none(),
    },
  };
}

/** Resolves a trait/impl method's signature types and, for a bodied method,
 * analyzes its body with `self` bound to the receiver type
 * (`Target`/`&Target`/`&mut Target` for an impl, an abstract `Self` for a
 * trait default method). One frame per method, like `analyzeFunction`, so the
 * signature and body share a scope. The caller owns the enclosing
 * `SelfContext`. */
function analyzeMethodItem(
  ctx: AnalysisContext,
  method: Parser.FunctionDef | Parser.FunctionSignature,
  outerGenerics: readonly Parser.GenericParam[],
  outerWhereClause: Option<Parser.WhereClause>,
  selfBaseType: Semantics.Type,
): AnalyzedMethod {
  const sig = method.kind === "Function" ? method.signature : method;
  pushFrame(ctx, "method");
  const merged = mergedGenericScope(
    outerGenerics,
    outerWhereClause,
    sig.generics,
    sig.whereClause,
  );
  pushGenericParams(ctx, merged.generics, merged.whereClause);
  const { signature, expectedReturnType, suppressReturnTypeMismatch } =
    buildFunctionSignature(ctx, sig);
  const selfParam = isSome(sig.receiver)
    ? syntheticSelfParam(sig.receiver.value, selfBaseType, sig.tokenId)
    : undefined;
  let ownershipView: Option<Semantics.FunctionDef> = none();
  if (method.kind === "Function") {
    // The merged (impl/trait-plus-method) generic scope, same as an
    // ordinary generic `fn` - a bound used inside the body (an impl-level
    // `T: Draw` or the method's own `U: Draw`) needs this to get its hidden
    // witness parameter at all, not just to resolve cleanly.
    recordWitnessParams(
      ctx,
      method.tokenId,
      merged.generics,
      merged.whereClause,
    );
    if (selfParam !== undefined) {
      bind(ctx, "self", {
        type: selfParam.type,
        mutable:
          selfParam.pattern.kind === "BindingPattern"
            ? selfParam.pattern.mutable
            : false,
      });
    }
    const body = checkFunctionReturnType(
      ctx,
      analyzeBlock(
        ctx,
        method.body,
        isSome(sig.returnType) && !suppressReturnTypeMismatch
          ? expectedReturnType
          : undefined,
      ),
      expectedReturnType,
      suppressReturnTypeMismatch,
    );
    ownershipView = some({
      kind: "Function",
      tokenId: method.tokenId,
      signature: {
        ...signature,
        params: selfParam ? [selfParam, ...signature.params] : signature.params,
      },
      body,
    });
  }
  const genericParamBounds = resolveBoundNames(
    ctx,
    genericParamBoundNames(merged.generics, merged.whereClause),
  );
  popGenericParams(ctx);
  popFrame(ctx);
  return {
    params: signature.params.map((p) => p.type),
    returnType: expectedReturnType,
    ownershipView,
    genericParamBounds,
  };
}

/** The abstract `Self` type a trait default-method body is analyzed against. */
function abstractSelfType(tokenId: number): Semantics.Type {
  return {
    kind: "NamedType",
    tokenId,
    path: { absolute: false, segments: ["Self"] },
  };
}

/** A bodied trait method emits as `Trait$m$default(self, ...args,
 * _witness_Self_<Trait>, ...ownBoundWitnesses)` - a `free` `MethodTarget`
 * (`emitKind: "default"`), plus a trailing `_witness_Self_<Trait>` its own
 * `self.other()` sibling calls dispatch through, ahead of whatever witness
 * parameters the method's own bounded generics already need (matching the
 * call site's own argument order - `defaultBodyWitnessArg` before
 * `methodCallWitnessArgs`). Prepends rather than overwrites
 * `witnessParamTable`: `analyzeMethodItem`'s own `recordWitnessParams` call,
 * just before this one runs, already populated it for a default method with
 * its own generic bound (`fn g<U: C>(&self, u: U) { ... }`) - overwriting
 * that entry silently dropped `_witness_U_C` from the emitted signature
 * while the call site still passed it. */
function recordDefaultMethodTarget(
  ctx: AnalysisContext,
  decl: Parser.FunctionDef,
  traitId: string,
): void {
  const trait = bareTypeName(traitId);
  ctx.implMethodTargetTable.set(decl.tokenId, {
    kind: "free",
    typeId: traitId,
    scopeId: traitId,
    typeName: trait,
    traitName: some(trait),
    methodName: decl.signature.name.text,
    emitKind: "default",
  });
  const ownBoundParams = ctx.witnessParamTable.get(decl.tokenId) ?? [];
  ctx.witnessParamTable.set(decl.tokenId, [
    {
      name: witnessParamName("Self", trait),
      paramName: "Self",
      traitName: trait,
    },
    ...ownBoundParams,
  ]);
}

/** The real, diagnostic-emitting counterpart to `buildTraitDecl` - resolves
 * every method's own `params`/`returnType` for real (and analyzes each
 * default method's body), with `Self`/`Self::Assoc` resolving against this
 * trait's own abstract `SelfContext`. */
function analyzeTraitDecl(
  ctx: AnalysisContext,
  item: Parser.TraitDecl,
): Semantics.TraitDecl {
  const shallow = buildTraitDecl(item);
  pushSelfContext(ctx, {
    kind: "Trait",
    traitName: shallow.traitId,
    associatedTypes: shallow.associatedTypes,
  });
  const abstractSelf = abstractSelfType(item.tokenId);
  const methodBodies: Semantics.FunctionDef[] = [];
  const methods = item.items.flatMap(
    (decl): readonly Semantics.TraitMethod[] => {
      if (decl.kind !== "FunctionSignature" && decl.kind !== "Function") {
        return [];
      }
      const sig = decl.kind === "Function" ? decl.signature : decl;
      const analyzed = analyzeMethodItem(
        ctx,
        decl,
        item.generics,
        item.whereClause,
        abstractSelf,
      );
      if (decl.kind === "Function" && isSome(analyzed.ownershipView)) {
        methodBodies.push(analyzed.ownershipView.value);
        recordDefaultMethodTarget(ctx, decl, shallow.traitId);
      }
      return [
        {
          name: sig.name.text,
          isDefault: decl.kind === "Function",
          receiver: toMethodReceiver(sig.receiver),
          params: analyzed.params,
          returnType: analyzed.returnType,
          genericParams: genericParamNames(sig.generics),
          genericParamBounds: analyzed.genericParamBounds,
        },
      ];
    },
  );
  pushGenericParams(ctx, item.generics, item.whereClause);
  for (const decl of item.items) {
    if (decl.kind === "Const") checkAssociatedConst(ctx, decl);
  }
  popGenericParams(ctx);
  popSelfContext(ctx);
  return { ...shallow, methods, methodBodies };
}

/** The impl's own concrete `Self` type, resolved from the impl's own
 * declared target (`item.type`) under its own pushed generic-param scope -
 * a blanket impl's bare `T` resolves to the same abstract `NamedType` a
 * declared generic parameter always does (see `ProjectionType`'s own doc
 * comment), and a concrete impl's target resolves through the same
 * `resolveSlice1Type` a field/param/return type reference would, so its own
 * type arguments (`Pair<i32>`) carry through to `Self` instead of collapsing
 * to the struct's bare declaration identity - needed for `recordImplMethodTarget`/
 * `recordDropImpl`'s own per-instantiation codegen identity, not just method
 * body type-checking. Must be called with the impl's own generic scope
 * already pushed. */
function resolveImplSelfTargetType(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  shallow: Semantics.ImplDecl,
): Semantics.Type {
  if (!isSome(shallow.targetTypeName)) {
    return { kind: "UnitType", tokenId: shallow.tokenId };
  }
  return resolveSlice1Type(ctx, item.type, item.type.tokenId);
}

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
function checkOperatorImplHasNoRhsArgument(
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
function checkOperatorOutputIsSelf(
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
function checkNoInherentImplOnPrimitive(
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

/** The real, diagnostic-emitting counterpart to `buildImplDecl` - resolves
 * each `type Name = Value;` definition first (against a concrete `Self` but
 * no associated types yet, since one definition referencing a sibling isn't
 * supported), then resolves every method's own signature against the now-
 * complete associated-type map, so `Self::Item` inside a method substitutes
 * directly to the concrete definition rather than staying a `ProjectionType`
 * - each method's own generics merged alongside the impl's own (see
 * `mergedGenericScope`). */
function analyzeImplDecl(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
): Semantics.ImplDecl {
  const shallow = buildImplDecl(item);
  pushGenericParams(ctx, item.generics, item.whereClause);
  const targetType = resolveImplSelfTargetType(ctx, item, shallow);
  popGenericParams(ctx);
  checkNoInherentImplOnPrimitive(ctx, item, shallow, targetType);
  // Reuses the coherence prepass's own already-resolved trait-argument
  // slots (`registerOneImpl`, which ran before this whole pass) instead of
  // re-resolving them here - `item`'s own generic-param scope is no longer
  // pushed at the point this impl's methods are recorded below.
  const registeredImpl = ctx.implRegistry.find(
    (impl) => impl.tokenId === item.tokenId,
  );
  const traitName = mapSome(
    shallow.traitRef,
    (t) => lookupTrait(ctx, t.name) ?? t.name,
  );
  checkOperatorImplHasNoRhsArgument(ctx, item, traitName);

  pushGenericParams(ctx, item.generics, item.whereClause);
  pushSelfContext(ctx, {
    kind: "Impl",
    targetType,
    traitName,
    associatedTypes: new Map(),
  });
  const declaredNames = isSome(traitName)
    ? declaredAssociatedTypeNames(ctx, traitName.value)
    : undefined;
  const associatedTypeDefs = new Map<string, Semantics.Type>();
  for (const decl of item.items) {
    if (decl.kind !== "TypeAlias" || !isSome(decl.value)) continue;
    const resolvedValue = validateSlice1Type(
      ctx,
      decl.value.value,
      decl.value.value.tokenId,
    );
    if (
      declaredNames !== undefined &&
      !declaredNames.includes(decl.name.text)
    ) {
      continue;
    }
    associatedTypeDefs.set(decl.name.text, resolvedValue);
    if (decl.name.text === "Output") {
      checkOperatorOutputIsSelf(
        ctx,
        traitName,
        targetType,
        resolvedValue,
        decl.value.value.tokenId,
      );
    }
  }
  popSelfContext(ctx);
  popGenericParams(ctx);

  pushSelfContext(ctx, {
    kind: "Impl",
    targetType,
    traitName,
    associatedTypes: associatedTypeDefs,
  });
  const methodBodies: Semantics.FunctionDef[] = [];
  const resolvedMethods = item.items.flatMap(
    (decl): readonly Semantics.ImplMethod[] => {
      if (decl.kind !== "Function") return [];
      const analyzed = analyzeMethodItem(
        ctx,
        decl,
        item.generics,
        item.whereClause,
        targetType,
      );
      if (isSome(analyzed.ownershipView)) {
        methodBodies.push(analyzed.ownershipView.value);
        recordImplMethodTarget(
          ctx,
          decl,
          targetType,
          traitName,
          registeredImpl?.traitTypeArguments ?? [],
          shallow.isBlanket,
        );
        recordDropImpl(
          ctx,
          decl,
          targetType,
          traitName,
          registeredImpl?.traitTypeArguments ?? [],
          registeredImpl?.targetTypeArguments ?? [],
        );
      }
      return [
        {
          name: decl.signature.name.text,
          receiver: toMethodReceiver(decl.signature.receiver),
          params: analyzed.params,
          returnType: analyzed.returnType,
        },
      ];
    },
  );
  for (const decl of item.items) {
    if (decl.kind === "Const") checkAssociatedConst(ctx, decl);
  }
  popSelfContext(ctx);
  const nestedImpls = item.items.flatMap((decl) =>
    decl.kind === "Impl" ? [analyzeImplDecl(ctx, decl)] : [],
  );

  return {
    ...shallow,
    resolvedMethods,
    associatedTypeDefs,
    methodBodies,
    nestedImpls,
  };
}

/** Holds an associated const's initializer to the same constant-expression
 * rule as any other const. The index publishes an impl's `T::N` from the
 * declared type regardless (recover-as-declared), so a bad initializer is one
 * diagnostic, not two. */
function checkAssociatedConst(
  ctx: AnalysisContext,
  decl: Parser.ConstDecl,
): void {
  const declaredType = validateSlice1Type(ctx, decl.type, decl.type.tokenId);
  const outcome = foldConstExpression(
    decl.value,
    foldWidthOf(declaredType),
    (refName, refTokenId) => resolveConstRef(ctx, refName, refTokenId),
  );
  const value = acceptConstFold(
    ctx,
    decl.name.text,
    declaredType,
    outcome,
    decl.value.tokenId,
  );
  // Folding wraps to the declared width, so only type-checking the expression
  // itself catches a literal of another width or out of range.
  if (isSome(value)) checkConstInitializerType(ctx, decl, declaredType);
}

function checkConstInitializerType(
  ctx: AnalysisContext,
  decl: Parser.ConstDecl,
  declaredType: Semantics.Type,
): void {
  const { mismatch } = reconcileExpressionType(
    ctx,
    analyzeExpression(ctx, decl.value),
    declaredType,
    decl.value.tokenId,
    false,
  );
  if (mismatch) {
    emitError(
      ctx,
      {
        kind: "SemConstInitializerTypeMismatch",
        name: decl.name.text,
        declaredType: describeType(declaredType),
      },
      decl.value.tokenId,
    );
  }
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
function implsOverlap(a: RegisteredImpl, b: RegisteredImpl): boolean {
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

function implOverlapKind(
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

/**
 * Resolves `type: traitName` to the witness that satisfies it, or `none()`
 * if nothing does. A still-abstract type (the enclosing declaration's own
 * generic parameter) resolves against that declaration's own bound list,
 * since no concrete impl can exist for a type that isn't concrete yet -
 * codegen forwards the enclosing function's own received witness for it
 * instead of looking one up here. A parameterized request
 * (`requestedTypeArguments` non-empty) must match one declared bound's own
 * type arguments exactly (`declaredBoundMatchesRequestedArguments`) -
 * supertrait implication is skipped in that case, since this codebase's
 * trait model never carries type arguments through a supertrait chain
 * (`RegisteredTrait.supertraits` is bare names), so there is nothing to
 * check a parameterized request against past the directly declared bound.
 */
function resolveTraitBound(
  ctx: AnalysisContext,
  type: Semantics.Type,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[] = [],
): Option<WitnessRef> {
  if (type.kind === "NamedType" && type.path.segments.length === 1) {
    const paramName = type.path.segments[0];
    if (paramName !== undefined && isDeclaredGenericParam(ctx, paramName)) {
      const satisfied =
        requestedTypeArguments.length === 0
          ? boundsImplyTrait(
              ctx,
              declaredGenericParamBounds(ctx, paramName),
              traitName,
            )
          : declaredBoundMatchesRequestedArguments(
              ctx,
              paramName,
              traitName,
              requestedTypeArguments,
            );
      return satisfied
        ? some({
            kind: "Forwarded",
            traitName: bareTypeName(traitName),
            paramName,
            typeArguments: requestedTypeArguments,
          })
        : none();
    }
  }
  if (requestedTypeArguments.length === 0) {
    const primitiveWitness = resolvePrimitiveTraitBound(ctx, type, traitName);
    if (isSome(primitiveWitness)) return primitiveWitness;
  }
  return resolveTraitBoundForTypeName(
    ctx,
    type,
    traitName,
    requestedTypeArguments,
  );
}

/** A primitive argument satisfies the prelude `PartialEq`/`Eq` (any type
 * comparable with `==`, all but the floats for `Eq` - see
 * `primitiveImplementsEq`) and `PartialOrd`/`Ord` (any type comparable with
 * `<`, all but the floats for `Ord` - see `primitiveImplementsOrd`) with no
 * impl, via a codegen-synthesized witness. Only the prelude's own traits
 * count - a block-local trait of the same name resolves through the normal
 * impl path. */
function resolvePrimitiveTraitBound(
  ctx: AnalysisContext,
  type: Semantics.Type,
  traitName: string,
): Option<WitnessRef> {
  const satisfies =
    (traitName === lookupPreludeTrait(ctx, "PartialEq") &&
      hasCapability(type, "equality")) ||
    (traitName === lookupPreludeTrait(ctx, "Eq") &&
      primitiveImplementsEq(type)) ||
    (traitName === lookupPreludeTrait(ctx, "PartialOrd") &&
      hasCapability(type, "ordering")) ||
    (traitName === lookupPreludeTrait(ctx, "Ord") &&
      primitiveImplementsOrd(type));
  return satisfies
    ? some({ kind: "Primitive", traitName: bareTypeName(traitName) })
    : none();
}

/**
 * Whether `requiredTrait` is satisfied by `declaredBounds`, directly or
 * transitively through a supertrait chain - `trait Ord: Eq` means a
 * directly-declared `T: Ord` bound already implies `T: Eq`, so an abstract
 * parameter's own bound list alone isn't enough to check against.
 */
function boundsImplyTrait(
  ctx: AnalysisContext,
  declaredBounds: readonly string[],
  requiredTrait: string,
  visiting: ReadonlySet<string> = new Set(),
): boolean {
  return declaredBounds.some((bound) => {
    if (bound === requiredTrait) return true;
    if (visiting.has(bound)) return false;
    const supertraits = ctx.traitRegistry.get(bound)?.supertraits ?? [];
    return boundsImplyTrait(
      ctx,
      supertraits,
      requiredTrait,
      new Set(visiting).add(bound),
    );
  });
}

/** A struct or enum type - the one shape a `Self` target, an impl target, or
 * a UFCS receiver ever resolves to nominally. */
function isNominalType(
  type: Semantics.Type,
): type is Semantics.StructType | Semantics.EnumType {
  return type.kind === "StructType" || type.kind === "EnumType";
}

/**
 * A concrete type's own real identity for registry lookup - the full
 * scoped name for a struct/enum (matching what `resolveStructOrEnumIdentity`
 * independently produces for the same declaration, so a call site's
 * resolved argument type and an impl's own resolved target always compare
 * equal when they mean the same declaration). An array or reference carries
 * its element's own scoped identity, so two same-named declarations in
 * different scopes stay distinct inside it; any other type is the same as
 * `describeType`, which carries no shadowing ambiguity to begin with.
 */
function typeIdentity(type: Semantics.Type): string {
  if (isNominalType(type)) return type.name;
  switch (type.kind) {
    case "ArrayType":
      return `[${monomorphizedTypeIdentity(type.elementType)}; ${String(type.length)}]`;
    case "ReferenceType":
      return `&${type.mutable ? "mut " : ""}${monomorphizedTypeIdentity(type.referent)}`;
    default:
      return describeType(type);
  }
}

/** A nominal type's own resolved type arguments, or none for anything else -
 * the shape `findRegisteredImpl`'s new instantiation filter and
 * `methodCandidates`' own filter both need from an already-resolved
 * receiver/operand. */
function nominalTypeArguments(type: Semantics.Type): readonly Semantics.Type[] {
  return isNominalType(type) ? type.typeArguments : [];
}

/**
 * `typeIdentity` widened to fold in a nominal type's own type arguments
 * (`Pair<i32>` vs `Pair<str>`) - used only where the type is already fully
 * concrete (a call site's own resolved receiver/operand, or a non-blanket
 * impl's own resolved target), never for `methodIndex`/`findRegisteredImpl`'s
 * own grouping lookups, which must stay bare so a fully generic impl
 * (`impl<T> Draw for Pair<T>`) is still found for every instantiation - see
 * `TargetArgSlot`'s own `Wildcard` matching for that filter instead. Two
 * distinct instantiations sharing one bare identity is exactly what let
 * `impl Draw for Pair<i32>` and `impl Draw for Pair<str>` silently collapse
 * onto the same emitted free function / hoisted witness const.
 */
function monomorphizedTypeIdentity(type: Semantics.Type): string {
  return isNominalType(type)
    ? monomorphizeIdentity(type.name, type.typeArguments)
    : typeIdentity(type);
}

/** Same as `monomorphizedTypeIdentity`, from an already-bare identity string
 * plus a separately-carried type-argument list - the shape a `typeName`
 * threaded through `findRegisteredImpl`'s own call chain comes in as. */
function monomorphizeIdentity(
  name: string,
  typeArguments: readonly Semantics.Type[],
): string {
  if (typeArguments.length === 0) return name;
  return `${name}<${typeArguments.map(monomorphizedTypeIdentity).join(",")}>`;
}

/** A `TargetArgSlot`'s own stable identity string, for keying an impl's own
 * declared (not caller-requested) trait/target argument list - `Wildcard`
 * stringifies to its bare `paramName` rather than a bound concrete type,
 * which is fine for this purpose: coherence already treats any `Wildcard`
 * slot as conflicting with every other impl of the same trait for the same
 * target, so a `Wildcard`-bearing impl is always alone there and never needs
 * to be told apart from a sibling. */
function targetArgSlotIdentity(slot: TargetArgSlot): string {
  switch (slot.kind) {
    case "Wildcard":
      return slot.paramName;
    case "Concrete":
      return monomorphizedTypeIdentity(slot.type);
    case "Nominal":
      return targetArgSlotsIdentity(slot.name, slot.typeArguments);
    case "Array":
      return `[${targetArgSlotIdentity(slot.elementType)};${slot.length}]`;
    case "Reference":
      return `${slot.mutable ? "&mut " : "&"}${targetArgSlotIdentity(slot.referent)}`;
    default:
      return assertNever(slot, `target arg slot: ${JSON.stringify(slot)}`);
  }
}

/** `monomorphizeIdentity`'s own counterpart for a `TargetArgSlot` list - see
 * `targetArgSlotIdentity`. */
function targetArgSlotsIdentity(
  name: string,
  slots: readonly TargetArgSlot[],
): string {
  if (slots.length === 0) return name;
  return `${name}<${slots.map(targetArgSlotIdentity).join(",")}>`;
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
function requestedTraitArgumentsSatisfied(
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
function slotSatisfiesType(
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

/** The cycle-guard key for a `typeName<receiverTypeArguments>:
 * traitName<requestedTypeArguments>` bound resolution, shared by
 * `findRegisteredImpl` and `resolveTraitBoundForTypeName`'s own separate
 * `visiting` sets. Folds in both instantiations, not just the bare names -
 * a bare-name key would conflate a blanket impl's own chain from
 * `Convert<i32>` to a required `Convert<str>` bound as "already visiting
 * P::Convert" and reject it as cyclic, even though the two are unrelated
 * instantiations and the chain is perfectly acyclic. */
function boundVisitingKey(
  receiverType: Semantics.Type,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[],
): string {
  return `${monomorphizedTypeIdentity(receiverType)}::${monomorphizeIdentity(traitName, requestedTypeArguments)}`;
}

/** A blanket impl's own bound arguments (`impl<T: Convert<T>> Show for T`'s
 * `Convert<T>`) are declared against the impl's own abstract parameters, not
 * the concrete type being tested - substituting `receiverType` in for the
 * target parameter (`impl.targetTypeName`, a blanket impl's own bare
 * parameter name) is what makes a self-referential bound like this resolve
 * against `impl Convert<P> for P` instead of futilely requesting the
 * never-registered `Convert<T>`. `knownBindings` folds in whatever the
 * caller's own trait-argument unification already bound - `impl<T:
 * Convert<U>, U> Show<U> for T` resolving `P: Show<i32>` already binds `U`
 * to `i32` from `Show`'s own argument; without carrying that binding here
 * too, the recursive bound check would request the never-registered
 * `Convert<U>` instead of `Convert<i32>`. */
function substituteBlanketBoundArguments(
  impl: RegisteredImpl,
  receiverType: Semantics.Type,
  typeArguments: readonly Semantics.Type[],
  knownBindings: ReadonlyMap<string, Semantics.Type> = new Map(),
): readonly Semantics.Type[] {
  const bindings: GenericBindings = new Map(
    [...knownBindings].map(([name, type]) => [name, { type, tokenId: 0 }]),
  );
  bindings.set(impl.targetTypeName, { type: receiverType, tokenId: 0 });
  return typeArguments.map((arg) => substituteGenericType(arg, bindings));
}

/**
 * Finds the registered impl satisfying `receiverType: traitName<requestedTypeArguments>`
 * - a concrete registered impl, or a blanket impl whose own bound is
 * satisfied (checked recursively, since a blanket impl's own `A` in
 * `impl<T: A> B for T` may itself be satisfied only through another blanket
 * impl). `receiverType` is always concrete here, so this never revisits
 * `resolveTraitBound`'s abstract-parameter case. Shared by
 * `resolveTraitBoundForTypeName` (builds a witness from the result) and
 * `resolveAssociatedTypeViaSupertrait` (reads the impl's own
 * associated-type definitions instead, always for an unparameterized
 * trait). `outBindings`, when given, is filled with the winning candidate's
 * own generic-parameter bindings (target plus any bound from its trait
 * arguments) - a caller composing or substituting that impl's own further
 * bounds needs these, not just the impl itself.
 */
/** `findRegisteredImpl`'s own non-blanket branch, split out to keep that
 * function under the complexity cap - a concrete target match alone isn't
 * enough, since the impl's own bound (`impl<T: Marker> Trait for
 * Wrapper<T>`'s `T: Marker`) can still be false for the receiver's matched
 * target argument. */
function nonBlanketImplMatches(
  ctx: AnalysisContext,
  impl: RegisteredImpl,
  typeName: string,
  receiverTypeArguments: readonly Semantics.Type[],
  bindings: Map<string, Semantics.Type>,
): boolean {
  return (
    impl.targetTypeName === typeName &&
    requestedTraitArgumentsSatisfied(
      impl.targetTypeArguments,
      receiverTypeArguments,
      bindings,
    ) &&
    isSome(
      resolveImplBoundWitnesses(
        ctx,
        bindings,
        impl.genericParamBounds,
        impl.implGenericParamPositions,
      ),
    )
  );
}

function findRegisteredImpl(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[] = [],
  visiting: ReadonlySet<string> = new Set(),
  outBindings?: Map<string, Semantics.Type>,
): RegisteredImpl | undefined {
  const typeName = typeIdentity(receiverType);
  const receiverTypeArguments = nominalTypeArguments(receiverType);
  const key = boundVisitingKey(receiverType, traitName, requestedTypeArguments);
  if (visiting.has(key)) return undefined;
  const nextVisiting = new Set(visiting).add(key);
  for (const impl of ctx.implRegistry) {
    if (impl.traitName !== traitName) continue;
    const bindings = new Map<string, Semantics.Type>();
    if (
      !requestedTraitArgumentsSatisfied(
        impl.traitTypeArguments,
        requestedTypeArguments,
        bindings,
      )
    ) {
      continue;
    }
    const matched = !impl.isBlanket
      ? nonBlanketImplMatches(
          ctx,
          impl,
          typeName,
          receiverTypeArguments,
          bindings,
        )
      : blanketImplMatches(ctx, impl, receiverType, bindings, nextVisiting);
    if (!matched) continue;
    for (const [name, type] of bindings) outBindings?.set(name, type);
    return impl;
  }
  return undefined;
}

/** `findRegisteredImpl`'s own blanket-impl branch, split out to keep that
 * function under the complexity cap. A blanket impl's own target is its own
 * bare parameter (`T` in `impl<T> Convert<T> for T`) - it must unify with
 * `receiverType` through the same `bindings` the trait-argument check
 * already populated, or a trait argument bound to something other than the
 * receiver (`impl<T> Convert<T> for T` against `P: Convert<i32>`, `P !=
 * i32`) is wrongly accepted since an unbound target was never checked
 * against anything. `bindings` is also carried into each recursively
 * checked bound (`substituteBlanketBoundArguments`'s own `knownBindings`) -
 * see that function's doc comment for why. */
function blanketImplMatches(
  ctx: AnalysisContext,
  impl: RegisteredImpl,
  receiverType: Semantics.Type,
  bindings: Map<string, Semantics.Type>,
  visiting: ReadonlySet<string>,
): boolean {
  if (
    !slotSatisfiesType(
      { kind: "Wildcard", paramName: impl.targetTypeName },
      receiverType,
      bindings,
    )
  ) {
    return false;
  }
  return impl.blanketBounds.every(
    (bound) =>
      findRegisteredImpl(
        ctx,
        receiverType,
        bound.name,
        substituteBlanketBoundArguments(
          impl,
          receiverType,
          bound.typeArguments,
          bindings,
        ),
        visiting,
      ) !== undefined,
  );
}

/** The concrete type's own witness for each of a blanket impl's own bounds
 * (`impl<T: A + B> Trait for T` needs both A's and B's), recursively -
 * mirrors `findRegisteredImpl`'s cycle guard, since a bound may itself be
 * satisfied only through another blanket impl. `undefined` only on a
 * genuine cycle; by the time this runs, `findRegisteredImpl` has already
 * confirmed every bound is satisfied (via the identical substitution this
 * applies), so an ordinary (non-cyclic) blanket chain always composes
 * successfully here. */
function composeBlanketBoundWitnesses(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  impl: RegisteredImpl,
  bindings: ReadonlyMap<string, Semantics.Type>,
  visiting: ReadonlySet<string>,
): readonly WitnessRef[] | undefined {
  const witnesses: WitnessRef[] = [];
  for (const bound of impl.blanketBounds) {
    const witness = resolveTraitBoundForTypeName(
      ctx,
      receiverType,
      bound.name,
      substituteBlanketBoundArguments(
        impl,
        receiverType,
        bound.typeArguments,
        bindings,
      ),
      visiting,
    );
    if (!isSome(witness)) return undefined;
    witnesses.push(witness.value);
  }
  return witnesses;
}

/** The real, usable witness for `typeName: traitName` - an `Impl` ref for a
 * concrete impl, or a `Composed` ref for a blanket one, built by recursively
 * resolving each of the blanket impl's own bounds against the same concrete
 * `typeName` (never the blanket's own abstract parameter). `visiting` guards
 * against a cyclic blanket-bound chain the same way `findRegisteredImpl`'s
 * own internal recursion does - a fresh cycle-guard, not shared with that
 * one, since this walk is composing witnesses rather than just checking
 * satisfiability. */
function resolveTraitBoundForTypeName(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  traitName: string,
  requestedTypeArguments: readonly Semantics.Type[] = [],
  visiting: ReadonlySet<string> = new Set(),
): Option<WitnessRef> {
  const typeName = typeIdentity(receiverType);
  const key = boundVisitingKey(receiverType, traitName, requestedTypeArguments);
  if (visiting.has(key)) return none();
  const nextVisiting = new Set(visiting).add(key);
  const outBindings = new Map<string, Semantics.Type>();
  const impl = findRegisteredImpl(
    ctx,
    receiverType,
    traitName,
    requestedTypeArguments,
    new Set(),
    outBindings,
  );
  if (impl === undefined) return none();
  const monomorphizedTypeId = monomorphizedTypeIdentity(receiverType);
  // Keyed off the matched impl's own declared trait arguments, not the
  // caller's (possibly empty/unspecified) request - `Tag<i32>` and
  // `Tag<str>` need to be two distinct hoisted-witness identities for the
  // same target, since coherence allows a concrete type to implement the
  // same parameterized trait more than once, and a plain concrete-receiver
  // call site (`p.tag()`) never has a specific request to fall back on.
  const traitInstanceId = targetArgSlotsIdentity(
    traitName,
    impl.traitTypeArguments,
  );
  if (impl.isBlanket) {
    const boundWitnesses = composeBlanketBoundWitnesses(
      ctx,
      receiverType,
      impl,
      outBindings,
      nextVisiting,
    );
    if (boundWitnesses === undefined) return none();
    return some({
      kind: "Composed",
      traitName: bareTypeName(traitName),
      traitId: traitInstanceId,
      typeName: bareTypeName(typeName),
      typeId: monomorphizedTypeId,
      implTokenId: impl.tokenId,
      methods: witnessMethods(
        ctx,
        traitName,
        receiverType,
        requestedTypeArguments,
      ),
      boundWitnesses,
    });
  }
  // A non-blanket impl's free function is emitted once under its own
  // declared target pattern (`Wrapper<T>` for `impl<T> Clone for
  // Wrapper<T>`), shared across every instantiation - keying `typeId` by
  // the receiver's own concrete args instead (`Wrapper<Num>`) would mismatch
  // that reservation for any impl whose target isn't fully concrete, the
  // same collision class the trait-argument fold above already closed.
  const implTargetInstanceId = targetArgSlotsIdentity(
    typeName,
    impl.targetTypeArguments,
  );
  return some({
    kind: "Impl",
    traitName: bareTypeName(traitName),
    traitId: traitInstanceId,
    typeName: bareTypeName(typeName),
    typeId: implTargetInstanceId,
    implTokenId: impl.tokenId,
    methods: witnessMethods(
      ctx,
      traitName,
      receiverType,
      requestedTypeArguments,
    ),
  });
}

/** `Self::assocName` inside an impl, when the impl's own definitions don't
 * have it directly - searches `traitName`'s own supertraits for the one
 * that actually declares `assocName`, then reads *that* trait's own
 * separately registered impl for the same `targetType` (not this impl -
 * a supertrait's associated type is defined wherever the supertrait itself
 * is implemented, never required to be repeated in a subtrait's own impl
 * body, the same way a supertrait's methods aren't). `undefined` covers
 * every way this can fail to resolve (no declaring trait, ambiguous, or no
 * such impl registered) - the caller's existing "not found" error already
 * covers all of them without needing to tell them apart. */
function resolveAssociatedTypeViaSupertrait(
  ctx: AnalysisContext,
  traitName: string,
  targetType: Semantics.Type,
  assocName: string,
): Semantics.Type | undefined {
  const result = resolveAssociatedTypeTrait(ctx, [traitName], assocName);
  if (result.kind !== "Found") return undefined;
  const impl = findRegisteredImpl(ctx, targetType, result.traitName, []);
  return impl?.associatedTypeDefs.get(assocName);
}

/** Every method a `receiverType: traitId<requestedTypeArguments>` witness
 * carries, flattened across `traitId`'s supertrait chain (cycle-guarded,
 * deduplicated by method name - the nearest trait in the chain wins). A
 * supertrait method's `source` consults *that* supertrait's own impl for
 * `receiverType` - always requested unparameterized, since this codebase's
 * trait model doesn't carry type arguments through a supertrait chain (see
 * `boundsImplyTrait`'s own doc comment). */
function witnessMethods(
  ctx: AnalysisContext,
  traitId: string,
  receiverType: Semantics.Type,
  requestedTypeArguments: readonly Semantics.Type[] = [],
): readonly WitnessMethod[] {
  const byName = new Map<string, WitnessMethod>();
  collectWitnessMethods(
    ctx,
    traitId,
    receiverType,
    requestedTypeArguments,
    new Set(),
    byName,
  );
  return [...byName.values()];
}

/** A method's own blanket-impl bound witnesses, when the impl providing it
 * is itself blanket - `none()` for a concretely-provided or default-sourced
 * method. `impl`'s own bounds are already confirmed satisfiable (the
 * caller's own `findRegisteredImpl` lookup found `impl` in the first place,
 * which recursively checks exactly this), so `composeBlanketBoundWitnesses`
 * failing here would mean that invariant broke, not a real "unsatisfied"
 * case to recover from. */
function blanketMethodBoundWitnesses(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  isImplProvided: boolean,
  impl: RegisteredImpl | undefined,
  bindings: ReadonlyMap<string, Semantics.Type>,
): Option<readonly WitnessRef[]> {
  if (!isImplProvided || !impl?.isBlanket) return none();
  const boundWitnesses = composeBlanketBoundWitnesses(
    ctx,
    receiverType,
    impl,
    bindings,
    new Set(),
  );
  assert(
    boundWitnesses !== undefined,
    "ICE: a blanket impl's own bounds failed to compose after findRegisteredImpl already confirmed them satisfied",
  );
  return some(boundWitnesses);
}

/** `WitnessMethod.blanketImplScopeId` - `some(...)` under the same condition
 * as `blanketMethodBoundWitnesses`, so the two always agree on whether a
 * method is blanket-provided. */
function resolveBlanketImplScopeId(
  traitId: string,
  isImplProvided: boolean,
  impl: RegisteredImpl | undefined,
): Option<string> {
  if (!isImplProvided || !impl?.isBlanket) return none();
  return some(targetArgSlotsIdentity(traitId, impl.traitTypeArguments));
}

/** `WitnessMethod.concreteBoundWitnesses` - the mirror case to
 * `blanketMethodBoundWitnesses` for a *concrete, generic* impl's own bound
 * (`impl<T: Marker> Show for Wrapper<T>`'s `T: Marker`). Gated on
 * `implGenericParamPositions` being non-empty, not just `isImplProvided`,
 * so an ordinary non-generic impl (no bounds to ever thread) keeps its
 * simpler direct slot rather than an always-empty closure wrapper. */
function concreteMethodBoundWitnesses(
  ctx: AnalysisContext,
  isImplProvided: boolean,
  impl: RegisteredImpl | undefined,
  bindings: ReadonlyMap<string, Semantics.Type>,
): Option<readonly WitnessRef[]> {
  if (
    !isImplProvided ||
    impl === undefined ||
    impl.isBlanket ||
    impl.implGenericParamPositions.size === 0
  ) {
    return none();
  }
  const boundWitnesses = resolveImplBoundWitnesses(
    ctx,
    bindings,
    impl.genericParamBounds,
    impl.implGenericParamPositions,
  );
  assert(
    isSome(boundWitnesses),
    "ICE: a concrete impl's own bounds failed to resolve after findRegisteredImpl already matched it against this receiver",
  );
  return boundWitnesses;
}

/** `WitnessMethod.concreteImplScopeId` - `some(...)` for a method a
 * *concrete* impl provides, the mirror case to `resolveBlanketImplScopeId`. */
function resolveConcreteImplScopeId(
  receiverType: Semantics.Type,
  traitId: string,
  isImplProvided: boolean,
  impl: RegisteredImpl | undefined,
): Option<string> {
  if (!isImplProvided || impl === undefined || impl.isBlanket) return none();
  return some(
    `${targetArgSlotsIdentity(typeIdentity(receiverType), impl.targetTypeArguments)}#${targetArgSlotsIdentity(traitId, impl.traitTypeArguments)}`,
  );
}

/** Walks one supertrait DAG, filling `byName`. `seen` and `byName` are shared
 * across the whole walk - not copied per branch - so a diamond's shared
 * ancestor is visited (and its methods recorded) exactly once.
 * `requestedTypeArguments` is only ever passed for `traitId` itself, the
 * witness's own directly-requested trait - re-deriving it with an empty
 * request here (instead of the specific instantiation already matched
 * upstream, e.g. `Tag<str>`) could silently pick an earlier, different
 * impl of the same bare trait (`Tag<i32>`) and record the wrong method
 * source/scope. Never threaded into the supertrait recursion below, since a
 * supertrait's own bound is unparameterized here regardless. */
function collectWitnessMethods(
  ctx: AnalysisContext,
  traitId: string,
  receiverType: Semantics.Type,
  requestedTypeArguments: readonly Semantics.Type[],
  seen: Set<string>,
  byName: Map<string, WitnessMethod>,
): void {
  if (seen.has(traitId)) return;
  seen.add(traitId);
  const trait = ctx.traitRegistry.get(traitId);
  if (trait === undefined) return;
  const bindings = new Map<string, Semantics.Type>();
  const impl = findRegisteredImpl(
    ctx,
    receiverType,
    traitId,
    requestedTypeArguments,
    new Set(),
    bindings,
  );
  const bareTrait = bareTypeName(traitId);
  for (const method of trait.methods) {
    if (byName.has(method.name)) continue;
    const isImplProvided =
      !method.isDefault ||
      (impl?.providedMethods.includes(method.name) ?? false);
    let ownWitnessParamCount = 0;
    for (const traits of method.genericParamBounds.values()) {
      ownWitnessParamCount += traits.length;
    }
    byName.set(method.name, {
      name: method.name,
      source: isImplProvided ? "impl" : "default",
      definingTrait: bareTrait,
      definingTraitId: traitId,
      blanketBoundWitnesses: blanketMethodBoundWitnesses(
        ctx,
        receiverType,
        isImplProvided,
        impl,
        bindings,
      ),
      blanketImplScopeId: resolveBlanketImplScopeId(
        traitId,
        isImplProvided,
        impl,
      ),
      concreteImplScopeId: resolveConcreteImplScopeId(
        receiverType,
        traitId,
        isImplProvided,
        impl,
      ),
      concreteBoundWitnesses: concreteMethodBoundWitnesses(
        ctx,
        isImplProvided,
        impl,
        bindings,
      ),
      ownWitnessParamCount,
    });
  }
  for (const supertrait of trait.supertraits) {
    collectWitnessMethods(ctx, supertrait, receiverType, [], seen, byName);
  }
}

/**
 * Every struct/enum/trait name visible at one point in the program, each
 * mapped to its declaring identifier's own `tokenId` - a purely structural,
 * shadowing-aware resolution computed directly from the AST's own shape
 * (mirroring `registerTypeDecls`'s per-block pre-registration and
 * `ScopeFrame`'s innermost-shadows-outer lookup), with no dependency on
 * live `ctx.frames` state. This is what lets an impl's target type and
 * trait reference resolve to the *specific* declaration in scope - two
 * shadowed same-named local structs never collide, since each keeps its
 * own tokenId all the way through.
 */
interface StructuralScope {
  readonly structs: ReadonlyMap<string, number>;
  readonly enums: ReadonlyMap<string, number>;
  readonly traits: ReadonlyMap<string, number>;
  /** Every struct and enum above, by its name's tokenId. */
  readonly declarations: ReadonlyMap<
    number,
    Parser.StructDecl | Parser.EnumDecl
  >;
}

const EMPTY_STRUCTURAL_SCOPE: StructuralScope = {
  structs: new Map(),
  enums: new Map(),
  traits: new Map(),
  declarations: new Map(),
};

/** Extends `scope` with every struct/enum/trait declared directly in
 * `items` (not recursing into nested bodies) - shadowing whatever the
 * enclosing scope already bound for the same name, the same way a real
 * nested block's own type declarations shadow an outer one. A same-name
 * duplicate is reported by `declareStructName`/`declareEnumName`/
 * `declareTraitName` in the live-frame pass, not here. */
function extendStructuralScope(
  scope: StructuralScope,
  items: readonly (Parser.Item | Parser.Statement)[],
): StructuralScope {
  // Most item lists declare no type, such as an impl body, and copying the
  // maps for each of them is quadratic in the number of types.
  const declaresType = items.some(
    (item) =>
      item.kind === "Struct" || item.kind === "Enum" || item.kind === "Trait",
  );
  if (!declaresType) return scope;
  const structs = new Map(scope.structs);
  const enums = new Map(scope.enums);
  const traits = new Map(scope.traits);
  const declarations = new Map(scope.declarations);
  for (const item of items) {
    if (item.kind === "Struct" || item.kind === "Enum") {
      declarations.set(item.name.tokenId, item);
    }
    if (item.kind === "Struct") structs.set(item.name.text, item.name.tokenId);
    else if (item.kind === "Enum") enums.set(item.name.text, item.name.tokenId);
    else if (item.kind === "Trait")
      traits.set(item.name.text, item.name.tokenId);
  }
  return { structs, enums, traits, declarations };
}

/** One item found anywhere in the program by `collectAllItems`, alongside
 * how deeply nested it is (0 = a top-level program item) and the
 * `StructuralScope` visible at that exact point. Impl/trait registration
 * needs every declaration regardless of nesting - a value can flow out of
 * the scope it was constructed in and still need its trait impl resolved
 * far from where either was declared. */
interface DepthedItem {
  readonly item: Parser.Item | Parser.Statement;
  readonly depth: number;
  readonly scope: StructuralScope;
}

/**
 * Walks the whole program looking for every item, including one nested
 * inside a function body, an `impl`/`trait` body, or a block in any
 * expression position - not just top-level items, since `impl`/`trait` are
 * valid statements and take program-wide effect regardless of where they're
 * declared.
 */
function collectAllItems(
  items: readonly (Parser.Item | Parser.Statement)[],
  depth: number,
  enclosingScope: StructuralScope = EMPTY_STRUCTURAL_SCOPE,
): readonly DepthedItem[] {
  const scope = extendStructuralScope(enclosingScope, items);
  return collectItemsWithScope(items, depth, scope);
}

/** Walks `items` against an already-extended `scope`, shared by
 * `collectAllItems` (which extends the scope itself) and `collectBlockItems`
 * (which extends it once and reuses the result for the trailing expression
 * too - extending twice over the same statements would double-report a
 * same-scope duplicate trait). */
function collectItemsWithScope(
  items: readonly (Parser.Item | Parser.Statement)[],
  depth: number,
  scope: StructuralScope,
): readonly DepthedItem[] {
  return items.flatMap((item): readonly DepthedItem[] => {
    const self: DepthedItem = { item, depth, scope };
    if (item.kind === "Function") {
      return [self, ...collectBlockItems(item.body, depth + 1, scope)];
    }
    if (item.kind === "Impl" || item.kind === "Trait") {
      // Every other member is dropped after parsing, so an impl inside one
      // would resolve but never be emitted.
      const lowered = item.items.filter(
        (member) =>
          member.kind === "Function" ||
          member.kind === "Const" ||
          member.kind === "Impl",
      );
      return [self, ...collectAllItems(lowered, depth + 1, scope)];
    }
    if (item.kind === "ExpressionStatement") {
      return [self, ...collectExpressionItems(item.expression, depth, scope)];
    }
    if (item.kind === "Static") {
      return [self, ...collectExpressionItems(item.value, depth, scope)];
    }
    if (item.kind === "LetStatement" && isSome(item.initializer)) {
      return [
        self,
        ...collectExpressionItems(item.initializer.value, depth, scope),
      ];
    }
    return [self];
  });
}

function collectBlockItems(
  block: Parser.Block,
  depth: number,
  enclosingScope: StructuralScope,
): readonly DepthedItem[] {
  const scope = extendStructuralScope(enclosingScope, block.statements);
  const inner = collectItemsWithScope(block.statements, depth, scope);
  return isSome(block.trailingExpression)
    ? [
        ...inner,
        ...collectExpressionItems(block.trailingExpression.value, depth, scope),
      ]
    : inner;
}

function collectExpressionItems(
  expr: Parser.Expression,
  depth: number,
  scope: StructuralScope,
): readonly DepthedItem[] {
  return expr.kind === "Block"
    ? collectBlockItems(expr, depth + 1, scope)
    : childExpressions(expr).flatMap((child) =>
        collectExpressionItems(child, depth, scope),
      );
}

/** True when `Self` names the trait's own implementing type here (`Self`,
 * not `Self::Assoc`), at any depth a `dyn` argument type can nest one. */
function typeMentionsSelf(type: Parser.Type): boolean {
  switch (type.kind) {
    case "NamedType":
      return (
        (type.path.segments.length === 1 && type.path.segments[0] === "Self") ||
        type.typeArguments.some(typeMentionsSelf)
      );
    case "ReferenceType":
      return typeMentionsSelf(type.referent);
    case "ArrayType":
      return typeMentionsSelf(type.elementType);
    case "DynType":
      return type.bound.typeArguments.some(typeMentionsSelf);
    case "UnitType":
      return false;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** The trait's own first method taking `Self` in a non-receiver argument
 * position - `none()` when the trait's own methods are all object-safe
 * (supertraits are folded in later by `propagateSupertraitObjectSafety`). A
 * `Receiver` carries no type of its own, so every `Self` reachable through a
 * method's `params` is necessarily non-receiver. */
function ownSelfArgMethod(item: Parser.TraitDecl): Option<SelfArgMethod> {
  for (const member of item.items) {
    if (member.kind !== "Function" && member.kind !== "FunctionSignature") {
      continue;
    }
    const signature = member.kind === "Function" ? member.signature : member;
    if (signature.params.some((param) => typeMentionsSelf(param.type))) {
      return some({
        methodName: signature.name.text,
        declaringTrait: item.name.text,
      });
    }
  }
  return none();
}

/** After every trait is registered with its own object-safety verdict, a
 * trait with an object-safe body still isn't object-safe if any trait in its
 * supertrait chain isn't. */
function propagateSupertraitObjectSafety(ctx: AnalysisContext): void {
  for (const [name, trait] of ctx.traitRegistry) {
    if (isSome(trait.notObjectSafe)) continue;
    const viaSupertrait = firstNonObjectSafeSupertrait(
      ctx,
      trait.supertraits,
      new Set([name]),
    );
    if (isSome(viaSupertrait)) {
      ctx.traitRegistry.set(name, { ...trait, notObjectSafe: viaSupertrait });
    }
  }
}

function firstNonObjectSafeSupertrait(
  ctx: AnalysisContext,
  supertraitNames: readonly string[],
  visiting: ReadonlySet<string>,
): Option<SelfArgMethod> {
  for (const supertraitName of supertraitNames) {
    if (visiting.has(supertraitName)) continue;
    const supertrait = ctx.traitRegistry.get(supertraitName);
    if (supertrait === undefined) continue;
    if (isSome(supertrait.notObjectSafe)) return supertrait.notObjectSafe;
    const viaChain = firstNonObjectSafeSupertrait(
      ctx,
      supertrait.supertraits,
      new Set(visiting).add(supertraitName),
    );
    if (isSome(viaChain)) return viaChain;
  }
  return none();
}

/** `RegisteredTrait.supertraitArgs` - each supertrait bound's own written
 * type arguments (`trait Ord<T>: Eq<T>`'s `[T]`), resolved under the
 * caller's already-pushed generic scope so a reference to this trait's own
 * parameter resolves to that parameter's `NamedType`, left for
 * `checkSupertraitCompleteness` to substitute per impl. Keyed by the same
 * resolved supertrait id `RegisteredTrait.supertraits` carries. */
function resolveSupertraitArgs(
  ctx: AnalysisContext,
  item: Parser.TraitDecl,
  scope: StructuralScope,
): ReadonlyMap<string, readonly Semantics.Type[]> {
  const result = new Map<string, readonly Semantics.Type[]>();
  for (const bound of item.supertraits) {
    if (bound.kind !== "PathTraitBound") continue;
    const bareName = bound.path.segments.at(-1) ?? "";
    result.set(
      resolveTraitIdentity(bareName, scope),
      bound.typeArguments.map((arg) =>
        resolveSlice1Type(ctx, arg, arg.tokenId),
      ),
    );
  }
  return result;
}

/** Resolves the types a trait caches outside its method signatures: its
 * generic defaults and its supertrait arguments. */
function resolveTraitHeaderTypes(
  ctx: AnalysisContext,
  item: Parser.TraitDecl,
  scope: StructuralScope,
): {
  readonly genericParamDefaults: ReadonlyMap<string, Semantics.Type>;
  readonly supertraitArgs: ReadonlyMap<string, readonly Semantics.Type[]>;
} {
  const decl = buildTraitDecl(item);
  pushGenericParams(ctx, item.generics, item.whereClause);
  // A default naming `Self` (`trait Add<Rhs = Self>`) needs this trait's
  // own abstract Self pushed to resolve to the symbolic `NamedType{Self}`
  // placeholder `resolveTraitMethodsQuiet` already produces for method
  // signatures - without it, `resolveSelfNamedType` sees no SelfContext at
  // all and silently degrades to the `UnitType` error-recovery placeholder.
  pushSelfContext(ctx, {
    kind: "Trait",
    traitName: decl.traitId,
    associatedTypes: decl.associatedTypes,
  });
  const genericParamDefaults = resolveGenericParamDefaults(ctx, item.generics);
  popSelfContext(ctx);
  const supertraitArgs = resolveSupertraitArgs(ctx, item, scope);
  popGenericParams(ctx);
  return { genericParamDefaults, supertraitArgs };
}

/** Re-resolves every trait's cached types once the struct and enum bodies
 * exist. `registerTraits` has to run first (a `dyn Trait` field reads the
 * registry), so it resolved against name-only placeholders: an omitted
 * generic default (`Marker` for `Marker<T = i32>`) was missing from the cache
 * and a `dyn Trait` default was not yet resolvable. */
function refreshTraitTypes(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
): void {
  const traitItems = allItems.flatMap(({ item, scope }) =>
    item.kind === "Trait" ? [{ item, scope }] : [],
  );
  // A method bound can name a later trait, so every header (a trait's own
  // defaults) must be final before any method signature reads one.
  for (const { item, scope } of traitItems) {
    validateTraitBoundNames(ctx, item.supertraits, (name) =>
      resolveTraitIdentity(name, scope),
    );
    const traitId = scopedTypeName(item.name.tokenId, item.name.text);
    const existing = ctx.traitRegistry.get(traitId);
    if (existing === undefined) continue;
    ctx.traitRegistry.set(traitId, {
      ...existing,
      ...resolveTraitHeaderTypes(ctx, item, scope),
    });
  }
  for (const { item, scope } of traitItems) {
    const traitId = scopedTypeName(item.name.tokenId, item.name.text);
    const existing = ctx.traitRegistry.get(traitId);
    if (existing === undefined) continue;
    ctx.traitRegistry.set(traitId, {
      ...existing,
      methods: resolveTraitMethodsQuiet(ctx, item, traitId, scope),
    });
  }
}

/**
 * Registers every `trait`'s own name and supertraits into `ctx.traitRegistry`
 * first, then validates every supertrait reference in a second pass over
 * only the traits just registered - so `trait A: B {}` declared before
 * `trait B {}` still resolves (both are registered before either's
 * supertraits are checked), while a genuinely undeclared supertrait is
 * still rejected. Supertrait object safety is folded in last, once every
 * trait's own verdict is known.
 */
function registerTraits(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
): void {
  const traitItems: { item: Parser.TraitDecl; scope: StructuralScope }[] = [];
  for (const { item, scope } of allItems) {
    if (item.kind !== "Trait") continue;
    const decl = buildTraitDecl(item);
    const { genericParamDefaults, supertraitArgs } = resolveTraitHeaderTypes(
      ctx,
      item,
      scope,
    );
    ctx.traitRegistry.set(decl.traitId, {
      supertraits: decl.supertraits.map((name) =>
        resolveTraitIdentity(name, scope),
      ),
      supertraitArgs,
      methods: decl.methods,
      associatedTypes: decl.associatedTypes,
      genericParams: genericParamNames(item.generics),
      genericParamDefaults,
      notObjectSafe: ownSelfArgMethod(item),
    });
    traitItems.push({ item, scope });
  }
  // A third pass, once every trait name is registered, resolves each method's
  // real signature (quietly - `analyzeTraitDecl` re-resolves and owns the
  // diagnostics) so a call site or `dyn Trait` can read a trait method's
  // actual return type instead of `buildTraitDecl`'s unit placeholder.
  for (const { item, scope } of traitItems) {
    const traitId = scopedTypeName(item.name.tokenId, item.name.text);
    const existing = ctx.traitRegistry.get(traitId);
    if (existing === undefined) continue;
    ctx.traitRegistry.set(traitId, {
      ...existing,
      methods: resolveTraitMethodsQuiet(ctx, item, traitId, scope),
    });
  }
  propagateSupertraitObjectSafety(ctx);
}

/** `scope` is the `StructuralScope` at this trait's own declaration point -
 * live `ctx.frames` don't yet reflect a nested trait's own block scope this
 * early in `analyze()` (no block has actually been walked yet), so a bound
 * naming a trait declared in that same nested scope (`fn f<T: Local>(...)`
 * inside a nested `trait Container` sharing a block with a nested `trait
 * Local`) must resolve against `scope` instead of `lookupTrait`, or it
 * silently resolves to an unrelated outer same-named trait (or nothing). */
function resolveTraitMethodsQuiet(
  ctx: AnalysisContext,
  item: Parser.TraitDecl,
  traitId: string,
  scope: StructuralScope,
): readonly Semantics.TraitMethod[] {
  const resolveTraitName = (name: string): string =>
    resolveTraitIdentity(name, scope);
  pushSelfContext(ctx, {
    kind: "Trait",
    traitName: traitId,
    associatedTypes: requiredAssociatedTypeNames(item.items),
  });
  const methods = item.items.flatMap(
    (decl): readonly Semantics.TraitMethod[] => {
      if (decl.kind === "FunctionSignature") {
        return [
          resolveTraitMethodSignature(
            ctx,
            item.generics,
            item.whereClause,
            decl,
            false,
            resolveSlice1Type,
            resolveTraitName,
          ),
        ];
      }
      if (decl.kind === "Function") {
        return [
          resolveTraitMethodSignature(
            ctx,
            item.generics,
            item.whereClause,
            decl.signature,
            true,
            resolveSlice1Type,
            resolveTraitName,
          ),
        ];
      }
      return [];
    },
  );
  popSelfContext(ctx);
  return methods;
}

/**
 * Warns when a non-top-level `impl` still takes program-wide effect despite
 * living in a nested scope - the common, unsurprising case (both the impl
 * and its target type are local to the same nested scope, so nothing
 * outside that scope could construct a value needing the impl anyway) is
 * deliberately not flagged: `targetTypeName` only appears here when it was
 * itself declared at the program's top level, so a value of that type can
 * always reach code outside the impl's own declaring scope. A blanket impl
 * always warns when nested, since it can affect any external type
 * satisfying its bound, not just one named locally.
 */
function warnIfSurprisinglyVisible(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  incoming: RegisteredImpl,
  topLevelStructEnumNames: ReadonlySet<string>,
): void {
  if (incoming.isBlanket) {
    emitWarning(
      ctx,
      {
        kind: "SemBlanketImplGlobalScope",
        trait: bareTypeName(incoming.traitName),
      },
      item.tokenId,
    );
    return;
  }
  if (!topLevelStructEnumNames.has(incoming.targetTypeName)) return;
  emitWarning(
    ctx,
    {
      kind: "SemImplGlobalScope",
      trait: bareTypeName(incoming.traitName),
      target: bareTypeName(incoming.targetTypeName),
    },
    item.tokenId,
  );
}

/** Every top-level struct/enum's own real identity - what
 * `warnIfSurprisinglyVisible` checks a nested impl's resolved target type
 * against. */
function collectTopLevelStructEnumNames(
  allItems: readonly DepthedItem[],
): ReadonlySet<string> {
  return new Set(
    allItems.flatMap(({ item, depth }) =>
      depth === 0 && (item.kind === "Struct" || item.kind === "Enum")
        ? [scopedTypeName(item.name.tokenId, item.name.text)]
        : [],
    ),
  );
}

/**
 * Resolves a bare struct/enum name against `scope`'s own shadowing-aware
 * bindings to the real, collision-free identity `scopedTypeName` will
 * independently produce for that exact declaration - `none()` when the
 * name isn't a struct/enum in scope at all (a blanket impl's own type
 * parameter, or a genuinely unresolved name).
 */
function resolveStructOrEnumIdentity(
  name: string,
  scope: StructuralScope,
): Option<string> {
  const structTokenId = scope.structs.get(name);
  if (structTokenId !== undefined) {
    return some(scopedTypeName(structTokenId, name));
  }
  const enumTokenId = scope.enums.get(name);
  if (enumTokenId !== undefined) {
    return some(scopedTypeName(enumTokenId, name));
  }
  return none();
}

/** The name a method-dispatch target is keyed and emitted under: the scoped
 * declaration name for a struct/enum, the primitive's own spelling otherwise. */
function implTargetKeyName(type: Semantics.Type): string {
  return isNominalType(type) ? type.name : describeType(type);
}

const PRIMITIVE_TYPE_KINDS: ReadonlySet<string> = new Set([
  "PrimitiveBooleanType",
  "PrimitiveStringType",
  "PrimitiveCharType",
  "PrimitiveI8Type",
  "PrimitiveI16Type",
  "PrimitiveI32Type",
  "PrimitiveI64Type",
  "PrimitiveU8Type",
  "PrimitiveU16Type",
  "PrimitiveU32Type",
  "PrimitiveU64Type",
  "PrimitiveUsizeType",
  "PrimitiveIsizeType",
  "PrimitiveF32Type",
  "PrimitiveF64Type",
]);

function isPrimitiveType(type: Semantics.Type): boolean {
  return PRIMITIVE_TYPE_KINDS.has(type.kind);
}

function primitiveTargetType(name: string): Semantics.Type | undefined {
  const primitive = namedTypeToPrimitive(name);
  return isSome(primitive) ? primitive.value : undefined;
}

/** `resolveStructOrEnumIdentity` widened to a primitive target
 * (`impl Clone for i32`): a primitive has no declaration to shadow, so its
 * identity is its own name, matching `typeIdentity`'s fallback for a
 * non-nominal type. A user struct/enum of the same name still wins. */
function resolveImplTargetIdentity(
  name: string,
  scope: StructuralScope,
): Option<string> {
  const nominal = resolveStructOrEnumIdentity(name, scope);
  if (isSome(nominal)) return nominal;
  return mapSome(namedTypeToPrimitive(name), describeType);
}

/** The concrete `StructType`/`EnumType` for a name resolved through the
 * structural scope rather than live frames - the prepass resolution, since a
 * block-local target isn't in scope yet. `typeIdentity` of the result equals
 * `resolveStructOrEnumIdentity(name)` and matches the analyzed decl's own
 * `.type`, so a `methodIndex` key built from it lines up at every call site. */
function structuralStructOrEnumType(
  name: string,
  scope: StructuralScope,
): Semantics.Type | undefined {
  const structTokenId = scope.structs.get(name);
  if (structTokenId !== undefined) {
    return {
      kind: "StructType",
      name: scopedTypeName(structTokenId, name),
      typeArguments: [],
    };
  }
  const enumTokenId = scope.enums.get(name);
  if (enumTokenId !== undefined) {
    return {
      kind: "EnumType",
      name: scopedTypeName(enumTokenId, name),
      typeArguments: [],
    };
  }
  return undefined;
}

/** `resolveStructOrEnumIdentity`'s trait counterpart, for the prepass sites
 * that resolve a trait reference against a `StructuralScope` rather than
 * live frames - falls back to the bare name so a genuinely undeclared
 * reference still fails the `traitRegistry` lookup and gets reported. */
function resolveTraitIdentity(name: string, scope: StructuralScope): string {
  const tokenId = scope.traits.get(name);
  return tokenId === undefined ? name : scopedTypeName(tokenId, name);
}

/** Strips a struct/enum's real scoped identity back to its bare,
 * user-facing name for a diagnostic message - the same stripping
 * `describeType`'s own `StructType`/`EnumType` case applies. */
function bareTypeName(identity: string): string {
  return identity.split("::").pop() ?? identity;
}

/** Strips every scope qualifier from an identity, including those of nested
 * element types, for text a person reads (an emitted type tag). */
export function unscopedTypeName(identity: string): string {
  return identity.replace(/scoped\(\d+\)::/g, "");
}

/** A witness names its trait by instance (`Tag<i32>`), while per-trait tables
 * are keyed by the declaration (`Tag`); trait arguments are the only `<` an
 * identity can contain. */
export function traitDeclarationId(traitInstanceId: string): string {
  const open = traitInstanceId.indexOf("<");
  return open === -1 ? traitInstanceId : traitInstanceId.slice(0, open);
}

function reportMissingRequiredMethods(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitName: string,
  targetTypeName: string,
  providedMethods: readonly string[],
): void {
  const methods = ctx.traitRegistry.get(traitName)?.methods ?? [];
  for (const method of methods) {
    if (method.isDefault || providedMethods.includes(method.name)) continue;
    emitError(
      ctx,
      {
        kind: "SemImplMissingMethod",
        trait: bareTypeName(traitName),
        target: bareTypeName(targetTypeName),
        method: method.name,
      },
      item.tokenId,
    );
  }
}

/** Mirrors `reportMissingRequiredMethods` for a trait's own required
 * associated types (`type Name;`, no value) - every required one absent
 * from this impl's own `type Name = Value;` definitions is a separate
 * diagnostic. */
function reportMissingAssociatedTypes(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitName: string,
  targetTypeName: string,
  providedAssociatedTypes: readonly string[],
): void {
  const required = ctx.traitRegistry.get(traitName)?.associatedTypes ?? [];
  for (const name of required) {
    if (providedAssociatedTypes.includes(name)) continue;
    emitError(
      ctx,
      {
        kind: "SemImplMissingAssociatedType",
        trait: bareTypeName(traitName),
        target: bareTypeName(targetTypeName),
        assocName: name,
      },
      item.tokenId,
    );
  }
}

/** `traitName`'s own directly declared associated-type names (empty for an
 * unregistered or associated-type-free trait) - shared by the completeness
 * check above and the two places that build an impl's own resolved
 * `associatedTypeDefs` map, so a definition the trait doesn't declare is
 * excluded from both consistently, not just flagged in one of them. */
function declaredAssociatedTypeNames(
  ctx: AnalysisContext,
  traitName: string,
): readonly string[] {
  return ctx.traitRegistry.get(traitName)?.associatedTypes ?? [];
}

/** The mirror image of `reportMissingAssociatedTypes`: a `type Name =
 * Value;` this impl defines that the trait doesn't declare at all (as
 * opposed to omitting one the trait requires) - reported once here, in the
 * same prepass, rather than in `analyzeImplDecl`'s own real pass, so it
 * isn't double-reported once per pass. */
function reportExtraAssociatedTypes(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitName: string,
  targetTypeName: string,
  providedAssociatedTypes: readonly string[],
): void {
  const declared = declaredAssociatedTypeNames(ctx, traitName);
  for (const name of providedAssociatedTypes) {
    if (declared.includes(name)) continue;
    emitError(
      ctx,
      {
        kind: "SemImplDefinesUndeclaredAssocType",
        trait: bareTypeName(traitName),
        target: bareTypeName(targetTypeName),
        assocName: name,
      },
      item.tokenId,
    );
  }
}

/** `resolveSlice1Type` resolves an unbound impl-level generic parameter to
 * its own abstract `NamedType`, wherever it appears - including nested
 * inside a further struct/enum instantiation - so recognizing that shape is
 * enough to recurse correctly without a separate parser-level walk. */
function classifyTargetArgSlot(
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
function resolveTypeArgumentSlots(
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

function resolveTargetTypeArguments(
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
function materializeTraitTypeArgumentSlots(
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

/** The facts `registerOneImpl` needs resolved under the impl's own pushed
 * generic-param scope: each associated-type definition, and the target's
 * and trait ref's own type-argument slots. */
function resolveImplRegistrationFacts(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  traitId: string,
  declaredAssocNames: readonly string[],
): {
  readonly associatedTypeDefs: Map<string, Semantics.Type>;
  readonly targetTypeArguments: readonly TargetArgSlot[];
  readonly traitTypeArguments: readonly TargetArgSlot[];
  readonly blanketBounds: readonly Semantics.BoundTraitRef[];
  readonly resolvedTargetType: Semantics.Type;
} {
  const associatedTypeDefs = new Map<string, Semantics.Type>();
  for (const alias of item.items) {
    if (alias.kind !== "TypeAlias" || !isSome(alias.value)) continue;
    if (!declaredAssocNames.includes(alias.name.text)) continue;
    associatedTypeDefs.set(
      alias.name.text,
      resolveSlice1Type(ctx, alias.value.value, alias.value.value.tokenId),
    );
  }
  const implGenericNames = new Set(genericParamNames(item.generics));
  const targetTypeArguments = resolveTargetTypeArguments(
    ctx,
    item.type,
    implGenericNames,
  );
  const traitTypeArguments = isSome(item.traitRef)
    ? materializeTraitTypeArgumentSlots(
        ctx,
        traitId,
        resolveTypeArgumentSlots(
          ctx,
          item.traitRef.value.typeArguments,
          implGenericNames,
        ),
        implGenericNames,
        item.traitRef.value.tokenId,
      )
    : [];
  // A blanket impl's own bound (`impl<T: Convert<i32>> Show for T`) can be
  // parameterized too - resolved the same way an ordinary generic-param
  // bound is, under this impl's own generic scope, so its type arguments
  // (not just its bare trait name) carry through to satisfiability
  // checking and witness composition.
  const bareTargetName =
    item.type.kind === "NamedType" ? item.type.path.segments.at(-1) : undefined;
  const blanketBounds =
    bareTargetName !== undefined
      ? (resolveBoundNames(
          ctx,
          genericParamBoundNames(item.generics, item.whereClause),
        ).get(bareTargetName) ?? [])
      : [];
  return {
    associatedTypeDefs,
    targetTypeArguments,
    traitTypeArguments,
    blanketBounds,
    resolvedTargetType: resolveSlice1Type(ctx, item.type, item.type.tokenId),
  };
}

/** An overlap that holds regardless of blanket bounds is a definite conflict
 * reported now; one that exists only if a blanket impl's bounds hold for the
 * concrete target is deferred until every impl is registered. */
function reportImplOverlap(
  ctx: AnalysisContext,
  incoming: RegisteredImpl,
): void {
  const overlapping = ctx.implRegistry.filter(
    (registered) =>
      registered.traitName === incoming.traitName &&
      implsOverlap(registered, incoming),
  );
  const existing = overlapping.find(
    (registered) => !overlapDependsOnBlanketBounds(registered, incoming),
  );
  for (const registered of overlapping) {
    if (overlapDependsOnBlanketBounds(registered, incoming)) {
      ctx.pendingBlanketOverlaps.push({ incoming, existing: registered });
    }
  }
  if (existing === undefined) return;
  emitError(
    ctx,
    implOverlapKind(incoming.traitName, incoming, existing),
    incoming.tokenId,
    relatedSpanAt(ctx, existing.tokenId, {
      kind: "LabelFirstImplementedHere",
    }),
  );
}

/** Registers one `impl`'s coherence/completeness/visibility facts, or
 * `undefined` for a not-yet-handled shape (no trait, or a target that
 * doesn't resolve to any struct/enum in scope). Split out of `registerImpls`
 * to keep that loop itself simple. A concrete (non-blanket) target resolves
 * through `scope` to its real, shadowing-aware identity - the bare source
 * spelling alone would conflate two same-named structs in different
 * scopes. A blanket impl's target is its own type parameter name (`T`),
 * never a struct/enum, so it keeps the bare spelling unchanged. */
function registerOneImpl(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  depth: number,
  scope: StructuralScope,
  topLevelStructEnumNames: ReadonlySet<string>,
): RegisteredImpl | undefined {
  const decl = buildImplDecl(item);
  pushGenericParams(ctx, item.generics, item.whereClause);
  validateGenericParamBounds(ctx, item.generics, item.whereClause, (name) =>
    resolveTraitIdentity(name, scope),
  );
  validateGenericParamDefaults(ctx, item.generics);
  popGenericParams(ctx);
  const traitRef = decl.traitRef;
  const bareTargetTypeName = decl.targetTypeName;
  if (!isSome(traitRef) || !isSome(bareTargetTypeName)) return undefined;
  const targetTypeName = decl.isBlanket
    ? some(bareTargetTypeName.value)
    : resolveImplTargetIdentity(bareTargetTypeName.value, scope);
  if (!isSome(targetTypeName)) return undefined;
  const bareTraitName = traitRef.value.name;
  const traitName = resolveTraitIdentity(bareTraitName, scope);
  if (!ctx.traitRegistry.has(traitName)) {
    emitError(
      ctx,
      { kind: "SemCannotFindTrait", name: bareTraitName },
      traitRef.value.tokenId,
    );
    return undefined;
  }
  if (isSome(item.traitRef)) {
    checkTraitArgCount(
      ctx,
      traitName,
      bareTraitName,
      item.traitRef.value.typeArguments.length,
      traitRef.value.tokenId,
    );
  }
  const declaredNames = declaredAssociatedTypeNames(ctx, traitName);
  pushGenericParams(ctx, item.generics, item.whereClause);
  const {
    associatedTypeDefs,
    targetTypeArguments,
    traitTypeArguments,
    blanketBounds,
    resolvedTargetType,
  } = resolveImplRegistrationFacts(ctx, item, traitName, declaredNames);
  const genericParamBounds = decl.isBlanket
    ? new Map<string, readonly Semantics.BoundTraitRef[]>()
    : resolveBoundNames(
        ctx,
        genericParamBoundNames(item.generics, item.whereClause),
        (name) => resolveTraitIdentity(name, scope),
      );
  popGenericParams(ctx);
  const implGenericParamPositions = decl.isBlanket
    ? new Map<string, readonly ImplParamPathStep[]>()
    : implGenericParamTargetPositions(
        new Set(genericParamNames(item.generics)),
        item.type,
      );
  const incoming: RegisteredImpl = {
    traitName,
    traitTypeArguments,
    targetTypeName: targetTypeName.value,
    targetTypeArguments,
    resolvedTargetType,
    isBlanket: decl.isBlanket,
    blanketBounds,
    genericParamBounds,
    implGenericParamPositions,
    providedMethods: decl.providedMethods,
    associatedTypeDefs,
    tokenId: item.tokenId,
  };
  reportImplOverlap(ctx, incoming);
  ctx.implRegistry.push(incoming);
  if (depth > 0) {
    warnIfSurprisinglyVisible(ctx, item, incoming, topLevelStructEnumNames);
  }
  reportMissingRequiredMethods(
    ctx,
    item,
    traitName,
    incoming.targetTypeName,
    decl.providedMethods,
  );
  reportMissingAssociatedTypes(
    ctx,
    item,
    traitName,
    incoming.targetTypeName,
    decl.providedAssociatedTypes,
  );
  reportExtraAssociatedTypes(
    ctx,
    item,
    traitName,
    incoming.targetTypeName,
    decl.providedAssociatedTypes,
  );
  return incoming;
}

/** The concrete type arguments a supertrait bound actually requires for one
 * specific impl of the child trait (`impl Ord<i32> for P` requiring
 * `Eq<i32>`, not a bare `Eq`) - substitutes the child trait's own declared
 * generic parameters, positionally bound to `impl`'s own resolved trait
 * arguments, into the supertrait bound's declared (still-abstract)
 * arguments. Empty when the supertrait bound itself takes none. */
function substitutedSupertraitRequest(
  trait: RegisteredTrait,
  supertrait: string,
  impl: RegisteredImpl,
  tokenId: number,
): readonly Semantics.Type[] {
  const args = trait.supertraitArgs.get(supertrait);
  if (args === undefined || args.length === 0) return [];
  const bindings: GenericBindings = new Map();
  for (const [i, name] of trait.genericParams.entries()) {
    const slot = impl.traitTypeArguments[i];
    if (slot !== undefined) {
      bindings.set(name, {
        type: resolveTargetArgSlotType(slot, new Map(), tokenId),
        tokenId,
      });
    }
  }
  return args.map((arg) => substituteGenericType(arg, bindings));
}

/** A registered impl paired with its parsed declaration, for checks that
 * need the declaration's own generic parameters back in scope. */
interface DeclaredImpl {
  readonly impl: RegisteredImpl;
  readonly decl: Parser.ImplDecl;
}

/** A concrete impl missing one of its trait's own supertrait
 * implementations - deferred until every impl is registered, so
 * declaration order within the program doesn't matter. */
function checkSupertraitCompleteness(
  ctx: AnalysisContext,
  concreteImpls: readonly DeclaredImpl[],
): void {
  for (const { impl, decl } of concreteImpls) {
    const trait = ctx.traitRegistry.get(impl.traitName);
    if (trait === undefined) continue;
    for (const supertrait of trait.supertraits) {
      const requestedTypeArguments = substitutedSupertraitRequest(
        trait,
        supertrait,
        impl,
        impl.tokenId,
      );
      // The impl's own generic parameters are in scope here so a bound it
      // declares (`impl<T: PartialEq + Eq> Eq for W<T>`) can satisfy the
      // supertrait impl's own bound on the same abstract parameter.
      pushGenericParams(ctx, decl.generics, decl.whereClause);
      const satisfied = isSome(
        resolveTraitBoundForTypeName(
          ctx,
          impl.resolvedTargetType,
          supertrait,
          requestedTypeArguments,
        ),
      );
      popGenericParams(ctx);
      if (satisfied) continue;
      emitError(
        ctx,
        {
          kind: "SemTraitBoundNotSatisfied",
          typeName: bareTypeName(impl.targetTypeName),
          trait: bareTypeName(supertrait),
        },
        impl.tokenId,
      );
    }
  }
}

/** A bounded blanket impl against a concrete one: structurally they overlap,
 * but they only truly conflict when the concrete target satisfies the
 * blanket's bounds, which depends on impls not necessarily registered yet. */
function overlapDependsOnBlanketBounds(
  a: RegisteredImpl,
  b: RegisteredImpl,
): boolean {
  const blanket = a.isBlanket ? a : b;
  return a.isBlanket !== b.isBlanket && blanket.blanketBounds.length > 0;
}

/** Reports each deferred bounded-blanket overlap whose concrete side
 * satisfies the blanket's bounds, once every impl is registered. */
function reportPendingBlanketOverlaps(ctx: AnalysisContext): void {
  for (const { incoming, existing } of ctx.pendingBlanketOverlaps) {
    const blanket = incoming.isBlanket ? incoming : existing;
    const concrete = incoming.isBlanket ? existing : incoming;
    const bindings = new Map<string, Semantics.Type>();
    if (
      !blanketImplMatches(
        ctx,
        blanket,
        concrete.resolvedTargetType,
        bindings,
        new Set(),
      )
    ) {
      continue;
    }
    emitError(
      ctx,
      implOverlapKind(incoming.traitName, incoming, existing),
      incoming.tokenId,
      relatedSpanAt(ctx, existing.tokenId, {
        kind: "LabelFirstImplementedHere",
      }),
    );
  }
}

/**
 * Registers every trait impl into `ctx.implRegistry`, flat and
 * program-wide, reports two overlapping impls of the same trait as a
 * coherence error, and reports a concrete impl missing one of its trait's
 * own supertrait implementations. Supertrait completeness is not checked
 * for a blanket impl: proving its own type parameter's bound implies the
 * supertrait needs impl-definition-time bound implication checking this
 * ticket doesn't attempt.
 */
function registerImpls(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
): void {
  const topLevelStructEnumNames = collectTopLevelStructEnumNames(allItems);
  const concreteImpls: DeclaredImpl[] = [];
  for (const { item, depth, scope } of allItems) {
    if (item.kind !== "Impl") continue;
    const incoming = registerOneImpl(
      ctx,
      item,
      depth,
      scope,
      topLevelStructEnumNames,
    );
    if (incoming !== undefined && !incoming.isBlanket) {
      concreteImpls.push({ impl: incoming, decl: item });
    }
  }
  reportPendingBlanketOverlaps(ctx);
  checkSupertraitCompleteness(ctx, concreteImpls);
}

/**
 * Registers every `Const`/`Static` declared directly in `items` into the
 * *current* (innermost) const/static scope frame - called once per scope,
 * right after that scope's frame is pushed (top-level `analyze()` for frame
 * 0, `analyzeBlock` for every nested one) and before any sequential
 * statement analysis, so forward/chained references within the same scope
 * resolve regardless of textual order. A name already registered in this
 * same frame is a redefinition diagnostic; a name only present in an outer
 * frame is shadowing, which is allowed.
 */
function registerConstsAndStatics(
  ctx: AnalysisContext,
  items: readonly Parser.Item[],
): void {
  const frame = currentFrame(ctx);
  const constFrame = frame.constDecls;
  // Pre-scanned up front, independent of registration order: a static gets
  // `bind()`-registered into `currentScope` as this loop runs (below), so a
  // same-frame const/static name collision would otherwise be order-
  // dependent - caught (mislabeled "collides with an existing function
  // name") only when the static happens to be processed first, missed
  // entirely when the const comes first. Checking against this frame's full
  // const-name set, decided before either kind is registered, reports
  // exactly one correctly-labeled diagnostic regardless of file order.
  const constNamesInFrame = new Set(
    items.filter((item) => item.kind === "Const").map((item) => item.name.text),
  );

  // A block-local function is only bound into scope as the statement walk
  // reaches it, after this registration, so `currentScope` cannot be what
  // detects a same-block function name.
  const functionNamesInFrame = new Set(items.flatMap(declaredFunctionName));

  for (const item of items) {
    if (item.kind === "Const") {
      registerConst(ctx, functionNamesInFrame, item);
    } else if (item.kind === "Static") {
      registerStatic(ctx, constNamesInFrame, item);
    }
  }
  // Eagerly resolve every const in this frame, not just referenced ones - an
  // unused const can still be malformed (cycle, non-foldable initializer,
  // undeclared reference), and this also guarantees every forward/chained
  // reference within the frame is resolvable before the sequential
  // statement walk needs it.
  for (const name of constFrame.keys()) {
    resolveConstDecl(ctx, name);
  }
}

function declaredFunctionName(item: Parser.Item): readonly string[] {
  switch (item.kind) {
    case "Function":
      return [item.signature.name.text];
    case "FunctionSignature":
      return [item.name.text];
    default:
      return [];
  }
}

function registerConst(
  ctx: AnalysisContext,
  functionNamesInFrame: ReadonlySet<string>,
  item: Parser.ConstDecl,
): void {
  const frame = currentFrame(ctx);
  const constFrame = frame.constDecls;
  const staticFrame = frame.staticTypes;
  const currentScope = frame.vars;

  if (constFrame.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "const",
        name: item.name.text,
      },
      item.name.tokenId,
    );
  } else {
    // A same-frame static collision is reported once, from the static
    // branch below (via `constNamesInFrame`) - skip the function check
    // here for a name that's actually a static, so a static processed
    // earlier in this same loop (and thus already `bind()`-ed into
    // `currentScope`) doesn't produce a second, mislabeled diagnostic.
    if (
      !staticFrame.has(item.name.text) &&
      (currentScope.has(item.name.text) ||
        functionNamesInFrame.has(item.name.text))
    ) {
      // A reference to this name would be ambiguous: `analyzeExpression`
      // always tries `analyzeConstReference` first (see its
      // "PathExpression" case), so `X()` against a same-named function
      // would inline the const and try to call its literal value
      // instead of calling the function - a real miscompile, not just
      // shadowing. Still registers below so the const is still usable
      // under its own name; the diagnostic already blocks codegen.
      emitError(
        ctx,
        { kind: "SemConstCollidesWithFunction", name: item.name.text },
        item.name.tokenId,
      );
    }
    constFrame.set(item.name.text, item);
  }
}

function registerStatic(
  ctx: AnalysisContext,
  constNamesInFrame: ReadonlySet<string>,
  item: Parser.StaticDecl,
): void {
  const frame = currentFrame(ctx);
  const staticFrame = frame.staticTypes;
  const currentScope = frame.vars;

  if (staticFrame.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "static",
        name: item.name.text,
      },
      item.name.tokenId,
    );
    return;
  }
  if (constNamesInFrame.has(item.name.text)) {
    // A static lowers to a real accessor function of its own name
    // (see jsim.ts's StaticDecl lowering), but a reference to this
    // name always tries the const first (`analyzeConstReference`),
    // making the static unreachable/ambiguous either way.
    emitError(
      ctx,
      { kind: "SemStaticCollidesWithConst", name: item.name.text },
      item.name.tokenId,
    );
  } else if (currentScope.has(item.name.text)) {
    // A static lowers to a real top-level accessor function of its
    // own name (see jsim.ts's StaticDecl lowering) - sharing a name
    // with an existing function would collide at codegen, not just
    // shadow. Still registers below so `analyzeStaticDecl` has an
    // entry to resolve; the diagnostic already blocks codegen.
    emitError(
      ctx,
      { kind: "SemStaticCollidesWithFunction", name: item.name.text },
      item.name.tokenId,
    );
  }
  if (isSome(item.visibility)) {
    emitError(ctx, { kind: "SemStaticCannotBePub" }, item.tokenId);
  }
  // A local static is its own item, not a closure - see the matching
  // barrier around a local const's own type resolution.
  pushGenericParams(ctx, []);
  const declaredType = validateSlice1Type(ctx, item.type, item.type.tokenId);
  popGenericParams(ctx);
  staticFrame.set(item.name.text, declaredType);
  bind(ctx, item.name.text, { type: declaredType, mutable: false });
}

function analyzeStaticDecl(
  ctx: AnalysisContext,
  item: Parser.StaticDecl,
): Semantics.StaticDecl {
  const declaredType = resolveStaticType(ctx, item.name.text);
  const analyzedValue = analyzeExpression(ctx, item.value);
  const { expr: value, mismatch } = reconcileExpressionType(
    ctx,
    analyzedValue,
    declaredType,
    item.value.tokenId,
  );
  if (mismatch) {
    emitError(ctx, { kind: "SemStaticTypeMismatch" }, item.value.tokenId);
  }
  if (value.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, value, declaredType);
  }
  return {
    kind: "Static",
    tokenId: item.tokenId,
    visibility: item.visibility,
    name: { ...item.name, type: declaredType },
    value,
    attributes: item.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    type: declaredType,
  };
}

/**
 * Builds the `Semantics.ConstDecl` for an already-registered-and-resolved
 * `Const` item - shared by top-level `analyzeItem` and block-local
 * `analyzeStatement`, since `registerConstsAndStatics` has already done the
 * actual folding for both by the time either one is reached.
 */
function analyzeConstStatement(
  ctx: AnalysisContext,
  item: Parser.ConstDecl,
): Semantics.ConstDecl {
  const entry = resolveConstDecl(ctx, item.name.text);
  const resolved = entry.value;
  return {
    kind: "Const",
    tokenId: item.tokenId,
    visibility: item.visibility,
    name: { ...item.name, type: entry.declaredType },
    value: isSome(resolved) ? resolved.value : { kind: "Int", value: 0n },
    attributes: item.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    type: entry.declaredType,
  };
}

function analyzeEnum(
  ctx: AnalysisContext,
  item: Parser.EnumDecl,
): Semantics.EnumDecl {
  const scopedName = scopedTypeName(item.name.tokenId, item.name.text);
  const enumType: Semantics.Type = {
    kind: "EnumType",
    name: scopedName,
    typeArguments: [],
  };
  const seenVariantNames = new Set<string>();
  for (const variant of item.variants) {
    if (seenVariantNames.has(variant.name.text)) {
      emitError(
        ctx,
        {
          kind: "SemDefinedMoreThanOnce",
          itemKind: "variant",
          name: variant.name.text,
        },
        variant.name.tokenId,
      );
    }
    seenVariantNames.add(variant.name.text);
  }
  checkUnusedGenericParams(
    ctx,
    item.generics,
    enumVariantUsedNames(item.variants),
  );
  pushGenericParams(ctx, item.generics);
  const variants = item.variants.map((variant) =>
    analyzeVariant(ctx, variant, enumType),
  );
  const genericParamDefaults = resolveGenericParamDefaults(ctx, item.generics);
  popGenericParams(ctx);
  return {
    ...item,
    name: { ...item.name, type: enumType },
    generics: genericParamNames(item.generics),
    genericParamDefaults,
    attributes: item.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    variants,
    type: enumType,
  };
}

function analyzeVariant(
  ctx: AnalysisContext,
  variant: Parser.Variant,
  enumType: Semantics.Type,
): Semantics.Variant {
  return {
    ...variant,
    name: { ...variant.name, type: enumType },
    attributes: variant.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    body: mapSome(variant.body, (body) => analyzeVariantBody(ctx, body)),
    type: enumType,
  };
}

function analyzeVariantBody(
  ctx: AnalysisContext,
  body: Parser.NamedFieldsBody | Parser.TupleFieldsBody,
): Semantics.NamedFieldsBody | Semantics.TupleFieldsBody {
  switch (body.kind) {
    case "NamedFields":
      return {
        ...body,
        fields: body.fields.map(
          (field: Parser.StructField): Semantics.StructField => {
            const fieldType = validateSlice1Type(
              ctx,
              field.type,
              field.type.tokenId,
            );
            return {
              ...field,
              name: analyzeIdentifier(ctx, field.name, fieldType),
              attributes: field.attributes.map((attr) =>
                analyzeAttribute(ctx, attr),
              ),
              type: fieldType,
            };
          },
        ),
      };
    case "TupleFields":
      return {
        ...body,
        fields: body.fields.map(
          (field: Parser.TupleField): Semantics.TupleField => ({
            ...field,
            attributes: field.attributes.map((attr) =>
              analyzeAttribute(ctx, attr),
            ),
            type: validateSlice1Type(ctx, field.type, field.type.tokenId),
          }),
        ),
      };
    default:
      assertNever(body, `Unexpected AST node: ${JSON.stringify(body)}`);
  }
}

/** Placeholder for an `Expression` variant with no `Semantics` counterpart
 * yet - same "parser accepts it, semantics doesn't yet" pattern as
 * `analyzeEnumPlaceholder`, at expression rather than item
 * granularity. Reuses the zero-element `TupleExpression` shape, which is
 * already in {@link AMBIGUOUS_UNIT_EXPR_KINDS}'s error-recovery bucket, so no
 * new `Semantics.Expression` kind - and no new bucket entry - is needed. */
function analyzeExpressionPlaceholder(
  ctx: AnalysisContext,
  tokenId: number,
  kind: DiagnosticKind,
): Semantics.Expression {
  emitError(ctx, kind, tokenId);
  return {
    kind: "TupleExpression",
    tokenId,
    elements: [],
    type: { kind: "UnitType", tokenId },
  };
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

type PatternBindingMode = "owned" | "shared" | "mut";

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
function defaultBindingModeForScrutinee(scrutineeType: Semantics.Type): {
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
function analyzePattern(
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
function checkUnreachableArms(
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

function checkMatchExhaustiveness(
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

function analyzeMatchArm(
  ctx: AnalysisContext,
  arm: Parser.MatchArm,
  effectiveScrutineeType: Semantics.Type,
  defaultMode: PatternBindingMode,
  rootMutable: boolean,
  expected?: Semantics.Type,
): Semantics.MatchArm {
  pushFrame(ctx);
  try {
    const pattern = analyzePattern(
      ctx,
      arm.pattern,
      effectiveScrutineeType,
      defaultMode,
      rootMutable,
    );
    const guard = mapSome(arm.guard, (g) => analyzeExpression(ctx, g));
    const body =
      expected === undefined
        ? analyzeExpression(ctx, arm.body)
        : checkExpressionAgainst(ctx, arm.body, expected);
    return { ...arm, pattern, guard, body };
  } finally {
    popFrame(ctx);
  }
}

function analyzeMatchExpression(
  ctx: AnalysisContext,
  matchExpr: Parser.MatchExpression,
  expected?: Semantics.Type,
): Semantics.MatchExpression {
  const scrutinee = analyzeExpression(ctx, matchExpr.scrutinee);
  const scrutineeType = getType(scrutinee);
  const { mode: defaultMode, effectiveType } =
    defaultBindingModeForScrutinee(scrutineeType);
  // Only ever consulted when `defaultMode === "owned"` (see
  // `checkMutOverrideLegality`) - a &mut-override's legality under a
  // reference-typed scrutinee never depends on the scrutinee expression's
  // own place mutability, only on the reference's own mutability
  // (`defaultMode` itself already captures that).
  const rootMutable = !isSome(placeMutabilityViolation(ctx, scrutinee, true));
  const arms = matchExpr.arms.map((arm) =>
    analyzeMatchArm(
      ctx,
      arm,
      effectiveType,
      defaultMode,
      rootMutable,
      expected,
    ),
  );

  // A `UnitType` scrutinee is ambiguous (see `isAmbiguousUnitExpr`'s doc
  // comment): it's either a genuine unit value or the error-recovery
  // placeholder for an already-diagnosed failure (an unresolved name, a
  // failed arithmetic operand, ...). Skipping both checks in the
  // placeholder case avoids piling a second, spurious "non-exhaustive"
  // diagnostic on top of whatever already failed to resolve the scrutinee.
  // Checked against the raw `scrutineeType`, not `effectiveType` - a
  // reference-wrapped scrutinee is never itself the `UnitType` placeholder
  // (it would be a `ReferenceType`), so unwrapping first couldn't change
  // this check's outcome, only its own doesn't-apply-here type.
  if (!(scrutineeType.kind === "UnitType" && isAmbiguousUnitExpr(scrutinee))) {
    checkUnreachableArms(ctx, arms, effectiveType);
    checkMatchExhaustiveness(ctx, matchExpr, arms, effectiveType);
  }

  if (expected !== undefined) {
    // Each arm body was already checked against `expected` in
    // `analyzeMatchArm`, replacing the arm-to-arm agreement check below. One
    // diagnostic for the first arm that doesn't fit.
    const bad = arms.find((arm) => checkedValueViolates(arm.body, expected));
    if (bad !== undefined) {
      emitError(
        ctx,
        {
          kind: "SemCheckedBranchTypeMismatch",
          expected: describeType(expected),
          found: describeType(getType(bad.body)),
        },
        bad.body.tokenId,
      );
    }
    return { ...matchExpr, scrutinee, arms, type: expected };
  }

  let resultType: Semantics.Type = {
    kind: "UnitType",
    tokenId: matchExpr.tokenId,
  };
  for (const arm of arms) {
    const armType = getType(arm.body);
    if (armType.kind === "UnitType") continue;
    if (resultType.kind === "UnitType") {
      resultType = armType;
      continue;
    }
    if (!typesEqual(resultType, armType)) {
      emitError(ctx, { kind: "SemMatchArmsIncompatible" }, matchExpr.tokenId);
      break;
    }
  }

  return { ...matchExpr, scrutinee, arms, type: resultType };
}

// eslint-disable-next-line complexity -- Routing function over the full Item union
function analyzeItem(ctx: AnalysisContext, item: Parser.Item): Semantics.Item {
  switch (item.kind) {
    case "Function":
      return analyzeFunction(ctx, item);
    case "FunctionSignature":
      emitError(ctx, { kind: "SemSignatureNoBodyTopLevel" }, item.tokenId);
      return analyzeFunctionSignature(ctx, item);
    case "Struct": {
      const cached = lookupStruct(ctx, item.name.text);
      return cached?.tokenId === item.tokenId
        ? cached
        : analyzeStruct(ctx, item);
    }
    case "Enum": {
      const cached = lookupEnum(ctx, item.name.text);
      return cached?.tokenId === item.tokenId ? cached : analyzeEnum(ctx, item);
    }
    case "Trait":
      return analyzeTraitDecl(ctx, item);
    case "Impl":
      return analyzeImplDecl(ctx, item);
    case "TypeAlias":
      return { kind: "TypeAlias", tokenId: item.tokenId };
    case "Const":
      return analyzeConstStatement(ctx, item);
    case "Static":
      return analyzeStaticDecl(ctx, item);
    case "LetStatement":
    case "ExpressionStatement": {
      emitError(ctx, { kind: "SemTopLevelItemRestriction" }, item.tokenId);
      const prevLen = ctx.diagnostics.length;
      const analyzed = analyzeStatement(ctx, item);
      ctx.diagnostics.splice(prevLen); // suppress cascading errors - the restriction error is good enough
      return analyzed;
    }
    case "StringLiteral":
    case "IntLiteral":
    case "FloatLiteral":
    case "BoolLiteral":
    case "CharLiteral":
    case "PathExpression":
    case "CallExpression":
    case "ReferenceExpression":
    case "DereferenceExpression":
    case "BinaryExpression":
    case "UnaryExpression":
    case "AssignExpression":
    case "CompoundAssignExpression":
    case "FieldAccessExpression":
    case "MethodCallExpression":
    case "IndexExpression":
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
      // A bare expression at top level: rejected, then analyzed anyway so a
      // reference inside it does not cascade a second diagnostic.
      emitError(ctx, { kind: "SemTopLevelItemRestriction" }, item.tokenId);
      return analyzeExpression(ctx, item);
    default:
      return assertNever(item, `Unexpected item: ${JSON.stringify(item)}`);
  }
}

function analyzeStruct(
  ctx: AnalysisContext,
  item: Parser.StructDecl,
): Semantics.StructDecl {
  const scopedName = scopedTypeName(item.name.tokenId, item.name.text);
  checkUnusedGenericParams(ctx, item.generics, structFieldUsedNames(item.body));
  pushGenericParams(ctx, item.generics);
  const body = analyzeStructBody(ctx, item.body);
  const genericParamDefaults = resolveGenericParamDefaults(ctx, item.generics);
  popGenericParams(ctx);
  return {
    ...item,
    name: {
      ...item.name,
      type: { kind: "StructType", name: scopedName, typeArguments: [] },
    },
    generics: genericParamNames(item.generics),
    genericParamDefaults,
    attributes: item.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    body,
    type: {
      kind: "StructType",
      name: scopedName,
      typeArguments: [],
    },
  };
}

function analyzeStructBody(
  ctx: AnalysisContext,
  body: Parser.StructBody,
): Semantics.StructBody {
  switch (body.kind) {
    case "Unit":
      return body;
    case "NamedFields":
      return {
        ...body,
        fields: body.fields.map(
          (field: Parser.StructField): Semantics.StructField => {
            const fieldType = validateSlice1Type(
              ctx,
              field.type,
              field.type.tokenId,
            );
            return {
              ...field,
              name: analyzeIdentifier(ctx, field.name, fieldType),
              attributes: field.attributes.map((attr) =>
                analyzeAttribute(ctx, attr),
              ),
              type: fieldType,
            };
          },
        ),
      };
    case "TupleFields":
      return {
        ...body,
        fields: body.fields.map(
          (field: Parser.TupleField): Semantics.TupleField => ({
            ...field,
            attributes: field.attributes.map((attr) =>
              analyzeAttribute(ctx, attr),
            ),
            type: validateSlice1Type(ctx, field.type, field.type.tokenId),
          }),
        ),
      };
    default:
      assertNever(body, `Unexpected AST node: ${JSON.stringify(body)}`);
  }
}

function analyzeAttribute(
  ctx: AnalysisContext,
  attribute: Parser.Attribute,
): Semantics.Attribute {
  return {
    ...attribute,
    name: analyzeIdentifier(ctx, attribute.name, {
      kind: "PrimitiveStringType",
    }),
    arguments: mapSome(attribute.arguments, (args) =>
      args.map((arg) => ({
        path: arg.path,
        literal: mapSome(arg.literal, (literal) => {
          switch (literal.kind) {
            case "StringLiteral":
              return analyzeStringLiteral(ctx, literal);
            case "IntLiteral":
              return analyzeIntLiteral(ctx, literal);
            default:
              return assertNever(
                literal,
                `Unexpected AST node: ${JSON.stringify(literal)}`,
              );
          }
        }),
      })),
    ),
  };
}

function analyzeStringLiteral(
  _ctx: AnalysisContext,
  stringLiteral: Parser.StringLiteral,
): Semantics.StringLiteral {
  return { ...stringLiteral, type: { kind: "PrimitiveStringType" } };
}

function analyzeIntLiteral(
  ctx: AnalysisContext,
  intLiteral: Parser.IntLiteral,
  skipRangeCheck: boolean = false,
): Semantics.IntLiteral {
  const type: Semantics.PrimitiveType = isSome(intLiteral.suffix)
    ? intSuffixToPrimitive(intLiteral.suffix.value)
    : { kind: "PrimitiveI32Type" };
  const result = { ...intLiteral, type };
  if (!skipRangeCheck && isSome(intLiteral.suffix)) {
    checkPosLiteralRange(ctx, result, type);
  }
  return result;
}

function analyzeFloatLiteral(
  _ctx: AnalysisContext,
  floatLiteral: Parser.FloatLiteral,
): Semantics.FloatLiteral {
  const type: Semantics.PrimitiveType =
    isSome(floatLiteral.suffix) && floatLiteral.suffix.value === "f32"
      ? { kind: "PrimitiveF32Type" }
      : { kind: "PrimitiveF64Type" };
  return { ...floatLiteral, type };
}

function analyzeBoolLiteral(
  _ctx: AnalysisContext,
  boolLiteral: Parser.BoolLiteral,
): Semantics.BoolLiteral {
  return { ...boolLiteral, type: { kind: "PrimitiveBooleanType" } };
}

function analyzeCharLiteral(
  _ctx: AnalysisContext,
  charLiteral: Parser.CharLiteral,
): Semantics.CharLiteral {
  return { ...charLiteral, type: { kind: "PrimitiveCharType" } };
}

/** Non-emitting counterpart to `validateProjectionType`'s bound-parameter
 * branch - `undefined` for anything that doesn't cleanly resolve (an
 * unbound or ambiguous base), since the caller's own fallback to `UnitType`
 * already covers every failure case without needing to distinguish them. */
function resolveProjectionType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  fallbackTokenId: number,
): Semantics.Type | undefined {
  const baseName = type.path.segments[0];
  const assocName = type.path.segments[1];
  if (baseName === undefined || assocName === undefined) return undefined;
  if (baseName === "Self") {
    const self = currentSelfContext(ctx);
    if (self?.kind === "Impl") return self.associatedTypes.get(assocName);
    if (self?.kind === "Trait" && self.associatedTypes.includes(assocName)) {
      return makeProjectionType(
        fallbackTokenId,
        self.traitName,
        assocName,
        "Self",
      );
    }
    return undefined;
  }
  if (!isDeclaredGenericParam(ctx, baseName)) return undefined;
  const result = resolveAssociatedTypeTrait(
    ctx,
    declaredGenericParamBounds(ctx, baseName),
    assocName,
  );
  return result.kind === "Found"
    ? makeProjectionType(fallbackTokenId, result.traitName, assocName, baseName)
    : undefined;
}

/** Non-emitting `Self` resolution: concrete impl target inside an impl,
 * abstract `Self` inside a trait, error-recovery unit elsewhere (the
 * emitting `validateNamedType` reports the last case). */
function resolveSelfNamedType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  fallbackTokenId: number,
): Semantics.Type {
  const self = currentSelfContext(ctx);
  if (self?.kind === "Impl") return self.targetType;
  if (self?.kind === "Trait") {
    return { kind: "NamedType", tokenId: fallbackTokenId, path: type.path };
  }
  return { kind: "UnitType", tokenId: fallbackTokenId };
}

/**
 * Must resolve user-declared names too, not just primitives, or every
 * struct and enum in a signature becomes `()` and call-site checking
 * silently passes. Non-emitting counterpart to `validateNamedType`.
 */
function resolveNamedType(
  ctx: AnalysisContext,
  type: Parser.NamedType,
  fallbackTokenId: number,
): Semantics.Type {
  if (type.path.segments.length === 1) {
    const name = type.path.segments[0];
    assert(name !== undefined, "Name segment missing");
    if (name === "Self") {
      return resolveSelfNamedType(ctx, type, fallbackTokenId);
    }
    if (isDeclaredGenericParam(ctx, name) && type.typeArguments.length === 0) {
      return { kind: "NamedType", tokenId: fallbackTokenId, path: type.path };
    }
    const prim = namedTypeToPrimitive(name);
    if (isSome(prim)) return prim.value;
    const resolved = lookupStructOrEnumType(ctx, name);
    if (resolved !== undefined) {
      const suppliedTypeArguments = type.typeArguments.map((arg) =>
        resolveSlice1Type(ctx, arg, arg.tokenId),
      );
      const decl = lookupStruct(ctx, name) ?? lookupEnum(ctx, name);
      const typeArguments =
        decl === undefined
          ? suppliedTypeArguments
          : materializeTrailingGenericDefaults(
              decl,
              suppliedTypeArguments,
              fallbackTokenId,
            );
      return withTypeArguments(resolved, typeArguments);
    }
  }
  if (type.path.segments.length === 2) {
    const projection = resolveProjectionType(ctx, type, fallbackTokenId);
    if (projection !== undefined) return projection;
  }
  return { kind: "UnitType", tokenId: fallbackTokenId };
}

/** `resolveSlice1Type`'s own `ReferenceType` case, split out to stay under
 * the branch-count ceiling - mirrors `validateSlice1Type`'s rejection of a
 * reference to an array of a generic element (see that function's own doc
 * comment), non-emitting, landing on the same `UnitType` recovery
 * placeholder `validateSlice1Type` reports for real once the declaration's
 * own body is analyzed. */
function resolveReferenceType(
  ctx: AnalysisContext,
  type: Parser.ReferenceType,
  fallbackTokenId: number,
): Semantics.Type {
  if (
    type.referent.kind === "ArrayType" &&
    isSome(bareGenericArrayElementName(ctx, type.referent.elementType))
  ) {
    return { kind: "UnitType", tokenId: fallbackTokenId };
  }
  return {
    kind: "ReferenceType",
    tokenId: fallbackTokenId,
    mutable: type.mutable,
    referent: resolveSlice1Type(ctx, type.referent, type.referent.tokenId),
  };
}

/**
 * Resolves a declared type without emitting, for building a signature
 * before the declaration is analyzed - emitting here would double-report.
 */
function resolveSlice1Type(
  ctx: AnalysisContext,
  type: Parser.Type,
  fallbackTokenId: number,
): Semantics.Type {
  switch (type.kind) {
    case "NamedType":
      return resolveNamedType(ctx, type, fallbackTokenId);
    case "UnitType":
      return type;
    case "ReferenceType":
      return resolveReferenceType(ctx, type, fallbackTokenId);
    case "ArrayType":
      return {
        kind: "ArrayType",
        elementType: resolveSlice1Type(
          ctx,
          type.elementType,
          type.elementType.tokenId,
        ),
        // No `ctx` here (see this function's own callers - only used for a
        // function's pre-registration signature type, before its body is
        // analyzed), so a non-literal length can't be const-folded yet.
        // `validateSlice1Type` resolves the real length later, with full
        // context, when the function's own parameters are actually
        // analyzed - this placeholder only affects a caller that resolves
        // against this function's forward-registered signature before then.
        length:
          type.length.kind === "IntLiteral"
            ? Number(intLiteralValue(type.length))
            : 0,
      };
    case "DynType": {
      const bareName = type.bound.path.segments.at(-1) ?? "";
      const traitId = lookupTrait(ctx, bareName);
      const registered =
        traitId === undefined ? undefined : ctx.traitRegistry.get(traitId);
      // Non-emitting - `validateSlice1Type` reports an unknown/non-trait name
      // or a non-object-safe trait once the declaration's body is analyzed;
      // here just mirror the type it lands on (`DynType` or the recovery
      // `UnitType`) so a forward-registered signature matches.
      return traitId !== undefined &&
        registered !== undefined &&
        isNone(registered.notObjectSafe)
        ? { kind: "DynType", tokenId: fallbackTokenId, traitId }
        : { kind: "UnitType", tokenId: fallbackTokenId };
    }
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function fnSignatureType(
  ctx: AnalysisContext,
  signature: Parser.FunctionSignature,
): Semantics.FunctionType {
  pushGenericParams(ctx, signature.generics, signature.whereClause);
  validateGenericParamBounds(ctx, signature.generics, signature.whereClause);
  validateGenericParamDefaults(ctx, signature.generics);
  const type: Semantics.FunctionType = {
    kind: "FunctionType",
    params: signature.params.map((p) =>
      resolveSlice1Type(ctx, p.type, p.type.tokenId),
    ),
    returnType: isSome(signature.returnType)
      ? resolveSlice1Type(
          ctx,
          signature.returnType.value,
          signature.returnType.value.tokenId,
        )
      : { kind: "UnitType", tokenId: signature.tokenId },
    paramsArePlaceholder: false,
    genericParams: genericParamNames(signature.generics),
    genericParamBounds: resolveBoundNames(
      ctx,
      genericParamBoundNames(signature.generics, signature.whereClause),
    ),
    genericParamDefaults: resolveGenericParamDefaults(ctx, signature.generics),
    monomorphizeDeclTokenId: signature.attributes.some(
      (attr) => attr.name.text === "monomorphize",
    )
      ? some(signature.tokenId)
      : none(),
  };
  popGenericParams(ctx);
  return type;
}

/**
 * `operand` is a fresh borrow of a plain value that lives only in this
 * function's own frame - a `let`-local or a by-value parameter - when it
 * is a bare single-segment path whose own type is not already a
 * reference. A reference-typed operand (an incoming `&T` parameter, or a
 * dereference of one) means the borrow is grounded in something the
 * caller owns, not this frame. This is the narrow, single-hop
 * "borrow outliving referent" check - it does not trace through an
 * intermediate alias binding, e.g. `let r = &x; r`, a known, deliberately
 * deferred gap.
 */
function danglingReferenceOperandName(
  operand: Semantics.Expression,
): string | undefined {
  if (
    operand.kind !== "PathExpression" ||
    operand.path.segments.length !== 1 ||
    operand.type.kind === "ReferenceType"
  ) {
    return undefined;
  }
  // A PathExpression's UnitType is always the error-recovery placeholder for
  // an unresolved name (see isAmbiguousUnitExpr's doc comment) - that
  // failure already reported its own diagnostic, so this must not add a
  // second one for the same root cause.
  if (isAmbiguousUnitExpr(operand) && operand.type.kind === "UnitType") {
    return undefined;
  }
  return operand.path.segments[0];
}

/**
 * Checks a function body's trailing-expression type against its declared
 * (or implicit-unit) return type, coercing an unsuffixed-integer-literal
 * trailing expression first. A body with no trailing expression at all
 * (e.g. `fn f() -> i32 { let x = 1; }`) takes the early-return branch below
 * instead - it's checked for a missing return value there, not for a type
 * mismatch, since there's no trailing-expression type to reconcile against.
 *
 * Cascade guard: if the trailing expression's own analysis already failed
 * (its type is the `UnitType` error-recovery placeholder), no diagnostic is
 * emitted here - see {@link reconcileExpressionType}.
 */
function checkEscapingReferenceExpression(
  ctx: AnalysisContext,
  expr: Semantics.ReferenceExpression,
): void {
  const name = danglingReferenceOperandName(expr.operand);
  if (name === undefined) {
    return;
  }
  emitError(ctx, { kind: "SemReturnsReferenceToLocal", name }, expr.tokenId);
}

function checkEscapingStructExpression(
  ctx: AnalysisContext,
  expr: Semantics.StructExpression,
): void {
  for (const field of expr.fields) {
    if (field.value.kind !== "ReferenceExpression") {
      continue;
    }
    const fieldValue = field.value;
    const name = danglingReferenceOperandName(fieldValue.operand);
    if (name === undefined) {
      continue;
    }
    emitError(
      ctx,
      {
        kind: "SemStructLiteralFieldBorrowsLocal",
        field: field.name.text,
        name,
      },
      fieldValue.tokenId,
    );
  }
}

/**
 * The narrow "borrow outliving referent" check (spec 0006): a function's
 * trailing/return-position expression must not carry a fresh borrow of a
 * value grounded in this function's own frame. The two leaf shapes named in
 * the ticket - a bare `&local`, and a struct literal field initialized with
 * `&local` - are checked wherever they appear in return position, including
 * inside an `if`/`else` branch or a nested block's own trailing expression
 * (recursing via `checkEscapingReferenceInBranch`/`checkEscapingReferenceInBlock`).
 * This still does not trace through an intermediate alias binding (`let r =
 * &x; r`) - that remains general escape/alias analysis, out of scope here
 * (see the `it.fails` pinning it below).
 */
function checkEscapingReference(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
): void {
  if (expr.kind === "ReferenceExpression") {
    checkEscapingReferenceExpression(ctx, expr);
    return;
  }
  if (expr.kind === "StructExpression") {
    checkEscapingStructExpression(ctx, expr);
    return;
  }
  if (expr.kind === "IfExpression") {
    checkEscapingReferenceInBlock(ctx, expr.thenBranch);
    if (isSome(expr.elseBranch)) {
      checkEscapingReferenceInBranch(ctx, expr.elseBranch.value);
    }
    return;
  }
  if (expr.kind === "Block") {
    checkEscapingReferenceInBlock(ctx, expr);
  }
}

function checkEscapingReferenceInBranch(
  ctx: AnalysisContext,
  branch: Semantics.IfExpression | Semantics.Block,
): void {
  if (branch.kind === "IfExpression") {
    checkEscapingReference(ctx, branch);
    return;
  }
  checkEscapingReferenceInBlock(ctx, branch);
}

function checkEscapingReferenceInBlock(
  ctx: AnalysisContext,
  block: Semantics.Block,
): void {
  if (isSome(block.trailingExpression)) {
    checkEscapingReference(ctx, block.trailingExpression.value);
  }
}

function checkFunctionReturnType(
  ctx: AnalysisContext,
  body: Semantics.Block,
  expectedReturnType: Semantics.Type,
  suppressMismatch: boolean,
): Semantics.Block {
  if (!isSome(body.trailingExpression)) {
    if (expectedReturnType.kind !== "UnitType") {
      emitError(
        ctx,
        {
          kind: "SemMissingReturnValue",
          expected: describeType(expectedReturnType),
        },
        body.tokenId,
      );
    }
    return body;
  }
  const trailing = body.trailingExpression.value;

  const { expr, mismatch } = reconcileExpressionType(
    ctx,
    trailing,
    expectedReturnType,
    trailing.tokenId,
  );
  if (expr.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, expr, expectedReturnType);
  }
  if (mismatch) {
    if (!suppressMismatch) {
      emitError(
        ctx,
        {
          kind: "SemReturnTypeMismatch",
          expected: describeType(expectedReturnType),
          found: describeType(getType(expr)),
        },
        trailing.tokenId,
      );
    }
  } else {
    checkEscapingReference(ctx, expr);
  }

  return expr === trailing
    ? body
    : { ...body, trailingExpression: some(expr), type: getType(expr) };
}

/**
 * Analyzes everything a signature owns (params, return type, name,
 * attributes, generics) - shared by a bodiless `FunctionSignature` and a
 * bodied `FunctionDef`'s own signature. Caller owns `pushFrame`/
 * `pushGenericParams` and their `pop` counterparts, since a bodied
 * function's body analysis must still run inside that same scope.
 */
function buildFunctionSignature(
  ctx: AnalysisContext,
  decl: Parser.FunctionSignature,
): {
  signature: Semantics.FunctionSignature;
  expectedReturnType: Semantics.Type;
  suppressReturnTypeMismatch: boolean;
} {
  const analyzedParams = decl.params.map(
    (param: Parser.Param): Semantics.Param => {
      const paramType = validateSlice1Type(ctx, param.type, param.type.tokenId);
      const pattern = analyzeLetOrParamPattern(
        ctx,
        param.pattern,
        paramType,
        none(),
      );
      return { ...param, type: paramType, pattern };
    },
  );
  const returnType: Option<Semantics.Type> = mapSome(
    decl.returnType,
    (rt: Parser.Type): Semantics.Type =>
      validateSlice1Type(ctx, rt, rt.tokenId),
  );
  const expectedReturnType: Semantics.Type = unwrapSomeOr(returnType, {
    kind: "UnitType",
    tokenId: decl.tokenId,
  });
  const suppressReturnTypeMismatch =
    isSome(decl.returnType) &&
    returnTypeResistsBodyCheck(ctx, decl.returnType.value);
  const signature: Semantics.FunctionSignature = {
    kind: "FunctionSignature",
    tokenId: decl.tokenId,
    visibility: decl.visibility,
    name: {
      ...decl.name,
      type: { kind: "UnitType", tokenId: decl.name.tokenId },
    },
    attributes: decl.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    generics: genericParamNames(decl.generics),
    whereClause: none(),
    params: analyzedParams,
    returnType,
  };
  return { signature, expectedReturnType, suppressReturnTypeMismatch };
}

function analyzeFunctionSignature(
  ctx: AnalysisContext,
  decl: Parser.FunctionSignature,
): Semantics.FunctionSignature {
  // Pushed in lockstep with `scopes` (matching `analyzeBlock`'s own
  // invariant) even though a const/static can never actually be declared
  // in param position - `resolvedNameIsStatic` and the const-shadowing
  // check in `analyzeConstReference` both compare frame *indices* across
  // `scopes` and these stacks, which only lines up if every `scopes` push
  // has a matching push here, everywhere, not just in `analyzeBlock`.
  pushFrame(ctx);
  pushGenericParams(ctx, decl.generics);
  const { signature } = buildFunctionSignature(ctx, decl);
  popGenericParams(ctx);
  popFrame(ctx);
  return signature;
}

/** Records a generic function's hidden witness parameters
 * (`AnalysisResult.witnessParams`) - one per declared trait bound, in
 * `(param-declaration, bound)` order, named `_witness_<Param>_<Trait>`. */
function recordWitnessParams(
  ctx: AnalysisContext,
  fnTokenId: number,
  generics: readonly Parser.GenericParam[],
  whereClause: Option<Parser.WhereClause>,
): void {
  const params: WitnessParam[] = [];
  for (const [paramName, traitRefs] of genericParamBoundNames(
    generics,
    whereClause,
  )) {
    for (const traitRef of traitRefs) {
      const resolvedTraitName =
        lookupTrait(ctx, traitRef.name) ?? traitRef.name;
      const typeArguments = materializeTraitTypeArguments(
        ctx,
        resolvedTraitName,
        traitRef.typeArguments.map((arg) =>
          resolveSlice1Type(ctx, arg, arg.tokenId),
        ),
        0,
      );
      params.push({
        name: witnessParamName(paramName, traitRef.name, typeArguments),
        paramName,
        traitName: traitRef.name,
      });
    }
  }
  if (params.length > 0) ctx.witnessParamTable.set(fnTokenId, params);
}

function analyzeFunction(
  ctx: AnalysisContext,
  decl: Parser.FunctionDef,
): Semantics.FunctionDef {
  checkGenericDefaultForwardReferences(ctx, decl.signature.generics);
  pushFrame(ctx);
  pushGenericParams(ctx, decl.signature.generics, decl.signature.whereClause);
  recordWitnessParams(
    ctx,
    decl.tokenId,
    decl.signature.generics,
    decl.signature.whereClause,
  );
  const { signature, expectedReturnType, suppressReturnTypeMismatch } =
    buildFunctionSignature(ctx, decl.signature);
  const body = checkFunctionReturnType(
    ctx,
    analyzeBlock(
      ctx,
      decl.body,
      isSome(decl.signature.returnType) && !suppressReturnTypeMismatch
        ? expectedReturnType
        : undefined,
    ),
    expectedReturnType,
    suppressReturnTypeMismatch,
  );
  const result: Semantics.FunctionDef = {
    kind: "Function",
    tokenId: decl.tokenId,
    signature,
    body,
  };
  popGenericParams(ctx);
  popFrame(ctx);
  return result;
}

/** `expectedType`, when given, seeds a trailing expression that's directly
 * a call to a generic callee - the enclosing function's own declared return
 * type, threaded down only from `analyzeFunction`'s own top-level call.
 * Every other caller (an `if`/`else` branch, a nested block, ...) omits it,
 * unaffected. */
function analyzeBlock(
  ctx: AnalysisContext,
  block: Parser.Block,
  expectedType?: Semantics.Type,
): Semantics.Block {
  pushFrame(ctx);
  registerTypeDecls(ctx, block.statements);
  registerConstsAndStatics(ctx, block.statements);
  const analyzedStatements = block.statements.map((statement) =>
    analyzeStatement(ctx, statement),
  );
  const analyzedTrailing = mapSome(block.trailingExpression, (expr) =>
    checkExpression(
      ctx,
      expr,
      expectedType === undefined
        ? { kind: "None" }
        : { kind: "HasType", type: expectedType },
    ),
  );
  const type: Semantics.Type = isSome(analyzedTrailing)
    ? getType(analyzedTrailing.value)
    : { kind: "UnitType", tokenId: block.tokenId };
  const result: Semantics.Block = {
    ...block,
    innerAttributes: block.innerAttributes.map((attr) =>
      analyzeAttribute(ctx, attr),
    ),
    statements: analyzedStatements,
    trailingExpression: analyzedTrailing,
    type,
  };
  popFrame(ctx);
  return result;
}

function analyzeStatement(
  ctx: AnalysisContext,
  statement: Parser.Statement,
): Semantics.Statement {
  switch (statement.kind) {
    case "LetStatement":
      return analyzeLetStatement(ctx, statement);
    case "ExpressionStatement":
      return {
        ...statement,
        expression: analyzeExpression(ctx, statement.expression),
        type: { kind: "UnitType", tokenId: statement.tokenId },
      };
    case "Function": {
      // Bind the function name into the current scope before analyzing the body
      // so the function is callable from subsequent statements in the same block.
      bind(ctx, statement.signature.name.text, {
        type: fnSignatureType(ctx, statement.signature),
        mutable: false,
      });
      return analyzeFunction(ctx, statement);
    }
    case "FunctionSignature": {
      emitError(ctx, { kind: "SemSignatureNoBodyInBlock" }, statement.tokenId);
      bind(ctx, statement.name.text, {
        type: fnSignatureType(ctx, statement),
        mutable: false,
      });
      return analyzeFunctionSignature(ctx, statement);
    }
    case "Struct": {
      const analyzed = lookupStruct(ctx, statement.name.text);
      assert(analyzed !== undefined, "struct not registered for this scope");
      return analyzed;
    }
    case "Enum": {
      const analyzed = lookupEnum(ctx, statement.name.text);
      assert(analyzed !== undefined, "enum not registered for this scope");
      return analyzed;
    }
    case "Const":
      // Already registered and folded by `registerConstsAndStatics`, at the
      // start of this block, so every reference within the block - before
      // or after this statement - resolves regardless of order.
      return analyzeConstStatement(ctx, statement);
    case "Static":
      // Name and type already registered by `registerConstsAndStatics`;
      // this analyzes the (runtime, not const-folded) initializer itself.
      return analyzeStaticDecl(ctx, statement);
    case "Trait":
      return analyzeTraitDecl(ctx, statement);
    case "Impl":
      return analyzeImplDecl(ctx, statement);
    default:
      assertNever(
        statement,
        `Unexpected AST node: ${JSON.stringify(statement)}`,
      );
  }
}

function analyzeLetStatement(
  ctx: AnalysisContext,
  statement: Parser.LetStatement,
): Semantics.LetStatement {
  // Resolved once up front (rather than only after the initializer, as
  // every other branch below still effectively did) so a call initializer
  // can seed it into its own unification before argument-driven inference
  // runs - see `analyzeCall`'s `expectedType` parameter. Bundled with
  // `isSelf` so every use site below carries both in lockstep, rather than
  // separately re-checking `isSome(statement.type)` alongside
  // `isSome(annotation)` to prove they agree.
  const annotation: Option<{
    readonly type: Semantics.Type;
    readonly isSelf: boolean;
  }> = mapSome(statement.type, (type) => ({
    type: validateSlice1Type(ctx, type, statement.tokenId),
    isSelf: isSelfType(type),
  }));
  const analyzedInitializer: Option<Semantics.Expression> = mapSome(
    statement.initializer,
    (initializer) =>
      checkExpression(
        ctx,
        initializer,
        isSome(annotation) && !annotation.value.isSelf
          ? { kind: "HasType", type: annotation.value.type }
          : { kind: "None" },
      ),
  );

  let coercedInitializer: Option<Semantics.Expression> = analyzedInitializer;
  let bindingType: Semantics.Type;
  if (isSome(analyzedInitializer)) {
    bindingType = getType(analyzedInitializer.value);
    if (isSome(annotation)) {
      const { expr, mismatch } = reconcileExpressionType(
        ctx,
        analyzedInitializer.value,
        annotation.value.type,
        statement.tokenId,
      );
      coercedInitializer = some(expr);
      if (mismatch && !annotation.value.isSelf) {
        emitError(ctx, { kind: "SemLetAnnotationMismatch" }, statement.tokenId);
      }
      bindingType = annotation.value.type;
    } else if (
      analyzedInitializer.value.kind === "ArrayExpression" &&
      analyzedInitializer.value.elements.length === 0
    ) {
      emitError(
        ctx,
        { kind: "SemCannotInferEmptyArrayElementType" },
        statement.tokenId,
      );
    }
  } else if (isSome(annotation)) {
    bindingType = annotation.value.type;
  } else {
    bindingType = { kind: "UnitType", tokenId: statement.tokenId };
  }

  if (
    isSome(coercedInitializer) &&
    coercedInitializer.value.kind === "IntLiteral"
  ) {
    checkPosLiteralRange(ctx, coercedInitializer.value, bindingType);
  }

  const pattern = analyzeLetOrParamPattern(
    ctx,
    statement.pattern,
    bindingType,
    coercedInitializer,
  );

  return {
    ...statement,
    pattern,
    attributes: statement.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    initializer: coercedInitializer,
    type: { kind: "UnitType", tokenId: statement.tokenId },
  };
}

const INT_BOUNDS: ReadonlyMap<string, readonly [bigint, bigint]> = new Map([
  ["PrimitiveI8Type", [-0x80n, 0x7fn]],
  ["PrimitiveI16Type", [-0x8000n, 0x7fffn]],
  ["PrimitiveI32Type", [-0x8000_0000n, 0x7fff_ffffn]],
  ["PrimitiveI64Type", [-0x8000_0000_0000_0000n, 0x7fff_ffff_ffff_ffffn]],
  ["PrimitiveU8Type", [0n, 0xffn]],
  ["PrimitiveU16Type", [0n, 0xffffn]],
  ["PrimitiveU32Type", [0n, 0xffff_ffffn]],
  ["PrimitiveU64Type", [0n, 0xffff_ffff_ffff_ffffn]],
  ["PrimitiveUsizeType", [0n, 0xffff_ffffn]],
  ["PrimitiveIsizeType", [-0x8000_0000n, 0x7fff_ffffn]],
]);

const NEG_FLOAT_MAX: ReadonlyMap<string, number> = new Map([
  ["PrimitiveF32Type", 3.4028234663852886e38],
  ["PrimitiveF64Type", 1.7976931348623157e308],
]);

const NUMERIC_TYPE_NAME: ReadonlyMap<string, string> = new Map([
  ["PrimitiveI8Type", "i8"],
  ["PrimitiveI16Type", "i16"],
  ["PrimitiveI32Type", "i32"],
  ["PrimitiveI64Type", "i64"],
  ["PrimitiveIsizeType", "isize"],
  ["PrimitiveU8Type", "u8"],
  ["PrimitiveU16Type", "u16"],
  ["PrimitiveU32Type", "u32"],
  ["PrimitiveU64Type", "u64"],
  ["PrimitiveUsizeType", "usize"],
  ["PrimitiveF32Type", "f32"],
  ["PrimitiveF64Type", "f64"],
]);

/**
 * Renders a {@link Semantics.Type} as the name a diagnostic should show the
 * user (`i32`, `bool`, `str`, a struct's simple name, `()`). Complements
 * {@link NUMERIC_TYPE_NAME}, which only covers the numeric kinds.
 */
// eslint-disable-next-line complexity -- Routing function over the full Type union
function describeType(type: Semantics.Type): string {
  switch (type.kind) {
    case "PrimitiveBooleanType":
      return "bool";
    case "PrimitiveStringType":
      return "str";
    case "PrimitiveCharType":
      return "char";
    case "StructType":
    case "EnumType": {
      const bareName = type.name.split("::").pop() ?? type.name;
      return type.typeArguments.length === 0
        ? bareName
        : `${bareName}<${type.typeArguments.map(describeType).join(", ")}>`;
    }
    case "UnitType":
      return "()";
    case "ReferenceType":
      return `&${type.mutable ? "mut " : ""}${describeType(type.referent)}`;
    case "ArrayType":
      return `[${describeType(type.elementType)}; ${String(type.length)}]`;
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveI64Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveU64Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
      return NUMERIC_TYPE_NAME.get(type.kind) ?? type.kind;
    case "NamedType":
      return type.path.segments.at(-1) ?? "unknown";
    case "FunctionType":
      return `fn(${type.params.map(describeType).join(", ")}) -> ${describeType(type.returnType)}`;
    case "Projection":
      return `${describeType(type.selfType)}::${type.assocName}`;
    case "DynType":
      return `dyn ${bareTypeName(type.traitId)}`;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** A bound trait ref's diagnostic-facing name, including its own type
 * arguments when parameterized (`Convert<i32>`), matching `describeType`'s
 * `StructType`/`EnumType` rendering. */
function describeTraitRef(ref: Semantics.BoundTraitRef): string {
  const bareName = bareTypeName(ref.name);
  return ref.typeArguments.length === 0
    ? bareName
    : `${bareName}<${ref.typeArguments.map(describeType).join(", ")}>`;
}

function checkNegLiteralRange(
  operand: Semantics.Expression,
  annotationType: Semantics.Type,
): Option<DiagnosticKind> {
  const typeName = NUMERIC_TYPE_NAME.get(annotationType.kind);
  if (typeName === undefined) return none();

  if (operand.kind === "IntLiteral") {
    const val = -intLiteralValue(operand);
    const [min, max] = INT_BOUNDS.get(annotationType.kind) ?? [];
    if (min === undefined || max === undefined) {
      return some({ kind: "SemUnexpectedIntLiteralRangeCheck", typeName });
    }
    if (val > max || val < min) {
      return some({ kind: "SemLiteralOutOfRange", typeName });
    }
  } else if (operand.kind === "FloatLiteral") {
    const val = Number.parseFloat(operand.value);
    const max = NEG_FLOAT_MAX.get(annotationType.kind);
    if (max === undefined) {
      return some({ kind: "SemUnexpectedFloatLiteralRangeCheck", typeName });
    }
    if (val > max) {
      return some({ kind: "SemLiteralOutOfRange", typeName });
    }
  }
  return none();
}

function checkPosLiteralRange(
  ctx: AnalysisContext,
  literal: Semantics.IntLiteral,
  type: Semantics.Type,
): void {
  const bounds = INT_BOUNDS.get(type.kind);
  if (bounds === undefined) return;
  const val = intLiteralValue(literal);
  const [, max] = bounds;
  if (val > max) {
    const name = NUMERIC_TYPE_NAME.get(type.kind) ?? type.kind;
    emitError(
      ctx,
      { kind: "SemLiteralOutOfRange", typeName: name },
      literal.tokenId,
    );
  }
}

/**
 * Binary operators whose result type is their operand type, so an expected
 * type flows down into both operands. Comparison and logical operators
 * produce `bool` regardless of what they are given, so an expected integer
 * type must never propagate through one.
 */
const TYPE_PRESERVING_BINARY_OPS: ReadonlySet<Parser.BinaryOperator> = new Set([
  "Add",
  "Sub",
  "Mul",
  "Div",
  "Rem",
  "Shl",
  "Shr",
  "BitAnd",
  "BitXor",
  "BitOr",
]);

/**
 * Whether an expected integer type can be pushed into `expr`. Recurses,
 * because coercing only the outermost node would leave the operands at the
 * default `i32` and fail the annotation check against them.
 */
function isUnsuffixedLiteralExpr(expr: Semantics.Expression): boolean {
  if (expr.kind === "IntLiteral" && !isSome(expr.suffix)) return true;
  if (
    expr.kind === "UnaryExpression" &&
    expr.operator === "Neg" &&
    expr.operand.kind === "IntLiteral" &&
    !isSome(expr.operand.suffix)
  ) {
    return true;
  }
  return (
    expr.kind === "BinaryExpression" &&
    TYPE_PRESERVING_BINARY_OPS.has(expr.operator) &&
    isUnsuffixedLiteralExpr(expr.left) &&
    isUnsuffixedLiteralExpr(expr.right)
  );
}

function coerceToIntegerType(
  expr: Semantics.Expression,
  targetType: Semantics.Type,
): Semantics.Expression {
  if (!isIntegerType(targetType)) return expr;
  if (expr.kind === "IntLiteral" && !isSome(expr.suffix)) {
    return { ...expr, type: targetType };
  }
  if (
    expr.kind === "UnaryExpression" &&
    expr.operator === "Neg" &&
    expr.operand.kind === "IntLiteral" &&
    !isSome(expr.operand.suffix)
  ) {
    return {
      ...expr,
      type: targetType,
      operand: { ...expr.operand, type: targetType },
    };
  }
  if (
    expr.kind === "BinaryExpression" &&
    TYPE_PRESERVING_BINARY_OPS.has(expr.operator) &&
    isUnsuffixedLiteralExpr(expr)
  ) {
    return {
      ...expr,
      type: targetType,
      left: coerceToIntegerType(expr.left, targetType),
      right: coerceToIntegerType(expr.right, targetType),
    };
  }
  return expr;
}

function checkCoercedLiteralRange(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
): void {
  if (expr.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, expr, expr.type);
  } else if (
    expr.kind === "UnaryExpression" &&
    expr.operator === "Neg" &&
    expr.operand.kind === "IntLiteral"
  ) {
    const rangeError = checkNegLiteralRange(expr.operand, expr.type);
    if (isSome(rangeError)) {
      emitError(ctx, rangeError.value, expr.operand.tokenId);
    }
  } else if (expr.kind === "BinaryExpression") {
    checkCoercedLiteralRange(ctx, expr.left);
    checkCoercedLiteralRange(ctx, expr.right);
  }
}

/**
 * Structural equality of two resolved types. A `NamedType` here is a
 * still-abstract generic parameter, compared by name. `FunctionType` is
 * compared by kind alone - its parameter and return types are not checked.
 * The final group is every payload-free primitive plus
 * `UnitType`: matching `kind` (already established by the guard) is the
 * whole comparison, and the exhaustive switch forces a new payload-bearing
 * `Type` variant to be classified here rather than silently landing in it.
 */
function typeArgumentsEqual(
  a: readonly Semantics.Type[],
  b: readonly Semantics.Type[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((arg, i) => {
    const other = b[i];
    return other !== undefined && typesEqual(arg, other);
  });
}

// eslint-disable-next-line complexity -- Routing function over the full Type union
function typesEqual(a: Semantics.Type, b: Semantics.Type): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "StructType":
      return (
        b.kind === "StructType" &&
        a.name === b.name &&
        typeArgumentsEqual(a.typeArguments, b.typeArguments)
      );
    case "EnumType":
      return (
        b.kind === "EnumType" &&
        a.name === b.name &&
        typeArgumentsEqual(a.typeArguments, b.typeArguments)
      );
    case "NamedType":
      return (
        b.kind === "NamedType" &&
        a.path.segments.join("::") === b.path.segments.join("::")
      );
    case "ReferenceType":
      return (
        b.kind === "ReferenceType" &&
        a.mutable === b.mutable &&
        typesEqual(a.referent, b.referent)
      );
    case "ArrayType":
      return (
        b.kind === "ArrayType" &&
        a.length === b.length &&
        typesEqual(a.elementType, b.elementType)
      );
    case "Projection":
      return (
        b.kind === "Projection" &&
        a.traitName === b.traitName &&
        a.assocName === b.assocName &&
        typesEqual(a.selfType, b.selfType)
      );
    case "DynType":
      return b.kind === "DynType" && a.traitId === b.traitId;
    case "FunctionType":
    case "UnitType":
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveI64Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveU64Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
      return true;
    default:
      return assertNever(a, `Unexpected type: ${JSON.stringify(a)}`);
  }
}

function isIntegerType(type: Semantics.Type): boolean {
  return (
    type.kind === "PrimitiveI8Type" ||
    type.kind === "PrimitiveI16Type" ||
    type.kind === "PrimitiveI32Type" ||
    type.kind === "PrimitiveI64Type" ||
    type.kind === "PrimitiveIsizeType" ||
    type.kind === "PrimitiveU8Type" ||
    type.kind === "PrimitiveU16Type" ||
    type.kind === "PrimitiveU32Type" ||
    type.kind === "PrimitiveU64Type" ||
    type.kind === "PrimitiveUsizeType"
  );
}

/**
 * Kinds whose `UnitType` result can only be the error-recovery placeholder
 * for a failed sub-analysis (unresolved name/field/struct, or a Slice-1
 * not-yet-implemented construct), or a type inherited/propagated from such
 * a placeholder (`BinaryExpression`/`UnaryExpression`, which never compute
 * `UnitType` themselves - only ever pass one through from an operand) -
 * never a genuine unit value. A `UnitType` from one of these suppresses a
 * redundant diagnostic, since the failure already reported its own error
 * (or, for not-yet-implemented constructs, isn't a reliable type signal
 * yet). A `UnitType` from anything else (`CallExpression`, `Block`,
 * `AssignExpression`, `CompoundAssignExpression`, `IfExpression`, ...) is
 * genuine and must be compared normally.
 */
const AMBIGUOUS_UNIT_EXPR_KINDS: ReadonlySet<Semantics.ExpressionKind> =
  new Set([
    "PathExpression",
    "FieldAccessExpression",
    "StructExpression",
    "MethodCallExpression",
    "IndexExpression",
    "BinaryExpression",
    "UnaryExpression",
    "TupleExpression",
    "RangeExpression",
    "ReferenceExpression",
    "DereferenceExpression",
    "ArrayRepeatExpression",
  ]);

function isAmbiguousUnitExpr(expr: Semantics.Expression): boolean {
  return AMBIGUOUS_UNIT_EXPR_KINDS.has(expr.kind);
}

/** Whether `expr` is a real, source-parsed `()` literal - a genuine unit
 * value - rather than the zero-element `TupleExpression` shape
 * `analyzeExpressionPlaceholder` reuses as an error-recovery substitute for
 * an unsupported construct. Both share the same kind, element count, and
 * `UnitType`, so the only distinguishing signal is the node's own token: a
 * parsed `()` always starts at a real `lparen`, while a synthesized
 * placeholder's `tokenId` points at whatever construct it stands in for. */
function isGenuineUnitLiteral(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
): boolean {
  return (
    expr.kind === "TupleExpression" &&
    expr.elements.length === 0 &&
    ctx.tokens[expr.tokenId]?.kind === "lparen"
  );
}

/** Whether `expr`'s `UnitType` is the error-recovery placeholder rather than
 * a genuine unit value, for deciding whether to unify against it or
 * placeholder-bind past it - `isAmbiguousUnitExpr` alone over-classifies a
 * genuine `()` literal as error-recovery too, since it can't tell it apart
 * from a same-shaped synthesized recovery tuple (see `isGenuineUnitLiteral`). */
function isErrorRecoveryUnitValue(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
): boolean {
  return (
    expr.type.kind === "UnitType" &&
    isAmbiguousUnitExpr(expr) &&
    !isGenuineUnitLiteral(ctx, expr)
  );
}

/**
 * What a position expects of the expression that fills it. The `HasType` type
 * is carried into analysis so a nested construct can be checked against it
 * rather than synthesised in isolation. Left open for a third variant if a
 * coercion-vs-exact distinction is ever needed.
 */
type Expectation =
  | { readonly kind: "None" }
  | { readonly kind: "HasType"; readonly type: Semantics.Type };

/**
 * Check-mode expression analysis. Given a `HasType` expectation, a construct
 * whose type is otherwise synthesised from its parts is checked against the
 * expected type instead: a call seeds generic inference from it; an array's
 * elements and an if/match's branches are each checked against it
 * independently, replacing the "siblings must agree with each other" rule
 * (they need only agree with the expectation). Every other expression is
 * synthesised. Callers still run {@link reconcileExpressionType} on the
 * result for scalar coercion and the mismatch flag.
 */
function checkExpression(
  ctx: AnalysisContext,
  expr: Parser.Expression,
  expectation: Expectation,
): Semantics.Expression {
  if (expectation.kind === "None") return analyzeExpression(ctx, expr);
  const type = expectation.type;
  switch (expr.kind) {
    case "CallExpression":
      return analyzeCall(ctx, expr, type);
    case "ArrayExpression":
      return analyzeArrayExpression(ctx, expr, type);
    case "IfExpression":
      return analyzeIfExpression(ctx, expr, type);
    case "MatchExpression":
      return analyzeMatchExpression(ctx, expr, type);
    case "Block":
      return analyzeBlock(ctx, expr, type);
    case "StructExpression":
      return analyzeStructExpression(ctx, expr, type);
    case "PathExpression":
      return analyzePathExpression(ctx, expr, type);
    default:
      return analyzeExpression(ctx, expr);
  }
}

/**
 * Whether `exprType`'s ref-ness can fill a position expecting `expectedType`
 * for a unsize coercion: both bare, both shared refs, both mutable refs, or
 * a mutable ref satisfying a shared one (a downgrade). A shared ref can't
 * satisfy a mutable one - the box would carry a plain-literal `value`, so an
 * `&mut self` dispatch through it would silently fail to write back to the
 * borrowed place.
 */
function refnessSatisfiesDynTarget(
  expectedType: Semantics.Type,
  exprType: Semantics.Type,
): boolean {
  if (
    (expectedType.kind === "ReferenceType") !==
    (exprType.kind === "ReferenceType")
  ) {
    return false;
  }
  return (
    expectedType.kind !== "ReferenceType" ||
    exprType.kind !== "ReferenceType" ||
    !expectedType.mutable ||
    exprType.mutable
  );
}

/**
 * If `expr` fills a position that expects `dyn Trait` (or `&dyn`/`&mut dyn`)
 * with a value whose concrete type - or bounded type parameter - implements
 * that trait, records the unsize coercion (`AnalysisResult.unsizeCoercions`)
 * and returns `expr` retyped as the `dyn` target. Ref-ness must agree on both
 * sides. `undefined` when no such coercion applies.
 *
 * `record` is `false` for a caller that discards the returned `.expr` and
 * whose position never reaches codegen (an `impl` associated const): the
 * coercion still suppresses the type-mismatch diagnostic, but recording it
 * would emit a `__witness_<Trait>_<Type>` const that nothing boxes against.
 */
function tryUnsizeCoercion(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
  expectedType: Semantics.Type,
  record: boolean,
): Semantics.Expression | undefined {
  const targetDyn = dynTypeOf(expectedType);
  if (targetDyn === undefined) return undefined;
  const exprType = expr.type;
  if (!refnessSatisfiesDynTarget(expectedType, exprType)) return undefined;
  const sourceType =
    exprType.kind === "ReferenceType" ? exprType.referent : exprType;
  if (sourceType.kind === "DynType") return undefined;
  const witness = resolveTraitBound(ctx, sourceType, targetDyn.traitId);
  if (!isSome(witness)) return undefined;
  if (record) {
    ctx.unsizeCoercionTable.set(expr.tokenId, {
      witness: witness.value,
      sourceType,
    });
    if (witness.value.kind === "Impl" || witness.value.kind === "Composed") {
      ctx.extraWitnessRefs.push(witness.value);
    }
  }
  return { ...expr, type: expectedType };
}

/** The `DynType` a type is, or is a single reference to (`dyn T` / `&dyn T` /
 * `&mut dyn T`); `undefined` otherwise. */
function dynTypeOf(type: Semantics.Type): Semantics.DynType | undefined {
  if (type.kind === "DynType") return type;
  if (type.kind === "ReferenceType" && type.referent.kind === "DynType") {
    return type.referent;
  }
  return undefined;
}

/**
 * One child of a checked array / match: analysed against `expected`
 * (kind-directed) then reconciled and range-checked. Does not emit - a
 * checked construct reports at most one child mismatch, so its callers emit
 * once against the first violating child rather than per child.
 */
function checkExpressionAgainst(
  ctx: AnalysisContext,
  child: Parser.Expression,
  expected: Semantics.Type,
): Semantics.Expression {
  const analyzed = checkExpression(ctx, child, {
    kind: "HasType",
    type: expected,
  });
  const { expr } = reconcileExpressionType(
    ctx,
    analyzed,
    expected,
    child.tokenId,
  );
  if (expr.kind === "IntLiteral") checkPosLiteralRange(ctx, expr, expected);
  return expr;
}

/**
 * Reconciles an analyzed expression against an `expectedType` context - a
 * `let` binding's explicit annotation, a function's declared return type, or
 * a struct field's declared type - applying Slice 1's unsuffixed-integer-
 * literal coercion (0010-primitive-types.md: an unconstrained literal adopts
 * the type its context expects) and negative-literal range checks before
 * falling back to a plain type-equality comparison.
 *
 * Callers are responsible for (a) emitting their own call-site-specific
 * message when `mismatch` is true, and (b) running {@link checkPosLiteralRange}
 * on the result if it is an `IntLiteral` - kept out of this helper so each
 * call site performs the positive-range check exactly once.
 *
 * Cascade guard: `mismatch` is always `false` when the resolved expression's
 * type is the `UnitType` error-recovery placeholder (see
 * {@link isAmbiguousUnitExpr}) - that failure already reported its own
 * diagnostic. A genuinely unit-typed result (e.g. a `print(...)` call) is
 * compared normally, not suppressed.
 */
// eslint-disable-next-line complexity -- Reconciliation checks several independent coercion cases in sequence
function reconcileExpressionType(
  ctx: AnalysisContext,
  expr: Semantics.Expression,
  expectedType: Semantics.Type,
  tokenId: number,
  recordUnsizeCoercion: boolean = true,
): { expr: Semantics.Expression; mismatch: boolean } {
  let result = expr;
  let suppressed = false;

  if (isUnsuffixedLiteralExpr(expr) && isIntegerType(expectedType)) {
    result = coerceToIntegerType(expr, expectedType);
    if (result.kind === "BinaryExpression") {
      // No single literal for the caller to range-check, unlike the bare case.
      checkCoercedLiteralRange(ctx, result);
    }
    suppressed = true;
  }

  // An empty array literal (`[]`) has no element to infer a type from -
  // `analyzeArrayExpression` gives it an ambiguous `elementType: UnitType`
  // placeholder that only resolves once an explicit `[T; 0]` annotation is
  // in view, mirroring the unsuffixed-literal coercion just above.
  if (
    expr.kind === "ArrayExpression" &&
    expr.elements.length === 0 &&
    expectedType.kind === "ArrayType" &&
    expectedType.length === 0
  ) {
    result = { ...expr, type: expectedType };
    suppressed = true;
  }

  if (
    result.kind === "UnaryExpression" &&
    result.operator === "Neg" &&
    result.operand.kind === "IntLiteral" &&
    !isSome(result.operand.suffix)
  ) {
    const rangeError = checkNegLiteralRange(result.operand, expectedType);
    if (isSome(rangeError)) {
      emitError(ctx, rangeError.value, tokenId);
      suppressed = true;
    }
  }

  if (!suppressed) {
    const unsized = tryUnsizeCoercion(
      ctx,
      result,
      expectedType,
      recordUnsizeCoercion,
    );
    if (unsized !== undefined) {
      result = unsized;
      suppressed = true;
    }
  }

  const resultType = getType(result);
  const mismatch =
    !suppressed &&
    (resultType.kind !== "UnitType" || !isAmbiguousUnitExpr(result)) &&
    !typesEqual(expectedType, resultType);

  return { expr: result, mismatch };
}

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

/** Records a call dispatched to a blanket impl's own trait-scoped
 * `Trait$m$blanket` free function - shared by `recordOperatorDispatchTarget`
 * (an operator operand) and `recordMethodTarget` (a concrete-receiver method
 * call), the two places a `Composed` witness's directly-provided method
 * needs recording. `boundWitnesses` becomes the call site's own trailing
 * `methodCallWitnesses` (the same table a method's own generic bounds
 * already thread extra witnesses through). */
function recordBlanketDispatchTarget(
  ctx: AnalysisContext,
  tokenId: number,
  traitId: string,
  traitScopeId: string,
  methodName: string,
  boundWitnesses: readonly WitnessRef[],
): void {
  const trait = bareTypeName(traitId);
  ctx.methodCallWitnessTable.set(tokenId, boundWitnesses);
  ctx.methodTargetTable.set(tokenId, {
    kind: "free",
    typeId: trait,
    scopeId: traitScopeId,
    typeName: trait,
    traitName: some(trait),
    methodName,
    emitKind: "blanket",
  });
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
    ctx.methodTargetTable.set(tokenId, {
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
    ctx.methodTargetTable.set(tokenId, {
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

/** The witness parameter an abstract receiver (a `==` operand or a method
 * call's receiver) dispatches a `requiredTrait` method through inside a
 * generic body: the bounded type parameter's own declared bound - or, for
 * `Self` in a trait default body, the enclosing trait - that is or
 * transitively implies `requiredTrait`. That bound's flattened witness carries
 * the method (see `witnessMethods`). `undefined` unless `type` is a
 * single-segment abstract name with such a bound in scope. */
function abstractWitnessParamName(
  ctx: AnalysisContext,
  type: Semantics.Type,
  requiredTrait: string,
): string | undefined {
  if (type.kind !== "NamedType" || type.path.segments.length !== 1) {
    return undefined;
  }
  const name = type.path.segments[0];
  if (name === undefined) return undefined;
  const selfContext = currentSelfContext(ctx);
  if (
    name === "Self" &&
    selfContext?.kind === "Trait" &&
    boundsImplyTrait(ctx, [selfContext.traitName], requiredTrait)
  ) {
    return witnessParamName("Self", bareTypeName(selfContext.traitName));
  }
  if (!isDeclaredGenericParam(ctx, name)) return undefined;
  for (const bound of declaredGenericParamBoundRefs(ctx, name)) {
    if (
      bound.traitName === requiredTrait ||
      boundsImplyTrait(ctx, [bound.traitName], requiredTrait)
    ) {
      return witnessParamName(
        name,
        bareTypeName(bound.traitName),
        bound.typeArguments,
      );
    }
  }
  return undefined;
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
function inferBinaryType(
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
function unaryNegResultType(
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
function unaryNotResultType(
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

function analyzePathExpression(
  ctx: AnalysisContext,
  expression: Parser.PathExpression,
  expectedType?: Semantics.Type,
): Semantics.Expression {
  const constRef = analyzeConstReference(ctx, expression);
  if (isSome(constRef)) return constRef.value;
  const staticRef = analyzeStaticReference(ctx, expression);
  if (isSome(staticRef)) return staticRef.value;
  return analyzePath(ctx, expression, expectedType);
}

function analyzeBinaryExpression(
  ctx: AnalysisContext,
  expression: Parser.BinaryExpression,
): Semantics.BinaryExpression {
  let left = analyzeExpression(ctx, expression.left);
  let right = analyzeExpression(ctx, expression.right);
  const isLeftUnsuffixed = isUnsuffixedLiteralExpr(left);
  const isRightUnsuffixed = isUnsuffixedLiteralExpr(right);
  if (isLeftUnsuffixed && !isRightUnsuffixed) {
    left = coerceToIntegerType(left, getType(right));
    checkCoercedLiteralRange(ctx, left);
  } else if (!isLeftUnsuffixed && isRightUnsuffixed) {
    right = coerceToIntegerType(right, getType(left));
    checkCoercedLiteralRange(ctx, right);
  }
  const type = inferBinaryType(
    ctx,
    expression.operator,
    left,
    right,
    expression.tokenId,
  );
  return { ...expression, left, right, type };
}

function analyzeUnaryExpression(
  ctx: AnalysisContext,
  expression: Parser.UnaryExpression,
): Semantics.UnaryExpression {
  const operand =
    expression.operator === "Neg" && expression.operand.kind === "IntLiteral"
      ? analyzeIntLiteral(ctx, expression.operand, true)
      : analyzeExpression(ctx, expression.operand);
  const type: Semantics.Type =
    expression.operator === "Not"
      ? unaryNotResultType(ctx, operand, expression.tokenId)
      : unaryNegResultType(ctx, operand, expression.tokenId);
  if (
    expression.operator === "Neg" &&
    operand.kind === "IntLiteral" &&
    isSome(operand.suffix)
  ) {
    const rangeError = checkNegLiteralRange(operand, type);
    if (isSome(rangeError)) emitError(ctx, rangeError.value, operand.tokenId);
  }
  return { ...expression, operand, type };
}

/** One method callable on a receiver type, from an inherent impl
 * (`origin.kind === "inherent"`) or via a trait the type implements. */
interface IndexedMethod {
  readonly name: string;
  readonly receiver: Option<Semantics.MethodReceiver>;
  readonly params: readonly Semantics.Type[];
  readonly returnType: Semantics.Type;
  /** Every type-parameter name in scope for this method's signature (the
   * enclosing impl/trait's plus the method's own). A call-site argument
   * against one of them is arity-checked but not type-checked - unification
   * for method calls isn't implemented. */
  readonly genericParams: readonly string[];
  /** Each `genericParams` name's own declared bounds -
   * `recordMethodCallWitnesses` uses this to resolve a witness per bound
   * from the call site's own argument types. Method-only - see
   * `implOnlyGenericParamBounds` for why an impl-level bound can't share
   * this map, even under a shadowed name. */
  readonly genericParamBounds: ReadonlyMap<
    string,
    readonly Semantics.BoundTraitRef[]
  >;
  /** The enclosing impl's own declared bounds, excluding any name the
   * method itself redeclares. Kept out of `genericParamBounds` rather than
   * merged into it: a shadowed name (`impl<T: Marker> Trait for
   * Wrapper<T> { fn f<T: Printable>(&self, x: T) }`'s two `T`s) would
   * otherwise collide under one key, so an impl-level bound (receiver-
   * position-only) got checked against whatever the shadowing method
   * parameter bound instead. Empty for an inherent impl's own method (a
   * separate, unfixed gap in `indexInherentMethods`'s pre-merged scope)
   * and for a bare trait method with no enclosing impl. */
  readonly implOnlyGenericParamBounds: ReadonlyMap<
    string,
    readonly Semantics.BoundTraitRef[]
  >;
  /** Each of the enclosing impl's own declared generic parameter names,
   * mapped to its position within the impl's own *target* type-argument
   * list (`impl<A, B> Pair<B, A>` maps `A -> 1`, `B -> 0`) - not
   * necessarily the parameter's own declaration order. A bound on one of
   * these is only ever reachable through `self`, never a directly-typed
   * method argument, so `recordMethodCallWitnesses` resolves it from the
   * receiver's own type arguments (in *this* position order) instead. */
  readonly implGenericParamPositions: ImplGenericParamPositions;
  /** The enclosing impl's own resolved target-argument slots (mirrors
   * `RegisteredImpl.targetTypeArguments`) - `methodCandidatesForNominalType`
   * filters `ctx.methodIndex`'s per-base-name bucket by this against the
   * receiver's own actual type arguments, so `impl Draw for Pair<i32>` and
   * `impl Draw for Pair<str>` (both indexed under bare `Pair`) resolve to
   * the impl matching the receiver's own instantiation, not whichever
   * entry happens to come first in registration order. */
  readonly targetTypeArguments: readonly TargetArgSlot[];
  /** The method's *own* declared generic parameter names only - never the
   * enclosing impl/trait's, even though both share `genericParams`. A
   * method can redeclare (shadow) an enclosing name (`impl<T> Pair<T> { fn
   * get<T>(&self, x: T) -> T { x } }`'s two `T`s are unrelated), so
   * `substituteIndexedMethodBindings` needs this to know which occurrences
   * of a bound name inside `params`/`returnType` are actually the impl's
   * own (safe to substitute) versus the method's own shadowing one (must
   * stay abstract). */
  readonly ownGenericParams: ReadonlySet<string>;
  readonly origin:
    | { readonly kind: "inherent" }
    | { readonly kind: "trait"; readonly traitId: string };
}

/** Rewrites a trait method's abstract signature against a concrete impl: a
 * bare `Self` (also under `&`/`&mut`) becomes the impl target, and a
 * `Self::Assoc` projection becomes the impl's own `type Assoc = ...`
 * definition. `Self` inside a generic argument (`-> Option<Self>`) is left
 * abstract: `Semantics.NamedType` carries no resolved type-argument list to
 * rewrite, so there is nothing to recurse into. */
function substituteSelfType(
  type: Semantics.Type,
  target: Semantics.Type,
  associatedTypes: ReadonlyMap<string, Semantics.Type>,
): Semantics.Type {
  if (
    type.kind === "NamedType" &&
    type.path.segments.length === 1 &&
    type.path.segments[0] === "Self"
  ) {
    return target;
  }
  if (
    type.kind === "Projection" &&
    type.selfType.kind === "NamedType" &&
    type.selfType.path.segments[0] === "Self"
  ) {
    return associatedTypes.get(type.assocName) ?? type;
  }
  if (type.kind === "ReferenceType") {
    return {
      ...type,
      referent: substituteSelfType(type.referent, target, associatedTypes),
    };
  }
  if (type.kind === "StructType" || type.kind === "EnumType") {
    return {
      ...type,
      typeArguments: type.typeArguments.map((arg) =>
        substituteSelfType(arg, target, associatedTypes),
      ),
    };
  }
  if (type.kind === "ArrayType") {
    return {
      ...type,
      elementType: substituteSelfType(
        type.elementType,
        target,
        associatedTypes,
      ),
    };
  }
  return type;
}

/** Every method of `traitId` and, transitively, of its supertraits. */
function traitMethodSet(
  ctx: AnalysisContext,
  traitId: string,
  visiting: ReadonlySet<string> = new Set(),
): readonly IndexedMethod[] {
  if (visiting.has(traitId)) return [];
  const trait = ctx.traitRegistry.get(traitId);
  if (trait === undefined) return [];
  const nextVisiting = new Set(visiting).add(traitId);
  const own = trait.methods.map((m): IndexedMethod => ({
    name: m.name,
    receiver: m.receiver,
    params: m.params,
    returnType: m.returnType,
    genericParams: [...trait.genericParams, ...m.genericParams],
    genericParamBounds: m.genericParamBounds,
    implOnlyGenericParamBounds: new Map(),
    implGenericParamPositions: new Map(),
    targetTypeArguments: [],
    ownGenericParams: new Set(m.genericParams),
    origin: { kind: "trait", traitId },
  }));
  const inherited = trait.supertraits.flatMap((s) =>
    traitMethodSet(ctx, s, nextVisiting),
  );
  return [...own, ...inherited];
}

/** `traitMethodSet(ctx, traitId)`, with `traitId`'s own declared generic
 * parameters substituted by `traitTypeArguments` (an abstract receiver's
 * own `T: Convert<i32>` bound, mirroring what `indexTraitImplMethods` does
 * for a concrete impl's `impl Convert<i32> for P`) - never a supertrait's
 * method, since this codebase's trait model doesn't carry type arguments
 * through a supertrait chain (see `boundsImplyTrait`'s own doc comment);
 * `m.origin.traitId === traitId` is what tells a directly-declared method
 * apart from a flattened-in inherited one sharing the same array. */
function instantiatedTraitMethodSet(
  ctx: AnalysisContext,
  traitId: string,
  traitTypeArguments: readonly Semantics.Type[],
): readonly IndexedMethod[] {
  const methods = traitMethodSet(ctx, traitId);
  if (traitTypeArguments.length === 0) return methods;
  const traitGenericParams =
    ctx.traitRegistry.get(traitId)?.genericParams ?? [];
  return methods.map((m) =>
    m.origin.kind === "trait" && m.origin.traitId === traitId
      ? {
          ...m,
          params: m.params.map((p) =>
            substituteTraitGenericParams(
              p,
              traitGenericParams,
              traitTypeArguments,
              m.ownGenericParams,
            ),
          ),
          returnType: substituteTraitGenericParams(
            m.returnType,
            traitGenericParams,
            traitTypeArguments,
            m.ownGenericParams,
          ),
          genericParamBounds: new Map(
            [...m.genericParamBounds].map(([paramName, refs]) => [
              paramName,
              refs.map((ref) => ({
                ...ref,
                typeArguments: ref.typeArguments.map((arg) =>
                  substituteTraitGenericParams(
                    arg,
                    traitGenericParams,
                    traitTypeArguments,
                    m.ownGenericParams,
                  ),
                ),
              })),
            ]),
          ),
        }
      : m,
  );
}

/** One step deeper into the impl's own target shape, on the way to an
 * impl-level generic parameter's own position - `Arg` indexes a
 * `NamedType`'s own nested type-argument list (a struct/enum's own type
 * arguments), `ArrayElement` steps into a fixed-size array's element type,
 * `Reference` into a reference's referent - the same three shapes
 * `substituteSelfType`'s own `StructType`/`EnumType`, `ArrayType`, and
 * `ReferenceType` cases already walk. */
type ImplParamPathStep =
  | { readonly kind: "Arg"; readonly index: number }
  | { readonly kind: "ArrayElement" }
  | { readonly kind: "Reference" };

type ImplGenericParamPositions = ReadonlyMap<
  string,
  readonly ImplParamPathStep[]
>;

/** Maps each of the impl's own declared generic parameter names to its
 * access path within the impl's own *target* type (`impl<A, B> Pair<B, A>`
 * maps `A -> [Arg 1]`, `B -> [Arg 0]`; `impl<T> Outer<Wrapper<T>>` maps
 * `T -> [Arg 0, Arg 0]`; `impl<T> Outer<[T; 1]>` maps `T -> [Arg 0,
 * ArrayElement]`) - the path a receiver's own concrete type-argument tree
 * carries that parameter's binding at, which is not necessarily the
 * parameter's own declaration order or nesting depth. Mirrors the
 * wildcard-position detection `resolveTypeArgumentSlots` already does for
 * coherence, reading positions instead of building `TargetArgSlot`s. */
function implGenericParamTargetPositions(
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

/** A frame holding what `scope` sees and the live frames don't yet: a
 * block-local type or trait, which a method signature can name. */
function structuralFrame(
  ctx: AnalysisContext,
  scope: StructuralScope,
): ScopeFrame {
  const frame = newScopeFrame();
  for (const [name, tokenId] of scope.structs) {
    const item = scope.declarations.get(tokenId);
    if (item?.kind !== "Struct") continue;
    if (lookupStruct(ctx, name)?.name.tokenId === tokenId) continue;
    const type = structTypeOf(name, tokenId);
    frame.types.set(name, structPlaceholder(item, type));
  }
  for (const [name, tokenId] of scope.enums) {
    const item = scope.declarations.get(tokenId);
    if (item?.kind !== "Enum") continue;
    if (lookupEnum(ctx, name)?.name.tokenId === tokenId) continue;
    const type = enumTypeOf(name, tokenId);
    frame.enums.set(name, enumPlaceholder(item, type));
  }
  for (const [name, tokenId] of scope.traits) frame.traits.set(name, tokenId);
  return frame;
}

function buildMethodIndex(
  ctx: AnalysisContext,
  allItems: readonly DepthedItem[],
): void {
  // Impls declared side by side share a scope, and so can share its frame.
  const frames = new Map<StructuralScope, ScopeFrame>();
  for (const { item, scope } of allItems) {
    if (item.kind !== "Impl") continue;
    const shallow = buildImplDecl(item);
    if (!isSome(shallow.targetTypeName) || shallow.isBlanket) continue;
    const targetType =
      structuralStructOrEnumType(shallow.targetTypeName.value, scope) ??
      primitiveTargetType(shallow.targetTypeName.value);
    if (targetType === undefined) continue;
    const frame = frames.get(scope) ?? structuralFrame(ctx, scope);
    frames.set(scope, frame);
    ctx.frames.push(frame);
    const targetId = typeIdentity(targetType);
    const entries = [...(ctx.methodIndex.get(targetId) ?? [])];
    const implGenericNames = new Set(genericParamNames(item.generics));
    const implGenericParamPositions = implGenericParamTargetPositions(
      implGenericNames,
      item.type,
    );
    pushGenericParams(ctx, item.generics, item.whereClause);
    const targetTypeArguments = resolveTargetTypeArguments(
      ctx,
      item.type,
      implGenericNames,
    );
    const resolvedTargetType = resolveConcreteImplTargetType(
      ctx,
      targetType,
      item.type,
    );
    const implGenericParamBounds = resolveBoundNames(
      ctx,
      genericParamBoundNames(item.generics, item.whereClause),
    );
    const traitRefTypeArguments = isSome(item.traitRef)
      ? item.traitRef.value.typeArguments.map((arg) =>
          resolveSlice1Type(ctx, arg, arg.tokenId),
        )
      : [];
    popGenericParams(ctx);
    if (isSome(shallow.traitRef)) {
      const traitId = resolveTraitIdentity(shallow.traitRef.value.name, scope);
      entries.push(
        ...indexTraitImplMethods(
          ctx,
          traitId,
          resolvedTargetType,
          implGenericParamPositions,
          targetTypeArguments,
          implGenericParamBounds,
          traitRefTypeArguments,
        ),
      );
    } else {
      entries.push(
        ...indexInherentMethods(
          ctx,
          item,
          resolvedTargetType,
          implGenericParamPositions,
          targetTypeArguments,
        ),
      );
    }
    ctx.methodIndex.set(targetId, entries);
    indexAssociatedConsts(ctx, item, resolvedTargetType, targetId);
    popFrame(ctx);
  }
}

/** `structuralStructOrEnumType`'s bare `{name, typeArguments: []}` widened
 * with the impl's own actually-declared target arguments, resolved under
 * the impl's own pushed generic scope - what `Self` substitutes to inside
 * a method's own signature. Without this, `-> Self` on `impl Pair<i32>` and
 * `impl Pair<str>` both resolve to the struct's bare declaration identity,
 * so a chained call off either one's result (`p.make().tag()`) can't tell
 * which instantiation it's actually looking at and falls back to whichever
 * impl's method happens to be indexed first. */
function resolveConcreteImplTargetType(
  ctx: AnalysisContext,
  structuralTargetType: Semantics.Type,
  itemType: Parser.Type,
): Semantics.Type {
  if (!isNominalType(structuralTargetType) || itemType.kind !== "NamedType") {
    return structuralTargetType;
  }
  return {
    ...structuralTargetType,
    typeArguments: itemType.typeArguments.map((arg) =>
      resolveSlice1Type(ctx, arg, arg.tokenId),
    ),
  };
}

/** A trait impl's methods, with the trait's abstract `Self` / `Self::Assoc`
 * and the trait's own declared generic parameters (via `traitRefTypeArguments`)
 * rewritten against this impl's concrete target, its own associated-type
 * definitions, and its requested instantiation. A target the structural
 * scope can't resolve to a struct/enum leaves the signatures abstract.
 * `implGenericParamBounds` is the impl's own declared bounds
 * (`impl<T: Bound> Trait for X`) - unlike `indexInherentMethods`, a trait
 * method's shallow signature never went through the impl's own generic
 * scope, so this merges them in here instead of relying on
 * `traitMethodSet`'s already-built `genericParamBounds` to carry them. */
function indexTraitImplMethods(
  ctx: AnalysisContext,
  traitId: string,
  targetType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
  targetTypeArguments: readonly TargetArgSlot[],
  implGenericParamBounds: ReadonlyMap<
    string,
    readonly Semantics.BoundTraitRef[]
  >,
  traitRefTypeArguments: readonly Semantics.Type[] = [],
): readonly IndexedMethod[] {
  const traitMethods = traitMethodSet(ctx, traitId);
  if (!isNominalType(targetType) && !isPrimitiveType(targetType)) {
    return traitMethods;
  }
  const associatedTypes =
    findRegisteredImpl(ctx, targetType, traitId, [])?.associatedTypeDefs ??
    new Map<string, Semantics.Type>();
  const traitGenericParams = ctx.traitRegistry.get(traitId)?.genericParams;
  const substituteTraitMethodType = (
    type: Semantics.Type,
    ownGenericParams: ReadonlySet<string>,
  ): Semantics.Type =>
    substituteSelfType(
      traitGenericParams === undefined
        ? type
        : substituteTraitGenericParams(
            type,
            traitGenericParams,
            traitRefTypeArguments,
            ownGenericParams,
          ),
      targetType,
      associatedTypes,
    );
  return traitMethods.map((m): IndexedMethod => ({
    ...m,
    params: m.params.map((p) =>
      substituteTraitMethodType(p, m.ownGenericParams),
    ),
    returnType: substituteTraitMethodType(m.returnType, m.ownGenericParams),
    implGenericParamPositions,
    targetTypeArguments,
    implOnlyGenericParamBounds: new Map(
      [...implGenericParamBounds].filter(
        ([name]) => !m.ownGenericParams.has(name),
      ),
    ),
  }));
}

/** `params`/`returnType` reference a trait's own declared generic parameter
 * names directly (`trait Convert<T> { fn convert(&self) -> T; }`'s `T`) -
 * distinct from `Self`, which `substituteSelfType` already handles.
 * `traitRefTypeArguments` is the impl's own requested instantiation
 * (`impl Convert<i32> for P`'s `[i32]`), positionally zipped against the
 * trait's declared names. `ownGenericParams` excludes any trait-level name
 * the method itself redeclares (`trait Convert<T> { fn id<T>(&self, x: T)
 * -> T; }`'s two `T`s are unrelated) from binding at all - see
 * `IndexedMethod.ownGenericParams`'s own doc comment. */
function substituteTraitGenericParams(
  type: Semantics.Type,
  traitGenericParams: readonly string[],
  traitRefTypeArguments: readonly Semantics.Type[],
  ownGenericParams: ReadonlySet<string>,
): Semantics.Type {
  const bindings: GenericBindings = new Map();
  for (const [i, name] of traitGenericParams.entries()) {
    if (ownGenericParams.has(name)) continue;
    const arg = traitRefTypeArguments[i];
    if (arg !== undefined) bindings.set(name, { type: arg, tokenId: 0 });
  }
  return substituteGenericType(type, bindings);
}

function indexAssociatedConsts(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  targetType: Semantics.Type,
  targetId: string,
): void {
  const consts = item.items.filter(
    (decl): decl is Parser.ConstDecl => decl.kind === "Const",
  );
  if (consts.length === 0) return;
  pushSelfContext(ctx, inherentSelfContext(targetType));
  const byName =
    ctx.assocConstIndex.get(targetId) ?? new Map<string, Semantics.Type>();
  for (const decl of consts) {
    byName.set(
      decl.name.text,
      resolveSlice1Type(ctx, decl.type, decl.type.tokenId),
    );
  }
  ctx.assocConstIndex.set(targetId, byName);
  popSelfContext(ctx);
}

function indexInherentMethods(
  ctx: AnalysisContext,
  item: Parser.ImplDecl,
  targetType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
  targetTypeArguments: readonly TargetArgSlot[],
): readonly IndexedMethod[] {
  pushSelfContext(ctx, inherentSelfContext(targetType));
  const implGenerics = genericParamNames(item.generics);
  const methods = item.items.flatMap((decl): readonly IndexedMethod[] => {
    if (decl.kind !== "Function") return [];
    const { params, returnType, genericParamBounds } =
      resolveMethodSignatureTypes(
        ctx,
        item.generics,
        item.whereClause,
        decl.signature,
        resolveSlice1Type,
      );
    return [
      {
        name: decl.signature.name.text,
        receiver: toMethodReceiver(decl.signature.receiver),
        params,
        returnType,
        genericParams: [
          ...implGenerics,
          ...genericParamNames(decl.signature.generics),
        ],
        genericParamBounds,
        implOnlyGenericParamBounds: new Map(),
        implGenericParamPositions,
        targetTypeArguments,
        ownGenericParams: new Set(genericParamNames(decl.signature.generics)),
        origin: { kind: "inherent" },
      },
    ];
  });
  popSelfContext(ctx);
  return methods;
}

/** The method candidates for a receiver type: concrete struct/enum types
 * consult `methodIndex`, a `dyn Trait` or bounded generic parameter consults
 * the trait method set directly. */
function methodCandidates(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
): readonly IndexedMethod[] {
  if (receiverType.kind === "DynType") {
    return traitMethodSet(ctx, receiverType.traitId);
  }
  if (
    receiverType.kind === "NamedType" &&
    receiverType.path.segments.length === 1
  ) {
    const name = receiverType.path.segments[0] ?? "";
    const selfContext = currentSelfContext(ctx);
    if (name === "Self" && selfContext?.kind === "Trait") {
      return traitMethodSet(ctx, selfContext.traitName);
    }
    if (isDeclaredGenericParam(ctx, name)) {
      return declaredGenericParamBoundRefs(ctx, name).flatMap((ref) =>
        instantiatedTraitMethodSet(ctx, ref.traitName, ref.typeArguments),
      );
    }
  }
  if (isNominalType(receiverType)) {
    return methodCandidatesForNominalType(ctx, receiverType);
  }
  return ctx.methodIndex.get(typeIdentity(receiverType)) ?? [];
}

/** The bounds a method's own enclosing impl declares, for checks that must
 * only ever see the impl's side - never a method-level bound, even one
 * sharing a shadowed name. A trait-impl method keeps the two separate
 * (`implOnlyGenericParamBounds`); an inherent method's own
 * `genericParamBounds` is still the pre-merged impl+method scope
 * (`indexInherentMethods`'s own gap, not fixed here) and is always empty
 * in the other field, so this picks whichever one actually holds it. */
function implLevelGenericParamBounds(
  method: IndexedMethod,
): ReadonlyMap<string, readonly Semantics.BoundTraitRef[]> {
  return method.origin.kind === "trait"
    ? method.implOnlyGenericParamBounds
    : method.genericParamBounds;
}

/** `methodCandidates`' concrete-receiver path: `methodIndex`'s per-base-name
 * bucket (which holds every impl of every instantiation of that base type,
 * since it's keyed by bare name) plus any applicable blanket-impl methods,
 * filtered down to the entries whose own impl's target-argument slots are
 * actually satisfied by the receiver's own concrete type arguments - what
 * keeps a `Pair<i32>` receiver from picking up `impl Draw for Pair<str>`'s
 * methods, or vice versa. The match against a *generic* impl's own slots
 * (`impl<A: Convert<B>, B> Pair<A, B>`) binds the impl's own parameters to
 * the receiver's own concrete arguments (`A -> P`, `B -> i32`) - substituted
 * into the returned method via `substituteIndexedMethodBindings`, or a
 * generic impl's indexed signature (and its own `genericParamBounds`, e.g.
 * `A: Convert<B>`) would stay abstract at this concrete call site. */
function methodCandidatesForNominalType(
  ctx: AnalysisContext,
  receiverType: Semantics.StructType | Semantics.EnumType,
): readonly IndexedMethod[] {
  const indexed = ctx.methodIndex.get(typeIdentity(receiverType)) ?? [];
  const candidates = [
    ...indexed,
    ...blanketMethodCandidates(ctx, receiverType),
  ];
  return candidates.flatMap((m) => {
    const bindings = new Map<string, Semantics.Type>();
    if (
      !requestedTraitArgumentsSatisfied(
        m.targetTypeArguments,
        receiverType.typeArguments,
        bindings,
      )
    ) {
      return [];
    }
    if (
      !isSome(
        resolveImplBoundWitnesses(
          ctx,
          bindings,
          implLevelGenericParamBounds(m),
          m.implGenericParamPositions,
        ),
      )
    ) {
      return [];
    }
    return [substituteIndexedMethodBindings(m, bindings)];
  });
}

/** Folds `bindings` (an impl's own generic parameters, bound to the
 * receiver's own concrete type arguments by `methodCandidatesForNominalType`'s
 * own match) into one indexed method's `params`, `returnType`, and each of
 * its own `genericParamBounds`' `typeArguments` - the method-level bound's
 * own trait arguments (`A: Convert<B>`'s `B`) need this exactly as much as
 * the signature itself does, or `recordMethodCallWitnesses` resolves the
 * witness for the impl's still-abstract parameter instead of the receiver's
 * concrete one. A no-op passthrough when nothing was bound (the common,
 * non-generic-impl case). */
function substituteIndexedMethodBindings(
  method: IndexedMethod,
  bindings: ReadonlyMap<string, Semantics.Type>,
): IndexedMethod {
  if (bindings.size === 0) return method;
  // A binding whose name the method itself redeclares (`impl<T> Pair<T> {
  // fn get<T>(&self, x: T) -> T { x } }`'s two `T`s are unrelated) must not
  // substitute - every occurrence of that bare name inside this method's own
  // signature is the method's own shadowing parameter, never the impl's.
  const generic: GenericBindings = new Map(
    [...bindings]
      .filter(([name]) => !method.ownGenericParams.has(name))
      .map(([name, type]) => [name, { type, tokenId: 0 }]),
  );
  const substituteBoundsTypeArguments = (
    bounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>,
  ): ReadonlyMap<string, readonly Semantics.BoundTraitRef[]> =>
    new Map(
      [...bounds].map(([paramName, refs]) => [
        paramName,
        refs.map((ref) => ({
          ...ref,
          typeArguments: ref.typeArguments.map((arg) =>
            substituteGenericType(arg, generic),
          ),
        })),
      ]),
    );
  return {
    ...method,
    params: method.params.map((p) => substituteGenericType(p, generic)),
    returnType: substituteGenericType(method.returnType, generic),
    genericParamBounds: substituteBoundsTypeArguments(
      method.genericParamBounds,
    ),
    implOnlyGenericParamBounds: substituteBoundsTypeArguments(
      method.implOnlyGenericParamBounds,
    ),
  };
}

/** Resolves a classified `TargetArgSlot` back into a real `Semantics.Type` -
 * the inverse of `classifyTargetArgSlot`. `bindings` (typically
 * `findRegisteredImpl`'s own `outBindings`) supplies the concrete type a
 * `Wildcard` slot's impl-level parameter was bound to while matching the
 * impl against a receiver. An unbound `Wildcard` (the parameter appears
 * only in a trait-argument position no binding pass ever populated -
 * e.g. an impl matched with no requested trait arguments at all) falls
 * back to a bare `NamedType` naming the parameter, same abstract shape a
 * caller would have seen before this resolver existed. */
function resolveTargetArgSlotType(
  slot: TargetArgSlot,
  bindings: ReadonlyMap<string, Semantics.Type>,
  tokenId: number,
): Semantics.Type {
  switch (slot.kind) {
    case "Wildcard":
      return (
        bindings.get(slot.paramName) ?? {
          kind: "NamedType",
          tokenId,
          path: { absolute: false, segments: [slot.paramName] },
        }
      );
    case "Concrete":
      return slot.type;
    case "Nominal":
      return {
        kind: slot.nominalKind,
        name: slot.name,
        typeArguments: slot.typeArguments.map((s) =>
          resolveTargetArgSlotType(s, bindings, tokenId),
        ),
      };
    case "Array":
      return {
        kind: "ArrayType",
        length: slot.length,
        elementType: resolveTargetArgSlotType(
          slot.elementType,
          bindings,
          tokenId,
        ),
      };
    case "Reference":
      return {
        kind: "ReferenceType",
        tokenId,
        mutable: slot.mutable,
        referent: resolveTargetArgSlotType(slot.referent, bindings, tokenId),
      };
    default:
      return assertNever(slot, `target arg slot: ${JSON.stringify(slot)}`);
  }
}

/** Every method a blanket impl (`impl<T: Bound> Trait for T`) provides for
 * `receiverType`, once per trait (coherence guarantees at most one blanket
 * impl per trait) - `buildMethodIndex` never adds these to `methodIndex`
 * itself, since whether a blanket impl applies depends on the receiver's own
 * bound, not on anything knowable at index-build time. Bound satisfaction is
 * `findRegisteredImpl`'s own job (already recursive/blanket-aware); this
 * only asks it per blanket impl in the registry. `targetTypeArguments` on
 * the returned entries is classified purely-concrete (`receiverType` is
 * already a real instantiation here, never the blanket impl's own bare `T`),
 * so `methodCandidatesForNominalType`'s own filter is a trivial match.
 * The matched impl's own declared trait arguments (`impl<T> Convert<i32> for
 * T`'s `[i32]`), resolved back from `TargetArgSlot` via
 * `resolveTargetArgSlotType` using the target-match's own bindings, are
 * threaded into `indexTraitImplMethods` as `traitRefTypeArguments` so a
 * method whose signature references the trait's own generic parameter
 * (`fn convert(&self) -> T` where `T` is `Convert`'s declared parameter, not
 * the impl's) resolves to the requested instantiation instead of staying
 * abstract. */
function blanketMethodCandidates(
  ctx: AnalysisContext,
  receiverType: Semantics.StructType | Semantics.EnumType,
): readonly IndexedMethod[] {
  const targetTypeArguments = receiverType.typeArguments.map((arg) =>
    classifyTargetArgSlot(arg, new Set()),
  );
  const seenTraits = new Set<string>();
  const result: IndexedMethod[] = [];
  for (const impl of ctx.implRegistry) {
    if (!impl.isBlanket || seenTraits.has(impl.traitName)) continue;
    seenTraits.add(impl.traitName);
    const outBindings = new Map<string, Semantics.Type>();
    if (
      findRegisteredImpl(
        ctx,
        receiverType,
        impl.traitName,
        [],
        new Set(),
        outBindings,
      ) === undefined
    ) {
      continue;
    }
    const traitRefTypeArguments = impl.traitTypeArguments.map((slot) =>
      resolveTargetArgSlotType(slot, outBindings, impl.tokenId),
    );
    result.push(
      ...indexTraitImplMethods(
        ctx,
        impl.traitName,
        receiverType,
        new Map(),
        targetTypeArguments,
        new Map(),
        traitRefTypeArguments,
      ),
    );
  }
  return result;
}

/** Every registered impl of `traitName` (bare) applicable to a receiver of
 * `typeName<receiverTypeArguments>` - concrete (target matches exactly) or
 * blanket (own bound satisfiable for this receiver, mirroring
 * `findRegisteredImpl`'s own recursive blanket check) - the per-instantiation
 * impl count `resolveMethodCall` needs to detect an ambiguity `methodIndex`/
 * `traitMethodSet` can't see on their own, since both resolve a trait's
 * methods once per trait declaration, not once per impl. Two impls of the
 * same parameterized trait applicable to the same receiver (`impl Tag<i32>
 * for P` + `impl Tag<str> for P`, or two unconstrained blanket impls
 * `impl<T> Tag<i32> for T` + `impl<T> Tag<str> for T` - coherence allows
 * both, since their own trait arguments differ) look identical to a
 * single-impl case there. */
function applicableImplsForReceiver(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  traitName: string,
): readonly RegisteredImpl[] {
  const typeName = typeIdentity(receiverType);
  const receiverTypeArguments = nominalTypeArguments(receiverType);
  return ctx.implRegistry.filter((impl) => {
    if (impl.traitName !== traitName) return false;
    if (!impl.isBlanket) {
      if (impl.targetTypeName !== typeName) return false;
      const bindings = new Map<string, Semantics.Type>();
      if (
        !requestedTraitArgumentsSatisfied(
          impl.targetTypeArguments,
          receiverTypeArguments,
          bindings,
        )
      ) {
        return false;
      }
      return isSome(
        resolveImplBoundWitnesses(
          ctx,
          bindings,
          impl.genericParamBounds,
          impl.implGenericParamPositions,
        ),
      );
    }
    return impl.blanketBounds.every(
      (bound) =>
        findRegisteredImpl(
          ctx,
          receiverType,
          bound.name,
          substituteBlanketBoundArguments(
            impl,
            receiverType,
            bound.typeArguments,
          ),
        ) !== undefined,
    );
  });
}

/** How many of `receiverType`'s own applicable instantiations of `traitId`
 * provide the method being resolved - `resolveMethodCall`'s own ambiguity
 * check needs this for both a concrete receiver (counting registered impls,
 * via `applicableImplsForReceiver`) and an abstract bounded one (counting
 * the declared bound list's own entries naming `traitId`, e.g. `U: Tag<i32>
 * + Tag<str>`) - a receiver that's neither never has more than one
 * instantiation to begin with. */
function applicableInstantiationCount(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  traitId: string,
): number {
  if (isNominalType(receiverType)) {
    return applicableImplsForReceiver(ctx, receiverType, traitId).length;
  }
  const paramName = abstractGenericParamName(ctx, receiverType);
  if (paramName === undefined) return 1;
  return declaredGenericParamBoundRefs(ctx, paramName).filter(
    (ref) => ref.traitName === traitId,
  ).length;
}

/** Rust's method-resolution precedence: an inherent method shadows a
 * same-named trait method silently; a name shared by two or more implemented
 * traits with no inherent method is ambiguous. */
function resolveMethodCall(
  ctx: AnalysisContext,
  receiverType: Semantics.Type,
  methodName: string,
  tokenId: number,
): IndexedMethod | undefined {
  const named = methodCandidates(ctx, receiverType).filter(
    (m) => m.name === methodName && isSome(m.receiver),
  );
  const inherent = named.find((m) => m.origin.kind === "inherent");
  if (inherent !== undefined) return inherent;
  const traitMatches = named.filter((m) => m.origin.kind === "trait");
  const traitIds = [
    ...new Set(
      traitMatches.flatMap((m) =>
        m.origin.kind === "trait" ? [m.origin.traitId] : [],
      ),
    ),
  ];
  const typeName = bareTypeName(typeIdentity(receiverType));
  const [onlyTraitId] = traitIds;
  if (traitIds.length === 1 && onlyTraitId !== undefined) {
    if (applicableInstantiationCount(ctx, receiverType, onlyTraitId) > 1) {
      emitError(
        ctx,
        {
          kind: "SemAmbiguousTraitInstantiation",
          method: methodName,
          typeName,
          trait: bareTypeName(onlyTraitId),
        },
        tokenId,
      );
      return undefined;
    }
    return traitMatches[0];
  }
  if (traitIds.length === 0) {
    emitError(
      ctx,
      { kind: "SemNoMethodOnType", method: methodName, typeName },
      tokenId,
    );
    return undefined;
  }
  emitError(
    ctx,
    {
      kind: "SemAmbiguousMethod",
      method: methodName,
      typeName,
      traits: traitIds
        .map((id) => bareTypeName(id))
        .sort((a, b) => a.localeCompare(b)),
    },
    tokenId,
  );
  return undefined;
}

function checkMethodCallArgs(
  ctx: AnalysisContext,
  callTokenId: number,
  methodName: string,
  params: readonly Semantics.Type[],
  genericParams: readonly string[],
  args: readonly Semantics.Expression[],
): readonly Semantics.Expression[] {
  if (params.length !== args.length) {
    emitError(
      ctx,
      {
        kind: "SemConstructorArgCountMismatch",
        calleeKind: "method",
        name: methodName,
        expected: params.length,
        count: args.length,
      },
      callTokenId,
    );
    return args;
  }
  const genericNames = new Set(genericParams);
  return args.map((arg, i) => {
    const param = params[i];
    if (param === undefined) return arg;
    if (involvesGenericParam(param, genericNames)) return arg;
    const { expr, mismatch } = reconcileExpressionType(
      ctx,
      arg,
      param,
      arg.tokenId,
    );
    if (expr.kind === "IntLiteral") checkPosLiteralRange(ctx, expr, param);
    if (mismatch) {
      emitError(
        ctx,
        {
          kind: "SemArgumentTypeMismatch",
          argIndex: i + 1,
          calleeKind: "method",
          calleeName: methodName,
          expected: describeType(param),
          found: describeType(getType(arg)),
        },
        arg.tokenId,
      );
    }
    return expr;
  });
}

/** A UFCS call (`Trait::m(receiver, ...rest)` / `Type::m(receiver, ...rest)`):
 * the receiver fills the first argument slot, so the total expected count is
 * one more than the signature's own parameters. The receiver argument itself
 * is not type-checked here (verifying it implements the trait is a separate
 * concern); the rest are checked and coerced. */
function checkUfcsCallArgs(
  ctx: AnalysisContext,
  callTokenId: number,
  methodName: string,
  method: IndexedMethod,
  args: readonly Semantics.Expression[],
): readonly Semantics.Expression[] {
  if (args.length !== method.params.length + 1) {
    emitError(
      ctx,
      {
        kind: "SemConstructorArgCountMismatch",
        calleeKind: "method",
        name: methodName,
        expected: method.params.length + 1,
        count: args.length,
      },
      callTokenId,
    );
    return args;
  }
  const [receiverArg, ...rest] = args;
  assert(
    receiverArg !== undefined,
    "arity check guarantees a receiver argument",
  );
  const checkedRest = checkMethodCallArgs(
    ctx,
    callTokenId,
    methodName,
    method.params,
    method.genericParams,
    rest,
  );
  return [receiverArg, ...checkedRest];
}

/** Checks a resolved associated call's arguments, treating a method (one with
 * a receiver) as a UFCS call and an associated function as a plain call. */
function checkAssociatedCallArgs(
  ctx: AnalysisContext,
  callTokenId: number,
  name: string,
  method: IndexedMethod,
  args: readonly Semantics.Expression[],
): readonly Semantics.Expression[] {
  return isSome(method.receiver)
    ? checkUfcsCallArgs(ctx, callTokenId, name, method, args)
    : checkMethodCallArgs(
        ctx,
        callTokenId,
        name,
        method.params,
        method.genericParams,
        args,
      );
}

/** The `scopeId` a `concrete`-emitKind `FreeMethodTarget` reserves its free
 * function's name under, for a trait-provided method - folds the impl's own
 * declared trait arguments in, not just the target's, so a plain type-only
 * key doesn't collapse two impls of the same parameterized trait for the
 * same target (`impl Tag<i32> for P` / `impl Tag<str> for P`) onto one
 * reservation. Shared by `recordImplMethodTarget`'s own emission and
 * `recordDropImpl`'s - `recordMethodTarget`'s own call-site counterpart
 * builds the identical string a different way (from a witness's own
 * already-instance-aware `typeId`/`traitId`, since it never has a raw
 * `TargetArgSlot` list to hand this function), so a write side and a read
 * side can't silently drift onto two different algorithms. */
function concreteMethodTargetScopeId(
  monomorphizedTypeId: string,
  traitName: Option<string>,
  traitTypeArguments: readonly TargetArgSlot[],
): string {
  return isSome(traitName)
    ? `${monomorphizedTypeId}#${targetArgSlotsIdentity(traitName.value, traitTypeArguments)}`
    : monomorphizedTypeId;
}

/** Records the free-function `MethodTarget` for an impl-provided method
 * codegen should emit (`AnalysisResult.implMethodTargets`), keyed by the
 * method body's own tokenId. A receiver-less associated function emits
 * nothing; a blanket impl's own target has no concrete type, so it emits
 * under its trait's identity instead (`emitKind: "blanket"`, mirroring
 * `recordDefaultMethodTarget`'s per-trait keying) rather than the
 * per-concrete-type `emitKind: "concrete"` shape. */
function recordImplMethodTarget(
  ctx: AnalysisContext,
  decl: Parser.FunctionDef,
  targetType: Semantics.Type,
  traitName: Option<string>,
  traitTypeArguments: readonly TargetArgSlot[],
  isBlanket: boolean,
): void {
  if (!isSome(decl.signature.receiver)) return;
  if (isNominalType(targetType) || isPrimitiveType(targetType)) {
    const monomorphizedTypeId = monomorphizedTypeIdentity(targetType);
    ctx.implMethodTargetTable.set(decl.tokenId, {
      kind: "free",
      typeId: monomorphizedTypeId,
      scopeId: concreteMethodTargetScopeId(
        monomorphizedTypeId,
        traitName,
        traitTypeArguments,
      ),
      typeName: bareTypeName(implTargetKeyName(targetType)),
      traitName: mapSome(traitName, bareTypeName),
      methodName: decl.signature.name.text,
      emitKind: "concrete",
    });
    return;
  }
  if (!isBlanket || !isSome(traitName)) return;
  const trait = bareTypeName(traitName.value);
  ctx.implMethodTargetTable.set(decl.tokenId, {
    kind: "free",
    typeId: traitName.value,
    scopeId: targetArgSlotsIdentity(traitName.value, traitTypeArguments),
    typeName: trait,
    traitName: some(trait),
    methodName: decl.signature.name.text,
    emitKind: "blanket",
  });
}

/** Indexes an `impl Drop for T`'s `drop` method so codegen can call its free
 * function from `T`'s `[Symbol.dispose]`. Only the prelude `Drop` counts. An
 * enum target is rejected rather than silently ignored - enum disposers don't
 * thread a drop call yet. */
function recordDropImpl(
  ctx: AnalysisContext,
  decl: Parser.FunctionDef,
  targetType: Semantics.Type,
  traitName: Option<string>,
  traitTypeArguments: readonly TargetArgSlot[],
  targetTypeArguments: readonly TargetArgSlot[],
): void {
  if (
    decl.signature.name.text !== "drop" ||
    !isSome(decl.signature.receiver) ||
    !isNominalType(targetType) ||
    !isSome(traitName) ||
    traitName.value !== lookupPreludeTrait(ctx, "Drop")
  ) {
    return;
  }
  if (targetType.kind !== "StructType") {
    emitError(
      ctx,
      { kind: "SemDropImplForEnumUnsupported" },
      decl.signature.name.tokenId,
    );
    return;
  }
  const monomorphizedTypeId = monomorphizedTypeIdentity(targetType);
  const target: FreeMethodTarget = {
    kind: "free",
    typeId: monomorphizedTypeId,
    scopeId: concreteMethodTargetScopeId(
      monomorphizedTypeId,
      traitName,
      traitTypeArguments,
    ),
    typeName: bareTypeName(targetType.name),
    traitName: some(bareTypeName(traitName.value)),
    methodName: "drop",
    emitKind: "concrete",
  };
  const existing = ctx.dropImplTable.get(targetType.name) ?? [];
  ctx.dropImplTable.set(targetType.name, [
    ...existing,
    { targetTypeArguments, target },
  ]);
}

/** Every impl-level generic parameter's own concrete binding, read from the
 * constructed/receiving value's own type arguments - a bound's own type
 * arguments (`A: Convert<B>`'s `B`) can themselves name another of the
 * impl's own parameters, so every one needs resolving up front rather than
 * just the single parameter a given bound is declared on. */
function implGenericParamBindings(
  constructedType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
): ReadonlyMap<string, Semantics.Type> {
  const bindings = new Map<string, Semantics.Type>();
  for (const paramName of implGenericParamPositions.keys()) {
    const argType = implGenericParamType(
      constructedType,
      implGenericParamPositions,
      paramName,
    );
    if (argType !== undefined) bindings.set(paramName, argType);
  }
  return bindings;
}

/** Whether every one of an impl's own declared bound(s) - identified by
 * `implGenericParamPositions`'s own keys, never a method's separately-bound
 * `<U>` sharing the same `genericParamBounds` map - is satisfied by
 * `bindings`' already-matched concrete type, returning the resolved
 * witness(es) when it is. A bound unresolvable only because its own
 * position can't be walked (nested behind an array/reference - a known,
 * separate gap) is skipped rather than treated as unsatisfied, since there
 * is nothing to check it against. `none()` on the first bound that *can* be
 * checked and fails - the whole impl doesn't apply, so a partially-resolved
 * witness list would be misleading. */
function resolveImplBoundWitnesses(
  ctx: AnalysisContext,
  bindings: ReadonlyMap<string, Semantics.Type>,
  genericParamBounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>,
  implGenericParamPositions: ImplGenericParamPositions,
): Option<readonly WitnessRef[]> {
  const generic: GenericBindings = new Map(
    [...bindings].map(([name, type]) => [name, { type, tokenId: 0 }]),
  );
  const witnesses: WitnessRef[] = [];
  for (const paramName of implGenericParamPositions.keys()) {
    const boundType = bindings.get(paramName);
    if (boundType === undefined) continue;
    for (const traitRef of genericParamBounds.get(paramName) ?? []) {
      const witness = resolveTraitBound(
        ctx,
        boundType,
        traitRef.name,
        traitRef.typeArguments.map((arg) =>
          substituteGenericType(arg, generic),
        ),
      );
      if (!isSome(witness)) return none();
      witnesses.push(witness.value);
    }
  }
  return some(witnesses);
}

/** Resolves the witness(es) a constructed value's own applicable `Drop`
 * impl needs for its impl-level bound(s) (`impl<T: Marker> Drop for
 * Wrapper<T>`'s `T: Marker`) - there is no explicit call site in user
 * source for `recordMethodCallWitnesses` to key against (disposal is
 * implicit), so this runs once, right where the construction's own final
 * concrete type is known, reusing `methodIndex`'s already-resolved
 * `genericParamBounds`/`implGenericParamPositions` for the matched `drop`
 * method - the same data `recordMethodCallWitnesses` reads for an ordinary
 * impl-level bound on a real method call. When the bound isn't satisfied
 * (`Wrapper<Plain>` against `impl<T: Marker> Drop for Wrapper<T>`), this
 * impl simply doesn't apply - `tokenId` is recorded in
 * `AnalysisResult.dropBoundsUnsatisfied` so codegen falls back to the
 * ordinary no-op/field-only disposer instead of attaching a call that's
 * missing its required witness argument. */
function recordDropWitnesses(
  ctx: AnalysisContext,
  tokenId: number,
  constructedType: Semantics.Type,
): void {
  if (constructedType.kind !== "StructType") return;
  const resolution = resolveDropImpl(ctx, constructedType);
  switch (resolution.kind) {
    case "none":
      return;
    case "unsatisfied":
      ctx.dropBoundsUnsatisfiedTable.add(tokenId);
      return;
    case "applies":
      if (resolution.witnesses.length > 0) {
        ctx.dropWitnessTable.set(tokenId, resolution.witnesses);
      }
      return;
    default:
      assertNever(resolution);
  }
}

type DropImplResolution =
  | { readonly kind: "none" }
  | { readonly kind: "unsatisfied" }
  | { readonly kind: "applies"; readonly witnesses: readonly WitnessRef[] };

/**
 * Whether `Drop` applies to `constructedType`, and with which witnesses for
 * the impl's own bounds. `none` means no `Drop` impl targets the type at all;
 * `unsatisfied` means one does but its bounds fail for these type arguments.
 */
function resolveDropImpl(
  ctx: AnalysisContext,
  constructedType: Semantics.StructType,
): DropImplResolution {
  const dropTraitId = lookupPreludeTrait(ctx, "Drop");
  if (dropTraitId === undefined) return { kind: "none" };
  const method = (
    ctx.methodIndex.get(typeIdentity(constructedType)) ?? []
  ).find(
    (m) =>
      m.name === "drop" &&
      m.origin.kind === "trait" &&
      m.origin.traitId === dropTraitId &&
      requestedTraitArgumentsSatisfied(
        m.targetTypeArguments,
        constructedType.typeArguments,
        new Map(),
      ),
  );
  if (method === undefined) return { kind: "none" };
  const implBounds = implLevelGenericParamBounds(method);
  if (implBounds.size === 0) return { kind: "applies", witnesses: [] };
  const bindings = implGenericParamBindings(
    constructedType,
    method.implGenericParamPositions,
  );
  const resolved = resolveImplBoundWitnesses(
    ctx,
    bindings,
    implBounds,
    method.implGenericParamPositions,
  );
  return isSome(resolved)
    ? { kind: "applies", witnesses: resolved.value }
    : { kind: "unsatisfied" };
}

/**
 * Whether `type` still mentions an abstract generic parameter, so which
 * instantiation it stands for is not known here.
 */
// eslint-disable-next-line complexity -- Routing function over the full Type union
function typeIsAbstract(type: Semantics.Type): boolean {
  switch (type.kind) {
    case "NamedType":
    case "Projection":
      return true;
    case "ReferenceType":
      return typeIsAbstract(type.referent);
    case "ArrayType":
      return typeIsAbstract(type.elementType);
    case "StructType":
    case "EnumType":
      return type.typeArguments.some(typeIsAbstract);
    case "FunctionType":
    case "UnitType":
    case "DynType":
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveI64Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveU64Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
      return false;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/**
 * Whether a `Drop` impl applies to `type`: a matching impl whose bounds hold,
 * or one that a different instantiation of a still-abstract `type` may match
 * or satisfy (so it is treated as applying).
 */
function dropImplApplies(
  ctx: AnalysisContext,
  type: Semantics.StructType,
): boolean {
  const resolution = resolveDropImpl(ctx, type);
  switch (resolution.kind) {
    case "applies":
      return true;
    case "unsatisfied":
      return typeIsAbstract(type);
    case "none":
      return typeIsAbstract(type) && dropImplMayMatch(ctx, type);
    default:
      return assertNever(resolution);
  }
}

/**
 * Whether some `Drop` impl for `type`'s struct has a target that every
 * instantiation of `type`'s abstract arguments could still match: a position
 * only rules an impl out when its argument is concrete and its slot differs.
 */
function dropImplMayMatch(
  ctx: AnalysisContext,
  type: Semantics.StructType,
): boolean {
  const dropTraitId = lookupPreludeTrait(ctx, "Drop");
  if (dropTraitId === undefined) return false;
  return (ctx.methodIndex.get(typeIdentity(type)) ?? []).some(
    (m) =>
      m.name === "drop" &&
      m.origin.kind === "trait" &&
      m.origin.traitId === dropTraitId &&
      m.targetTypeArguments.length === type.typeArguments.length &&
      m.targetTypeArguments.every((slot, i) => {
        const argument = type.typeArguments[i];
        return (
          argument !== undefined &&
          (typeIsAbstract(argument) ||
            slotSatisfiesType(slot, argument, new Map()))
        );
      }),
  );
}

/** Records how a resolved call on a concrete receiver dispatches, for
 * codegen's free-function naming (`AnalysisResult.methodTargets`). Keyed by
 * the *method name* token, not the call's own tokenId - a chained call
 * (`x.a().b()`) shares the receiver token both call nodes carry as their
 * tokenId. A trait method the impl does not override dispatches to the
 * trait's `Trait$m$default` free function, which needs the `(type, trait)`
 * witness (recorded in `extraWitnesses` for codegen to hoist) - regardless of
 * whether that witness is a concrete impl or a composed blanket one, since a
 * default body dispatches its own sibling calls through it either way. A
 * method a *blanket* impl provides directly has no per-concrete-type free
 * function to call; it dispatches to the trait-scoped `Trait$m$blanket`
 * instead, with the receiver's own witness for each of the blanket impl's
 * bounds appended as trailing arguments (`methodCallWitnesses`, the same
 * table a method's own generic bounds already thread extra witnesses
 * through). */
function recordMethodTarget(
  ctx: AnalysisContext,
  methodTokenId: number,
  receiverType: Semantics.Type,
  method: IndexedMethod,
  methodName: string,
): void {
  const monomorphizedTypeId = monomorphizedTypeIdentity(receiverType);
  if (method.origin.kind !== "trait") {
    ctx.methodTargetTable.set(methodTokenId, {
      kind: "free",
      typeId: monomorphizedTypeId,
      scopeId: targetArgSlotsIdentity(
        implTargetKeyName(receiverType),
        method.targetTypeArguments,
      ),
      typeName: bareTypeName(implTargetKeyName(receiverType)),
      traitName: none(),
      methodName,
      emitKind: "concrete",
    });
    return;
  }
  const witness = resolveTraitBoundForTypeName(
    ctx,
    receiverType,
    method.origin.traitId,
    [],
  );
  if (
    !isSome(witness) ||
    (witness.value.kind !== "Impl" && witness.value.kind !== "Composed")
  ) {
    return;
  }
  const witnessMethod = witness.value.methods.find(
    (m) => m.name === methodName,
  );
  if (witnessMethod === undefined) return;
  const trait = bareTypeName(method.origin.traitId);
  if (witnessMethod.source === "default") {
    ctx.extraWitnessRefs.push(witness.value);
    ctx.methodTargetTable.set(methodTokenId, {
      kind: "free",
      typeId: monomorphizedTypeId,
      scopeId: method.origin.traitId,
      typeName: bareTypeName(implTargetKeyName(receiverType)),
      traitName: some(trait),
      methodName,
      emitKind: "default",
    });
    return;
  }
  if (witness.value.kind === "Composed") {
    recordBlanketDispatchTarget(
      ctx,
      methodTokenId,
      method.origin.traitId,
      witness.value.traitId,
      methodName,
      witness.value.boundWitnesses,
    );
    return;
  }
  ctx.methodTargetTable.set(methodTokenId, {
    kind: "free",
    typeId: monomorphizedTypeId,
    scopeId: `${witness.value.typeId}#${witness.value.traitId}`,
    typeName: bareTypeName(implTargetKeyName(receiverType)),
    traitName: some(trait),
    methodName,
    emitKind: "concrete",
  });
}

/** Whether a resolved type is an abstract `Self` (through any `&`/`&mut`) -
 * a trait method's `-> Self` before the concrete receiver is substituted. */
function isAbstractSelfType(type: Semantics.Type): boolean {
  if (type.kind === "ReferenceType") return isAbstractSelfType(type.referent);
  return (
    type.kind === "NamedType" &&
    type.path.segments.length === 1 &&
    type.path.segments[0] === "Self"
  );
}

/** Records how a resolved method call lowers: a `free` target for a concrete
 * receiver, a `witness` target for a call inside a generic body, a `dyn`
 * target for a `dyn Trait` receiver. */
function recordMethodDispatch(
  ctx: AnalysisContext,
  methodTokenId: number,
  receiverType: Semantics.Type,
  method: IndexedMethod,
  methodName: string,
): void {
  if (isNominalType(receiverType) || isPrimitiveType(receiverType)) {
    recordMethodTarget(ctx, methodTokenId, receiverType, method, methodName);
    return;
  }
  if (receiverType.kind === "DynType") {
    ctx.methodTargetTable.set(methodTokenId, {
      kind: "dyn",
      methodName,
      returnsSelf: isAbstractSelfType(method.returnType),
    });
    return;
  }
  if (method.origin.kind !== "trait") return;
  const witnessName = abstractWitnessParamName(
    ctx,
    receiverType,
    method.origin.traitId,
  );
  if (witnessName === undefined) return;
  ctx.methodTargetTable.set(methodTokenId, {
    kind: "witness",
    witnessName,
    methodName,
  });
}

/** Whether `type` (or its referent, through one `&`/`&mut`) is the bare
 * generic parameter `paramName` - the shape a method's own `u: U` param has
 * before any substitution. */
function namesGenericParam(type: Semantics.Type, paramName: string): boolean {
  const referent = type.kind === "ReferenceType" ? type.referent : type;
  return (
    referent.kind === "NamedType" &&
    referent.path.segments.length === 1 &&
    referent.path.segments[0] === paramName
  );
}

/** `implGenericParamType`'s own single-step walk, one `ImplParamPathStep`
 * at a time - `undefined` when `current`'s own shape doesn't match what
 * the step expects (a `Reference` step over a non-reference type, etc). */
function stepIntoImplGenericParamType(
  current: Semantics.Type,
  step: ImplParamPathStep,
): Semantics.Type | undefined {
  switch (step.kind) {
    case "Arg":
      return isNominalType(current)
        ? current.typeArguments[step.index]
        : undefined;
    case "ArrayElement":
      return current.kind === "ArrayType" ? current.elementType : undefined;
    case "Reference":
      return current.kind === "ReferenceType" ? current.referent : undefined;
    default:
      return assertNever(
        step,
        `impl generic param path step: ${JSON.stringify(step)}`,
      );
  }
}

/** The concrete type bound to an impl-level generic parameter, read from
 * the receiver's own resolved type arguments (post Layer A) by walking the
 * parameter's declared access path in the impl - `undefined` when
 * `paramName` isn't one of the impl's own, or the receiver's own type
 * argument tree doesn't match the path's own shape at every step. */
function implGenericParamType(
  receiverType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
  paramName: string,
): Semantics.Type | undefined {
  const path = implGenericParamPositions.get(paramName);
  if (path === undefined) return undefined;
  let current = receiverType;
  for (const step of path) {
    const next = stepIntoImplGenericParamType(current, step);
    if (next === undefined) return undefined;
    current = next;
  }
  return current;
}

/**
 * Resolves a witness for each of a concrete-receiver method call's own
 * bounded generic parameters - the method's own `<U: Trait>`, from the
 * positionally-matching argument's own already-analyzed type (there is no
 * unification for method calls, `IndexedMethod.genericParams`'s own doc
 * comment, so this is a direct read, not real inference), or its enclosing
 * impl's, from the receiver's own resolved type arguments (post Layer A -
 * an impl-level bound is only ever reachable through `self`, never a
 * directly-typed argument, so there is nothing to read positionally for
 * it). An unsatisfied bound resolves nothing for that slot rather than
 * emitting a diagnostic, matching the surrounding arity-checked-not-
 * type-checked state; the resulting argument-count mismatch surfaces as a
 * runtime error in the callee, not a compile diagnostic, same as any other
 * not-yet-type-checked method generic. Appends to (never overwrites) any
 * witnesses `recordMethodDispatch` already recorded for this same token - a
 * blanket-dispatched call (`recordBlanketDispatchTarget`) populates the
 * same table with the blanket impl's own bound witnesses first, and those
 * must stay ahead of a method's own bound witnesses in the trailing-
 * argument list, matching the callee's own parameter order
 * (`recordWitnessParams`'s outer-then-inner merge).
 */
/** A method-call generic bound's resolvable type: the positionally-matching
 * argument's own (unwrapped-through-one-borrow) analyzed type, or, when the
 * bound belongs to the enclosing impl rather than the method itself, the
 * receiver's own type argument at that impl parameter's position. */
function methodCallGenericArgType(
  args: readonly Semantics.Expression[],
  argIndex: number,
  receiverType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
  paramName: string,
): Semantics.Type | undefined {
  const arg = argIndex === -1 ? undefined : args[argIndex];
  if (arg === undefined) {
    return implGenericParamType(
      receiverType,
      implGenericParamPositions,
      paramName,
    );
  }
  return arg.type.kind === "ReferenceType" ? arg.type.referent : arg.type;
}

/** Resolves and appends a witness for each `bounds` entry whose own
 * `argTypeFor` lookup succeeds - shared between `recordMethodCallWitnesses`'
 * two passes (impl-level bounds, resolved purely by receiver position, and
 * the method's own, resolved from the call's own arguments), which differ
 * only in how they look up each bound's concrete type. */
function appendBoundWitnesses(
  ctx: AnalysisContext,
  witnesses: WitnessRef[],
  bounds: ReadonlyMap<string, readonly Semantics.BoundTraitRef[]>,
  argTypeFor: (paramName: string) => Semantics.Type | undefined,
  substitution: GenericBindings,
): void {
  for (const [paramName, traitRefs] of bounds) {
    const argType = argTypeFor(paramName);
    if (argType === undefined) continue;
    for (const traitRef of traitRefs) {
      const witness = resolveTraitBound(
        ctx,
        argType,
        traitRef.name,
        traitRef.typeArguments.map((arg) =>
          substituteGenericType(arg, substitution),
        ),
      );
      if (isSome(witness)) witnesses.push(witness.value);
    }
  }
}

/** Every bound parameter's own resolved concrete type, from either
 * `appendBoundWitnesses` pass - a bound's own type arguments (`U: Convert<V>`'s
 * `V`) can themselves name another of the call's own bound parameters, so
 * every one needs resolving up front rather than just the single parameter
 * a given bound is declared on (mirrors `implGenericParamBindings`'s
 * identical need for a constructed value's own impl-level parameters). */
function methodCallBoundParamBindings(
  method: IndexedMethod,
  args: readonly Semantics.Expression[],
  receiverType: Semantics.Type,
): GenericBindings {
  const bindings: GenericBindings = new Map();
  for (const paramName of method.implOnlyGenericParamBounds.keys()) {
    const argType = implGenericParamType(
      receiverType,
      method.implGenericParamPositions,
      paramName,
    );
    if (argType !== undefined) {
      bindings.set(paramName, { type: argType, tokenId: 0 });
    }
  }
  for (const paramName of method.genericParamBounds.keys()) {
    const argType = methodCallGenericArgType(
      args,
      method.params.findIndex((p) => namesGenericParam(p, paramName)),
      receiverType,
      method.implGenericParamPositions,
      paramName,
    );
    if (argType !== undefined) {
      bindings.set(paramName, { type: argType, tokenId: 0 });
    }
  }
  return bindings;
}

function recordMethodCallWitnesses(
  ctx: AnalysisContext,
  methodTokenId: number,
  method: IndexedMethod,
  args: readonly Semantics.Expression[],
  receiverType: Semantics.Type,
): void {
  if (
    method.genericParamBounds.size === 0 &&
    method.implOnlyGenericParamBounds.size === 0
  ) {
    return;
  }
  const witnesses: WitnessRef[] = [
    ...(ctx.methodCallWitnessTable.get(methodTokenId) ?? []),
  ];
  const substitution = methodCallBoundParamBindings(method, args, receiverType);
  // A trait-impl method's own impl-level bound (kept separate from
  // `genericParamBounds` - see `IndexedMethod.implOnlyGenericParamBounds`'s
  // own doc comment) is only ever reachable through the receiver's own
  // position, never a method argument, so it resolves before - and
  // differently from - the method's own bounds below.
  appendBoundWitnesses(
    ctx,
    witnesses,
    method.implOnlyGenericParamBounds,
    (paramName) =>
      implGenericParamType(
        receiverType,
        method.implGenericParamPositions,
        paramName,
      ),
    substitution,
  );
  appendBoundWitnesses(
    ctx,
    witnesses,
    method.genericParamBounds,
    (paramName) =>
      methodCallGenericArgType(
        args,
        method.params.findIndex((p) => namesGenericParam(p, paramName)),
        receiverType,
        method.implGenericParamPositions,
        paramName,
      ),
    substitution,
  );
  if (witnesses.length > 0) {
    ctx.methodCallWitnessTable.set(methodTokenId, witnesses);
  }
}

/** `-> Self` on a `dyn` receiver, or on a bound generic parameter dispatched
 * through its witness, yields another value of that same receiver type -
 * re-wrapped with the receiver's witness in codegen. A concrete nominal
 * receiver's method return type is already substituted at impl-analysis
 * time and never carries a literal `Self` here. */
function methodCallResultType(
  receiverType: Semantics.Type,
  methodReturnType: Semantics.Type,
): Semantics.Type {
  const selfRooted =
    receiverType.kind === "DynType" || receiverType.kind === "NamedType";
  return selfRooted && isAbstractSelfType(methodReturnType)
    ? receiverType
    : methodReturnType;
}

const DOWNCAST_FORMS: ReadonlyMap<string, DowncastForm> = new Map<
  string,
  DowncastForm
>([
  ["downcast_ref", "ref"],
  ["downcast_mut", "mut"],
  ["downcast", "owned"],
]);

function downcastPayloadType(
  form: DowncastForm,
  target: Semantics.Type,
  tokenId: number,
): Semantics.Type {
  switch (form) {
    case "owned":
      return target;
    case "ref":
      return {
        kind: "ReferenceType",
        mutable: false,
        referent: target,
        tokenId,
      };
    case "mut":
      return {
        kind: "ReferenceType",
        mutable: true,
        referent: target,
        tokenId,
      };
    default:
      return assertNever(form);
  }
}

function downcastReceiverKind(form: DowncastForm): Semantics.MethodReceiver {
  switch (form) {
    case "owned":
      return { byRef: false, mutable: false };
    case "ref":
      return { byRef: true, mutable: false };
    case "mut":
      return { byRef: true, mutable: true };
    default:
      return assertNever(form);
  }
}

function preludeOptionOf(
  ctx: AnalysisContext,
  payload: Semantics.Type,
  tokenId: number,
): Semantics.Type {
  const optionType = ctx.frames[0]?.enums.get("Option")?.type;
  return optionType?.kind === "EnumType"
    ? { ...optionType, typeArguments: [payload] }
    : { kind: "UnitType", tokenId };
}

/** Trailing `$`s keep the field from colliding with a trait method of the
 * same name, which would overwrite the tag in the emitted witness. */
function registerDowncastTagField(ctx: AnalysisContext, traitId: string): void {
  if (ctx.downcastTagFieldTable.has(traitId)) return;
  const methodNames = new Set(traitMethodSet(ctx, traitId).map((m) => m.name));
  let field = "$type";
  while (methodNames.has(field)) field += "$";
  ctx.downcastTagFieldTable.set(traitId, field);
}

/** A generic parameter, an unresolved associated-type projection, or an
 * instantiated generic type: erased generics give every instantiation one
 * shared witness, so none of them has a runtime identity. */
function isGenericDowncastTarget(target: Semantics.Type): boolean {
  switch (target.kind) {
    case "NamedType":
    case "Projection":
      return true;
    case "ArrayType":
      return isGenericDowncastTarget(target.elementType);
    case "ReferenceType":
      return isGenericDowncastTarget(target.referent);
    default:
      return isNominalType(target) && target.typeArguments.length > 0;
  }
}

function downcastTypeArgument(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
): Parser.Type | undefined {
  const { typeArguments, method } = expression;
  if (expression.arguments.length > 0) {
    emitError(
      ctx,
      {
        kind: "SemConstructorArgCountMismatch",
        calleeKind: "method",
        name: method.text,
        expected: 0,
        count: expression.arguments.length,
      },
      expression.tokenId,
    );
  }
  const [typeArgument] = typeArguments;
  if (typeArguments.length === 1) return typeArgument;
  emitError(
    ctx,
    {
      kind: "SemTurbofishArgCountMismatch",
      calleeName: method.text,
      declared: 1,
      supplied: typeArguments.length,
    },
    expression.tokenId,
  );
  return undefined;
}

function checkDowncastTarget(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
  traitId: string,
  target: Semantics.Type,
): void {
  const [written] = expression.typeArguments;
  if (target.kind === "UnitType" && written?.kind !== "UnitType") return;
  if (isGenericDowncastTarget(target)) {
    emitError(
      ctx,
      { kind: "SemDowncastTargetGeneric", target: describeType(target) },
      expression.tokenId,
    );
    return;
  }
  if (isSome(resolveTraitBound(ctx, target, traitId))) return;
  emitError(
    ctx,
    {
      kind: "SemTraitBoundNotSatisfied",
      typeName: describeType(target),
      trait: bareTypeName(traitId),
    },
    expression.tokenId,
  );
}

function receiverRootName(expr: Semantics.Expression): string {
  switch (expr.kind) {
    case "PathExpression":
      return expr.path.segments[0] ?? "";
    case "FieldAccessExpression":
    case "IndexExpression":
      return receiverRootName(expr.object);
    case "DereferenceExpression":
      return receiverRootName(expr.operand);
    default:
      return "";
  }
}

function checkOwnedDowncastMutReceiver(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
  receiver: Semantics.Expression,
): void {
  const violation = placeMutabilityViolation(ctx, receiver, true);
  if (!isSome(violation)) return;
  const method = expression.method.text;
  emitError(
    ctx,
    violation.value === "immutable-binding"
      ? {
          kind: "SemMutMethodOnImmutableBinding",
          method,
          binding: receiverRootName(receiver),
        }
      : { kind: "SemMutMethodThroughSharedRef", method },
    expression.tokenId,
  );
}

function checkDowncastReceiver(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
  form: DowncastForm,
  receiver: Semantics.Expression,
): void {
  const receiverAsWritten = receiver.type;
  if (receiverAsWritten.kind !== "ReferenceType") {
    if (form === "mut")
      checkOwnedDowncastMutReceiver(ctx, expression, receiver);
    return;
  }
  switch (form) {
    case "owned":
      emitError(
        ctx,
        { kind: "SemDowncastOwnedThroughReference" },
        expression.tokenId,
      );
      return;
    case "mut":
      if (receiverAsWritten.mutable) return;
      emitError(
        ctx,
        {
          kind: "SemMutMethodThroughSharedRef",
          method: expression.method.text,
        },
        expression.tokenId,
      );
      return;
    case "ref":
      return;
    default:
      assertNever(form);
  }
}

/** A trait's own method of the same name wins over the built-in, so a user
 * trait can still declare `downcast_ref` without being shadowed. */
function tryAnalyzeDowncast(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
  base: Semantics.MethodCallExpression,
  receiver: Semantics.Expression,
): Option<Semantics.MethodCallExpression> {
  const receiverType =
    receiver.type.kind === "ReferenceType"
      ? receiver.type.referent
      : receiver.type;
  const form = DOWNCAST_FORMS.get(expression.method.text);
  if (
    receiverType.kind !== "DynType" ||
    form === undefined ||
    traitMethodSet(ctx, receiverType.traitId).some(
      (m) => m.name === expression.method.text,
    )
  ) {
    return none();
  }
  checkDowncastReceiver(ctx, expression, form, receiver);
  const typeArgument = downcastTypeArgument(ctx, expression);
  if (typeArgument === undefined) return some(base);
  const target = validateSlice1Type(ctx, typeArgument, expression.tokenId);
  checkDowncastTarget(ctx, expression, receiverType.traitId, target);
  ctx.methodTargetTable.set(expression.method.tokenId, {
    kind: "downcast",
    traitId: receiverType.traitId,
    targetTypeId: typeIdentity(target),
    form,
  });
  registerDowncastTagField(ctx, receiverType.traitId);
  const payload = downcastPayloadType(form, target, expression.tokenId);
  return some({
    ...base,
    type: preludeOptionOf(ctx, payload, expression.tokenId),
    receiverKind: some(downcastReceiverKind(form)),
  });
}

function analyzeMethodCallExpression(
  ctx: AnalysisContext,
  expression: Parser.MethodCallExpression,
): Semantics.MethodCallExpression {
  const receiver = analyzeExpression(ctx, expression.receiver);
  const args = expression.arguments.map((arg) => analyzeExpression(ctx, arg));
  const unit: Semantics.Type = {
    kind: "UnitType",
    tokenId: expression.tokenId,
  };
  const base: Semantics.MethodCallExpression = {
    ...expression,
    receiver,
    method: {
      ...expression.method,
      type: { kind: "UnitType", tokenId: expression.method.tokenId },
    },
    arguments: args,
    type: unit,
    receiverKind: none(),
  };
  // A shared borrow is transparent for method lookup; look through it (and
  // through a `&mut`) to the referent. Autoderef past one level, and checking
  // the receiver place actually permits `&mut`, are left to the ownership
  // passes, which walk the method body separately.
  const lookupType =
    receiver.type.kind === "ReferenceType"
      ? receiver.type.referent
      : receiver.type;
  if (lookupType.kind === "UnitType" && isAmbiguousUnitExpr(receiver)) {
    return base;
  }
  const downcast = tryAnalyzeDowncast(ctx, expression, base, receiver);
  if (isSome(downcast)) return downcast.value;
  const method = resolveMethodCall(
    ctx,
    lookupType,
    expression.method.text,
    expression.tokenId,
  );
  if (method === undefined) return base;
  if (
    isSome(method.receiver) &&
    method.receiver.value.byRef &&
    method.receiver.value.mutable &&
    receiver.type.kind === "ReferenceType" &&
    !receiver.type.mutable
  ) {
    emitError(
      ctx,
      {
        kind: "SemMutMethodThroughSharedRef",
        method: expression.method.text,
      },
      expression.tokenId,
    );
  }
  recordMethodDispatch(
    ctx,
    expression.method.tokenId,
    lookupType,
    method,
    expression.method.text,
  );
  // A no-op for anything but a nominal receiver's own bounded generic
  // params - `method.genericParamBounds` is only ever populated for those
  // (see `IndexedMethod`'s own doc comment).
  recordMethodCallWitnesses(
    ctx,
    expression.method.tokenId,
    method,
    args,
    lookupType,
  );
  const resultType = methodCallResultType(lookupType, method.returnType);
  return {
    ...base,
    arguments: [
      ...checkMethodCallArgs(
        ctx,
        expression.tokenId,
        expression.method.text,
        method.params,
        method.genericParams,
        args,
      ),
    ],
    type: resultType,
    receiverKind: method.receiver,
  };
}

type AssocHead =
  | {
      readonly kind: "type";
      readonly typeId: string;
      readonly bareName: string;
      /** An enum head with no matching associated item is most likely a
       * variant, so the caller yields to enum-variant resolution instead of
       * reporting a missing associated item. */
      readonly isEnum: boolean;
    }
  | {
      readonly kind: "trait";
      readonly traitId: string;
      readonly bareName: string;
    };

/** Resolves a 2-segment path's head for associated-item lookup: a struct or
 * enum name, `Self` (the enclosing impl's concrete target, or the enclosing
 * trait itself), or a trait name. */
function resolveAssocHead(
  ctx: AnalysisContext,
  head: string,
): AssocHead | undefined {
  const selfContext = currentSelfContext(ctx);
  if (head === "Self" && selfContext?.kind === "Trait") {
    return { kind: "trait", traitId: selfContext.traitName, bareName: "Self" };
  }
  const bare = resolveSelfAwareName(ctx, head);
  if (bare !== undefined) {
    const decl = lookupStruct(ctx, bare) ?? lookupEnum(ctx, bare);
    if (decl !== undefined) {
      const typeId = typeIdentity(decl.type);
      return {
        kind: "type",
        typeId,
        bareName: bareTypeName(typeId),
        isEnum: decl.kind === "Enum",
      };
    }
  }
  const traitId = lookupTrait(ctx, head);
  if (traitId !== undefined) {
    return { kind: "trait", traitId, bareName: bareTypeName(traitId) };
  }
  return undefined;
}

interface AssociatedCallResult {
  readonly type: Semantics.Type;
  readonly args: readonly Semantics.Expression[];
}

/** `Trait::method(x, ...)` names its trait explicitly, so the receiver `x`
 * must actually implement it - checked only for a concrete nominal receiver
 * type (a generic parameter or `dyn` receiver is out of scope). */
function checkUfcsReceiverImplementsTrait(
  ctx: AnalysisContext,
  traitId: string,
  receiverArg: Semantics.Expression | undefined,
  callTokenId: number,
): void {
  if (receiverArg === undefined) return;
  const receiverType =
    receiverArg.type.kind === "ReferenceType"
      ? receiverArg.type.referent
      : receiverArg.type;
  if (!isNominalType(receiverType)) return;
  if (!isSome(resolveTraitBoundForTypeName(ctx, receiverType, traitId, []))) {
    emitError(
      ctx,
      {
        kind: "SemTraitBoundNotSatisfied",
        typeName: describeType(receiverType),
        trait: bareTypeName(traitId),
      },
      callTokenId,
    );
  }
}

/** `Type::f(...)` / `Self::f(...)` / `Trait::f(receiver, ...)`. Runs before
 * `analyzeCall`'s ordinary callee analysis so a struct/trait head doesn't
 * surface a misleading "cannot find enum" from enum-variant resolution. */
function analyzeAssociatedCall(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  args: readonly Semantics.Expression[],
): Option<AssociatedCallResult> {
  if (call.callee.kind !== "PathExpression") return none();
  const { segments } = call.callee.path;
  if (segments.length !== 2) return none();
  const [head, name] = segments;
  if (head === undefined || name === undefined) return none();
  const resolved = resolveAssocHead(ctx, head);
  if (resolved === undefined) return none();

  return resolveAssociatedCallMethod(ctx, call, resolved, name, args);
}

function findAssociatedItem(
  ctx: AnalysisContext,
  resolved: AssocHead,
  name: string,
): IndexedMethod | undefined {
  return resolved.kind === "trait"
    ? traitMethodSet(ctx, resolved.traitId).find((m) => m.name === name)
    : (ctx.methodIndex.get(resolved.typeId) ?? []).find((m) => m.name === name);
}

function resolveAssociatedCallMethod(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  resolved: AssocHead,
  name: string,
  args: readonly Semantics.Expression[],
): Option<AssociatedCallResult> {
  const method = findAssociatedItem(ctx, resolved, name);
  if (method === undefined) {
    if (resolved.kind === "type" && resolved.isEnum) return none();
    emitError(
      ctx,
      { kind: "SemNoAssociatedItem", name, typeName: resolved.bareName },
      call.tokenId,
    );
    return some({ type: { kind: "UnitType", tokenId: call.tokenId }, args });
  }
  if (resolved.kind === "trait" && isSome(method.receiver)) {
    checkUfcsReceiverImplementsTrait(
      ctx,
      resolved.traitId,
      args[0],
      call.tokenId,
    );
  }
  return some({
    type: method.returnType,
    args: checkAssociatedCallArgs(ctx, call.tokenId, name, method, args),
  });
}

/** `Type::CONST` / `Self::CONST` in value position (no call). */
function analyzeAssociatedItemPath(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  segments: readonly string[],
): Option<Semantics.PathExpression> {
  const [head, name] = segments;
  if (head === undefined || name === undefined) return none();
  const resolved = resolveAssocHead(ctx, head);
  if (resolved?.kind !== "type") return none();
  const constType = ctx.assocConstIndex.get(resolved.typeId)?.get(name);
  if (constType === undefined && resolved.isEnum) return none();
  const semanticPath: Semantics.PathExpression = {
    kind: "PathExpression",
    tokenId: path.tokenId,
    path: path.path,
    type: constType ?? { kind: "UnitType", tokenId: path.tokenId },
  };
  if (constType === undefined) {
    emitError(
      ctx,
      { kind: "SemNoAssociatedItem", name, typeName: resolved.bareName },
      path.tokenId,
    );
  }
  return some(semanticPath);
}

function analyzeTupleExpression(
  ctx: AnalysisContext,
  expression: Parser.TupleExpression,
): Semantics.TupleExpression {
  return {
    ...expression,
    elements: expression.elements.map((elem) => analyzeExpression(ctx, elem)),
    type: { kind: "UnitType", tokenId: expression.tokenId },
  };
}

function analyzeRangeExpression(
  ctx: AnalysisContext,
  expression: Parser.RangeExpression,
): Semantics.RangeExpression {
  return {
    ...expression,
    start: mapSome(expression.start, (expr) => analyzeExpression(ctx, expr)),
    end: mapSome(expression.end, (expr) => analyzeExpression(ctx, expr)),
    type: { kind: "UnitType", tokenId: expression.tokenId },
  };
}

function analyzeIdentifierExpression(
  ctx: AnalysisContext,
  expression: Parser.Identifier,
): Semantics.Expression {
  return analyzePath(ctx, {
    ...expression,
    kind: "PathExpression",
    path: { absolute: false, segments: [expression.text] },
    typeArguments: [],
  });
}

// eslint-disable-next-line complexity -- Routing function; each case is one line dispatching to a named helper
function analyzeExpression(
  ctx: AnalysisContext,
  expression: Parser.Expression,
): Semantics.Expression {
  switch (expression.kind) {
    case "StringLiteral":
      return analyzeStringLiteral(ctx, expression);
    case "IntLiteral":
      return analyzeIntLiteral(ctx, expression);
    case "FloatLiteral":
      return analyzeFloatLiteral(ctx, expression);
    case "BoolLiteral":
      return analyzeBoolLiteral(ctx, expression);
    case "CharLiteral":
      return analyzeCharLiteral(ctx, expression);
    case "PathExpression":
      return analyzePathExpression(ctx, expression);
    case "CallExpression":
      return analyzeCall(ctx, expression);
    case "ReferenceExpression":
      return analyzeReferenceExpression(ctx, expression);
    case "DereferenceExpression":
      return analyzeDereferenceExpression(ctx, expression);
    case "BinaryExpression":
      return analyzeBinaryExpression(ctx, expression);
    case "UnaryExpression":
      return analyzeUnaryExpression(ctx, expression);
    case "AssignExpression":
      return analyzeAssignmentExpression(ctx, expression);
    case "CompoundAssignExpression":
      return analyzeCompoundAssignmentExpression(ctx, expression);
    case "FieldAccessExpression":
      return analyzeFieldAccessExpression(ctx, expression);
    case "MethodCallExpression":
      return analyzeMethodCallExpression(ctx, expression);
    case "IndexExpression":
      return analyzeIndexExpression(ctx, expression);
    case "TupleExpression":
      return analyzeTupleExpression(ctx, expression);
    case "ArrayExpression":
      return analyzeArrayExpression(ctx, expression);
    case "ArrayRepeatExpression":
      return analyzeArrayRepeatExpression(ctx, expression);
    case "RangeExpression":
      return analyzeRangeExpression(ctx, expression);
    case "StructExpression":
      return analyzeStructExpression(ctx, expression);
    case "IfExpression":
      return analyzeIfExpression(ctx, expression);
    case "LetExpression":
      // The parser only constructs a LetExpression as an if/while condition,
      // and analyzeIfExpression intercepts it first - reaching here should
      // be impossible.
      throw new Error(
        "a LetExpression reached generic expression analysis outside an if condition, which should be structurally impossible",
      );
    case "MatchExpression":
      return analyzeMatchExpression(ctx, expression);
    case "WhileExpression":
      return analyzeExpressionPlaceholder(ctx, expression.tokenId, {
        kind: "SemWhileNotYetSupported",
      });
    case "Block":
      return analyzeBlock(ctx, expression);
    case "Identifier":
      return analyzeIdentifierExpression(ctx, expression);
    default:
      assertNever(
        expression,
        `Unexpected AST node: ${JSON.stringify(expression)}`,
      );
  }
}

/**
 * A borrow's operand is a legal place when it is a projection chain - any
 * combination of `FieldAccessExpression`/`IndexExpression`/
 * `DereferenceExpression` - grounded at its root in a bare local binding or
 * parameter name (a single-segment, non-absolute `PathExpression`). This
 * widens the original bare-local-only restriction on a borrow's operand;
 * `ownership/borrowck.ts`'s `resolveBorrowBases`/place model widens in
 * lockstep to resolve the same root to a `BindingId` and walk the same
 * projection chain for conflict-checking and write-capability checking, so
 * accepting a wider set of operands here never outpaces what `borrowck.ts`
 * can actually reason about - the soundness gap this guard originally
 * existed to prevent.
 */
// eslint-disable-next-line complexity -- Routing function over the full Expression union
function isBorrowablePlace(expr: Parser.Expression): boolean {
  switch (expr.kind) {
    case "PathExpression":
      return expr.path.segments.length === 1 && !expr.path.absolute;
    case "FieldAccessExpression":
      return isBorrowablePlace(expr.object);
    case "IndexExpression":
      return isBorrowablePlace(expr.object);
    case "DereferenceExpression":
      return isBorrowablePlace(expr.operand);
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
function checkMutBorrowRootDeclaredMut(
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
function checkMutBorrowRootIsNotItem(
  ctx: AnalysisContext,
  operand: Parser.Expression,
  tokenId: number,
): void {
  const name = parserProjectionRootName(operand);
  if (name === undefined) return;
  if (!resolvesToConst(ctx, name) && !resolvedNameIsStatic(ctx, name)) return;
  emitError(
    ctx,
    { kind: "OwnBorrowMutNotDeclaredMut", baseName: name },
    tokenId,
  );
}

function parserProjectionRootName(expr: Parser.Expression): string | undefined {
  switch (expr.kind) {
    case "PathExpression":
      return expr.path.segments.length === 1 && !expr.path.absolute
        ? expr.path.segments[0]
        : undefined;
    case "FieldAccessExpression":
    case "IndexExpression":
      return parserProjectionRootName(expr.object);
    default:
      return undefined;
  }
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

function analyzeReferenceExpression(
  ctx: AnalysisContext,
  expression: Parser.ReferenceExpression,
): Semantics.ReferenceExpression {
  const operand = analyzeExpression(ctx, expression.operand);

  if (!isBorrowablePlace(expression.operand)) {
    emitError(ctx, { kind: "SemNotABorrowablePlace" }, expression.tokenId);
    return {
      ...expression,
      operand,
      type: { kind: "UnitType", tokenId: expression.tokenId },
    };
  }

  if (expression.mutable) {
    checkMutBorrowRootDeclaredMut(ctx, operand, expression.tokenId);
    checkMutBorrowRootIsNotItem(ctx, expression.operand, expression.tokenId);
  }

  return {
    ...expression,
    operand,
    type: {
      kind: "ReferenceType",
      tokenId: expression.tokenId,
      mutable: expression.mutable,
      referent: getType(operand),
    },
  };
}

function analyzeDereferenceExpression(
  ctx: AnalysisContext,
  expression: Parser.DereferenceExpression,
): Semantics.DereferenceExpression {
  const operand = analyzeExpression(ctx, expression.operand);
  const operandType = getType(operand);

  if (operandType.kind !== "ReferenceType") {
    // A UnitType operand from one of `isAmbiguousUnitExpr`'s buckets is
    // itself an error-recovery placeholder (e.g. an unresolved name) that
    // already emitted its own diagnostic - reporting a second one here would
    // be a cascade, not a genuine second fault.
    if (!(operandType.kind === "UnitType" && isAmbiguousUnitExpr(operand))) {
      emitError(
        ctx,
        { kind: "SemCannotDereferenceNonReference" },
        expression.tokenId,
      );
    }
    return {
      ...expression,
      operand,
      type: { kind: "UnitType", tokenId: expression.tokenId },
    };
  }

  return { ...expression, operand, type: operandType.referent };
}

const USIZE_TYPE: Semantics.PrimitiveType = { kind: "PrimitiveUsizeType" };

/**
 * `[a, b, c]` infers its element type from the first element and requires
 * every other element to match it (no fallback to `UnitType` per element -
 * a genuinely mismatched element gets its own diagnostic, not a cascade). An
 * empty literal (`[]`) has no element to infer from; its `type` here is an
 * ambiguous placeholder (`elementType: UnitType`) that only resolves
 * successfully when `analyzeLetStatement` reconciles it against an explicit
 * `[T; 0]` annotation - see that function's own handling. An element type
 * need not be `Copy` - `[T; N]` is itself always move-only regardless of
 * `T` (see `type-capabilities.ts`), and a non-Copy element disposes via the
 * recursive array-disposal helper (`codegen/generator.ts`'s
 * `ARRAY_DISPOSE_HELPER`), so there is nothing left for this function to
 * reject on that basis.
 */
function analyzeArrayExpression(
  ctx: AnalysisContext,
  expression: Parser.ArrayExpression,
  expected?: Semantics.Type,
): Semantics.ArrayExpression {
  if (expected?.kind === "ArrayType") {
    // Checked against `[E; N]`: each element is reconciled against `E`
    // independently (no "all elements agree" rule), and the literal's type is
    // `[E; k]` even when `k != N` - the outer reconcile still reports the
    // length mismatch. One diagnostic for the first element that doesn't fit.
    const elementType = expected.elementType;
    const elements = expression.elements.map((elem) =>
      checkExpressionAgainst(ctx, elem, elementType),
    );
    const bad = elements.find((elem) =>
      checkedValueViolates(elem, elementType),
    );
    if (bad !== undefined) {
      emitError(
        ctx,
        {
          kind: "SemCheckedArrayElementTypeMismatch",
          expected: describeType(elementType),
          found: describeType(bad.type),
        },
        bad.tokenId,
      );
    }
    return {
      ...expression,
      elements,
      type: { kind: "ArrayType", elementType, length: elements.length },
    };
  }
  const elements = expression.elements.map((elem) =>
    analyzeExpression(ctx, elem),
  );
  const first = elements[0];
  if (first === undefined) {
    return {
      ...expression,
      elements,
      type: { kind: "ArrayType", elementType: UNIT, length: 0 },
    };
  }
  // An unsuffixed literal has no fixed type of its own - if another
  // element in the same array literal does (a different expression kind,
  // or an explicitly-suffixed literal), every unsuffixed literal coerces
  // to match it before the "elements must agree" check runs, the same way
  // a generic call argument's own unsuffixed literals already get a
  // second chance to coerce against context elsewhere. An array of
  // unsuffixed literals only keeps its plain default (from `first`).
  const anchor = elements.find((elem) => !isUnsuffixedLiteralExpr(elem));
  const coercedElements =
    anchor === undefined
      ? elements
      : elements.map((elem) => {
          if (!isUnsuffixedLiteralExpr(elem)) return elem;
          const coerced = coerceToIntegerType(elem, getType(anchor));
          checkCoercedLiteralRange(ctx, coerced);
          return coerced;
        });
  const elementType = anchor === undefined ? getType(first) : getType(anchor);
  for (const elem of coercedElements) {
    const elemType = getType(elem);
    if (!typesEqual(elementType, elemType)) {
      emitError(
        ctx,
        {
          kind: "SemArrayElementsSameType",
          expected: describeType(elementType),
          found: describeType(elemType),
        },
        elem.tokenId,
      );
      break;
    }
  }
  return {
    ...expression,
    elements: coercedElements,
    type: {
      kind: "ArrayType",
      elementType,
      length: coercedElements.length,
    },
  };
}

/** `[value; count]` - `count` must const-fold to a known integer (see `foldArrayLength`). */
function analyzeArrayRepeatExpression(
  ctx: AnalysisContext,
  expression: Parser.ArrayRepeatExpression,
): Semantics.ArrayRepeatExpression {
  const value = analyzeExpression(ctx, expression.value);
  const valueType = getType(value);
  if (!hasCapability(valueType, "copy")) {
    // Unlike the list form (each element its own expression), `value` is
    // evaluated once and codegen reuses the same result for every slot via
    // `.fill(value)` - a non-Copy value would alias the identical JS object
    // reference across the whole array instead of each slot holding a
    // distinct value. Matches Rust's own `[expr; N]` rule (`expr: Copy`, or
    // a const item - a const reference here is already inlined to a Copy
    // literal by `analyzeConstReference` before this check runs, so a
    // primitive const's value naturally passes; a struct-typed const isn't
    // in this ticket's const-eval scope, so still hits this diagnostic).
    emitError(
      ctx,
      {
        kind: "SemRepeatArrayElementMustBeCopy",
        found: describeType(valueType),
      },
      expression.value.tokenId,
    );
    return { ...expression, value, count: 0, type: UNIT };
  }
  const count = foldArrayLength(ctx, expression.count);
  if (!isSome(count)) {
    return { ...expression, value, count: 0, type: UNIT };
  }
  return {
    ...expression,
    value,
    count: count.value,
    type: {
      kind: "ArrayType",
      elementType: getType(value),
      length: count.value,
    },
  };
}

function analyzeIndexExpression(
  ctx: AnalysisContext,
  expression: Parser.IndexExpression,
): Semantics.IndexExpression {
  const object = analyzeExpression(ctx, expression.object);
  const rawIndex = analyzeExpression(ctx, expression.index);
  const { expr: index, mismatch: indexMismatch } = reconcileExpressionType(
    ctx,
    rawIndex,
    USIZE_TYPE,
    expression.index.tokenId,
  );
  const objectType = getType(object);

  if (objectType.kind === "UnitType") {
    return { ...expression, object, index, type: UNIT };
  }

  // Indexing reaches through a borrow automatically (spec 0005), mirroring
  // field access - resolve against the referent's type.
  const arrayType =
    objectType.kind === "ReferenceType" ? objectType.referent : objectType;

  if (arrayType.kind !== "ArrayType") {
    emitError(
      ctx,
      { kind: "SemCannotIndexNonArray", found: describeType(objectType) },
      expression.tokenId,
    );
    return { ...expression, object, index, type: UNIT };
  }

  if (indexMismatch) {
    emitError(
      ctx,
      { kind: "SemArrayIndexMustBeUsize", found: describeType(getType(index)) },
      expression.index.tokenId,
    );
    return { ...expression, object, index, type: arrayType.elementType };
  }

  if (index.kind === "IntLiteral") {
    const literalIndex = Number(intLiteralValue(index));
    if (literalIndex < 0 || literalIndex >= arrayType.length) {
      emitError(
        ctx,
        {
          kind: "SemArrayIndexOutOfBounds",
          index: String(literalIndex),
          length: String(arrayType.length),
        },
        expression.index.tokenId,
      );
    }
  }

  return { ...expression, object, index, type: arrayType.elementType };
}

/** A struct field's declared type substituted against the concrete
 * instantiation it was actually accessed through (`Pair<i32>`'s field
 * `a: T` resolves to `i32`, not the struct's own bare declaration-identity
 * `T`) - `structDecl.generics`' positional order matches `structType`'s own
 * `typeArguments`, the same convention construction/coherence already
 * assume. */
function substituteStructFieldType(
  fieldType: Semantics.Type,
  structDecl: Semantics.StructDecl,
  structType: Semantics.StructType,
  tokenId: number,
): Semantics.Type {
  if (structDecl.generics.length === 0) return fieldType;
  const bindings: GenericBindings = new Map();
  structDecl.generics.forEach((name, index) => {
    const arg = structType.typeArguments[index];
    if (arg !== undefined) bindings.set(name, { type: arg, tokenId });
  });
  return substituteGenericType(fieldType, bindings);
}

function analyzeFieldAccessExpression(
  ctx: AnalysisContext,
  expression: Parser.FieldAccessExpression,
): Semantics.FieldAccessExpression {
  const object = analyzeExpression(ctx, expression.object);
  const objectType = getType(object);
  const unresolved = (): Semantics.FieldAccessExpression => ({
    ...expression,
    object,
    field: { ...expression.field, type: UNIT },
    ownerFields: [],
    type: UNIT,
  });

  if (objectType.kind === "UnitType") return unresolved();

  // Field access reaches through a borrow automatically (spec 0005),
  // shared or mutable alike - resolve against the referent's type.
  const structType =
    objectType.kind === "ReferenceType" ? objectType.referent : objectType;

  if (structType.kind !== "StructType") {
    emitError(
      ctx,
      { kind: "SemFieldAccessOnNonStruct" },
      expression.field.tokenId,
    );
    return unresolved();
  }

  const structName = structType.name.split("::").pop() ?? structType.name;
  const structDecl = lookupStruct(ctx, structName);
  const fieldName = expression.field.text;

  if (structDecl === undefined) {
    return unresolved();
  }
  if (structDecl.body.kind !== "NamedFields") {
    emitError(
      ctx,
      { kind: "SemNoFieldOnStruct", field: fieldName, structName },
      expression.field.tokenId,
    );
    return unresolved();
  }

  const matchedField = structDecl.body.fields.find(
    (f) => f.name.text === fieldName,
  );
  if (matchedField === undefined) {
    emitError(
      ctx,
      { kind: "SemNoFieldOnStruct", field: fieldName, structName },
      expression.field.tokenId,
    );
    return unresolved();
  }

  const fieldType = substituteStructFieldType(
    matchedField.type,
    structDecl,
    structType,
    expression.field.tokenId,
  );
  return {
    ...expression,
    object,
    field: { ...expression.field, type: fieldType },
    ownerFields: structDecl.body.fields.map((f) => ({
      name: f.name.text,
      type: substituteStructFieldType(
        f.type,
        structDecl,
        structType,
        expression.field.tokenId,
      ),
    })),
    type: fieldType,
  };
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
function placeMutabilityViolation(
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

function checkLhsMutability(
  ctx: AnalysisContext,
  lhs: Semantics.Expression,
  tokenId: number,
): void {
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

/** `=`/`op=` both require the same syntactic shape on the left - a bare
 * local/parameter, or a field/index/dereference projection of one - as a
 * `&mut` borrow does (`isBorrowablePlace`), since either one ultimately
 * needs a real assignable JS reference to lower to. Checked on the raw
 * parser node, before mutability/operand validation, so a non-place LHS
 * (`(x + 1) = 2`) gets exactly this one diagnostic instead of a
 * nonsensical follow-on type/trait mismatch. */
function checkIsAssignablePlace(
  ctx: AnalysisContext,
  rawLhs: Parser.Expression,
  tokenId: number,
): boolean {
  if (isBorrowablePlace(rawLhs)) return true;
  emitError(ctx, { kind: "SemInvalidAssignmentTarget" }, tokenId);
  return false;
}

function analyzeAssignmentExpression(
  ctx: AnalysisContext,
  assignExpression: Parser.AssignExpression,
): Semantics.AssignExpression {
  const lhs = analyzeExpression(ctx, assignExpression.lhs);
  if (
    !checkIsAssignablePlace(ctx, assignExpression.lhs, assignExpression.tokenId)
  ) {
    return {
      ...assignExpression,
      lhs,
      rhs: analyzeExpression(ctx, assignExpression.rhs),
      type: { kind: "UnitType", tokenId: assignExpression.tokenId },
    };
  }
  checkLhsMutability(ctx, lhs, assignExpression.tokenId);
  const lhsType = getType(lhs);
  const dynPlaceTrait =
    lhs.kind === "DereferenceExpression" && lhsType.kind === "DynType"
      ? lhsType.traitId
      : undefined;
  if (dynPlaceTrait !== undefined) {
    emitError(
      ctx,
      { kind: "SemAssignThroughDynPlace", trait: bareTypeName(dynPlaceTrait) },
      assignExpression.tokenId,
    );
  }
  // Checked against `lhsType`, mirroring `analyzeLetStatement`'s own
  // initializer-against-annotation shape - a plain type mismatch (`x = "s"`
  // for `x: i32`) was previously accepted with zero diagnostics, and,
  // narrower but worse, a direct `dyn`-typed rebind (`d = Square { .. };`)
  // recorded no unsize coercion, so codegen assigned the raw struct where a
  // `{ value, witness }` box belonged and the next dispatch read missing
  // fields.
  //
  // Two cases stay unchecked:
  // - The LHS itself didn't resolve (`isAmbiguousUnitExpr`) - `lhsType` is
  //   then the error-recovery placeholder, already-diagnosed, and checking
  //   the RHS against it would cascade a bogus second mismatch.
  // - An assignment through a `dyn` place, already rejected above - the
  //   place has no assignable storage regardless of the RHS's type, so a
  //   type-mismatch diagnostic on top would just be noise on an assignment
  //   that's already fully rejected.
  let rhs: Semantics.Expression;
  if (
    (lhsType.kind === "UnitType" && isAmbiguousUnitExpr(lhs)) ||
    dynPlaceTrait !== undefined
  ) {
    rhs = analyzeExpression(ctx, assignExpression.rhs);
  } else {
    const analyzedRhs = checkExpression(ctx, assignExpression.rhs, {
      kind: "HasType",
      type: lhsType,
    });
    const reconciled = reconcileExpressionType(
      ctx,
      analyzedRhs,
      lhsType,
      assignExpression.tokenId,
    );
    rhs = reconciled.expr;
    if (reconciled.mismatch) {
      emitError(
        ctx,
        {
          kind: "SemAssignmentTypeMismatch",
          expected: describeType(lhsType),
          found: describeType(getType(rhs)),
        },
        assignExpression.tokenId,
      );
    }
    if (rhs.kind === "IntLiteral") checkPosLiteralRange(ctx, rhs, lhsType);
  }
  return {
    ...assignExpression,
    lhs,
    rhs,
    type: { kind: "UnitType", tokenId: assignExpression.tokenId },
  };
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
function checkCompoundAssignOperands(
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

function analyzeCompoundAssignmentExpression(
  ctx: AnalysisContext,
  compoundAssignExpression: Parser.CompoundAssignExpression,
): Semantics.CompoundAssignExpression {
  const lhs = analyzeExpression(ctx, compoundAssignExpression.lhs);
  if (
    !checkIsAssignablePlace(
      ctx,
      compoundAssignExpression.lhs,
      compoundAssignExpression.tokenId,
    )
  ) {
    return {
      ...compoundAssignExpression,
      lhs,
      rhs: analyzeExpression(ctx, compoundAssignExpression.rhs),
      type: { kind: "UnitType", tokenId: compoundAssignExpression.tokenId },
    };
  }
  checkLhsMutability(ctx, lhs, compoundAssignExpression.tokenId);
  let rhs = analyzeExpression(ctx, compoundAssignExpression.rhs);
  if (isUnsuffixedLiteralExpr(rhs)) {
    rhs = coerceToIntegerType(rhs, getType(lhs));
    checkCoercedLiteralRange(ctx, rhs);
  }
  checkCompoundAssignOperands(
    ctx,
    compoundAssignExpression.operator,
    lhs,
    rhs,
    compoundAssignExpression.tokenId,
  );
  return {
    ...compoundAssignExpression,
    lhs,
    rhs,
    type: { kind: "UnitType", tokenId: compoundAssignExpression.tokenId },
  };
}

/** Each named field's own raw (unanalyzed) value expression, keyed by field
 * name - a shorthand field (`Foo { x }`, `field.value` is `none()`) has no
 * raw value expression of its own to re-check, so it's simply absent. Used
 * to re-analyze a field's value against its real substituted type once
 * that's known, rather than reconciling whatever it independently
 * defaulted to on its own first pass. */
function rawNamedFieldValues(
  fields: readonly Parser.FieldInit[],
): ReadonlyMap<string, Parser.Expression> {
  const values = new Map<string, Parser.Expression>();
  for (const field of fields) {
    if (isSome(field.value)) values.set(field.name.text, field.value.value);
  }
  return values;
}

/**
 * `Message::Write { text: "hi" }`-shaped construction struct-literals.
 * `none()` unless the path is a known enum + variant, falling back to
 * ordinary `StructExpression` analysis. Reuses `analyzeStructNamedFields`
 * directly, since a variant's `NamedFieldsBody` is the same node shape a
 * struct's own body is - only the diagnostic wording says "struct" rather
 * than "variant" (an accepted minor imprecision).
 */
function analyzeEnumVariantStructConstruction(
  ctx: AnalysisContext,
  structExpression: Parser.StructExpression,
  fields: readonly Semantics.FieldInit[],
  hasBase: boolean,
  rawFieldValues: ReadonlyMap<string, Parser.Expression>,
  expected: Semantics.Type | undefined,
): Option<{
  readonly type: Semantics.Type;
  readonly fields: Semantics.FieldInit[];
}> {
  const { segments } = structExpression.path;
  const [enumName, variantName] = segments;
  if (enumName === undefined || variantName === undefined) return none();
  const enumDecl = lookupEnum(ctx, enumName);
  // Diagnosed directly here, not via `analyzePath` - a struct-literal path
  // never routes through it, so it needs its own unknown-enum/unknown-variant
  // checks.
  if (enumDecl === undefined) {
    emitError(
      ctx,
      { kind: "SemCannotFindEnum", name: enumName },
      structExpression.tokenId,
    );
    return some({ type: UNIT, fields: [...fields] });
  }
  const variant = enumDecl.variants.find((v) => v.name.text === variantName);
  if (variant === undefined) {
    emitError(
      ctx,
      { kind: "SemNoVariantOnEnum", variant: variantName, enumName },
      structExpression.tokenId,
    );
    return some({ type: enumDecl.type, fields: [...fields] });
  }
  if (!isSome(variant.body) || variant.body.value.kind !== "NamedFields") {
    emitError(
      ctx,
      isSome(variant.body)
        ? { kind: "SemVariantIsTupleVariantConstruct", variant: variantName }
        : { kind: "SemVariantIsUnitVariantConstruct", variant: variantName },
      structExpression.tokenId,
    );
    return some({ type: enumDecl.type, fields: [...fields] });
  }
  const {
    fields: checkedFields,
    typeArguments,
    expectedTypeConflicted,
  } = analyzeStructNamedFields(
    ctx,
    variantName,
    fields,
    hasBase,
    {
      tokenId: structExpression.tokenId,
      typeArguments: structExpression.typeArguments,
      rawFieldValues,
      declaredType: enumDecl.type,
      expectedType: expected,
    },
    variant.body.value,
    { params: enumDecl.generics, defaults: enumDecl.genericParamDefaults },
  );
  return some({
    type: constructionResultType(
      expectedTypeConflicted,
      expected,
      enumDecl.type,
      typeArguments,
    ),
    fields: checkedFields,
  });
}

function analyzeStructExpression(
  ctx: AnalysisContext,
  structExpression: Parser.StructExpression,
  expected?: Semantics.Type,
): Semantics.StructExpression {
  const analyzedFields = structExpression.fields.map(
    (field: Parser.FieldInit): Semantics.FieldInit => {
      // Shorthand `Foo { x }` (field.value is none()) means `x` refers to a
      // binding of the same name in scope - resolve it the same way a bare
      // `x` expression would, so it gets the same name resolution and typing
      // as an explicit `Foo { x: x }` would.
      const analyzedValue = isSome(field.value)
        ? analyzeExpression(ctx, field.value.value)
        : analyzeIdentifierExpression(ctx, field.name);
      return {
        ...field,
        name: analyzeIdentifier(ctx, field.name, UNIT),
        value: analyzedValue,
        type: getType(analyzedValue),
      };
    },
  );
  const rawFieldValues = rawNamedFieldValues(structExpression.fields);

  const analyzedBase = mapSome(structExpression.base, (base) =>
    analyzeExpression(ctx, base),
  );

  if (structExpression.path.segments.length === 2) {
    const construction = analyzeEnumVariantStructConstruction(
      ctx,
      structExpression,
      analyzedFields,
      isSome(analyzedBase),
      rawFieldValues,
      expected,
    );
    if (isSome(construction)) {
      return {
        ...structExpression,
        fields: construction.value.fields,
        base: analyzedBase,
        type: construction.value.type,
      };
    }
  }

  if (structExpression.path.segments.length !== 1) {
    return {
      ...structExpression,
      fields: analyzedFields,
      base: analyzedBase,
      type: UNIT,
    };
  }
  const rawStructName = structExpression.path.segments[0];
  if (rawStructName === undefined) {
    return {
      ...structExpression,
      fields: analyzedFields,
      base: analyzedBase,
      type: UNIT,
    };
  }
  const structName = resolveSelfAwareName(ctx, rawStructName) ?? rawStructName;

  const structDecl = lookupStruct(ctx, structName);
  if (structDecl === undefined) {
    emitError(
      ctx,
      { kind: "SemCannotFindStruct", name: structName },
      structExpression.tokenId,
    );
    return {
      ...structExpression,
      fields: analyzedFields,
      base: analyzedBase,
      type: UNIT,
    };
  }

  let checkedFields = analyzedFields;
  let resolvedType = structDecl.type;
  if (structDecl.body.kind === "NamedFields") {
    const result = analyzeStructNamedFields(
      ctx,
      structName,
      analyzedFields,
      isSome(analyzedBase),
      {
        tokenId: structExpression.tokenId,
        typeArguments: structExpression.typeArguments,
        rawFieldValues,
        declaredType: structDecl.type,
        expectedType: expected,
      },
      structDecl.body,
      {
        params: structDecl.generics,
        defaults: structDecl.genericParamDefaults,
      },
    );
    checkedFields = result.fields;
    resolvedType = constructionResultType(
      result.expectedTypeConflicted,
      expected,
      structDecl.type,
      result.typeArguments,
    );
  } else if (structDecl.body.kind === "Unit") {
    for (const field of structExpression.fields) {
      emitError(
        ctx,
        {
          kind: "SemFieldProvidedForUnitStruct",
          field: field.name.text,
          structName,
        },
        field.name.tokenId,
      );
    }
    resolvedType = withTypeArguments(
      structDecl.type,
      checkGenericUnitStructConstruction(
        ctx,
        structExpression.tokenId,
        structExpression.typeArguments,
        structName,
        {
          params: structDecl.generics,
          defaults: structDecl.genericParamDefaults,
        },
      ),
    );
  }

  recordDropWitnesses(ctx, structExpression.tokenId, resolvedType);
  return {
    ...structExpression,
    fields: checkedFields,
    base: analyzedBase,
    type: resolvedType,
  };
}

/** A struct or enum declaration's own generic-parameter names and defaults -
 * bundled into one param so `analyzeStructNamedFields` stays under the
 * parameter-count ceiling; `structDecl`/`enumDecl` already carry the same
 * pair as two separate fields. */
interface DeclGenerics {
  readonly params: readonly string[];
  readonly defaults: ReadonlyMap<string, Semantics.Type>;
}

/** Where and how a named-field construction was written - its own token
 * (for a diagnostic with no more specific span) and any explicit turbofish
 * type arguments, bundled for the same parameter-count reason as
 * `DeclGenerics`. */
interface NamedFieldConstructionSite {
  readonly tokenId: number;
  readonly typeArguments: readonly Parser.Type[];
  readonly rawFieldValues: ReadonlyMap<string, Parser.Expression>;
  /** The struct/enum's own bare declared type (e.g. `Wrapper<T>`'s `T`
   * un-substituted) - needed to seed `expectedType` against, the same way
   * `checkGenericPositionalConstruction` builds an abstract return type to
   * unify a call's own expected type against. */
  readonly declaredType: Semantics.Type;
  /** An outer expected type this construction should unify its own
   * generics against before field inference (a `let` annotation or
   * function return type), mirroring the tuple-construction/enum-call
   * paths - `undefined` when there is no such context (an isolated
   * expression). */
  readonly expectedType: Semantics.Type | undefined;
}

/** The non-generic path for a named field's own value: reconcile against the
 * declared type (coercing an unsuffixed-integer literal, range-checking it),
 * and report a mismatch if it still disagrees. */
function reconcileOrdinaryNamedField(
  ctx: AnalysisContext,
  field: Semantics.FieldInit,
  declaredType: Semantics.Type,
  value: Semantics.Expression,
): Semantics.FieldInit {
  const { expr, mismatch } = reconcileExpressionType(
    ctx,
    value,
    declaredType,
    value.tokenId,
  );
  if (expr.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, expr, declaredType);
  }
  if (mismatch) {
    emitError(
      ctx,
      {
        kind: "SemStructFieldTypeMismatch",
        field: field.name.text,
        expected: describeType(declaredType),
        found: describeType(getType(expr)),
      },
      value.tokenId,
    );
  }
  return expr === value
    ? field
    : { ...field, value: expr, type: getType(expr) };
}

/**
 * Checks each provided field against the struct's declaration: duplicate
 * names, unknown names, value-type mismatches (coercing an unsuffixed-
 * integer-literal value first, and unifying a field naming one of
 * `generics.params` instead of a plain `typesEqual` check), and - unless a
 * `..base` spread is present - missing required fields. A spread never seeds
 * or is checked against inference: a field it would have supplied is simply
 * absent from `fields`, so it contributes no unification constraint, same as
 * omitting that field's only occurrence of a parameter entirely. Returns the
 * fields with any coerced values threaded back in, since downstream JSIM
 * lowering reads each field value's `.type` to pick numeric wrapping.
 */
function analyzeStructNamedFields(
  ctx: AnalysisContext,
  structName: string,
  fields: readonly Semantics.FieldInit[],
  hasBase: boolean,
  site: NamedFieldConstructionSite,
  namedFieldsBody: Semantics.NamedFieldsBody,
  generics: DeclGenerics,
): {
  readonly fields: Semantics.FieldInit[];
  readonly typeArguments: readonly Semantics.Type[];
  /** `true` when `seedExpectedReturnType` already reported a conflict
   * between the constructed type and an outer expected type - mirrors
   * `checkGenericPositionalConstruction`'s own field of the same name and
   * purpose (see its doc comment); the caller feeds this into
   * `constructionResultType` instead of double-reporting the same conflict
   * via the enclosing `let`/return reconciliation. */
  readonly expectedTypeConflicted: boolean;
} {
  const declaredFields = new Map(
    namedFieldsBody.fields.map((f): [string, Semantics.StructField] => [
      f.name.text,
      f,
    ]),
  );
  const genericNames = new Set(generics.params);
  const bindings: GenericBindings = new Map();
  seedTurbofishBindingsFromArgs(
    ctx,
    site.tokenId,
    site.typeArguments,
    structName,
    generics,
    bindings,
  );
  const expectedTypeConflicted =
    site.expectedType !== undefined &&
    seedExpectedReturnType(
      ctx,
      site.tokenId,
      structName,
      withTypeArguments(
        site.declaredType,
        generics.params.map((name): Semantics.Type => ({
          kind: "NamedType",
          tokenId: site.tokenId,
          path: { absolute: false, segments: [name] },
        })),
      ),
      site.expectedType,
      genericNames,
      bindings,
    );

  const seenFields = new Set<string>();
  const checkedFields = fields.map((field): Semantics.FieldInit => {
    if (seenFields.has(field.name.text)) {
      emitError(
        ctx,
        { kind: "SemFieldSpecifiedMoreThanOnce", field: field.name.text },
        field.name.tokenId,
      );
    }
    seenFields.add(field.name.text);

    const declaredField = declaredFields.get(field.name.text);
    if (declaredField === undefined) {
      emitError(
        ctx,
        {
          kind: "SemUnknownFieldForStruct",
          field: field.name.text,
          structName,
        },
        field.name.tokenId,
      );
      return field;
    }

    const value = field.value;
    const isGenericField =
      genericNames.size > 0 &&
      involvesGenericParam(declaredField.type, genericNames);
    if (isGenericField && isErrorRecoveryUnitValue(ctx, value)) {
      // An already-diagnosed error-recovery value carries no real type to
      // unify against - placeholder-bind so a downstream "cannot infer"
      // check doesn't cascade a second diagnostic on top of the error
      // already reported for this field's own value, while still letting a
      // later valid occurrence of the same parameter replace the placeholder.
      placeholderBindUnresolvedGenericParam(
        declaredField.type,
        value.tokenId,
        genericNames,
        bindings,
      );
    } else if (isGenericField) {
      const expr = checkGenericNamedField(
        ctx,
        field.name.text,
        declaredField.type,
        value,
        genericNames,
        bindings,
      );
      return expr === value
        ? field
        : { ...field, value: expr, type: getType(expr) };
    }
    if (genericNames.size > 0) {
      const substituted = substituteGenericType(declaredField.type, bindings);
      if (mentionsGenericParamAnywhere(substituted, genericNames)) {
        return field;
      }
      // Re-analyze the raw field value against the now-concrete substituted
      // type, rather than reconciling the already-analyzed `value` - see
      // the identical note on the positional-argument path. Never for an
      // already-error-recovery value (e.g. an unresolved name) - it fell
      // through the placeholder-binding branch above precisely because
      // nothing more can be learned from it, so re-analyzing it here would
      // just re-run the same failed lookup and double-report it.
      const rawValue = site.rawFieldValues.get(field.name.text);
      const recheckedValue =
        rawValue !== undefined && !isErrorRecoveryUnitValue(ctx, value)
          ? checkExpression(ctx, rawValue, {
              kind: "HasType",
              type: substituted,
            })
          : value;
      return reconcileOrdinaryNamedField(
        ctx,
        field,
        substituted,
        recheckedValue,
      );
    }
    return reconcileOrdinaryNamedField(ctx, field, declaredField.type, value);
  });

  if (!hasBase) {
    for (const [fieldName, declaredField] of declaredFields) {
      if (seenFields.has(fieldName)) continue;
      // An entirely omitted field supplies no unification information at
      // all - placeholder-bind any generic parameter it would have been the
      // only occurrence of, so the loop below doesn't also report it as
      // unsolved on top of the missing-field diagnostic for the same cause.
      if (genericNames.size > 0) {
        placeholderBindUnresolvedGenericParam(
          declaredField.type,
          site.tokenId,
          genericNames,
          bindings,
        );
      }
      emitError(
        ctx,
        { kind: "SemMissingRequiredField", field: fieldName, structName },
        site.tokenId,
      );
    }
  }

  const typeArguments = generics.params.map((paramName): Semantics.Type => {
    const binding = bindingOrDefault(
      paramName,
      generics.defaults,
      bindings,
      site.tokenId,
    );
    if (binding !== undefined) return binding.type;
    emitError(
      ctx,
      { kind: "SemCannotInferGenericParam", paramName },
      site.tokenId,
    );
    return { kind: "UnitType", tokenId: site.tokenId };
  });

  return { fields: checkedFields, typeArguments, expectedTypeConflicted };
}

/** `analyzeStructNamedFields`'s own turbofish/default-then-unsolved-check
 * tail (its final `typeArguments` computation), extracted for a unit-bodied
 * struct - there are no fields to iterate for per-field inference, so
 * turbofish and declared defaults are the only two sources a unit
 * construction's own type arguments can come from.
 *
 * Currently unreachable from any valid program: a unit struct has zero
 * fields, so `checkUnusedGenericParams` (which does not count a
 * bound-only or default-only mention as "used" - see the "Generic
 * parameters, bounds, and where clauses" note in this package's CLAUDE.md)
 * always rejects a unit struct's own declared generic parameter as unused
 * before construction is ever analyzed. Kept in step with
 * `analyzeStructNamedFields`'s identical field-less tail anyway, so the
 * two don't silently diverge if that rejection is ever loosened. */
function checkGenericUnitStructConstruction(
  ctx: AnalysisContext,
  tokenId: number,
  typeArgs: readonly Parser.Type[],
  structName: string,
  generics: DeclGenerics,
): readonly Semantics.Type[] {
  const bindings: GenericBindings = new Map();
  seedTurbofishBindingsFromArgs(
    ctx,
    tokenId,
    typeArgs,
    structName,
    generics,
    bindings,
  );
  return generics.params.map((paramName): Semantics.Type => {
    const binding = bindingOrDefault(
      paramName,
      generics.defaults,
      bindings,
      tokenId,
    );
    if (binding !== undefined) return binding.type;
    emitError(ctx, { kind: "SemCannotInferGenericParam", paramName }, tokenId);
    return { kind: "UnitType", tokenId };
  });
}

/**
 * Whether a branch's `UnitType` came from a failed sub-analysis rather than
 * being a genuine unit value. A branch is a `Block`, so its own kind says
 * nothing; what matters is the trailing expression its type came from. A
 * block with no trailing expression is genuinely unit.
 */
function branchUnitIsAmbiguous(
  branch: Semantics.Block | Semantics.IfExpression,
): boolean {
  if (branch.kind === "IfExpression") {
    return branchUnitIsAmbiguous(branch.thenBranch);
  }
  return (
    isSome(branch.trailingExpression) &&
    isAmbiguousUnitExpr(branch.trailingExpression.value)
  );
}

function checkBranchTypesAgree(
  ctx: AnalysisContext,
  thenBranch: Semantics.Block,
  elseBranch: Semantics.IfExpression | Semantics.Block,
  tokenId: number,
): void {
  const thenType = thenBranch.type;
  const elseType = elseBranch.type;
  const suppressed =
    (thenType.kind === "UnitType" && branchUnitIsAmbiguous(thenBranch)) ||
    (elseType.kind === "UnitType" && branchUnitIsAmbiguous(elseBranch));
  if (!suppressed && !typesEqual(thenType, elseType)) {
    emitError(ctx, { kind: "SemIfBranchesIncompatible" }, tokenId);
  }
}

/**
 * Coerces a checked `Block` branch's trailing expression toward `expected`,
 * threading the possibly-coerced form back in. Does not emit - the caller
 * reports at most one branch mismatch per `if` (see `checkExpressionAgainst`
 * for why a checked construct caps its own diagnostics).
 */
function coerceBranchTrailing(
  ctx: AnalysisContext,
  branch: Semantics.Block,
  expected: Semantics.Type,
): Semantics.Block {
  if (!isSome(branch.trailingExpression)) return branch;
  const original = branch.trailingExpression.value;
  const { expr } = reconcileExpressionType(
    ctx,
    original,
    expected,
    original.tokenId,
  );
  if (expr.kind === "IntLiteral") checkPosLiteralRange(ctx, expr, expected);
  return expr === original
    ? branch
    : { ...branch, trailingExpression: some(expr), type: getType(expr) };
}

/** Whether a checked branch / arm produced a value that isn't `expected` -
 * an empty block, or a trailing type that neither equals nor coerced to
 * `expected` (an already-diagnosed error-recovery `UnitType` doesn't count). */
function checkedValueViolates(
  value: Semantics.Expression,
  expected: Semantics.Type,
): boolean {
  if (
    value.kind === "Block" &&
    !isSome(value.trailingExpression) &&
    expected.kind !== "UnitType"
  ) {
    return true;
  }
  if (typesEqual(value.type, expected)) return false;
  return !(
    value.type.kind === "UnitType" &&
    (value.kind === "Block"
      ? branchUnitIsAmbiguous(value)
      : isAmbiguousUnitExpr(value))
  );
}

function checkIfBranches(
  ctx: AnalysisContext,
  ifTokenId: number,
  thenBranch: Semantics.Block,
  elseBranch: Option<Semantics.IfExpression | Semantics.Block>,
  expected: Semantics.Type,
): {
  readonly thenBranch: Semantics.Block;
  readonly elseBranch: Option<Semantics.IfExpression | Semantics.Block>;
} {
  const checkedThen = coerceBranchTrailing(ctx, thenBranch, expected);
  const checkedElse = mapSome(elseBranch, (b) =>
    b.kind === "IfExpression" ? b : coerceBranchTrailing(ctx, b, expected),
  );
  // A value is expected, so an `if` with no `else` can't satisfy it - the
  // missing branch yields no value. Otherwise report the first branch that
  // doesn't fit.
  if (!isSome(checkedElse) && expected.kind !== "UnitType") {
    emitError(
      ctx,
      {
        kind: "SemCheckedBranchTypeMismatch",
        expected: describeType(expected),
        found: describeType(UNIT),
      },
      ifTokenId,
    );
  } else {
    const bad = [
      checkedThen,
      ...(isSome(checkedElse) ? [checkedElse.value] : []),
    ].find((branch) => checkedValueViolates(branch, expected));
    if (bad !== undefined) {
      emitError(
        ctx,
        {
          kind: "SemCheckedBranchTypeMismatch",
          expected: describeType(expected),
          found: describeType(bad.type),
        },
        bad.tokenId,
      );
    }
  }
  return { thenBranch: checkedThen, elseBranch: checkedElse };
}

/**
 * Shared tail for `analyzeIfExpression` / `analyzeIfLetExpression` once the
 * condition and both raw branches are analyzed: checked mode
 * (`expected` given) coerces each branch toward `expected` and takes that as
 * the result type; unchecked mode keeps the infer-from-`then`, require-agreement
 * behavior, and yields `()` for an `else`-less `if`.
 */
function finishIfExpression(
  ctx: AnalysisContext,
  ifExpression: Parser.IfExpression,
  condition: Semantics.Expression,
  rawThen: Semantics.Block,
  rawElse: Option<Semantics.IfExpression | Semantics.Block>,
  expected: Semantics.Type | undefined,
): Semantics.IfExpression {
  if (expected !== undefined) {
    const { thenBranch, elseBranch } = checkIfBranches(
      ctx,
      ifExpression.tokenId,
      rawThen,
      rawElse,
      expected,
    );
    return {
      ...ifExpression,
      condition,
      thenBranch,
      elseBranch,
      type: expected,
    };
  }
  if (isSome(rawElse)) {
    checkBranchTypesAgree(ctx, rawThen, rawElse.value, ifExpression.tokenId);
  }
  const type: Semantics.Type = isSome(rawElse)
    ? rawThen.type
    : { kind: "UnitType", tokenId: ifExpression.tokenId };
  return {
    ...ifExpression,
    condition,
    thenBranch: rawThen,
    elseBranch: rawElse,
    type,
  };
}

function analyzeIfExpression(
  ctx: AnalysisContext,
  ifExpression: Parser.IfExpression,
  expected?: Semantics.Type,
): Semantics.IfExpression {
  if (ifExpression.condition.kind === "LetExpression") {
    return analyzeIfLetExpression(
      ctx,
      ifExpression,
      ifExpression.condition,
      expected,
    );
  }
  const condition = analyzeExpression(ctx, ifExpression.condition);
  const rawThen = analyzeBlock(ctx, ifExpression.thenBranch, expected);
  const rawElse = mapSome(ifExpression.elseBranch, (elseBranch) =>
    elseBranch.kind === "IfExpression"
      ? analyzeIfExpression(ctx, elseBranch, expected)
      : analyzeBlock(ctx, elseBranch, expected),
  );

  const condType = getType(condition);
  if (
    condType.kind !== "UnitType" &&
    condType.kind !== "PrimitiveBooleanType"
  ) {
    emitError(ctx, { kind: "SemIfConditionMustBeBool" }, ifExpression.tokenId);
  }

  return finishIfExpression(
    ctx,
    ifExpression,
    condition,
    rawThen,
    rawElse,
    expected,
  );
}

/**
 * Sugar over a single-arm `match` - the pattern is analyzed like a match
 * arm's (refutable allowed, binding mode via `defaultBindingModeForScrutinee`),
 * scoped to `thenBranch` only: pushed before it's analyzed, popped before
 * `elseBranch`'s. `condition.type` is always `PrimitiveBooleanType` -
 * inherently boolean by construction, so no bool-check is needed here.
 */
function analyzeIfLetExpression(
  ctx: AnalysisContext,
  ifExpression: Parser.IfExpression,
  letExpression: Parser.LetExpression,
  expected?: Semantics.Type,
): Semantics.IfExpression {
  const scrutinee = analyzeExpression(ctx, letExpression.scrutinee);
  const scrutineeType = getType(scrutinee);
  const { mode: defaultMode, effectiveType } =
    defaultBindingModeForScrutinee(scrutineeType);
  const rootMutable = !isSome(placeMutabilityViolation(ctx, scrutinee, true));

  let condition: Semantics.LetExpression;
  let thenBranch: Semantics.Block;
  pushFrame(ctx);
  try {
    const pattern = analyzePattern(
      ctx,
      letExpression.pattern,
      effectiveType,
      defaultMode,
      rootMutable,
    );
    condition = {
      ...letExpression,
      pattern,
      scrutinee,
      type: { kind: "PrimitiveBooleanType" },
    };
    thenBranch = analyzeBlock(ctx, ifExpression.thenBranch, expected);
  } finally {
    popFrame(ctx);
  }

  const rawElse = mapSome(ifExpression.elseBranch, (elseBranch) =>
    elseBranch.kind === "IfExpression"
      ? analyzeIfExpression(ctx, elseBranch, expected)
      : analyzeBlock(ctx, elseBranch, expected),
  );

  return finishIfExpression(
    ctx,
    ifExpression,
    condition,
    thenBranch,
    rawElse,
    expected,
  );
}

function analyzeIdentifier(
  _ctx: AnalysisContext,
  identifier: Parser.Identifier,
  type: Semantics.Type,
): Semantics.Identifier {
  return { ...identifier, type };
}

/**
 * For each of the callee's declared generic parameters: reports an unsolved
 * generic (`HEDGE-TYPE-006`) if inference never bound it, otherwise checks
 * its resolved type against every trait bound that parameter declares,
 * reporting an unsatisfied one as `HEDGE-TRAIT-002`. Witnesses are
 * accumulated locally and committed to `ctx.witnessTable` only once every
 * bound on this call resolved - `AnalysisResult.witnesses` documents that a
 * call with unresolved bounds carries no entry at all, so a partial write
 * (one bound's witness recorded before a later bound on the same call
 * fails) would violate that contract. Split out of `analyzeCall` to keep
 * that function itself under the complexity ceiling.
 */
function checkCallGenericBounds(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  calleeType: Semantics.FunctionType,
  bindings: GenericBindings,
): void {
  const witnesses: WitnessRef[] = [];
  let allBoundsSatisfied = true;
  for (const paramName of calleeType.genericParams) {
    const binding = bindingOrDefault(
      paramName,
      calleeType.genericParamDefaults,
      bindings,
      call.tokenId,
    );
    if (binding === undefined) {
      emitError(
        ctx,
        { kind: "SemCannotInferGenericParam", paramName },
        call.tokenId,
      );
      allBoundsSatisfied = false;
      continue;
    }
    if (binding.isErrorPlaceholder) continue;
    for (const traitRef of calleeType.genericParamBounds.get(paramName) ?? []) {
      // A bound's own type arguments (`T: Convert<U>`'s `U`) can themselves
      // name another of this call's generic parameters - resolve against
      // the completed bindings (`U -> i32`), not the literal declared
      // argument, or a valid `impl Convert<i32> for P` is never found.
      const resolvedTraitRef: Semantics.BoundTraitRef = {
        ...traitRef,
        typeArguments: traitRef.typeArguments.map((arg) =>
          substituteGenericType(arg, bindings),
        ),
      };
      const witness = resolveTraitBound(
        ctx,
        binding.type,
        resolvedTraitRef.name,
        resolvedTraitRef.typeArguments,
      );
      if (isSome(witness)) {
        witnesses.push(witness.value);
        continue;
      }
      allBoundsSatisfied = false;
      emitError(
        ctx,
        {
          kind: "SemTraitBoundNotSatisfied",
          typeName: describeType(binding.type),
          trait: describeTraitRef(resolvedTraitRef),
        },
        call.tokenId,
      );
    }
  }
  if (allBoundsSatisfied && witnesses.length > 0) {
    ctx.witnessTable.set(call.tokenId, witnesses);
  }
}

/** Whether `type` is fully concrete: no generic parameter, projection, or
 * `dyn Trait` anywhere inside it. A function-typed argument is conservatively
 * non-ground. */
// eslint-disable-next-line complexity -- Routing function over the full Type union
function isGroundType(type: Semantics.Type): boolean {
  switch (type.kind) {
    case "NamedType":
    case "Projection":
    case "DynType":
    case "FunctionType":
      return false;
    case "ReferenceType":
      return isGroundType(type.referent);
    case "ArrayType":
      return isGroundType(type.elementType);
    case "StructType":
    case "EnumType":
      return type.typeArguments.every(isGroundType);
    case "UnitType":
    case "PrimitiveBooleanType":
    case "PrimitiveStringType":
    case "PrimitiveCharType":
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveI64Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveU64Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
      return true;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** `describeType` drops which declaration a struct/enum name refers to, so
 * two same-named types from different scopes would share a key; this keeps
 * each nominal type's scoped name at every nesting depth. */
function nominalTypeIdentity(type: Semantics.Type): string {
  if (type.kind === "ReferenceType") {
    return `${type.mutable ? "&mut " : "&"}${nominalTypeIdentity(type.referent)}`;
  }
  if (type.kind === "ArrayType") {
    return `[${nominalTypeIdentity(type.elementType)};${String(type.length)}]`;
  }
  if (isNominalType(type)) {
    return type.typeArguments.length === 0
      ? type.name
      : `${type.name}<${type.typeArguments.map(nominalTypeIdentity).join(",")}>`;
  }
  return describeType(type);
}

function specializationTypeKey(
  typeArgs: readonly Semantics.Type[],
  identity: (type: Semantics.Type) => string,
): string {
  return typeArgs
    .map((type) => lengthPrefixedIdentifier(identity(type)))
    .join("_");
}

/** Whether `callee` is a bare name that resolves to a top-level binding
 * (frame 0). Only then does a call provably reach the declaration itself:
 * a local alias can be reassigned and a computed callee can have effects,
 * and rewriting either to the specialized copy would change behavior. */
function isTopLevelDeclarationCallee(
  ctx: AnalysisContext,
  callee: Parser.Expression,
): boolean {
  if (callee.kind !== "PathExpression" || callee.path.segments.length !== 1) {
    return false;
  }
  const [name] = callee.path.segments;
  if (name === undefined) return false;
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    if (ctx.frames[i]?.vars.has(name) === true) return i === 0;
  }
  return false;
}

/** Records a specialization for a call to a `#[monomorphize]` function when
 * every one of its generic parameters resolved to a ground type. */
function recordSpecialization(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  calleeType: Semantics.FunctionType,
  bindings: GenericBindings,
): void {
  const callTokenId = call.tokenId;
  if (
    !isSome(calleeType.monomorphizeDeclTokenId) ||
    calleeType.genericParams.length === 0 ||
    !isTopLevelDeclarationCallee(ctx, call.callee)
  ) {
    return;
  }
  const typeArgs: Semantics.Type[] = [];
  for (const paramName of calleeType.genericParams) {
    const binding = bindingOrDefault(
      paramName,
      calleeType.genericParamDefaults,
      bindings,
      callTokenId,
    );
    if (
      binding === undefined ||
      binding.isErrorPlaceholder ||
      !isGroundType(binding.type)
    ) {
      return;
    }
    typeArgs.push(binding.type);
  }
  ctx.specializationTable.set(callTokenId, {
    calleeTokenId: calleeType.monomorphizeDeclTokenId.value,
    typeKey: specializationTypeKey(typeArgs, nominalTypeIdentity),
    nameSuffix: specializationTypeKey(typeArgs, describeType),
  });
}

function analyzeCall(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  expectedType?: Semantics.Type,
): Semantics.CallExpression {
  const args = call.arguments.map((arg) => analyzeExpression(ctx, arg));
  // Must run before ordinary path analysis on `call.callee`, which would
  // otherwise emit "Cannot find name" for an unresolved single-segment name.
  const structConstruction = analyzeTupleStructCallConstruction(
    ctx,
    call,
    args,
    expectedType,
  );
  if (isSome(structConstruction)) {
    return {
      ...call,
      callee: structConstruction.value.callee,
      arguments: structConstruction.value.args,
      type: structConstruction.value.type,
    };
  }
  const associated = analyzeAssociatedCall(ctx, call, args);
  if (isSome(associated) && call.callee.kind === "PathExpression") {
    const associatedCallee = placeholderPathCallee(call.callee);
    return {
      ...call,
      callee: associatedCallee,
      arguments: [...associated.value.args],
      type: associated.value.type,
    };
  }
  // Must also run before ordinary path analysis on `call.callee`: for a
  // generic enum's unit variant, that analysis would otherwise report its
  // own "cannot infer" diagnostic (it has no turbofish/argument info to
  // seed from) before this construction's own turbofish-and-argument-aware
  // resolution gets a chance to run, double-reporting the same construction.
  const enumConstruction = analyzeEnumVariantCallConstruction(
    ctx,
    call,
    args,
    expectedType,
  );
  if (isSome(enumConstruction)) {
    return {
      ...call,
      callee: enumConstruction.value.callee,
      arguments: enumConstruction.value.args,
      type: enumConstruction.value.type,
    };
  }
  const callee = analyzeExpression(ctx, call.callee);
  const calleeType = getType(callee);
  if (calleeType.kind !== "FunctionType") {
    return {
      ...call,
      callee,
      arguments: args,
      type: { kind: "UnitType", tokenId: call.tokenId },
    };
  }
  if (calleeType.paramsArePlaceholder) {
    return {
      ...call,
      callee,
      arguments: [...args],
      type: calleeType.returnType,
    };
  }
  const turbofishBindings: GenericBindings = new Map();
  seedTurbofishBindings(
    ctx,
    call,
    calleeType.genericParams,
    calleeType.genericParamDefaults,
    turbofishBindings,
  );
  const expectedTypeConflicted =
    expectedType !== undefined &&
    seedExpectedReturnType(
      ctx,
      call.tokenId,
      calleeName(call),
      calleeType.returnType,
      expectedType,
      new Set(calleeType.genericParams),
      turbofishBindings,
    );
  const { args: checkedArgs, bindings } = checkPositionalCallArgs(
    ctx,
    call,
    { kindLabel: "function", name: calleeName(call) },
    calleeType.params.map((type) => ({ type })),
    args,
    calleeType.genericParams,
    turbofishBindings,
  );
  checkCallGenericBounds(ctx, call, calleeType, bindings);
  recordSpecialization(ctx, call, calleeType, bindings);
  // A conflict already reported by `seedExpectedReturnType` means the
  // enclosing `let`/return reconciliation would otherwise see a return type
  // that still disagrees with `expectedType` and double-report the same
  // problem - report the call's own type as `expectedType` itself instead,
  // so that reconciliation trivially agrees.
  const returnType = expectedTypeConflicted
    ? expectedType
    : getReturnType(calleeType, bindings);
  return {
    ...call,
    callee,
    arguments: checkedArgs,
    type: returnType,
  };
}

function getReturnType(
  calleeType: Semantics.FunctionType,
  bindings: GenericBindings,
): Semantics.Type {
  return calleeType.genericParams.length > 0
    ? substituteGenericType(calleeType.returnType, bindings)
    : calleeType.returnType;
}

/** The callee's source-level name for a diagnostic. */
function calleeName(call: Parser.CallExpression): string {
  if (call.callee.kind === "PathExpression") {
    return call.callee.path.segments.join("::");
  }
  return "this call";
}

/** A positional construction's own result type - `expectedType` itself when
 * `checkGenericPositionalConstruction` already reported a conflict against
 * it (matching `analyzeCall`'s identical handling, see
 * `expectedTypeConflicted`'s own doc comment), otherwise the declared type
 * substituted with the resolved type arguments. */
function constructionResultType(
  expectedTypeConflicted: boolean,
  expectedType: Semantics.Type | undefined,
  declaredType: Semantics.Type,
  typeArguments: readonly Semantics.Type[],
): Semantics.Type {
  if (expectedTypeConflicted && expectedType !== undefined) {
    return expectedType;
  }
  return withTypeArguments(declaredType, typeArguments);
}

/** The callee of a call that analysis resolved as a construction or
 * associated call rather than a function value: its path is kept for
 * lowering, and `UnitType` stands in for the type no function value has. */
function placeholderPathCallee(
  callee: Parser.PathExpression,
): Semantics.PathExpression {
  return {
    kind: "PathExpression",
    tokenId: callee.tokenId,
    path: callee.path,
    type: { kind: "UnitType", tokenId: callee.tokenId },
  };
}

/**
 * `Message::Move(1, 2)`-shaped construction calls. `none()` when
 * `call.callee` isn't a two-segment path naming a known enum + variant,
 * falling back to ordinary call analysis. Unlike the path resolver, this
 * one resolves regardless of the variant's body shape - only a call site
 * can validate arity, so a unit variant called with args or a struct
 * variant called with parens are both diagnosed here.
 */
function analyzeEnumVariantCallConstruction(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  args: readonly Semantics.Expression[],
  expectedType: Semantics.Type | undefined,
): Option<{
  readonly callee: Semantics.PathExpression;
  readonly type: Semantics.Type;
  readonly args: Semantics.Expression[];
}> {
  if (call.callee.kind !== "PathExpression") return none();
  const callee = placeholderPathCallee(call.callee);
  const { segments } = call.callee.path;
  if (segments.length !== 2) return none();
  const [enumName, variantName] = segments;
  if (enumName === undefined || variantName === undefined) return none();
  const enumDecl = lookupEnum(ctx, enumName);
  if (enumDecl === undefined) return none();
  const variant = enumDecl.variants.find((v) => v.name.text === variantName);
  // Already diagnosed by `analyzePath`'s analysis of `call.callee` in
  // `analyzeCall` - not repeated here, to avoid a duplicate cascade.
  if (variant === undefined) return none();

  if (!isSome(variant.body)) {
    if (args.length > 0) {
      emitError(
        ctx,
        {
          kind: "SemVariantTakesNoArguments",
          variant: variantName,
          count: args.length,
        },
        call.tokenId,
      );
      return some({ callee, type: enumDecl.type, args: [...args] });
    }
    const { typeArguments, expectedTypeConflicted } =
      checkGenericPositionalConstruction(
        ctx,
        call,
        { kindLabel: "variant", name: variantName },
        [],
        [],
        { params: enumDecl.generics, defaults: enumDecl.genericParamDefaults },
        { declaredType: enumDecl.type, expectedType },
      );
    return some({
      callee,
      type: constructionResultType(
        expectedTypeConflicted,
        expectedType,
        enumDecl.type,
        typeArguments,
      ),
      args: [...args],
    });
  }
  if (variant.body.value.kind !== "TupleFields") {
    emitError(
      ctx,
      { kind: "SemVariantHasNamedFields", variant: variantName },
      call.tokenId,
    );
    return some({ callee, type: enumDecl.type, args: [...args] });
  }
  const {
    args: checkedArgs,
    typeArguments,
    expectedTypeConflicted,
  } = checkGenericPositionalConstruction(
    ctx,
    call,
    { kindLabel: "variant", name: variantName },
    variant.body.value.fields,
    args,
    { params: enumDecl.generics, defaults: enumDecl.genericParamDefaults },
    { declaredType: enumDecl.type, expectedType },
  );
  return some({
    callee,
    type: constructionResultType(
      expectedTypeConflicted,
      expectedType,
      enumDecl.type,
      typeArguments,
    ),
    args: checkedArgs,
  });
}

/** A generic-parameter name's inferred concrete type, alongside the token
 * where that binding was first established - needed to point a later
 * conflict's `relatedSpans` back at it. */
interface GenericBinding {
  readonly type: Semantics.Type;
  readonly tokenId: number;
  /** True for a binding that stands in for an already-diagnosed failure
   * (`Self` outside a trait/impl, a structurally mismatched reference hop)
   * rather than a real resolved type - a later real binding replaces it
   * silently instead of conflicting against it, so one root-cause failure
   * doesn't cascade into a second, unrelated-looking diagnostic. */
  readonly isErrorPlaceholder?: boolean;
}

/** Bound as unification walks a call's arguments
 * (docs/adr/0012-unification-based-generic-call-inference.md). Internal
 * bookkeeping for this pass only - never joins `Semantics.Type` itself. */
type GenericBindings = Map<string, GenericBinding>;

/** Placeholder-binds every name in `names` not already in `bindings`, so a
 * downstream unsolved-variable check doesn't also fire for each one on top
 * of an arity error already reported for the whole call. Shared by
 * `checkPositionalCallArgs`'s argument-arity early-return and
 * `seedTurbofishBindings`'s turbofish-arity early-return - the two places a
 * call can fail before ever reaching the per-parameter binding loop. */
function placeholderBindUnbound(
  bindings: GenericBindings,
  names: Iterable<string>,
  tokenId: number,
): void {
  for (const name of names) {
    if (bindings.has(name)) continue;
    bindings.set(name, {
      type: { kind: "UnitType", tokenId },
      tokenId,
      isErrorPlaceholder: true,
    });
  }
}

/** `paramName`'s existing binding, or its declared default (substituted
 * against `bindings`, so a default referencing an earlier parameter
 * resolves to that parameter's own binding) when nothing else has bound it
 * yet - `undefined` only when neither exists. A resolved default is written
 * into `bindings` so a later parameter's own default can see it too, and so
 * the caller's return-type substitution sees it after this call returns. */
function bindingOrDefault(
  paramName: string,
  genericParamDefaults: ReadonlyMap<string, Semantics.Type>,
  bindings: GenericBindings,
  tokenId: number,
): GenericBinding | undefined {
  const existing = bindings.get(paramName);
  if (existing !== undefined) return existing;
  const defaultType = genericParamDefaults.get(paramName);
  if (defaultType === undefined) return undefined;
  const binding: GenericBinding = {
    type: substituteGenericType(defaultType, bindings),
    tokenId,
  };
  bindings.set(paramName, binding);
  return binding;
}

/** Unwraps the single reference or array-element hop `declaredType` carries,
 * or `undefined` if it carries neither - the two shapes, alongside a bare
 * `NamedType` itself, that generic-parameter resolution currently supports
 * one level into. Shared by every caller that needs to look past exactly
 * one such hop; none of them recurse further, since a compound position
 * combining more than one hop is never treated as generic. */
function singleHopNestedType(
  declaredType: Semantics.Type,
): Semantics.Type | undefined {
  if (declaredType.kind === "ReferenceType") return declaredType.referent;
  if (declaredType.kind === "ArrayType") return declaredType.elementType;
  return undefined;
}

/** The generic-parameter name at `declaredType`'s base position - a bare
 * generic-named `NamedType`, or one unwrapped past a single reference/array
 * hop - or `undefined` when that position isn't a generic parameter at all. */
function genericParamNameAt(
  declaredType: Semantics.Type,
  genericNames: ReadonlySet<string>,
): string | undefined {
  const base = singleHopNestedType(declaredType) ?? declaredType;
  if (base.kind !== "NamedType" || base.path.segments.length !== 1) {
    return undefined;
  }
  const name = base.path.segments[0];
  return name !== undefined && genericNames.has(name) ? name : undefined;
}

/** Whether `declaredType` is a generic-parameter position at all - a bare
 * generic-named `NamedType`, a single reference hop to one, or a single
 * fixed-size-array-element hop to one, the only shapes generic-parameter
 * resolution currently supports. Anything else, including a compound
 * position combining more than one hop, is never treated as generic here. */
function involvesGenericParam(
  declaredType: Semantics.Type,
  genericNames: ReadonlySet<string>,
): boolean {
  return genericParamNameAt(declaredType, genericNames) !== undefined;
}

/** Whether `declaredType` mentions one of `genericNames` anywhere at all,
 * including nested inside a `StructType`/`EnumType`'s own `typeArguments`
 * (`Box<T>`) - a strictly wider check than `involvesGenericParam`, which
 * only recognizes the shapes unification can actually bind `T` from. A
 * position this finds but `involvesGenericParam` doesn't carries no
 * inferable information (there is no unification through a struct/enum's
 * own type-argument list yet), so a caller finding this true where
 * `involvesGenericParam` is false should skip strict comparison rather than
 * either binding `T` or reporting a false mismatch against the still-open
 * parameter. */
// eslint-disable-next-line complexity -- Routing function over the full Type union
function mentionsGenericParamAnywhere(
  declaredType: Semantics.Type,
  genericNames: ReadonlySet<string>,
): boolean {
  switch (declaredType.kind) {
    case "NamedType":
      return (
        declaredType.path.segments.length === 1 &&
        genericNames.has(declaredType.path.segments[0] ?? "")
      );
    case "ReferenceType":
      return mentionsGenericParamAnywhere(declaredType.referent, genericNames);
    case "ArrayType":
      return mentionsGenericParamAnywhere(
        declaredType.elementType,
        genericNames,
      );
    case "StructType":
    case "EnumType":
      return declaredType.typeArguments.some((arg) =>
        mentionsGenericParamAnywhere(arg, genericNames),
      );
    case "FunctionType":
    case "UnitType":
    case "Projection":
    case "DynType":
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveI64Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveU64Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
      return false;
    default:
      return assertNever(
        declaredType,
        `Unexpected type: ${JSON.stringify(declaredType)}`,
      );
  }
}

/** Substitutes every generic-parameter-named `NamedType` position in `type`
 * for its bound concrete type, recursing through a single reference or
 * array-element hop, or through a `StructType`/`EnumType`'s own nominal
 * type arguments (`Wrapper<T>` -> `Wrapper<i32>` once `T` is bound) - the
 * shapes generic-parameter resolution currently supports. A `NamedType`
 * with no binding yet (or not a generic parameter at all) passes through
 * unchanged. */
function substituteGenericType(
  type: Semantics.Type,
  bindings: GenericBindings,
): Semantics.Type {
  if (type.kind === "NamedType") {
    const name = type.path.segments[0];
    const bound = name === undefined ? undefined : bindings.get(name);
    return bound?.type ?? type;
  }
  if (type.kind === "ReferenceType") {
    return {
      ...type,
      referent: substituteGenericType(type.referent, bindings),
    };
  }
  if (type.kind === "ArrayType") {
    return {
      ...type,
      elementType: substituteGenericType(type.elementType, bindings),
    };
  }
  if (type.kind === "StructType" || type.kind === "EnumType") {
    return {
      ...type,
      typeArguments: type.typeArguments.map((arg) =>
        substituteGenericType(arg, bindings),
      ),
    };
  }
  return type;
}

type UnifyOutcome =
  | { readonly kind: "Bound" }
  | {
      readonly kind: "Conflict";
      readonly previous: Semantics.Type;
      readonly previousTokenId: number;
    }
  | { readonly kind: "Mismatch" };

/** A single `relatedSpans` entry pointing at `tokenId`, or none if the
 * token can't be resolved or belongs to the prelude, whose synthetic offsets
 * mean nothing in the user's source - the shared shape a conflict diagnostic's
 * "inferred here" note takes at every `unifyGenericParam` call site. */
function relatedSpanAt(
  ctx: AnalysisContext,
  tokenId: number,
  label: RelatedLabelKind,
): readonly RelatedSpan[] {
  const token = ctx.tokens[tokenId];
  if (token === undefined || isPreludeToken(ctx.tokens, tokenId)) return [];
  return [{ span: token.span, label }];
}

/** Online Robinson-style unification of one declared type against one
 * argument's actual type, binding a not-yet-seen generic parameter name
 * into `bindings` (recorded at `tokenId`, so a later conflict can point
 * back at where the binding came from) or checking a subsequent occurrence
 * against its existing binding. Only called once `involvesGenericParam` has
 * already confirmed `declaredType` is a real generic-parameter position, so
 * a `NamedType` reached here is always in `genericNames`. */
/** `unifyGenericParam`'s own base case: `declaredPath` is a bare generic
 * parameter name itself, so `actualType` either establishes its first
 * binding or must agree with an existing one. */
function unifyBareGenericParam(
  declaredPath: Semantics.Path,
  actualType: Semantics.Type,
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): UnifyOutcome {
  const name = declaredPath.segments[0];
  assert(
    name !== undefined && genericNames.has(name),
    "unifyGenericParam called on a non-generic NamedType",
  );
  const existing = bindings.get(name);
  if (existing === undefined || existing.isErrorPlaceholder) {
    bindings.set(name, { type: actualType, tokenId });
    return { kind: "Bound" };
  }
  return typesEqual(existing.type, actualType)
    ? { kind: "Bound" }
    : {
        kind: "Conflict",
        previous: existing.type,
        previousTokenId: existing.tokenId,
      };
}

function unifyGenericParam(
  declaredType: Semantics.Type,
  actualType: Semantics.Type,
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): UnifyOutcome {
  if (declaredType.kind === "NamedType") {
    return unifyBareGenericParam(
      declaredType.path,
      actualType,
      tokenId,
      genericNames,
      bindings,
    );
  }
  if (
    declaredType.kind === "ReferenceType" &&
    actualType.kind === "ReferenceType" &&
    declaredType.mutable === actualType.mutable
  ) {
    return unifyGenericParam(
      declaredType.referent,
      actualType.referent,
      tokenId,
      genericNames,
      bindings,
    );
  }
  if (
    declaredType.kind === "ArrayType" &&
    actualType.kind === "ArrayType" &&
    declaredType.length === actualType.length
  ) {
    return unifyGenericParam(
      declaredType.elementType,
      actualType.elementType,
      tokenId,
      genericNames,
      bindings,
    );
  }
  if (
    isNominalType(declaredType) &&
    isNominalType(actualType) &&
    sameNominalIdentity(declaredType, actualType)
  ) {
    return unifyNominalTypeArguments(
      declaredType.typeArguments,
      actualType.typeArguments,
      tokenId,
      genericNames,
      bindings,
    );
  }
  bindMismatchedReferentPlaceholder(
    declaredType,
    tokenId,
    genericNames,
    bindings,
  );
  return { kind: "Mismatch" };
}

/** Whether two nominal types are the same declaration with the same
 * arity of type arguments - the shape `unifyGenericParam` needs before it
 * can unify their argument lists position by position. */
function sameNominalIdentity(
  a: Semantics.StructType | Semantics.EnumType,
  b: Semantics.StructType | Semantics.EnumType,
): boolean {
  return (
    a.kind === b.kind &&
    a.name === b.name &&
    a.typeArguments.length === b.typeArguments.length
  );
}

/** Unifies a nominal type's own type-argument list position by position -
 * a position that itself mentions a generic parameter recurses through
 * `unifyGenericParam` (binding it); a fully concrete position only needs a
 * plain equality check, never a binding attempt (`unifyGenericParam`
 * asserts its `NamedType` case is always a real generic parameter, which a
 * concrete position never is). Stops at the first non-`Bound` position,
 * matching `unifyGenericParam`'s own short-circuit shape. */
function unifyNominalTypeArguments(
  declaredArgs: readonly Semantics.Type[],
  actualArgs: readonly Semantics.Type[],
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): UnifyOutcome {
  for (let i = 0; i < declaredArgs.length; i++) {
    const declaredArg = declaredArgs[i];
    const actualArg = actualArgs[i];
    if (declaredArg === undefined || actualArg === undefined) continue;
    if (!involvesGenericParam(declaredArg, genericNames)) {
      if (!typesEqual(declaredArg, actualArg)) return { kind: "Mismatch" };
      continue;
    }
    const outcome = unifyGenericParam(
      declaredArg,
      actualArg,
      tokenId,
      genericNames,
      bindings,
    );
    if (outcome.kind !== "Bound") return outcome;
  }
  return { kind: "Bound" };
}

/** The declared shape itself doesn't match (wrong mutability, a mismatched
 * array length, or a differently-shaped actual type against a `&T`/`&mut T`/
 * `[T; N]` position), so the nested generic name is never actually reached
 * by `unifyGenericParam`'s own recursion. Bind it to an error-recovery
 * placeholder anyway (unless something valid already bound it - a real
 * prior occurrence should never be clobbered by a later structural
 * failure), so a downstream "cannot be inferred" check doesn't cascade a
 * second diagnostic on top of this one's own. */
function bindMismatchedReferentPlaceholder(
  declaredType: Semantics.Type,
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): void {
  const nested = singleHopNestedType(declaredType);
  if (nested?.kind !== "NamedType" || nested.path.segments.length !== 1) {
    return;
  }
  const name = nested.path.segments[0];
  if (name !== undefined && genericNames.has(name) && !bindings.has(name)) {
    bindings.set(name, {
      type: { kind: "UnitType", tokenId },
      tokenId,
      isErrorPlaceholder: true,
    });
  }
}

/** Placeholder-binds the generic parameter at `declaredType`'s own base
 * position (see `genericParamNameAt`) - covering the bare-name shape
 * `bindMismatchedReferentPlaceholder` can't (it only unwraps a nested
 * reference/array hop) - for an occurrence that supplies no real
 * unification information: a field entirely omitted from a construction, a
 * value carrying an already-diagnosed error-recovery type, or an argument
 * (positional or named-field) whose array literal has an ambiguous element.
 * So a downstream "cannot infer" check doesn't also fire on top of the
 * diagnostic already reported for the same root cause. */
function placeholderBindUnresolvedGenericParam(
  declaredType: Semantics.Type,
  tokenId: number,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): void {
  const name = genericParamNameAt(declaredType, genericNames);
  if (name !== undefined && !bindings.has(name)) {
    bindings.set(name, {
      type: { kind: "UnitType", tokenId },
      tokenId,
      isErrorPlaceholder: true,
    });
  }
}

/** Seeds `bindings` from a call's own turbofish type-argument list, if any -
 * these take priority over argument-driven inference, so they must run
 * before it (a later disagreement from an ordinary argument is then
 * reported as the conflict, blaming the argument). An empty list (`::<>`)
 * means zero explicit arguments were supplied, so it's treated exactly like
 * an absent turbofish - full inference, not an arity error. A non-empty
 * list shorter than the callee's declared generic-parameter count is
 * accepted when every omitted trailing parameter has a declared default
 * (positional turbofish args always fill from the front, so a shorter list
 * always omits a trailing run, never a middle one) - those trailing
 * parameters are left unbound here, for `checkCallGenericBounds` /
 * `checkGenericPositionalConstruction`'s own default fallback to resolve.
 * Any other length mismatch is rejected outright. */
function seedTurbofishBindings(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  genericParams: readonly string[],
  genericParamDefaults: ReadonlyMap<string, Semantics.Type>,
  bindings: GenericBindings,
): void {
  if (call.callee.kind !== "PathExpression") return;
  const typeArgs = call.callee.typeArguments;
  if (typeArgs.length === 0) return;
  const omittedTrailingParamsHaveDefaults =
    typeArgs.length < genericParams.length &&
    genericParams
      .slice(typeArgs.length)
      .every((name) => genericParamDefaults.has(name));
  if (
    typeArgs.length !== genericParams.length &&
    !omittedTrailingParamsHaveDefaults
  ) {
    emitError(
      ctx,
      {
        kind: "SemTurbofishArgCountMismatch",
        calleeName: calleeName(call),
        declared: genericParams.length,
        supplied: typeArgs.length,
      },
      call.tokenId,
    );
    placeholderBindUnbound(bindings, genericParams, call.tokenId);
    return;
  }
  genericParams.forEach((paramName, index) => {
    const argType = typeArgs[index];
    if (argType === undefined) return;
    bindings.set(paramName, {
      type: validateSlice1Type(ctx, argType, argType.tokenId),
      tokenId: argType.tokenId,
      // `Self` outside a trait/impl already reports its own diagnostic
      // (validateSlice1Type, above) and resolves to the UnitType
      // error-recovery placeholder - marked so a real argument later in
      // the same call isn't wrongly reported as conflicting with it.
      isErrorPlaceholder: isSelfType(argType),
    });
  });
}

/** `seedTurbofishBindings`'s twin for a construction with no
 * `Parser.CallExpression` to read `.callee.typeArguments` off of - the same
 * priority-over-field/expected-type-inference seeding, `::<>`-as-full-
 * inference, and partial-turbofish-with-defaults handling, for any other
 * node carrying its own bare `typeArguments` list: a `Foo::<T> { .. }` /
 * `Enum::Variant::<T> { .. }` struct literal, or a bare unit-variant path
 * (`Option::None::<T>`, parsed onto `Parser.PathExpression.typeArguments`). */
function seedTurbofishBindingsFromArgs(
  ctx: AnalysisContext,
  tokenId: number,
  typeArgs: readonly Parser.Type[],
  calleeNameText: string,
  generics: DeclGenerics,
  bindings: GenericBindings,
): void {
  if (typeArgs.length === 0) return;
  const omittedTrailingParamsHaveDefaults =
    typeArgs.length < generics.params.length &&
    generics.params
      .slice(typeArgs.length)
      .every((name) => generics.defaults.has(name));
  if (
    typeArgs.length !== generics.params.length &&
    !omittedTrailingParamsHaveDefaults
  ) {
    emitError(
      ctx,
      {
        kind: "SemTurbofishArgCountMismatch",
        calleeName: calleeNameText,
        declared: generics.params.length,
        supplied: typeArgs.length,
      },
      tokenId,
    );
    placeholderBindUnbound(bindings, generics.params, tokenId);
    return;
  }
  generics.params.forEach((paramName, index) => {
    const argType = typeArgs[index];
    if (argType === undefined) return;
    bindings.set(paramName, {
      type: validateSlice1Type(ctx, argType, argType.tokenId),
      tokenId: argType.tokenId,
      isErrorPlaceholder: isSelfType(argType),
    });
  });
}

/** `declaredType` (the struct/enum's own bare declaration type,
 * `typeArguments: []`) and the caller's own already-known `expectedType` (a
 * `let` annotation or enclosing return type, when known) - bundled to keep
 * `checkGenericPositionalConstruction` under the params-count cap. */
interface GenericConstructionContext {
  readonly declaredType: Semantics.Type;
  readonly expectedType: Semantics.Type | undefined;
}

/** Substitutes `declaredType`'s own generic parameters with abstract
 * per-param `NamedType`s, then seeds `bindings` by unifying that against
 * `expectedType` - `checkGenericPositionalConstruction`'s own
 * turbofish-then-expected-type step, factored out to keep that function's
 * branch count under the complexity cap. Takes a bare `tokenId`/
 * `calleeNameText` rather than a `Parser.CallExpression` so a construction
 * with no real call node (a bare unit-variant path, `Option::None`) can
 * reuse it too. Returns whether a conflict was already reported, the same
 * signal `seedExpectedReturnType` itself returns. */
function seedConstructionExpectedType(
  ctx: AnalysisContext,
  tokenId: number,
  calleeNameText: string,
  declaredType: Semantics.Type,
  expectedType: Semantics.Type,
  genericParams: readonly string[],
  bindings: GenericBindings,
): boolean {
  const abstractDeclaredType = withTypeArguments(
    declaredType,
    genericParams.map((name): Semantics.Type => ({
      kind: "NamedType",
      tokenId,
      path: { absolute: false, segments: [name] },
    })),
  );
  return seedExpectedReturnType(
    ctx,
    tokenId,
    calleeNameText,
    abstractDeclaredType,
    expectedType,
    new Set(genericParams),
    bindings,
  );
}

/** Seeds turbofish, then an outer expected type (post Layer A, a
 * constructed value's own type carries real type arguments, so this can
 * unify the same way `analyzeCall` seeds an ordinary function's own
 * declared return type), then argument-driven unification, then checks
 * every declared generic parameter got resolved. `context.declaredType`'s
 * abstract per-param `NamedType`s are substituted in here so it can be
 * unified against `context.expectedType` - the same "declared shape, still
 * abstract" role an ordinary function's own return type already plays.
 * Shared by `analyzeEnumVariantCallConstruction` and
 * `analyzeTupleStructCallConstruction`. */
function checkGenericPositionalConstruction(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  site: CallSiteDescription,
  params: readonly { readonly type: Semantics.Type }[],
  args: readonly Semantics.Expression[],
  generics: DeclGenerics,
  context: GenericConstructionContext,
): {
  readonly args: Semantics.Expression[];
  readonly typeArguments: readonly Semantics.Type[];
  /** `true` when `seedExpectedReturnType` already reported a conflict
   * between the constructed type and an outer expected type - the caller
   * reports the construction's own type as `expectedType` itself in that
   * case (matching `analyzeCall`'s identical handling), so the enclosing
   * `let`/return reconciliation doesn't double-report the same conflict. */
  readonly expectedTypeConflicted: boolean;
} {
  const { declaredType, expectedType } = context;
  const turbofishBindings: GenericBindings = new Map();
  seedTurbofishBindings(
    ctx,
    call,
    generics.params,
    generics.defaults,
    turbofishBindings,
  );
  const expectedTypeConflicted =
    expectedType !== undefined &&
    seedConstructionExpectedType(
      ctx,
      call.tokenId,
      calleeName(call),
      declaredType,
      expectedType,
      generics.params,
      turbofishBindings,
    );
  const { args: checkedArgs, bindings } = checkPositionalCallArgs(
    ctx,
    call,
    site,
    params,
    args,
    generics.params,
    turbofishBindings,
  );
  const typeArguments = resolveOrReportGenericTypeArguments(
    ctx,
    call.tokenId,
    generics,
    bindings,
  );
  return { args: checkedArgs, typeArguments, expectedTypeConflicted };
}

/** Resolves each declared generic parameter's final type argument from
 * `bindings`, falling back to its own default, or emits
 * `SemCannotInferGenericParam` and substitutes the error-recovery
 * `UnitType` placeholder for a parameter neither bound nor defaulted - so a
 * construction with no binding source at all for some parameter (no
 * argument, no turbofish, no outer expected type) is a real diagnostic
 * rather than a silently under-specified type. Shared by
 * `checkGenericPositionalConstruction` and `resolveUnitVariantPathType`
 * (the bare-path construction case, which has neither arguments nor
 * turbofish to seed from). */
function resolveOrReportGenericTypeArguments(
  ctx: AnalysisContext,
  tokenId: number,
  generics: DeclGenerics,
  bindings: GenericBindings,
): readonly Semantics.Type[] {
  return generics.params.map((paramName): Semantics.Type => {
    const binding = bindingOrDefault(
      paramName,
      generics.defaults,
      bindings,
      tokenId,
    );
    if (binding !== undefined) return binding.type;
    emitError(ctx, { kind: "SemCannotInferGenericParam", paramName }, tokenId);
    return { kind: "UnitType", tokenId };
  });
}

/** Seeds `bindings` from a calling context's already-known expected type - a
 * `let` binding's own annotation, or the enclosing function's declared
 * return type - unifying it against the callee's declared return type. Runs
 * after turbofish and before argument-driven inference, so a disagreement
 * against an ordinary argument is still blamed at the argument; a
 * disagreement against turbofish itself (no argument involved at all) is
 * blamed here, at the call's own site, since there is no argument span to
 * point at instead.
 *
 * Returns whether a conflict was reported, so the caller can substitute
 * `expectedType` directly as the call's own final type instead of the
 * ordinary bindings-substituted one - the conflict is already fully
 * reported here, so the enclosing `let`/return reconciliation seeing a
 * type that still disagrees with `expectedType` would only double-report
 * the same problem under a different, more confusing message. */
function seedExpectedReturnType(
  ctx: AnalysisContext,
  tokenId: number,
  calleeNameText: string,
  returnType: Semantics.Type,
  expectedType: Semantics.Type,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): boolean {
  if (!mentionsGenericParamAnywhere(returnType, genericNames)) return false;
  const outcome = unifyGenericParam(
    returnType,
    expectedType,
    tokenId,
    genericNames,
    bindings,
  );
  switch (outcome.kind) {
    case "Bound":
      return false;
    case "Conflict": {
      emitError(
        ctx,
        {
          kind: "SemCallReturnTypeMismatch",
          calleeName: calleeNameText,
          expected: describeType(substituteGenericType(returnType, bindings)),
          found: describeType(expectedType),
        },
        tokenId,
        relatedSpanAt(ctx, outcome.previousTokenId, {
          kind: "LabelInferredAsHere",
          typeName: describeType(outcome.previous),
        }),
      );
      return true;
    }
    case "Mismatch":
      // The declared return shape itself doesn't match the expected type
      // (e.g. `&T` against a non-reference annotation) - a structural
      // problem the existing post-hoc annotation/return-type check (run
      // separately by the caller) still catches, so no diagnostic needed
      // here beyond leaving the generic parameter unbound.
      return false;
    default:
      return assertNever(
        outcome,
        `Unexpected unify outcome: ${JSON.stringify(outcome)}`,
      );
  }
}

/** How a positional-argument check names its callee in a diagnostic - a
 * tuple-shaped construction (`Enum::Variant(...)`, a tuple struct's own
 * `Name(...)`) or an ordinary function call, distinguished only by
 * `kindLabel`'s wording. Bundled into one type (rather than two loose
 * parameters) so `checkPositionalCallArgs`/`checkGenericPositionalArg`
 * each stay under the parameter-count ceiling. */
interface CallSiteDescription {
  readonly kindLabel: "variant" | "struct" | "function";
  readonly name: string;
}

/** Arity, then per-argument type checking, for any call whose callee has a
 * known positional parameter list. `params` is anything carrying a
 * declared type per position, so a `TupleField[]` and a `FunctionType`'s
 * own `Type[]` both satisfy it. `genericParams` is the callee's own
 * declared type-parameter names (empty for a non-generic callee); a
 * position naming one of them unifies instead of a plain `typesEqual`
 * check. Returns the bindings unification produced alongside the checked
 * arguments, so a caller can substitute them into a return type.
 * `seedBindings`, when given, is unified into (e.g. a turbofish's
 * already-resolved argument list) rather than starting empty, so a later
 * argument that disagrees with a seed is reported as the conflict. */
function checkPositionalCallArgs(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  site: CallSiteDescription,
  params: readonly { readonly type: Semantics.Type }[],
  args: readonly Semantics.Expression[],
  genericParams: readonly string[],
  seedBindings?: GenericBindings,
): {
  readonly args: Semantics.Expression[];
  readonly bindings: GenericBindings;
} {
  const fields = params;
  const genericNames = new Set(genericParams);
  const bindings: GenericBindings =
    seedBindings ?? new Map<string, GenericBinding>();
  if (fields.length !== args.length) {
    emitError(
      ctx,
      {
        kind: "SemConstructorArgCountMismatch",
        calleeKind: site.kindLabel,
        name: site.name,
        expected: fields.length,
        count: args.length,
      },
      call.tokenId,
    );
    // Arity mismatch means the per-argument loop below never runs, so
    // nothing would otherwise bind a generic parameter that isn't already
    // seeded (turbofish, expected return type).
    placeholderBindUnbound(bindings, genericNames, call.tokenId);
    return { args: [...args], bindings };
  }
  const checkedArgs = args.map((arg, i) => {
    const field = fields[i];
    if (field === undefined) return arg;
    const argType = getType(arg);
    if (
      genericNames.size > 0 &&
      involvesGenericParam(field.type, genericNames) &&
      !(argType.kind === "UnitType" && isAmbiguousUnitExpr(arg))
    ) {
      return checkGenericPositionalArg(
        ctx,
        site,
        i,
        field.type,
        arg,
        genericNames,
        bindings,
      );
    }
    return reconcileOrdinaryPositionalArg(
      ctx,
      site,
      { index: i, declaredType: field.type, arg, rawArg: call.arguments[i] },
      genericNames,
      bindings,
    );
  });
  return { args: checkedArgs, bindings };
}

/** A positional argument's own site data - bundled to keep
 * `reconcileOrdinaryPositionalArg` under the params-count cap. `rawArg` is
 * the unanalyzed `Parser.Expression` at this position (for re-analysis under
 * a substituted expected type), separate from `arg`, its already-analyzed
 * `Semantics.Expression` form. */
interface PositionalArgSite {
  readonly index: number;
  readonly declaredType: Semantics.Type;
  readonly arg: Semantics.Expression;
  readonly rawArg: Parser.Expression | undefined;
}

/** The non-generic-unification path for a positional argument: substitute
 * any already-known bindings into the declared type, skip (contribute no
 * binding) if it's still genuinely abstract, else reconcile against it -
 * re-analyzing the raw argument first when doing so could change the
 * result (see the identical note on the named-field path). */
function reconcileOrdinaryPositionalArg(
  ctx: AnalysisContext,
  site: CallSiteDescription,
  argSite: PositionalArgSite,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): Semantics.Expression {
  const { index, declaredType, arg, rawArg } = argSite;
  const substitutedType =
    genericNames.size > 0
      ? substituteGenericType(declaredType, bindings)
      : declaredType;
  if (
    genericNames.size > 0 &&
    mentionsGenericParamAnywhere(substitutedType, genericNames)
  ) {
    return arg;
  }
  const isErrorRecoveryArg =
    getType(arg).kind === "UnitType" && isAmbiguousUnitExpr(arg);
  const recheckedArg =
    genericNames.size > 0 && rawArg !== undefined && !isErrorRecoveryArg
      ? checkExpression(ctx, rawArg, { kind: "HasType", type: substitutedType })
      : arg;
  const { expr, mismatch } = reconcileExpressionType(
    ctx,
    recheckedArg,
    substitutedType,
    arg.tokenId,
  );
  if (expr.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, expr, substitutedType);
  }
  if (mismatch) {
    emitError(
      ctx,
      {
        kind: "SemArgumentTypeMismatch",
        argIndex: index + 1,
        calleeKind: site.kindLabel,
        calleeName: site.name,
        expected: describeType(substitutedType),
        found: describeType(getType(expr)),
      },
      arg.tokenId,
    );
  }
  return expr;
}

/** An empty array literal (`[]`) against a `[T; 0]` position carries no
 * element to infer `T` from - `analyzeArrayExpression` gives it the same
 * ambiguous `elementType: UnitType` placeholder `reconcileExpressionType`
 * already special-cases for an ordinary (non-generic) declared array type.
 * Unifying it would either wrongly bind `T` to `()` (an unsound inference
 * nothing actually observed) or wrongly conflict against an already-bound
 * `T` (`()` disagreeing with whatever `T` really is) - so this argument
 * contributes no binding either way, substituting whatever is already known
 * into its own type and leaving `T` for the ordinary "cannot infer" check to
 * catch if nothing else ever binds it. */
function ambiguousEmptyArrayArg(
  declaredType: Semantics.Type,
  arg: Semantics.Expression,
  substituted: Semantics.Type,
): Semantics.Expression | undefined {
  if (
    arg.kind !== "ArrayExpression" ||
    arg.elements.length !== 0 ||
    declaredType.kind !== "ArrayType" ||
    declaredType.length !== 0
  ) {
    return undefined;
  }
  return { ...arg, type: substituted };
}

/** An array literal whose element (list-form: any element; repeat-form: the
 * repeated value) already failed its own analysis carries the `UnitType`
 * error-recovery placeholder as that element's type, not a genuine unit
 * value - see `isAmbiguousUnitExpr`. Unifying the array's own type against
 * `T` would wrongly bind `T` to `()`, or wrongly conflict against an
 * already-bound `T`, cascading a second diagnostic off the element's own
 * already-reported error - the same cascade `checkPositionalCallArgs`'s own
 * top-level gate already avoids for a bare ambiguous argument, generalized
 * to one nested inside an array. Returns `arg` unchanged (contributing no
 * binding) when detected, `undefined` otherwise. */
function arrayArgWithAmbiguousElement(
  ctx: AnalysisContext,
  arg: Semantics.Expression,
): Semantics.Expression | undefined {
  const isAmbiguous = (element: Semantics.Expression): boolean =>
    isErrorRecoveryUnitValue(ctx, element);
  if (arg.kind === "ArrayExpression" && arg.elements.some(isAmbiguous)) {
    return arg;
  }
  if (arg.kind === "ArrayRepeatExpression" && isAmbiguous(arg.value)) {
    return arg;
  }
  return undefined;
}

/** Tries each array-argument special case in turn - an ambiguous
 * (error-recovery) element, then an ambiguous empty array - returning the
 * first match's replacement `arg`, or `undefined` if neither applies.
 * Combined into one call so `checkGenericPositionalArg` only needs a single
 * early-return branch for both.
 *
 * The two cases bind differently, deliberately: an ambiguous element's own
 * error is already fully reported, so `T` gets an error-placeholder binding
 * here (`placeholderBindUnresolvedGenericParam`, which covers a bare-name
 * declared type too, unlike `bindMismatchedReferentPlaceholder`) to stop a
 * downstream "cannot infer" check from cascading a second, unrelated
 * diagnostic when this array is `T`'s only occurrence. An empty array
 * genuinely carries no information at all - it contributes no binding, so a
 * later occurrence can still legitimately supply one. */
function specialArrayArg(
  ctx: AnalysisContext,
  declaredType: Semantics.Type,
  arg: Semantics.Expression,
  substituted: Semantics.Type,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): Semantics.Expression | undefined {
  if (arrayArgWithAmbiguousElement(ctx, arg) !== undefined) {
    placeholderBindUnresolvedGenericParam(
      declaredType,
      arg.tokenId,
      genericNames,
      bindings,
    );
    return arg;
  }
  return ambiguousEmptyArrayArg(declaredType, arg, substituted);
}

/** The `ArrayExpression` (list-form) case of `coerceArrayLiteralArg` below:
 * each unsuffixed-integer element gets a chance to coerce against the
 * already-known element type. Returns `arg` unchanged when nothing was
 * actually coerced, so a still-unresolved parameter keeps seeding its
 * binding from the literal's own default type exactly as before. */
function coerceArrayExpressionArg(
  ctx: AnalysisContext,
  arg: Semantics.ArrayExpression,
  substituted: Semantics.ArrayType,
): Semantics.Expression {
  // A sibling that isn't an unsuffixed literal means `analyzeArrayExpression`
  // already anchored every element to a real, range-checked type - this
  // array's own type is already fully resolved. Coercing it again here
  // would either double-report that same range check, or worse, silently
  // paper over a genuine disagreement between the anchor's type and the
  // generic parameter's own resolved type instead of letting the ordinary
  // unification/conflict path below report the mismatch for real. An
  // all-unsuffixed array (no anchor) is untouched so far, so every element
  // still needs its first real coercion and range check here.
  if (arg.elements.some((element) => !isUnsuffixedLiteralExpr(element))) {
    return arg;
  }
  const elements = arg.elements.map((element) => {
    const coerced = coerceToIntegerType(element, substituted.elementType);
    checkCoercedLiteralRange(ctx, coerced);
    return coerced;
  });
  const changed = elements.some((element, i) => element !== arg.elements[i]);
  return changed
    ? {
        ...arg,
        elements,
        type: {
          kind: "ArrayType",
          elementType: substituted.elementType,
          length: elements.length,
        },
      }
    : arg;
}

/** The `ArrayRepeatExpression` (`[value; N]`) case of `coerceArrayLiteralArg`
 * below - the same coercion `coerceArrayExpressionArg` gives each list-form
 * element, applied to the single repeated value instead. */
function coerceArrayRepeatArg(
  ctx: AnalysisContext,
  arg: Semantics.ArrayRepeatExpression,
  substituted: Semantics.ArrayType,
): Semantics.Expression {
  if (!isUnsuffixedLiteralExpr(arg.value)) return arg;
  const value = coerceToIntegerType(arg.value, substituted.elementType);
  checkCoercedLiteralRange(ctx, value);
  return value === arg.value
    ? arg
    : {
        ...arg,
        value,
        type: {
          kind: "ArrayType",
          elementType: substituted.elementType,
          length: arg.count,
        },
      };
}

/** Mirrors `checkGenericPositionalArg`'s own scalar unsuffixed-literal
 * coercion, but for an array-typed argument (`[T; N]` position, list-form
 * or repeat-form): its own unsuffixed-integer content already defaulted to
 * `i32` during the argument's standalone analysis, before any generic
 * context was in view, so - unlike a bare scalar argument - it never gets a
 * second chance to coerce against an already-known concrete element type.
 * A non-array argument, or one whose declared position isn't an array,
 * passes through unchanged. */
function coerceArrayLiteralArg(
  ctx: AnalysisContext,
  arg: Semantics.Expression,
  substituted: Semantics.Type,
): Semantics.Expression {
  if (substituted.kind !== "ArrayType") return arg;
  if (arg.kind === "ArrayExpression") {
    return coerceArrayExpressionArg(ctx, arg, substituted);
  }
  if (arg.kind === "ArrayRepeatExpression") {
    return coerceArrayRepeatArg(ctx, arg, substituted);
  }
  return arg;
}

/** The generic-parameter-position branch of `checkPositionalCallArgs`'s
 * per-argument loop, split out to stay under the branch-count ceiling a
 * plain literal coercion plus range-check plus conflict-report combination
 * would otherwise push the loop body past. */
function checkGenericPositionalArg(
  ctx: AnalysisContext,
  site: CallSiteDescription,
  index: number,
  declaredType: Semantics.Type,
  arg: Semantics.Expression,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): Semantics.Expression {
  const substituted = substituteGenericType(declaredType, bindings);
  const specialArg = specialArrayArg(
    ctx,
    declaredType,
    arg,
    substituted,
    genericNames,
    bindings,
  );
  if (specialArg !== undefined) return specialArg;
  const arrayLiteralArg = coerceArrayLiteralArg(ctx, arg, substituted);
  // An unsuffixed literal has no fixed type of its own yet - coerce it
  // against whatever concrete type this generic parameter has already
  // resolved to (from an earlier argument, turbofish, or an expected return
  // type) before unifying, the same coercion `reconcileExpressionType`
  // applies for an ordinary (non-generic) declared type. A parameter not
  // yet bound to anything concrete leaves `coercedArg` untouched, so the
  // literal's own default type still seeds the binding.
  const coercedArg = isUnsuffixedLiteralExpr(arrayLiteralArg)
    ? coerceToIntegerType(arrayLiteralArg, substituted)
    : arrayLiteralArg;
  const coercedArgType = getType(coercedArg);
  const outcome = unifyGenericParam(
    declaredType,
    coercedArgType,
    coercedArg.tokenId,
    genericNames,
    bindings,
  );
  if (coercedArg.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, coercedArg, coercedArgType);
  } else if (
    coercedArg.kind === "UnaryExpression" &&
    coercedArg.operator === "Neg" &&
    coercedArg.operand.kind === "IntLiteral" &&
    !isSome(coercedArg.operand.suffix)
  ) {
    const rangeError = checkNegLiteralRange(coercedArg.operand, coercedArgType);
    if (isSome(rangeError)) {
      emitError(ctx, rangeError.value, coercedArg.tokenId);
    }
  }
  switch (outcome.kind) {
    case "Bound":
      break;
    case "Conflict": {
      // `substituted` is rendered here at the same depth as `declaredType`
      // itself (e.g. `&i32`, not the unwrapped `i32` a reference-hop binding
      // stores) so it's directly comparable to `found`, which is the
      // argument's own whole type. Reusing it (rather than substituting
      // again) is sound here specifically because `bindings` is never
      // mutated on the `Conflict` path `unifyGenericParam` just returned.
      emitError(
        ctx,
        {
          kind: "SemArgumentTypeMismatchConflict",
          argIndex: index + 1,
          calleeKind: site.kindLabel,
          calleeName: site.name,
          expected: describeType(substituted),
          found: describeType(coercedArgType),
        },
        coercedArg.tokenId,
        relatedSpanAt(ctx, outcome.previousTokenId, {
          kind: "LabelInferredAsHere",
          typeName: describeType(outcome.previous),
        }),
      );
      break;
    }
    case "Mismatch":
      // The declared shape itself doesn't match (e.g. `&T` against a
      // non-reference argument, or against a `&mut` when `&` is declared) -
      // a structural problem unrelated to what T resolves to, so `declaredType`
      // is rendered as-is (`&T`), not substituted - there is no concrete
      // type to substitute in, only the error-recovery placeholder
      // `unifyGenericParam` just bound to suppress a downstream cascade.
      emitError(
        ctx,
        {
          kind: "SemArgumentTypeMismatch",
          argIndex: index + 1,
          calleeKind: site.kindLabel,
          calleeName: site.name,
          expected: describeType(declaredType),
          found: describeType(coercedArgType),
        },
        coercedArg.tokenId,
      );
      break;
    default:
      assertNever(
        outcome,
        `Unexpected unify outcome: ${JSON.stringify(outcome)}`,
      );
  }
  return coercedArg;
}

/**
 * `checkGenericPositionalArg`'s named-field twin: the same unification,
 * coercion, and diagnostic shape, keyed by field name (`SemStructFieldTypeMismatch`/
 * `SemStructFieldTypeMismatchConflict`) instead of argument index. No
 * turbofish/expected-type seeding applies here - struct-literal syntax has
 * no `Path Generics?` tail to carry a turbofish, and `StructType`/`EnumType`
 * carry no argument-list identity to seed an expected type against (see
 * `checkGenericPositionalConstruction`'s own doc comment).
 */
function checkGenericNamedField(
  ctx: AnalysisContext,
  fieldName: string,
  declaredType: Semantics.Type,
  value: Semantics.Expression,
  genericNames: ReadonlySet<string>,
  bindings: GenericBindings,
): Semantics.Expression {
  const substituted = substituteGenericType(declaredType, bindings);
  const specialArg = specialArrayArg(
    ctx,
    declaredType,
    value,
    substituted,
    genericNames,
    bindings,
  );
  if (specialArg !== undefined) return specialArg;
  const arrayLiteralArg = coerceArrayLiteralArg(ctx, value, substituted);
  const coercedValue = isUnsuffixedLiteralExpr(arrayLiteralArg)
    ? coerceToIntegerType(arrayLiteralArg, substituted)
    : arrayLiteralArg;
  const coercedValueType = getType(coercedValue);
  const outcome = unifyGenericParam(
    declaredType,
    coercedValueType,
    coercedValue.tokenId,
    genericNames,
    bindings,
  );
  if (coercedValue.kind === "IntLiteral") {
    checkPosLiteralRange(ctx, coercedValue, coercedValueType);
  } else if (
    coercedValue.kind === "UnaryExpression" &&
    coercedValue.operator === "Neg" &&
    coercedValue.operand.kind === "IntLiteral" &&
    !isSome(coercedValue.operand.suffix)
  ) {
    const rangeError = checkNegLiteralRange(
      coercedValue.operand,
      coercedValueType,
    );
    if (isSome(rangeError)) {
      emitError(ctx, rangeError.value, coercedValue.tokenId);
    }
  }
  switch (outcome.kind) {
    case "Bound":
      break;
    case "Conflict":
      emitError(
        ctx,
        {
          kind: "SemStructFieldTypeMismatchConflict",
          field: fieldName,
          expected: describeType(substituted),
          found: describeType(coercedValueType),
        },
        coercedValue.tokenId,
        relatedSpanAt(ctx, outcome.previousTokenId, {
          kind: "LabelInferredAsHere",
          typeName: describeType(outcome.previous),
        }),
      );
      break;
    case "Mismatch":
      emitError(
        ctx,
        {
          kind: "SemStructFieldTypeMismatch",
          field: fieldName,
          expected: describeType(declaredType),
          found: describeType(coercedValueType),
        },
        coercedValue.tokenId,
      );
      break;
    default:
      assertNever(
        outcome,
        `Unexpected unify outcome: ${JSON.stringify(outcome)}`,
      );
  }
  return coercedValue;
}

/**
 * `Pair(3, 4)`-shaped construction for a plain tuple struct - the struct
 * counterpart to `analyzeEnumVariantCallConstruction`. `none()` when the
 * callee isn't a known tuple struct's name, or a function of that name
 * already resolves (`analyze()`'s own pass rejects that collision itself).
 */
function analyzeTupleStructCallConstruction(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  args: readonly Semantics.Expression[],
  expectedType: Semantics.Type | undefined,
): Option<{
  readonly callee: Semantics.PathExpression;
  readonly type: Semantics.Type;
  readonly args: Semantics.Expression[];
}> {
  if (call.callee.kind !== "PathExpression") return none();
  const { segments } = call.callee.path;
  if (segments.length !== 1) return none();
  const [rawStructName] = segments;
  if (rawStructName === undefined) return none();
  const structName = resolveSelfAwareName(ctx, rawStructName) ?? rawStructName;
  if (isSome(resolve(ctx, structName))) return none();
  const structDecl = lookupStruct(ctx, structName);
  if (structDecl === undefined) return none();
  const callee: Semantics.PathExpression = {
    ...call.callee,
    type: structDecl.type,
  };
  // Claim the call rather than falling through to `none()`, which would
  // otherwise surface a misleading "Cannot find name" for a real struct.
  if (structDecl.body.kind === "NamedFields") {
    emitError(
      ctx,
      { kind: "SemStructHasNamedFields", structName },
      call.tokenId,
    );
    return some({ callee, type: structDecl.type, args: [...args] });
  }
  if (structDecl.body.kind === "Unit") {
    // Unlike a unit enum variant, a unit struct has no construction syntax
    // yet at all - reject unconditionally rather than accepting `()`.
    emitError(
      ctx,
      { kind: "SemUnitStructCannotUseParens", structName },
      call.tokenId,
    );
    return some({ callee, type: structDecl.type, args: [...args] });
  }
  const {
    args: checkedArgs,
    typeArguments,
    expectedTypeConflicted,
  } = checkGenericPositionalConstruction(
    ctx,
    call,
    { kindLabel: "struct", name: structName },
    structDecl.body.fields,
    args,
    {
      params: structDecl.generics,
      defaults: structDecl.genericParamDefaults,
    },
    { declaredType: structDecl.type, expectedType },
  );
  const type = constructionResultType(
    expectedTypeConflicted,
    expectedType,
    structDecl.type,
    typeArguments,
  );
  recordDropWitnesses(ctx, call.tokenId, type);
  return some({ callee, type, args: checkedArgs });
}

/** A generic enum's unit-variant type for a bare path reference
 * (`Option::None`, no call syntax) - the path-expression counterpart to
 * `checkGenericPositionalConstruction`'s own unit-variant handling, minus
 * positional-argument seeding (a bare variant path has none). An explicit
 * turbofish (`Option::None::<i32>`) takes priority over `expectedType`,
 * matching call-syntax construction's own precedence - a disagreement
 * between the two is then reported against the turbofish, not silently
 * resolved by whichever ran last. Falls back to
 * `resolveOrReportGenericTypeArguments`'s own "cannot infer" diagnostic
 * when neither resolves a parameter. A non-generic enum returns its
 * declared type unchanged, skipping all of this. */
function resolveUnitVariantPathType(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  enumDecl: Semantics.EnumDecl,
  expectedType: Semantics.Type | undefined,
): Semantics.Type {
  if (enumDecl.generics.length === 0) return enumDecl.type;
  const calleeNameText = path.path.segments.join("::");
  const generics: DeclGenerics = {
    params: enumDecl.generics,
    defaults: enumDecl.genericParamDefaults,
  };
  const bindings: GenericBindings = new Map();
  seedTurbofishBindingsFromArgs(
    ctx,
    path.tokenId,
    path.typeArguments,
    calleeNameText,
    generics,
    bindings,
  );
  const expectedTypeConflicted =
    expectedType !== undefined &&
    seedConstructionExpectedType(
      ctx,
      path.tokenId,
      calleeNameText,
      enumDecl.type,
      expectedType,
      enumDecl.generics,
      bindings,
    );
  const typeArguments = resolveOrReportGenericTypeArguments(
    ctx,
    path.tokenId,
    generics,
    bindings,
  );
  return constructionResultType(
    expectedTypeConflicted,
    expectedType,
    enumDecl.type,
    typeArguments,
  );
}

/**
 * `Enum::Variant`-shaped construction paths - the construction-side
 * counterpart to the pattern-position resolvers above, name-driven off the
 * path's segments rather than type-driven off a scrutinee. `none()` when
 * `segments[0]` isn't a known enum, falling through to the generic
 * multi-segment-path placeholder.
 *
 * Only resolves a bare unit-variant reference (`Message::Quit`) -
 * `analyzeCall`/`analyzeStructExpression` handle the call/struct-literal
 * forms themselves, since only they know the syntactic context. A bare
 * tuple/struct variant reference (`let x = Message::Move;`) still falls to
 * `none()` - real constructor-function-value semantics are out of scope.
 * `expectedType` seeds a generic enum's otherwise-unresolvable type
 * arguments - see `resolveUnitVariantPathType`.
 */
function analyzeEnumVariantPathConstruction(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  segments: readonly string[],
  expectedType: Semantics.Type | undefined,
): Option<Semantics.PathExpression> {
  const [enumName, variantName] = segments;
  if (enumName === undefined || variantName === undefined) return none();
  // A `Self`-headed path in a trait body is an associated-item reference
  // against an abstract `Self`, not an enum variant - don't claim it with a
  // misleading "cannot find enum `Self`".
  if (enumName === "Self") return none();
  const enumDecl = lookupEnum(ctx, enumName);
  if (enumDecl === undefined) {
    emitError(ctx, { kind: "SemCannotFindEnum", name: enumName }, path.tokenId);
    return some({ ...path, type: UNIT });
  }
  const variant = enumDecl.variants.find((v) => v.name.text === variantName);
  if (variant === undefined) {
    emitError(
      ctx,
      { kind: "SemNoVariantOnEnum", variant: variantName, enumName },
      path.tokenId,
    );
    return some({ ...path, type: enumDecl.type });
  }
  if (isSome(variant.body)) return none();
  return some({
    ...path,
    type: resolveUnitVariantPathType(ctx, path, enumDecl, expectedType),
  });
}

function analyzePath(
  ctx: AnalysisContext,
  path: Parser.PathExpression,
  expectedType?: Semantics.Type,
): Semantics.PathExpression {
  const { segments } = path.path;
  if (segments.length === 2) {
    const associated = analyzeAssociatedItemPath(ctx, path, segments);
    if (isSome(associated)) return associated.value;
    const construction = analyzeEnumVariantPathConstruction(
      ctx,
      path,
      segments,
      expectedType,
    );
    if (isSome(construction)) return construction.value;
  }
  // Multi-segment paths (modules, associated items) are a later slice.
  if (segments.length !== 1) {
    return { ...path, type: { kind: "UnitType", tokenId: path.tokenId } };
  }
  const name = segments[0];
  if (name === undefined) {
    return { ...path, type: { kind: "UnitType", tokenId: path.tokenId } };
  }
  const resolvedType = resolve(ctx, name);
  if (isSome(resolvedType)) {
    if (isOutsideEnclosingMethod(ctx, name)) {
      emitError(
        ctx,
        { kind: "SemMethodUsesEnclosingLocal", name },
        path.tokenId,
      );
    }
    return { ...path, type: resolvedType.value.type };
  }
  // Post-parser-gate, a bare `self` can only appear inside a trait/impl method
  // body; unbound there means the method has no receiver.
  const unresolvedKind: DiagnosticKind =
    name === "self"
      ? { kind: "SemSelfWithoutReceiver" }
      : { kind: "SemCannotFindName", name };
  emitError(ctx, unresolvedKind, path.tokenId);
  return { ...path, type: { kind: "UnitType", tokenId: path.tokenId } };
}

/**
 * Run semantic analysis (name resolution and type inference) over a parsed program.
 *
 * Slice-1 scope: a builtin prelude, then per-function and per-block scopes;
 * `let` binds into the current scope after its initializer is analyzed.
 */
export function analyze(
  program: Parser.Program,
  tokens: readonly Token[],
): AnalysisResult {
  const rootFrame = newScopeFrame();
  for (const [name, scopedVariable] of BUILTIN_SCOPE) {
    rootFrame.vars.set(name, scopedVariable);
  }
  const ctx: AnalysisContext = {
    frames: [rootFrame],
    diagnostics: [],
    tokens,
    constResolving: new Set(),
    genericParamStack: [],
    genericParamBoundStack: [],
    implRegistry: [],
    pendingBlanketOverlaps: [],
    traitRegistry: new Map(),
    methodIndex: new Map(),
    assocConstIndex: new Map(),
    witnessTable: new Map(),
    specializationTable: new Map(),
    methodTargetTable: new Map(),
    implMethodTargetTable: new Map(),
    witnessParamTable: new Map(),
    extraWitnessRefs: [],
    unsizeCoercionTable: new Map(),
    dropImplTable: new Map(),
    downcastTagFieldTable: new Map(),
    methodCallWitnessTable: new Map(),
    dropWitnessTable: new Map(),
    dropBoundsUnsatisfiedTable: new Set(),
    selfContextStack: [],
  };
  // Before functions, so a signature can name any declared type. The bodies
  // wait for the trait registry: a field or variant typed `dyn Trait` reads
  // the trait's object-safety from it.
  registerTypeNames(ctx, program.items);
  const allItems = collectAllItems(program.items, 0);
  registerTraits(ctx, allItems);
  registerTypeBodies(ctx, program.items);
  refreshTraitTypes(ctx, allItems);
  registerImpls(ctx, allItems);
  buildMethodIndex(ctx, allItems);
  const topLevelFunctionNames = new Set<string>();
  for (const item of program.items) {
    if (item.kind !== "Function" && item.kind !== "FunctionSignature") {
      continue;
    }
    const signature = item.kind === "Function" ? item.signature : item;
    if (topLevelFunctionNames.has(signature.name.text)) {
      emitError(
        ctx,
        {
          kind: "SemDefinedMoreThanOnce",
          itemKind: "function",
          name: signature.name.text,
        },
        signature.name.tokenId,
      );
    } else {
      topLevelFunctionNames.add(signature.name.text);
      bind(ctx, signature.name.text, {
        type: fnSignatureType(ctx, signature),
        mutable: false,
      });
    }
  }
  // A tuple struct's name shares the value namespace with functions -
  // checked after both loops above, so declaration order doesn't matter.
  for (const structDecl of currentFrame(ctx).types.values()) {
    if (
      structDecl.body.kind === "TupleFields" &&
      topLevelFunctionNames.has(structDecl.name.text)
    ) {
      emitError(
        ctx,
        {
          kind: "SemFunctionTupleStructNamespaceClash",
          name: structDecl.name.text,
        },
        structDecl.name.tokenId,
      );
    }
  }
  registerConstsAndStatics(ctx, program.items);
  const attributes = program.attributes.map((attr) =>
    analyzeAttribute(ctx, attr),
  );
  const items = program.items.map((item) => analyzeItem(ctx, item));
  return {
    diagnostics: ctx.diagnostics,
    program: { ...program, attributes, items },
    witnesses: ctx.witnessTable,
    specializations: ctx.specializationTable,
    methodTargets: ctx.methodTargetTable,
    implMethodTargets: ctx.implMethodTargetTable,
    witnessParams: ctx.witnessParamTable,
    extraWitnesses: ctx.extraWitnessRefs,
    unsizeCoercions: ctx.unsizeCoercionTable,
    dropImpls: ctx.dropImplTable,
    downcastTagFields: ctx.downcastTagFieldTable,
    methodCallWitnesses: ctx.methodCallWitnessTable,
    dropWitnesses: ctx.dropWitnessTable,
    dropBoundsUnsatisfied: ctx.dropBoundsUnsatisfiedTable,
    dropImplApplies: (type) => dropImplApplies(ctx, type),
  };
}
