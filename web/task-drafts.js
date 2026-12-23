import {newUUID, storageReceiptTimeout} from './actions.js';
import {markdownAttachments, safePath} from './core.js';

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
    const {text} = await readNote(path, attempt || draft);
    if (attempt && !sameCaptureDraft(draft, attempt)) {
      if (attempt['capture-path'] !== path || !matchesCapture(attempt, text)) return draft;
      // The previous save retired its removed links. Keep every newer
      // snapshot, plus previously published copies still used by this draft.
      if (fields['capture-files']) {
        const old = new Set(attempt['capture-files']?.split(','));
        const live = new Set(captureFiles(draft));
        const keep = fields['capture-files'].split(',').filter(file => !old.has(file) || live.has(file));
        if (keep.length) fields['capture-files'] = keep.join(',');
        else delete fields['capture-files'];
      }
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
    {id:'capture-files', hidden:true, value:draft['capture-files'] || ''},
    {id:'capture-title', label:'标题', optional:true, help:'标题或正文至少填一项。', describedBy:'note-task-status', value:draft['capture-title']},
    {id:'capture-body', label:'正文', optional:true, multiline:true, describedBy:'note-task-status', value:draft['capture-body']}
  ];
}

export function captureValues(form, attempt) {
  const draft = Object.fromEntries(['capture-title', 'capture-body', 'capture-path'].map(id => [id, form.elements[id].value]));
  const files = form.elements['capture-files']?.value;
  if (files) draft['capture-files'] = files;
  if (attempt && !sameCaptureDraft(draft, attempt)) draft.attempt = attempt;
  return draft;
}

export function sameCaptureDraft(draft, saved) {
  return draft && draft['capture-path'] === saved['capture-path']
    && draft['capture-title'] === saved['capture-title'] && draft['capture-body'] === saved['capture-body'];
}

// Keep deleted links out of publication. Retain their private copies until
// the draft ends so Undo, failed writes and interrupted replies remain safe.
function captureFiles(draft) {
  if (!draft['capture-files']) return;
  const links = markdownAttachments(draft['capture-body'], draft['capture-path']);
  const referenced = new Set(links.map(link => link.file));
  return draft['capture-files'].split(',').filter(file => referenced.has(file));
}

export function captureReader(workspaceId, request) {
  return async (path, draft) => {
    const result = await request('read', {workspaceId, path}, storageReceiptTimeout);
    const files = captureFiles(draft);
    if (files?.length && matchesCapture(draft, result.text)) {
      await request('captureVerify', {workspaceId, path, files, text:result.text}, storageReceiptTimeout);
    }
    return result;
  };
}

export function discardCaptureFiles(draft, workspaceId, request) {
  if (!draft?.['capture-files']) return;
  return request('captureDiscard', {workspaceId, path:draft['capture-path']}, storageReceiptTimeout);
}

// Copy before changing ownership. The old key and its bytes remain usable
// until the replacement draft has been persisted, including across relaunch.
async function transferCapture(previous, next, workspaceId, request, persist) {
  const path = previous['capture-path'], target = next['capture-path'];
  if (!previous['capture-files'] || path === target) return persist(next);
  const files = next['capture-files']?.split(',') || [];
  const published = captureFiles(previous.attempt) || [];
  if (files.length) await request('captureCarry', {workspaceId, path, target, files, published}, storageReceiptTimeout);
  try {
    persist(next);
  } catch (error) {
    await discardCaptureFiles(next, workspaceId, request)?.catch(() => {});
    throw error;
  }
  await discardCaptureFiles(previous, workspaceId, request);
}

// Retain the target through timeouts and retries. An existing file is a receipt
// only when its exact Markdown matches this submission in the same workspace.
export async function createCapture(draft, workspaceId, request, prepare, uncertain) {
  const read = captureReader(workspaceId, request);
  const previous = draft;
  if (draft.attempt) {
    const recovered = await recoverCaptureDraft(draft, read);
    if (!recovered) return captureMarkdown(draft['capture-title'], draft['capture-body']);
    if (recovered.attempt) throw Error('无法核对上次提交，请检查目标文件后重试。');
    draft = recovered;
  }
  const path = draft['capture-path'];
  if (!safePath(path)) throw Error('请使用有效的相对 Markdown 路径');
  // Store the resolved target before the write can outlive its WebView.
  await transferCapture(previous, draft, workspaceId, request, snapshot => prepare?.(snapshot));
  const markdown = captureMarkdown(draft['capture-title'], draft['capture-body']);
  try {
    const files = captureFiles(draft);
    await request(files ? 'captureCreate' : 'create', {workspaceId, path, text: markdown.text, files}, storageReceiptTimeout);
  } catch (error) {
    let receipt;
    try { receipt = await read(path, draft); }
    catch (readError) {
      if (readError.code !== 'ENOENT') uncertain?.(draft);
      throw error;
    }
    if (receipt.text !== markdown.text) throw error;
  }
  return markdown;
}

// Keep the original key and payload readable by existing installations. A
// separate namespace avoids collisions with Initiative working-note drafts.
export function captureDraftKey(workspaceId, temporary = false) {
  return (temporary ? 'temporary-capture-draft:' : 'capture-draft:') + workspaceId;
}

export function startTemporaryCapture(workspaceId, original) {
  const key = captureDraftKey(workspaceId, true);
  if (!sameCaptureDraft(JSON.parse(localStorage.getItem(captureDraftKey(workspaceId))), original)
    || JSON.parse(localStorage.getItem(key))) throw Error('草稿已变更，请重新打开。');
  // Reserve even an empty interruption. Hiding before the first character
  // must not direct the next input to the original.
  const draft = {'capture-title':'', 'capture-body':'', 'capture-path':newCapturePath()};
  localStorage.setItem(key, JSON.stringify(draft));
  return {key, temporary:true, draft};
}

export async function resumeCapture(workspaceId, readNote, owns, request) {
  for (const temporary of [true, false]) {
    const key = captureDraftKey(workspaceId, temporary);
    const raw = localStorage.getItem(key);
    const stored = JSON.parse(raw);
    if (!stored && temporary) continue;
    const draft = stored && await recoverCaptureDraft(stored, readNote);
    if (!owns()) return;
    if (localStorage.getItem(key) !== raw || (!temporary && JSON.parse(localStorage.getItem(captureDraftKey(workspaceId, true))))) {
      throw Error('草稿已变更，请重新打开。');
    }
    if (stored && !draft) {
      // Retire only a verified receipt. A stale B must not mask unfinished A.
      try { localStorage.removeItem(key); }
      catch { localStorage.setItem(key, 'null'); }
      if (temporary) continue;
    }
    if (draft && draft !== stored) {
      await transferCapture(stored, draft, workspaceId, request, snapshot => {
        if (!owns() || localStorage.getItem(key) !== raw) throw Error('草稿已变更，请重新打开。');
        localStorage.setItem(key, JSON.stringify(snapshot));
      });
    }
    return {key, temporary, draft};
  }
}
