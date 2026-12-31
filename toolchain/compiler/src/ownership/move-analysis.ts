/** Move checking as a dataflow over the places of each MIR body. */

import { assert, assertNever } from "../assert.js";
import {
  errorDiagnostic,
  type Diagnostic,
  type DiagnosticKind,
} from "../diagnostics/index.js";
import type { Token } from "../lexer/token.js";
import type {
  BasicBlock,
  Body,
  Fields,
  MirProgram,
  Operand,
  Operation,
  Place,
  Projection,
  Rvalue,
  Terminator,
} from "../mir/ast.js";
import { edges, type Edge } from "../mir/verify.js";
import { isSome, none, some, type Option } from "../option.js";
import type { Span } from "../span.js";
import {
  describePath,
  overlap,
  type MovedPart,
  type Overlap,
} from "./moved-parts.js";
import { moveRejection, type HasDropImpl } from "./move-limits.js";

type Unmoved =
  | { readonly kind: "Uninitialized" }
  | { readonly kind: "MaybeUninitialized" }
  /** `parts` are those moved on the paths that did not move the whole. */
  | { readonly kind: "MaybeMoved"; readonly parts: readonly MovedPart[] }
  /** Already reported, so later uses of it say nothing more. */
  | { readonly kind: "Reported" };

/** What is known of a local that may not hold all of a value. */
type Gone =
  | Unmoved
  | { readonly kind: "Moved"; readonly tokenId: number }
  /** Parts moved on some path, in the order they were moved. */
  | { readonly kind: "Partly"; readonly parts: readonly MovedPart[] };

/** By local index. A local that is absent holds its value. */
type State = Map<number, Gone>;

interface Report {
  readonly kind: DiagnosticKind;
  readonly tokenId: number;
  /** Where the value was moved, if that was in one place. */
  readonly movedAt: Option<number>;
}

interface Flow {
  readonly body: Body;
  readonly state: State;
  readonly hasDropImpl: HasDropImpl;
  readonly report: (report: Report) => void;
}

function fieldOperands(fields: Fields): readonly Operand[] {
  if (fields.kind === "Unit") return [];
  if (fields.kind === "Tuple") return fields.operands;
  return fields.fields.map((field) => field.operand);
}

export function operandsOf(value: Rvalue): readonly Operand[] {
  switch (value.kind) {
    case "Use":
    case "Unary":
    case "OrderingTest":
      return [value.operand];
    case "Repeat":
      return [value.value];
    case "Binary":
      return [value.left, value.right];
    case "Array":
    case "Tuple":
      return value.elements;
    case "Range":
      return [value.start, value.end].filter(isSome).map((each) => each.value);
    case "Construct":
      return fieldOperands(value.fields);
    case "Ref":
      return [];
    default:
      return assertNever(value);
  }
}

export function operationOperands(operation: Operation): readonly Operand[] {
  switch (operation.kind) {
    case "Assign":
      return operandsOf(operation.value);
    case "Call":
      return [operation.callee, ...operation.arguments];
    case "Replace":
      return [operation.value];
    case "Drop":
    case "Check":
      return [];
    default:
      return assertNever(operation);
  }
}

/** The local of `place`, if it is one the program names. */
function nameOf(flow: Flow, place: Place): Option<string> {
  return flow.body.locals[place.local.index]?.name ?? none();
}

function wholeReport(
  name: string,
  gone: Unmoved | { readonly kind: "Moved"; readonly tokenId: number },
  tokenId: number,
): Report {
  if (gone.kind === "Moved") {
    const kind: DiagnosticKind = { kind: "OwnUseOfMovedValue", name };
    return { kind, tokenId, movedAt: some(gone.tokenId) };
  }
  return { kind: unmovedKind(gone, name), tokenId, movedAt: none() };
}

function partKind(
  name: string,
  used: readonly Projection[],
  moved: readonly Projection[],
  met: Overlap,
): DiagnosticKind {
  const place = describePath(name, used);
  const gone = describePath(name, moved);
  if (met === "Holds") {
    return { kind: "OwnUseOfPartiallyMovedValue", name: place, moved: gone };
  }
  if (met === "Inside") {
    return { kind: "OwnUseThroughMovedPlace", place, moved: gone };
  }
  return { kind: "OwnUseOfMovedValue", name: place };
}

