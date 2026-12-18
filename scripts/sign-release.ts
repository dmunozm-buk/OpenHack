import { createHash, createPrivateKey, sign } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { version } from "../package.json";
import { signedByOpenHack, signedMessage } from "../src/core/release-signature";

// Signs each release archive. The private key stays outside the repository.
const keyFile = process.env.OPENHACK_RELEASE_KEY_FILE;
if (!keyFile) throw new Error("Set OPENHACK_RELEASE_KEY_FILE to the release signing key (a PEM file).");
const key = createPrivateKey(await readFile(keyFile));
const folder = join(import.meta.dir, "..", "dist", "releases");
const archives = (await readdir(folder)).filter(name => name.startsWith(`openhack-${version}-`) && name.endsWith(".tar.gz")).sort();
if (!archives.length) throw new Error(`No release archives for ${version} in dist/releases. Run bun run package:standalone first.`);
for (const archive of archives) {
  const sha256 = createHash("sha256").update(await readFile(join(folder, archive))).digest("hex");
  const signature = sign(null, signedMessage(archive, sha256), key).toString("base64");
  if (!signedByOpenHack(archive, sha256, signature)) throw new Error("This key is not one of OpenHack's release keys (RELEASE_KEYS in src/core/release-signature.ts).");
  await writeFile(join(folder, `${archive}.sig`), `${signature}\n`);
  console.log(`Signed ${archive}`);
}
