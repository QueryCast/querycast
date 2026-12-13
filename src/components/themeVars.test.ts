import { describe, expect, it } from "vitest";
import { themes } from "../document/themes";
import { themeVars } from "./themeVars";

describe("themeVars", () => {
  it("exposes semantic theme colours as --qc-* CSS custom properties", () => {
    for (const theme of themes) {
      const vars = themeVars(theme) as Record<string, string>;
      expect(vars["--qc-positive"]).toBe(theme.positive);
      expect(vars["--qc-negative"]).toBe(theme.negative);
      expect(vars["--qc-warning"]).toBe(theme.warning);
    }
  });
});
