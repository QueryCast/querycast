/**
 * Which addresses a connection to a host someone typed may reach. Link-local addresses (cloud metadata services) and
 * unroutable ones are never reachable. Loopback and private ranges are reachable only when the server allows private
 * networks: on a server where strangers sign in, they would let anyone probe the network the server runs in. The host is
 * resolved once and the connection opened to the address that was checked, so DNS can't change the answer in between.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type PrivateNetworks = "allow" | "deny";

export type AddressClass = "public" | "private" | "blocked";

export class BlockedHost extends Error {
  constructor(readonly reason: "private" | "blocked" | "unresolved") {
    super(reason === "unresolved" ? "Host name not found" : "Host not allowed");
    this.name = "BlockedHost";
  }
}

type Range = { bits: bigint; prefix: number; width: 32 | 128 };

function v4Bits(address: string): bigint | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    out = (out << 8n) | BigInt(part);
  }
  return out;
}

function v6Bits(address: string): bigint | null {
  let text = address.split("%")[0]!.toLowerCase();
  // A trailing dotted IPv4 part (::ffff:10.0.0.1) becomes two groups.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = v4Bits(dotted[1]!);
    if (v4 === null) return null;
    text = `${text.slice(0, dotted.index)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  let out = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out = (out << 16n) | BigInt(`0x${group}`);
  }
  return out;
}

function range(cidr: string): Range {
  const [address, prefix] = cidr.split("/") as [string, string];
  const width = address.includes(":") ? 128 : 32;
  const bits = width === 32 ? v4Bits(address) : v6Bits(address);
  if (bits === null) throw new Error(`Bad range ${cidr}`);
  return { bits, prefix: Number(prefix), width };
}

const inRange = (bits: bigint, width: 32 | 128, r: Range) =>
  r.width === width && bits >> BigInt(width - r.prefix) === r.bits >> BigInt(width - r.prefix);

const BLOCKED = [
  "0.0.0.0/8",
  "169.254.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/128",
  "fe80::/10",
  "ff00::/8",
  // AWS's IPv6 instance metadata address sits in the unique-local range.
  "fd00:ec2::/32",
].map(range);

const PRIVATE = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "::1/128",
  "fc00::/7",
  "fec0::/10",
  "2001::/32",
  "64:ff9b:1::/48",
].map(range);

/** IPv6 forms that carry an IPv4 address: mapped, NAT64, and the deprecated compatible form (`::1` and `::` aside). */
const EMBEDDED_V4 = ["::ffff:0:0/96", "64:ff9b::/96", "::/96"].map(range);
const SIX_TO_FOUR = range("2002::/16");

export function classifyAddress(address: string): AddressClass {
  const family = isIP(address);
  if (family === 0) return "blocked";
  let width: 32 | 128 = family === 4 ? 32 : 128;
  let bits = family === 4 ? v4Bits(address) : v6Bits(address);
  if (bits === null) return "blocked";
  if (width === 128 && bits > 1n && EMBEDDED_V4.some((r) => inRange(bits!, 128, r))) {
    bits &= 0xffff_ffffn;
    width = 32;
  } else if (width === 128 && inRange(bits, 128, SIX_TO_FOUR)) {
    bits = (bits >> 80n) & 0xffff_ffffn;
    width = 32;
  }
  if (BLOCKED.some((r) => inRange(bits, width, r))) return "blocked";
  if (PRIVATE.some((r) => inRange(bits, width, r))) return "private";
  return "public";
}

export type Resolve = (host: string) => Promise<string[]>;

const systemResolve: Resolve = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** The address to connect to. Every address the name resolves to must be allowed, not just the first. */
export async function resolveAllowedAddress(host: string, policy: PrivateNetworks, resolve: Resolve = systemResolve): Promise<string> {
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await resolve(host);
    } catch {
      throw new BlockedHost("unresolved");
    }
  }
  if (addresses.length === 0) throw new BlockedHost("unresolved");
  for (const address of addresses) {
    const kind = classifyAddress(address);
    if (kind === "blocked") throw new BlockedHost("blocked");
    if (kind === "private" && policy === "deny") throw new BlockedHost("private");
  }
  return addresses[0]!;
}
