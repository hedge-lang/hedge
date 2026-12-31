/** Checks that a body hangs together: every block and local it names exists,
 * and no local is used once its scope has ended. Whether a local has been
 * assigned before a use is left to move analysis. */

import { assertNever } from "../assert.js";
import { isSome, none, some, type Option } from "../option.js";
import {
  RETURN_LOCAL,
  type BasicBlock,
  type Body,
  type Fields,
  type LocalId,
  type Operand,
  type Operation,
  type Place,
  type Rvalue,
  type Statement,
  type Terminator,
  blockId,
  type BlockId,
} from "./ast.js";

/** The places a step reads, and the one it then writes. */
interface Effect {
  readonly reads: readonly Place[];
  readonly written: Option<Place>;
}

export interface Edge {
  readonly target: BlockId;
  /** Written only if control takes this edge. */
  readonly written: Option<Place>;
}

/** The positions of the locals whose scope has ended on some path to a point. */
type Ended = ReadonlySet<number>;

function reading(places: readonly Place[]): Effect {
  return { reads: places, written: none() };
}

function operandPlaces(operands: readonly Operand[]): Place[] {
  return operands.flatMap((operand) => {
    if (operand.kind === "Const") return [];
    return [operand.place];
  });
}

function fieldPlaces(fields: Fields): Place[] {
  if (fields.kind === "Unit") return [];
  if (fields.kind === "Tuple") return operandPlaces(fields.operands);
  return operandPlaces(fields.fields.map((field) => field.operand));
}

function rvaluePlaces(value: Rvalue): Place[] {
  switch (value.kind) {
    case "Use":
    case "Unary":
    case "OrderingTest":
      return operandPlaces([value.operand]);
    case "Repeat":
      return operandPlaces([value.value]);
    case "Binary":
      return operandPlaces([value.left, value.right]);
    case "Array":
    case "Tuple":
      return operandPlaces(value.elements);
    case "Range":
      return operandPlaces(
        [value.start, value.end].filter(isSome).map((bound) => bound.value),
      );
    case "Ref":
      return [value.place];
    case "Construct":
      return fieldPlaces(value.fields);
    default:
      return assertNever(value);
  }
}

function operationEffect(operation: Operation): Effect {
  switch (operation.kind) {
    case "Drop":
    case "Check":
      return reading([operation.place]);
    case "Replace":
      return reading([operation.place, ...operandPlaces([operation.value])]);
    case "Assign":
      return {
        reads: rvaluePlaces(operation.value),
        written: some(operation.place),
      };
    case "Call":
      return {
        reads: operandPlaces([operation.callee, ...operation.arguments]),
        written: some(operation.destination),
      };
    default:
      return assertNever(operation);
  }
}

/** What a terminator reads before control leaves its block. */
function terminatorReads(terminator: Terminator): readonly Place[] {
  switch (terminator.kind) {
    case "Branch":
      return operandPlaces([terminator.condition]);
    case "Test":
      return [terminator.place];
    case "MayThrow":
      return operationEffect(terminator.operation).reads;
    case "Return":
      return [{ local: RETURN_LOCAL, projections: [] }];
    case "Goto":
    case "Resume":
      return [];
    default:
      return assertNever(terminator);
  }
}

export function edges(terminator: Terminator): readonly Edge[] {
  const plain = (target: BlockId): Edge => ({ target, written: none() });
  switch (terminator.kind) {
    case "Goto":
      return [plain(terminator.target)];
    case "Branch":
    case "Test":
      return [plain(terminator.whenTrue), plain(terminator.whenFalse)];
    case "MayThrow": {
      const { written } = operationEffect(terminator.operation);
      return [{ target: terminator.target, written }, plain(terminator.unwind)];
    }
    case "Return":
    case "Resume":
      return [];
    default:
      return assertNever(terminator);
  }
}

/** The locals a place needs to be live: its index locals, and its own unless
 * it is being written whole. */
function needed(place: Place, written: boolean): LocalId[] {
  const locals = place.projections.flatMap((projection) => {
    if (projection.kind !== "Index") return [];
    return [projection.index];
  });
  if (!written || place.projections.length > 0) locals.push(place.local);
  return locals;
}

