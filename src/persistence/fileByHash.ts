import { sha256Hex } from "./sha256";

export type ExpectedFile = { sha256: string; name: string; type: string };

// Returns exact bytes for expected.sha256: a store's null from getByHash is final (avoiding a wasteful getById),
// while a failed getByHash (offline) falls back to getById and verifies the hash.
export async function readFileByHash(
  deps: {
    getByHash?: (sha256: string, name: string, type: string) => Promise<File | null>;
    getById: () => Promise<File | null>;
  },
  expected: ExpectedFile,
): Promise<File | null> {
  if (deps.getByHash) {
    let failed = false;
    const byHash = await deps.getByHash(expected.sha256, expected.name, expected.type).catch(() => {
      failed = true;
      return null;
    });
    if (byHash || !failed) return byHash;
  }
  const file = await deps.getById();
  if (!file) return null;
  return (await sha256Hex(new Uint8Array(await file.arrayBuffer()))) === expected.sha256 ? file : null;
}
