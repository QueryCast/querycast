import { defineRule, type ESTree } from "@oxlint/plugins";

const DIALOGS = new Set(["alert", "confirm", "prompt"]);
const GLOBALS = new Set(["window", "globalThis", "self"]);

type Scope = { set: Map<string, unknown>; upper: Scope | null };

const isDeclared = (scope: Scope | null, name: string): boolean => {
  for (let cur = scope; cur; cur = cur.upper) if (cur.set.has(name)) return true;
  return false;
};

const dialogName = (callee: ESTree.Node, scope: Scope): string | undefined => {
  if (callee.type === "Identifier" && DIALOGS.has(callee.name)) return isDeclared(scope, callee.name) ? undefined : callee.name;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    GLOBALS.has(callee.object.name) &&
    callee.property.type === "Identifier" &&
    DIALOGS.has(callee.property.name)
  ) {
    return callee.property.name;
  }
  return undefined;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Use the app's own dialogs, not the browser's alert, confirm or prompt.",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        const name = dialogName(node.callee, context.sourceCode.getScope(node) as unknown as Scope);
        if (!name) return;
        context.report({
          node,
          message: `Don't call ${name}(); use ConfirmDialog (src/components/ui/ConfirmDialog.tsx) or an in-place message.`,
        });
      },
    };
  },
});
