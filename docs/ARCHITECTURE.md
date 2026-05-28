# Architecture

## Overview

The plugin is a two-component system. Because NotebookLM has no public API, a Chrome extension acts as a controlled proxy — it runs inside the user's authenticated browser session and can read and write the live NotebookLM DOM. A local Node.js server bridges that extension to Claude Code using the Model Context Protocol (MCP).

```
NotebookLM page                 Local machine
(Chrome tab)
                                ┌─────────────────────────────┐
┌────────────────────┐          │ server/dist/index.js        │
│                    │  WS msg  │                             │
│  content.js        │◄────────►│  NotebookBridge             │
│  (DOM access)      │          │  (in-memory state store)    │
│       ▲            │  HTTP    │                             │
│       │            │◄────────►│  Express :3000              │
│  background.js     │          │  ├ POST /notebook-state     │
│  (service worker)  │          │  ├ GET  /state              │
│                    │          │  └ GET  /health             │
└────────────────────┘          │                             │
                                │  MCP stdio transport        │
                                │  └─ 9 tools                 │
                                └──────────────┬──────────────┘
                                               │ stdin / stdout
                                               ▼
                                         Claude Code CLI
```

---

## Components

### 1. Chrome Extension (`extension/`)

Three files, each with a distinct role:

#### `content.js` — DOM layer
Injected into every `notebooklm.google.com` page at `document_idle`.

Responsibilities:
- **Extract state** — scrapes the notebook title, source list, note list, and recent chat messages from the live DOM using progressive selector strategies (specific Angular data attributes → Material component selectors → aria/role fallbacks → broad heading search).
- **Execute mutations** — on command from `background.js`, calls `createNote()` (clicks "Add note", fills the editor, saves) or `askQuestion()` (finds the chat textarea, sets its value, fires synthetic input events, clicks send).
- **Push state** — debounces DOM MutationObserver events (1.2 s) and sends state snapshots to `background.js` via `chrome.runtime.sendMessage`.

#### `background.js` — relay layer (service worker)
Responsibilities:
- Maintains a persistent WebSocket connection to `ws://localhost:3000/ws`.
- Forwards notebook state snapshots from `content.js` to the server.
- Falls back to `POST /notebook-state` (HTTP) when the WebSocket is not yet open.
- Dispatches server-initiated commands (`CREATE_NOTE`, `ASK_QUESTION`, `REFRESH_STATE`) to `content.js` via `chrome.tabs.sendMessage`, then sends the result back to the server.
- Reconnects automatically every 5 seconds on WebSocket close.

#### `popup.html` + `popup.js` — status UI
A 300 px popup that:
- Probes `GET /health` to show a green / red connection dot.
- Reads `GET /state` to display the current notebook title, source count, note count, and chat message count.

---

### 2. Bridge Server (`server/`)

Written in TypeScript, compiled to `dist/`. Runs as a single Node process.

#### `bridge.ts` — `NotebookBridge` class
The shared state object that both the HTTP/WS layer and the MCP tool handlers read and write.

| Method | Purpose |
|---|---|
| `attach(ws)` | Stores the WebSocket, sets up message/close handlers |
| `updateState(state)` | Called by HTTP POST handler; updates in-memory notebook state |
| `getState()` | Returns the latest `NotebookState` (or `null` if no notebook open) |
| `isConnected()` | Returns true if a WebSocket from the extension is open |
| `sendCommand(type, data, timeout)` | Sends a command JSON frame over WebSocket, returns a `Promise<boolean>` that resolves when the extension replies with `COMMAND_RESULT` |

Commands time out after 12 seconds to avoid hanging MCP calls.

#### `index.ts` — main entry point
Spins up three things in the same process:

1. **Express HTTP server on port 3000**
   - `POST /notebook-state` — extension pushes state here (HTTP fallback)
   - `GET /state` — popup reads current state
   - `GET /health` — popup connection probe

2. **WebSocket server (same port)**
   - `ws://localhost:3000/ws` — persistent channel with the Chrome extension
   - Calls `bridge.attach(ws)` on each new connection

3. **MCP server over stdio**
   - `StdioServerTransport` from `@modelcontextprotocol/sdk`
   - Registers 7 tools (see Tool Reference below)
   - All `console.log` replaced with `process.stderr.write` so stdout stays clean for the MCP binary protocol

---

## Data flow

### State push (extension → server)

