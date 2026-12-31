/** How the names a pattern binds get their locals and values. */

import { assert } from "../assert.js";
import { isSome, none, some, type Option } from "../option.js";
import type * as Semantics from "../semantics/ast.js";
import { hasCapability } from "../semantics/type-capabilities.js";
import type { LocalId, PatternTest, Place, Rvalue } from "./ast.js";
import {
  addLocal,
  declareTemporary,
  goto,
  isChecked,
  localPlace,
  newLabel,
  rank,
  read,
  startBlock,
  store,
  use,
  type Builder,
  type Evaluated,
} from "./builder.js";
import { lowerTests } from "./checks.js";
import {
  namedBindings,
  type Alternative,
  type Bound,
  type Check,
  eachName,
  expandPattern,
  type PatternBinding,
  restrict,
  type Selection,
} from "./patterns.js";
import { project, referenceTo } from "./shapes.js";

/** One name of a pattern. Each alternative declares it anew, and a use
 * resolves to any one of those declarations. */
export interface Name {
  local: Option<LocalId>;
  readonly tokenIds: number[];
}

export type Names = ReadonlyMap<string, Name>;

export function namesOf(alternatives: readonly Alternative[]): Names {
  const names = new Map<string, Name>();
  for (const alternative of alternatives) {
    for (const binding of namedBindings(alternative)) {
      const name = names.get(binding.name) ?? { local: none(), tokenIds: [] };
      name.tokenIds.push(binding.tokenId, ...binding.alsoNamedBy);
      names.set(binding.name, name);
    }
  }
  return names;
}

export function nameOf(names: Names, binding: PatternBinding): Name {
  const name = names.get(binding.name);
  assert(name !== undefined, "Expected the pattern to declare the name");
  return name;
}

/** The local of `name`, declared the first time it is bound. */
export function localOf(
  builder: Builder,
  name: Name,
  binding: PatternBinding,
): LocalId {
  if (isSome(name.local)) return name.local.value;
  const local = addLocal(builder, {
    name: some(binding.name),
    type: binding.type,
    declaredAt: some(binding.tokenId),
  });
  builder.scope.push(local);
  rank(builder, local);
  if (binding.mutable) builder.reassignable.add(local.index);
  name.local = some(local);
  return local;
}

function isCopiedRest(place: Place, type: Semantics.Type): boolean {
  if (place.projections.at(-1)?.kind !== "Range") return false;
  return type.kind === "ArrayType" && hasCapability(type.elementType, "copy");
}

function boundValue(binding: PatternBinding): Evaluated {
  const { place, type, byReference } = binding;
  if (!byReference) {
    const { tokenId } = binding;
    // A rest of `Copy` elements takes nothing from the array.
    if (isCopiedRest(place, type)) {
      return use({ kind: "Copy", tokenId, place }, false);
    }
    return use(read(place, type, tokenId), false);
  }
  const mutable = type.kind === "ReferenceType" && type.mutable;
  const { tokenId } = binding;
  const value: Rvalue = { kind: "Ref", tokenId, mutable, place };
  return { kind: "Rvalue", value, mayThrow: isChecked(place) };
}

/** Gives the names that `bindings` bind their values. */
export function bindNames(
  builder: Builder,
  bindings: readonly Bound[],
  names: Names,
  tokenId: number,
): LocalId[] {
  return bindings.flatMap((binding) => {
    if (binding.kind === "Select") {
      const { alternatives, choice } = binding;
      return bindMatched(builder, alternatives, names, tokenId, some(choice));
    }
    const name = nameOf(names, binding);
    const local = localOf(builder, name, binding);
    for (const id of name.tokenIds) builder.localsByBinding.set(id, local);
    const value = boundValue(binding);
    store(builder, localPlace(local), binding.tokenId, value);
    return [local];
  });
}

/** Asks whether the alternative at `index` is the one that passed. */
function passedAs(recorded: LocalId, index: number): Check {
  const test: PatternTest = {
    kind: "Compare",
    operator: "Eq",
    value: String(index),
  };
  return { kind: "Test", place: localPlace(recorded), test };
}

/** Runs `bind` for whichever alternative matches, one of which must. */
function forMatched(
  builder: Builder,
  alternatives: readonly Alternative[],
  choice: Option<string>,
  tokenId: number,
  bind: (bindings: readonly Bound[]) => void,
): void {
  let recorded: LocalId | undefined;
  if (isSome(choice)) recorded = builder.choices.get(choice.value);
  const join = newLabel(builder);
  alternatives.forEach((alternative, index) => {
    const last = index === alternatives.length - 1;
    const next = newLabel(builder);
    // Nothing else is left to match by the last one.
    if (!last) {
      let checks = alternative.tests;
      if (recorded !== undefined) checks = [passedAs(recorded, index)];
      lowerTests(builder, checks, next, tokenId);
    }
    bind(alternative.bindings);
    if (alternatives.length > 1) goto(builder, tokenId, join);
    if (!last) startBlock(builder, next);
  });
  if (alternatives.length > 1) startBlock(builder, join);
}

export function bindMatched(
  builder: Builder,
  alternatives: readonly Alternative[],
  names: Names,
  tokenId: number,
  choice: Option<string> = none(),
): LocalId[] {
  let locals: LocalId[] = [];
  forMatched(builder, alternatives, choice, tokenId, (bindings) => {
    locals = bindNames(builder, bindings, names, tokenId);
  });
  return locals;
}

