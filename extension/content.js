/**
 * Content script — injected into notebooklm.google.com
 * Extracts notebook state and executes commands (create note, ask question).
 */

class NotebookLMExtractor {
  getNotebookId() {
    const match = window.location.pathname.match(/\/notebook\/([^/?#]+)/);
    return match ? match[1] : null;
  }

  getNotebookTitle() {
    // Angular title element or page <title>
    const candidates = [
      document.querySelector('[data-notebook-title]'),
      document.querySelector('.notebook-title'),
      document.querySelector('h1'),
    ];
    for (const el of candidates) {
      const t = el?.textContent?.trim();
      if (t) return t;
    }
    const match = document.title.match(/^(.+?)\s*[-|]\s*NotebookLM/);
    return match ? match[1].trim() : document.title;
  }

  getSources() {
    // NotebookLM uses Angular Material; source items live in a left panel.
    // We try progressively broader selectors so the extractor survives DOM changes.
    const SELECTORS = [
      '[data-source-id]',
      '[class*="source-item"]',
      '.sources-panel [role="listitem"]',
      '.sources-list mat-list-item',
    ];

    for (const sel of SELECTORS) {
      const items = [...document.querySelectorAll(sel)];
      if (items.length) {
        return items.map((el, i) => ({
          id: el.getAttribute('data-source-id') || String(i),
          title: (
            el.querySelector('[class*="title"]') ||
            el.querySelector('span') ||
            el
          ).textContent?.trim().slice(0, 120) ?? `Source ${i + 1}`,
          type: el.getAttribute('data-type') ?? 'unknown',
        }));
      }
    }

    // Broad fallback: find a "Sources" heading then collect siblings
    for (const heading of document.querySelectorAll('h2, h3, [role="heading"]')) {
      if (/source/i.test(heading.textContent ?? '')) {
        const panel = heading.closest('section, aside, [class*="panel"], [class*="list"]');
        if (!panel) continue;
        const items = [...panel.querySelectorAll('li, [role="listitem"], [class*="item"]')]
          .filter(el => el.textContent?.trim());
        if (items.length) {
          return items.map((el, i) => ({
            id: String(i),
            title: el.textContent?.trim().slice(0, 120) ?? `Source ${i + 1}`,
            type: 'unknown',
          }));
        }
      }
    }
    return [];
  }

  getNotes() {
    const SELECTORS = [
      '[data-note-id]',
      '[class*="note-card"]',
      '[class*="noteCard"]',
      '.notes-list [role="listitem"]',
    ];
    for (const sel of SELECTORS) {
      const items = [...document.querySelectorAll(sel)];
      if (items.length) {
        return items.map((el, i) => ({
          id: el.getAttribute('data-note-id') || String(i),
          title: (el.querySelector('[class*="title"], h3, h4') || el)
            .textContent?.trim().slice(0, 100) ?? `Note ${i + 1}`,
          preview: el.querySelector('[class*="preview"], [class*="content"], p')
            ?.textContent?.trim().slice(0, 300) ?? '',
        }));
      }
    }
    return [];
  }

  getChatHistory() {
    const SELECTORS = [
      '[class*="chat-message"]',
      '[class*="messageBubble"]',
      '[role="log"] [role="listitem"]',
    ];
    for (const sel of SELECTORS) {
      const items = [...document.querySelectorAll(sel)];
      if (items.length) {
        return items.slice(-10).map(el => ({
          role: /user/i.test(el.className) ? 'user' : 'assistant',
          content: el.textContent?.trim().slice(0, 500) ?? '',
        }));
      }
    }
    return [];
  }

  // ── Mutations ───────────────────────────────────────────────────────────────

  async createNote(title, content) {
    // Click "Add note" button
    const addBtn = document.querySelector(
      '[aria-label*="note" i]:not([disabled]), [class*="add-note"]:not([disabled])'
    );
    if (!addBtn) return false;

    addBtn.click();
    await delay(600);

    const editor = document.querySelector('[contenteditable="true"], textarea[class*="note"]');
    if (!editor) return false;

    editor.focus();
    const text = title ? `# ${title}\n\n${content}` : content;
    document.execCommand('insertText', false, text);
    await delay(300);

    const saveBtn = document.querySelector('[aria-label*="save" i], button[type="submit"]');
    saveBtn?.click();
    return true;
  }

  async askQuestion(question) {
    // Helper to scrape all active message elements
    const getMessageElements = () => {
      const SELECTORS = [
        '[class*="chat-message"]',
        '[class*="messageBubble"]',
        '[role="log"] [role="listitem"]',
      ];
      for (const sel of SELECTORS) {
        const items = [...document.querySelectorAll(sel)];
        if (items.length) return items;
      }
      return [];
    };

    const initialMessages = getMessageElements();
    const initialCount = initialMessages.length;

    const input = document.querySelector(
      'textarea[aria-label*="chat" i], textarea[placeholder*="question" i], textarea[placeholder*="ask" i]'
    );
    if (!input) return { ok: false, error: 'Could not find chat input field.' };

    input.focus();
    // React / Angular compatible value setting
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, 'value'
    )?.set;
    nativeSetter?.call(input, question);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await delay(300);

    const sendBtn = document.querySelector(
      'button[aria-label*="send" i], button[type="submit"], [class*="send"]'
    );
    if (sendBtn) {
      sendBtn.click();
    } else {
      // L1 fix: keyCode is deprecated — key: 'Enter' is sufficient in modern Chrome.
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }

    // H3 fix: total wait must fit inside the server-side 90 s timeout.
    // Budget: ~20 s for bubble to appear + ~33 s for generation = ~53 s max,
    // leaving a comfortable margin before the server gives up.

    // Wait for the new response bubble to appear
    let newMsgEl = null;
    let attempts = 0;
    const maxAttempts = 20; // 20 seconds max wait for bubble to appear

    while (attempts < maxAttempts) {
      const currentMessages = getMessageElements();
      if (currentMessages.length > initialCount) {
        newMsgEl = currentMessages[currentMessages.length - 1];
        break;
      }
      await delay(1000);
      attempts++;
    }

    if (!newMsgEl) {
      return { ok: false, error: 'Timed out waiting for response bubble to appear.' };
    }

    // Wait for the text to stop changing (meaning generation is complete)
    let lastText = '';
    let stableCount = 0;
    const maxStableChecks = 22; // ~33 seconds max generation time (22 × 1.5 s)
    
    for (let i = 0; i < maxStableChecks; i++) {
      await delay(1500);
      const currentText = newMsgEl.textContent?.trim() ?? '';
      
      // If the text is not empty and hasn't changed since the last check, we count it as stable
      if (currentText && currentText === lastText) {
        stableCount++;
        // If it remains stable for 2 consecutive checks, we assume it's finished
        if (stableCount >= 2) {
          break;
        }
      } else {
        stableCount = 0;
        lastText = currentText;
      }
    }

    const finalAnswer = newMsgEl.textContent?.trim() ?? '';
    if (finalAnswer) {
      return { ok: true, answer: finalAnswer };
    } else {
      return { ok: false, error: 'Failed to extract text from response bubble.' };
    }
  }

  async getSourceContent(sourceId) {
    const SELECTORS = [
      '[data-source-id]',
      '[class*="source-item"]',
      '.sources-panel [role="listitem"]',
      '.sources-list mat-list-item',
    ];
    let items = [];
    for (const sel of SELECTORS) {
      items = [...document.querySelectorAll(sel)];
      if (items.length) break;
    }

    let sourceEl = null;
    if (items.length) {
      // First try exact data-source-id matching
      sourceEl = items.find(el => el.getAttribute('data-source-id') === sourceId);
      // If not found, try matching by index
      if (!sourceEl && /^\d+$/.test(sourceId)) {
        sourceEl = items[Number(sourceId)];
      }
    }

    if (!sourceEl) {
      return { ok: false, error: `Could not find source with ID or index "${sourceId}".` };
    }

    // Click to open source viewer
    sourceEl.click();
    await delay(1200); // Wait for the viewer to render

    // Extract text from the source viewer/panel
    const viewerSelectors = [
      '.source-viewer',
      '.document-viewer',
      '[class*="source-viewer"]',
      '[class*="document-viewer"]',
      'aside [class*="content"]',
      '.drawer-content',
      'mat-drawer-content',
      '[role="document"]',
      '[class*="source-content"]',
      '.source-text',
    ];

    let sourceText = '';
    for (const sel of viewerSelectors) {
      const viewer = document.querySelector(sel);
      if (viewer) {
        sourceText = viewer.textContent?.trim() ?? '';
        if (sourceText.length > 100) break;
      }
    }

    // M4 fix: the old fallback used `aside` / `.sidebar` which could capture the
    // entire NotebookLM navigation panel (user info, source list, unrelated UI).
    // Narrow it to explicit document/dialog roles only.
    if (sourceText.length < 100) {
      const modal = document.querySelector('[role="dialog"], [role="document"]');
      if (modal) {
        sourceText = modal.textContent?.trim() ?? '';
      }
    }

    // Try to close the viewer to restore state
    const closeBtn = document.querySelector(
      '[aria-label*="close" i], [aria-label*="back" i], [class*="close"], button[class*="back"], [class*="close-button"]'
    );
    closeBtn?.click();
    await delay(300);

    if (sourceText.length > 50) {
      // M3 fix: cap returned content to avoid flooding the MCP response / Claude context.
      const MAX_CHARS = 50_000;
      const capped = sourceText.length > MAX_CHARS
        ? sourceText.slice(0, MAX_CHARS) + `\n\n[Content truncated — ${sourceText.length.toLocaleString()} chars total, showing first ${MAX_CHARS.toLocaleString()}]`
        : sourceText;
      return { ok: true, content: capped };
    } else {
      return { ok: false, error: 'Could not extract source text. Ensure the source contains text and opened correctly.' };
    }
  }

  async getNoteContent(noteId) {
    const SELECTORS = [
      '[data-note-id]',
      '[class*="note-card"]',
      '[class*="noteCard"]',
      '.notes-list [role="listitem"]',
    ];
    let items = [];
    for (const sel of SELECTORS) {
      items = [...document.querySelectorAll(sel)];
      if (items.length) break;
    }

    let noteEl = null;
    if (items.length) {
      // First try exact data-note-id matching
      noteEl = items.find(el => el.getAttribute('data-note-id') === noteId);
      // If not found, try matching by index
      if (!noteEl && /^\d+$/.test(noteId)) {
        noteEl = items[Number(noteId)];
      }
    }

    if (!noteEl) {
      return { ok: false, error: `Could not find note with ID or index "${noteId}".` };
    }

    // Click to open note editor
    noteEl.click();
    await delay(1000); // Wait for the note dialog/editor to render

    // Search for editor content
    const editorSelectors = [
      '[contenteditable="true"]',
      'textarea[class*="note"]',
      '.note-editor [contenteditable]',
      '[class*="note-editor"]',
      '[class*="editor"]',
      '.note-content',
    ];

    let noteText = '';
    for (const sel of editorSelectors) {
      const editor = document.querySelector(sel);
      if (editor) {
        noteText = editor.innerText || editor.value || editor.textContent || '';
        noteText = noteText.trim();
        if (noteText) break;
      }
    }

    // Fallback: standard dialog text
    if (!noteText) {
      const modal = document.querySelector('[role="dialog"], .modal, .dialog, [class*="dialog"]');
      if (modal) {
        noteText = modal.textContent?.trim() ?? '';
      }
    }

    // Close the editor/modal to restore workspace
    const closeBtn = document.querySelector(
      '[aria-label*="close" i], [aria-label*="done" i], button[type="submit"], [class*="close"], [class*="done-button"]'
    );
    closeBtn?.click();
    await delay(300);

    if (noteText) {
      // M3 fix: cap note content for the same reason as source content.
      const MAX_CHARS = 50_000;
      const capped = noteText.length > MAX_CHARS
        ? noteText.slice(0, MAX_CHARS) + `\n\n[Content truncated — ${noteText.length.toLocaleString()} chars total, showing first ${MAX_CHARS.toLocaleString()}]`
        : noteText;
      return { ok: true, content: capped };
    } else {
      return { ok: false, error: 'Could not extract note content.' };
    }
  }

  // ── State snapshot ──────────────────────────────────────────────────────────

  snapshot() {
    const id = this.getNotebookId();
    if (!id) return null;
    return {
      notebook: { id, title: this.getNotebookTitle(), url: location.href, capturedAt: new Date().toISOString() },
      sources: this.getSources(),
      notes: this.getNotes(),
      chatHistory: this.getChatHistory(),
    };
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const delay = ms => new Promise(r => setTimeout(r, ms));

// ── Runtime ──────────────────────────────────────────────────────────────────

const extractor = new NotebookLMExtractor();
let debounceTimer = null;

function pushState() {
  const state = extractor.snapshot();
  if (state) chrome.runtime.sendMessage({ type: 'NOTEBOOK_STATE', payload: state });
}

// Debounced DOM watcher
const observer = new MutationObserver(() => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(pushState, 1200);
});
observer.observe(document.body, { childList: true, subtree: true });

// Initial push after the SPA has rendered
setTimeout(pushState, 2500);

// Command dispatcher
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  switch (msg.type) {
    case 'CREATE_NOTE':
      extractor.createNote(msg.data.title, msg.data.content).then(ok => reply({ ok }));
      return true;
    case 'ASK_QUESTION':
      extractor.askQuestion(msg.data.question).then(res => reply(res));
      return true;
    case 'GET_SOURCE_CONTENT':
      extractor.getSourceContent(msg.data.sourceId).then(res => reply(res));
      return true;
    case 'GET_NOTE_CONTENT':
      extractor.getNoteContent(msg.data.noteId).then(res => reply(res));
      return true;
    case 'REFRESH_STATE':
      pushState();
      reply({ ok: true });
      return false;
    default:
      return false;
  }
});
