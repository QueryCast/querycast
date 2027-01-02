// Kept apart from `actions.ts` because it needs a canvas.
import { toast } from "@ui-sdk/core/toast";
import { primeImageUrl } from "../app/imageUrls";
import { reportSession } from "../app/library";
import { newId } from "../document/ids";
import { dataUrlToFile, DEFAULT_IMAGE_FIT, encodeUnderCap, type EncodeFormat } from "../document/images";
import { findWidget, isDecoration } from "../document/selectors";
import { useDocumentStore } from "../document/store";
import { UNTIL_DISMISSED } from "../ui/toasts";
import { insertImage } from "./actions";

// Upload rasterises SVG, so a saved report never embeds SVG (parsing rejects it, see `document/images.ts`).
export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/svg+xml";
const ACCEPTED = new Set(IMAGE_ACCEPT.split(","));

export const isImageFile = (file: Blob): boolean => ACCEPTED.has(file.type);

type Decoded = { source: CanvasImageSource; width: number; height: number; release: () => void };

async function decode(file: Blob): Promise<Decoded> {
  try {
    const bitmap = await createImageBitmap(file);
    return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
  } catch {
    // createImageBitmap rejects SVG in some browsers; an <img> decodes it.
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => URL.revokeObjectURL(url) };
    } catch {
      URL.revokeObjectURL(url);
      throw new Error("That image could not be read.");
    }
  }
}

function canvasEncoder(source: CanvasImageSource) {
  return async ({ width, height }: { width: number; height: number }, format: EncodeFormat, quality: number): Promise<string> => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Images cannot be processed in this browser.");
    if (format === "jpeg") {
      // JPEG has no transparency: paint white instead of the default black.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, width, height);
    }
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, width, height);
    return canvas.toDataURL(`image/${format}`, quality);
  };
}

export async function prepareImage(file: Blob): Promise<{ src: string; width: number; height: number }> {
  if (!isImageFile(file)) throw new Error("Choose a PNG, JPEG, WebP, GIF or SVG image.");
  const decoded = await decode(file);
  try {
    return await encodeUnderCap(decoded, canvasEncoder(decoded.source));
  } finally {
    decoded.release();
  }
}

const IMAGE_ERROR = "image-error";

// Replacing allocates a fresh `fileId` so undo restores the previous picture.
export async function addImageFile(file: Blob, replaceId?: string): Promise<void> {
  toast.dismiss(IMAGE_ERROR);
  const initialReportId = useDocumentStore.getState().report.id;
  try {
    const { src, width, height } = await prepareImage(file);
    const currentReport = useDocumentStore.getState().report;
    if (currentReport.id !== initialReportId) return;

    const fileId = newId("img");
    const imageFile = dataUrlToFile(src, fileId);
    await reportSession.cacheFile(currentReport, fileId, imageFile);
    if (useDocumentStore.getState().report.id !== initialReportId) return;

    primeImageUrl(initialReportId, fileId, imageFile);
    const existing = replaceId ? findWidget(useDocumentStore.getState().report, replaceId) : undefined;
    if (existing && isDecoration(existing) && existing.kind === "image") {
      useDocumentStore.getState().updateDecoration(existing.id, (d) => {
        d.image = { fit: d.image?.fit ?? DEFAULT_IMAGE_FIT, alt: d.image?.alt ?? "", fileId };
      });
    } else {
      insertImage({ fileId, fit: DEFAULT_IMAGE_FIT, alt: "" }, { width, height });
    }
  } catch (e) {
    toast.error("Could not add image", { id: IMAGE_ERROR, description: e instanceof Error ? e.message : "That image could not be added.", ...UNTIL_DISMISSED });
  }
}
