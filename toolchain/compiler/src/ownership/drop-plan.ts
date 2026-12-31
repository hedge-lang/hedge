/**
 * @module
 *
 * How each owning local of a body is released, read off its MIR.
 */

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
import { isSome, none, some, type Option } from "../option.js";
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

function isAbstract(type: Semantics.Type): boolean {
  return type.kind === "NamedType" || type.kind === "Projection";
}

interface Waited {
  readonly path: readonly Projection[];
  readonly unwinding: boolean;
}

/** What the releases of one local find. */
interface Found {
  readonly sites: ReleaseSite[];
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
    const known = found.get(local) ?? { sites: [], waiting: [] };
    found.set(local, known);
    return known;
  };
  for (const site of releaseSites(body, hasDropImpl)) {
    const { operation, place, holding } = site;
    if (operation !== "Drop" || place.projections.length > 0) continue;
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

function causeOf(found: Found, path: readonly Projection[]): FlagCause {
  const ordinary = {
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
  const kind = kindOf(holdingsOf(found, path), reassignable);
  if (!isSome(kind)) return none();
  if (kind.value !== "FlaggedGuard") return some({ kind: kind.value });
  const cause = causeOf(found, path);
  const clearedAt = takenAt(taken, path);
  return some({ kind: kind.value, cause, clearedAt });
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
    // Which payload is left of an enum is known only where it is matched.
    if (type.kind === "EnumType") return [];
    return membersOf(split.types, type).flatMap((member) =>
      partsAt(split, [...path, member.projection], member.type),
    );
  }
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
  if (moved.length === 0 || type === undefined) {
    return releaseOf(uses, [], body.reassignable.has(index));
  }
  const parts = partsAt({ types, uses, moved }, [], type);
  if (parts.length === 0) return none();
  return some({ kind: "Parts", parts });
}

export interface DropContext {
  readonly decls: readonly (Semantics.StructDecl | Semantics.EnumDecl)[];
  readonly hasDropImpl: HasDropImpl;
}

/**
 * An unnamed local holds a parameter that was destructured, or what a pattern
 * left behind. Any other is a temporary, which is not planned here.
 */
function isPlanned(body: Body, index: number, release: Release): boolean {
  const name = body.locals[index]?.name;
  if (name !== undefined && isSome(name)) return true;
  if (index > 0 && index <= body.parameterCount) return true;
  return release.kind === "Parts";
}

/** Every planned local of a program, by where it is declared. */
export type DropPlan = ReadonlyMap<number, PlannedLocal>;

export function planProgram(
  bodies: readonly Body[],
  context: DropContext,
): DropPlan {
  return new Map(
    bodies.flatMap((body) =>
      planDrops(body, context).map((planned): [number, PlannedLocal] => [
        planned.declaredAt,
        planned,
      ]),
    ),
  );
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
    };
    return [{ ...planned, release: release.value }];
  });
}

type OldValue = "Release" | "Keep" | "ReleaseIfHeld";

export interface PlannedAssignment {
  /** The assignment in the source. */
  readonly tokenId: number;
  readonly old: OldValue;
}

const OLD_VALUE: ReadonlyMap<Holding, OldValue> = new Map<Holding, OldValue>([
  ["Held", "Release"],
  ["Empty", "Keep"],
  ["EmptyOnSomePaths", "ReleaseIfHeld"],
]);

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
