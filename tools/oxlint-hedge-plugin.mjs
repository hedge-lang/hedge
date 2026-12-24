const MUTATED_ROOTS = /^(ast|node|expr|stmt)$/;

function annotated(param) {
  switch (param.type) {
    case "TSParameterProperty":
      return annotated(param.parameter);
    case "AssignmentPattern":
      return annotated(param.left);
    case "Identifier":
      return param.name === "this" || param.typeAnnotation != null;
    default:
      return param.typeAnnotation != null;
  }
}

function checkParams(context, node) {
  for (const param of node.params) {
    if (!annotated(param)) {
      context.report({
        node: param,
        message: "Expected a type annotation on this parameter.",
      });
    }
  }
}

export default {
  meta: { name: "hedge" },
  rules: {
    "no-ast-mutation": {
      create(context) {
        return {
          AssignmentExpression(node) {
            const target = node.left.object;
            if (
              target?.type === "Identifier" &&
              MUTATED_ROOTS.test(target.name)
            ) {
              context.report({
                node,
                message:
                  "Do not mutate AST nodes directly. Use explicit transform passes.",
              });
            }
          },
        };
      },
    },
    typedef: {
      create(context) {
        const check = (node) => checkParams(context, node);
        return {
          FunctionDeclaration: check,
          FunctionExpression: check,
          TSDeclareFunction: check,
          TSEmptyBodyFunctionExpression: check,
        };
      },
    },
    "no-type-assertion": {
      create(context) {
        return {
          TSAsExpression(node) {
            context.report({
              node,
              message:
                "Avoid type assertions in compiler core. Use explicit narrowing.",
            });
          },
        };
      },
    },
  },
};
