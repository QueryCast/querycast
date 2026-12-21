import { defineRule, type ESTree } from "@oxlint/plugins";

const propName = (node: ESTree.MemberExpression): string | undefined => {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  return undefined;
};

const findExpectArg = (callee: ESTree.MemberExpression): ESTree.Node | undefined => {
  let obj: ESTree.Node = callee.object;
  if (obj.type === "MemberExpression" && propName(obj) === "not") obj = obj.object;
  if (obj.type === "CallExpression" && obj.callee.type === "Identifier" && obj.callee.name === "expect") {
    return obj.arguments[0] as ESTree.Node | undefined;
  }
  return undefined;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Catch vacuous expect(a && b).toBeDefined() assertions that pass when the left side is false or null.",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        if (node.callee.type !== "MemberExpression") return;
        const matcher = propName(node.callee);
        const isDefinedCheck =
          matcher === "toBeDefined" ||
          (matcher === "toBeUndefined" &&
            node.callee.object.type === "MemberExpression" &&
            propName(node.callee.object) === "not");
        if (!isDefinedCheck) return;
        const arg = findExpectArg(node.callee);
        if (arg?.type === "LogicalExpression" && arg.operator === "&&") {
          context.report({
            node: arg,
            message: "When the left side of && is false, null, 0 or '', the expression is still defined; assert each condition directly.",
          });
        }
      },
    };
  },
});
