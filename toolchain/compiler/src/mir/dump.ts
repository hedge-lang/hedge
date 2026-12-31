/** Renders a MIR body as text, for tests and debugging. */

import { assert, assertNever } from "../assert.js";
import { mapSome, unwrapSomeOr, type Option } from "../option.js";
import { describeType } from "../semantics/names.js";
import {
  RETURN_LOCAL,
  type BasicBlock,
  type Body,
  type Fields,
  type Local,
  type Operand,
  type Operation,
  type PatternTest,
  type Place,
  type Projection,
  type RangeValue,
  type Rvalue,
  type Statement,
  type Terminator,
} from "./ast.js";

function dumpProjected(base: string, projection: Projection): string {
  switch (projection.kind) {
    case "Field":
      return `${base}.${projection.name}`;
    case "Variant":
      return `(${base} as ${projection.name})`;
    case "Range":
      return `${base}[${projection.start}..${projection.end}]`;
    case "Deref":
      return `(*${base})`;
    case "Element":
      return `${base}[${projection.position}]`;
    case "Index":
      return `${base}[_${projection.index.index}]`;
    default:
      return assertNever(projection);
  }
}

function dumpPlace(place: Place): string {
  let text = `_${place.local.index}`;
  for (const projection of place.projections) {
    text = dumpProjected(text, projection);
  }
  return text;
}

function dumpOperand(operand: Operand): string {
  switch (operand.kind) {
    case "Copy":
      return `copy ${dumpPlace(operand.place)}`;
    case "Move":
      return `move ${dumpPlace(operand.place)}`;
    case "Const":
      return `const ${operand.value}`;
    default:
      return assertNever(operand);
  }
}

function dumpOperands(operands: readonly Operand[]): string {
  return operands.map(dumpOperand).join(", ");
}

function dumpConstruction(path: string, fields: Fields): string {
  switch (fields.kind) {
    case "Unit":
      return path;
    case "Tuple":
      return `${path}(${dumpOperands(fields.operands)})`;
    case "Record": {
      const named = fields.fields.map(
        (field) => `${field.name}: ${dumpOperand(field.operand)}`,
      );
      return `${path} { ${named.join(", ")} }`;
    }
    default:
      return assertNever(fields);
  }
}

function dumpTuple(elements: readonly Operand[]): string {
  if (elements.length === 1) return `(${dumpOperands(elements)},)`;
  return `(${dumpOperands(elements)})`;
}

function dumpRange(range: RangeValue): string {
  const bound = (operand: Option<Operand>): string =>
    unwrapSomeOr(mapSome(operand, dumpOperand), "");
  let dots = "..";
  if (range.inclusive) dots = "..=";
  return `${bound(range.start)}${dots}${bound(range.end)}`;
}

/** A function named outright is written as a name, not as a constant. */
function dumpCallee(callee: Operand): string {
  if (callee.kind === "Const") return callee.value;
  return dumpOperand(callee);
}

function dumpRvalue(value: Rvalue): string {
  switch (value.kind) {
    case "Use":
      return dumpOperand(value.operand);
    case "Ref": {
      let sigil = "&";
      if (value.mutable) sigil = "&mut ";
      return `${sigil}${dumpPlace(value.place)}`;
    }
    case "Construct":
      return dumpConstruction(value.path, value.fields);
    case "Array":
      return `[${dumpOperands(value.elements)}]`;
    case "Tuple":
      return dumpTuple(value.elements);
    case "Range":
      return dumpRange(value);
    case "Repeat":
      return `[${dumpOperand(value.value)}; ${value.count}]`;
    case "OrderingTest":
    case "Unary":
      return `${value.operator}(${dumpOperand(value.operand)})`;
    case "Binary":
      return `${value.operator}(${dumpOperand(value.left)}, ${dumpOperand(value.right)})`;
    default:
      return assertNever(value);
  }
}

function dumpStatement(statement: Statement): string {
  switch (statement.kind) {
    case "Assign":
      return `${dumpPlace(statement.place)} = ${dumpRvalue(statement.value)}`;
    case "Read":
      return `read ${dumpPlace(statement.place)}`;
    case "WriteInto":
      return `into ${dumpPlace(statement.place)}`;
    case "ScopeEnd":
      return `end _${statement.local.index}`;
    default:
      return assertNever(statement);
  }
}

function dumpOperation(operation: Operation): string {
  switch (operation.kind) {
    case "Drop":
      return `drop ${dumpPlace(operation.place)}`;
    case "Replace":
      return `replace ${dumpPlace(operation.place)} = ${dumpOperand(operation.value)}`;
    case "Check":
      return `check ${dumpPlace(operation.place)}`;
    case "Assign":
      return `${dumpPlace(operation.place)} = ${dumpRvalue(operation.value)}`;
    case "Call": {
      const operands = operation.arguments.map(dumpOperand).join(", ");
      return `${dumpPlace(operation.destination)} = call ${dumpCallee(operation.callee)}(${operands})`;
    }
    default:
      return assertNever(operation);
  }
}

const COMPARISONS = { Eq: "==", Ge: ">=", Le: "<=" };

function dumpTest(test: PatternTest): string {
  if (test.kind === "Variant") return `is ${test.name}`;
  return `${COMPARISONS[test.operator]} const ${test.value}`;
}

function dumpTerminator(terminator: Terminator): string {
  switch (terminator.kind) {
    case "Return":
      return "return";
    case "Resume":
      return "resume";
    case "Goto":
      return `goto -> bb${terminator.target.index}`;
    case "Test": {
      const asked = `${dumpPlace(terminator.place)} ${dumpTest(terminator.test)}`;
      return `if ${asked} -> bb${terminator.whenTrue.index}, else bb${terminator.whenFalse.index}`;
    }
    case "Branch":
      return `if ${dumpOperand(terminator.condition)} -> bb${terminator.whenTrue.index}, else bb${terminator.whenFalse.index}`;
    case "MayThrow":
      return `${dumpOperation(terminator.operation)} -> bb${terminator.target.index}, unwind bb${terminator.unwind.index}`;
    default:
      return assertNever(terminator);
  }
}

function dumpBlock(block: BasicBlock, index: number): readonly string[] {
  return [
    `  bb${index}:`,
    ...block.statements.map((s) => `    ${dumpStatement(s)}`),
    `    ${dumpTerminator(block.terminator)}`,
  ];
}

function dumpLocal(local: Local, id: number): string {
  const name = unwrapSomeOr(
    mapSome(local.name, (text) => ` ${text}`),
    "",
  );
  return `_${id}${name}: ${describeType(local.type)}`;
}

export function dumpMir(body: Body): string {
  const locals = body.locals.map((local, id) => dumpLocal(local, id));
  const firstDeclared = RETURN_LOCAL.index + 1 + body.parameterCount;
  const parameters = locals.slice(RETURN_LOCAL.index + 1, firstDeclared);
  const result = body.locals[RETURN_LOCAL.index];
  assert(result !== undefined, "Expected a local for the result");
  const returnType = describeType(result.type);
  return [
    `fn ${body.name}(${parameters.join(", ")}) -> ${returnType}`,
    ...locals.slice(firstDeclared).map((local) => `  let ${local}`),
    ...body.blocks.flatMap((block, index) => dumpBlock(block, index)),
  ].join("\n");
}
