const SERVER = 'http://localhost:3000';

async function init() {
  const srvDot   = document.getElementById('srv-dot');
  const srvLabel = document.getElementById('srv-label');
  const nbCard   = document.getElementById('notebook-card');
  const nbTitle  = document.getElementById('nb-title');
  const srcCount = document.getElementById('src-count');
  const noteCount= document.getElementById('note-count');
  const chatCount= document.getElementById('chat-count');

  const serverOk = await fetch(`${SERVER}/health`, { signal: AbortSignal.timeout(2000) })
    .then(r => r.ok)
    .catch(() => false);

  if (serverOk) {
    srvDot.className = 'dot ok';
    srvLabel.textContent = 'Bridge server running';
  } else {
    srvDot.className = 'dot err';
    srvLabel.textContent = 'Bridge server not running';
  }

  const state = await fetch(`${SERVER}/state`, { signal: AbortSignal.timeout(2000) })
    .then(r => r.json())
    .catch(() => null);

  if (state?.notebook) {
    nbTitle.textContent  = state.notebook.title ?? 'Untitled notebook';
    srcCount.textContent = state.sources?.length  ?? 0;
    noteCount.textContent= state.notes?.length    ?? 0;
    chatCount.textContent= state.chatHistory?.length ?? 0;
    nbCard.style.display = 'block';
  }
}

init();
