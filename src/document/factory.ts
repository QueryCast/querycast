import type { Report } from "./types";
import { defaultTheme } from "./themes";
import { newId } from "./ids";
import { newReportId } from "./uuid";

export function createPage(name = "Page 1") {
  return { id: newId("page"), name, widgets: [] };
}

function localTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    new Intl.DateTimeFormat("en-US", { timeZone: zone }); // throws for an unusable OS zone such as "Etc/Unknown"
    return zone;
  } catch {
    return "UTC";
  }
}

export function createEmptyReport(name = "Untitled report"): Report {
  return {
    version: 3,
    id: newReportId(),
    name,
    dataSources: [],
    pages: [createPage()],
    theme: defaultTheme,
    calendar: { timeZone: localTimeZone() },
  };
}
