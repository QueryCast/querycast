import { defineRule, type ESTree } from "@oxlint/plugins";

const TIMER_GLOBALS = new Set(["globalThis", "window", "self"]);
const FETCH_NAME_PATTERN = /^(?:(?:mock|fake|stub)fetch|fetch(?:mock|fake|stub)?)$/iu;

const propertyName = (node: ESTree.MemberExpression): string | undefined => {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  return undefined;
};

const isSetTimeoutCall = (node: ESTree.CallExpression): boolean => {
  if (node.callee.type === "Identifier" && node.callee.name === "setTimeout") return true;
  if (
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "Identifier" &&
    TIMER_GLOBALS.has(node.callee.object.name) &&
    propertyName(node.callee) === "setTimeout"
  ) {
    return true;
  }
  return false;
};

const containsSetTimeout = (node: ESTree.Node | null | undefined): boolean => {
  if (!node || typeof node !== "object") return false;
  if (node.type === "CallExpression" && isSetTimeoutCall(node)) return true;
  // Don't descend into nested function bodies inside the Promise executor.
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration") {
    return false;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && "type" in item && containsSetTimeout(item as ESTree.Node)) return true;
      }
    } else if (value && typeof value === "object" && "type" in value) {
      if (containsSetTimeout(value as ESTree.Node)) return true;
    }
  }
  return false;
};

const isMockWrapperCall = (node: ESTree.CallExpression, child: ESTree.Node): boolean => {
  if (!node.arguments.includes(child as ESTree.Argument)) return false;
  if (node.callee.type === "Identifier" && node.callee.name === "mock") return true;
  if (
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "Identifier" &&
    (node.callee.object.name === "vi" || node.callee.object.name === "jest") &&
    propertyName(node.callee) === "fn"
  ) {
    return true;
  }
  return false;
};

const isFetchSpyChain = (node: ESTree.Node): boolean => {
  if (node.type !== "CallExpression") return false;
  if (
    node.callee.type === "MemberExpression" &&
    propertyName(node.callee) === "spyOn" &&
    node.arguments[1]?.type === "Literal" &&
    node.arguments[1].value === "fetch"
  ) {
    return true;
  }
  if (node.callee.type === "MemberExpression") return isFetchSpyChain(node.callee.object);
  return false;
};

const isMockedNetworkHandlerFn = (fn: ESTree.Node): boolean => {
  if (fn.type === "FunctionDeclaration" && fn.id && FETCH_NAME_PATTERN.test(fn.id.name)) return true;

  let child: ESTree.Node = fn;
  let parent: ESTree.Node | null = fn.parent;
  while (parent) {
    if (
      parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSNonNullExpression" ||
      (parent.type === "CallExpression" && isMockWrapperCall(parent, child))
    ) {
      child = parent;
      parent = parent.parent;
      continue;
    }
    break;
  }
  if (!parent) return false;

  if (parent.type === "CallExpression" && parent.arguments.includes(child as ESTree.Argument)) {
    if (parent.callee.type === "MemberExpression") {
      const prop = propertyName(parent.callee);
      if (prop === "route") return true;
      if (prop === "stubGlobal" && parent.arguments[0]?.type === "Literal" && parent.arguments[0].value === "fetch") return true;
      if ((prop === "mockImplementation" || prop === "mockImplementationOnce") && isFetchSpyChain(parent.callee.object)) {
        return true;
      }
    }
  }

  if (parent.type === "Property" && parent.value === child) {
    if (!parent.computed && parent.key.type === "Identifier" && parent.key.name === "fetch") return true;
    if (parent.key.type === "Literal" && parent.key.value === "fetch") return true;
  }

  if (parent.type === "AssignmentExpression" && parent.right === child) {
    if (parent.left.type === "Identifier" && parent.left.name === "fetch") return true;
    if (parent.left.type === "MemberExpression" && propertyName(parent.left) === "fetch") return true;
  }

  if (parent.type === "VariableDeclarator" && parent.init === child) {
    if (parent.id.type === "Identifier" && FETCH_NAME_PATTERN.test(parent.id.name)) return true;
  }

  return false;
};

const isInsideMockedNetworkHandler = (node: ESTree.Node): boolean => {
  let cur: ESTree.Node | null = node.parent;
  while (cur) {
    if (
      (cur.type === "ArrowFunctionExpression" || cur.type === "FunctionExpression" || cur.type === "FunctionDeclaration") &&
      isMockedNetworkHandlerFn(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Don't sleep in tests; await the promise, response or event instead.",
    },
  },
  create(context) {
    const timerSleeps = new Set<string>();
    const timerNamespaces = new Set<string>();
    return {
      ImportDeclaration(node: ESTree.ImportDeclaration) {
        if (node.source.value !== "node:timers/promises" && node.source.value !== "timers/promises") return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier" || specifier.type === "ImportDefaultSpecifier") {
            timerNamespaces.add(specifier.local.name);
          } else if (
            specifier.type === "ImportSpecifier" &&
            (specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value) === "setTimeout"
          ) {
            timerSleeps.add(specifier.local.name);
          }
        }
      },
      CallExpression(node: ESTree.CallExpression) {
        const isTimerSleep =
          (node.callee.type === "Identifier" && timerSleeps.has(node.callee.name)) ||
          (node.callee.type === "MemberExpression" &&
            node.callee.object.type === "Identifier" &&
            timerNamespaces.has(node.callee.object.name) &&
            propertyName(node.callee) === "setTimeout");
        if (isTimerSleep) {
          if (isInsideMockedNetworkHandler(node)) return;
          context.report({
            node,
            message: "Don't sleep with setTimeout from node:timers/promises in tests; await the real event or use fake timers.",
          });
          return;
        }
        if (node.callee.type !== "MemberExpression") return;
        const prop = propertyName(node.callee);
        if (prop === "waitForTimeout") {
          context.report({
            node,
            message: "Don't call waitForTimeout() in tests; use a web-first assertion or await the response/event instead.",
          });
          return;
        }
        if (node.callee.object.type === "Identifier" && node.callee.object.name === "Bun" && (prop === "sleep" || prop === "sleepSync")) {
          if (isInsideMockedNetworkHandler(node)) return;
          context.report({
            node,
            message: "Don't call Bun.sleep() in tests; await the promise, response or event instead.",
          });
        }
      },
      NewExpression(node: ESTree.NewExpression) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "Promise") return;
        const executor = node.arguments[0];
        if (!executor || (executor.type !== "ArrowFunctionExpression" && executor.type !== "FunctionExpression")) return;
        if (!containsSetTimeout(executor.body)) return;
        if (isInsideMockedNetworkHandler(node)) return;
        context.report({
          node,
          message:
            "Don't sleep with a setTimeout promise in tests; await the real event or use fake timers (delays are only allowed inside *.route(...) or fetch mock handlers).",
        });
      },
    };
  },
});
