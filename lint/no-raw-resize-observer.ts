import { defineRule, type ESTree } from "@oxlint/plugins";

const isResizeObserver = (callee: ESTree.Node): boolean =>
  (callee.type === "Identifier" && callee.name === "ResizeObserver") ||
  (callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.property.name === "ResizeObserver");

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Measure elements with useElementSize() or useBoxWidth(), not a hand-rolled ResizeObserver.",
    },
  },
  create(context) {
    return {
      NewExpression(node: ESTree.NewExpression) {
        if (!isResizeObserver(node.callee)) return;
        context.report({
          node,
          message: "Use useElementSize() (src/hooks/useElementSize.ts) or useBoxWidth() (src/hooks/useBoxWidth.ts) instead of a new ResizeObserver.",
        });
      },
    };
  },
});
