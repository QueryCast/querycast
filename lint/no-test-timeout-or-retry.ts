import { defineRule, type ESTree } from "@oxlint/plugins";

const TEST_FUNCTIONS = new Set(["describe", "it", "test"]);
const TIMEOUT_OR_RETRY_KEYS = new Set(["timeout", "retry", "retries"]);
const VI_CONFIG_KEYS = new Set(["testTimeout", "retry"]);

const propertyName = (node: ESTree.MemberExpression): string | undefined => {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  return undefined;
};

const calleeRootName = (callee: ESTree.Node): string | undefined => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression") return calleeRootName(callee.object);
  if (callee.type === "CallExpression") return calleeRootName(callee.callee);
  return undefined;
};

const isNumericExpression = (node: ESTree.Node | undefined): boolean => {
  if (!node) return false;
  if (node.type === "Literal" && typeof node.value === "number") return true;
  if (node.type === "BinaryExpression" && ["*", "+", "-", "/"].includes(node.operator)) {
    return isNumericExpression(node.left) && isNumericExpression(node.right);
  }
  return false;
};

const isTimeoutExpression = (node: ESTree.Node | undefined): boolean => {
  if (!node) return false;
  if (isNumericExpression(node) || node.type === "Identifier" || node.type === "MemberExpression") return true;
  if (node.type === "BinaryExpression" && ["*", "+", "-", "/"].includes(node.operator)) {
    return isTimeoutExpression(node.left) && isTimeoutExpression(node.right);
  }
  return false;
};

const isFunctionNode = (node: ESTree.Node | undefined): boolean =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

const TEST_INFO_NAMES = new Set(["testInfo", "info"]);

const findObjectProperty = (node: ESTree.Node | undefined, names: ReadonlySet<string>): ESTree.Node | undefined => {
  if (node?.type !== "ObjectExpression") return undefined;
  for (const prop of node.properties) {
    if (prop.type !== "Property") continue;
    const key =
      !prop.computed && prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "Literal" && typeof prop.key.value === "string"
          ? prop.key.value
          : undefined;
    if (key && names.has(key)) return prop;
  }
  return undefined;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "No per-test timeouts or retries to work around slow or flaky tests.",
    },
  },
  create(context) {
    return {
      CallExpression(node: ESTree.CallExpression) {
        if (node.callee.type === "MemberExpression") {
          const prop = propertyName(node.callee);
          const root = calleeRootName(node.callee);

          const onTestInfo = node.callee.object.type === "Identifier" && TEST_INFO_NAMES.has(node.callee.object.name);
          if (prop === "setTimeout" && (root === "test" || root === "it" || root === "jest" || onTestInfo)) {
            context.report({
              node,
              message: "Don't raise per-test timeouts with setTimeout(); fix the slow or flaky test instead.",
            });
            return;
          }

          if (prop === "slow" && root === "test") {
            context.report({
              node,
              message: "Don't mark tests slow with test.slow(); it triples the timeout. Fix the slow test instead.",
            });
            return;
          }

          if (prop === "configure" && (root === "test" || root === "describe")) {
            const badProp = findObjectProperty(node.arguments[0], TIMEOUT_OR_RETRY_KEYS);
            if (badProp) {
              context.report({
                node: badProp,
                message: "Don't configure per-suite retries or timeouts; fix the flake instead.",
              });
            }
            return;
          }

          if (prop === "setConfig" && node.callee.object.type === "Identifier" && node.callee.object.name === "vi") {
            const badProp = findObjectProperty(node.arguments[0], VI_CONFIG_KEYS);
            if (badProp) {
              context.report({
                node: badProp,
                message: "Don't override testTimeout or retry with vi.setConfig(); fix the slow or flaky test instead.",
              });
            }
            return;
          }
        }

        const root = calleeRootName(node.callee);
        if (!root || !TEST_FUNCTIONS.has(root)) return;

        // Avoid flagging modifier calls like `it.skipIf(cond)` or `test.use(...)` — only test/suite registrations.
        if (node.callee.type === "MemberExpression") {
          const leaf = propertyName(node.callee);
          if (leaf && ["skipIf", "runIf", "use", "beforeEach", "afterEach", "beforeAll", "afterAll", "step", "extend", "info"].includes(leaf)) {
            return;
          }
        }

        const thirdArg = node.arguments[2];
        // `test(title, options, fn)` passes the body third, so only a third argument after the body is a timeout.
        if (isNumericExpression(thirdArg) || (isFunctionNode(node.arguments[1]) && isTimeoutExpression(thirdArg))) {
          context.report({
            node: thirdArg!,
            message: "Don't pass a per-test timeout argument; fix the slow or flaky test instead.",
          });
          return;
        }

        for (const arg of [node.arguments[1], node.arguments[2]]) {
          const badProp = findObjectProperty(arg, TIMEOUT_OR_RETRY_KEYS);
          if (badProp) {
            context.report({
              node: badProp,
              message: "Don't set per-test timeout or retry options; fix the slow or flaky test instead.",
            });
          }
        }
      },
    };
  },
});
