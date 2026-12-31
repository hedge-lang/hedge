/**
 * Lowers each function body of an analyzed program to locals and basic blocks.
 */

import { intLiteralValue } from "../semantics/const-eval.js";
import type { SemanticFacts } from "../semantics/facts.js";
import { describeType } from "../semantics/names.js";
import {
  genericBindings,
  needsDropIn,
  type NeedsDrop,
} from "../semantics/needs-drop.js";
import { substituteGenericType } from "../semantics/substitute.js";
import { expandPattern, namedBindings, type Alternative } from "./patterns.js";
import { assert } from "../assert.js";
import { isSome, none, some, unwrapSomeOr, type Option } from "../option.js";
import { hasCapability } from "../semantics/type-capabilities.js";
import { collectOwnedFunctions, collectTypeDecls } from "../semantics/walk.js";
import {
  RETURN_LOCAL,
  type Body,
  type MirProgram,
  type Operand,
  type LocalId,
  type Place,
  type Rvalue,
  type NamedOperand,
  isSameLocal,
} from "./ast.js";
import {
  localPlace,
  addLocal,
  allocateBinding,
  bind,
  declareTemporary,
  boundPlace,
  read,
  constant,
  isChecked,
  divides,
  newLabel,
  startBlock,
  endBlock,
  goto,
  store,
  use,
  endTemporaries,
  endLocals,
  rank,
  hold,
  finishBlocks,
  type Label,
  type Builder,
  type Evaluated,
  throwingBlock,
  declaredBy,
  unkept,
  holdsReference,
  isStaticRead,
  runsCode,
  isPlaceExpression,
} from "./builder.js";
import { noteReassigned, noteStructPending, notePending } from "./pending.js";
import { lowerTests } from "./checks.js";
import {
  bindMatched,
  bindNames,
  nameOf,
  namesOf,
  localOf,
  readBeforeGuard,
  splitForGuard,
  type Names,
  keepNewValue,
  holdForStatement,
  extendBorrowed,
  isPlainBinding,
  yieldingNothing,
} from "./bindings.js";
import type * as Semantics from "../semantics/ast.js";
import {
  project,
  throughReferences,
  referenceTo,
  construct,
  constructorPath,
  type PartsLiteral,
  isLiteralOfParts,
  isShortCircuit,
  branches,
  COMPOUND_OPERATORS,
  callsImpl,
  referent,
  ORDERING_OPERATORS,
  isComparison,
  orderingType,
  isDeclaration,
  named,
  structsByName,
  innermostReference,
} from "./shapes.js";

/** Whether `operand` is a whole local that nothing can reassign. */
function isFixedLocal(builder: Builder, operand: Operand): boolean {
  if (operand.kind === "Const") return false;
  const { local, projections } = operand.place;
  return projections.length === 0 && !builder.reassignable.has(local.index);
}

function lowerIndexPlace(
  builder: Builder,
  expression: Semantics.IndexExpression,
): Place {
  const { place, type } = throughReferences(
    lowerBase(builder, expression.object, expression.index.tokenId),
    expression.object.type,
  );
  const index = expression.index;
  let object = place;
  if (runsCode(builder, index)) {
    checkIndexes(builder, place, expression.tokenId);
    let followed = lastReference(expression.object);
    const automatic = innermostReference(expression.object.type);
    if (isSome(automatic)) followed = automatic;
    object = pin(builder, object, followed, expression.tokenId);
  }
  if (index.kind === "IntLiteral" && type.kind === "ArrayType") {
    const position = Number(intLiteralValue(index));
    return project(object, { kind: "Element", position, indexed: true });
  }
  let operand = lowerOperand(builder, index);
  // The place names a local, which has to hold the index for as long as the
  // place is used.
  if (!isFixedLocal(builder, operand)) {
    operand = save(builder, operand, index);
  }
  assert(operand.kind !== "Const", "Expected the index in a local");
  return project(object, { kind: "Index", index: operand.place.local });
}

/** A static is reached through a reference returned by a call, which also
 * runs its initializer on first use. */
function lowerStaticPlace(
  builder: Builder,
  expression: Semantics.CallExpression,
): Place {
  const type = referenceTo(expression.type, false, expression.tokenId);
  const reference = localPlace(declareTemporary(builder, type));
  assert(
    expression.callee.kind === "PathExpression",
    "Expected a static to be named by a path",
  );
  store(builder, reference, expression.tokenId, {
    kind: "Call",
    callee: named(expression.callee.path.segments.join("::")),
    arguments: [],
  });
  return project(reference, { kind: "Deref" });
}

/** The place `expression` names. A value that is not one gets a temporary. */
function lowerPlace(builder: Builder, expression: Semantics.Expression): Place {
  if (expression.kind === "PathExpression") {
    const place = boundPlace(builder, expression);
    if (place !== undefined) return place;
  }
  if (isStaticRead(builder, expression)) {
    return lowerStaticPlace(builder, expression);
  }
  if (expression.kind === "FieldAccessExpression") {
    const { object, field } = expression;
    const { place, type: owner } = throughReferences(
      lowerBase(builder, object, field.tokenId),
      object.type,
    );
    const name = field.text;
    return project(place, { kind: "Field", name, owner });
  }
  if (expression.kind === "DereferenceExpression") {
    const operand = lowerPlace(builder, expression.operand);
    return project(operand, { kind: "Deref" });
  }
  if (expression.kind === "IndexExpression") {
    return lowerIndexPlace(builder, expression);
  }
  const temporary = localPlace(declareTemporary(builder, expression.type));
  declaredBy(builder, temporary, expression.tokenId);
  lowerInto(builder, temporary, expression);
  return temporary;
}

/** The place a field, element or method is reached through. A new value there
 * is used and not taken, so it is released as the statement ends. `key` is
 * what is reached, which is where the plan records it. */
function lowerBase(
  builder: Builder,
  object: Semantics.Expression,
  key: number,
): Place {
  if (isPlaceExpression(builder, object)) return lowerPlace(builder, object);
  const temporary = localPlace(declareTemporary(builder, object.type));
  declaredBy(builder, temporary, key);
  holdForStatement(builder, temporary.local);
  lowerInto(builder, temporary, object);
  return temporary;
}

