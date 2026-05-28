/**
 * Service worker — bridges the content script with the local MCP server.
 *
 * Communication model:
 *   content.js  ──runtime.sendMessage──>  background.js  ──WebSocket──>  MCP server (localhost:3000)
 *   MCP server  ──WebSocket command──>  background.js  ──tabs.sendMessage──>  content.js
 */

const SERVER_WS  = 'ws://localhost:3000/ws';
const SERVER_HTTP = 'http://localhost:3000';

let ws = null;
let latestState = null;

// ── WebSocket connection to MCP bridge server ────────────────────────────────

function connect() {
  ws = new WebSocket(SERVER_WS);

  ws.addEventListener('open', () => {
    console.log('[bridge] WS connected');
    if (latestState) send({ type: 'STATE_UPDATE', payload: latestState });
  });

  ws.addEventListener('message', ({ data }) => {
    try { dispatch(JSON.parse(data)); } catch {}
  });

  ws.addEventListener('close', () => {
    console.log('[bridge] WS closed — retrying in 5s');
    setTimeout(connect, 5000);
  });

  ws.addEventListener('error', () => ws.close());
}

connect();

// ── Dispatch server → extension commands ─────────────────────────────────────

async function dispatch(msg) {
  const tabs = await chrome.tabs.query({ url: 'https://notebooklm.google.com/*' });
  const tab = tabs[0];

  const reply = (res) =>
    send({ type: 'COMMAND_RESULT', id: msg.id, ...res });

  if (!tab) return reply({ ok: false, error: 'No NotebookLM tab is open' });

  switch (msg.type) {
    case 'CREATE_NOTE':
    case 'ASK_QUESTION':
    case 'REFRESH_STATE':
    case 'GET_SOURCE_CONTENT':
    case 'GET_NOTE_CONTENT': {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: msg.type,
        data: msg.data,
      }).catch(e => ({ ok: false, error: e.message }));
      reply(res ?? { ok: false, error: 'Empty response' });
      break;
    }
    default:
      break;
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function send(payload) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

// ── Receive state from content script ────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== 'NOTEBOOK_STATE') return;
  latestState = msg.payload;

  if (ws?.readyState === WebSocket.OPEN) {
    send({ type: 'STATE_UPDATE', payload: latestState });
  } else {
    // HTTP fallback so the server has data even if WS isn't up yet
    fetch(`${SERVER_HTTP}/notebook-state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(latestState),
    }).catch(() => {});
  }
});
