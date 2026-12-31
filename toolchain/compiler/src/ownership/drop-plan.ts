/**
 * @module
 *
 * How each owning local of a body is released, read off its MIR.
 */

import { isAbstract } from "../semantics/names.js";
import { assert } from "../assert.js";
import {
  isSameLocal,
  localId,
  RETURN_LOCAL,
  type BasicBlock,
  type Body,
  type LocalId,
  type Operand,
  type Place,
  type Projection,
} from "../mir/ast.js";
import { structsByName } from "../mir/shapes.js";
import { isSome, none, some, unwrapSomeOr, type Option } from "../option.js";
import type * as Semantics from "../semantics/ast.js";
import {
  genericBindings,
  needsDropIn,
  type NeedsDrop,
} from "../semantics/needs-drop.js";
import { substituteGenericType } from "../semantics/substitute.js";
import {
  holdingAt,
  operandsOf,
  operationOperands,
  releaseSites,
  type Holding,
  type ReleaseSite,
} from "./move-analysis.js";
import { overlap } from "./moved-parts.js";

type HasDropImpl = (type: Semantics.StructType) => boolean;

/** Whether the ordinary paths disagree about holding a value, or only an
 * error path differs from them. */
type FlagCause = "Paths" | "Throws";

interface Flag {
  readonly cause: FlagCause;
  /** The uses that take the value, where the flag is cleared. */
  readonly clearedAt: readonly number[];
}

type OldValue = "Release" | "Keep" | "ReleaseIfHeld";

const OLD_VALUE: ReadonlyMap<Holding, OldValue> = new Map<Holding, OldValue>([
  ["Held", "Release"],
  ["Empty", "Keep"],
  ["EmptyOnSomePaths", "ReleaseIfHeld"],
]);

type Release =
  | { readonly kind: "Direct" }
  /** Releases whatever a `mut` binding holds by then. */
  | { readonly kind: "Guard" }
  /** Whether it is still held depends on which release is reached. */
  | ({ readonly kind: "FlaggedGuard" } & Flag)
  /** What is left of a value that has had places moved out of it. */
  | { readonly kind: "Parts"; readonly parts: readonly PlannedPart[] };

export interface PlannedPart {
  readonly path: readonly Projection[];
  /** Why it needs a flag, where it is held at only some of the releases. */
  readonly flag: Option<Flag>;
  /** See `PlannedLocal.abstract`. */
  readonly abstract: boolean;
}

export interface PlannedLocal {
  readonly local: LocalId;
  /** Where the source declares it. See `Local.declaredAt`. */
  readonly declaredAt: number;
  /** Of a type a generic parameter stands for, which may have nothing to
   * release. */
  readonly abstract: boolean;
  readonly release: Release;
  /** Released as its statement ends, not with its scope. */
  readonly endsWithStatement: boolean;
  /** Released by what holds it where it is used, so without flags. */
  readonly reached: boolean;
}

/** What each temporary is assigned from, over every assignment to it. */
function movedIntoTemporaries(body: Body): ReadonlyMap<number, Place[]> {
  const movedInto = new Map<number, Place[]>();
  for (const statement of body.blocks.flatMap((block) => block.statements)) {
    if (statement.kind !== "Assign") continue;
    const { local, projections } = statement.place;
    const name = body.locals[local.index]?.name;
    if (projections.length > 0 || isSameLocal(local, RETURN_LOCAL)) continue;
    if (name === undefined || isSome(name)) continue;
    const moves = operandsOf(statement.value).flatMap((operand) =>
      operand.kind === "Move" ? [operand.place] : [],
    );
    const known = movedInto.get(local.index) ?? [];
    movedInto.set(local.index, [...known, ...moves]);
  }
  return movedInto;
}

/**
 * The named places whose values a temporary may hold, itself or wrapped in
 * what it was built from. A value stays with its name until something takes
 * it, so releasing the temporary releases it. The result is not a temporary: a
 * value moved there has left its name.
 */
