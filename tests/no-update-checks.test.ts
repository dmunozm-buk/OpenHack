import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCli, parseCli } from "../src/cli/args";
import { LocalWorkspace } from "../src/core/workspace";
import { startDashboard, type DashboardWorkspace } from "../src/server";

const roots: string[] = [];
const servers: Bun.Server<void>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

test("old update commands cannot trigger a version request", () => {
  for (const args of [["update"], ["update", "check"]]) {
    const { positionals, values } = parseCli(args);
    expect(() => validateCli(positionals, values)).toThrow("Unknown command: update");
  }
});

test("old update API routes are unavailable", async () => {
  const server = startDashboard({ workspace: {} as DashboardWorkspace, port: 0 });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}/api/update`;
  const headers = { "Content-Type": "application/json", "X-OpenHack-Client": "dashboard" };
  expect((await fetch(base)).status).toBe(404);
  expect((await fetch(`${base}/check`, { method: "POST", headers, body: "{}" })).status).toBe(404);
  expect((await fetch(`${base}/install`, { method: "POST", headers, body: "{}" })).status).toBe(404);
});

test("saved update-check settings cannot reactivate checks", async () => {
  const home = await mkdtemp(join(tmpdir(), "openhack-no-update-checks-"));
  roots.push(home);
  await writeFile(join(home, "settings.json"), JSON.stringify({ updateCheck: true }));
  const workspace = new LocalWorkspace({ home });
  expect(await workspace.getConfiguration()).not.toHaveProperty("updateCheck");
  await expect(workspace.updateSettings({ updateCheck: true } as never)).rejects.toThrow();
});
