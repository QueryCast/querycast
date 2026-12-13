import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const LINT_DIR = resolve(import.meta.dirname, "..");
const OXLINT = resolve(LINT_DIR, "..", "node_modules", ".bin", "oxlint");

function lint(rule: string, source: string, filename: string): { failed: boolean; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "querycast-oxlint-"));
  try {
    writeFileSync(
      join(dir, ".oxlintrc.json"),
      JSON.stringify({ jsPlugins: [join(LINT_DIR, "index.ts")], categories: { correctness: "off" }, rules: { [rule]: "error" } }),
    );
    writeFileSync(join(dir, filename), source);
    const result = spawnSync(OXLINT, ["--config", join(dir, ".oxlintrc.json"), join(dir, filename)], { encoding: "utf8" });
    return { failed: result.status !== 0, output: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function ruleTester(rule: string, filename = "fixture.ts") {
  const [plugin, name] = rule.split("/");
  const diagnostic = `${plugin}(${name})`;
  return {
    valid(title: string, source: string) {
      it(`allows ${title}`, () => {
        const { failed, output } = lint(rule, source, filename);
        expect(failed, output).toBe(false);
      });
    },
    invalid(title: string, source: string) {
      it(`reports ${title}`, () => {
        const { failed, output } = lint(rule, source, filename);
        expect(failed, output).toBe(true);
        expect(output).toContain(diagnostic);
      });
    },
  };
}