function waitingIn(
  body: Body,
  movedInto: ReadonlyMap<number, Place[]>,
  temporary: number,
): readonly Place[] {
  return (movedInto.get(temporary) ?? []).flatMap((from) => {
    const name = body.locals[from.local.index]?.name;
    if (name !== undefined && isSome(name)) return [from];
    if (from.projections.length > 0) return [];
    return waitingIn(body, movedInto, from.local.index);
  });
}

interface Taken {
  readonly place: Place;
  readonly tokenId: number;
}

function takenBy(block: BasicBlock): readonly Operand[] {
  const assigned = block.statements.flatMap((statement) =>
    statement.kind === "Assign" ? operandsOf(statement.value) : [],
  );
  const { terminator } = block;
  if (terminator.kind !== "MayThrow") return assigned;
  if (terminator.operation.kind === "Assign") {
    return [...assigned, ...operandsOf(terminator.operation.value)];
  }
  return [...assigned, ...operationOperands(terminator.operation)];
}

function movesIn(body: Body): ReadonlyMap<number, readonly Taken[]> {
  const moves = new Map<number, Taken[]>();
  for (const operand of body.blocks.flatMap(takenBy)) {
    if (operand.kind !== "Move") continue;
    const { place, tokenId } = operand;
    const known = moves.get(place.local.index) ?? [];
    moves.set(place.local.index, [...known, { place, tokenId }]);
  }
  return moves;
}

/** The moves that leave the slot they take from empty. */
function takenFromSlots(body: Body): readonly number[] {
  return [...movesIn(body).values()].flat().flatMap(({ place, tokenId }) => {
    const { local, projections } = place;
    const inEnum = projections.some((each) => each.kind === "Variant");
    const inMut = projections.length > 0 && body.reassignable.has(local.index);
    return inEnum || inMut ? [tokenId] : [];
  });
}

/** Where the value at `path`, or anything holding it, is taken. */
function takenAt(
  taken: readonly Taken[],
  path: readonly Projection[],
): readonly number[] {
  const covering = taken.filter(({ place }) => {
    const met = overlap(path, place.projections);
    return met === "Inside" || met === "Same";
  });
  return covering.map(({ tokenId }) => tokenId);
}

interface Waited {
  readonly path: readonly Projection[];
  readonly unwinding: boolean;
}

/** What the releases of one local find. */
interface Found {
  readonly sites: ReleaseSite[];
  /** The assignments over the whole local. */
  readonly replaced: ReleaseSite[];
  /** The places a temporary still held for it when released. */
  readonly waiting: Waited[];
}

function foundPerLocal(
  body: Body,
  hasDropImpl: HasDropImpl,
): ReadonlyMap<number, Found> {
  const movedInto = movedIntoTemporaries(body);
  const found = new Map<number, Found>();
  const of = (local: number): Found => {
    const known = found.get(local) ?? {
      sites: [],
      replaced: [],
      waiting: [],
    };
    found.set(local, known);
    return known;
  };
  for (const site of releaseSites(body, hasDropImpl)) {
    const { operation, place, holding } = site;
    if (place.projections.length > 0) continue;
    if (operation === "Replace") {
      of(place.local.index).replaced.push(site);
      continue;
    }
    of(place.local.index).sites.push(site);
    if (holding === "Empty") continue;
    for (const source of waitingIn(body, movedInto, place.local.index)) {
      const { unwinding } = site;
      of(source.local.index).waiting.push({
        path: source.projections,
        unwinding,
      });
    }
  }
  return found;
}

/** What the releases find of the place at `path`. */
function holdingsOf(
  found: Found,
  path: readonly Projection[],
): ReadonlySet<Holding> {
  const holdings = new Set(found.sites.map((site) => holdingAt(site, path)));
  const waits = found.waiting.some(({ path: held }) => {
    const met = overlap(path, held);
    return met === "Inside" || met === "Same";
  });
  if (waits) holdings.add("Held");
  return holdings;
}

type ReleaseKind = "Direct" | "Guard" | "FlaggedGuard";

