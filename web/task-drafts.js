import {safePath} from './core.js';

// Migrate the old single workspace draft without deleting any other task's draft.
export function recoverTaskDraft(kind, workspaceId) {
  const prefix = `${kind}-draft:${workspaceId}`;
  const read = key => { try { const value = JSON.parse(localStorage.getItem(key)); return value?.fields ? value : null; } catch { return null; } };
  const legacy = read(prefix);
  if (legacy) {
    const key = `${prefix}:${legacy.previous?.entityId || 'new'}`;
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(legacy));
    // If another uncommitted draft already owns the canonical key, retain the
    // legacy candidate under its original identity for explicit recovery.
    if (localStorage.getItem(key) === JSON.stringify(legacy)) localStorage.removeItem(prefix);
    else return {key: prefix, value: legacy};
  }
  for (const key of Object.keys(localStorage).filter(key => key.startsWith(prefix + ':')).sort()) {
    const value = read(key); if (value) return {key, value};
  }
  return null;
}

export function captureMarkdown(title, body) {
  const heading = `# ${title.trim() || '无标题'}`;
  return {heading, text: `${heading}\n\n${body}`};
}
export async function isSavedCapture(draft, readNote) {
  const {'capture-path': path, 'capture-title': title, 'capture-body': body} = draft;
  if (typeof path !== 'string' || !safePath(path) || typeof title !== 'string' || typeof body !== 'string') return false;
  try {
    const existing = await readNote(path);
    return existing.text === captureMarkdown(title, body).text;
  } catch { return false; }
}

export async function recoverTopicCreationDraft(draft, isCommitted) {
  // Older drafts stored the committed record only as a pending repair.
  if (draft?.retry) return {...draft, attempt: draft.attempt ?? draft.retry};
  if (!draft?.attempt || typeof draft.name !== 'string') return draft;
  try {
    if (await isCommitted(draft.attempt)) return draft.name.trim() === draft.attempt.description ? null : {name: draft.name};
  } catch { /* Keep an uncertain attempt available for retry. */ }
  return draft;
}
