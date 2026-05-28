#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$SCRIPT_DIR/server"

echo "==> Installing server dependencies…"
cd "$SERVER_DIR"
npm install

echo "==> Building TypeScript…"
npm run build

echo ""
echo "✓  Build complete."
echo ""
echo "Next steps:"
echo ""
echo "  1. Start the bridge server:"
echo "       cd server && npm start"
echo ""
echo "  2. Add the MCP entry to Claude Code."
echo "     Run this once (edit the path if needed):"
echo ""
echo "       claude mcp add notebooklm -- node \"$SERVER_DIR/dist/index.js\""
echo ""
echo "  3. Load the Chrome extension:"
echo "       • Open chrome://extensions/"
echo "       • Enable 'Developer mode'"
echo "       • Click 'Load unpacked' → select the 'extension/' folder"
echo ""
echo "  4. Open NotebookLM (notebooklm.google.com) in Chrome."
echo "     The extension icon should show a green status after a few seconds."
echo ""
echo "  Available Claude Code tools after setup:"
echo "    get_notebook_info     list_sources         list_notes"
echo "    get_notebook_content  get_source_content   get_note_content"
echo "    create_note           ask_notebook         get_chat_history"
