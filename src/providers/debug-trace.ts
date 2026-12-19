import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { privateDirectory } from "../core/files";

/** Raw prompts and model events are written only for an explicit --debug run. */
export class DebugTrace {
  readonly path: string;
  private handle?: FileHandle;
  private pending = Promise.resolve();
  private failure?: Error;

  constructor(home: string) {
    this.path = join(home, "debug", `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID()}.jsonl`);
  }

  write(entry: Record<string, unknown>): void {
    this.pending = this.pending.then(async () => {
      if (this.failure) return;
      if (!this.handle) {
        await privateDirectory(dirname(this.path));
        this.handle = await open(this.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      }
      await this.handle.writeFile(`${JSON.stringify({at: new Date().toISOString(), ...entry})}\n`);
    }).catch(error => { this.failure = error instanceof Error ? error : new Error("Could not write debug trace."); });
  }

  async flush(): Promise<void> {
    await this.pending;
    if (this.failure) throw this.failure;
  }

  async close(): Promise<void> {
    try { await this.flush(); }
    finally { await this.handle?.close(); }
  }
}

/** Provider errors may contain source or secrets; retain only their event category. */
export function traceEvent(line: string): unknown {
  try {
    const event = JSON.parse(line);
    if (!event || typeof event !== "object" || Array.isArray(event)) return {invalidJsonEvent: true};
    if (event.type === "error" || event.type === "turn.failed" || event.item?.type === "error" || (event.type === "result" && event.is_error === true)) return {type: event.type, ...(event.item?.type === "error" ? {item: {type: "error"}} : {}), detailsOmitted: true};
    return event;
  } catch { return {invalidJsonEvent: true}; }
}
