import type { FactTables, TargetArgSlot } from "./facts.js";
import type { Option } from "../option.js";
import type { Token } from "../lexer/token.js";
import type { Diagnostic } from "../diagnostics/index.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/**
 * Everything one lexical scope owns, in a single object so a scope is pushed
 * and popped as one unit. Frame *indices* are compared across these maps
 * (`scopeFrameIndexOf` against `findConstFrameIndex`,
 * `resolvedNameIsStatic`), so they must stay aligned; separate per-kind
 * stacks made that a convention rather than a guarantee.
 */
export interface ScopeFrame {
  readonly vars: Map<string, ScopedVariable>;
  readonly constDecls: Map<string, Parser.ConstDecl>;
  readonly staticTypes: Map<string, Semantics.Type>;
  readonly types: Map<string, Semantics.StructDecl>;
  readonly enums: Map<string, Semantics.EnumDecl>;
  /** Trait name -> its declaration's name tokenId, so a reference resolves
   * to the lexically-visible declaration and `traitRegistry` (keyed by
   * `scopedTypeName`) is looked up by identity, not bare name. */
  readonly traits: Map<string, number>;
  /** Where a function body starts. Neither a `fn` nor a method can use a
   * local declared outside it, and a method, emitted at module scope, cannot
   * reach a local `fn` there either. */
  readonly kind: "block" | "fn" | "method";
  /** Stands in for a block the analyzer has not walked yet, so it holds none
   * of the bindings that could shadow a const. */
  readonly provisional: boolean;
}

/** Who may name a declaration: its written visibility and where it sits. */
export interface Declaration {
  readonly visibility: Option<Parser.Visibility>;
  readonly module: readonly string[];
}

/** What a module records of each named item it declares, for other modules. */
export interface ModuleItem {
  readonly kind: "Function" | "Const" | "Static" | "Other";
  readonly declared: Declaration;
}

/** Where a method or associated const comes from. A trait's is visible
 * wherever the trait is; an inherent one has a visibility of its own. */
export type MemberOrigin =
  | { readonly kind: "trait"; readonly traitId: string }
  | { readonly kind: "inherent"; readonly declared: Declaration };

export interface AssociatedConst {
  readonly type: Semantics.Type;
  readonly origin: MemberOrigin;
}

/** What is entered to look up or declare a name in one module. */
export interface ModuleContext {
  /** The module's top scope. */
  readonly frame: ScopeFrame;
  readonly path: readonly string[];
  readonly methodIndex: AnalysisContext["methodIndex"];
  readonly assocConstIndex: AnalysisContext["assocConstIndex"];
  readonly implRegistry: AnalysisContext["implRegistry"];
  readonly pendingBlanketOverlaps: AnalysisContext["pendingBlanketOverlaps"];
  readonly facts: AnalysisContext["facts"];
  readonly diagnostics: Diagnostic[];
}

/** What one module of the package offers a path from another. */
export interface ModuleExports {
  readonly scope: ModuleContext;
  readonly items: ReadonlyMap<string, ModuleItem>;
}

/**
 * Mutable analysis context threaded explicitly through every pass function.
 * Maps onto `struct AnalysisContext { scopes: ..., diagnostics: ... }` in Hedge.
 */
