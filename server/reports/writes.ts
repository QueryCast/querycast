/** Saving a report, the same for the editor and AI tools. */
import { parseReport } from "../../src/document/serialize";
import type { Report } from "../../src/document/types";
import type { SaveResult } from "../../src/persistence/repositories";
import { allows, type Access, type Principal } from "../access";
import type { AppDeps } from "../app";
import { bindingsOfReport, foreignRebindAttempt, isPublicSheet } from "../bindings/store";
import type { Db } from "../db/schema";
import { createLimits } from "../limits";
import { REBIND_FORBIDDEN } from "../routes/bindings";
import { credentialOwner } from "../routes/google";
import { createReportStore, type SavedRevision } from "./store";
import { createVersionStore } from "./versions";

const RENAME_FORBIDDEN = "Only the report's owner can rename it";

export type ReportWrites = ReturnType<typeof createReportWrites>;

export function createReportWrites(deps: Pick<AppDeps, "db" | "blobs" | "settings" | "extensions" | "log" | "now">) {
  const { db, blobs, log } = deps;
  const now = deps.now ?? (() => new Date());
  const limits = createLimits(db, deps.settings, deps.extensions, now);
  const storeIn = (workspaceId: string) => createReportStore(db, { blobs, workspaceId });
  const guardedIn = async (workspaceId: string, opts?: { newReport?: boolean }) =>
    createReportStore(db, { blobs, workspaceId, guard: await limits.guardFor(workspaceId, opts) });
  const versionsIn = (workspaceId: string) =>
    createVersionStore(db, {
      workspaceId,
      now,
      maxBlobBytes: async () => (await limits.limits(workspaceId)).storageBytes,
    });

  return {
    limits,
    storeIn,
    guardedIn,
    versionsIn,

    /** Beyond edit access: a rename needs management, and nobody but its owner retargets a bound source. */
    async refuseSave(principal: Principal | undefined, access: Access, id: string, baseRev: number, report: Report): Promise<string | null> {
      const owner = credentialOwner(principal);
      // A saved source's sheet is read from the saved source, whatever this report's own copy says.
      const foreignBindings = (await bindingsOfReport(db, id)).filter((b) => b.reportId === id && !isPublicSheet(b) && b.credentialUserId !== owner);
      if (allows(access, "manage") && foreignBindings.length === 0) return null;
      // A stale save is left to conflict as usual: a rename or rebind bumps `rev`.
      const current =
        foreignBindings.length > 0
          ? await db.selectFrom("reports").select(["name", "rev", "kind", "json"]).where("id", "=", id).executeTakeFirst()
          : await db.selectFrom("reports").select(["name", "rev", "kind"]).where("id", "=", id).executeTakeFirst();
      if (!current || Number(current.rev) !== baseRev) return null;
      if (current.kind !== "data" && !allows(access, "manage") && current.name !== report.name) return RENAME_FORBIDDEN;
      if (foreignBindings.length > 0 && "json" in current && typeof current.json === "string") {
        const parsedCurrent = parseReport(current.json);
        if (foreignRebindAttempt(parsedCurrent.ok ? parsedCurrent.report : null, report, foreignBindings)) return REBIND_FORBIDDEN;
      }
      return null;
    },

    /** Checked with `refuseSave` first. */
    async saveEdit(
      workspaceId: string,
      id: string,
      report: Report,
      baseRev: number,
      by: string | null,
      within?: (trx: Db, saved: SavedRevision) => Promise<void>,
    ): Promise<SaveResult> {
      const result = await (await guardedIn(workspaceId)).save(id, report, baseRev, by, within);
      if (result.ok) await versionsIn(workspaceId).recordEdit(id).catch((err) => log.error(`version row for ${id}: ${String(err)}`));
      return result;
    },
  };
}
