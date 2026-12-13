import { defineRule } from "@oxlint/plugins";

const DISABLE_PATTERN = /^\s*(?:eslint|oxlint)-disable(?:-next-line|-line)?(?:\s|$)/u;
const REASON_PATTERN = /\s--\s*\S/u;

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Every lint suppression says why, after ` -- `.",
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (!DISABLE_PATTERN.test(comment.value) || REASON_PATTERN.test(comment.value)) continue;
          context.report({
            loc: comment.loc,
            message: "Say why the rule doesn't apply here: `oxlint-disable-next-line <rule> -- <reason>`.",
          });
        }
      },
    };
  },
});
