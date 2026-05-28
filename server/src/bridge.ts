import type { WebSocket } from "ws";
import { z } from "zod";

// ── Shared schema (single source of truth for both HTTP and WS paths) ─────────

export const NotebookStateSchema = z.object({
  notebook: z.object({
    id: z.string().max(256),
    title: z.string().max(512),
    url: z.string().url().max(2048),
    capturedAt: z.string(),
  }),
  sources: z.array(z.object({
    id: z.string().max(256),
    title: z.string().max(512),
    type: z.string().max(64),
  })).max(200),
  notes: z.array(z.object({
    id: z.string().max(256),
    title: z.string().max(512),
    preview: z.string().max(600),
  })).max(500),
  chatHistory: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().max(1000),
  })).max(50),
});

// Types are derived from the schema — schema and type can never diverge.
export type NotebookState = z.infer<typeof NotebookStateSchema>;
export type Source      = NotebookState["sources"][number];
export type Note        = NotebookState["notes"][number];
export type ChatMessage = NotebookState["chatHistory"][number];

/** Typed return shape from every command the extension can send back. */
export interface CommandResult {
  ok: boolean;
  error?: string;
  /** Returned by ASK_QUESTION */
  answer?: string;
  /** Returned by GET_SOURCE_CONTENT / GET_NOTE_CONTENT */
  content?: string;
  [key: string]: unknown;
}

interface Pending {
  resolve: (res: CommandResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class NotebookBridge {
  private ws: WebSocket | null = null;
  private state: NotebookState | null = null;
  private pending = new Map<string, Pending>();
  private counter = 0;

  // Called by the WebSocket server when the extension connects
  attach(ws: WebSocket) {
    this.ws = ws;

    ws.on("message", (raw) => {
      try {
        this.handle(JSON.parse(raw.toString()));
      } catch (e) {
        // M5 fix: log parse errors instead of silently swallowing them
        process.stderr.write(`[bridge] Failed to parse WS message: ${e}\n`);
      }
    });

    ws.on("close", () => {
      this.ws = null;
      // H2 fix: flush all pending commands immediately on disconnect so callers
      // don't hang until their individual timers fire.
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.resolve({ ok: false, error: "Chrome extension disconnected." });
      }
      this.pending.clear();
    });

    // Push any cached state immediately
    if (this.state) {
      ws.send(JSON.stringify({ type: "STATE_UPDATE", payload: this.state }));
    }
  }

  updateState(state: NotebookState) {
    this.state = state;
  }

  getState() {
    return this.state;
  }

  isConnected() {
    // H1 fix: check readyState, not just object presence.
    // A closing/closed socket stays non-null briefly after the 'close' event.
    // readyState === 1 is WebSocket.OPEN (numeric constant avoids importing the enum).
    return this.ws !== null && (this.ws.readyState as number) === 1;
  }

  private handle(msg: Record<string, unknown>) {
    if (msg["type"] === "STATE_UPDATE") {
      // Validate WS state updates through the same schema as the HTTP path —
      // closes the gap where the primary (WS) path previously bypassed Zod.
      const parsed = NotebookStateSchema.safeParse(msg["payload"]);
      if (parsed.success) {
        this.state = parsed.data;
      } else {
        process.stderr.write(
          `[bridge] Rejected invalid STATE_UPDATE: ${JSON.stringify(parsed.error.flatten())}\n`
        );
      }
      return;
    }
    if (msg["type"] === "COMMAND_RESULT") {
      const id = msg["id"] as string | undefined;
      if (!id) return;
      const p = this.pending.get(id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(id);
      // Narrow Record<string,unknown> → CommandResult at the boundary
      p.resolve({
        ok: Boolean(msg["ok"]),
        error: msg["error"] as string | undefined,
        answer: msg["answer"] as string | undefined,
        content: msg["content"] as string | undefined,
      });
    }
  }

  /**
   * Send a command to the Chrome extension and wait for the result.
   * Always resolves (never rejects) — callers check `res.ok`.
   */
  sendCommand(type: string, data?: unknown, timeoutMs = 12_000): Promise<CommandResult> {
    return new Promise((resolve) => {
      // Capture ws in a local const so TypeScript can narrow out null for the
      // send() call below (isConnected() alone doesn't satisfy the type-checker).
      const ws = this.ws;
      if (!ws || !this.isConnected()) {
        return resolve({ ok: false, error: "Chrome extension is not connected." });
      }

      const id = `cmd_${++this.counter}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: "Command timed out." });
      }, timeoutMs);

      this.pending.set(id, { resolve, timer });
      ws.send(JSON.stringify({ type, id, data }));
    });
  }
}