export interface AnalysisContext {
  /** Every module of the package, by its path joined with `::`. */
  readonly modules: Map<string, ModuleExports>;
  /** The path of the module being analyzed; the root's is empty. */
  modulePath: readonly string[];
  /** Innermost scope last. Frame 0 is the top-level program. */
  readonly frames: ScopeFrame[];
  /** The `let`s written with neither a value nor a type, by the `tokenId` of
   * the name, each with the type its first assignment gave it. */
  readonly untypedLets: Map<number, Option<Semantics.Type>>;
  /** The frames holding the bindings of each arm whose guard is being read. */
  readonly guardFrames: ScopeFrame[];
  /** Where the module being analyzed collects its errors. */
  diagnostics: Diagnostic[];
  /** The name `tokenId` of the function being analyzed, so that an error can
   * be attributed to it. */
  currentFunction: Option<number>;
  readonly tokens: readonly Token[];
  /** The consts whose initializers are being folded, to detect a cycle. */
  readonly constResolving: Set<Parser.ConstDecl>;
  /** Each written array length that is not a literal, folded in the scope it
   * was written in. */
  readonly foldedLengths: Map<Parser.Expression, number>;
  /** Consts folded ahead of their block, for the length of one outermost
   * fold, so that a chain of them is not folded once per reference. */
  readonly provisionalConsts: Map<Parser.ConstDecl, ConstEntry>;
  /** Each folded const, by its declaration: a signature indexed ahead of its
   * block reads the same const through another frame, and it must be folded,
   * and reported, once. */
  readonly constEntries: Map<Parser.ConstDecl, ConstEntry>;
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
  implRegistry: RegisteredImpl[];
  /** Structural overlaps between a bounded blanket impl and a concrete one,
   * decided only once every module's impls are registered. */
  pendingBlanketOverlaps: PendingBlanketOverlap[];
  /** Every trait's own supertraits and required methods, keyed by trait
   * name - flat and program-wide for the same reason `implRegistry` is:
   * these are facts about the trait itself, not about where it happens to
   * be declared. */
  readonly traitRegistry: Map<string, RegisteredTrait>;
  /** Every analyzed struct by its type's identity. A value can outlive the
   * scope that declares its type. */
  readonly structDecls: Map<string, Semantics.StructDecl>;
  /** Every method callable on a concrete struct/enum type, keyed by that
   * type's `typeIdentity` - inherent-impl methods and trait-impl methods
   * together, resolved eagerly (a call site can precede the impl in source).
   * A `dyn Trait` or bounded-generic receiver resolves against
   * `traitRegistry` instead. */
  methodIndex: Map<string, readonly IndexedMethod[]>;
  /** Each concrete type's associated constants (`impl T { const N: U = ...; }`),
   * keyed by `typeIdentity` then constant name, holding the declared type. */
  assocConstIndex: Map<string, Map<string, AssociatedConst>>;
  facts: FactTables;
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
export type SelfContext =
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
export interface SelfArgMethod {
  readonly methodName: string;
  readonly declaringTrait: string;
}

/** One registered trait's own supertrait and required-method names, for
 * checking an impl of it against both, plus its own directly declared
 * associated-type names for projection resolution. */
export interface RegisteredTrait {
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

/** Two structurally overlapping impls of one trait, one blanket and one
 * concrete, whose conflict depends on the blanket's bounds. */
interface PendingBlanketOverlap {
  readonly incoming: RegisteredImpl;
  readonly existing: RegisteredImpl;
}

/** One registered trait impl, extracted just far enough for coherence and
 * bound checking. */
export interface RegisteredImpl {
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
  /** For a blanket impl of another module, the types a method call may use it
   * on: that module's own. A bound holds for any type. */
  readonly methodReceivers: Option<ReadonlySet<string>>;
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

/** Extracts the trait names from a list of `TraitBound`s - a
 * `LifetimeTraitBound` (`T: 'a`) contributes nothing, since it names no
 * trait. Shared by inline (`T: Draw`) and `where`-clause (`where T: Draw`)
 * bound lists alike. */
export interface ParsedBoundTraitRef {
  readonly name: string;
  readonly typeArguments: readonly Parser.Type[];
}

export interface ConstEntry {
  readonly declaredType: Semantics.Type;
  readonly value: Option<Semantics.ConstValue>;
}

export interface ScopedVariable {
  readonly type: Semantics.Type;
  readonly mutable: boolean;
  /** The declaring identifier's `tokenId`, which is what names a local
   * binding after analysis. `none()` for a name that is not a local. */
  readonly declaration: Option<number>;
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
export interface StructuralScope {
  readonly structs: ReadonlyMap<string, number>;
  readonly enums: ReadonlyMap<string, number>;
  readonly traits: ReadonlyMap<string, number>;
  /** The consts of each enclosing block, outermost first. A const can be an
   * array length in the signature of an impl beside it. */
  readonly consts: readonly ReadonlyMap<string, Parser.ConstDecl>[];
  /** Every struct and enum above, by its name's tokenId. */
  readonly declarations: ReadonlyMap<
    number,
    Parser.StructDecl | Parser.EnumDecl
  >;
}

/** One item found anywhere in the program by `collectAllItems`, alongside
 * how deeply nested it is (0 = a top-level program item) and the
 * `StructuralScope` visible at that exact point. Impl/trait registration
 * needs every declaration regardless of nesting - a value can flow out of
 * the scope it was constructed in and still need its trait impl resolved
 * far from where either was declared. */
export interface DepthedItem {
  readonly item: Parser.Item | Parser.Statement;
  readonly depth: number;
  readonly scope: StructuralScope;
}

export type PatternBindingMode = "owned" | "shared" | "mut";

/** One method callable on a receiver type, from an inherent impl
 * (`origin.kind === "inherent"`) or via a trait the type implements. */
export interface IndexedMethod {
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
  readonly origin: MemberOrigin;
}

/** One step deeper into the impl's own target shape, on the way to an
 * impl-level generic parameter's own position - `Arg` indexes a
 * `NamedType`'s own nested type-argument list (a struct/enum's own type
 * arguments), `ArrayElement` steps into a fixed-size array's element type,
 * `Reference` into a reference's referent - the same three shapes
 * `substituteSelfType`'s own `StructType`/`EnumType`, `ArrayType`, and
 * `ReferenceType` cases already walk. */
export type ImplParamPathStep =
  | { readonly kind: "Arg"; readonly index: number }
  | { readonly kind: "ArrayElement" }
  | { readonly kind: "Reference" };

export type ImplGenericParamPositions = ReadonlyMap<
  string,
  readonly ImplParamPathStep[]
>;

/** A struct or enum declaration's own generic-parameter names and defaults -
 * bundled into one param so `analyzeStructNamedFields` stays under the
 * parameter-count ceiling; `structDecl`/`enumDecl` already carry the same
 * pair as two separate fields. */
export interface DeclGenerics {
  readonly params: readonly string[];
  readonly defaults: ReadonlyMap<string, Semantics.Type>;
}

/** A generic-parameter name's inferred concrete type, alongside the token
 * where that binding was first established - needed to point a later
 * conflict's `relatedSpans` back at it. */
export interface GenericBinding {
  readonly type: Semantics.Type;
  readonly tokenId: number;
}

/** Bound as unification walks a call's arguments
 * (docs/adr/0012-unification-based-generic-call-inference.md). Internal
 * bookkeeping for this pass only - never joins `Semantics.Type` itself. */
export type GenericBindings = Map<string, GenericBinding>;

/** How a positional-argument check names its callee in a diagnostic - a
 * tuple-shaped construction (`Enum::Variant(...)`, a tuple struct's own
 * `Name(...)`) or an ordinary function call, distinguished only by
 * `kindLabel`'s wording. Bundled into one type (rather than two loose
 * parameters) so `checkPositionalCallArgs`/`checkGenericPositionalArg`
 * each stay under the parameter-count ceiling. */
export interface CallSiteDescription {
  readonly kindLabel: "variant" | "struct" | "function";
  readonly name: string;
}
