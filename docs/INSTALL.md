# Installation & Running Guide

## Prerequisites

| Requirement | Version | Check |
|---|---|---|
| Node.js | 20 or later | `node --version` |
| npm | 9 or later | `npm --version` |
| Claude Code CLI | any | `claude --version` |
| Google Chrome | any recent | — |
| Google account | with NotebookLM access | notebooklm.google.com |

---

## Step 1 — Build the server

From the project root:

```bash
chmod +x setup.sh
./setup.sh
```

This runs `npm install` and `tsc` inside `server/`. Compiled output lands in `server/dist/`.

To build manually:

```bash
cd server
npm install
npm run build
```

---

## Step 2 — Start the bridge server

The server must be running whenever you want Claude to access NotebookLM.

```bash
cd server
npm start
```

Expected output on stderr:

```
[notebooklm-bridge] HTTP + WS bridge listening on :3000
[notebooklm-bridge] MCP server ready (stdio)
```

> The server occupies **port 3000**. If something else is already on that port, stop it first or edit the port in `server/src/index.ts` and `extension/background.js` (both reference `3000`), then rebuild.

Keep this terminal open — Claude Code communicates with the server over stdio.

---

## Step 3 — Register with Claude Code (run once)

Tell Claude Code about the MCP server. Run this once from any directory:

```bash
claude mcp add notebooklm -- node /path/to/notebooklm-claude-bridge/server/dist/index.js
```

Replace `/path/to/notebooklm-claude-bridge` with the absolute path where you cloned this repo.

**Alternative — manual config:**

Open `~/.claude/settings.json` (create it if missing) and add:

```json
{
  "mcpServers": {
    "notebooklm": {
      "command": "node",
      "args": ["/path/to/notebooklm-claude-bridge/server/dist/index.js"]
    }
  }
}
```

A ready-to-paste snippet is in [claude-mcp-config.json](../claude-mcp-config.json).

---

## Step 4 — Load the Extension in your browser

You can run the bridge in **Chrome**, **Microsoft Edge**, or **Apple Safari**.

### A. Google Chrome
1. Open Chrome and go to `chrome://extensions/`
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select the `extension/` folder inside this project.

### B. Microsoft Edge (Chromium)
1. Open Edge and go to `edge://extensions/`
2. Enable **Developer mode** (toggle in the bottom-left corner).
3. Click **Load unpacked**.
4. Select the `extension/` folder inside this project.

### C. Apple Safari (macOS)
To run in Safari, convert the standard WebExtension layout to a Safari App Extension:
1. Open Safari and go to **Safari Settings** (or **Preferences**) → **Advanced** tab.
2. Check the box to **Show features for web developers** (or **Show Develop menu**).
3. In a terminal, run Apple's extension converter to package the files:
   ```bash
   xcrun safari-web-extension-converter /path/to/notebooklm-claude-bridge/extension
   ```
4. Open the generated project in Xcode, select **Product** → **Run** to compile the extension.
5. Go to Safari's **Develop** menu and check **Allow Unsigned Extensions** (if running a self-signed build).
6. Open Safari's **Extensions** settings and enable the checkbox for **NotebookLM Claude Bridge**. Select **Always Allow on Every Website** or click **Always Allow on notebooklm.google.com** and **Always Allow on localhost**.

---

## Step 5 — Open NotebookLM

1. Go to [notebooklm.google.com](https://notebooklm.google.com) and sign in
2. Open any notebook

Within a few seconds the extension's content script will scrape the page and push state to the server. Click the ⚡ toolbar icon — you should see:

- **Green dot** — bridge server is running and connected
- Notebook title, source count, note count, message count

---

## Step 6 — Use the tools in Claude Code

Start a Claude Code session in any project:

```bash
claude
```

Try these to verify everything works:

```
> get_notebook_info
> list_sources
> get_source_content sourceId="0"
> list_notes
> get_note_content noteId="0"
> create_note content="Hello from Claude" title="Test Note"
> ask_notebook question="Summarise the main themes across all sources"
```

---

## Running in the background

If you want the bridge server to survive terminal sessions, use a process manager:

```bash
# macOS — launchd (runs at login)
# Or just use a persistent terminal multiplexer:
npm install -g pm2
pm2 start /path/to/notebooklm-claude-bridge/server/dist/index.js --name notebooklm-bridge
pm2 save
pm2 startup   # follow the printed instruction
```

---

## Updating after code changes

```bash
# Rebuild the server
cd server && npm run build

# Reload the extension (if content.js / background.js changed)
# chrome://extensions/ → click the refresh icon on the extension card
```

---

## Troubleshooting

### "No notebook data available" from Claude

1. Check the server is running (`cd server && npm start`).
2. Check the Chrome extension is loaded and enabled.
3. Make sure a NotebookLM notebook is open — the content script only runs on `notebooklm.google.com/notebook/*` URLs.
4. Click the ⚡ toolbar icon and check the status dot. Red = server not reachable.

### "Chrome extension is not connected"

This appears for write tools (`create_note`, `ask_notebook`) when the WebSocket channel is down.

- Refresh the NotebookLM tab — `background.js` reconnects on load.
- Check nothing is blocking `ws://localhost:3000`.

### Port 3000 already in use

```bash
lsof -i :3000          # find what's using it
kill -9 <PID>          # stop it
```

Or change the port: edit `httpServer.listen(3000, ...)` in `server/src/index.ts` and `const SERVER_WS = 'ws://localhost:3000/ws'` in `extension/background.js`, then rebuild.

### Extension shows "Bridge server not running" but server is running

The popup probes `http://localhost:3000/health`. If Chrome blocks the request:

- Open `chrome://flags/#block-insecure-private-network-requests` and disable it, or
- Use a self-signed TLS cert and switch the server to HTTPS/WSS.

### MCP tools not visible in Claude Code

Run:

```bash
claude mcp list
```

You should see `notebooklm` in the list. If not, re-run Step 3. If it's listed but tools don't appear, restart Claude Code.

### NotebookLM DOM changed (sources / notes not scraped)

Google periodically redeploys NotebookLM with new class names. Update the selector arrays in `extension/content.js`:

- `getSources()` → `SELECTORS` array
- `getNotes()` → `SELECTORS` array
- `getChatHistory()` → `SELECTORS` array

Use Chrome DevTools on the NotebookLM page to find the current element structure, then add the new selector at the top of the relevant array.

---

## Uninstalling

```bash
# Remove MCP entry
claude mcp remove notebooklm

# Remove the extension
# chrome://extensions/ → Remove

# Delete the project
rm -rf /path/to/notebooklm-claude-bridge
```
