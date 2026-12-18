import { isDataWidget, resolvePage } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { Widget } from "../../document/types";
import { shortcutText } from "../../ui/shortcuts";
import { useUiStore } from "../../ui/store";
import { deleteWidgets, groupSelection, pasteStyleToWidgets } from "../../widgets/actions";
import {
  alignLayouts,
  distributeLayouts,
  summarizeSelection,
  type AlignOp,
  type DistributeAxis,
} from "../../widgets/canvasTools";
import { widgetsOnPage } from "../../widgets/reportControls";
import { Button, IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { Row, Section } from "./controls";

const H_ALIGNS: { op: AlignOp; label: string; icon: IconName }[] = [
  { op: "left", label: "Align left", icon: "alignLeftEdge" },
  { op: "center", label: "Align centre", icon: "alignCenterH" },
  { op: "right", label: "Align right", icon: "alignRightEdge" },
];

const V_ALIGNS: { op: AlignOp; label: string; icon: IconName }[] = [
  { op: "top", label: "Align top", icon: "alignTopEdge" },
  { op: "middle", label: "Align middle", icon: "alignMiddleV" },
  { op: "bottom", label: "Align bottom", icon: "alignBottomEdge" },
];

const DISTRIBUTES: { axis: DistributeAxis; label: string; icon: IconName }[] = [
  { axis: "horizontal", label: "Distribute horizontally", icon: "distributeH" },
  { axis: "vertical", label: "Distribute vertically", icon: "distributeV" },
];

export function MultiSelectPanel({ widgets }: { widgets: readonly Widget[] }) {
  const pages = useDocumentStore((s) => s.report.pages);
  const applyLayouts = useDocumentStore((s) => s.applyLayouts);
  const setLocked = useDocumentStore((s) => s.setLocked);
  const ungroup = useDocumentStore((s) => s.ungroup);
  const activePageId = useUiStore((s) => s.activePageId);
  const copiedStyle = useUiStore((s) => s.copiedStyle);

  const page = resolvePage(pages, activePageId);
  const pageWidgets = widgetsOnPage({ pages }, page);

  const ids = widgets.map((w) => w.id);
  const { allLocked, sharedGroupId, groupBlockReason, canPasteStyle } = summarizeSelection(pages, widgets, copiedStyle);

  const allLayouts = Object.fromEntries(pageWidgets.map((w) => [w.id, w.layout]));
  const dataIds = new Set(pageWidgets.filter(isDataWidget).map((w) => w.id));
  const alignResults = new Map(
    [...H_ALIGNS, ...V_ALIGNS].map(({ op }) => [op, alignLayouts(allLayouts, ids, op, dataIds)]),
  );
  const distributeResults = new Map(
    DISTRIBUTES.map(({ axis }) => [axis, ids.length >= 3 ? distributeLayouts(allLayouts, ids, axis, dataIds) : null]),
  );

  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-100 pl-3 pr-1.5">
        <Icon name="layers" size={16} className="text-zinc-500" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-900">
          {widgets.length} widgets selected
        </span>
        <IconButton
          label={`Delete (${shortcutText("delete")})`}
          title={allLocked ? "Unlock to delete" : `Delete (${shortcutText("delete")})`}
          disabled={allLocked}
          tone="destructive"
          onClick={() => deleteWidgets(ids)}
        >
          <Icon name="trash" size={15} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="multi-select-panel">
        <Section title="Align">
          <Row label="Horizontal">
            <div className="inline-flex items-center gap-0.5 rounded-md border border-zinc-200 bg-zinc-50/70 p-0.5">
              {H_ALIGNS.map(({ op, label, icon }) => {
                const next = alignResults.get(op) ?? null;
                const disabled = next === null;
                return (
                  <IconButton
                    key={op}
                    label={label}
                    title={disabled ? `${label}: would overlap another chart or control` : label}
                    disabled={disabled}
                    className="size-6"
                    onClick={() => {
                      if (next) applyLayouts(page.id, next);
                    }}
                  >
                    <Icon name={icon} size={14} />
                  </IconButton>
                );
              })}
            </div>
          </Row>
          <Row label="Vertical">
            <div className="inline-flex items-center gap-0.5 rounded-md border border-zinc-200 bg-zinc-50/70 p-0.5">
              {V_ALIGNS.map(({ op, label, icon }) => {
                const next = alignResults.get(op) ?? null;
                const disabled = next === null;
                return (
                  <IconButton
                    key={op}
                    label={label}
                    title={disabled ? `${label}: would overlap another chart or control` : label}
                    disabled={disabled}
                    className="size-6"
                    onClick={() => {
                      if (next) applyLayouts(page.id, next);
                    }}
                  >
                    <Icon name={icon} size={14} />
                  </IconButton>
                );
              })}
            </div>
          </Row>
          <Row label="Distribute">
            <div className="inline-flex items-center gap-0.5 rounded-md border border-zinc-200 bg-zinc-50/70 p-0.5">
              {DISTRIBUTES.map(({ axis, label, icon }) => {
                const tooFew = ids.length < 3;
                const next = tooFew ? null : (distributeResults.get(axis) ?? null);
                const disabled = next === null;
                const reason = tooFew ? "select 3 or more widgets" : "would overlap another chart or control";
                return (
                  <IconButton
                    key={axis}
                    label={label}
                    title={disabled ? `${label}: ${reason}` : label}
                    disabled={disabled}
                    className="size-6"
                    onClick={() => {
                      if (next) applyLayouts(page.id, next);
                    }}
                  >
                    <Icon name={icon} size={14} />
                  </IconButton>
                );
              })}
            </div>
          </Row>
        </Section>
        <Section title="Arrange">
          <div className="grid grid-cols-2 gap-2">
            {sharedGroupId ? (
              <Button onClick={() => ungroup(sharedGroupId)} title="Ungroup selected widgets">
                <Icon name="ungroup" size={14} />
                Ungroup
              </Button>
            ) : (
              <Button
                disabled={groupBlockReason !== null}
                title={groupBlockReason ?? "Group selected widgets"}
                onClick={() => {
                  groupSelection(ids);
                }}
              >
                <Icon name="group" size={14} />
                Group
              </Button>
            )}
            <Button
              onClick={() => setLocked(ids, !allLocked)}
              title={allLocked ? "Unlock selected widgets" : "Lock selected widgets"}
            >
              <Icon name={allLocked ? "unlock" : "lock"} size={14} />
              {allLocked ? "Unlock" : "Lock"}
            </Button>
          </div>
          {copiedStyle !== null && (
            <Button
              className="w-full"
              disabled={!canPasteStyle}
              title={canPasteStyle ? "Paste copied style onto selected widgets" : "Copied style isn't compatible with the selected widgets"}
              onClick={() => {
                pasteStyleToWidgets(ids);
              }}
            >
              <Icon name="paintbrush" size={14} />
              Paste style
            </Button>
          )}
          <Button
            variant="secondary-danger"
            className="w-full"
            disabled={allLocked}
            title={allLocked ? "Unlock to delete" : `Delete selected widgets (${shortcutText("delete")})`}
            onClick={() => deleteWidgets(ids)}
          >
            <Icon name="trash" size={14} />
            Delete
          </Button>
        </Section>
      </div>
    </>
  );
}
