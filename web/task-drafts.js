import {newUUID, storageReceiptTimeout} from './actions.js';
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
export const newCapturePath = () => `Notes/note-${newUUID()}.md`;

function matchesCapture(draft, text) {
  const title = draft['capture-title'], body = draft['capture-body'];
  return typeof title === 'string' && typeof body === 'string' && captureMarkdown(title, body).text === text;
}

// The private draft may contain input typed after a pending submission. Keep
// both snapshots on one key until the exact submitted Markdown is on disk.
export async function recoverCaptureDraft(draft, readNote) {
  const {'capture-path': path, attempt, ...fields} = draft;
  if (typeof path !== 'string' || !safePath(path)) return draft;
  try {
    const {text} = await readNote(path);
    if (attempt && !sameCaptureDraft(draft, attempt)) {
      if (attempt['capture-path'] !== path || !matchesCapture(attempt, text)) return draft;
      return {...fields, 'capture-path': newCapturePath()};
    }
    if (matchesCapture(draft, text)) return null;
  } catch (error) {
    if (attempt && error.code === 'ENOENT') return {...fields, 'capture-path': path};
  }
  return draft;
}

export async function isSavedCapture(draft, readNote) {
  return await recoverCaptureDraft(draft, readNote) === null;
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

export function captureControls(draft = {}) {
  return [
    {id:'capture-path', hidden:true, value:draft['capture-path'] || newCapturePath()},
    {id:'capture-title', label:'标题', optional:true, help:'标题或正文至少填一项。', describedBy:'note-task-status', value:draft['capture-title']},
    {id:'capture-body', label:'正文', optional:true, multiline:true, describedBy:'note-task-status', value:draft['capture-body']}
  ];
}

export function captureValues(form, attempt) {
  const draft = Object.fromEntries(['capture-title', 'capture-body', 'capture-path'].map(id => [id, form.elements[id].value]));
  if (attempt && !sameCaptureDraft(draft, attempt)) draft.attempt = attempt;
  return draft;
}

export function sameCaptureDraft(draft, saved) {
  return draft && draft['capture-path'] === saved['capture-path']
    && draft['capture-title'] === saved['capture-title'] && draft['capture-body'] === saved['capture-body'];
}

// Retain the target through timeouts and retries. An existing file is a receipt
// only when its exact Markdown matches this submission in the same workspace.
export async function createCapture(draft, workspaceId, request, prepare) {
  const read = path => request('read', {workspaceId, path}, storageReceiptTimeout);
  if (draft.attempt) {
    const recovered = await recoverCaptureDraft(draft, read);
    if (!recovered) return captureMarkdown(draft['capture-title'], draft['capture-body']);
    if (recovered.attempt) throw Error('无法核对上次提交，请检查目标文件后重试。');
    draft = recovered;
  }
  const path = draft['capture-path'];
  if (!safePath(path)) throw Error('请使用有效的相对 Markdown 路径');
  // Store the resolved target before the write can outlive its WebView.
  prepare?.(draft);
  const markdown = captureMarkdown(draft['capture-title'], draft['capture-body']);
  try {
    await request('create', {workspaceId, path, text: markdown.text}, storageReceiptTimeout);
  } catch (error) {
    if (!await isSavedCapture(draft, read)) throw error;
  }
  return markdown;
}
