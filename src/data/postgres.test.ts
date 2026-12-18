import { expect, it } from "vitest";
import { parsePostgresUrl } from "./postgres";

it("a connection URL checks the server's certificate unless it says otherwise or edits a saved connection", () => {
  const sslmodeOf = (url: string, saved?: "require") => {
    const parsed = parsePostgresUrl(url, saved);
    return parsed.ok ? parsed.connection.sslmode : parsed.error;
  };
  expect(sslmodeOf("postgres://u:p@db.example.com/app")).toBe("verify-full");
  expect(sslmodeOf("postgres://u:p@db.example.com/app?sslmode=require")).toBe("require");
  expect(sslmodeOf("postgres://u:p@db.example.com/app", "require")).toBe("require");
});
