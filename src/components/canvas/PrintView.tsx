import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useDocumentStore } from "../../document/store";
import { themeById } from "../../document/themes";
import type { Page, Theme, WidgetLayout } from "../../document/types";
import { PrintTheme } from "../../ui/print";
import { useUiStore } from "../../ui/store";
import { isDarkColor } from "../../widgets/charts/color";
import { GRID_COLS, GRID_MARGIN, GRID_ROW_HEIGHT } from "../../widgets/meta";
import { DecorationFrame } from "../decorations/DecorationFrame";
import { themeVars } from "../themeVars";
import { describeFilters } from "./FilterBar";
import { usePageGrid } from "./PageView";
import { WidgetFrame } from "./WidgetFrame";
import "./print.css";

// Paper is white, so a dark report theme prints with the default light colours.
function printTheme(theme: Theme): Theme {
  if (!isDarkColor(theme.surface)) return theme;
  return { ...themeById("clean"), fontFamily: theme.fontFamily, radius: theme.radius };
}

function cellStyle(layout: WidgetLayout, zIndex: number): CSSProperties {
  return { gridColumn: `${layout.x + 1} / span ${layout.w}`, gridRow: `${layout.y + 1} / span ${layout.h}`, zIndex };
}

// Every visible page, stacked at the wide layout. It sits off screen until the print stylesheet shows it alone.
export function PrintView() {
  const pages = useDocumentStore((s) => s.report.pages);
  const name = useDocumentStore((s) => s.report.name);
  const theme = printTheme(useDocumentStore((s) => s.report.theme));
  const filters = useUiStore((s) => s.filters);
  const sources = useDocumentStore((s) => s.report.dataSources);
  const fiscalStart = useDocumentStore((s) => s.report.calendar?.fiscalYearStartMonth);
  const filterText = describeFilters(filters, sources, fiscalStart)
    .map((chip) => chip.parts.map((part) => `${part.field}: ${part.full}`).join(" · "))
    .join("; ");
  const visible = pages.filter((p) => !p.hidden);

  return createPortal(
    <PrintTheme value={theme}>
      <div
        data-print-root
        aria-hidden="true"
        className="qc-print-root"
        style={{ ...themeVars(theme), color: theme.text, fontFamily: theme.fontFamily }}
      >
        {visible.map((page) => (
          <section key={page.id} className="qc-print-page">
            <header className="qc-print-head">
              <span className="qc-print-name">{visible.length > 1 ? `${name} · ${page.name}` : name}</span>
              {filterText && <span className="qc-print-filters">Filters: {filterText}</span>}
            </header>
            <PrintPage page={page} />
          </section>
        ))}
      </div>
    </PrintTheme>,
    document.body,
  );
}

function PrintPage({ page }: { page: Page }) {
  const { widgets, background } = usePageGrid(page, false, "wide");
  return (
    <div
      className="qc-print-grid"
      style={{
        gridTemplateColumns: `repeat(${GRID_COLS}, minmax(0, 1fr))`,
        gridAutoRows: GRID_ROW_HEIGHT,
        gap: GRID_MARGIN,
      }}
    >
      {background.map((d, index) => (
        <div key={d.id} className="qc-print-cell" data-layer="background" style={cellStyle(d.layout, index + 1)}>
          <DecorationFrame id={d.id} />
        </div>
      ))}
      {widgets.map((w) => (
        <div key={w.id} className="qc-print-cell" style={cellStyle(w.layout, background.length + 1)}>
          <WidgetFrame id={w.id} />
        </div>
      ))}
    </div>
  );
}
