import { defineRule, type ESTree } from "@oxlint/plugins";

const GLOBALS = new Set(["window", "globalThis", "self"]);

const isGlobalFetchMember = (node: ESTree.MemberExpression): boolean =>
  node.object.type === "Identifier" &&
  GLOBALS.has(node.object.name) &&
  ((!node.computed && node.property.type === "Identifier" && node.property.name === "fetch") ||
    (node.computed && node.property.type === "Literal" && node.property.value === "fetch"));

type Scope = { set: Map<string, unknown>; upper: Scope | null };

const isDeclared = (scope: Scope | null, name: string): boolean => {
  for (let cur = scope; cur; cur = cur.upper) if (cur.set.has(name)) return true;
  return false;
};

const MESSAGE = "Network calls live in src/app action modules, src/persistence or the src/data clients; call one of those instead of fetch.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Components, hooks, widgets and UI state never call fetch directly.",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "fetch") return;
        if (isDeclared(context.sourceCode.getScope(node) as unknown as Scope, "fetch")) return;
        context.report({ node, message: MESSAGE });
      },
      MemberExpression(node: ESTree.MemberExpression) {
        if (isGlobalFetchMember(node)) context.report({ node, message: MESSAGE });
      },
    };
  },
});
