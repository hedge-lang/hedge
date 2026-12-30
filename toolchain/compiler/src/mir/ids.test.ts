import type * as Semantics from "../semantics/ast.js";
import { describe, expect, it } from "vitest";

import {
  isSamePlace,
  localId,
  type BlockId,
  type LocalId,
  type Place,
  type Projection,
} from "./ast.js";
import type { Label } from "./builder.js";

/** The type check does the asserting, through each directive. */
describe("keeping MIR ids apart", (): void => {
  it("rejects a plain number where a local id is expected", (): void => {
    // @ts-expect-error a plain number does not name a local
    const local: LocalId = 1;
    expect(local).toBeDefined();
  });

  it("rejects a plain number where a block id is expected", (): void => {
    // @ts-expect-error a plain number does not name a block
    const block: BlockId = 1;
    expect(block).toBeDefined();
  });

  it("rejects a block id where a local id is expected", (): void => {
    const asLocal = (block: BlockId): LocalId => {
      // @ts-expect-error a block id does not name a local
      return block;
    };
    expect(asLocal).toBeDefined();
  });

  it("rejects a plain number where a label is expected", (): void => {
    // @ts-expect-error a plain number does not name a label
    const label: Label = 1;
    expect(label).toBeDefined();
  });

  it("rejects a label where a block id is expected", (): void => {
    const asBlock = (label: Label): BlockId => {
      // @ts-expect-error a label does not name a placed block
      return label;
    };
    expect(asBlock).toBeDefined();
  });

  it("rejects a block id where a label is expected", (): void => {
    const asLabel = (block: BlockId): Label => {
      // @ts-expect-error a placed block is not a label
      return block;
    };
    expect(asLabel).toBeDefined();
  });

  it("rejects a local id where a block id is expected", (): void => {
    const asBlock = (local: LocalId): BlockId => {
      // @ts-expect-error a local id does not name a block
      return local;
    };
    expect(asBlock).toBeDefined();
  });

  it("rejects a local id where a label is expected", (): void => {
    const asLabel = (local: LocalId): Label => {
      // @ts-expect-error a local id is not a label
      return local;
    };
    expect(asLabel).toBeDefined();
  });

  it("rejects a label where a local id is expected", (): void => {
    const asLocal = (label: Label): LocalId => {
      // @ts-expect-error a label does not name a local
      return label;
    };
    expect(asLocal).toBeDefined();
  });
});

describe("isSamePlace", (): void => {
  const place = (...projections: Projection[]): Place => ({
    local: localId(1),
    projections,
  });
  const owner: Semantics.Type = { kind: "UnitType", tokenId: 0 };
  const each: Projection[] = [
    { kind: "Field", name: "a", owner },
    { kind: "Field", name: "b", owner },
    { kind: "Variant", name: "a" },
    { kind: "Deref" },
    { kind: "Range", start: 0, end: 1 },
    { kind: "Range", start: 0, end: 2 },
    { kind: "Range", start: 1, end: 2 },
    { kind: "Element", position: 0, indexed: false },
    { kind: "Element", position: 1, indexed: false },
    { kind: "Index", index: localId(0) },
    { kind: "Index", index: localId(1) },
  ];

  it("matches a projection with itself and no other", (): void => {
    const matches = each.map((left) =>
      each.filter((right) => isSamePlace(place(left), place(right))),
    );

    expect(matches).toEqual(each.map((projection) => [projection]));
  });

  it("tells apart places that differ in local or length", (): void => {
    const other: Place = { local: localId(2), projections: [] };

    expect(isSamePlace(place(), other)).toBe(false);
    expect(isSamePlace(place(), place({ kind: "Deref" }))).toBe(false);
    expect(isSamePlace(place({ kind: "Deref" }), place())).toBe(false);
  });
});
