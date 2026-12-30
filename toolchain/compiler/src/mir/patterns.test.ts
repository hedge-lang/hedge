import { describe, expect, it } from "vitest";

import { localId } from "./ast.js";
import { eachName, type Alternative } from "./patterns.js";

describe("eachName", (): void => {
  it("splits a choice binding thousands of names without slowing with their square", (): void => {
    const count = 20_000;
    const names = Array.from({ length: count }, (_, at) => `x${at}`);
    const alternative = (variant: string): Alternative => ({
      tests: [],
      bindings: names.map((name, at) => ({
        kind: "Name",
        tokenId: at,
        name,
        type: { kind: "PrimitiveI32Type" },
        place: {
          local: localId(1),
          projections: [{ kind: "Variant", name: variant }],
        },
        byReference: false,
        mutable: false,
        alsoNamedBy: [],
      })),
    });
    const alternatives = [alternative("A"), alternative("B")];
    const started = Date.now();
    const split = eachName([{ kind: "Select", choice: "0", alternatives }]);

    expect(split).toHaveLength(count);
    // Far above what linear work takes on a slow machine, and far below what
    // quadratic work takes on a fast one.
    expect(Date.now() - started).toBeLessThan(3000);
  }, 60_000);
});
