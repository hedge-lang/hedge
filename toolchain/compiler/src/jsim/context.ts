import type {
  SemanticFacts,
  WitnessMethod,
  WitnessRef,
} from "../semantics/facts.js";
import type {
  BranchDrop,
  ConditionalDrop,
  FunctionOwnership,
  PartialDrop,
} from "../ownership/drop-placement.js";
import type {
  BindingId,
  Declaration,
} from "../ownership/control-flow-graph.js";
import type { Token } from "../lexer/token.js";

interface SpecializedCopy {
  readonly calleeName: string;
  readonly name: string;
}

/**
 * The JSIM Creation context object
 */
export interface JsimContext {
  readonly tokens: readonly Token[];
  readonly ownership: ReadonlyMap<string, FunctionOwnership>;
  readonly rename: RenameCtx[];
  /**
   * True only while a `match` arm's pattern over a `&mut` scrutinee is being
   * compiled: every binding without its own sigil then borrows its place
   * through an accessor cell instead of copying the value out.
   */
  readonly patternBindings: { mutRef: boolean };
  /**
   * Per-function stack of that function's own scope-end drop map,
   * keyed by block tokenId.
   */
  readonly drops: ReadonlyMap<number, readonly Declaration[]>[];
  /**
   * Per-function stack of that function's own conditional-drop map, keyed
   * the same way as `drops`. A conditionally-dropped binding needs a
   * synthesized drop-flag guard instead of `using` (see `dropFlagName`,
   * `dropCheckStatements`).
   */
  readonly conditionalDrops: ReadonlyMap<number, readonly ConditionalDrop[]>[];
  /**
   * Per-function map from a conditionally-dropped binding's own `BindingId`
   * to its synthesized flag's emitted name, allocated lazily on first
   * reference (declare site, move site, or scope-exit guard -- whichever is
   * lowered first) and reused at every later reference.
   */
  readonly dropFlagNames: Map<BindingId, string>[];
  /**
   * Per-function map from a partially-moved binding's own `BindingId` to
   * its remaining-field drop, flattened across every block of the function.
   */
  readonly partialDrops: ReadonlyMap<BindingId, PartialDrop>[];
  /**
   * Per-function stack of that function's own statically-resolved
   * conditional moves (see `drop-placement.ts`'s `attributeConditionalMoves`).
   * Looked up by the `if` expression's own tokenId at `jsimIfStatement`.
   */
  readonly branchDrops: (readonly BranchDrop[])[];
  /**
   * Per-function stack of `conditionalDrops`, pre-flattened once per
   * function (see `withFunctionCtx`) rather than on every
   * `allConditionalDrops` call -- `lowerStatementWithDropFlags` calls it up
   * to twice per statement, and re-flattening the map's values each time
   * would scale with statement count for no reason.
   */
  readonly allConditionalDrops: (readonly ConditionalDrop[])[];
  /**
   * Per-function map from a binding's own `BindingId` to the emitted
   * (alpha-renamed) name it was originally bound to, recorded once at its
   * own bind site (a `LetStatement` in `parseStatement`, or a parameter in
   * `parseFunction`). A drop site needs to resolve the exact binding
   * instance a `Declaration` names, not whatever its source name currently
   * is read as -- for a parameter that has a `using` shadow, a use reads the
   * shadow rather than the original. See `emittedNameForBinding`.
   */
  readonly emittedNameByBindingId: Map<BindingId, string>[];
  /** Per-function name a use of each binding is emitted as: the bound name,
   * or the `using` shadow a parameter is rebound to. */
  readonly useNameByBindingId: Map<BindingId, string>[];
  /**
   * Per-function map from a hidden witness parameter's raw synthesized name
   * (`_witness_T_Draw`) to its actual collision-safe emitted name. Reserved
   * via `reserveLocalName`, not `bindLocalName` - the raw name has no real
   * Hedge-level identity a source `let`/param could shadow (same reasoning
   * as `emittedNameByBindingId`: resolving by source name would
   * find a same-spelled body-local instead of the witness param it's not
   * related to). See `resolvedWitnessParamName`.
   */
  readonly witnessParamNames: Map<string, string>[];
  /**
   * Every top-level JS binding name already claimed (function names, and
   * each static's own accessor name) - not `$k`-suffixed alpha-rename
   * (that machinery is per-function local scope only), but the same
   * probe-until-free strategy, used by `staticBackingName` to keep a
   * static's hidden backing variable from colliding with any of these.
   */
  readonly topLevelNames: Set<string>;
  readonly facts: SemanticFacts;
  /** Every specialized copy, keyed by `<callee signature tokenId>:<type
   * key>` so a repeated instantiation reuses one copy. Filled up front by
   * `reserveSpecializedNames`, before any body lowers, so a body-local
   * can't claim a specialized name first. */
  readonly specializedNames: Map<string, SpecializedCopy>;
  /** Top-level function name by signature `tokenId`: the only callees whose
   * emitted JS function a specialization can be copied from. */
  readonly topLevelFunctionNames: ReadonlyMap<number, string>;
  /** Each emitted method free function's `methodKey` mapped to the name
   * actually emitted - identical to the readable `methodFreeFnName` unless it
   * collided with a user top-level binding. Both the emission and call sites
   * resolve through this so they agree. */
  readonly methodFreeFnNames: Map<string, string>;
  /** Every `(typeId, trait)` witness object referenced while lowering,
   * allocated on first use and emitted as a hoisted `const` afterwards. */
  readonly hoistedWitnesses: Map<string, HoistedWitness>;
  /** The collision-safe name reserved for the shared primitive-eq witness
   * const, allocated on first `PartialEq`/`Eq` `Primitive` witness reference
   * (`undefined` until then, matching `hoistedWitnesses`' own
   * lazy-allocation shape). */
  readonly primitiveEqWitness: { name: string | undefined };
  /** Same as `primitiveEqWitness`, for the shared primitive-ord witness -
   * allocated on first `PartialOrd`/`Ord` `Primitive` witness reference. */
  readonly primitiveOrdWitness: { name: string | undefined };
  /** Scoped type identity -> the short tag a downcast compares, assigned on
   * first use. */
  readonly typeTags: Map<string, string>;
}

