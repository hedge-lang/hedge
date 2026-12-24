const MUTATED_ROOTS = /^(ast|node|expr|stmt)$/;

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