function lowerOperand(
  builder: Builder,
  expression: Semantics.Expression,
): Operand {
  const literal = constant(builder, expression);
  if (literal !== undefined) return literal;
  if (isPlaceExpression(builder, expression)) {
    const place = lowerPlace(builder, expression);
    const operand = read(place, expression.type, expression.tokenId);
    if (!isChecked(place)) return operand;
    const temporary = localPlace(declareTemporary(builder, expression.type));
    store(builder, temporary, expression.tokenId, use(operand, true));
    return read(temporary, expression.type, expression.tokenId);
  }
  const temporary = localPlace(declareTemporary(builder, expression.type));
  lowerInto(builder, temporary, expression);
  return read(temporary, expression.type, expression.tokenId);
}

function lowerOperands(
  builder: Builder,
  expressions: readonly Semantics.Expression[],
): Operand[] {
  return expressions.map((expression, index) => {
    const operand = lowerOperand(builder, expression);
    // Only a place can change under an operand that has been evaluated.
    if (!isPlaceExpression(builder, expression)) return operand;
    const later = expressions.slice(index + 1);
    if (!later.some((each) => runsCode(builder, each))) return operand;
    noteReassigned(builder, expression, later);
    return save(builder, operand, expression);
  });
}

/** Saves an operand that reads `borrowed`, ahead of a mutable borrow of it. */
function readApart(
  builder: Builder,
  operand: Operand,
  borrowed: Place,
  source: Semantics.Expression,
): Operand {
  if (operand.kind === "Const") return operand;
  if (!isSameLocal(operand.place.local, borrowed.local)) return operand;
  return save(builder, operand, source);
}

/** A temporary holding a reference to `place`. */
function borrow(
  builder: Builder,
  place: Place,
  referent: Semantics.Type,
  mutable: boolean,
  tokenId: number,
): Operand {
  const type = referenceTo(referent, mutable, tokenId);
  const reference = localPlace(declareTemporary(builder, type));
  store(builder, reference, tokenId, {
    kind: "Rvalue",
    value: { kind: "Ref", tokenId, mutable, place },
    mayThrow: isChecked(place),
  });
  return read(reference, type, tokenId);
}

/** Reads from `base` each field the struct literal does not write. */
function spreadFields(
  builder: Builder,
  expression: Semantics.StructExpression,
  base: Semantics.Expression,
): NamedOperand[] {
  let { type } = expression;
  const coercion = builder.facts.unsizeCoercions.get(expression.tokenId);
  if (coercion !== undefined) type = coercion.sourceType;
  // Analysis rejects a spread that builds anything but a struct.
  if (type.kind !== "StructType") return [];
  const decl = builder.structs.get(type.name);
  assert(decl !== undefined, "Expected the declaration of a spread struct");
  if (decl.body.kind !== "NamedFields") return [];
  const bindings = genericBindings(decl, type);
  const { place, type: owner } = throughReferences(
    yieldingNothing(builder, () => lowerBase(builder, base, base.tokenId)),
    base.type,
  );
  checkIndexes(builder, place, expression.tokenId);
  const written = new Set(expression.fields.map((field) => field.name.text));
  return decl.body.fields
    .filter((field) => !written.has(field.name.text))
    .map((field) => {
      const name = field.name.text;
      const source = project(place, { kind: "Field", name, owner });
      const fieldType = substituteGenericType(field.type, bindings);
      const operand = read(source, fieldType, expression.tokenId);
      return { name, operand };
    });
}

function evaluateStructLiteral(
  builder: Builder,
  expression: Semantics.StructExpression,
): Evaluated {
  const values = expression.fields.map((field) => field.value);
  noteStructPending(builder, expression);
  let operands = lowerOperands(builder, values);
  let spread: NamedOperand[] = [];
  if (isSome(expression.base)) {
    const base = expression.base.value;
    operands = values.map((value, index) => {
      const operand = operands[index];
      assert(operand !== undefined, "Expected an operand per field");
      if (!isPlaceExpression(builder, value)) return operand;
      return readBefore(builder, operand, base, value);
    });
    spread = spreadFields(builder, expression, base);
  }
  const written = expression.fields.map((field, index) => {
    const operand = operands[index];
    assert(operand !== undefined, "Expected an operand per field");
    return { name: field.name.text, operand };
  });
  const fields = [...written, ...spread];
  const path = expression.path.segments.join("::");
  return construct(path, { kind: "Record", fields });
}

/** The receiver as the method takes it: moved, or borrowed once the
 * arguments have been evaluated. */
function lowerReceiver(
  builder: Builder,
  expression: Semantics.MethodCallExpression,
): { readonly operands: Operand[]; readonly owner: string } {
  // A call left unresolved by an error is a borrow, so the rest of the function
  // is still checked without a move error following from that one.
  let receiverKind = { byRef: true, mutable: false };
  if (isSome(expression.receiverKind)) {
    receiverKind = expression.receiverKind.value;
  }
  let receiver: Place;
  if (receiverKind.byRef) {
    const { method } = expression;
    receiver = lowerBase(builder, expression.receiver, method.tokenId);
  } else {
    receiver = lowerPlace(builder, expression.receiver);
  }
  const base = throughReferences(receiver, expression.receiver.type);
  const owner = describeType(base.type);
  if (!receiverKind.byRef) {
    checkIndexes(builder, base.place, expression.tokenId);
    const { tokenId: receiverId } = expression.receiver;
    let moved = read(base.place, base.type, receiverId);
    if (expression.arguments.some((each) => runsCode(builder, each))) {
      noteReassigned(builder, expression.receiver, expression.arguments);
      moved = save(builder, moved, { type: base.type, tokenId: receiverId });
    }
    const args = lowerOperands(builder, expression.arguments);
    const { method, receiver: self } = expression;
    notePending(builder, method.tokenId, [self, ...expression.arguments]);
    return { operands: [moved, ...args], owner };
  }
  let place = base.place;
  if (expression.arguments.some((each) => runsCode(builder, each))) {
    checkIndexes(builder, place, expression.tokenId);
    const reference = innermostReference(expression.receiver.type);
    let followed = lastReference(expression.receiver);
    if (isSome(reference)) followed = reference;
    place = pin(builder, place, followed, expression.tokenId);
  }
  let args = lowerOperands(builder, expression.arguments);
  const { mutable } = receiverKind;
  if (mutable) {
    args = expression.arguments.map((argument, index) => {
      const operand = args[index];
      assert(operand !== undefined, "Expected an operand per argument");
      return readApart(builder, operand, place, argument);
    });
  }
  const reference = borrow(
    builder,
    place,
    base.type,
    mutable,
    expression.tokenId,
  );
  const { method, receiver: self } = expression;
  const all = [self, ...expression.arguments];
  notePending(builder, method.tokenId, all, { borrowed: 0 });
  return { operands: [reference, ...args], owner };
}

