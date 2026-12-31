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
  type Body,
  type LocalId,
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
  releaseSites,
  type Holding,
  type ReleaseSite,
} from "./move-analysis.js";
import { overlap } from "./moved-parts.js";

type HasDropImpl = (type: Semantics.StructType) => boolean;

type Release =
  | { readonly kind: "Direct" }
  /** Releases whatever a `mut` binding holds by then. */
  | { readonly kind: "Guard" }
  /** Whether it is still held depends on which release is reached. */
  | { readonly kind: "FlaggedGuard" }
  /** What is left of a value that has had places moved out of it. */
  | { readonly kind: "Parts"; readonly parts: readonly PlannedPart[] };

interface PlannedPart {
  readonly path: readonly Projection[];
  /** Held at only some of the releases. */
  readonly flagged: boolean;
}

export interface PlannedLocal {
  readonly local: LocalId;
  readonly release: Release;
}

interface WaitingPlace {
  readonly local: number;
  readonly path: readonly Projection[];
}

/**
 * The temporaries a named value, or a part of one, waits in until something
 * takes it. It stays with the name until then, so releasing the temporary
 * releases it. The result is not one: a value moved there has left its name.
 */
function waitingIn(body: Body): ReadonlyMap<number, WaitingPlace> {
  const waiting = body.blocks
    .flatMap((block) => block.statements)
    .flatMap((statement): [number, WaitingPlace][] => {
      if (statement.kind !== "Assign" || statement.value.kind !== "Use") {
        return [];
      }
      const { operand } = statement.value;
      if (operand.kind !== "Move") return [];
      const from = operand.place;
      const into = statement.place;
      if (into.projections.length > 0) return [];
      if (isSameLocal(into.local, RETURN_LOCAL)) return [];
      const temporary = body.locals[into.local.index]?.name;
      if (temporary === undefined || isSome(temporary)) return [];
      const source = { local: from.local.index, path: from.projections };
      return [[into.local.index, source]];
    });
  return new Map(waiting);
}

/** What the releases of one local find. */
interface Found {
  readonly sites: ReleaseSite[];
  /** The places a temporary still held for it when released. */
  readonly waiting: (readonly Projection[])[];
}

function foundPerLocal(
  body: Body,
  hasDropImpl: HasDropImpl,
): ReadonlyMap<number, Found> {
  const waiting = waitingIn(body);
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
    const source = waiting.get(place.local.index);
    if (source !== undefined && holding !== "Empty") {
      of(source.local).waiting.push(source.path);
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
  const waits = found.waiting.some((held) => {
    const met = overlap(path, held);
    return met === "Inside" || met === "Same";
  });
  if (waits) holdings.add("Held");
  return holdings;
}

function releaseOf(
  found: ReadonlySet<Holding>,
  reassignable: boolean,
): Option<Release> {
  if (!found.has("Held") && !found.has("EmptyOnSomePaths")) return none();
  if (found.size > 1 || !found.has("Held")) {
    return some({ kind: "FlaggedGuard" });
  }
  if (reassignable) return some({ kind: "Guard" });
  return some({ kind: "Direct" });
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
  readonly found: Found;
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
    return membersOf(split.types, type).flatMap((member) =>
      partsAt(split, [...path, member.projection], member.type),
    );
  }
  const release = releaseOf(holdingsOf(split.found, path), false);
  if (!isSome(release)) return [];
  return [{ path, flagged: release.value.kind === "FlaggedGuard" }];
}

function releaseOfLocal(
  types: Types,
  body: Body,
  index: number,
  found: Found,
): Option<Release> {
  const moved = [
    ...found.sites.flatMap((site) => site.moved),
    ...found.waiting.filter((path) => path.length > 0),
  ];
  const type = body.locals[index]?.type;
  if (moved.length === 0 || type === undefined) {
    return releaseOf(holdingsOf(found, []), body.reassignable.has(index));
  }
  const parts = partsAt({ types, found, moved }, [], type);
  if (parts.length === 0) return none();
  return some({ kind: "Parts", parts });
}

export interface DropContext {
  readonly decls: readonly (Semantics.StructDecl | Semantics.EnumDecl)[];
  readonly hasDropImpl: HasDropImpl;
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
  return body.locals.flatMap((local, index): PlannedLocal[] => {
    const releases = found.get(index);
    if (!isSome(local.name) || releases === undefined) return [];
    const release = releaseOfLocal(types, body, index, releases);
    if (!isSome(release)) return [];
    return [{ local: localId(index), release: release.value }];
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
