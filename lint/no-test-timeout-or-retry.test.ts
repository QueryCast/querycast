import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-test-timeout-or-retry", "fixture.test.ts");

describe("querycast/no-test-timeout-or-retry", () => {
  rule.valid(
    "plain test and describe calls",
    'declare const describe: (t: string, f: () => void) => void;\ndeclare const it: (t: string, f: () => void) => void;\ndescribe("suite", () => { it("works", () => {}); });\n',
  );
  rule.valid(
    "Playwright per-assertion and poll timeouts",
    'declare const expect: { (v: unknown): { toBeVisible: (o: { timeout: number }) => Promise<void> }; poll: (fn: () => unknown, o: { timeout: number }) => void };\nawait expect(1).toBeVisible({ timeout: 20_000 });\nexpect.poll(() => 1, { timeout: 10_000 });\n',
  );
  rule.valid(
    "test.describe.configure with mode only",
    'declare const test: { describe: { configure: (o: { mode: string }) => void } };\ntest.describe.configure({ mode: "serial" });\n',
  );
  rule.valid(
    "test.describe with non-timeout options",
    'declare const test: { describe: (t: string, o: { tag: string }, f: () => void) => void };\ntest.describe("suite", { tag: "@smoke" }, () => {});\n',
  );
  rule.valid(
    "Playwright test with options and a named body",
    'declare const test: (t: string, o: { tag: string }, f: () => void) => void;\nconst body = () => {};\ntest("tagged", { tag: "@smoke" }, body);\n',
  );
  rule.valid(
    "page.setDefaultTimeout is not a test timeout",
    "declare const page: { setDefaultTimeout: (ms: number) => void };\npage.setDefaultTimeout(5_000);\n",
  );

  rule.invalid(
    "numeric timeout argument on it",
    'declare const it: (t: string, f: () => void, ms?: number) => void;\nit("slow", () => {}, 30_000);\n',
  );
  rule.invalid(
    "numeric timeout argument on test",
    'declare const test: (t: string, f: () => void, ms?: number) => void;\ntest("slow", () => {}, 120_000);\n',
  );
  rule.invalid(
    "timeout option on describe",
    'declare const describe: (t: string, o: { timeout: number }, f: () => void) => void;\ndescribe("suite", { timeout: 30_000 }, () => {});\n',
  );
  rule.invalid(
    "retry option on it",
    'declare const it: (t: string, o: { retry: number }, f: () => void) => void;\nit("flaky", { retry: 2 }, () => {});\n',
  );
  rule.invalid(
    "test.setTimeout",
    "declare const test: { setTimeout: (ms: number) => void };\ntest.setTimeout(90_000);\n",
  );
  rule.invalid(
    "test.describe.configure with retries",
    "declare const test: { describe: { configure: (o: { retries: number }) => void } };\ntest.describe.configure({ retries: 2 });\n",
  );
  rule.invalid(
    "vi.setConfig with testTimeout",
    "declare const vi: { setConfig: (o: { testTimeout: number }) => void };\nvi.setConfig({ testTimeout: 60_000 });\n",
  );
  rule.invalid(
    "a timeout constant as the third argument",
    'declare const it: (t: string, f: () => void, ms?: number) => void;\nconst SLOW_TIMEOUT = 30_000;\nit("slow", () => {}, SLOW_TIMEOUT);\n',
  );
  rule.invalid(
    "a timeout from a config object",
    'declare const test: (t: string, f: () => void, ms?: number) => void;\ndeclare const config: { timeout: number };\ntest("slow", () => {}, config.timeout * 2);\n',
  );
  rule.invalid(
    "Playwright test.slow()",
    "declare const test: { slow: () => void };\ntest.slow();\n",
  );
  rule.invalid(
    "testInfo.setTimeout()",
    "declare const testInfo: { setTimeout: (ms: number) => void };\ntestInfo.setTimeout(60_000);\n",
  );
  rule.invalid(
    "test.info().setTimeout()",
    "declare const test: { info: () => { setTimeout: (ms: number) => void } };\ntest.info().setTimeout(60_000);\n",
  );
});