function evaluateMethodCall(
  builder: Builder,
  expression: Semantics.MethodCallExpression,
): Evaluated {
  const { operands, owner } = lowerReceiver(builder, expression);
  const callee = named(`${owner}::${expression.method.text}`);
  return { kind: "Call", callee, arguments: operands };
}

function evaluateCall(
  builder: Builder,
  call: Semantics.CallExpression,
): Evaluated {
  notePending(builder, call.tokenId, call.arguments);
  const constructed = constructorPath(call);
  if (isSome(constructed)) {
    const operands = lowerOperands(builder, call.arguments);
    return construct(constructed.value, { kind: "Tuple", operands });
  }
  if (
    call.callee.kind === "PathExpression" &&
    boundPlace(builder, call.callee) === undefined
  ) {
    const callee = named(call.callee.path.segments.join("::"));
    const args = lowerOperands(builder, call.arguments);
    return { kind: "Call", callee, arguments: args };
  }
  // Lowered with the arguments so that one cannot replace what is called.
  const [callee, ...args] = lowerOperands(builder, [
    call.callee,
    ...call.arguments,
  ]);
  assert(callee !== undefined, "Expected an operand for the callee");
  return { kind: "Call", callee, arguments: args };
}

function borrowOperand(
  builder: Builder,
  expression: Semantics.Expression,
): Operand {
  const { place, type } = throughReferences(
    lowerBase(builder, expression, expression.tokenId),
    expression.type,
  );
  return borrow(builder, place, type, false, expression.tokenId);
}

/** `==` and the ordering operators borrow both sides. */
function evaluateComparisonCall(
  builder: Builder,
  expression: Semantics.BinaryExpression,
): Evaluated {
  const { operator, tokenId } = expression;
  const owner = describeType(referent(expression.left.type));
  const sides = [
    borrowOperand(builder, expression.left),
    borrowOperand(builder, expression.right),
  ];
  const ordering = ORDERING_OPERATORS.get(operator);
  let method = "eq";
  if (ordering !== undefined) method = "partial_cmp";
  const call: Evaluated = {
    kind: "Call",
    callee: named(`${owner}::${method}`),
    arguments: sides,
  };
  if (operator === "Eq") return call;
  let type = expression.type;
  if (ordering !== undefined) {
    assert(isSome(builder.ordering), "Expected an `Ordering` to compare");
    type = builder.ordering.value;
  }
  const result = localPlace(declareTemporary(builder, type));
  store(builder, result, tokenId, call);
  const operand = read(result, type, tokenId);
  let value: Rvalue = { kind: "Unary", operator: "Not", operand };
  if (ordering !== undefined) {
    value = { kind: "OrderingTest", operator: ordering, operand };
  }
  return { kind: "Rvalue", value, mayThrow: false };
}

function evaluateBinary(
  builder: Builder,
  expression: Semantics.BinaryExpression,
): Evaluated {
  const { operator, left, right } = expression;
  const comparison = isComparison(operator);
  if (comparison && callsImpl(referent(left.type))) {
    return evaluateComparisonCall(builder, expression);
  }
  const first = lowerOperand(builder, left);
  const sides: [Operand, Operand] = [
    readBefore(builder, first, right, left),
    lowerOperand(builder, right),
  ];
  const owner = referent(left.type);
  if (callsImpl(owner)) {
    notePending(builder, expression.tokenId, [left, right]);
    const callee = named(`${describeType(owner)}::${operator.toLowerCase()}`);
    return { kind: "Call", callee, arguments: sides };
  }
  const value: Rvalue = {
    kind: "Binary",
    operator,
    left: sides[0],
    right: sides[1],
  };
  const mayThrow = divides(operator, expression.type);
  return { kind: "Rvalue", value, mayThrow };
}

function evaluateUnary(
  builder: Builder,
  expression: Semantics.UnaryExpression,
): Evaluated {
  const { operator } = expression;
  const { type } = expression.operand;
  const operand = lowerOperand(builder, expression.operand);
  const owner = referent(type);
  if (callsImpl(owner)) {
    const callee = named(`${describeType(owner)}::${operator.toLowerCase()}`);
    return { kind: "Call", callee, arguments: [operand] };
  }
  const value: Rvalue = { kind: "Unary", operator, operand };
  return { kind: "Rvalue", value, mayThrow: false };
}

function evaluateRange(
  builder: Builder,
  expression: Semantics.RangeExpression,
): Evaluated {
  const { inclusive } = expression;
  const bounds = [expression.start, expression.end]
    .filter(isSome)
    .map((bound) => bound.value);
  const operands = lowerOperands(builder, bounds);
  let start: Option<Operand> = none();
  if (isSome(expression.start)) {
    const operand = operands.shift();
    assert(operand !== undefined, "Expected an operand for the start");
    start = some(operand);
  }
  let end: Option<Operand> = none();
  const [last] = operands;
  if (last !== undefined) end = some(last);
  const value: Rvalue = { kind: "Range", start, end, inclusive };
  return { kind: "Rvalue", value, mayThrow: false };
}

function evaluateLiteral(
  builder: Builder,
  expression: PartsLiteral,
): Evaluated {
  if (expression.kind === "StructExpression") {
    return evaluateStructLiteral(builder, expression);
  }
  if (expression.kind === "TupleExpression") {
    const elements = lowerOperands(builder, expression.elements);
    const value: Rvalue = { kind: "Tuple", elements };
    return { kind: "Rvalue", value, mayThrow: false };
  }
  if (expression.kind === "RangeExpression") {
    return evaluateRange(builder, expression);
  }
  if (expression.kind === "ArrayExpression") {
    notePending(builder, expression.tokenId, expression.elements);
    const elements = lowerOperands(builder, expression.elements);
    const value: Rvalue = { kind: "Array", elements };
    return { kind: "Rvalue", value, mayThrow: false };
  }
  const operand = lowerOperand(builder, expression.value);
  const { count } = expression;
  const value: Rvalue = { kind: "Repeat", value: operand, count };
  return { kind: "Rvalue", value, mayThrow: false };
}

