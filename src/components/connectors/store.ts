import { create } from "zustand";
import { googleConnectOffered, libraryMode, postgresOffered } from "../../app/library";
import type { Connector, ConnectorEnv } from "./registry";

/** The open "Add data" gallery, or the connector whose setup dialog is open, and whether picked files are loading. */
export const useConnectorStore = create<{ open: "gallery" | Connector | null; filesAdding: boolean }>()(() => ({
  open: null,
  filesAdding: false,
}));

export const connectorEnv = (): ConnectorEnv => ({
  server: libraryMode() === "server",
  googleConnect: googleConnectOffered(),
  postgres: postgresOffered(),
});

let pickFiles: (() => void) | null = null;
let returnFocus: HTMLElement | null = null;

/** The host's hidden file input. A browser only opens a file picker during a click, so it is called synchronously. */
export function registerFilePicker(pick: (() => void) | null) {
  pickFiles = pick;
}

function remember() {
  if (useConnectorStore.getState().open === null && document.activeElement instanceof HTMLElement) returnFocus = document.activeElement;
}

export function openConnectorGallery() {
  remember();
  useConnectorStore.setState({ open: "gallery" });
}

export function startConnector(connector: Connector) {
  if (connector.unavailable(connectorEnv()) !== null) return;
  if (connector.start.kind === "files" && useConnectorStore.getState().filesAdding) return;
  remember();
  if (connector.start.kind === "files") {
    closeConnectors();
    pickFiles?.();
    return;
  }
  useConnectorStore.setState({ open: connector });
}

/** The tile that started a setup dialog is gone by the time it closes, so focus goes back to what opened the gallery. */
export function closeConnectors() {
  useConnectorStore.setState({ open: null });
  const target = returnFocus;
  returnFocus = null;
  if (target?.isConnected) requestAnimationFrame(() => target.focus({ preventScroll: true }));
}
