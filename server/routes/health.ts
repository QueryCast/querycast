import { Hono } from "hono";
import type { AppDeps } from "../app";

/** Public, for monitors and container runtimes. */
export function healthRoutes({ db }: AppDeps): Hono {
  const app = new Hono();
  app.get("/healthz", async (c) => {
    try {
      await db.selectNoFrom((eb) => eb.lit(1).as("one")).execute();
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  return app;
}
