import { useRef } from "react";
import { attachFile, refreshSheet } from "../data/actions";
import { FILE_ACCEPT } from "../data/fileFormats";
import { readGoogleConfig } from "../data/googleDrive";
import { asUserFile } from "../data/snapshots";
import { useDataStatus } from "../data/status";
import type { DataSource } from "../document/types";
import { Button } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

export function ReattachButton({ source }: { source: DataSource }) {
  const input = useRef<HTMLInputElement>(null);
  const status = useDataStatus((s) => s.sources[source.id]);
  const label = `Re-attach ${source.fileName}`;
  if (source.kind === "sheets") {
    if (source.sheet?.private && readGoogleConfig() === null) return null;
    const busy = Boolean(status?.refreshingSheet) || status?.state === "loading";
    const sheetLabel = status?.needsGrant
      ? "Grant access"
      : status?.noAccess
        ? "Try again"
        : status?.needsAuth
          ? status.state === "needs-file"
            ? "Sign in to fetch"
            : "Sign in to refresh"
          : "Fetch sheet";
    const busyLabel = status?.state === "needs-file" ? "Fetching…" : "Refreshing…";
    return (
      <Button
        className="whitespace-nowrap"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={() => void refreshSheet(source.id, { interactive: true })}
      >
        {busy ? (
          <>
            <Spinner size={12} className="shrink-0 text-indigo-600" /> {busyLabel}
          </>
        ) : (
          <>
            <Icon name="refresh" size={14} className="shrink-0" /> {sheetLabel}
          </>
        )}
      </Button>
    );
  }

  const attaching = status?.state === "loading";
  return (
    <>
      <Button
        className="max-w-full"
        title={label}
        disabled={attaching}
        aria-busy={attaching || undefined}
        onClick={() => input.current?.click()}
      >
        {attaching ? (
          <>
            <Spinner size={12} className="shrink-0 text-indigo-600" />
            <span className="truncate">Attaching…</span>
          </>
        ) : (
          <>
            <Icon name="upload" size={14} className="shrink-0" />
            <span className="truncate">{label}</span>
          </>
        )}
      </Button>
      <input
        ref={input}
        type="file"
        accept={FILE_ACCEPT}
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void attachFile(source, asUserFile(file));
        }}
      />
    </>
  );
}
