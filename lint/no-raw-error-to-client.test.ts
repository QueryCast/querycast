import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-raw-error-to-client");

const ctx = "declare const c: { json: (b: unknown, s?: number) => Response; text: (b: string) => Response };\ndeclare const error: Error;\ndeclare const err: Error;\ndeclare const log: { warn: (m: string) => void };\n";

describe("querycast/no-raw-error-to-client", () => {
  rule.valid("our own wording", `${ctx}export const r = c.json({ error: "Try again.", code: "rate_limited" }, 429);\n`);
  rule.valid("logging the message server-side", `${ctx}log.warn(\`failed: \${error.message}\`);\n`);

  rule.invalid("error.message in c.json", `${ctx}export const r = c.json({ error: error.message, code: "invalid_query" }, 400);\n`);
  rule.invalid("err.message in a template in c.text", `${ctx}export const r = c.text(\`Failed: \${err.message}\`);\n`);
  rule.invalid("error.message in new Response", `${ctx}export const r = new Response(error.message, { status: 500 });\n`);
});
