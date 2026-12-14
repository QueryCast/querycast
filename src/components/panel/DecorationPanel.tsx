import { useRef } from "react";
import { DEFAULT_LINE, DEFAULT_SHAPE, DEFAULT_TEXT, lineOf, shapeOf, textOf } from "../../document/decorations";
import { DEFAULT_IMAGE_FIT } from "../../document/images";
import { setBlockAlign, setBlockType } from "../../document/richText";
import { findWidget, isDecoration, pageOfWidget } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { ColorRef, DecorationWidget, HeadingLevel, ImageContent, ImageFit, LineContent, ShapeContent, TextAlign } from "../../document/types";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { shortcutText } from "../../ui/shortcuts";
import { deleteWidget, duplicateWidget } from "../../widgets/actions";
import { reorderDecoration } from "../../widgets/canvasTools";
import { addImageFile, IMAGE_ACCEPT } from "../../widgets/imageFile";
import { Button, IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { Spinner } from "../ui/Spinner";
import { ColorField } from "./ColorField";
import { MiniButton, Row, Section, Segmented, TextInput } from "./controls";

export const DECORATION_LABEL: Record<DecorationWidget["kind"], string> = { text: "Text", image: "Image", shape: "Shape", line: "Line" };
export const DECORATION_ICON: Record<DecorationWidget["kind"], IconName> = { text: "text", image: "image", shape: "rectangle", line: "lineTool" };

export function DecorationPanel({ id }: { id: string }) {
  const widget = useDocumentStore((s) => {
    const w = findWidget(s.report, id);
    return w && isDecoration(w) ? w : undefined;
  });
  // Select the page (a stable reference) and derive its decorations, so the selector never returns a fresh array.
  const homeWidgets = useDocumentStore((s) => pageOfWidget(s.report, id)?.widgets);
  const homeDecos = (homeWidgets ?? []).filter(isDecoration);
  const setDecorationOrder = useDocumentStore((s) => s.setDecorationOrder);
  const setLocked = useDocumentStore((s) => s.setLocked);
  if (!widget) return null;
  const locked = Boolean(widget.locked);
  const canFront = Object.keys(reorderDecoration(homeDecos, widget.id, "front")).length > 0;
  const canBack = Object.keys(reorderDecoration(homeDecos, widget.id, "back")).length > 0;
  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-0.5 border-b border-zinc-100 pl-3 pr-1.5">
        <Icon name={DECORATION_ICON[widget.kind]} size={16} className="mr-1.5 shrink-0 text-zinc-500" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-900">{DECORATION_LABEL[widget.kind]}</span>
        <MiniButton label="Bring to front" disabled={!canFront} onClick={() => setDecorationOrder(widget.id, "front")}>
          <Icon name="bringToFront" size={14} />
        </MiniButton>
        <MiniButton label="Bring forward" disabled={!canFront} onClick={() => setDecorationOrder(widget.id, "forward")}>
          <Icon name="bringForward" size={14} />
        </MiniButton>
        <MiniButton label="Send backward" disabled={!canBack} onClick={() => setDecorationOrder(widget.id, "backward")}>
          <Icon name="sendBackward" size={14} />
        </MiniButton>
        <MiniButton label="Send to back" disabled={!canBack} onClick={() => setDecorationOrder(widget.id, "back")}>
          <Icon name="sendToBack" size={14} />
        </MiniButton>
        <span className="mx-1 h-4 w-px shrink-0 bg-zinc-200" aria-hidden="true" />
        <IconButton
          label={locked ? "Unlock" : "Lock"}
          tone="accent"
          active={locked}
          onClick={() => setLocked([widget.id], !locked)}
        >
          <Icon name={locked ? "lock" : "unlock"} size={15} />
        </IconButton>
        <IconButton label={`Duplicate (${shortcutText("duplicate")})`} onClick={() => duplicateWidget(widget.id)}>
          <Icon name="copy" size={15} />
        </IconButton>
        <IconButton
          label={`Delete (${shortcutText("delete")})`}
          title={locked ? "Unlock to delete" : `Delete (${shortcutText("delete")})`}
          disabled={locked}
          tone="destructive"
          onClick={() => deleteWidget(widget.id)}
        >
          <Icon name="trash" size={15} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {widget.kind === "text" && <TextSection widget={widget} />}
        {widget.kind === "shape" && <ShapeSection widget={widget} />}
        {widget.kind === "line" && <LineSection widget={widget} />}
        {widget.kind === "image" && <ImageSection widget={widget} />}
      </div>
    </>
  );
}

