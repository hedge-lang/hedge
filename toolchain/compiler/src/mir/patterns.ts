/** What a pattern asks of the place it matches, and what it binds there. A
 * pattern has one alternative for each way through it, except that a nested
 * `|` is a single check, so that they do not multiply. */

import { assert } from "../assert.js";
import { isSome, none, some, type Option } from "../option.js";
import { literalText } from "./builder.js";
import type * as Semantics from "../semantics/ast.js";
import { type PatternTest, type Place, isSamePlace } from "./ast.js";
import { project, referenceTo } from "./shapes.js";

export type Check =
  | {
      readonly kind: "Test";
      readonly place: Place;
      readonly test: PatternTest;
    }
  /** Passes if any one of the alternatives does. */
  | Either;

export interface Either {
  readonly kind: "Either";
  readonly alternatives: readonly Alternative[];
  /** Set if a name is bound according to which alternative passed. */
  readonly choice: Option<string>;
}

export interface PatternBinding {
  readonly kind: "Name";
  /** The identifier the uses of the name resolve to. */
  readonly tokenId: number;
  readonly name: string;
  readonly type: Semantics.Type;
  readonly place: Place;
  readonly byReference: boolean;
  readonly mutable: boolean;
  /** The other identifiers that declare the name, one per alternative. */
  readonly alsoNamedBy: readonly number[];
}

export type Bound =
  | PatternBinding
  /** Binds as whichever alternative of a nested `|` matched. All its names
   * are here together, so that it is told apart once, before any of them
   * moves. */
  | Selection;

export interface Selection {
  readonly kind: "Select";
  readonly choice: string;
  readonly alternatives: readonly Alternative[];
}

export interface Alternative {
  readonly tests: readonly Check[];
  readonly bindings: readonly Bound[];
}

/** Every name `alternative` can bind, however it matches. */
export function namedBindings(
  alternative: Alternative,
): readonly PatternBinding[] {
  return alternative.bindings.flatMap((bound) => {
    if (bound.kind === "Name") return [bound];
    return bound.alternatives.flatMap(namedBindings);
  });
}

/** The place being matched. */
interface Matched {
  readonly place: Place;
  readonly type: Semantics.Type;
  /** Set once matching has gone through a reference, to its mutability. */
  readonly through: Option<boolean>;
}

const NOTHING: Alternative = { tests: [], bindings: [] };

function both(first: Alternative, second: Alternative): Alternative {
  return {
    tests: [...first.tests, ...second.tests],
    bindings: [...first.bindings, ...second.bindings],
  };
}

/** Every way through `first` followed by every way through `second`. */
function sequence(
  first: readonly Alternative[],
  second: readonly Alternative[],
): Alternative[] {
  const tails = joined(second);
  return joined(first).flatMap((head) => tails.map((tail) => both(head, tail)));
}

function joined(alternatives: readonly Alternative[]): readonly Alternative[] {
  if (alternatives.length < 2) return alternatives;
  // A `|` around another binds through identifiers the inner one does not, so
  // no two share this.
  const key = alternatives
    .flatMap(namedBindings)
    .map((each) => each.tokenId)
    .join();
  const bindings = chosen(alternatives, key);
  let choice: Option<string> = none();
  if (bindings.some((each) => each.kind === "Select")) choice = some(key);
  const either: Check = { kind: "Either", alternatives, choice };
  return [{ tests: [either], bindings }];
}

/** `bindings` with only the names that pass `keep`. */
export function restrict(
  bindings: readonly Bound[],
  keep: (binding: PatternBinding) => boolean,
): Bound[] {
  return bindings.flatMap((bound): Bound[] => {
    if (bound.kind === "Select") {
      const alternatives = bound.alternatives.map((each) => {
        return { tests: each.tests, bindings: restrict(each.bindings, keep) };
      });
      return chosen(alternatives, bound.choice);
    }
    if (keep(bound)) return [bound];
    return [];
  });
}

/** `bound` taken apart, one binding to each name, in one pass over it. */
function splitByName(bound: Bound): ReadonlyMap<string, Bound> {
  if (bound.kind === "Name") return new Map([[bound.name, bound]]);
  const parts = bound.alternatives.map(({ tests, bindings }) => {
    const named = new Map(bindings.flatMap((each) => [...splitByName(each)]));
    return { tests, named };
  });
  const names = new Set(parts.flatMap(({ named }) => [...named.keys()]));
  const split = new Map<string, Bound>();
  for (const name of names) {
    const alternatives = parts.map(({ tests, named }) => {
      const own = named.get(name);
      const bindings: Bound[] = [];
      if (own !== undefined) bindings.push(own);
      return { tests, bindings };
    });
    for (const each of chosen(alternatives, bound.choice)) {
      split.set(name, each);
    }
  }
  return split;
}

