import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { expect } from "@playwright/test";

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export async function waitForHealth(
  url: string,
  proc: ChildProcess,
  getOutput: () => string = () => "",
  timeoutMs = 30_000,
): Promise<void> {
  try {
    await expect
      .poll(
        async () => {
          if (proc.exitCode !== null) throw new Error(`Server exited (${proc.exitCode}):\n${getOutput()}`);
          try {
            return (await fetch(url)).ok;
          } catch {
            return false;
          }
        },
        { timeout: timeoutMs, intervals: [50] },
      )
      .toBe(true);
  } catch (err) {
    if (proc.exitCode !== null) throw err;
    throw new Error(`Timed out waiting for ${url}:\n${getOutput()}`, { cause: err });
  }
}