function kindOf(
  found: ReadonlySet<Holding>,
  reassignable: boolean,
): Option<ReleaseKind> {
  if (!found.has("Held") && !found.has("EmptyOnSomePaths")) return none();
  if (found.size > 1 || !found.has("Held")) {
    return some("FlaggedGuard");
  }
  if (reassignable) return some("Guard");
  return some("Direct");
}

/** Whether only a flag can tell an assignment if there is an old value to
 * release. */
function isUnsure(found: Found, path: readonly Projection[]): boolean {
  if (path.length > 0) return false;
  return found.replaced.some((site) => site.holding === "EmptyOnSomePaths");
}

function causeOf(found: Found, path: readonly Projection[]): FlagCause {
  if (isUnsure(found, path)) return "Paths";
  const ordinary = {
    replaced: found.replaced,
    sites: found.sites.filter((site) => !site.unwinding),
    waiting: found.waiting.filter((waited) => !waited.unwinding),
  };
  const kind = kindOf(holdingsOf(ordinary, path), false);
  if (isSome(kind) && kind.value === "FlaggedGuard") return "Paths";
  return "Throws";
}

interface Uses {
  readonly found: Found;
  readonly taken: readonly Taken[];
}

function releaseOf(
  { found, taken }: Uses,
  path: readonly Projection[],
  reassignable: boolean,
): Option<Release> {
  const held = kindOf(holdingsOf(found, path), reassignable);
  if (!isSome(held)) return none();
  if (held.value !== "FlaggedGuard" && !isUnsure(found, path)) {
    return some({ kind: held.value });
  }
  const clearedAt = takenAt(taken, path);
  // A flag nothing clears stays set. An error path from before the value was
  // stored is all that could ask for one.
  if (clearedAt.length === 0) {
    if (reassignable) return some({ kind: "Guard" });
    return some({ kind: "Direct" });
  }
  const cause = causeOf(found, path);
  return some({ kind: "FlaggedGuard", cause, clearedAt });
}

function flagOf(release: Release): Option<Flag> {
  if (release.kind !== "FlaggedGuard") return none();
  return some({ cause: release.cause, clearedAt: release.clearedAt });
}

interface Types {
  readonly needsDrop: NeedsDrop;
  readonly structs: ReadonlyMap<string, Semantics.StructDecl>;
}

interface Member {
  readonly projection: Projection;
  readonly type: Semantics.Type;
}

function declaredFields(
  body: Semantics.NamedFieldsBody | Semantics.TupleFieldsBody,
): readonly (readonly [string, Semantics.Type])[] {
  if (body.kind === "NamedFields") {
    return body.fields.map((field) => [field.name.text, field.type]);
  }
  return body.fields.map((field, at) => [String(at), field.type]);
}

/** The places a value is made of, in the order they are released. */
function membersOf(types: Types, type: Semantics.Type): readonly Member[] {
  if (type.kind === "ArrayType") {
    return Array.from({ length: type.length }, (_, position) => ({
      projection: { kind: "Element", position, indexed: false },
      type: type.elementType,
    }));
  }
  assert(type.kind === "StructType", "Expected a struct or an array");
  const decl = types.structs.get(type.name);
  assert(decl !== undefined && decl.body.kind !== "Unit", "Expected fields");
  const bindings = genericBindings(decl, type);
  return declaredFields(decl.body).map(([name, field]) => ({
    projection: { kind: "Field", name, owner: type },
    type: substituteGenericType(field, bindings),
  }));
}

interface Split {
  readonly types: Types;
  readonly uses: Uses;
  readonly moved: readonly (readonly Projection[])[];
}

/** What is left to release at `path`, splitting it where part of it moved. */
function partsAt(
  split: Split,
  path: readonly Projection[],
  type: Semantics.Type,
): readonly PlannedPart[] {
  if (!split.types.needsDrop(type)) return [];
  if (split.moved.some((part) => overlap(path, part) === "Holds")) {
    // What is taken from an enum is emptied, so the rest releases itself.
    if (type.kind === "EnumType") return wholeAt(split, path, type);
    return membersOf(split.types, type).flatMap((member) =>
      partsAt(split, [...path, member.projection], member.type),
    );
  }
  return wholeAt(split, path, type);
}

