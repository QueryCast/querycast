import { useEffect, useState } from "react";

export function useElapsed(startedAt: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [startedAt]);
  return startedAt === undefined ? 0 : Math.max(0, (now - startedAt) / 1000);
}
