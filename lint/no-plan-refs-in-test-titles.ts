import { defineRule, type ESTree } from "@oxlint/plugins";

import { BARE_ISSUE_REF_PATTERN, PLANNING_REF_PATTERN } from "./no-low-value-comments.ts";

const TEST_FUNCTIONS = new Set(["describe", "it", "test"]);
const TEST_TITLE_REF_PATTERN = /\b(?:[Rr]eview round \d+|[Bb]ug \d+|[Pp]hase [A-Z]\b)/u;

const calleeName = (callee: ESTree.Node): string | undefined => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression") return calleeName(callee.object);
  return undefined;
};

const titleText = (node: ESTree.Node | undefined): string | undefined => {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral") return node.quasis.map((quasi) => quasi.value.cooked ?? "").join(" ");
  return undefined;
};

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Test titles say what they check, without issue numbers or planning-doc references.",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        const name = calleeName(node.callee);
        if (!name || !TEST_FUNCTIONS.has(name)) return;
        const title = titleText(node.arguments[0] as ESTree.Node | undefined);
        if (!title || !(PLANNING_REF_PATTERN.test(title) || BARE_ISSUE_REF_PATTERN.test(title) || TEST_TITLE_REF_PATTERN.test(title))) return;
        context.report({
          node: node.arguments[0]!,
          message: "Say what the test checks; drop the issue number or planning-doc reference from its title.",
        });
      },
    };
  },
});
