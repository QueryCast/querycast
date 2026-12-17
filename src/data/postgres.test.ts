import { expect, it } from "vitest";
import { parsePostgresUrl } from "./postgres";

it("a connection URL checks the server's certificate unless it says otherwise", () => {
  const sslmodeOf = (url: string) => {
    const parsed = parsePostgresUrl(url);
    return parsed.ok ? parsed.connection.sslmode : parsed.error;
  };
  expect(sslmodeOf("postgres://u:p@db.example.com/app")).toBe("verify-full");
  expect(sslmodeOf("postgres://u:p@db.example.com/app?sslmode=require")).toBe("require");
});
