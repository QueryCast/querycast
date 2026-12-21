import { defineRule, type ESTree } from "@oxlint/plugins";

type Loop = ESTree.WhileStatement | ESTree.DoWhileStatement | ESTree.ForStatement;

const isFunction = (node: ESTree.Node): boolean =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration";

const contains = (node: ESTree.Node | null | undefined, match: (n: ESTree.Node) => boolean): boolean => {
  if (!node || typeof node !== "object") return false;
  if (match(node)) return true;
  if (isFunction(node)) return false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    const children = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (child && typeof child === "object" && "type" in child && contains(child as ESTree.Node, match)) return true;
    }
  }
  return false;
};

const isAwait = (node: ESTree.Node): boolean => node.type === "AwaitExpression";
const isExit = (node: ESTree.Node): boolean => node.type === "BreakStatement" || node.type === "ReturnStatement";

const isMicrotaskTick = (node: ESTree.Node): boolean => {
  if (node.type !== "AwaitExpression") return false;
  const arg = node.argument;
  if (arg.type !== "CallExpression") return false;
  if (arg.callee.type === "MemberExpression") {
    const obj = arg.callee.object;
    const prop = !arg.callee.computed && arg.callee.property.type === "Identifier" ? arg.callee.property.name : undefined;
    if (obj.type === "Identifier" && obj.name === "Promise" && prop === "resolve") return true;
  }
  return false;
};

// `for (let i = 0; i < n; i++) await step(i)` drives n steps; it polls when it exits early, has no bound, or spins on Promise.resolve().
const isPoll = (node: Loop): boolean => {
  if (node.type === "ForStatement") {
    if (!contains(node.body, isAwait)) return false;
    return !node.test || contains(node.body, isExit) || contains(node.body, isMicrotaskTick);
  }
  return contains(node.body, isAwait) || contains(node.test, isAwait);
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Don't hand-roll a polling loop in tests; use vi.waitFor() or expect.poll().",
    },
  },
  create(context) {
    const check = (node: Loop) => {
      if (!isPoll(node)) return;
      context.report({
        node,
        message: "Don't poll with a hand-rolled loop; await the milestone with vi.waitFor() or expect.poll() instead.",
      });
    };
    return { WhileStatement: check, DoWhileStatement: check, ForStatement: check };
  },
});
