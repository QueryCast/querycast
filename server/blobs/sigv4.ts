/**
 * Our own rather than a library: aws4fetch never signs `content-length`, which a presigned upload must sign to cap its
 * size, and the AWS SDK would add dozens of packages for a handful of calls. Checked against AWS's published examples.
 */

import { createHash, createHmac } from "node:crypto";

export type SigningCredentials = { accessKeyId: string; secretAccessKey: string; region: string };

/** sha256 of no bytes. */
export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";

const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data, "utf8").digest();
const hex = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");

/** RFC 3986, as SigV4 wants it: encodeURIComponent leaves `!'()*` alone. */
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** `20130524T000000Z` */
const amzDate = (date: Date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** Each segment encoded once: S3 does not double-encode. */
const canonicalPath = (url: URL) =>
  url.pathname
    .split("/")
    .map((segment) => encode(decodeURIComponent(segment)))
    .join("/") || "/";

const canonicalQuery = (params: Iterable<[string, string]>) =>
  [...params]
    .map(([key, value]) => [encode(key), encode(value)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

type Canonical = { method: string; url: URL; headers: Record<string, string>; query: Iterable<[string, string]>; payloadHash: string };

function signature(credentials: SigningCredentials, date: Date, request: Canonical) {
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);
  const scope = `${day}/${credentials.region}/${SERVICE}/aws4_request`;
  const headers = Object.entries({ ...lowercased(request.headers), host: request.url.host })
    .map(([name, value]) => [name, String(value).trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const signedHeaders = headers.map(([name]) => name).join(";");
  const canonicalRequest = [
    request.method,
    canonicalPath(request.url),
    canonicalQuery(request.query),
    headers.map(([name, value]) => `${name}:${value}\n`).join(""),
    signedHeaders,
    request.payloadHash,
  ].join("\n");
  const toSign = [ALGORITHM, stamp, scope, hex(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), credentials.region), SERVICE), "aws4_request");
  return { stamp, scope, signedHeaders, signature: createHmac("sha256", key).update(toSign, "utf8").digest("hex") };
}

const lowercased = (headers: Record<string, string>) => Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

export type SignHeadersInput = {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  /** Lowercase hex, `EMPTY_SHA256` for no body, or `UNSIGNED_PAYLOAD`. */
  payloadHash: string;
  date: Date;
  credentials: SigningCredentials;
};

export function signHeaders(input: SignHeadersInput): Record<string, string> {
  const headers = { ...lowercased(input.headers ?? {}), "x-amz-content-sha256": input.payloadHash, "x-amz-date": amzDate(input.date) };
  const signed = signature(input.credentials, input.date, {
    method: input.method,
    url: input.url,
    headers,
    query: input.url.searchParams,
    payloadHash: input.payloadHash,
  });
  return {
    ...headers,
    authorization: `${ALGORITHM} Credential=${input.credentials.accessKeyId}/${signed.scope},SignedHeaders=${signed.signedHeaders},Signature=${signed.signature}`,
  };
}

export type PresignInput = {
  method: string;
  url: URL;
  /** Must be sent exactly, `content-length` included: any other value fails the signature. */
  headers?: Record<string, string>;
  expiresInSeconds: number;
  date: Date;
  credentials: SigningCredentials;
};

export function presignUrl(input: PresignInput): string {
  const stamp = amzDate(input.date);
  const scope = `${stamp.slice(0, 8)}/${input.credentials.region}/${SERVICE}/aws4_request`;
  // Must match what `signature` signs; a given `host` is replaced by the URL's.
  const signedHeaderNames = Object.keys({ ...lowercased(input.headers ?? {}), host: "" }).sort().join(";");
  const query: [string, string][] = [
    ...input.url.searchParams,
    ["X-Amz-Algorithm", ALGORITHM],
    ["X-Amz-Credential", `${input.credentials.accessKeyId}/${scope}`],
    ["X-Amz-Date", stamp],
    ["X-Amz-Expires", String(input.expiresInSeconds)],
    ["X-Amz-SignedHeaders", signedHeaderNames],
  ];
  const signed = signature(input.credentials, input.date, {
    method: input.method,
    url: input.url,
    headers: input.headers ?? {},
    query,
    payloadHash: UNSIGNED_PAYLOAD,
  });
  const base = `${input.url.origin}${canonicalPath(input.url)}`;
  // The signature goes last, so a change to the end of the URL breaks it like any other change.
  return `${base}?${canonicalQuery(query)}&X-Amz-Signature=${signed.signature}`;
}