/** The first moved part that using `path` runs into. */
function clashOf(
  name: string,
  path: readonly Projection[],
  parts: readonly MovedPart[],
  tokenId: number,
): Option<Report> {
  for (const part of parts) {
    const met = overlap(path, part.path);
    if (met === "Apart") continue;
    const kind = partKind(name, path, part.path, met);
    return some({ kind, tokenId, movedAt: some(part.tokenId) });
  }
  return none();
}

function tell(flow: Flow, index: number, report: Report): void {
  flow.report(report);
  flow.state.set(index, { kind: "Reported" });
}

/** Reports a use of `place` if it may not hold all of a value. */
function look(flow: Flow, place: Place, tokenId: number): void {
  const { index } = place.local;
  const name = nameOf(flow, place);
  const gone = flow.state.get(index);
  if (!isSome(name) || gone === undefined || gone.kind === "Reported") return;
  if (gone.kind !== "Partly") {
    tell(flow, index, wholeReport(name.value, gone, tokenId));
    return;
  }
  const { projections } = place;
  const clash = clashOf(name.value, projections, gone.parts, tokenId);
  if (isSome(clash)) tell(flow, index, clash.value);
}

/** Storing inside a place needs everything around what is stored. */
function reach(flow: Flow, place: Place, tokenId: number): void {
  const { index } = place.local;
  const gone = flow.state.get(index);
  if (gone?.kind !== "Partly") {
    look(flow, place, tokenId);
    return;
  }
  const name = nameOf(flow, place);
  const around = gone.parts.filter(
    (part) => part.path.length < place.projections.length,
  );
  if (!isSome(name)) return;
  const clash = clashOf(name.value, place.projections, around, tokenId);
  if (isSome(clash)) tell(flow, index, clash.value);
}

/** A computed index or a reference leaves no one part to say was moved. */
function isTracked(path: readonly Projection[]): boolean {
  return !path.some((each) => each.kind === "Index" || each.kind === "Deref");
}

function take(state: State, place: Place, tokenId: number): void {
  const { index } = place.local;
  const path = place.projections;
  const gone = state.get(index);
  if (path.length === 0) {
    if (gone === undefined) state.set(index, { kind: "Moved", tokenId });
    return;
  }
  if (!isTracked(path)) return;
  if (gone !== undefined && gone.kind !== "Partly") return;
  const parts = gone?.parts ?? [];
  const part: MovedPart = { path, tokenId, onEveryPath: true };
  state.set(index, { kind: "Partly", parts: [...parts, part] });
}

/** Reports a move that is not allowed, which then does not happen. */
function refused(flow: Flow, place: Place, tokenId: number): boolean {
  const kind = moveRejection(flow.body, place, flow.hasDropImpl);
  if (!isSome(kind)) return false;
  flow.report({ kind: kind.value, tokenId, movedAt: none() });
  return true;
}

function use(flow: Flow, operand: Operand): void {
  if (operand.kind === "Const") return;
  const { place, tokenId } = operand;
  if (operand.kind === "Move" && refused(flow, place, tokenId)) return;
  look(flow, place, tokenId);
  if (operand.kind === "Move") take(flow.state, place, tokenId);
}

/** A store brings back the whole local, or the moved parts that it covers. */
function store(state: State, place: Place): void {
  const { index } = place.local;
  if (place.projections.length === 0) {
    state.delete(index);
    return;
  }
  const gone = state.get(index);
  if (gone?.kind !== "Partly") return;
  const parts = gone.parts.filter((part) => {
    const met = overlap(part.path, place.projections);
    return met !== "Inside" && met !== "Same";
  });
  if (parts.length === 0) state.delete(index);
  else state.set(index, { kind: "Partly", parts });
}

function assign(flow: Flow, value: Rvalue): void {
  if (value.kind === "Ref") look(flow, value.place, value.tokenId);
  for (const operand of operandsOf(value)) use(flow, operand);
}

function operate(flow: Flow, operation: Operation): void {
  if (operation.kind === "Assign") {
    assign(flow, operation.value);
    return;
  }
  for (const operand of operationOperands(operation)) use(flow, operand);
}