/** Evaluates the operands of an expression that does not branch. */
function evaluate(
  builder: Builder,
  expression: Semantics.Expression,
): Evaluated {
  if (
    expression.kind === "CallExpression" &&
    !isStaticRead(builder, expression)
  ) {
    return evaluateCall(builder, expression);
  }
  if (expression.kind === "MethodCallExpression") {
    return evaluateMethodCall(builder, expression);
  }
  if (isLiteralOfParts(expression)) {
    return evaluateLiteral(builder, expression);
  }
  if (expression.kind === "BinaryExpression") {
    return evaluateBinary(builder, expression);
  }
  if (expression.kind === "UnaryExpression") {
    return evaluateUnary(builder, expression);
  }
  if (expression.kind === "ReferenceExpression") {
    const place = lowerPlace(builder, expression.operand);
    const { mutable, operand } = expression;
    const { tokenId } = operand;
    const value: Rvalue = { kind: "Ref", tokenId, mutable, place };
    return { kind: "Rvalue", value, mayThrow: isChecked(place) };
  }
  if (isPlaceExpression(builder, expression)) {
    const place = lowerPlace(builder, expression);
    const operand = read(place, expression.type, expression.tokenId);
    return use(operand, isChecked(place));
  }
  const literal = constant(builder, expression);
  if (literal !== undefined) return use(literal, false);
  // What is left of the paths is a unit variant or a unit struct.
  assert(
    expression.kind === "PathExpression" &&
      (expression.type.kind === "EnumType" ||
        expression.type.kind === "StructType"),
    `Cannot lower a ${expression.kind} yet`,
  );
  return construct(expression.path.segments.join("::"), { kind: "Unit" });
}

/** Whether `expression` only runs, leaving unit to be stored for it. */
function yieldsOnlyUnit(expression: Semantics.Expression): boolean {
  if (
    expression.kind === "AssignExpression" ||
    expression.kind === "CompoundAssignExpression"
  ) {
    return true;
  }
  if (expression.type.kind !== "UnitType") return false;
  return (
    expression.kind === "IfExpression" ||
    expression.kind === "MatchExpression" ||
    expression.kind === "Block"
  );
}

/** Stores the value of `expression` in `place`. */
function lowerInto(
  builder: Builder,
  place: Place,
  expression: Semantics.Expression,
): void {
  if (yieldsOnlyUnit(expression)) {
    lowerDiscarded(builder, expression);
    // A function's unit result is never read back.
    if (isSameLocal(place.local, RETURN_LOCAL)) return;
    const unit: Operand = { kind: "Const", value: "()" };
    store(builder, place, expression.tokenId, use(unit, false));
    return;
  }
  if (expression.kind === "IfExpression") {
    lowerIf(builder, some(place), expression);
    return;
  }
  if (expression.kind === "MatchExpression") {
    lowerMatch(builder, some(place), expression);
    return;
  }
  if (expression.kind === "Block") {
    lowerBlock(builder, some(place), expression);
    return;
  }
  if (isShortCircuit(expression)) {
    lowerShortCircuit(builder, place, expression);
    return;
  }
  store(builder, place, expression.tokenId, evaluate(builder, expression));
}

/** `&&` and `||` evaluate their right side only when the left leaves the
 * result open. */
function lowerShortCircuit(
  builder: Builder,
  place: Place,
  expression: Semantics.BinaryExpression,
): void {
  const condition = lowerOperand(builder, expression.left);
  const whenTrue = newLabel(builder);
  const whenFalse = newLabel(builder);
  const join = newLabel(builder);
  const tokenId = expression.tokenId;
  endBlock(builder, {
    kind: "Branch",
    tokenId,
    condition,
    whenTrue,
    whenFalse,
  });
  const isAnd = expression.operator === "And";
  const decided: Evaluated = {
    kind: "Rvalue",
    value: {
      kind: "Use",
      operand: { kind: "Const", value: String(!isAnd) },
    },
    mayThrow: false,
  };
  const paths: readonly (readonly [Label, boolean])[] = [
    [whenTrue, isAnd],
    [whenFalse, !isAnd],
  ];
  for (const [label, evaluatesRight] of paths) {
    startBlock(builder, label);
    const mark = builder.temporaries.length;
    if (evaluatesRight) lowerInto(builder, place, expression.right);
    else store(builder, place, tokenId, decided);
    endTemporaries(builder, tokenId, mark);
    goto(builder, tokenId, join);
  }
  startBlock(builder, join);
}

/** A condition's temporaries are released before either branch runs. The one
 * holding the answer is left for the branch to read. */
function endConditionTemporaries(
  builder: Builder,
  tokenId: number,
  mark: number,
  condition: Operand,
): void {
  const made = builder.temporaries.splice(mark);
  const answer = made.find(
    (local) =>
      condition.kind !== "Const" && local.index === condition.place.local.index,
  );
  if (answer !== undefined) builder.temporaries.push(answer);
  const ended = made.filter((local) => local !== answer).reverse();
  endLocals(builder, tokenId, ended);
}

/** A unit `if` has no value to store, so each branch only runs. */
function lowerIf(
  builder: Builder,
  place: Option<Place>,
  expression: Semantics.IfExpression,
): void {
  if (expression.condition.kind === "LetExpression") {
    lowerIfLet(builder, place, expression, expression.condition);
    return;
  }
  let destination = place;
  if (expression.type.kind === "UnitType") destination = none();
  const mark = builder.temporaries.length;
  const test = (): Operand => lowerOperand(builder, expression.condition);
  const condition = yieldingNothing(builder, test);
  endConditionTemporaries(builder, expression.tokenId, mark, condition);
  const whenTrue = newLabel(builder);
  const join = newLabel(builder);
  let whenFalse = join;
  if (isSome(expression.elseBranch)) whenFalse = newLabel(builder);
  const tokenId = expression.tokenId;
  endBlock(builder, {
    kind: "Branch",
    tokenId,
    condition,
    whenTrue,
    whenFalse,
  });
  startBlock(builder, whenTrue);
  lowerBlock(builder, destination, expression.thenBranch);
  goto(builder, tokenId, join);
  if (isSome(expression.elseBranch)) {
    const otherwise = expression.elseBranch.value;
    startBlock(builder, whenFalse);
    if (otherwise.kind === "Block") {
      lowerBlock(builder, destination, otherwise);
    } else {
      lowerIf(builder, destination, otherwise);
    }
    goto(builder, tokenId, join);
  }
  startBlock(builder, join);
}

