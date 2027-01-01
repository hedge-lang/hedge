import { describe, expect, it } from "vitest";

import { none } from "../option.js";
import type * as Semantics from "../semantics/ast.js";
import {
  type BasicBlock,
  type Body,
  type Operand,
  type Place,
  type Statement,
  type Terminator,
  blockId,
  localId,
} from "./ast.js";
import { verifyBody } from "./verify.js";

const RETURN: Terminator = { kind: "Return", tokenId: 0 };
const RESUME: Terminator = { kind: "Resume", tokenId: 0 };
const ONE: Operand = { kind: "Const", value: "1" };

function local(id: number): Place {
  return { local: localId(id), projections: [] };
}

function copy(place: Place): Operand {
  return { kind: "Copy", tokenId: 0, place };
}

function assign(place: Place, operand: Operand): Statement {
  return {
    kind: "Assign",
    tokenId: 0,
    place,
    value: { kind: "Use", operand },
  };
}

function end(id: number): Statement {
  return { kind: "ScopeEnd", tokenId: 0, local: localId(id) };
}

function goto(target: number): Terminator {
  return { kind: "Goto", tokenId: 0, target: blockId(target) };
}

function branch(whenTrue: number, whenFalse: number): Terminator {
  return {
    kind: "Branch",
    tokenId: 0,
    condition: ONE,
    whenTrue: blockId(whenTrue),
    whenFalse: blockId(whenFalse),
  };
}

function block(
  statements: readonly Statement[],
  terminator: Terminator,
): BasicBlock {
  return { statements, terminator };
}

/** A body with the result `_0` and one other local, `_1`. */
function body(blocks: readonly BasicBlock[]): Body {
  const unit: Semantics.Type = { kind: "UnitType", tokenId: 0 };
  return {
    name: "f",
    tokenId: 0,
    locals: [
      { name: none(), type: unit, declaredAt: none() },
      { name: none(), type: unit, declaredAt: none() },
    ],
    parameterCount: 0,
    reassignable: new Set(),
    statementEnd: new Set(),
    handedAtOnce: new Set(),
    extended: new Set(),
    reached: new Set(),
    pending: new Map(),
    blocks,
  };
}

describe("verifying a MIR body", (): void => {
  it("accepts a body whose targets and locals all exist", (): void => {
    expect(
      verifyBody(body([block([assign(local(1), ONE), end(1)], RETURN)])),
    ).toEqual([]);
  });

  it("rejects a jump to a block that does not exist", (): void => {
    expect(verifyBody(body([block([], goto(4))]))).toEqual([
      "bb0: there is no bb4",
    ]);
  });

  it("rejects each missing side of a branch and of a pattern test", (): void => {
    const test: Terminator = {
      kind: "Test",
      tokenId: 0,
      place: local(1),
      test: { kind: "Variant", name: "A" },
      whenTrue: blockId(7),
      whenFalse: blockId(8),
    };
    expect(
      verifyBody(body([block([], branch(1, 5)), block([], test)])),
    ).toEqual([
      "bb0: there is no bb5",
      "bb1: there is no bb7",
      "bb1: there is no bb8",
    ]);
  });

  it("rejects a cleanup edge to a block that does not exist", (): void => {
    const drop: Terminator = {
      kind: "MayThrow",
      operation: { kind: "Drop", tokenId: 0, place: local(1) },
      target: blockId(1),
      unwind: blockId(9),
    };
    expect(verifyBody(body([block([], drop), block([], RETURN)]))).toEqual([
      "bb0: there is no bb9",
    ]);
  });

  it("rejects a use of a local that does not exist", (): void => {
    expect(
      verifyBody(body([block([assign(local(1), copy(local(3)))], RETURN)])),
    ).toEqual(["bb0: there is no _3"]);
  });

  it("rejects a computed index held in a local that does not exist", (): void => {
    const indexed: Place = {
      local: localId(1),
      projections: [{ kind: "Index", index: localId(6) }],
    };
    expect(
      verifyBody(body([block([assign(local(0), copy(indexed))], RETURN)])),
    ).toEqual(["bb0: there is no _6"]);
  });

  it("rejects a read of a local after its scope has ended", (): void => {
    expect(
      verifyBody(
        body([
          block([end(1)], goto(1)),
          block([assign(local(0), copy(local(1)))], RETURN),
        ]),
      ),
    ).toEqual(["bb1: _1 is used after its scope ended"]);
  });

  it("rejects a use when the scope ended on only one of the paths to it", (): void => {
    expect(
      verifyBody(
        body([
          block([], branch(1, 2)),
          block([end(1)], goto(3)),
          block([], goto(3)),
          block([assign(local(0), copy(local(1)))], RETURN),
        ]),
      ),
    ).toEqual(["bb3: _1 is used after its scope ended"]);
  });

  it("accepts a local that is assigned again after its scope ended", (): void => {
    expect(
      verifyBody(
        body([
          block(
            [end(1), assign(local(1), ONE), assign(local(0), copy(local(1)))],
            RETURN,
          ),
        ]),
      ),
    ).toEqual([]);
  });

  it("does not count a call as assigning its result when it throws", (): void => {
    const call: Terminator = {
      kind: "MayThrow",
      operation: {
        kind: "Call",
        tokenId: 0,
        destination: local(1),
        callee: { kind: "Const", value: "g" },
        arguments: [],
      },
      target: blockId(1),
      unwind: blockId(2),
    };
    expect(
      verifyBody(
        body([
          block([end(1)], call),
          block([assign(local(0), copy(local(1)))], RETURN),
          block([assign(local(0), copy(local(1)))], RESUME),
        ]),
      ),
    ).toEqual(["bb2: _1 is used after its scope ended"]);
  });

  it("rejects a call through a local that does not exist", (): void => {
    const call: Terminator = {
      kind: "MayThrow",
      operation: {
        kind: "Call",
        tokenId: 0,
        destination: local(1),
        callee: copy(local(5)),
        arguments: [],
      },
      target: blockId(1),
      unwind: blockId(1),
    };
    expect(verifyBody(body([block([], call), block([], RETURN)]))).toEqual([
      "bb0: there is no _5",
    ]);
  });

  it("rejects a body with no blocks", (): void => {
    expect(verifyBody(body([]))).toEqual(["there is no bb0"]);
  });
});

describe("verifying what a return reads", (): void => {
  it("rejects a return whose result local has ended or does not exist", (): void => {
    expect(verifyBody(body([block([end(0)], RETURN)]))).toEqual([
      "bb0: _0 is used after its scope ended",
    ]);
    const resultless = { ...body([block([], RETURN)]), locals: [] };
    expect(verifyBody(resultless)).toEqual(["bb0: there is no _0"]);
  });
});
