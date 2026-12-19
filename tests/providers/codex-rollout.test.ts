import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureCodexRollout } from "../../src/providers/codex-rollout";
import { runCli, subscriptionEnvironment } from "../../src/providers/cli-process";

test("captures native call inputs from the matching Codex rollout and removes it", async () => {
  const home = await mkdtemp(join(tmpdir(), "openhack-rollout-test-"));
  const startedAt = new Date();
  const threadId = "01a28b79-23b3-75f3-bce8-3f503aacff19";
  const day = join(String(startedAt.getFullYear()), String(startedAt.getMonth() + 1).padStart(2, "0"), String(startedAt.getDate()).padStart(2, "0"));
  const directory = join(home, "sessions", day);
  const path = join(directory, `rollout-2026-12-18T00-00-00-${threadId}.jsonl`);
  try {
    await mkdir(directory, {recursive: true, mode: 0o700});
    await writeFile(path, [
      {type: "session_meta", payload: {id: threadId}},
      {type: "response_item", payload: {type: "custom_tool_call", name: "exec", call_id: "call_1", input: "const result = await tools.exec_command({cmd: 'pwd'});"}},
      {type: "response_item", payload: {type: "function_call", name: "shell_command", call_id: "call_2", arguments: '{"command":"pwd"}'}},
      {type: "response_item", payload: {type: "custom_tool_call_output", call_id: "call_1", output: "sensitive-output"}},
    ].map(item => JSON.stringify(item)).join("\n"), {mode: 0o600});
    const result = await captureCodexRollout(home, threadId, startedAt);
    expect(result).toEqual({status: "captured", calls: [
      {name: "exec", input: "const result = await tools.exec_command({cmd: 'pwd'});", callId: "call_1", format: "custom"},
      {name: "shell_command", input: '{"command":"pwd"}', callId: "call_2", format: "function"},
    ]});
    expect(JSON.stringify(result)).not.toContain("sensitive-output");
    expect(await stat(path).catch(() => null)).toBeNull();
  } finally { await rm(home, {recursive: true, force: true}); }
});

test("private Codex subprocess files inherit a restrictive umask", async () => {
  if (process.platform === "win32") return;
  const directory = await mkdtemp(join(tmpdir(), "openhack-umask-test-"));
  try {
    const previous = process.umask();
    await writeFile(join(directory, "codex"), '#!/bin/sh\nprintf private > "$PWD/private.txt"\n', {mode: 0o700});
    const result = await runCli({command: "codex", args: [], cwd: directory, env: {...subscriptionEnvironment(), PATH: directory}, signal: new AbortController().signal, privateFiles: true});
    expect(result.exitCode).toBe(0);
    expect((await stat(join(directory, "private.txt"))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(directory, "private.txt"), "utf8")).toBe("private");
    expect(process.umask()).toBe(previous);
  } finally { await rm(directory, {recursive: true, force: true}); }
});