function run(flow: Flow, block: BasicBlock): void {
  for (const statement of block.statements) {
    if (statement.kind === "ScopeEnd") continue;
    if (statement.kind === "Read") {
      look(flow, statement.place, statement.tokenId);
      continue;
    }
    if (statement.kind === "WriteInto") {
      reach(flow, statement.place, statement.tokenId);
      continue;
    }
    assign(flow, statement.value);
    store(flow.state, statement.place);
  }
  const { terminator } = block;
  if (terminator.kind === "Branch") use(flow, terminator.condition);
  if (terminator.kind === "Test")
    look(flow, terminator.place, terminator.tokenId);
  if (terminator.kind === "MayThrow") operate(flow, terminator.operation);
}

function isUnset(gone: Gone | undefined): boolean {
  return gone?.kind === "Uninitialized" || gone?.kind === "MaybeUninitialized";
}

function samePart(left: MovedPart, right: MovedPart): boolean {
  return (
    left.path.length === right.path.length &&
    overlap(left.path, right.path) === "Same"
  );
}

/** A part moved on either path, at the earliest place it was. */
function allParts(
  left: readonly MovedPart[],
  right: readonly MovedPart[],
): readonly MovedPart[] {
  const sometimes = (part: MovedPart): MovedPart => ({
    ...part,
    onEveryPath: false,
  });
  const parts = left.map(sometimes);
  for (const part of right) {
    const at = parts.findIndex((known) => samePart(known, part));
    const known = parts[at];
    const before = left[at];
    if (known === undefined || before === undefined) {
      parts.push(sometimes(part));
      continue;
    }
    parts[at] = {
      path: known.path,
      tokenId: Math.min(known.tokenId, part.tokenId),
      onEveryPath: before.onEveryPath && part.onEveryPath,
    };
  }
  return parts;
}

function partsOf(gone: Gone | undefined): readonly MovedPart[] {
  if (gone?.kind === "Partly" || gone?.kind === "MaybeMoved") return gone.parts;
  return [];
}

/** Where only some paths moved the whole, what the others moved of it. */
function maybeMoved(sides: readonly (Gone | undefined)[]): Gone {
  const [first = [], ...rest] = sides.map(partsOf);
  return {
    kind: "MaybeMoved",
    parts: rest.reduce((known, side) => allParts(known, side), first),
  };
}

function eitherPartly(left: Gone | undefined, right: Gone | undefined): Gone {
  const whole = [left, right].filter((side) => side?.kind !== "Partly");
  if (whole.every((side) => side === undefined)) {
    return { kind: "Partly", parts: allParts(partsOf(left), partsOf(right)) };
  }
  if (whole.some(isUnset)) return { kind: "MaybeUninitialized" };
  return maybeMoved([left, right]);
}

/** What two paths agree on, or else the worse of the two. */
function either(left: Gone | undefined, right: Gone | undefined): Gone {
  if (left?.kind === "Reported" || right?.kind === "Reported") {
    return { kind: "Reported" };
  }
  if (left?.kind === "Partly" || right?.kind === "Partly") {
    return eitherPartly(left, right);
  }
  return eitherWhole([left, right]);
}

function eitherWhole(sides: readonly (Gone | undefined)[]): Gone {
  if (sides.includes(undefined)) {
    if (sides.some(isUnset)) return { kind: "MaybeUninitialized" };
    return maybeMoved(sides);
  }
  if (sides.some((side) => side?.kind === "MaybeMoved")) {
    return maybeMoved(sides);
  }
  if (sides.some((side) => side?.kind === "MaybeUninitialized")) {
    return { kind: "MaybeUninitialized" };
  }
  const moves = sides.flatMap((side) => (side?.kind === "Moved" ? [side] : []));
  moves.sort((a, b) => a.tokenId - b.tokenId);
  return moves[0] ?? { kind: "Uninitialized" };
}

function isSamePartList(
  left: readonly MovedPart[],
  right: readonly MovedPart[],
): boolean {
  return (
    left.length === right.length &&
    left.every((part, at) => {
      const other = right[at];
      return (
        part.tokenId === other?.tokenId &&
        part.onEveryPath === other.onEveryPath
      );
    })
  );
}

function isSameGone(left: Gone | undefined, right: Gone): boolean {
  if (left?.kind !== right.kind) return false;
  if (!isSamePartList(partsOf(left), partsOf(right))) return false;
  if (left.kind !== "Moved" || right.kind !== "Moved") return true;
  return left.tokenId === right.tokenId;
}