/** `bindings` with each name on its own, in the order first bound. */
export function eachName(bindings: readonly Bound[]): Bound[] {
  return bindings.flatMap((each) => [...splitByName(each).values()]);
}

/** What a nested `|` binds: outright where the alternatives agree on every
 * place, so that nothing has to tell them apart. */
function chosen(alternatives: readonly Alternative[], choice: string): Bound[] {
  const all = alternatives.flatMap(namedBindings);
  const merged: PatternBinding[] = [];
  const named = new Map<string, PatternBinding[]>();
  for (const each of all) {
    const same = named.get(each.name) ?? [];
    same.push(each);
    named.set(each.name, same);
  }
  for (const [first, ...others] of named.values()) {
    assert(first !== undefined, "Expected the name to be bound");
    if (others.some((other) => !isSamePlace(other.place, first.place))) {
      return [{ kind: "Select", choice, alternatives }];
    }
    const more = others.flatMap((each) => [each.tokenId, ...each.alsoNamedBy]);
    merged.push({ ...first, alsoNamedBy: [...first.alsoNamedBy, ...more] });
  }
  return merged;
}

function testing(place: Place, test: PatternTest): Alternative[] {
  return [{ tests: [{ kind: "Test", place, test }], bindings: [] }];
}

function boundText(bound: Semantics.RangePatternBound): string {
  if (!bound.negative) return literalText(bound.literal);
  return `-${literalText(bound.literal)}`;
}

function bindingAlternative(
  matched: Matched,
  binding: Omit<
    PatternBinding,
    "kind" | "place" | "byReference" | "alsoNamedBy"
  >,
  byReference: boolean,
): Alternative[] {
  const { place, through } = matched;
  const bound: PatternBinding = {
    kind: "Name",
    ...binding,
    place,
    byReference: byReference || isSome(through),
    alsoNamedBy: [],
  };
  return [{ tests: [], bindings: [bound] }];
}

function expandBinding(
  pattern: Semantics.BindingPattern,
  matched: Matched,
): Alternative[] {
  assert(!isSome(pattern.subpattern), "Cannot lower an `@` pattern yet");
  const binding = {
    tokenId: pattern.name.tokenId,
    name: pattern.name.text,
    type: pattern.type,
    mutable: pattern.mutable,
  };
  return bindingAlternative(matched, binding, pattern.byRef);
}

/** A value whose type failed has no declared fields to look up. */
function declared(
  owner: Semantics.OwnerField | undefined,
  name: string,
  matched: Matched,
): Semantics.OwnerField {
  if (owner !== undefined) return owner;
  assert(matched.type.kind === "ErrorType", "Expected a declared field");
  return { name, type: matched.type };
}

/** A field named without a pattern of its own, which binds it. */
function expandShorthand(
  field: Semantics.FieldPattern,
  matched: Matched,
): Alternative[] {
  let { type } = matched;
  if (isSome(matched.through)) {
    type = referenceTo(type, matched.through.value, field.tokenId);
  }
  const binding = {
    tokenId: field.name.tokenId,
    name: field.name.text,
    type,
    mutable: false,
  };
  return bindingAlternative(matched, binding, false);
}

function member(
  matched: Matched,
  place: Place,
  owner: Semantics.OwnerField,
): Matched {
  return {
    place: project(place, {
      kind: "Field",
      name: owner.name,
      owner: matched.type,
    }),
    type: owner.type,
    through: matched.through,
  };
}

/** The test a path pattern makes and the place its fields are in. A struct
 * has one shape, so only an enum is tested. */
function shape(
  path: Semantics.PathPattern["path"],
  type: Semantics.Type,
  place: Place,
): { readonly tested: Alternative[]; readonly fields: Place } {
  if (type.kind !== "EnumType") return { tested: [NOTHING], fields: place };
  const name = path.segments.at(-1);
  assert(name !== undefined, "Expected a variant name");
  return {
    tested: testing(place, { kind: "Variant", name }),
    fields: project(place, { kind: "Variant", name }),
  };
}

function expandStruct(
  pattern: Semantics.StructPattern,
  matched: Matched,
): Alternative[] {
  const { tested, fields } = shape(pattern.path, pattern.type, matched.place);
  let alternatives = tested;
  for (const field of pattern.fields) {
    const { text } = field.name;
    const found = pattern.ownerFields.find((each) => each.name === text);
    const owner = declared(found, text, matched);
    const inner = member(matched, fields, owner);
    let expanded: Alternative[];
    if (isSome(field.pattern)) {
      expanded = expand(field.pattern.value, inner);
    } else {
      expanded = expandShorthand(field, inner);
    }
    alternatives = sequence(alternatives, expanded);
  }
  return alternatives;
}

