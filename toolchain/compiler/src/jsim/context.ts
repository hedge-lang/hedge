import type * as JSIM from "./ast.js";
import type {
  SemanticFacts,
  WitnessMethod,
  WitnessRef,
} from "../semantics/facts.js";
import type {
  DropPlan,
  PlannedLocal,
  PlannedPart,
} from "../ownership/drop-plan.js";
import type { BindingId } from "../ownership/control-flow-graph.js";
import { type Option, isSome } from "../option.js";
import { assert } from "../assert.js";
import type { Projection } from "../mir/ast.js";
import type { Token } from "../lexer/token.js";

interface SpecializedCopy {
  readonly calleeName: string;
  readonly name: string;
}

/** Named once something needs holding. */
export interface TemporaryHolder {
  name: Option<string>;
  /** Whether it holds for the scope, what a reference reaches into. */
  readonly lasting: boolean;
}

/**
 * The JSIM Creation context object
 */
export interface JsimContext {
  readonly tokens: readonly Token[];
  readonly rename: RenameCtx[];
  /**
   * True only while a `match` arm's pattern over a `&mut` scrutinee is being
   * compiled: every binding without its own sigil then borrows its place
   * through an accessor cell instead of copying the value out.
   */
  readonly patternBindings: { mutRef: boolean };
  /** What each pattern binding was last read from, by its declaring token. */
  readonly boundFrom: Map<number, JSIM.Expression>;
  /** How each planned local is released, by where it is declared. */
  readonly drops: DropPlan;
  /** The flags to clear at each use that takes a value, by its token. */
  readonly clears: ReadonlyMap<number, readonly Cleared[]>;
  /** Per-function emitted name of each flag, by the place it is for. */
  readonly flagNames: Map<string, string>[];
  /** One for each expression or statement being lowered that can hold new
   * values until it ends, innermost last. */
  readonly temporaries: TemporaryHolder[];
  /** The holder of each call or literal being lowered that keeps its operands
   * until it has them all. */
  readonly pendingNames: Map<number, string>;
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
  /** Names the program emits that a local may shadow, so they are not in
   * `topLevelNames`, but a generated name may not take: those of statics and
   * nested functions. */
  readonly shadowableNames: ReadonlySet<string>;
  /** For each module function whose name a nested function also takes, the
   * name a module path reads it by. */
  readonly moduleAliases: Map<string, string>;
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

export function fieldOf(projection: Projection): string {
  if (projection.kind === "Field") return projection.name;
  assert(projection.kind === "Element", "Expected a field or an element");
  return String(projection.position);
}

export function partKey(
  declaredAt: number,
  path: readonly Projection[],
): string {
  return [String(declaredAt), ...path.map(fieldOf)].join(".");
}

interface Cleared {
  readonly key: string;
}

function clearsOf(drops: DropPlan): ReadonlyMap<number, readonly Cleared[]> {
  const clears = new Map<number, Cleared[]>();
  for (const { declaredAt, release, reached } of drops.locals.values()) {
    // A part taken from a new value is held by what takes it, with no flag.
    if (reached) continue;
    const flagged =
      release.kind === "FlaggedGuard"
        ? [{ path: [], clearedAt: release.clearedAt }]
        : partFlags(release);
    for (const { path, clearedAt } of flagged) {
      const cleared = { key: partKey(declaredAt, path) };
      for (const tokenId of clearedAt) {
        clears.set(tokenId, [...(clears.get(tokenId) ?? []), cleared]);
      }
    }
  }
  return clears;
}

function partFlags(
  release: PlannedLocal["release"],
): readonly { path: PlannedPart["path"]; clearedAt: readonly number[] }[] {
  if (release.kind !== "Parts") return [];
  return release.parts.flatMap(({ path, flag }) => {
    if (!isSome(flag)) return [];
    return [{ path, clearedAt: flag.value.clearedAt }];
  });
}

export function createJsimContext(
  tokens: readonly Token[],
  drops: DropPlan,
  topLevelNames: Set<string>,
  shadowableNames: ReadonlySet<string>,
  topLevelFunctionNames: ReadonlyMap<number, string>,
  facts: SemanticFacts,
): JsimContext {
  return {
    tokens,
    drops,
    clears: clearsOf(drops),
    flagNames: [],
    temporaries: [],
    pendingNames: new Map(),
    rename: [],
    patternBindings: { mutRef: false },
    boundFrom: new Map(),
    emittedNameByBindingId: [],
    useNameByBindingId: [],
    witnessParamNames: [],
    topLevelNames,
    shadowableNames,
    moduleAliases: new Map(),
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
