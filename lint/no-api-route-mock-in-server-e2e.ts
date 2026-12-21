import { defineRule, type ESTree } from "@oxlint/plugins";

const propName = (node: ESTree.MemberExpression): string | undefined => {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  return undefined;
};

const matchesApiRoute = (node: ESTree.Node | undefined): boolean => {
  if (!node) return false;
  if (node.type === "Literal") {
    if (typeof node.value === "string") return node.value.includes("/api/");
    if ("regex" in node && node.regex && typeof node.regex === "object" && "pattern" in node.regex) {
      const pattern = String((node.regex as { pattern: string }).pattern);
      return pattern.includes("\\/api\\/") || pattern.includes("/api/");
    }
  }
  if (node.type === "TemplateLiteral") {
    return node.quasis.some((q) => (q.value.cooked ?? "").includes("/api/"));
  }
  return false;
};

const containsFulfill = (node: ESTree.Node | null | undefined): boolean => {
  if (!node || typeof node !== "object") return false;
  if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && propName(node.callee) === "fulfill") {
    return true;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    const children = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (child && typeof child === "object" && "type" in child && containsFulfill(child as ESTree.Node)) return true;
    }
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Server E2E specs run against the real server; do not fulfill /api/ responses with page.route().",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        if (node.callee.type !== "MemberExpression" || propName(node.callee) !== "route") return;
        if (!matchesApiRoute(node.arguments[0] as ESTree.Node | undefined)) return;
        const handler = node.arguments[1] as ESTree.Node | undefined;
        if (!containsFulfill(handler)) return;
        context.report({
          node,
          message: "Don't fulfill /api/ responses in e2e/server/ specs; hit the real server or move mocked-API checks to unit tests.",
        });
      },
    };
  },
});