function useDecorationEdit() {
  const update = useDocumentStore((s) => s.updateDecoration);
  const theme = useDocumentStore((s) => s.report.theme);
  return { theme, update };
}

function NumberBox({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  return (
    <TextInput
      aria-label={label}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={1}
      value={value}
      className="w-20 text-right"
      onChange={(e) => {
        const n = e.target.valueAsNumber;
        if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, Math.round(n))));
      }}
    />
  );
}

function ShapeSection({ widget }: { widget: DecorationWidget }) {
  const { theme, update } = useDecorationEdit();
  const shape = shapeOf(widget);
  const set = <K extends keyof ShapeContent>(key: K, value: ShapeContent[K], coalesce?: boolean) =>
    update(widget.id, (d) => void (d.shape = { ...(d.shape ?? DEFAULT_SHAPE), [key]: value }), coalesce ? key : undefined);
  const colour = (key: "fill" | "border") => (ref: ColorRef, coalesce?: boolean) => set(key, ref, coalesce);
  return (
    <Section title="Shape">
      <Segmented<ShapeContent["form"]>
        ariaLabel="Shape"
        value={shape.form}
        onChange={(v) => set("form", v)}
        options={[
          { value: "rectangle", label: "Rectangle" },
          { value: "ellipse", label: "Ellipse" },
        ]}
      />
      <Row label="Fill" stacked>
        <ColorField label="Fill" value={shape.fill} theme={theme} onChange={colour("fill")} />
      </Row>
      <Row label="Border" stacked>
        <ColorField label="Border" value={shape.border} theme={theme} onChange={colour("border")} />
      </Row>
      <Row label="Border width">
        <NumberBox label="Border width" value={shape.borderWidth} min={0} max={20} onChange={(n) => set("borderWidth", n, true)} />
      </Row>
      {shape.form === "rectangle" && (
        <Row label="Corner radius">
          <NumberBox label="Corner radius" value={shape.radius} min={0} max={200} onChange={(n) => set("radius", n, true)} />
        </Row>
      )}
    </Section>
  );
}

const FIT_HINT: Record<ImageFit, string> = {
  fit: "Whole image visible, may leave empty space",
  fill: "Covers the box, edges may be cropped",
  stretch: "Stretched to the box, may distort",
};

function ImageSection({ widget }: { widget: DecorationWidget }) {
  const { update } = useDecorationEdit();
  const picker = useRef<HTMLInputElement>(null);
  const upload = useAsyncAction();
  const image = widget.image;
  const set = <K extends keyof ImageContent>(key: K, value: ImageContent[K], coalesce?: boolean) =>
    update(widget.id, (d) => void (d.image = { fit: DEFAULT_IMAGE_FIT, alt: "", ...d.image, [key]: value } as ImageContent), coalesce ? key : undefined);
  return (
    <Section title="Image">
      <Button
        variant="secondary"
        className="w-full"
        disabled={upload.running}
        aria-busy={upload.running || undefined}
        onClick={() => picker.current?.click()}
      >
        {upload.running ? (
          <>
            <Spinner size={12} className="shrink-0 text-indigo-600" />
            {image ? "Replacing…" : "Adding image…"}
          </>
        ) : (
          <>
            <Icon name="upload" size={14} />
            {image ? "Replace image" : "Choose image"}
          </>
        )}
      </Button>
      <input
        ref={picker}
        type="file"
        accept={IMAGE_ACCEPT}
        aria-label="Replace image file"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void upload.run(() => addImageFile(file, widget.id));
        }}
      />
      {image && (
        <>
          <Row label="Fit" stacked>
            <Segmented<ImageFit>
              ariaLabel="Fit"
              value={image.fit}
              onChange={(v) => set("fit", v)}
              options={[
                { value: "fit", label: "Fit", title: FIT_HINT.fit },
                { value: "fill", label: "Fill", title: FIT_HINT.fill },
                { value: "stretch", label: "Stretch", title: FIT_HINT.stretch },
              ]}
            />
            <p className="mt-1 text-xs text-zinc-400">{FIT_HINT[image.fit]}</p>
          </Row>
          <Row label="Alt text" stacked>
            <TextInput
              aria-label="Alt text"
              placeholder="Describe the image for screen readers"
              value={image.alt}
              onChange={(e) => set("alt", e.target.value, true)}
            />
          </Row>
        </>
      )}
    </Section>
  );
}

