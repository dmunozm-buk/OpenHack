import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { RELEASE_KEYS, signedByOpenHack, signedMessage } from "../src/core/release-signature";

test("a release signature covers its archive name and checksum", () => {
  const key = generateKeyPairSync("ed25519");
  const publicKey = key.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const archive = "openhack-2.1.0-linux-x64.tar.gz";
  const digest = "a".repeat(64);
  const signature = sign(null, signedMessage(archive, digest), key.privateKey).toString("base64");
  expect(signedByOpenHack(archive, digest, signature, [publicKey])).toBe(true);
  expect(signedByOpenHack("openhack-2.1.1-linux-x64.tar.gz", digest, signature, [publicKey])).toBe(false);
  expect(signedByOpenHack(archive, "b".repeat(64), signature, [publicKey])).toBe(false);
  expect(signedByOpenHack(archive, digest, signature)).toBe(false);
  expect(RELEASE_KEYS.length).toBeGreaterThan(0);
});
