import { chmod, lstat, readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMissing, readRegular } from "../core/files";

export interface CodexNativeCall { name: string; input: string; callId?: string; format: "custom" | "function" }
export interface CodexRolloutCapture { status: "captured" | "permissions_restricted" | "missing" | "no_thread" | "metadata_mismatch"; calls: CodexNativeCall[] }

function sessionDays(startedAt: Date): string[] {
  const days = new Set<string>();
  for (const anchor of [startedAt, new Date()]) for (const offset of [-1, 0, 1]) {
    const day = new Date(anchor.getTime() + offset * 86_400_000);
    days.add(join(String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")));
    days.add(join(String(day.getUTCFullYear()), String(day.getUTCMonth() + 1).padStart(2, "0"), String(day.getUTCDate()).padStart(2, "0")));
  }
  return [...days];
}

/** Read only this newly started Codex thread. Never place the complete rollout in the OpenHack trace. */
export async function captureCodexRollout(codexHome: string | undefined, threadId: string | undefined, startedAt: Date): Promise<CodexRolloutCapture> {
  if (!threadId || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(threadId)) return {status: "no_thread", calls: []};
  const home = codexHome ?? join(homedir(), ".codex");
  for (const day of sessionDays(startedAt)) {
    const directory = join(home, "sessions", day);
    let names: string[];
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      names = await readdir(directory);
    } catch (error) { if (isMissing(error)) continue; throw error; }
    const name = names.find(item => item.startsWith("rollout-") && item.endsWith(`-${threadId}.jsonl`));
    if (!name) continue;
    const path = join(directory, name);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.mtimeMs < startedAt.getTime() - 60_000 || (process.getuid && info.uid !== process.getuid())) continue;
    const restricted = !!(info.mode & 0o077);
    if (restricted) await chmod(path, 0o600);
    const source = await readRegular(path, 32 * 1024 * 1024);
    const entries = source.split("\n").filter(Boolean);
    let matchingSession = false;
    const calls: CodexNativeCall[] = [];
    for (const line of entries) {
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== "object" || !("type" in entry) || !("payload" in entry) || !entry.payload || typeof entry.payload !== "object") continue;
      const payload = entry.payload;
      if (entry.type === "session_meta" && "id" in payload && payload.id === threadId) matchingSession = true;
      if (entry.type !== "response_item" || !("type" in payload) || !("name" in payload) || typeof payload.name !== "string") continue;
      const format = payload.type === "custom_tool_call" ? "custom" : payload.type === "function_call" ? "function" : null;
      if (!format) continue;
      const input = format === "custom" && "input" in payload ? payload.input : "arguments" in payload ? payload.arguments : undefined;
      if (typeof input !== "string") continue;
      calls.push({name: payload.name, input, ...( "call_id" in payload && typeof payload.call_id === "string" ? {callId: payload.call_id} : {}), format});
    }
    if (!matchingSession) return {status: "metadata_mismatch", calls: []};
    await unlink(path);
    return {status: restricted ? "permissions_restricted" : "captured", calls};
  }
  return {status: "missing", calls: []};
}
