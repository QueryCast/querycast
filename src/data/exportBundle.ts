import { fileRepository, readCachedFile } from "../app/library";
import type { Report } from "../document/types";
import { buildBundle, bundleFileName } from "../persistence/bundle";
import { downloadBlob } from "../persistence/fileIO";
import { SNAPSHOT_TYPE } from "../persistence/httpRepositories";

/** Resolves with the names of sources and images that could not be included. */
export async function exportReportWithData(report: Report): Promise<string[]> {
  const { bytes, missing } = await buildBundle(report, {
    // By the hash this report records, so another tab's newer data never ends up in it.
    readSnapshot: (source) =>
      source.snapshot
        ? fileRepository.getByHash(source.snapshot.hash, `${source.id}.parquet`, SNAPSHOT_TYPE, report.id).catch(() => null)
        : Promise.resolve(null),
    readImage: (fileId) => readCachedFile(report, fileId),
  });
  downloadBlob(new Blob([bytes as BlobPart], { type: "application/zip" }), bundleFileName(report.name));
  return missing;
}
