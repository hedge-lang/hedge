import { isSome, mapSome, none, some, type Option } from "../option.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

interface SignatureTypes {
  readonly params: readonly Semantics.Type[];
  readonly returnType: Option<Semantics.Type>;
}

function receiverLifetime(receiver: Option<Parser.Receiver>): Option<string> {
  if (!isSome(receiver)) return none();
  return mapSome(receiver.value.lifetime, (lifetime) => lifetime.name);
}

function fill(type: Semantics.Type, next: () => string): Semantics.Type {
  switch (type.kind) {
    case "ReferenceType":
      return { ...type, referent: fill(type.referent, next) };
    case "ArrayType":
      return { ...type, elementType: fill(type.elementType, next) };
    case "StructType":
    case "EnumType":
      return {
        ...type,
        lifetimeArguments: type.lifetimeArguments.map((argument) =>
          isSome(argument) ? argument : some(next()),
        ),
        typeArguments: type.typeArguments.map((argument) =>
          fill(argument, next),
        ),
      };
    default:
      return type;
  }
}

/** The lifetimes of the structs and enums in `type`. References nested in it
 * do not count towards elision. */
function structLifetimes(type: Semantics.Type): readonly Option<string>[] {
  switch (type.kind) {
    case "ArrayType":
      return structLifetimes(type.elementType);
    case "StructType":
    case "EnumType":
      return [
        ...type.lifetimeArguments,
        ...type.typeArguments.flatMap(structLifetimes),
      ];
    default:
      return [];
  }
}

/** The lifetime the elision rules give a return type, if they give one. */
function returnedLifetime(
  receiver: Option<Parser.Receiver>,
  params: readonly Semantics.Type[],
  selfType: Option<Semantics.Type>,
): Option<string> {
  const fromReceiver = receiverLifetime(receiver);
  if (isSome(fromReceiver)) return fromReceiver;
  const borrowed = params.flatMap((param) =>
    param.kind === "ReferenceType" ? [param.lifetime] : structLifetimes(param),
  );
  // Only a by-value receiver gets this far, and it borrows like a parameter.
  if (isSome(receiver) && isSome(selfType)) {
    borrowed.push(...structLifetimes(selfType.value));
  }
  const [first] = borrowed;
  return borrowed.length === 1 && first !== undefined ? first : none();
}

interface FilledSignatureTypes extends SignatureTypes {
  readonly selfType: Option<Semantics.Type>;
}

/** Names the lifetimes a signature leaves off its struct and enum types.
 * Parser elision handles references, but cannot know which types take one. */
export function fillSignatureLifetimes(
  receiver: Option<Parser.Receiver>,
  signature: SignatureTypes,
  selfType: Option<Semantics.Type> = none(),
): FilledSignatureTypes {
  let count = 0;
  // `#` cannot appear in a written lifetime.
  const fresh = (): string => `#${(count++).toString()}`;
  const filledSelf = mapSome(selfType, (type) => fill(type, fresh));
  const params = signature.params.map((param) => fill(param, fresh));
  const returned = returnedLifetime(receiver, params, filledSelf);
  const next = isSome(returned) ? (): string => returned.value : fresh;
  return {
    selfType: filledSelf,
    params,
    returnType: mapSome(signature.returnType, (type) => fill(type, next)),
  };
}
