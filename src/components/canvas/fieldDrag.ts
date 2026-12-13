export const FIELD_DRAG_MIME = "application/x-querycast-field";

export type DraggedField = { dataSourceId: string; fieldId: string };

export function writeDraggedField(dt: DataTransfer, f: DraggedField): void {
  dt.setData(FIELD_DRAG_MIME, JSON.stringify(f));
  dt.setData("text/plain", f.fieldId);
  dt.effectAllowed = "copy";
}

export function readDraggedField(dt: DataTransfer): DraggedField | null {
  try {
    const raw = dt.getData(FIELD_DRAG_MIME);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<DraggedField>;
    return typeof v.dataSourceId === "string" && typeof v.fieldId === "string" ? { dataSourceId: v.dataSourceId, fieldId: v.fieldId } : null;
  } catch {
    return null;
  }
}
