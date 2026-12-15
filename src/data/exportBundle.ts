import { readReportFile } from "./storedFiles";
import { buildBundle, bundleFileName } from "../persistence/bundle";
import { downloadBlob } from "../persistence/fileIO";
import type { Report } from "../document/types";
import { ensureEngine } from "./actions";
import { exportFileAsParquet, exportRawTableAsParquet } from "./snapshotEngine";
import { queriesOnServer, useUiStore } from "../ui/store";
import { useDataStatus } from "./status";

/**
 * A loaded source is exported from its table (what is on screen); one only stored is converted from its cached file.
 * Resolves with the names of sources and images that could not be included.
 */
export async function exportReportWithData(report: Report): Promise<string[]> {
  const { bytes, missing } = await buildBundle(report, {
    readFile: (fileId) => readReportFile(report, fileId),
    exportParquet: async (source, cached) => {
      // The server stores what it answers from, and that is the file in hand, or it is gone.
      if (queriesOnServer(source, useUiStore.getState())) return null;
      const state = useDataStatus.getState().sources[source.id]?.state;
      try {
        if (state === "ready" || state === "rebuilding") {
          await ensureEngine();
          return await exportRawTableAsParquet(source.id);
        }
        if (!cached) return null;
        await ensureEngine();
        return await exportFileAsParquet(cached, source);
      } catch {
        return null;
      }
    },
  });
  downloadBlob(new Blob([bytes as BlobPart], { type: "application/zip" }), bundleFileName(report.name));
  return missing;
}