function LineSection({ widget }: { widget: DecorationWidget }) {
  const { theme, update } = useDecorationEdit();
  const line = lineOf(widget);
  const set = <K extends keyof LineContent>(key: K, value: LineContent[K], coalesce?: boolean) =>
    update(widget.id, (d) => void (d.line = { ...(d.line ?? DEFAULT_LINE), [key]: value }), coalesce ? key : undefined);
  return (
    <Section title="Line">
      <Segmented<LineContent["form"]>
        ariaLabel="Line"
        value={line.form}
        onChange={(v) => set("form", v)}
        options={[
          { value: "line", label: "Line" },
          { value: "arrow", label: "Arrow" },
        ]}
      />
      <Row label="Colour" stacked>
        <ColorField label="Colour" value={line.color} theme={theme} onChange={(ref, coalesce) => set("color", ref, coalesce)} />
      </Row>
      <Row label="Thickness">
        <NumberBox label="Thickness" value={line.width} min={1} max={20} onChange={(n) => set("width", n, true)} />
      </Row>
    </Section>
  );
}

type BlockChoice = "paragraph" | "h1" | "h2" | "h3" | "listItem";

function TextSection({ widget }: { widget: DecorationWidget }) {
  const { theme, update } = useDecorationEdit();
  const content = textOf(widget);
  const first = content.blocks[0];
  const allRange = {
    anchor: { block: 0, offset: 0 },
    focus: { block: Math.max(0, content.blocks.length - 1), offset: 0 },
  };
  const currentStyle: BlockChoice =
    first?.type === "heading" ? (`h${first.level}` as BlockChoice) : first?.type === "listItem" ? "listItem" : "paragraph";
  const currentAlign: TextAlign = first?.align ?? "left";

  const setColor = (key: "color" | "background", ref: ColorRef, coalesce?: boolean) =>
    update(
      widget.id,
      (d) => {
        const next = { ...(d.text ?? DEFAULT_TEXT) };
        const isDefault = (key === "color" && ref === "text") || (key === "background" && ref === "transparent");
        if (isDefault) delete next[key];
        else next[key] = ref;
        d.text = next;
      },
      coalesce ? key : undefined,
    );

  const setStyle = (choice: BlockChoice) =>
    update(widget.id, (d) => {
      const prev = d.text ?? DEFAULT_TEXT;
      const blocks =
        choice === "h1" || choice === "h2" || choice === "h3"
          ? setBlockType(prev.blocks, allRange, "heading", Number(choice[1]) as HeadingLevel)
          : setBlockType(prev.blocks, allRange, choice);
      d.text = { ...prev, blocks };
    });

  const setAlign = (align: TextAlign) =>
    update(widget.id, (d) => {
      const prev = d.text ?? DEFAULT_TEXT;
      d.text = { ...prev, blocks: setBlockAlign(prev.blocks, allRange, align) };
    });

  return (
    <>
      <Section title="Text">
        <Row label="Style" stacked>
          <Segmented<BlockChoice>
            ariaLabel="Text style"
            value={currentStyle}
            onChange={setStyle}
            options={[
              { value: "paragraph", label: "Body" },
              { value: "h1", label: "H1" },
              { value: "h2", label: "H2" },
              { value: "h3", label: "H3" },
              { value: "listItem", label: "List" },
            ]}
          />
        </Row>
        <Row label="Alignment" stacked>
          <Segmented<TextAlign>
            ariaLabel="Alignment"
            value={currentAlign}
            onChange={setAlign}
            options={[
              { value: "left", label: "Left" },
              { value: "center", label: "Center" },
              { value: "right", label: "Right" },
            ]}
          />
        </Row>
        <p className="text-[11px] leading-relaxed text-zinc-500">
          Double-click the text box on the canvas to edit text, bold, italic, and links.
        </p>
      </Section>
      <Section title="Appearance">
        <Row label="Text colour" stacked>
          <ColorField
            label="Text colour"
            value={content.color ?? "text"}
            theme={theme}
            onChange={(ref, coalesce) => setColor("color", ref, coalesce)}
          />
        </Row>
        <Row label="Background" stacked>
          <ColorField
            label="Background"
            value={content.background ?? "transparent"}
            theme={theme}
            onChange={(ref, coalesce) => setColor("background", ref, coalesce)}
          />
        </Row>
      </Section>
    </>
  );
}