export interface HoistedWitness {
  readonly name: string;
  readonly typeId: string;
  readonly typeName: string;
  readonly traitName: string;
  /** `traitName`'s own scoped `traitRegistry` key - what this witness's own
   * hoisting key actually disambiguates two shadowed same-named traits on,
   * since `traitName` alone can't. */
  readonly traitId: string;
  readonly methods: readonly WitnessMethod[];
  /** The concrete type's own witness for each of a *blanket* impl's own
   * bounds - empty for a witness built from a concrete `Impl`. A directly-
   * provided (non-default) method needs these threaded as trailing call
   * arguments, since its free function is the shared, still-generic
   * `Trait$m$blanket`, not a per-type one. */
  readonly boundWitnesses: readonly WitnessRef[];
}

export function createJsimContext(
  tokens: readonly Token[],
  ownership: ReadonlyMap<string, FunctionOwnership>,
  topLevelNames: Set<string>,
  topLevelFunctionNames: ReadonlyMap<number, string>,
  facts: SemanticFacts,
): JsimContext {
  return {
    tokens,
    ownership,
    rename: [],
    patternBindings: { mutRef: false },
    drops: [],
    conditionalDrops: [],
    dropFlagNames: [],
    partialDrops: [],
    branchDrops: [],
    allConditionalDrops: [],
    emittedNameByBindingId: [],
    useNameByBindingId: [],
    witnessParamNames: [],
    topLevelNames,
    facts,
    specializedNames: new Map(),
    topLevelFunctionNames,
    methodFreeFnNames: new Map(),
    hoistedWitnesses: new Map(),
    primitiveEqWitness: { name: undefined },
    primitiveOrdWitness: { name: undefined },
    typeTags: new Map(),
  };
}

/**
 * Tracks the alpha-renames from source-name to emitted-name per scope frame.
 * Null outside function bodies (top-level items are not renamed).
 */
export interface RenameCtx {
  frames: Set<string>[];
  counters: Map<string, number>;
  emittedNames: Set<string>;
}