function revive(ended: Set<number>, written: Option<Place>): void {
  if (isSome(written) && written.value.projections.length === 0) {
    ended.delete(written.value.local.index);
  }
}

function statementEffect(statement: Statement): Effect {
  if (statement.kind === "ScopeEnd") return reading([]);
  if (statement.kind === "Read" || statement.kind === "WriteInto") {
    return reading([statement.place]);
  }
  return {
    reads: rvaluePlaces(statement.value),
    written: some(statement.place),
  };
}

/** Runs a block from `entry`, collecting the ended locals it uses. */
function run(
  block: BasicBlock,
  entry: Ended,
): { readonly ended: Set<number>; readonly used: LocalId[] } {
  const ended = new Set(entry);
  const used: LocalId[] = [];
  const step = (effect: Effect): void => {
    const locals = effect.reads.flatMap((place) => needed(place, false));
    if (isSome(effect.written)) {
      locals.push(...needed(effect.written.value, true));
    }
    used.push(...locals.filter((local) => ended.has(local.index)));
  };
  for (const statement of block.statements) {
    const effect = statementEffect(statement);
    step(effect);
    revive(ended, effect.written);
    if (statement.kind === "ScopeEnd") ended.add(statement.local.index);
  }
  step(reading(terminatorReads(block.terminator)));
  for (const edge of edges(block.terminator)) {
    if (isSome(edge.written)) {
      const written = needed(edge.written.value, true);
      used.push(...written.filter((local) => ended.has(local.index)));
    }
  }
  return { ended, used };
}

/** Adds `from` to what is known to reach `target`, saying whether that grew. */
function join(
  entries: Map<number, Set<number>>,
  target: number,
  from: Ended,
): boolean {
  const known = entries.get(target);
  if (known === undefined) {
    entries.set(target, new Set(from));
    return true;
  }
  const size = known.size;
  for (const local of from) known.add(local);
  return known.size > size;
}

/** The ended locals on entry to each reachable block. */
function endedOnEntry(body: Body): ReadonlyMap<number, Ended> {
  const entries = new Map<number, Set<number>>([[0, new Set()]]);
  const pending: BlockId[] = [blockId(0)];
  for (let at = pending.pop(); at !== undefined; at = pending.pop()) {
    const block = body.blocks[at.index];
    const entry = entries.get(at.index);
    if (block === undefined || entry === undefined) continue;
    const { ended } = run(block, entry);
    for (const edge of edges(block.terminator)) {
      const reaching = new Set(ended);
      revive(reaching, edge.written);
      if (join(entries, edge.target.index, reaching)) pending.push(edge.target);
    }
  }
  return entries;
}

/** Every local a block names, live or not. */
function namedLocals(block: BasicBlock): LocalId[] {
  const places = [...terminatorReads(block.terminator)];
  const locals: LocalId[] = [];
  const effects = block.statements.map(statementEffect);
  if (block.terminator.kind === "MayThrow") {
    effects.push(operationEffect(block.terminator.operation));
  }
  for (const effect of effects) {
    places.push(...effect.reads);
    if (isSome(effect.written)) places.push(effect.written.value);
  }
  for (const statement of block.statements) {
    if (statement.kind === "ScopeEnd") locals.push(statement.local);
  }
  return [...locals, ...places.flatMap((place) => needed(place, false))];
}

/** What is structurally wrong with `body`, if anything. */
export function verifyBody(body: Body): readonly string[] {
  if (body.blocks.length === 0) return ["there is no bb0"];
  const entries = endedOnEntry(body);
  return body.blocks.flatMap((block, index) => {
    const problems = new Set<string>();
    for (const { target } of edges(block.terminator)) {
      if (body.blocks[target.index] === undefined) {
        problems.add(`there is no bb${target.index}`);
      }
    }
    for (const local of namedLocals(block)) {
      if (body.locals[local.index] === undefined) {
        problems.add(`there is no _${local.index}`);
      }
    }
    const entry = entries.get(index);
    if (entry !== undefined) {
      for (const local of run(block, entry).used) {
        problems.add(`_${local.index} is used after its scope ended`);
      }
    }
    return [...problems].map((problem) => `bb${index}: ${problem}`);
  });
}
