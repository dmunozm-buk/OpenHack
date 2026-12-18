import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli/run";
import { LocalWorkspace } from "../src/core/workspace";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

test("a saved telemetry setting cannot reactivate reporting", async () => {
  const home = await mkdtemp(join(tmpdir(), "openhack-no-telemetry-"));
  roots.push(home);
  await writeFile(join(home, "settings.json"), JSON.stringify({ telemetry: true }));
  const workspace = new LocalWorkspace({ home });
  expect(await workspace.getConfiguration()).not.toHaveProperty("telemetry");
  await expect(runCli(["config", "set", "telemetry", "on"], workspace)).rejects.toThrow();
  expect(await readdir(home)).toEqual(["settings.json"]);
});
