import { defineRule, type ESTree } from "@oxlint/plugins";

const LIVE_KINDS = new Set(["bigquery", "postgres", "clickhouse", "mysql", "databricks"]);

const isKindAccess = (node: ESTree.Node): boolean =>
  (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier" && node.property.name === "kind") ||
  (node.type === "Identifier" && node.name === "kind");

const liveKindLiteral = (node: ESTree.Node): string | undefined =>
  node.type === "Literal" && typeof node.value === "string" && LIVE_KINDS.has(node.value) ? node.value : undefined;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Shared query and interaction code checks a data source's kind with isLiveSource(), never a source type.",
    },
  },
  create(context) {
    return {
      SwitchStatement(node: ESTree.SwitchStatement) {
        if (!isKindAccess(node.discriminant)) return;
        for (const switchCase of node.cases) {
          const kind = switchCase.test && liveKindLiteral(switchCase.test);
          if (!kind) continue;
          context.report({
            node: switchCase,
            message: `Use isLiveSource() from src/document/types.ts, not \`case "${kind}"\`; shared code must work for every live source.`,
          });
        }
      },
      BinaryExpression(node: ESTree.BinaryExpression) {
        if (!["===", "!==", "==", "!="].includes(node.operator)) return;
        const kind =
          (isKindAccess(node.left) && liveKindLiteral(node.right)) || (isKindAccess(node.right) && liveKindLiteral(node.left));
        if (!kind) return;
        context.report({
          node,
          message: `Use isLiveSource() from src/document/types.ts, not \`kind ${node.operator} "${kind}"\`; shared code must work for every live source.`,
        });
      },
    };
  },
});