/** Adds `from` to what is known to reach `target`, saying whether that changed. */
function join(
  entries: Map<number, State>,
  target: number,
  from: State,
): boolean {
  const known = entries.get(target);
  if (known === undefined) {
    entries.set(target, new Map(from));
    return true;
  }
  let changed = false;
  const merge = (local: number): void => {
    const before = known.get(local);
    const reaching = from.get(local);
    if (before === reaching) return;
    const after = either(before, reaching);
    if (isSameGone(before, after)) return;
    known.set(local, after);
    changed = true;
  };
  known.forEach((_, local) => {
    merge(local);
  });
  from.forEach((_, local) => {
    if (!known.has(local)) merge(local);
  });
  return changed;
}

/** Replacing a value writes its place, unless releasing the old one threw. */
function writtenOn(terminator: Terminator, edge: Edge): Option<Place> {
  if (terminator.kind !== "MayThrow") return edge.written;
  const { operation, target } = terminator;
  if (operation.kind !== "Replace") return edge.written;
  if (edge.target.index !== target.index) return none();
  return some(operation.place);
}

/** Every named local but the parameters starts with no value. */
function atEntry(body: Body): State {
  const state: State = new Map();
  body.locals.forEach((local, index) => {
    // Local 0 is the return place, and the parameters follow it.
    if (index <= body.parameterCount || !isSome(local.name)) return;
    state.set(index, { kind: "Uninitialized" });
  });
  return state;
}

/** Each reachable block ahead of those it leads to, loops aside, so that a
 * join is complete before it is passed on. */
function flowOrder(body: Body): readonly number[] {
  const seen = new Set<number>();
  const finished: number[] = [];
  const pending = [{ at: 0, leaving: false }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { at, leaving } = next;
    const block = body.blocks[at];
    if (leaving) finished.push(at);
    if (leaving || block === undefined || seen.has(at)) continue;
    seen.add(at);
    pending.push({ at, leaving: true });
    for (const edge of edges(block.terminator)) {
      pending.push({ at: edge.target.index, leaving: false });
    }
  }
  return finished.reverse();
}

/** Releasing what is not there does nothing, so it cannot throw. */
function cannotTake(terminator: Terminator, edge: Edge, state: State): boolean {
  if (terminator.kind !== "MayThrow") return false;
  const { operation, unwind } = terminator;
  if (operation.kind !== "Drop" && operation.kind !== "Replace") return false;
  if (edge.target.index !== unwind.index) return false;
  const { local, projections } = operation.place;
  if (projections.length > 0) return false;
  return holdingOf(state.get(local.index)) === "Empty";
}

/** Carries the state leaving a block to each block it leads to, naming those
 * whose entry that changed. */
function propagate(
  flow: Flow,
  block: BasicBlock,
  entries: Map<number, State>,
): readonly number[] {
  run(flow, block);
  const changed: number[] = [];
  for (const edge of edges(block.terminator)) {
    if (cannotTake(block.terminator, edge, flow.state)) continue;
    let reaching = flow.state;
    const written = writtenOn(block.terminator, edge);
    if (isSome(written)) {
      reaching = new Map(reaching);
      store(reaching, written.value);
    }
    const { index } = edge.target;
    if (join(entries, index, reaching)) changed.push(index);
  }
  return changed;
}

/** The state on entry to each reachable block. */
function stateOnEntry(
  body: Body,
  hasDropImpl: HasDropImpl,
): ReadonlyMap<number, State> {
  const entries = new Map<number, State>([[0, atEntry(body)]]);
  const order = flowOrder(body);
  const report = (): void => undefined;
  const pending = new Set([0]);
  while (pending.size > 0) {
    for (const at of order) {
      const block = body.blocks[at];
      if (!pending.delete(at) || block === undefined) continue;
      const state = new Map(entries.get(at));
      const flow = { body, state, hasDropImpl, report };
      for (const next of propagate(flow, block, entries)) pending.add(next);
    }
  }
  return entries;
}

function unmovedKind(gone: Unmoved, name: string): DiagnosticKind {
  switch (gone.kind) {
    case "Uninitialized":
      return { kind: "OwnUseOfUninitializedBinding", name };
    case "MaybeUninitialized":
      return { kind: "OwnUseOfPossiblyUninitializedBinding", name };
    case "MaybeMoved":
    case "Reported":
      return { kind: "OwnUseOfPossiblyMovedValue", name };
    default:
      return assertNever(gone);
  }
}

