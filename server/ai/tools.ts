import { fromJsonSchema, McpServer, type JsonSchemaType, type ToolAnnotations } from "@modelcontextprotocol/server";
import type { QuerySpec } from "../../src/document/types";
import { ReportEditError, type ReportEdit } from "../../src/document/reportEdits";
import { LimitExceeded } from "../limits";
import type { QueryRequestLimiter } from "../live/requestLimit";
import type { Logger } from "../log";
import { WorkspaceGone } from "../reports/store";
import type { AiCaller, AiReports } from "./reports";
import { AiRefusal } from "./refusal";
import { CHANGES_SCHEMA, INSTRUCTIONS } from "./toolGuide";

const text = (description: string) => ({ type: "string", description }) as const;
const input = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false }) as JsonSchemaType;

const READS: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

const QUERY = {
  type: "object",
  description:
    'A question for the data: {"dimensions": [{"fieldId", "granularity"?}], "metrics": [{"fieldId", "agg"}], "filters"?, "sort"?, "limit"?}, as in a chart. Dimensions alone list their distinct values. At most 200 rows.',
  properties: {
    dimensions: { type: "array", items: { type: "object" } },
    metrics: { type: "array", items: { type: "object" } },
    filters: { type: "array", items: { type: "object" } },
    sort: { type: "array", items: { type: "object" } },
    limit: { type: "integer", minimum: 1 },
  },
  additionalProperties: false,
};

/** Its own failures are answers the AI can act on; anything else is logged and says nothing about the server. */
function failureOf(error: unknown, log: Logger, name: string): string {
  if (error instanceof ReportEditError) return `Nothing was saved. Fix this and send all the changes again:\n${error.problems.map((problem) => `- ${problem}`).join("\n")}`;
  if (error instanceof AiRefusal || error instanceof LimitExceeded) return error.message;
  if (error instanceof WorkspaceGone) return "This report no longer exists.";
  log.error(`AI tool ${name}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  return "Something went wrong in QueryCast, and nothing was saved. Try again in a moment.";
}

export function aiToolServer({ reports, limiter, log }: { reports: AiReports; limiter: QueryRequestLimiter; log: Logger }, caller: AiCaller): McpServer {
  const server = new McpServer({ name: "querycast", title: "QueryCast", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  function tool<Args>(name: string, title: string, description: string, inputSchema: JsonSchemaType, annotations: ToolAnnotations, run: (args: Args) => Promise<unknown>): void {
    server.registerTool(name, { title, description, inputSchema: fromJsonSchema<Args>(inputSchema), annotations }, async (args) => {
      const slot = limiter.acquire(caller.owner);
      if (!slot.ok) return { isError: true, content: [{ type: "text" as const, text: `Too many requests at once. Wait ${slot.retryAfterSeconds} seconds and try again.` }] };
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await run(args)) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text" as const, text: failureOf(error, log, name) }] };
      } finally {
        slot.release();
      }
    });
  }

  tool<{ search?: string }>(
    "list_reports",
    "List reports",
    "The reports this person can edit, newest first, with their ids and addresses.",
    input({ search: text("Part of a report's name.") }),
    READS,
    (args) => reports.list(caller, args),
  );
  tool<{ reportId: string; pageId?: string }>(
    "read_report",
    "Read a report",
    "How a report is built: its data sources and fields, pages, widgets, filters and theme, in the shape edit_report takes. Read it before editing. Long reports list widgets by title until you ask for a page.",
    input({ reportId: text("From list_reports."), pageId: text("One page in full.") }, ["reportId"]),
    READS,
    (args) => reports.read(caller, args),
  );
  tool<{ reportId?: string; sourceId?: string; search?: string; query?: Partial<QuerySpec> }>(
    "explore_data",
    "Explore data",
    "Without arguments, lists the data this person has saved, which add_source brings into a report. With sourceId, shows one: its fields, how full and varied they are, and sample rows. With query too, answers a question about the data. Queries on BigQuery can cost the person money, so ask only for what you need.",
    input({ sourceId: text("From this list. With reportId, a source's id in that report."), reportId: text("To look at data through a report, with the fields and formulas it has there."), search: text("When listing: part of a name or description."), query: QUERY }),
    READS,
    ({ reportId, sourceId, search, query }) => {
      if (reportId === undefined && sourceId === undefined && query === undefined) return reports.sources(caller, { search });
      if (sourceId === undefined) throw new AiRefusal("Give a sourceId, or nothing to list the data.");
      return reports.explore(caller, { reportId, sourceId, query });
    },
  );
  tool<{ name: string; changes: ReportEdit[] }>(
    "create_report",
    "Create a report",
    'Makes a new report in one go. It starts with one empty page whose id is "page1" and no data, so begin with add_source. It is private to the person until they share it. The answer shows the first rows of every chart.',
    input({ name: text("The report's name."), changes: CHANGES_SCHEMA }, ["name", "changes"]),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    (args) => reports.create(caller, args),
  );
  tool<{ reportId: string; changes: ReportEdit[] }>(
    "edit_report",
    "Edit a report",
    "Changes a report, all or nothing. Takes the same changes as create_report. Anything you don't mention stays as it is, including edits the person makes meanwhile. They see it in the open report at once and can undo it. A report shared with others gets a preview the person applies first. The answer shows the first rows of every chart that changed.",
    input({ reportId: text("From list_reports."), changes: { ...CHANGES_SCHEMA, description: "The changes, as described for create_report." } }, ["reportId", "changes"]),
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    (args) => reports.edit(caller, args),
  );
  tool<{ reportId: string; pageId?: string }>(
    "check_page",
    "Check a page",
    "Runs every widget on a page as a reader sees it when the page opens, and gives its numbers, place on the page and anything that looks wrong. Without pageId, the first page.",
    input({ reportId: text("From list_reports."), pageId: text("From read_report.") }, ["reportId"]),
    READS,
    (args) => reports.checkPage(caller, args),
  );
  return server;
}
