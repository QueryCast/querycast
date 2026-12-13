import { defineRule, type ESTree } from "@oxlint/plugins";

const EM_DASH = "\u2014";

// A lone em dash is the empty-value placeholder in tables and scorecards, not prose.
const hasEmDashInProse = (text: string): boolean => text.includes(EM_DASH) && text !== EM_DASH;

// JSX text keeps the indentation around a placeholder on its own line, but `{a} — {b}` on one line is prose.
const hasEmDashInJsxProse = (text: string): boolean =>
  text.includes(EM_DASH) && !(text.trim() === EM_DASH && (text === EM_DASH || text.includes("\n")));

const MESSAGE = "No em dashes in copy; rewrite the phrase with a comma, colon, full stop or parentheses.";

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "User-facing strings never use an em dash.",
    },
  },
  create(context) {
    return {
      Literal(node: ESTree.Node) {
        if (node.type !== "Literal") return;
        if (typeof node.value === "string" && hasEmDashInProse(node.value)) context.report({ node, message: MESSAGE });
      },
      TemplateLiteral(node: ESTree.TemplateLiteral) {
        const text = node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join("${}");
        if (hasEmDashInProse(text)) context.report({ node, message: MESSAGE });
      },
      JSXText(node: ESTree.JSXText) {
        if (hasEmDashInJsxProse(node.value)) context.report({ node, message: MESSAGE });
      },
    };
  },
});
