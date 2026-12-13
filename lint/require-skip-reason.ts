import { defineRule, type ESTree } from "@oxlint/plugins";

const TEST_FUNCTIONS = new Set(["describe", "it", "test"]);
const SKIP_METHODS = new Set(["skip", "todo", "fixme"]);
const QUARANTINE_PATTERN = /^\s*quarantine:\s+#[1-9]\d*\s+\S/u;

const propertyName = (node: ESTree.MemberExpression): string | undefined => {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  return undefined;
};

const CONTEXT_NAMES = new Set(["ctx", "context"]);

const chainPropertyNames = (callee: ESTree.Node): string[] => {
  const names: string[] = [];
  let cur: ESTree.Node = callee;
  while (cur.type === "MemberExpression") {
    const name = propertyName(cur);
    if (name) names.push(name);
    cur = cur.object;
  }
  return names;
};

const isUnconditionalContextSkip = (node: ESTree.CallExpression): boolean => {
  if (node.callee.type !== "MemberExpression" || propertyName(node.callee) !== "skip") return false;
  if (node.callee.object.type !== "Identifier" || !CONTEXT_NAMES.has(node.callee.object.name)) return false;
  const condition = node.arguments[0];
  return !condition || (condition.type === "Literal" && condition.value === true);
};

const calleeRootName = (callee: ESTree.Node): string | undefined => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression") return calleeRootName(callee.object);
  return undefined;
};

const isNonEmptyStringNode = (node: ESTree.Node | undefined): boolean => {
  if (!node) return false;
  if (node.type === "Literal" && typeof node.value === "string") return node.value.trim().length > 0;
  if (node.type === "TemplateLiteral") {
    return node.expressions.length > 0 || node.quasis.some((q) => (q.value.cooked ?? "").trim().length > 0);
  }
  return false;
};

const isConditionalPlaywrightSkip = (node: ESTree.CallExpression, method: string): boolean => {
  if (method !== "skip" && method !== "fixme") return false;
  if (node.callee.type !== "MemberExpression") return false;
  if (node.callee.object.type !== "Identifier" || node.callee.object.name !== "test") return false;
  if (node.arguments.length !== 2) return false;
  const [condition, reason] = node.arguments;
  if (!condition || !reason) return false;
  // Exclude `test.skip("title", () => {})`, `test.skip("title", "reason")`, and unconditional `test.skip(true, "reason")`.
  if (condition.type === "Literal" && (typeof condition.value === "string" || condition.value === true)) return false;
  if (condition.type === "TemplateLiteral") return false;
  return isNonEmptyStringNode(reason);
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Unconditionally skipped or todo tests require a `// quarantine: #<issue> <why>` comment on the line above.",
    },
  },
  create(context) {
    const quarantineLines = new Set<number>();
    for (const comment of context.sourceCode.getAllComments()) {
      if (comment.type === "Line" && QUARANTINE_PATTERN.test(comment.value)) {
        quarantineLines.add(comment.loc.end.line);
      }
    }

    return {
      CallExpression(node: ESTree.CallExpression) {
        if (node.callee.type !== "MemberExpression") return;
        if (isUnconditionalContextSkip(node)) {
          if (quarantineLines.has(node.loc.start.line - 1)) return;
          context.report({
            node,
            message: "An unconditional ctx.skip() needs `// quarantine: #<issue> <why>` on the line above, or pass the condition: `ctx.skip(cond)`.",
          });
          return;
        }
        const method = propertyName(node.callee);
        const root = calleeRootName(node.callee);
        if (!method || !root || !TEST_FUNCTIONS.has(root)) return;
        const alwaysSkips =
          chainPropertyNames(node.callee).some((name) => SKIP_METHODS.has(name)) ||
          (method === "skipIf" && node.arguments[0]?.type === "Literal" && node.arguments[0].value === true);
        if (!alwaysSkips) return;

        if (SKIP_METHODS.has(method) && isConditionalPlaywrightSkip(node, method)) return;
        if (quarantineLines.has(node.loc.start.line - 1)) return;

        context.report({
          node,
          message:
            "Skipped or todo tests need `// quarantine: #<issue> <why>` on the line above, or use a conditional skip (`skipIf(cond)` / `test.skip(cond, \"reason\")`).",
        });
      },
    };
  },
});