```
DOM change in NotebookLM
  → MutationObserver fires (debounced 1.2 s)
  → content.js#snapshot() scrapes page
  → chrome.runtime.sendMessage({ type: 'NOTEBOOK_STATE', payload })
  → background.js receives message
  → ws.send({ type: 'STATE_UPDATE', payload })   ← preferred
    OR  POST /notebook-state  body=payload        ← fallback
  → server: bridge.updateState(payload)
```

### Read tool (Claude → server)

```
User: "list_sources" in Claude Code
  → MCP tool handler calls bridge.getState()
  → returns JSON of sources array
  → Claude Code displays result
```

### Write tool (Claude → server → extension → DOM)

```
User: "create_note content='...' title='...'"
  → MCP tool handler calls bridge.sendCommand('CREATE_NOTE', { content, title })
  → server ws.send({ type: 'CREATE_NOTE', id, data })
  → background.js receives WS message
  → chrome.tabs.sendMessage(tab.id, { type: 'CREATE_NOTE', data })
  → content.js#createNote() clicks Add Note, fills editor, saves
  → content.js replies { ok: true }
  → background.js ws.send({ type: 'COMMAND_RESULT', id, ok: true })
  → bridge resolves Promise<CommandResult> ({ ok: true })
  → MCP tool returns "Note created successfully."
```

---

## Tool reference

| Tool | Read / Write | Needs extension connected? |
|---|---|---|
| `get_notebook_info` | Read | No (cached state) |
| `list_sources` | Read | No |
| `get_source_content` | Read | Yes |
| `list_notes` | Read | No |
| `get_note_content` | Read | Yes |
| `get_chat_history` | Read | No |
| `get_notebook_content` | Read (optional refresh) | Only if `refresh: true` |
| `create_note` | Write | Yes |
| `ask_notebook` | Write | Yes |

---

## Security considerations

- The bridge server binds explicitly to `127.0.0.1:3000` (not `0.0.0.0`) — it is unreachable from any network interface other than the local loopback, even on machines with multiple NICs or inside Docker.
- The Chrome extension's `host_permissions` are limited to `notebooklm.google.com` and `http://localhost:3000/*`.
- **Origin & CORS enforcement**: Both the Express CORS middleware and the WebSocket upgrade handler require the `Origin` header to be present and to start with a known extension scheme (`chrome-extension://`, `safari-web-extension://`, or `extension://`). Requests with a missing or non-extension origin are rejected — HTTP requests receive a CORS failure; WebSocket upgrade attempts receive `401 Unauthorized`. This prevents Cross-Site WebSocket Hijacking (CSWSH) from malicious local pages.
- **Input validation**: All state updates — both the HTTP `POST /notebook-state` fallback and the primary WebSocket `STATE_UPDATE` path — are validated against the same Zod schema (`NotebookStateSchema` in `bridge.ts`) before overwriting in-memory state. Unknown fields are stripped; array lengths and string lengths are bounded. HTTP malformed payloads receive `400 Bad Request`; WS malformed payloads are silently dropped with a stderr log.
- **Body and frame size limits**: The Express JSON parser accepts a maximum of **1 MB** per request. The WebSocket server enforces a **2 MB** maximum frame payload. Both limits prevent memory exhaustion from oversized messages.
- **Content size cap**: `get_source_content` and `get_note_content` truncate returned text at **50,000 characters** and append a truncation notice, preventing large PDFs or long notes from flooding the MCP response or Claude's context window.
- No credentials are stored; the extension re-uses the user's existing Google browser session.
- State is held only in memory for the lifetime of the server process.

---

## Selector resilience

NotebookLM is an Angular SPA and its CSS classes are generated at build time (e.g. `ng-*`, mangled identifiers). The content script uses a layered selector strategy:

1. `data-*` attributes (most stable — explicit semantic hooks)
2. Angular Material component selectors (`mat-list-item`, `mat-card`)
3. ARIA attributes (`role="listitem"`, `aria-label`)
4. Broad text-content fallbacks (find heading containing "Sources", collect children)

If Google updates the NotebookLM DOM structure, update the selector arrays at the top of each extraction method in `content.js`. No other file needs to change.

---

## Dependency map

```
server/
├── @modelcontextprotocol/sdk   MCP protocol (tools, stdio transport)
├── express                     HTTP server for extension ↔ server REST
├── ws                          WebSocket server
├── cors                        CORS headers for extension origin
└── zod                         Tool parameter schema validation + POST /notebook-state body validation

extension/                      (no build step — vanilla JS)
└── Chrome Extension APIs       chrome.runtime, chrome.tabs, WebSocket
```
