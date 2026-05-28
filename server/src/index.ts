/**
 * NotebookLM ↔ Claude MCP Bridge Server
 *
 * Runs two listeners:
 *   • stdio  — MCP protocol for Claude Code
 *   • :3000  — HTTP + WebSocket for the Chrome extension
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import express from "express";
import cors from "cors";
import http from "http";
import { WebSocketServer } from "ws";
import { NotebookBridge, NotebookStateSchema } from "./bridge.js";
// Schema lives in bridge.ts — single source of truth used by both HTTP and WS paths.

// ── Shared state bridge ───────────────────────────────────────────────────────

const bridge = new NotebookBridge();

// ── HTTP + WebSocket server (for Chrome extension) ───────────────────────────

const ALLOWED_SCHEMES = [
  "chrome-extension://",
  "safari-web-extension://",
  "extension://"
];

const app = express();

// C1 fix: require Origin to be present AND match an extension scheme.
// Removing the `!origin` bypass that previously allowed any curl/script call
// with no Origin header to reach the HTTP endpoints.
app.use(
  cors({
    origin: (origin, callback) => {
      if (origin && ALLOWED_SCHEMES.some(scheme => origin.startsWith(scheme))) {
        callback(null, true);
      } else {
        callback(new Error(`CORS policy violation: Unauthorized or missing origin (${origin ?? "none"})`));
      }
    },
  })
);

// M1 fix: explicit 1 MB body cap — prevents memory exhaustion from oversized payloads.
app.use(express.json({ limit: "1mb" }));

// Extension pushes state via HTTP POST (fallback when WS isn't ready)
app.post("/notebook-state", (req, res) => {
  // C2 fix: validate body against schema before trusting it.
  const parsed = NotebookStateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  bridge.updateState(parsed.data);
  res.json({ ok: true });
});

// Popup reads current state
app.get("/state", (_req, res) => {
  const s = bridge.getState();
  res.json(s ?? {});
});

// Health probe used by popup.js
app.get("/health", (_req, res) => {
  res.json({ ok: true, extensionConnected: bridge.isConnected() });
});

const httpServer = http.createServer(app);

// M2 fix: cap incoming WS frame size at 2 MB to prevent memory exhaustion
// from large source/note content responses sent by the extension.
const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

wss.on("connection", (ws) => {
  log("Extension connected via WebSocket");
  bridge.attach(ws);
});

httpServer.on("upgrade", (request, socket, head) => {
  const origin = request.headers.origin;
  if (!origin || !ALLOWED_SCHEMES.some(scheme => origin.startsWith(scheme))) {
    log(`WS Upgrade rejected: Unauthorized origin (${origin || "none"})`);
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request);
  });
});

httpServer.listen(3000, "127.0.0.1", () => log("HTTP + WS bridge listening on :3000 (localhost only)"));

// ── MCP Server ────────────────────────────────────────────────────────────────

const mcp = new McpServer({
  name: "notebooklm-claude",
  version: "1.0.0",
});

// ── Tool: get_notebook_info ──────────────────────────────────────────────────

mcp.tool(
  "get_notebook_info",
  "Return metadata about the NotebookLM notebook currently open in Chrome.",
  {},
  async () => {
    const s = bridge.getState();
    if (!s) return noNotebook();
    return text(JSON.stringify(s.notebook, null, 2));
  }
);

// ── Tool: list_sources ───────────────────────────────────────────────────────

mcp.tool(
  "list_sources",
  "List all sources (PDFs, URLs, text) in the current NotebookLM notebook.",
  {},
  async () => {
    const s = bridge.getState();
    if (!s) return noNotebook();
    if (!s.sources.length) return text("No sources found in this notebook.");
    return text(JSON.stringify(s.sources, null, 2));
  }
);

// ── Tool: list_notes ─────────────────────────────────────────────────────────

mcp.tool(
  "list_notes",
  "List all saved notes in the current NotebookLM notebook.",
  {},
  async () => {
    const s = bridge.getState();
    if (!s) return noNotebook();
    if (!s.notes.length) return text("No notes found in this notebook.");
    return text(JSON.stringify(s.notes, null, 2));
  }
);

// ── Tool: get_chat_history ───────────────────────────────────────────────────

mcp.tool(
  "get_chat_history",
  "Return the last 10 messages from the NotebookLM chat panel.",
  {},
  async () => {
    const s = bridge.getState();
    if (!s) return noNotebook();
    if (!s.chatHistory.length) return text("No chat messages found.");
    return text(JSON.stringify(s.chatHistory, null, 2));
  }
);

// ── Tool: get_notebook_content ───────────────────────────────────────────────

mcp.tool(
  "get_notebook_content",
  "Return a full snapshot of the notebook: metadata, sources, notes, and recent chat.",
  {
    refresh: z
      .boolean()
      .optional()
      .describe("If true, ask the extension to re-scrape before returning (default false)"),
  },
  async ({ refresh }) => {
    if (refresh) {
      await bridge.sendCommand("REFRESH_STATE");
      await sleep(2000);
    }
    const s = bridge.getState();
    if (!s) return noNotebook();
    return text(JSON.stringify(s, null, 2));
  }
);

// ── Tool: create_note ────────────────────────────────────────────────────────

mcp.tool(
  "create_note",
  "Create a new note in the NotebookLM notebook currently open in Chrome.",
  {
    content: z.string().max(100_000).describe("Markdown content of the note"),
    title: z.string().max(512).optional().describe("Optional title (rendered as H1)"),
  },
  async ({ content, title }) => {
    if (!bridge.isConnected()) return extensionNotConnected();
    const res = await bridge.sendCommand("CREATE_NOTE", { content, title });
    return text(
      res && res.ok
        ? "Note created successfully."
        : `Could not create note — ${res?.error || "check that NotebookLM is open and the extension is active."}`
    );
  }
);

// ── Tool: ask_notebook ───────────────────────────────────────────────────────

mcp.tool(
  "ask_notebook",
  "Type a question into the NotebookLM chat and wait to receive the final answer directly.",
  {
    question: z.string().max(2_000).describe("The question to ask NotebookLM"),
  },
  async ({ question }) => {
    if (!bridge.isConnected()) return extensionNotConnected();
    // H3 fix: content.js askQuestion() can run up to ~53 s (20 s bubble wait +
    // 33 s stability loop after the fix in content.js). Use 90 s here to give
    // ample headroom without letting Claude hang indefinitely.
    const res = await bridge.sendCommand("ASK_QUESTION", { question }, 90_000);
    if (res && res.ok && typeof res.answer === "string") {
      return text(`Answer from NotebookLM:\n\n${res.answer}`);
    }
    return text(
      res && res.error
        ? `Could not get answer: ${res.error}`
        : "Could not submit question — check that NotebookLM is open and the extension is active."
    );
  }
);

// ── Tool: get_source_content ────────────────────────────────────────────────

mcp.tool(
  "get_source_content",
  "Retrieve the full text content of a specific source by its ID or index.",
  {
    sourceId: z.string().max(256).describe("The ID or index of the source"),
  },
  async ({ sourceId }) => {
    if (!bridge.isConnected()) return extensionNotConnected();
    const res = await bridge.sendCommand("GET_SOURCE_CONTENT", { sourceId });
    if (res && res.ok && typeof res.content === "string") {
      return text(res.content);
    }
    return text(res && res.error ? `Failed to get source content: ${res.error}` : "Failed to get source content.");
  }
);

// ── Tool: get_note_content ──────────────────────────────────────────────────

mcp.tool(
  "get_note_content",
  "Retrieve the full text content of a specific note by its ID or index.",
  {
    noteId: z.string().max(256).describe("The ID or index of the note"),
  },
  async ({ noteId }) => {
    if (!bridge.isConnected()) return extensionNotConnected();
    const res = await bridge.sendCommand("GET_NOTE_CONTENT", { noteId });
    if (res && res.ok && typeof res.content === "string") {
      return text(res.content);
    }
    return text(res && res.error ? `Failed to get note content: ${res.error}` : "Failed to get note content.");
  }
);

// ── Helpers ───────────────────────────────────────────────────────────────────

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

function noNotebook() {
  return text(
    "No notebook data available.\n" +
    "Make sure: (1) the Chrome extension is installed, (2) NotebookLM is open, (3) this server is running."
  );
}

function extensionNotConnected() {
  return text(
    "Chrome extension is not connected.\n" +
    "Open NotebookLM in Chrome — the extension will auto-connect within a few seconds."
  );
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function log(msg: string) {
  // Use stderr so stdout stays clean for MCP stdio protocol
  process.stderr.write(`[notebooklm-bridge] ${msg}\n`);
}

// ── Start MCP over stdio ──────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await mcp.connect(transport);
log("MCP server ready (stdio)");
