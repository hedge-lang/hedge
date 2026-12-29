import { describe, expect, it } from "vitest";

import { assert } from "../assert.js";
import { analyzeSource } from "../testing/analyze-source.js";
import { needsDropIn } from "./needs-drop.js";
import { collectTypeDecls } from "./walk.js";

describe("asking whether a type needs dropping", (): void => {
  it("looks into each declaration of a repeatedly nested struct once", (): void => {
    const { program } = analyzeSource(
      "struct S0 {} struct S1 { a: S0, b: S0 } struct S2 { a: S1, b: S1 } struct S3 { a: S2, b: S2 } struct S4 { a: S3, b: S3 } struct S5 { a: S4, b: S4 } struct S6 { a: S5, b: S5 } struct S7 { a: S6, b: S6 } struct S8 { a: S7, b: S7 } struct S9 { a: S8, b: S8 } struct S10 { a: S9, b: S9 } struct S11 { a: S10, b: S10 } struct S12 { a: S11, b: S11 }",
    );
    const decls = collectTypeDecls(program);
    let asked = 0;
    const needsDrop = needsDropIn(decls, () => {
      asked += 1;
      return false;
    });
    const last = decls.find((decl) => decl.name.text === "S12");
    assert(last !== undefined, "Expected the last struct");
    expect(needsDrop(last.type)).toBe(false);
    expect(asked).toBeLessThan(40);
  });

  it("answers the same for recursive types whichever is asked first", (): void => {
    const { program } = analyzeSource(
      "trait Drop { fn drop(&mut self); } struct D {} impl Drop for D { fn drop(&mut self) {} } struct A { b: [B; 1], d: D } struct B { a: [A; 1] }",
    );
    const decls = collectTypeDecls(program);
    const needsDrop = needsDropIn(decls, (type) => type.name.endsWith("D"));
    const answers = decls.map((decl) => needsDrop(decl.type));
    expect(answers).toEqual([true, true, true]);
  });
});
