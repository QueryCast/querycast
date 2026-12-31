/**
 * What a live source type provides. Everything else about one is shared: its rows (`bindings.ts`, `connections.ts`),
 * its binding routes (`routes/liveBindings.ts`), and running, caching and limiting its queries (`service.ts`).
 */
import type { Context, Hono } from "hono";
import type { SkippedColumn } from "../../src/data/liveSources";
import type { Field, LiveSourceKind } from "../../src/document/types";
import type { QueryResult } from "../../src/query/result";
import type { AppBindings } from "../app";
import type { LiveBindingRow } from "./bindings";
import type { LiveBackend } from "./service";

export type BoundTo<Target> = Pick<LiveBindingRow<Target>, "connectionId" | "credentialOwner" | "target">;

export type Described = {
  fields: Field[];
  rowCount: number | null;
  /** Columns QueryCast can't chart. */
  skipped: SkippedColumn[];
  /** What reading the table told about it, kept with the target. */
  target?: Record<string, unknown>;
};

export type Refusal = { status: 400 | 404 | 409; error: string; code?: string };

export type TargetChange = {
  target: Record<string, unknown>;
  /** It spends the credential owner's money: only they may make it. */
  ownerOnly: boolean;
  /** Results cached before it no longer count. */
  startsRevision: boolean;
};

export type LiveConnector<Target = any> = {
  /** The source's `kind` in a report, and the binding row's `connector`. */
  readonly id: LiveSourceKind;
  readonly backend: LiveBackend;
  /** Why someone who didn't connect the source can't change it. */
  readonly rebindForbiddenMessage: string;
  /**
   * Checks a bind request's table, and that the caller owns any connection it names. `keep`: settings the request left out,
   * so connecting an existing source again leaves them as they are.
   */
  readTarget(
    body: Record<string, unknown>,
    owner: string,
  ): Promise<{ connectionId: string | null; target: Target; keep?: readonly (keyof Target & string)[] } | { refusal: Refusal }>;
  /** Settings of its own a PATCH may change, besides data freshness. Null when the body names none. */
  readChange?(body: Record<string, unknown>, binding: LiveBindingRow<Target>): TargetChange | null | { refusal: Refusal };
  /** Reads the table's columns with the credential owner's access. */
  describe(bound: BoundTo<Target>): Promise<Described>;
  preview(bound: BoundTo<Target>): Promise<QueryResult>;
  /** Why the binding can't be read until it is connected again, checked before any credential is spent. */
  refuse?(binding: LiveBindingRow<Target>): Refusal | null;
  /** What an editor sees of the target. `isOwner`: the viewer's own credential. */
  details(binding: LiveBindingRow<Target>, isOwner: boolean): Promise<Record<string, unknown>>;
  /** Those of `owners` whose shared credential stopped working. */
  brokenOwners?(owners: readonly string[]): Promise<Set<string>>;
  /** Answers with this connector's own errors, worded for an editor. Throws one it doesn't know. */
  failure(c: Context<AppBindings>, error: unknown, what: string): Response;
  /** Routes for what only this connector has, such as saved connections. */
  readonly routes?: Hono<AppBindings>;
};
