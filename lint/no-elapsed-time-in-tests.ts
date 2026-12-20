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

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Assert on results and counts in tests, not wall-clock elapsed time.",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        if (isMemberCall(node, "performance", "now")) {
          context.report({
            node,
            message: "Don't measure elapsed time with performance.now() in tests; assert on results and counts instead.",
          });
        }
      },
      BinaryExpression(node: ESTree.BinaryExpression) {
        if (node.operator !== "-") return;
        if (node.left.type !== "CallExpression" || !isMemberCall(node.left, "Date", "now")) return;
        if (isNumericLiteral(node.right)) return;
        if (!isInsideExpectArg(node)) return;
        context.report({
          node,
          message: "Don't assert on wall-clock elapsed time with Date.now() in tests; use fake timers or assert on results and counts.",
        });
      },
    };
  },
});
