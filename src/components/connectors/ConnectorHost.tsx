import { useEffect } from "react";
import { useFilePicker } from "../../hooks/useFilePicker";
import { ConnectorGallery } from "./ConnectorGallery";
import { closeConnectors, registerFilePicker, useConnectorStore } from "./store";

/** Mounted once in the editor: the file input every "Files" tile shares, the gallery, and the open connector's dialog. */
export function ConnectorHost({ singleFile }: { singleFile?: boolean }) {
  const files = useFilePicker({ single: singleFile });
  const open = useConnectorStore((s) => s.open);

  useEffect(() => {
    registerFilePicker(files.pick);
    return () => registerFilePicker(null);
  }, [files.pick]);
  // Leaving the editor closes the gallery, so it doesn't reopen on the next report.
  useEffect(() => () => useConnectorStore.setState({ open: null }), []);
  useEffect(() => useConnectorStore.setState({ filesAdding: files.adding }), [files.adding]);

  return (
    <>
      {files.input}
      {open === "gallery" && <ConnectorGallery />}
      {open && open !== "gallery" && open.start.kind === "dialog" && <open.start.Dialog onClose={closeConnectors} />}
    </>
  );
}
