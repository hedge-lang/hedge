import path from "node:path";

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
    "package-boundaries": {
      meta: { schema: [{ type: "object" }] },
      create(context) {
        const { packages, allow } = context.options[0];
        const toPosix = (p) => p.split(path.sep).join("/");
        const packageOfPath = (file) => {
          const match = /(?:^|\/)toolchain\/([^/]+)\//.exec(toPosix(file));
          return match !== null && match[1] in packages ? match[1] : undefined;
        };
        const packageOfSpecifier = (specifier, dir) => {
          if (specifier.startsWith(".")) {
            return packageOfPath(path.resolve(dir, specifier) + "/");
          }
          return Object.keys(packages).find(
            (name) =>
              specifier === packages[name] ||
              specifier.startsWith(packages[name] + "/"),
          );
        };
        const from = packageOfPath(context.filename);
        if (from === undefined) {
          return {};
        }
        const dir = path.dirname(context.filename);
        const check = (source) => {
          if (typeof source?.value !== "string") {
            return;
          }
          const to = packageOfSpecifier(source.value, dir);
          if (to !== undefined && to !== from && !allow[from].includes(to)) {
            context.report({
              node: source,
              message: `toolchain/${from} must not depend on toolchain/${to}.`,
            });
          }
        };
        return {
          ImportDeclaration: (node) => check(node.source),
          ExportAllDeclaration: (node) => check(node.source),
          ExportNamedDeclaration: (node) => check(node.source),
          ImportExpression: (node) => check(node.source),
          CallExpression(node) {
            if (
              node.callee.type === "Identifier" &&
              node.callee.name === "require"
            ) {
              check(node.arguments[0]);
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
