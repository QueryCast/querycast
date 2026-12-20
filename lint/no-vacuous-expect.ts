import { defineRule, type ESTree } from "@oxlint/plugins";

const BOOLEAN_BINARY_OPS = new Set(["in", "instanceof", "==", "!=", "===", "!==", "<", "<=", ">", ">="]);
const TEST_FUNCTIONS = new Set(["it", "test"]);

const propName = (node: ESTree.MemberExpression): string | undefined => {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  return undefined;
};

const isBooleanExpr = (node: ESTree.Node): boolean => {
  if (node.type === "BinaryExpression") return BOOLEAN_BINARY_OPS.has(node.operator);
  if (node.type === "UnaryExpression" && node.operator === "!") return true;
  if (node.type === "Literal" && typeof node.value === "boolean") return true;
  return false;
};

const calleeRoot = (callee: ESTree.Node): string | undefined => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression") return calleeRoot(callee.object);
  return undefined;
};

const findExpectArg = (callee: ESTree.MemberExpression): ESTree.Node | undefined => {
  let obj: ESTree.Node = callee.object;
  if (obj.type === "MemberExpression" && propName(obj) === "not") obj = obj.object;
  if (obj.type === "CallExpression" && obj.callee.type === "Identifier" && obj.callee.name === "expect") {
    return obj.arguments[0] as ESTree.Node | undefined;
  }
  return undefined;
};

const isNotCalledMatcher = (node: ESTree.CallExpression): boolean => {
  if (node.callee.type !== "MemberExpression") return false;
  const matcher = propName(node.callee);
  const obj = node.callee.object;
  if (matcher === "toHaveBeenCalledTimes" && node.arguments[0]?.type === "Literal" && node.arguments[0].value === 0) {
    return Boolean(findExpectArg(node.callee));
  }
  if (
    (matcher === "toHaveBeenCalled" || matcher === "toHaveBeenCalledWith") &&
    obj.type === "MemberExpression" &&
    propName(obj) === "not"
  ) {
    return Boolean(findExpectArg(node.callee));
  }
  return false;
};

const contains = (node: ESTree.Node | null | undefined, match: (n: ESTree.Node) => boolean): boolean => {
  if (!node || typeof node !== "object") return false;
  if (match(node)) return true;
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration") {
    return false;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    const children = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (child && typeof child === "object" && "type" in child && contains(child as ESTree.Node, match)) return true;
    }
  }
  return false;
};

const isRenderToStaticMarkup = (node: ESTree.Node): boolean =>
  node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "renderToStaticMarkup";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Catch vacuous assertions that pass even when the tested behaviour regresses.",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        if (node.callee.type === "MemberExpression") {
          const matcher = propName(node.callee);
          const isDefinedCheck =
            matcher === "toBeDefined" ||
            (matcher === "toBeUndefined" &&
              node.callee.object.type === "MemberExpression" &&
              propName(node.callee.object) === "not");
          if (isDefinedCheck) {
            const arg = findExpectArg(node.callee);
            if (arg?.type === "LogicalExpression" && arg.operator === "&&" && isBooleanExpr(arg.left)) {
              context.report({
                node: arg,
                message: "A boolean && expression evaluates to false (which is defined) when the left side fails; assert the condition directly.",
              });
            }
          }
        }

        const root = calleeRoot(node.callee);
        if (!root || !TEST_FUNCTIONS.has(root)) return;
        const body = node.arguments[1];
        if (!body || (body.type !== "ArrowFunctionExpression" && body.type !== "FunctionExpression")) return;
        if (!contains(body.body, isRenderToStaticMarkup)) return;
        if (contains(body.body, (n) => n.type === "CallExpression" && isNotCalledMatcher(n))) {
          context.report({
            node: body,
            message: "renderToStaticMarkup never runs React effects; asserting a spy was not called in an SSR test gives false confidence.",
          });
        }
      },
    };
  },
});
