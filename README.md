# NotebookLM ↔ Claude Bridge

Connect Google NotebookLM to Claude Code via the Model Context Protocol (MCP). Read sources, list notes, ask questions, and create notes in NotebookLM — all from Claude.

---

## Why this exists

NotebookLM has no public API. This plugin bridges the gap using a Chrome extension that runs inside your live Google session and a local MCP server that exposes notebook data to Claude Code as structured tools.

---

## What you can do

| Claude Code tool | What happens in NotebookLM |
|---|---|
| `get_notebook_info` | Returns the open notebook's title, ID, and URL |
| `list_sources` | Lists every uploaded source (PDF, URL, type) |
| `get_source_content` | Opens the source panel and returns the text content (capped at 50 k chars) |
| `list_notes` | Lists saved notes with title + 300-char preview |
| `get_note_content` | Opens the note card and returns the full note text (capped at 50 k chars) |
| `get_chat_history` | Returns the last 10 chat messages |
| `get_notebook_content` | Full snapshot: sources + notes + chat |
| `create_note` | Writes a new markdown note into the notebook |
| `ask_notebook` | Submits a question, waits for the response, and returns the final answer |

---

## Architecture overview

```
┌─────────────────────────────────────────────────────────────┐
│ Chrome (notebooklm.google.com)                              │
│                                                             │
│  content.js ──► Scrapes DOM, executes mutations             │
│       │                                                     │
│  background.js ──► Relays over WebSocket / HTTP             │
└───────────────────────┬─────────────────────────────────────┘
                        │ ws://localhost:3000/ws
                        ▼
┌─────────────────────────────────────────────────────────────┐
│ server/  (Node.js + TypeScript)                             │
│                                                             │
│  HTTP :3000 ── /notebook-state  (extension push)           │
│               /state            (popup read)               │
│               /health           (status probe)             │
│                                                             │
│  MCP stdio ── 9 tools exposed to Claude Code               │
└───────────────────────┬─────────────────────────────────────┘
                        │ stdio (MCP protocol)
                        ▼
                  Claude Code CLI
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for full detail.

---

## Quick start

```bash
# 1. Build the server
./setup.sh

# 2. Start the bridge
cd server && npm start

# 3. Register with Claude Code (run once)
claude mcp add notebooklm -- node /path/to/server/dist/index.js

# 4. Load the extension
#    chrome://extensions → Developer mode → Load unpacked → extension/

# 5. Open NotebookLM in Chrome
#    The popup icon turns green when connected.
```

See [docs/INSTALL.md](docs/INSTALL.md) for the full step-by-step guide.

---

## Project layout

```
notebooklm-claude-plugin/
├── extension/              Chrome Manifest V3 extension
│   ├── manifest.json
│   ├── content.js          DOM scraper + mutation executor
│   ├── background.js       Service worker / WebSocket relay
│   ├── popup.html          Status popup
│   └── popup.js
├── server/                 Local MCP + bridge server
│   ├── src/
│   │   ├── index.ts        MCP tools + HTTP/WS server
│   │   └── bridge.ts       Extension ↔ server state store
│   ├── package.json
│   └── tsconfig.json
├── docs/
│   ├── ARCHITECTURE.md
│   └── INSTALL.md
├── claude-mcp-config.json  MCP config snippet for Claude Code
├── setup.sh                One-shot build + install script
└── README.md
```

---

## Requirements

- Node.js 20+
- Chrome, Microsoft Edge (Chromium), or Apple Safari — with developer/extension mode enabled
- Claude Code CLI
- A Google account with access to NotebookLM
