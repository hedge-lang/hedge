/** The places a value may not be moved out of. */

import type { DiagnosticKind } from "../diagnostics/index.js";
import type { Body, Place, Projection } from "../mir/ast.js";
import { isSome, none, some, type Option } from "../option.js";
import type * as Semantics from "../semantics/ast.js";
import { bareTypeName } from "../semantics/names.js";

export type HasDropImpl = (type: Semantics.StructType) => boolean;

function isIndexed(projection: Projection): boolean {
  if (projection.kind === "Index") return true;
  return projection.kind === "Element" && projection.indexed;
}

/** `name.field[_]`. A value with no name of its own leaves the fields. */
function written(name: string, path: readonly Projection[]): string {
  let text = name;
  for (const projection of path) {
    if (isIndexed(projection)) text += "[_]";
    else if (projection.kind === "Element") text += `.${projection.position}`;
    else if (projection.kind === "Range") text += "[..]";
    else if (projection.kind === "Field") {
      text += text === "" ? projection.name : `.${projection.name}`;
    }
  }
  return text;
}

/** The position of the innermost reference gone through, or -1. */
function lastDeref(path: readonly Projection[]): number {
  let at = -1;
  path.forEach((each, index) => {
    if (each.kind === "Deref") at = index;
  });
  return at;
}

/** An element picked by an index, or anything behind a reference, stays. */
function borrowedRejection(
  name: string,
  path: readonly Projection[],
): Option<DiagnosticKind> {
  const last = path.at(-1);
  if (last !== undefined && isIndexed(last)) {
    const place = written(name, path);
    return some({ kind: "OwnCannotMoveOutOfElement", place });
  }
  const through = lastDeref(path);
  const after = path.slice(through + 1);
  const fields =
    after.length > 0 && after.every((each) => each.kind === "Field");
  if (path.some(isIndexed) || (through >= 0 && fields)) {
    const place = written(name, path);
    return some({ kind: "OwnCannotMoveOutBorrowInstead", place });
  }
  if (through < 0) return none();
  const place = `\`*${written(name, path.slice(0, through))}\``;
  return some({ kind: "OwnCannotMoveOutOfReference", place });
}

/** The outermost struct with a `Drop` impl that `path` reaches inside. */
function dropOwner(
  path: readonly Projection[],
  hasDropImpl: HasDropImpl,
): Semantics.StructType | undefined {
  for (const projection of path) {
    if (projection.kind !== "Field") continue;
    const { owner } = projection;
    if (owner.kind === "StructType" && hasDropImpl(owner)) return owner;
  }
  return undefined;
}

/** Why moving out of `place` is not allowed, if it is not. */
export function moveRejection(
  body: Body,
  place: Place,
  hasDropImpl: HasDropImpl,
): Option<DiagnosticKind> {
  const { projections, guardName } = place;
  if (guardName !== undefined) {
    return some({ kind: "OwnCannotMoveInGuard", name: guardName });
  }
  if (projections.length === 0) return none();
  const local = body.locals[place.local.index];
  const declared = local?.name ?? none();
  const name = isSome(declared) ? declared.value : "";
  const borrowed = borrowedRejection(name, projections);
  if (isSome(borrowed)) return borrowed;
  const owner = dropOwner(projections, hasDropImpl);
  if (owner !== undefined) {
    return some({
      kind: "OwnCannotMoveOutOfDropType",
      place: written(name, projections),
      typeName: bareTypeName(owner.name),
    });
  }
  if (name === "" || !body.reassignable.has(place.local.index)) return none();
  return some({
    kind: "OwnCannotMoveOutOfMutBinding",
    place: written(name, projections),
    name,
  });
}
