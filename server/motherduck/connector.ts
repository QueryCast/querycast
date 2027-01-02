/** MotherDuck as a live source: what a connection holds, reading a table with it, and running its queries. */
import { validateMotherduckConnection, type MotherduckConnectionInput } from "../../src/data/motherduck";
import { isLiveTableName, type LiveTableRef } from "../../src/document/types";
import { motherduckDialect, motherduckTablePath } from "../../src/query/motherduckDialect";
import type { AppDeps } from "../app";
import type { Cipher } from "../google/credentials";
import { getBindingOf, storedBindings } from "../live/bindings";
import { connectionErrors } from "../live/connectionError";
import type { BoundTo, LiveConnector } from "../live/connector";
import { NO_CONNECTION, savedConnections } from "../live/savedConnections";
import type { LiveBackend } from "../live/service";
import { startWithin } from "../live/start";
import { PREVIEW_ROWS, type PostgresSession } from "../postgres/client";
import { describeRelation, listRelations, type MotherduckPools } from "./client";

export type MotherduckDeps = { cipher: Cipher; pools: MotherduckPools };

/** Null without a credentials key, which seals the connections. */
export function motherduckConnector(deps: AppDeps): LiveConnector<LiveTableRef> | null {
  if (!deps.motherduck) return null;
  const { db } = deps;
  const { cipher, pools } = deps.motherduck;
  const connections = savedConnections<MotherduckConnectionInput>(deps, cipher, {
    connector: "motherduck",
    name: "MotherDuck",
    parse(raw) {
      const parsed = validateMotherduckConnection(raw as Record<string, unknown>);
      return parsed.ok ? parsed.connection : null;
    },
    read: (body, stored) => validateMotherduckConnection({ ...body, token: body.token || stored?.token }),
    view: ({ name, host }) => ({ label: name, host }),
    listTables: ({ poolKey, details }) => pools.withSession(poolKey, details, listRelations),
    discard: pools.discard,
    privateNetworks: pools.privateNetworks,
  });
  const onBound = async <T>(bound: BoundTo<LiveTableRef>, use: (session: PostgresSession) => Promise<T>) =>
    connections.setup(await connections.bound(bound), ({ poolKey, details }) => pools.withSession(poolKey, details, use));

  const backend: LiveBackend = {
    dialect: motherduckDialect,
    coalesce: { backslashEscapes: false },
    ...storedBindings(db),
    ...connectionErrors("MotherDuck"),
    ownerCannotEditMessage:
      "The person who connected this MotherDuck table can't edit this report any more. Reconnect the table with your own connection.",
    serves: (source) => source.kind === "motherduck",

    async find(reportId, dataSourceId) {
      const binding = await getBindingOf<LiveTableRef>(db, "motherduck", reportId, dataSourceId);
      if (!binding) return null;
      return {
        binding,
        table: motherduckTablePath(binding.target),
        runKey: binding.connectionId ?? "",
        async run(sql, signal) {
          const { poolKey, details } = await connections.bound(binding);
          return startWithin(pools.run(poolKey, details, sql), signal);
        },
      };
    },
  };

  return {
    id: "motherduck",
    backend,
    rebindForbiddenMessage: "Only the person whose connection this MotherDuck source uses can change its table or switch it to Live.",

    async readTarget(body, owner) {
      const { catalog, schema, table, connectionId } = body;
      if (!isLiveTableName(catalog) || !isLiveTableName(schema) || !isLiveTableName(table)) {
        return { refusal: { status: 400, error: "Pick a database, a schema and a table or view." } };
      }
      const stored = await connections.owned(connectionId, owner);
      return stored ? { connectionId: stored.id, target: { catalog, schema, table } } : { refusal: NO_CONNECTION };
    },

    async describe(bound) {
      const { fields, rowEstimate, skipped } = await onBound(bound, (session) => describeRelation(session, bound.target));
      return { fields, rowCount: rowEstimate, skipped };
    },

    preview: (bound) =>
      onBound(bound, async (session) => {
        const { fields } = await describeRelation(session, bound.target);
        if (fields.length === 0) return { columns: [], rows: [] };
        const columns = fields.map((f) => motherduckDialect.quoteIdent(f.sourceName)).join(", ");
        return session.query(`SELECT ${columns} FROM ${motherduckTablePath(bound.target)} LIMIT ${PREVIEW_ROWS}`);
      }),

    async details({ connectionId, credentialOwner }, isOwner) {
      const stored = isOwner ? await connections.owned(connectionId, credentialOwner) : null;
      return stored ? { connection: stored.details.name } : {};
    },

    failure: connections.failure,
    routes: connections.routes,
  };
}