function expandTupleStruct(
  pattern: Semantics.TupleStructPattern,
  matched: Matched,
): Alternative[] {
  const { tested, fields } = shape(pattern.path, pattern.type, matched.place);
  let alternatives = tested;
  pattern.elements.forEach((element, index) => {
    const found = pattern.ownerFields[index];
    const owner = declared(found, String(index), matched);
    const inner = member(matched, fields, owner);
    alternatives = sequence(alternatives, expand(element, inner));
  });
  return alternatives;
}

/** The part of the array a `..` stands for, when it is given a name. */
function expandRest(
  rest: Semantics.RestPattern,
  matched: Matched,
  range: { readonly start: number; readonly end: number },
  element: Semantics.Type,
): Alternative[] {
  if (!isSome(rest.name)) return [NOTHING];
  const { tokenId, text } = rest.name.value;
  let type: Semantics.Type = {
    kind: "ArrayType",
    elementType: element,
    length: range.end - range.start,
  };
  if (rest.byRef) {
    type = referenceTo(type, rest.mutable, tokenId);
  } else if (isSome(matched.through)) {
    type = referenceTo(type, matched.through.value, tokenId);
  }
  const place = project(matched.place, { kind: "Range", ...range });
  const binding = { tokenId, name: text, type, mutable: rest.mutable };
  return bindingAlternative({ ...matched, place }, binding, rest.byRef);
}

function expandSlice(
  pattern: Semantics.SlicePattern,
  matched: Matched,
): Alternative[] {
  let { type } = matched;
  if (type.kind === "ErrorType") type = pattern.type;
  assert(
    type.kind === "ArrayType",
    "Cannot lower a slice pattern on a slice yet",
  );
  const { length } = type;
  const count = pattern.elements.length;
  const restAt = pattern.elements.findIndex(
    (each) => each.kind === "RestPattern",
  );
  let alternatives = [NOTHING];
  pattern.elements.forEach((element, index) => {
    if (element.kind === "RestPattern") {
      const range = { start: index, end: length - (count - index - 1) };
      const rest = expandRest(element, matched, range, type.elementType);
      alternatives = sequence(alternatives, rest);
      return;
    }
    let position = index;
    if (restAt !== -1 && index > restAt) position = length - (count - index);
    const inner = {
      place: project(matched.place, {
        kind: "Element",
        position,
        indexed: false,
      }),
      type: type.elementType,
      through: matched.through,
    };
    alternatives = sequence(alternatives, expand(element, inner));
  });
  return alternatives;
}

/** A pattern that looks inside a reference matches what it refers to. */
function behindReferences(matched: Matched): Matched {
  const { place, type } = matched;
  if (type.kind !== "ReferenceType") return matched;
  return behindReferences({
    place: project(place, { kind: "Deref" }),
    type: type.referent,
    through: some(type.mutable),
  });
}

function expandValue(
  pattern: Exclude<
    Semantics.Pattern,
    Semantics.BindingPattern | Semantics.WildcardPattern
  >,
  matched: Matched,
): Alternative[] {
  const { place } = matched;
  switch (pattern.kind) {
    case "LiteralPattern": {
      const value = boundText(pattern);
      return testing(place, { kind: "Compare", operator: "Eq", value });
    }
    case "RangePattern":
      return sequence(
        testing(place, {
          kind: "Compare",
          operator: "Ge",
          value: boundText(pattern.start),
        }),
        testing(place, {
          kind: "Compare",
          operator: "Le",
          value: boundText(pattern.end),
        }),
      );
    case "OrPattern":
      return pattern.alternatives.flatMap((each) => expand(each, matched));
    case "PathPattern":
      return shape(pattern.path, pattern.type, place).tested;
    case "StructPattern":
      return expandStruct(pattern, matched);
    case "TupleStructPattern":
      return expandTupleStruct(pattern, matched);
    case "SlicePattern":
      return expandSlice(pattern, matched);
    default:
      throw new Error(`Cannot lower a ${pattern.kind} yet`);
  }
}

function expand(pattern: Semantics.Pattern, matched: Matched): Alternative[] {
  if (pattern.kind === "WildcardPattern") return [NOTHING];
  if (pattern.kind === "BindingPattern") {
    return expandBinding(pattern, matched);
  }
  return expandValue(pattern, behindReferences(matched));
}

export function expandPattern(
  pattern: Semantics.Pattern,
  place: Place,
  type: Semantics.Type,
): Alternative[] {
  // A borrowing name looks through the one reference that analysis peels.
  if (
    pattern.kind === "BindingPattern" &&
    pattern.byRef &&
    type.kind === "ReferenceType"
  ) {
    const referent = project(place, { kind: "Deref" });
    const matched: Matched = {
      place: referent,
      type: type.referent,
      through: none(),
    };
    return expand(pattern, matched);
  }
  return expand(pattern, { place, type, through: none() });
}
