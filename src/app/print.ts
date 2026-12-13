import { useDocumentStore } from "../document/store";
import { usePrintStore } from "../ui/print";
import { createInFlightGuard } from "./inFlight";

const SETTLE_TIMEOUT_MS = 60_000;
const POLL_MS = 100;
// Debounced queries start a beat after a widget mounts, so the view must stay quiet for a few polls in a row.
const QUIET_POLLS = 4;
const PENDING = '[aria-busy="true"], [data-skeleton], [data-image-loading], [data-echarts]:not([data-echarts="ready"])';

const guard = createInFlightGuard();

export class PrintTimeoutError extends Error {
  constructor(pending: number) {
    super(`${pending === 1 ? "1 widget is" : `${pending} widgets are`} still loading. Try again in a moment.`);
    this.name = "PrintTimeoutError";
  }
}

/** Renders every visible page for print, waits until each widget has drawn, then opens the browser's print dialog. */
export function printReport(): Promise<void> {
  return guard.run("print", async () => {
    usePrintStore.setState({ printing: true });
    const title = document.title;
    try {
      await whenSettled();
      // Browsers name a saved PDF after the document title.
      document.title = useDocumentStore.getState().report.name || title;
      await openPrintDialog();
    } finally {
      document.title = title;
      usePrintStore.setState({ printing: false });
    }
  });
}

function pendingIn(root: Element): number {
  let pending = root.querySelectorAll(PENDING).length;
  for (const img of root.querySelectorAll("img")) if (!img.complete) pending++;
  return pending;
}

async function whenSettled(): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let quiet = 0;
  let pending = 0;
  while (quiet < QUIET_POLLS) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const root = document.querySelector("[data-print-root]");
    pending = root ? pendingIn(root) : 1;
    quiet = pending === 0 ? quiet + 1 : 0;
    if (quiet < QUIET_POLLS && Date.now() > deadline) throw new PrintTimeoutError(pending);
  }
  await document.fonts.ready;
}

// The print preview lays the page out again when the paper or margins change, so the view stays until the dialog closes.
function openPrintDialog(): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener("afterprint", () => resolve(), { once: true });
    window.print();
  });
}