function diagnosticOf(tokens: readonly Token[], report: Report): Diagnostic {
  const token = tokens[report.tokenId];
  const span: Option<Span> = token === undefined ? none() : some(token.span);
  const diagnostic = errorDiagnostic(report.kind, span);
  if (!isSome(report.movedAt)) return diagnostic;
  const moved = tokens[report.movedAt.value];
  if (moved === undefined) return diagnostic;
  return {
    ...diagnostic,
    relatedSpans: [{ span: moved.span, label: { kind: "LabelMovedHere" } }],
  };
}

function checkBody(
  body: Body,
  tokens: readonly Token[],
  hasDropImpl: HasDropImpl,
): Diagnostic[] {
  // A guard is lowered once for each alternative of its pattern.
  const seen = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const report = (found: Report): void => {
    const key = `${found.kind.kind} ${found.tokenId}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(diagnosticOf(tokens, found));
  };
  const entries = stateOnEntry(body, hasDropImpl);
  body.blocks.forEach((block, at) => {
    const entry = entries.get(at);
    if (entry === undefined) return;
    run({ body, state: new Map(entry), hasDropImpl, report }, block);
  });
  return diagnostics;
}

/** Whether there is a value in a local: nothing is there once it has been
 * moved, or before it is given one. */
export type Holding = "Held" | "Empty" | "EmptyOnSomePaths";

export interface ReleaseSite {
  readonly operation: "Drop" | "Replace";
  readonly tokenId: number;
  readonly place: Place;
  readonly holding: Holding;
  /** The places within the local that have been moved on some path. */
  readonly moved: readonly (readonly Projection[])[];
  readonly gone: Gone | undefined;
  /** Reached only because something threw. */
  readonly unwinding: boolean;
}

/** The blocks reached without anything having thrown. */
function ordinaryBlocks(body: Body): ReadonlySet<number> {
  const reached = new Set([0]);
  for (const at of reached) {
    const terminator = body.blocks[at]?.terminator;
    assert(terminator !== undefined, "Expected a block");
    for (const { target } of edges(terminator)) {
      const thrown =
        terminator.kind === "MayThrow" &&
        target.index === terminator.unwind.index;
      if (!thrown) reached.add(target.index);
    }
  }
  return reached;
}

function holdingOf(gone: Gone | undefined): Holding {
  if (gone?.kind === "Moved" || gone?.kind === "Uninitialized") return "Empty";
  if (gone?.kind === "MaybeMoved" || gone?.kind === "MaybeUninitialized") {
    return "EmptyOnSomePaths";
  }
  return "Held";
}

/** What the release at `site` finds of the place at `path` in its local. */
export function holdingAt(
  { gone }: Pick<ReleaseSite, "gone">,
  path: readonly Projection[],
): Holding {
  if (gone?.kind !== "Partly") return holdingOf(gone);
  const around = gone.parts.filter((part) => {
    const met = overlap(path, part.path);
    return met === "Inside" || met === "Same";
  });
  if (around.some((part) => part.onEveryPath)) return "Empty";
  if (around.length > 0) return "EmptyOnSomePaths";
  return "Held";
}

/** What each reachable release in `body` finds, a replaced value included. */
export function releaseSites(
  body: Body,
  hasDropImpl: HasDropImpl,
): readonly ReleaseSite[] {
  const report = (): void => undefined;
  const ordinary = ordinaryBlocks(body);
  return [...stateOnEntry(body, hasDropImpl)].flatMap(
    ([at, entry]): ReleaseSite[] => {
      const block = body.blocks[at];
      if (block?.terminator.kind !== "MayThrow") return [];
      const { operation } = block.terminator;
      if (operation.kind !== "Drop" && operation.kind !== "Replace") return [];
      const state = new Map(entry);
      run({ body, state, hasDropImpl, report }, block);
      const { kind, tokenId, place } = operation;
      const gone = state.get(place.local.index);
      const holding = holdingAt({ gone }, place.projections);
      const moved = partsOf(gone).map((part) => part.path);
      const unwinding = !ordinary.has(at);
      const site = { operation: kind, tokenId, place, holding, moved, gone };
      return [{ ...site, unwinding }];
    },
  );
}

export function checkMoves(
  mir: MirProgram,
  tokens: readonly Token[],
  hasDropImpl: HasDropImpl,
): readonly Diagnostic[] {
  return mir.bodies.flatMap((body) => checkBody(body, tokens, hasDropImpl));
}