/** Points `reference` at the place the matched alternative binds. */
function borrowMatched(
  builder: Builder,
  selection: Selection,
  reference: Place,
  tokenId: number,
): void {
  const { alternatives } = selection;
  const choice = some(selection.choice);
  forMatched(builder, alternatives, choice, tokenId, (bindings) => {
    for (const binding of bindings) {
      if (binding.kind === "Select") {
        borrowMatched(builder, binding, reference, tokenId);
        continue;
      }
      const type = referenceTo(binding.type, binding.mutable, binding.tokenId);
      const value = boundValue({ ...binding, type, byReference: true });
      store(builder, reference, binding.tokenId, value);
    }
  });
}

/** Where a guard reads the one name `binding` binds, and the identifiers that
 * declare it. */
function guardRead(
  builder: Builder,
  binding: Bound,
  names: Names,
  tokenId: number,
): { readonly place: Place; readonly ids: readonly number[] } {
  if (binding.kind === "Name") {
    const guarded = { ...binding.place, guardName: binding.name };
    return { place: guarded, ids: nameOf(names, binding).tokenIds };
  }
  const [first] = namedBindings({ tests: [], bindings: [binding] });
  assert(first !== undefined, "Expected the choice to bind a name");
  const type = referenceTo(first.type, first.mutable, first.tokenId);
  const reference = localPlace(declareTemporary(builder, type));
  borrowMatched(builder, binding, reference, tokenId);
  const referent = project(reference, { kind: "Deref" });
  const place = { ...referent, guardName: first.name };
  return { place, ids: nameOf(names, first).tokenIds };
}

/** Whether `binding` gets its value ahead of a guard, which takes nothing: a
 * borrow, or a copy that the guard can write without writing what was
 * matched. */
function boundEarly(binding: PatternBinding): boolean {
  const { byReference, mutable, type } = binding;
  return byReference || (mutable && hasCapability(type, "copy"));
}

/** `bindings` split into the names that any alternative binds ahead of a guard,
 * and the rest. The whole of a name goes one way, or an alternative could go
 * missing from its choice. */
export function splitForGuard(bindings: readonly Bound[]): {
  readonly early: Bound[];
  readonly late: Bound[];
} {
  const all = namedBindings({ tests: [], bindings });
  const names = new Set(all.filter(boundEarly).map((each) => each.name));
  return {
    early: restrict(bindings, (each) => names.has(each.name)),
    late: restrict(bindings, (each) => !names.has(each.name)),
  };
}

/** A guard reads a name where it was matched, so that one that fails has
 * moved nothing. What takes nothing is bound first. */
export function readBeforeGuard(
  builder: Builder,
  bindings: readonly Bound[],
  names: Names,
  tokenId: number,
): { readonly bound: LocalId[]; readonly aliased: number[] } {
  const { early, late } = splitForGuard(bindings);
  const bound = bindNames(builder, early, names, tokenId).reverse();
  const aliased: number[] = [];
  for (const binding of eachName(late)) {
    const { place, ids } = guardRead(builder, binding, names, tokenId);
    for (const id of ids) {
      builder.aliases.set(id, place);
      aliased.push(id);
    }
  }
  return { bound, aliased };
}

/** Says how long a new value that `pattern` takes apart lasts: as long as the
 * scope where a name borrows from it, and otherwise to the end of the
 * statement. */
export function keepNewValue(
  builder: Builder,
  pattern: Semantics.Pattern,
  place: Place,
  type: Semantics.Type,
): void {
  const borrowed = expandPattern(pattern, place, type).some((each) =>
    namedBindings(each).some((binding) => binding.byReference),
  );
  if (!borrowed) {
    builder.statementEnd.add(place.local.index);
    return;
  }
  const at = builder.temporaries.indexOf(place.local);
  builder.scope.push(...builder.temporaries.splice(at, 1));
  builder.extended.add(place.local.index);
}

/** Says how long a new value reached into lasts. One that what the statement
 * yields may point into is not released with the statement: a `let` keeps it
 * for the scope, and anywhere else nothing releases it. */
export function holdForStatement(builder: Builder, local: LocalId): void {
  builder.reached.add(local.index);
  if (builder.escaping) {
    builder.borrowed.add(local.index);
    return;
  }
  builder.statementEnd.add(local.index);
}

/** Keeps for the scope what a `let` of a reference reached into, from the
 * temporaries made since there were `mark` of them. */
export function extendBorrowed(
  builder: Builder,
  mark: number,
  scopeMark: number,
): void {
  const made = builder.temporaries.splice(mark);
  const kept = made.filter(({ index }) => builder.borrowed.has(index));
  builder.temporaries.push(...made.filter((local) => !kept.includes(local)));
  builder.scope.splice(scopeMark, 0, ...kept);
  for (const { index } of kept) builder.extended.add(index);
}

export function isPlainBinding(pattern: Semantics.Pattern): boolean {
  return (
    pattern.kind === "BindingPattern" &&
    !pattern.byRef &&
    !isSome(pattern.subpattern)
  );
}

/** Lowers what is no part of what the surrounding expression yields, so a
 * reference cannot leave through it. */
export function yieldingNothing<T>(builder: Builder, lower: () => T): T {
  const { escaping } = builder;
  builder.escaping = false;
  const lowered = lower();
  builder.escaping = escaping;
  return lowered;
}