/** The reference that the last dereference in reaching `expression` follows. */
function lastReference(
  expression: Semantics.Expression,
): Option<Semantics.ReferenceType> {
  if (expression.kind === "DereferenceExpression") {
    return innermostReference(expression.operand.type);
  }
  if (
    expression.kind !== "FieldAccessExpression" &&
    expression.kind !== "IndexExpression"
  ) {
    return none();
  }
  const automatic = innermostReference(expression.object.type);
  if (isSome(automatic)) return automatic;
  return lastReference(expression.object);
}

/** A place behind a reference names whatever the reference holds when it is
 * used, so the reference is copied out if code that runs first can replace
 * it. */
function pin(
  builder: Builder,
  place: Place,
  reference: Option<Semantics.ReferenceType>,
  tokenId: number,
): Place {
  if (!isSome(reference)) return place;
  let at = -1;
  place.projections.forEach((projection, index) => {
    if (projection.kind === "Deref") at = index;
  });
  if (at < 0) return place;
  const before = place.projections.slice(0, at);
  const replaceable =
    builder.reassignable.has(place.local.index) ||
    before.some((projection) => projection.kind === "Deref");
  if (!replaceable) return place;
  const type = reference.value;
  const held = { local: place.local, projections: before };
  const saved = save(builder, read(held, type, tokenId), { type, tokenId });
  assert(saved.kind !== "Const", "Expected the saved reference in a local");
  return {
    local: saved.place.local,
    projections: place.projections.slice(at),
  };
}

/** Ends the block with the bounds checks `place` needs, ahead of reads that
 * cannot throw. */
function checkIndexes(builder: Builder, place: Place, tokenId: number): void {
  if (!isChecked(place)) return;
  throwingBlock(builder, { kind: "Check", tokenId, place });
}

/** The place being written, with its indexes checked before anything on the
 * right side runs. */
function lowerTarget(
  builder: Builder,
  target: Semantics.Expression,
  tokenId: number,
  later: Semantics.Expression,
): Place {
  const place = lowerPlace(builder, target);
  checkIndexes(builder, place, tokenId);
  if (!runsCode(builder, later)) return place;
  return pin(builder, place, lastReference(target), tokenId);
}

/** Comes after the right side, which could move what holds the target. */
function writeInto(
  builder: Builder,
  target: Semantics.Expression,
  place: Place,
): void {
  if (place.projections.length === 0) return;
  const { tokenId } = target;
  builder.statements.push({ kind: "WriteInto", tokenId, place });
}

function lowerAssign(
  builder: Builder,
  expression: Semantics.AssignExpression,
): void {
  const { escaping } = builder;
  builder.escaping = escaping || holdsReference(expression.rhs.type);
  assignTo(builder, expression);
  builder.escaping = escaping;
}

function assignTo(
  builder: Builder,
  expression: Semantics.AssignExpression,
): void {
  const { tokenId, lhs, rhs } = expression;
  const place = lowerTarget(builder, lhs, tokenId, rhs);
  const inside = place.projections.length > 0;
  if (builder.needsDrop(lhs.type)) {
    const value = lowerOperand(builder, rhs);
    writeInto(builder, lhs, place);
    throwingBlock(builder, { kind: "Replace", tokenId, place, value });
    return;
  }
  // Code that runs for the value could move what is written into.
  if (!isChecked(place) && !(inside && runsCode(builder, rhs))) {
    writeInto(builder, lhs, place);
    lowerInto(builder, place, rhs);
    return;
  }
  const operand = lowerOperand(builder, rhs);
  writeInto(builder, lhs, place);
  store(builder, place, tokenId, use(operand, false));
}

/** Moves `operand` into a temporary of its own, so that it is read here. */
function save(
  builder: Builder,
  operand: Operand,
  source: { readonly type: Semantics.Type; readonly tokenId: number },
): Operand {
  const saved = localPlace(declareTemporary(builder, source.type));
  store(builder, saved, source.tokenId, use(operand, false));
  return read(saved, source.type, source.tokenId);
}

/** Reads `operand` now if evaluating `later` could change it. */
function readBefore(
  builder: Builder,
  operand: Operand,
  later: Semantics.Expression,
  source: { readonly type: Semantics.Type; readonly tokenId: number },
): Operand {
  if (operand.kind === "Const" || !runsCode(builder, later)) return operand;
  return save(builder, operand, source);
}

/** `a += b` on a type with its own `add_assign`. The right side is read before
 * the target is borrowed, so that it may read the target. */
function lowerAssignCall(
  builder: Builder,
  expression: Semantics.CompoundAssignExpression,
): void {
  const { lhs, rhs, tokenId } = expression;
  const written = lowerTarget(builder, lhs, tokenId, rhs);
  const base = throughReferences(written, lhs.type);
  let place = base.place;
  if (runsCode(builder, rhs)) {
    place = pin(builder, place, innermostReference(lhs.type), tokenId);
  }
  const unit: Semantics.Type = { kind: "UnitType", tokenId };
  const destination = localPlace(declareTemporary(builder, unit));
  const right = readApart(builder, lowerOperand(builder, rhs), place, rhs);
  const target = borrow(builder, place, base.type, true, tokenId);
  const method = `${expression.operator.slice(0, -6).toLowerCase()}_assign`;
  store(builder, destination, tokenId, {
    kind: "Call",
    callee: named(`${describeType(base.type)}::${method}`),
    arguments: [target, right],
  });
}

