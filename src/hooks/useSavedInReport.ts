import { useEffect } from "react";
import { loadSavedInReport } from "../app/savedSources";

/** Asks again each time something that shows it opens: other reports, and the Data page, change it too. */
export function useSavedInReportLoaded(): void {
  useEffect(() => {
    void loadSavedInReport().catch(() => undefined);
  }, []);
}
