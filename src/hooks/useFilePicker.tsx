import { useRef, type ReactNode } from "react";
import { FILE_ACCEPT } from "../data/fileFormats";
import { addFiles } from "../data/files";
import { useAsyncAction } from "./useAsyncAction";

export function useFilePicker({ single = false }: { single?: boolean } = {}): { pick: () => void; input: ReactNode; adding: boolean } {
  const ref = useRef<HTMLInputElement>(null);
  const { running: adding, run } = useAsyncAction();
  const pick = () => {
    if (!adding) ref.current?.click();
  };
  const input = (
    <input
      ref={ref}
      type="file"
      accept={FILE_ACCEPT}
      multiple={!single}
      hidden
      // The label predates the other formats; e2e specs find the input by it.
      aria-label="Choose CSV files"
      onChange={(e) => {
        const files = Array.from(e.target.files ?? []);
        e.target.value = ""; // allow re-selecting the same file
        if (files.length) void run(() => addFiles(files));
      }}
    />
  );
  return { pick, input, adding };
}
