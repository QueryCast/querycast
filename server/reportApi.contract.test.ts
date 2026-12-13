import { afterEach } from "vitest";
import { describeRepositoryContract } from "../src/persistence/repositoryContract";
import { startTestServer, testDatabaseUrl, type TestServer } from "./test/harness";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

// The HTTP API is exactly as correct as the shared repository contract says: in-memory SQLite by default,
// or Postgres when TEST_DATABASE_URL is set (CI runs both).
const dialect = testDatabaseUrl() ? "Postgres" : "SQLite";
describeRepositoryContract(`server over HTTP (in-process, ${dialect})`, async () => {
  const server = await startTestServer();
  open.push(server);
  return { reports: server.reports, files: server.files };
});
