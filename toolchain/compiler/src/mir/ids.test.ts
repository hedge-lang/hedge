import { describe, expect, it } from "vitest";

import type { BlockId, LocalId } from "./ast.js";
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
