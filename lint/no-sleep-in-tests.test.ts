import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-sleep-in-tests", "fixture.test.ts");

describe("querycast/no-sleep-in-tests", () => {
  rule.valid(
    "delay inside page.route handler",
    'declare const page: { route: (u: string, fn: () => Promise<void>) => void };\npage.route("**/api/**", async () => { await new Promise((r) => setTimeout(r, 200)); });\n',
  );
  rule.valid(
    "delay inside context.route handler",
    'declare const context: { route: (u: string, fn: () => Promise<void>) => void };\ncontext.route("**/blobs/**", async () => { await new Promise((r) => setTimeout(r, 500)); });\n',
  );
  rule.valid(
    "delay inside a fetch property mock",
    'const deps = { fetch: async () => { await new Promise((r) => setTimeout(r, 100)); return new Response(); } };\nvoid deps;\n',
  );
  rule.valid(
    "delay assigned to globalThis.fetch",
    'globalThis.fetch = (async () => { await new Promise((r) => setTimeout(r, 50)); return new Response(); }) as typeof fetch;\n',
  );
  rule.valid(
    "delay inside vi.stubGlobal fetch mock",
    'declare const vi: { stubGlobal: (name: string, fn: unknown) => void };\nvi.stubGlobal("fetch", async () => { await new Promise((r) => setTimeout(r, 50)); });\n',
  );
  rule.valid(
    "delay inside mockFetch function",
    'const mockFetch = async () => { await new Promise((r) => setTimeout(r, 50)); return new Response(); };\nvoid mockFetch;\n',
  );
  rule.valid(
    "Bun.sleep inside page.route handler",
    'declare const Bun: { sleep: (ms: number) => Promise<void> };\ndeclare const page: { route: (u: string, fn: () => Promise<void>) => void };\npage.route("**/api/**", async () => { await Bun.sleep(200); });\n',
  );
  rule.valid(
    "timers/promises setTimeout inside a fetch mock",
    'import { setTimeout as delay } from "node:timers/promises";\nconst mockFetch = async () => { await delay(50); return new Response(); };\nvoid mockFetch;\n',
  );
  rule.valid(
    "setImmediate from node:timers/promises",
    'import { setImmediate } from "node:timers/promises";\nawait setImmediate();\n',
  );
  rule.valid(
    "a Promise without setTimeout",
    "const p = new Promise<void>((resolve) => resolve());\nvoid p;\n",
  );

  rule.invalid(
    "page.waitForTimeout",
    "declare const page: { waitForTimeout: (ms: number) => Promise<void> };\nawait page.waitForTimeout(350);\n",
  );
  rule.invalid(
    "other receiver waitForTimeout",
    "declare const editor: { waitForTimeout: (ms: number) => Promise<void> };\nawait editor.waitForTimeout(500);\n",
  );
  rule.invalid(
    "Bun.sleep",
    "declare const Bun: { sleep: (ms: number) => Promise<void> };\nawait Bun.sleep(100);\n",
  );
  rule.invalid(
    "setTimeout from node:timers/promises",
    'import { setTimeout } from "node:timers/promises";\nawait setTimeout(100);\n',
  );
  rule.invalid(
    "renamed setTimeout from timers/promises",
    'import { setTimeout as sleep } from "timers/promises";\nawait sleep(100);\n',
  );
  rule.invalid(
    "namespace import of node:timers/promises",
    'import * as timers from "node:timers/promises";\nawait timers.setTimeout(100);\n',
  );
  rule.invalid(
    "awaiting a setTimeout promise",
    "await new Promise((resolve) => setTimeout(resolve, 400));\n",
  );
  rule.invalid(
    "zero-delay setTimeout yield",
    "await new Promise((resolve) => setTimeout(resolve, 0));\n",
  );
  rule.invalid(
    "a sleep helper defined with setTimeout promise",
    "const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));\nvoid sleep;\n",
  );
  rule.invalid(
    "block-body setTimeout promise",
    "await new Promise<void>((resolve) => { setTimeout(() => resolve(), 50); });\n",
  );
});