function lowerCompoundAssign(
  builder: Builder,
  expression: Semantics.CompoundAssignExpression,
): void {
  if (callsImpl(referent(expression.lhs.type))) {
    lowerAssignCall(builder, expression);
    return;
  }
  const operator = COMPOUND_OPERATORS.get(expression.operator);
  assert(operator !== undefined, "Expected a binary form of the operator");
  const place = lowerTarget(
    builder,
    expression.lhs,
    expression.tokenId,
    expression.rhs,
  );
  const old = read(place, expression.lhs.type, expression.lhs.tokenId);
  const source = {
    type: expression.lhs.type,
    tokenId: expression.tokenId,
  };
  const left = readBefore(builder, old, expression.rhs, source);
  const right = lowerOperand(builder, expression.rhs);
  writeInto(builder, expression.lhs, place);
  store(builder, place, expression.tokenId, {
    kind: "Rvalue",
    value: { kind: "Binary", operator, left, right },
    mayThrow: divides(operator, expression.lhs.type),
  });
}

/** Binds a pattern that cannot fail. */
function destructure(
  builder: Builder,
  pattern: Semantics.Pattern,
  place: Place,
  type: Semantics.Type,
): void {
  declaredBy(builder, place, pattern.tokenId);
  const alternatives = expandPattern(pattern, place, type);
  const names = namesOf(alternatives);
  bindMatched(builder, alternatives, names, pattern.tokenId);
}

interface Arm {
  /** `none()` matches anything, like the `else` of an `if let`. */
  readonly pattern: Option<Semantics.Pattern>;
  readonly guard: Option<Semantics.Expression>;
  readonly body: Option<Semantics.Expression>;
}

/** What every arm of one `match` shares. */
interface Match {
  readonly scrutinee: Place;
  readonly type: Semantics.Type;
  readonly destination: Option<Place>;
  readonly tokenId: number;
  readonly join: Label;
}

/** Where a guard goes when it fails. Written after the arm, so that the path
 * that passes it follows it directly. */
interface GuardFailure {
  readonly label: Label;
  readonly tokenId: number;
  readonly locals: readonly LocalId[];
  readonly target: Label;
}

function lowerGuard(
  builder: Builder,
  guard: Semantics.Expression,
  alternative: Alternative,
  names: Names,
  whenFalse: Label,
): GuardFailure {
  const { tokenId } = guard;
  const mark = builder.temporaries.length;
  const { bound, aliased } = readBeforeGuard(
    builder,
    alternative.bindings,
    names,
    tokenId,
  );
  const condition = lowerOperand(builder, guard);
  for (const tokenId of aliased) builder.aliases.delete(tokenId);
  const temporaries = builder.temporaries.splice(mark).reverse();
  const passed = newLabel(builder);
  const failed = newLabel(builder);
  endBlock(builder, {
    kind: "Branch",
    tokenId,
    condition,
    whenTrue: passed,
    whenFalse: failed,
  });
  startBlock(builder, passed);
  endLocals(builder, tokenId, temporaries);
  const locals = [...temporaries, ...bound];
  return { label: failed, tokenId, locals, target: whenFalse };
}

function lowerArmBody(
  builder: Builder,
  body: Semantics.Expression,
  destination: Option<Place>,
): void {
  const mark = builder.temporaries.length;
  if (isSome(destination)) lowerInto(builder, destination.value, body);
  else lowerDiscarded(builder, body);
  endTemporaries(builder, body.tokenId, mark);
}

/** Lowers one arm. A failed guard, or a failed last test, goes to `next`; the
 * arm that is
 * `final` is not tested, since nothing else is left to match. */
function lowerArm(
  builder: Builder,
  match: Match,
  arm: Arm,
  next: Label,
  final: boolean,
): void {
  const { scrutinee, type, tokenId } = match;
  let alternatives: Alternative[] = [{ tests: [], bindings: [] }];
  if (isSome(arm.pattern)) {
    alternatives = expandPattern(arm.pattern.value, scrutinee, type);
  }
  const scopeMark = builder.scope.length;
  const names = namesOf(alternatives);
  const body = newLabel(builder);
  const failures: GuardFailure[] = [];
  alternatives.forEach((alternative, index) => {
    const last = index === alternatives.length - 1;
    let fail = next;
    if (!last) fail = newLabel(builder);
    if (!(final && last)) {
      lowerTests(builder, alternative.tests, fail, tokenId);
    }
    if (isSome(arm.guard)) {
      const guard = arm.guard.value;
      failures.push(lowerGuard(builder, guard, alternative, names, next));
    }
    // A guard has already bound what it could without moving.
    let { bindings } = alternative;
    if (isSome(arm.guard)) {
      bindings = splitForGuard(bindings).late;
    }
    bindNames(builder, bindings, names, tokenId);
    if (alternatives.length > 1) goto(builder, tokenId, body);
    if (!last) startBlock(builder, fail);
  });
  if (alternatives.length > 1) startBlock(builder, body);
  if (isSome(arm.body)) {
    lowerArmBody(builder, arm.body.value, match.destination);
  }
  endLocals(builder, tokenId, builder.scope.splice(scopeMark).reverse());
  goto(builder, tokenId, match.join);
  for (const failure of failures) {
    startBlock(builder, failure.label);
    endLocals(builder, failure.tokenId, failure.locals);
    goto(builder, failure.tokenId, failure.target);
  }
}

/** Arms after a guard test what was matched, even if the guard replaces it. */
function holdScrutinee(
  builder: Builder,
  scrutinee: Semantics.Expression,
  place: Place,
  arms: readonly Arm[],
): Place {
  const guarded = arms.some(
    (arm) => isSome(arm.guard) && runsCode(builder, arm.guard.value),
  );
  if (!guarded) return place;
  const { type, tokenId } = scrutinee;
  const held = pin(builder, place, lastReference(scrutinee), tokenId);
  const replaceable =
    builder.reassignable.has(held.local.index) ||
    held.projections.some((projection) => projection.kind === "Deref");
  if (!replaceable || !hasCapability(type, "copy")) return held;
  // A binding that borrows has to borrow the place itself, not a copy of it.
  if (type.kind !== "ReferenceType" && arms.some(borrowsByName)) return held;
  const saved = save(builder, read(held, type, tokenId), { type, tokenId });
  assert(saved.kind !== "Const", "Expected the held value in a local");
  return saved.place;
}

