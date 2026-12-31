/** Which parts of a local have been moved out, and what using a place hits. */

import { assertNever } from "../assert.js";
import type { Projection } from "../mir/ast.js";

export interface MovedPart {
  readonly path: readonly Projection[];
  readonly tokenId: number;
  /** Moved on every path leading here, not only on some. */
  readonly onEveryPath: boolean;
}

/**
 * How a used place meets a moved one: not at all, by holding it, by sitting
 * inside it, or by being it.
 */
export type Overlap = "Apart" | "Holds" | "Inside" | "Same";

/** How one projection of the used place compares with one of the moved. */
type Step = "Apart" | "Along" | "Unsure";

function along(same: boolean): Step {
  if (same) return "Along";
  return "Apart";
}

function rangeStep(start: number, end: number, moved: Projection): Step {
  if (moved.kind === "Element") {
    if (start <= moved.position && moved.position < end) return "Unsure";
    return "Apart";
  }
  if (moved.kind !== "Range") return "Apart";
  if (start === moved.start && end === moved.end) return "Along";
  if (start < moved.end && moved.start < end) return "Unsure";
  return "Apart";
}

function elementStep(position: number, moved: Projection): Step {
  if (moved.kind === "Element") return along(position === moved.position);
  if (moved.kind !== "Range") return "Apart";
  return along(moved.start <= position && position < moved.end);
}

function step(used: Projection, moved: Projection): Step {
  // A computed index may name any element.
  if (used.kind === "Index" || moved.kind === "Index") return "Unsure";
  switch (used.kind) {
    case "Field":
    case "Variant":
      return along(moved.kind === used.kind && moved.name === used.name);
    case "Deref":
      return along(moved.kind === "Deref");
    case "Element":
      return elementStep(used.position, moved);
    case "Range":
      return rangeStep(used.start, used.end, moved);
    default:
      return assertNever(used);
  }
}

export function overlap(
  used: readonly Projection[],
  moved: readonly Projection[],
): Overlap {
  for (const [at, projection] of used.entries()) {
    const other = moved[at];
    if (other === undefined) return "Inside";
    const next = step(projection, other);
    if (next === "Apart") return "Apart";
    if (next === "Unsure") return "Holds";
  }
  if (moved.length > used.length) return "Holds";
  return "Same";
}

/** `name.field.0`, as far as the path says which part it means. */
export function describePath(
  name: string,
  path: readonly Projection[],
): string {
  let described = name;
  for (const projection of path) {
    if (projection.kind === "Index" || projection.kind === "Range") break;
    if (projection.kind === "Field") described += `.${projection.name}`;
    if (projection.kind === "Element") described += `.${projection.position}`;
  }
  return described;
}
