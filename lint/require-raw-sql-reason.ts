import { defineRule, type ESTree } from "@oxlint/plugins";

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "A raw Kysely sql`...` template needs a comment on the line above saying what the query builder can't express.",
    },
  },
  create(context) {
    const commentEndLines = new Set<number>();
    for (const comment of context.sourceCode.getAllComments()) {
      if (comment.value.trim().length > 0) commentEndLines.add(comment.loc.end.line);
    }

    return {
      TaggedTemplateExpression(node: ESTree.TaggedTemplateExpression) {
        if (node.tag.type !== "Identifier" || node.tag.name !== "sql") return;
        if (commentEndLines.has(node.loc.start.line - 1)) return;
        context.report({
          node,
          message: "Say why this needs raw sql`...` in a comment on the line above (what the query builder can't express).",
        });
      },
    };
  },
});