function wholeAt(
  split: Split,
  path: readonly Projection[],
  type: Semantics.Type,
): readonly PlannedPart[] {
  const release = releaseOf(split.uses, path, false);
  if (!isSome(release)) return [];
  const abstract = isAbstract(type);
  return [{ path, flag: flagOf(release.value), abstract }];
}

function releaseOfLocal(
  types: Types,
  body: Body,
  index: number,
  uses: Uses,
): Option<Release> {
  const { found } = uses;
  const moved = [
    ...found.sites.flatMap((site) => site.moved),
    ...found.waiting.map(({ path }) => path).filter((path) => path.length > 0),
  ];
  const type = body.locals[index]?.type;
  // What is taken from an enum or a `mut` binding is emptied, so the rest
  // releases itself.
  const reassignable = body.reassignable.has(index);
  const whole = moved.length === 0 || type?.kind === "EnumType" || reassignable;
  if (whole || type === undefined) return releaseOf(uses, [], reassignable);
  const parts = partsAt({ types, uses, moved }, [], type);
  if (parts.length === 0) return none();
  return some({ kind: "Parts", parts });
}

export interface DropContext {
  readonly decls: readonly (Semantics.StructDecl | Semantics.EnumDecl)[];
  readonly hasDropImpl: HasDropImpl;
}

/**
 * An unnamed local holds a parameter that was destructured, what a pattern
 * left behind, a discarded result, or a borrowed new value. Any other is a
 * temporary, which is not planned here.
 */
function isPlanned(body: Body, index: number, release: Release): boolean {
  const name = body.locals[index]?.name;
  if (name !== undefined && isSome(name)) return true;
  if (index > 0 && index <= body.parameterCount) return true;
  if (body.statementEnd.has(index) || body.extended.has(index)) return true;
  return release.kind === "Parts";
}

interface PlannedPending {
  /** The operands to hold, and whether each may have nothing to release. */
  readonly held: ReadonlyMap<number, boolean>;
  /** The operand after which all of them are handed over. */
  readonly passAt: number;
}

/** Every planned local of a program, by where it is declared. */
export interface DropPlan {
  readonly locals: ReadonlyMap<number, PlannedLocal>;
  /** Keyed by the assignment in the source. */
  readonly assignments: ReadonlyMap<number, PlannedReplacement>;
  /** Keyed by the call or literal whose operands they are. */
  readonly pending: ReadonlyMap<number, PlannedPending>;
  /** The moves out of an enum or a `mut` binding, which leave the slot they
   * take from empty. */
  readonly emptied: ReadonlySet<number>;
  /** The moves that mark or empty their place at once, ahead of an operand
   * that assigns over it. */
  readonly handedAtOnce: ReadonlySet<number>;
  /** Every place released through a runtime flag. */
  readonly flags: readonly FlaggedPlace[];
}

interface FlaggedPlace {
  /** The place as the source would name it. */
  readonly place: string;
  readonly declaredAt: number;
  readonly cause: FlagCause;
}

function flaggedPlaces(
  body: Body,
  { local, declaredAt, release }: PlannedLocal,
): readonly FlaggedPlace[] {
  const declared = body.locals[local.index]?.name ?? none();
  const name = unwrapSomeOr(declared, "the destructured value");
  if (release.kind === "FlaggedGuard") {
    return [{ place: name, declaredAt, cause: release.cause }];
  }
  if (release.kind !== "Parts") return [];
  return release.parts.flatMap(({ path, flag }): FlaggedPlace[] => {
    if (!isSome(flag)) return [];
    const place = [name, ...path.map(memberName)].join(".");
    return [{ place, declaredAt, cause: flag.value.cause }];
  });
}

function memberName(projection: Projection): string {
  if (projection.kind === "Field") return projection.name;
  assert(projection.kind === "Element", "Expected a field or an element");
  return String(projection.position);
}

interface PlannedReplacement {
  readonly old: OldValue;
  /** Where the local is declared whose flag says the new value is owned. */
  readonly flagged: Option<number>;
}

