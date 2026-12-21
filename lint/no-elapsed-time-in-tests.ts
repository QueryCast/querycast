import { defineRule, type ESTree } from "@oxlint/plugins";

const isMemberCall = (node: ESTree.CallExpression, objName: string, propName: string): boolean =>
  node.callee.type === "MemberExpression" &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === objName &&
  !node.callee.computed &&
  node.callee.property.type === "Identifier" &&
  node.callee.property.name === propName;

const isInsideExpectArg = (node: ESTree.Node): boolean => {
  let cur: ESTree.Node | null = node.parent;
  let prev: ESTree.Node = node;
  while (cur) {
    if (
      cur.type === "CallExpression" &&
      cur.callee.type === "Identifier" &&
      cur.callee.name === "expect" &&
      cur.arguments.includes(prev as ESTree.Argument)
    ) {
      return true;
    }
    if (cur.type === "ArrowFunctionExpression" || cur.type === "FunctionExpression" || cur.type === "FunctionDeclaration") {
      return false;
    }
    prev = cur;
    cur = cur.parent;
  }
  return false;
};

const isNumericLiteral = (node: ESTree.Node): boolean =>
  (node.type === "Literal" && typeof node.value === "number") ||
  (node.type === "BinaryExpression" && isNumericLiteral(node.left) && isNumericLiteral(node.right));

const isDateNowElapsed = (node: ESTree.Node | null | undefined): boolean =>
  Boolean(
    node &&
      node.type === "BinaryExpression" &&
      node.operator === "-" &&
      node.left.type === "CallExpression" &&
      isMemberCall(node.left, "Date", "now") &&
      !isNumericLiteral(node.right),
  );

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Assert on results and counts in tests, not wall-clock elapsed time.",
    },
  },
  create(context) {
    const elapsedVars = new Set<string>();
    return {
      VariableDeclarator(node: ESTree.VariableDeclarator) {
        if (node.id.type === "Identifier" && isDateNowElapsed(node.init)) {
          elapsedVars.add(node.id.name);
        }
      },
      CallExpression(node: ESTree.CallExpression) {
        if (isMemberCall(node, "performance", "now")) {
          context.report({
            node,
            message: "Don't measure elapsed time with performance.now() in tests; assert on results and counts instead.",
          });
          return;
        }
        if (node.callee.type === "Identifier" && node.callee.name === "expect") {
          const arg = node.arguments[0];
          if (arg?.type === "Identifier" && elapsedVars.has(arg.name)) {
            context.report({
              node: arg,
              message: "Don't assert on wall-clock elapsed time with Date.now() in tests; use fake timers or assert on results and counts.",
            });
          }
        }
      },
      BinaryExpression(node: ESTree.BinaryExpression) {
        if (!isDateNowElapsed(node) || !isInsideExpectArg(node)) return;
        context.report({
          node,
          message: "Don't assert on wall-clock elapsed time with Date.now() in tests; use fake timers or assert on results and counts.",
        });
      },
    };
  },
});