function borrowsByName(arm: Arm): boolean {
  if (!isSome(arm.pattern)) return false;
  const { pattern } = arm;
  const nowhere = localPlace(RETURN_LOCAL);
  const alternatives = expandPattern(
    pattern.value,
    nowhere,
    pattern.value.type,
  );
  return alternatives.some((each) =>
    namedBindings(each).some((binding) => binding.byReference),
  );
}

/** A pattern need not take anything from the place it is matched against. */
function readScrutinee(
  builder: Builder,
  scrutinee: Semantics.Expression,
  place: Place,
): void {
  if (!isPlaceExpression(builder, scrutinee)) return;
  const { tokenId } = scrutinee;
  builder.statements.push({ kind: "Read", tokenId, place });
}

/** A new value that is matched lasts to the end of the statement. Where a
 * reference may leave the arms, it is left alone. */
function releaseAfterMatch(
  builder: Builder,
  scrutinee: Semantics.Expression,
  place: Place,
): void {
  if (builder.escaping || isPlaceExpression(builder, scrutinee)) return;
  builder.statementEnd.add(place.local.index);
}

function lowerArms(
  builder: Builder,
  place: Option<Place>,
  expression: Semantics.MatchExpression | Semantics.IfExpression,
  scrutinee: Semantics.Expression,
  arms: readonly Arm[],
): void {
  let destination = place;
  if (expression.type.kind === "UnitType") destination = none();
  const matched: Match = {
    scrutinee: lowerPlace(builder, scrutinee),
    type: scrutinee.type,
    destination,
    tokenId: expression.tokenId,
    join: newLabel(builder),
  };
  releaseAfterMatch(builder, scrutinee, matched.scrutinee);
  checkIndexes(builder, matched.scrutinee, matched.tokenId);
  readScrutinee(builder, scrutinee, matched.scrutinee);
  const held = holdScrutinee(builder, scrutinee, matched.scrutinee, arms);
  const match: Match = { ...matched, scrutinee: held };
  // Arms after the last unguarded one can never be reached.
  let end = arms.length - 1;
  while (end > 0 && isSome(arms[end]?.guard ?? none())) end -= 1;
  // With no unguarded arm, which follows an earlier error, all can be reached.
  const open = isSome(arms[end]?.guard ?? none());
  if (open) end = arms.length - 1;
  arms.slice(0, end + 1).forEach((arm, index) => {
    const next = newLabel(builder);
    lowerArm(builder, match, arm, next, index === end);
    if (index !== end) startBlock(builder, next);
    else if (open) {
      startBlock(builder, next);
      goto(builder, match.tokenId, match.join);
    }
  });
  startBlock(builder, match.join);
}

function lowerMatch(
  builder: Builder,
  place: Option<Place>,
  expression: Semantics.MatchExpression,
): void {
  const arms = expression.arms.map((arm) => ({
    pattern: some(arm.pattern),
    guard: arm.guard,
    body: some(arm.body),
  }));
  lowerArms(builder, place, expression, expression.scrutinee, arms);
}

function lowerIfLet(
  builder: Builder,
  place: Option<Place>,
  expression: Semantics.IfExpression,
  condition: Semantics.LetExpression,
): void {
  const matching: Arm = {
    pattern: some(condition.pattern),
    guard: none(),
    body: some(expression.thenBranch),
  };
  const otherwise: Arm = {
    pattern: none(),
    guard: none(),
    body: expression.elseBranch,
  };
  const arms = [matching, otherwise];
  lowerArms(builder, place, expression, condition.scrutinee, arms);
}

function lowerDiscarded(
  builder: Builder,
  expression: Semantics.Expression,
): void {
  if (expression.kind === "CompoundAssignExpression") {
    lowerCompoundAssign(builder, expression);
    return;
  }
  if (expression.kind === "AssignExpression") {
    lowerAssign(builder, expression);
    return;
  }
  if (expression.type.kind === "UnitType" && lowerFlow(builder, expression)) {
    return;
  }
  if (!isPlaceExpression(builder, expression)) {
    if (constant(builder, expression) !== undefined) return;
    lowerInto(builder, unkept(builder, expression), expression);
    return;
  }
  // Naming a place on its own still takes its value.
  const place = lowerPlace(builder, expression);
  checkIndexes(builder, place, expression.tokenId);
  const operand = read(place, expression.type, expression.tokenId);
  const taken = use(operand, false);
  store(builder, unkept(builder, expression), expression.tokenId, taken);
}

/** Lowers a `match`, `if` or block that yields nothing, and says whether
 * `expression` was one. */
function lowerFlow(
  builder: Builder,
  expression: Semantics.Expression,
): boolean {
  if (expression.kind === "MatchExpression") {
    lowerMatch(builder, none(), expression);
    return true;
  }
  if (expression.kind === "IfExpression") {
    lowerIf(builder, none(), expression);
    return true;
  }
  if (expression.kind === "Block") {
    lowerBlock(builder, none(), expression);
    return true;
  }
  return false;
}

/** A `let` with no value declares its binding, to be assigned later. */
function declareUnassigned(builder: Builder, pattern: Semantics.Pattern): void {
  // Nothing is matched, so the place only serves to name the bindings.
  const nowhere = localPlace(RETURN_LOCAL);
  const alternatives = expandPattern(pattern, nowhere, pattern.type);
  const names = namesOf(alternatives);
  const [first] = alternatives;
  assert(first !== undefined, "Expected a way through the pattern");
  for (const binding of namedBindings(first)) {
    const name = nameOf(names, binding);
    const local = localOf(builder, name, binding);
    for (const tokenId of name.tokenIds) {
      builder.localsByBinding.set(tokenId, local);
    }
  }
}

function lowerLet(builder: Builder, statement: Semantics.LetStatement): void {
  if (!isSome(statement.initializer)) {
    declareUnassigned(builder, statement.pattern);
    return;
  }
  const initializer = statement.initializer.value;
  const mark = builder.temporaries.length;
  const scopeMark = builder.scope.length;
  const { escaping } = builder;
  builder.escaping = escaping || holdsReference(initializer.type);
  bindInitialized(builder, statement, initializer);
  extendBorrowed(builder, mark, scopeMark);
  builder.escaping = escaping;
}

