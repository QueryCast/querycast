import type { Page } from "@playwright/test";
import { serializeReport } from "../src/document/serialize";
import type { Report } from "../src/document/types";

export const reportIdOf = (page: Page) => decodeURIComponent(/^\/r\/([^/]+)/.exec(new URL(page.url()).pathname)?.[1] ?? "");

/** The open report as the server has it, or `null` while it isn't saved there. */
export async function savedReport(page: Page): Promise<Report | null> {
  const response = await page.request.get(`/api/reports/${encodeURIComponent(reportIdOf(page))}`);
  return response.ok() ? ((await response.json()) as { report: Report }).report : null;
}

export async function savedJson(page: Page): Promise<string | null> {
  const report = await savedReport(page);
  return report && serializeReport(report);
}
