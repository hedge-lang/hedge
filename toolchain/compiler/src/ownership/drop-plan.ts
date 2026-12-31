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
} from "../mir/ast.js";
import { isSome, none, some, type Option } from "../option.js";
import type * as Semantics from "../semantics/ast.js";
import { releaseSites, type Holding } from "./move-analysis.js";

type Release =
  | { readonly kind: "Direct" }
  /** Releases whatever a `mut` binding holds by then. */
  | { readonly kind: "Guard" }
  /** Whether it is still held depends on which release is reached. */
  | { readonly kind: "FlaggedGuard" };

export interface PlannedLocal {
  readonly local: LocalId;
  readonly release: Release;
}

/**
 * The temporaries a named value waits in until something takes it, against its
 * local. The value stays with the name until then, so releasing the temporary
 * releases it. The result is not one: a value moved there has left its name.
 */
function waitingIn(body: Body): ReadonlyMap<number, number> {
  const waiting = body.blocks
    .flatMap((block) => block.statements)
    .flatMap((statement): [number, number][] => {
      if (statement.kind !== "Assign" || statement.value.kind !== "Use") {
        return [];
      }
      const { operand } = statement.value;
      if (operand.kind !== "Move") return [];
      const from = operand.place;
      const into = statement.place;
      if (from.projections.length > 0 || into.projections.length > 0) return [];
      if (isSameLocal(into.local, RETURN_LOCAL)) return [];
      const temporary = body.locals[into.local.index]?.name;
      if (temporary === undefined || isSome(temporary)) return [];
      return [[into.local.index, from.local.index]];
    });
  return new Map(waiting);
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

export function planDrops(
  body: Body,
  hasDropImpl: (type: Semantics.StructType) => boolean,
): readonly PlannedLocal[] {
  const waiting = waitingIn(body);
  /** What the releases of each local find. */
  const found = new Map<number, Set<Holding>>();
  const record = (local: number, holding: Holding): void => {
    found.set(local, (found.get(local) ?? new Set<Holding>()).add(holding));
  };
  for (const { operation, place, holding } of releaseSites(body, hasDropImpl)) {
    if (operation !== "Drop" || place.projections.length > 0) continue;
    record(place.local.index, holding);
    const source = waiting.get(place.local.index);
    if (source !== undefined && holding !== "Empty") record(source, "Held");
  }
  return body.locals.flatMap((local, index): PlannedLocal[] => {
    if (!isSome(local.name)) return [];
    const release = releaseOf(
      found.get(index) ?? new Set(),
      body.reassignable.has(index),
    );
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
  hasDropImpl: (type: Semantics.StructType) => boolean,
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