export function emptyPlan(): DropPlan {
  return {
    locals: new Map(),
    assignments: new Map(),
    pending: new Map(),
    emptied: new Set(),
    handedAtOnce: new Set(),
    flags: [],
  };
}

function replacementsIn(
  body: Body,
  hasDropImpl: HasDropImpl,
  planned: readonly PlannedLocal[],
): readonly (readonly [number, PlannedReplacement])[] {
  const flagged = new Map<number, number>(
    planned
      .filter((each) => each.release.kind === "FlaggedGuard")
      .map((each): [number, number] => [each.local.index, each.declaredAt]),
  );
  const sites = releaseSites(body, hasDropImpl).filter(
    (site) => site.operation === "Replace",
  );
  return sites.map((site): [number, PlannedReplacement] => {
    const { tokenId, place, holding } = site;
    const old = OLD_VALUE.get(holding);
    assert(old !== undefined, "Expected a plan for every holding");
    const whole = place.projections.length === 0;
    const declaredAt = whole ? flagged.get(place.local.index) : undefined;
    let flag: Option<number> = none();
    if (declaredAt !== undefined) flag = some(declaredAt);
    return [tokenId, { old, flagged: flag }];
  });
}

export function planProgram(
  bodies: readonly Body[],
  context: DropContext,
): DropPlan {
  const locals = new Map<number, PlannedLocal>();
  const assignments = new Map<number, PlannedReplacement>();
  const flags: FlaggedPlace[] = [];
  const pending = new Map<number, PlannedPending>();
  const emptied = new Set(bodies.flatMap(takenFromSlots));
  for (const body of bodies) {
    for (const [key, { held, passAt }] of body.pending) {
      const each = held.map(({ index, type }): [number, boolean] => [
        index,
        isAbstract(type),
      ]);
      pending.set(key, { held: new Map(each), passAt });
    }
    const planned = planDrops(body, context);
    for (const each of planned) {
      locals.set(each.declaredAt, each);
      flags.push(...flaggedPlaces(body, each));
    }
    const replaced = replacementsIn(body, context.hasDropImpl, planned);
    for (const [tokenId, each] of replaced) assignments.set(tokenId, each);
  }
  const handedAtOnce = new Set(
    bodies.flatMap((each) => [...each.handedAtOnce]),
  );
  return { locals, assignments, pending, emptied, handedAtOnce, flags };
}

export function planDrops(
  body: Body,
  { decls, hasDropImpl }: DropContext,
): readonly PlannedLocal[] {
  const types = {
    needsDrop: needsDropIn(decls, hasDropImpl),
    structs: structsByName(decls),
  };
  const found = foundPerLocal(body, hasDropImpl);
  const moves = movesIn(body);
  return body.locals.flatMap((local, index): PlannedLocal[] => {
    const releases = found.get(index);
    if (releases === undefined) return [];
    const uses = { found: releases, taken: moves.get(index) ?? [] };
    const release = releaseOfLocal(types, body, index, uses);
    if (!isSome(release) || !isPlanned(body, index, release.value)) return [];
    const { declaredAt } = local;
    assert(isSome(declaredAt), "Expected a planned local to be declared");
    const planned = {
      local: localId(index),
      declaredAt: declaredAt.value,
      abstract: isAbstract(local.type),
      endsWithStatement: body.statementEnd.has(index),
      reached: body.reached.has(index),
    };
    return [{ ...planned, release: release.value }];
  });
}

export interface PlannedAssignment {
  /** The assignment in the source. */
  readonly tokenId: number;
  readonly old: OldValue;
}

export function planAssignments(
  body: Body,
  hasDropImpl: HasDropImpl,
): readonly PlannedAssignment[] {
  return releaseSites(body, hasDropImpl)
    .filter((site) => site.operation === "Replace")
    .map(({ tokenId, holding }) => {
      const old = OLD_VALUE.get(holding);
      assert(old !== undefined, "Expected a plan for every holding");
      return { tokenId, old };
    })
    .sort((left, right) => left.tokenId - right.tokenId);
}
