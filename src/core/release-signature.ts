import { createPublicKey, verify } from "node:crypto";

/** Public keys used to verify signed release archives. */
export const RELEASE_KEYS = ["MCowBQYDK2VwAyEAMyg0ZNrxS78cH/YhLpaKmCkIfi85E2p3Nf7ds8QrelI="] as const;

export const signedMessage = (archive: string, sha256: string) => Buffer.from(`${archive}\n${sha256}\n`);

export function signedByOpenHack(archive: string, sha256: string, signature: string, keys: readonly string[] = RELEASE_KEYS): boolean {
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signature.trim())) return false;
  const bytes = Buffer.from(signature.trim(), "base64");
  return keys.some(key => {
    try { return verify(null, signedMessage(archive, sha256), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), bytes); }
    catch { return false; }
  });
}