function bindInitialized(
  builder: Builder,
  statement: Semantics.LetStatement,
  initializer: Semantics.Expression,
): void {
  // What the statement binds outlives its temporaries.
  const started = builder.ranked++;
  if (!isPlainBinding(statement.pattern)) {
    const mark = builder.scope.length;
    const place = lowerPlace(builder, initializer);
    checkIndexes(builder, place, statement.tokenId);
    readScrutinee(builder, initializer, place);
    if (!isPlaceExpression(builder, initializer)) {
      const { pattern } = statement;
      keepNewValue(builder, pattern, place, initializer.type);
    }
    destructure(builder, statement.pattern, place, initializer.type);
    for (const local of builder.scope.slice(mark)) {
      builder.ranks.set(local.index, started);
    }
    return;
  }
  // The name is bound after the initializer, which may read what it shadows.
  if (branches(initializer)) {
    const local = allocateBinding(builder, statement.pattern);
    builder.ranks.set(local.index, started);
    const held = builder.held.length;
    hold(builder, local);
    lowerInto(builder, localPlace(local), initializer);
    builder.held.splice(held);
    bind(builder, statement.pattern, local);
    builder.ranks.set(local.index, started);
    return;
  }
  const value = evaluate(builder, initializer);
  const local = allocateBinding(builder, statement.pattern);
  bind(builder, statement.pattern, local);
  builder.ranks.set(local.index, started);
  store(builder, localPlace(local), statement.tokenId, value);
}

function lowerStatement(
  builder: Builder,
  statement: Semantics.Statement,
): void {
  // A declaration runs nothing here; its functions are lowered on their own.
  if (isDeclaration(statement)) return;
  const mark = builder.temporaries.length;
  yieldingNothing(builder, () => {
    if (statement.kind === "ExpressionStatement") {
      lowerDiscarded(builder, statement.expression);
      return;
    }
    assert(
      statement.kind === "LetStatement",
      `Cannot lower a ${statement.kind} yet`,
    );
    lowerLet(builder, statement);
  });
  endTemporaries(builder, statement.tokenId, mark);
}

/** Lowers a block's statements, stores its value in `place`, and ends the
 * bindings made since there were `scopeMark` of them, latest first. */
function lowerBlock(
  builder: Builder,
  place: Option<Place>,
  block: Semantics.Block,
  scopeMark: number = builder.scope.length,
): void {
  for (const statement of block.statements) {
    lowerStatement(builder, statement);
  }
  const held = builder.held.length;
  if (place.kind === "Some" && isSameLocal(place.value.local, RETURN_LOCAL)) {
    hold(builder, RETURN_LOCAL);
  }
  if (isSome(block.trailingExpression)) {
    const result = block.trailingExpression.value;
    const mark = builder.temporaries.length;
    if (isSome(place)) lowerInto(builder, place.value, result);
    else lowerDiscarded(builder, result);
    endTemporaries(builder, result.tokenId, mark);
  }
  const ended = builder.scope.splice(scopeMark).reverse();
  endLocals(builder, block.tokenId, ended);
  builder.held.splice(held);
}

/** A parameter with a pattern arrives in an unnamed local, which is taken
 * apart once every parameter has its own. */
function lowerParameters(
  builder: Builder,
  params: readonly Semantics.Param[],
): void {
  const patterned: [Semantics.Param, LocalId][] = [];
  for (const param of params) {
    const { pattern, type } = param;
    if (isPlainBinding(pattern)) {
      bind(builder, pattern, allocateBinding(builder, pattern));
      continue;
    }
    const declaredAt = some(pattern.tokenId);
    const local = addLocal(builder, { name: none(), type, declaredAt });
    builder.scope.push(local);
    rank(builder, local);
    patterned.push([param, local]);
  }
  for (const [param, local] of patterned) {
    const mark = builder.temporaries.length;
    destructure(builder, param.pattern, localPlace(local), param.type);
    endTemporaries(builder, param.pattern.tokenId, mark);
  }
}

function lowerFunction(
  fn: Semantics.FunctionDef,
  facts: SemanticFacts,
  context: {
    readonly ordering: Option<Semantics.Type>;
    readonly needsDrop: NeedsDrop;
    readonly structs: ReadonlyMap<string, Semantics.StructDecl>;
  },
): Body {
  const returnType: Semantics.Type = unwrapSomeOr(fn.signature.returnType, {
    kind: "UnitType",
    tokenId: fn.tokenId,
  });
  const builder: Builder = {
    facts,
    ...context,
    locals: [{ name: none(), type: returnType, declaredAt: none() }],
    localsByBinding: new Map(),
    aliases: new Map(),
    choices: new Map(),
    reassignable: new Set(),
    statementEnd: new Set(),
    handedAtOnce: new Set(),
    extended: new Set(),
    escaping: false,
    borrowed: new Set(),
    reached: new Set(),
    pending: new Map(),
    blocks: [],
    labels: new Map(),
    labelCount: 0,
    statements: [],
    scope: [],
    temporaries: [],
    held: [],
    ranks: new Map(),
    ranked: 0,
  };
  lowerParameters(builder, fn.signature.params);
  // The parameters end with the body's own bindings.
  lowerBlock(builder, some(localPlace(RETURN_LOCAL)), fn.body, 0);
  return {
    name: fn.signature.name.text,
    tokenId: fn.tokenId,
    locals: builder.locals,
    parameterCount: fn.signature.params.length,
    reassignable: builder.reassignable,
    statementEnd: builder.statementEnd,
    handedAtOnce: builder.handedAtOnce,
    extended: builder.extended,
    reached: builder.reached,
    pending: builder.pending,
    blocks: finishBlocks(builder, fn.body.tokenId),
  };
}

export function buildMir(
  program: Semantics.Program,
  facts: SemanticFacts,
  dropImplApplies: (type: Semantics.StructType) => boolean,
): MirProgram {
  const decls = collectTypeDecls(program);
  const context = {
    ordering: orderingType(program),
    needsDrop: needsDropIn(decls, dropImplApplies),
    structs: structsByName(decls),
  };
  return {
    bodies: collectOwnedFunctions(program)
      .filter((fn) => !facts.failedFunctions.has(fn.signature.name.tokenId))
      .map((fn) => lowerFunction(fn, facts, context)),
  };
}
