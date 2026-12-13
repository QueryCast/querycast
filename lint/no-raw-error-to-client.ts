import { defineRule, type ESTree } from "@oxlint/plugins";

const ERROR_NAMES = new Set(["error", "err"]);
const RESPONSE_METHODS = new Set(["json", "text", "html", "body"]);

const isErrorMessage = (node: ESTree.Node): boolean =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  ERROR_NAMES.has(node.object.name) &&
  node.property.type === "Identifier" &&
  node.property.name === "message";

const findErrorMessage = (node: ESTree.Node | null | undefined): ESTree.Node | undefined => {
  if (!node || typeof node !== "object") return undefined;
  if (isErrorMessage(node)) return node;
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return undefined;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    const children = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (child && typeof child === "object" && "type" in child) {
        const found = findErrorMessage(child as ESTree.Node);
        if (found) return found;
      }
    }
  }
  return undefined;
};

const isResponseCall = (node: ESTree.CallExpression): boolean => {
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier") return false;
  if (callee.object.type === "Identifier" && callee.object.name === "Response") return callee.property.name === "json";
  return RESPONSE_METHODS.has(callee.property.name);
};

const MESSAGE =
  "Don't send an error's own message to the client; map it to our own wording (a viewer never sees a stack trace or a warehouse's message).";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Server routes never put a caught error's message in a response body.",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        if (!isResponseCall(node)) return;
        const found = findErrorMessage(node.arguments[0]);
        if (found) context.report({ node: found, message: MESSAGE });
      },
      NewExpression(node: ESTree.NewExpression) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "Response") return;
        const found = findErrorMessage(node.arguments[0]);
        if (found) context.report({ node: found, message: MESSAGE });
      },
    };
  },
});
