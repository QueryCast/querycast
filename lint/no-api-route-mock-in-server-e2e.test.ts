import { describe } from "vitest";

import { ruleTester } from "./test/harness.ts";

const rule = ruleTester("querycast/no-api-route-mock-in-server-e2e", "fixture.spec.ts");

const decl = "declare const page: { route: (p: string | RegExp, fn: (r: { fulfill: (o: unknown) => void; abort: () => void; continue: () => void }) => void) => void };\n";

describe("querycast/no-api-route-mock-in-server-e2e", () => {
  rule.valid("aborting an external host", `${decl}page.route(/^https:\\/\\/apis\\.google\\.com\\//, (r) => r.abort());\n`);
  rule.valid("fulfilling an external host whose domain contains api", `${decl}page.route(/^https:\\/\\/apis\\.google\\.com\\//, (r) => r.fulfill({ json: {} }));\n`);
  rule.valid("aborting /api/ to simulate offline", `${decl}page.route("**/api/reports/*", (r) => r.abort());\n`);
  rule.valid("continuing /api/ to observe a request", `${decl}page.route("**/api/reports/*", (r) => r.continue());\n`);

  rule.invalid("fulfilling /api/config", `${decl}page.route("**/api/config", (r) => r.fulfill({ json: {} }));\n`);
  rule.invalid("fulfilling a regex /api/ path", `${decl}page.route(/\\/api\\/reports/, (r) => r.fulfill({ json: [] }));\n`);
  rule.invalid("fulfilling a template /api/ path", `${decl}const id = "r1";\npage.route(\`**/api/reports/\${id}\`, (r) => r.fulfill({ status: 500 }));\n`);
});
