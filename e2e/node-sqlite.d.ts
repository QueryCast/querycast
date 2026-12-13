// @types/node 20 predates `node:sqlite` (Node 22.5+). Only what the server e2e needs to read the server's database file.
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean });
    prepare(sql: string): { all(...params: unknown[]): unknown[] };
    close(): void;
  }
}
