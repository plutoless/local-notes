import {noteFieldsView, taskFormView} from './assets/react-host.js';
import {storageReceiptTimeout} from './actions.js';
import {native} from './bridge.js';
import {escapeInComposition, feedback} from './presentation.js';
import {captureControls, captureValues, createCapture, newCapturePath, recoverCaptureDraft, sameCaptureDraft} from './task-drafts.js';

const saveLabel = '保存  ⌘↩';
const {form, status, submit, setSubmitLabel} = taskFormView(document.querySelector('main'), document.querySelector('footer'), {
  id: 'note-task-form', statusId: 'note-task-status', cancelId: 'hide-capture', cancel: hide,
  cancelLabel: '暂时收起', submitLabel: saveLabel
});
const fields = noteFieldsView(form);
const composing = escapeInComposition(document);
let session, saving, retryToken, opening = 0;

function report(message, failed = false, diagnostic = '') {
  feedback(status, message, diagnostic);
  status.hidden = !message;
  status.dataset.state = failed ? 'failed' : 'ready';
}

function persist() {
  if (!session?.edited) return true;
  const draft = captureValues(form, session.attempt);
  try {
    if (draft['capture-title'] || draft['capture-body']) {
      localStorage.setItem(session.key, JSON.stringify(draft));
    } else {
      localStorage.removeItem(session.key);
    }
    return true;
  } catch {
    report('本机草稿未能保存。请保留窗口并重试保存。', true);
    return false;
  }
}

function focusBody() {
  const body = form.elements['capture-body'];
  body?.focus();
  return document.activeElement === body;
}
window.focusCapture = focusBody;
window.releaseCapture = () => {
  if (saving || !persist()) return false;
  opening++;
  session = null;
  retryToken = null;
  fields.show([]);
  return true;
};

window.presentCapture = async token => {
  const request = ++opening;
  if (session) {
    session.token = token;
    return focusBody();
  }
  try {
    const {workspaceId} = await native('workspace', {}, storageReceiptTimeout);
    const key = 'capture-draft:' + workspaceId;
    const raw = localStorage.getItem(key);
    const stored = JSON.parse(raw);
    const draft = stored && await recoverCaptureDraft(stored, path =>
      native('read', {workspaceId, path}, storageReceiptTimeout));
    if (request !== opening) return;
    // Only retire the snapshot verified on disk. A later edit may already own this key.
    if (localStorage.getItem(key) !== raw) throw Error('Draft changed during recovery');
    if (stored && !draft) localStorage.removeItem(key);
    retryToken = null;
    setSubmitLabel(saveLabel);
    session = {key, workspaceId, token, attempt:draft?.attempt, edited:Boolean(draft && draft !== stored)};
    const controls = captureControls(draft || {});
    const placeholders = {'capture-title':'标题（可选）', 'capture-body':'记下想法…'};
    fields.show(controls.map(field => ({...field, help:undefined, optional:false, placeholder:placeholders[field.id]})));
    report(draft ? '已恢复本机草稿。' : '');
    return focusBody();
  } catch (error) {
    if (request !== opening) return;
    retryToken = token;
    setSubmitLabel('重新载入');
    report('无法读取工作区或本机草稿。请检查笔记目录后重新载入。', true, error.message);
    submit.focus();
    return true;
  }
};

fields.onInput(() => {
  if (!session) return;
  session.edited = true;
  if (persist()) report('已保留本机草稿');
});

function hide() {
  const token = session?.token ?? retryToken;
  if (token) return native('hideCapture', {token});
}

async function save() {
  if (saving) return;
  if (!session) {
    if (retryToken) await window.presentCapture(retryToken);
    return;
  }
  const owner = session;
  let submitted = captureValues(form, owner.attempt);
  if (!submitted['capture-title'].trim() && !submitted['capture-body'].trim()) {
    report('请填写标题或正文。', true);
    focusBody();
    return;
  }
  saving = true;
  submit.disabled = true;
  report('正在保存…');
  try {
    await createCapture(submitted, owner.workspaceId, native, snapshot => {
      if (snapshot !== submitted) {
        owner.edited = true;
        fields.set('capture-path', {value:snapshot['capture-path']});
      }
      submitted = snapshot;
      owner.attempt = snapshot;
      if (!persist()) throw Error('本机草稿未能保存。');
    });
    owner.attempt = null;
    // Input may have arrived after submission, including while a reply was
    // delayed. Keep it editable under a fresh target and leave the panel open.
    const newer = !sameCaptureDraft(captureValues(form), submitted);
    if (newer) {
      fields.set('capture-path', {value:newCapturePath()});
      if (persist()) report('已保存提交的版本。后续输入已保留为新草稿。');
    } else {
      try {
        const draft = JSON.parse(localStorage.getItem(owner.key));
        if (sameCaptureDraft(draft, submitted)) localStorage.removeItem(owner.key);
      } catch { /* The next opening verifies any remaining receipt against disk. */ }
      session = null;
      fields.show([]);
      report('');
    }
    await native('captureSaved', {token:owner.token, workspaceId:owner.workspaceId, path:submitted['capture-path'], dismiss:!newer});
  } catch (error) {
    report('保存未完成，请检查笔记目录后重试。', true, error.message);
  } finally {
    saving = false;
    submit.disabled = false;
  }
}
form.onsubmit = event => { event.preventDefault(); if (!composing(event)) save(); };
document.addEventListener('keydown', event => {
  if (composing(event)) return;
  if (event.key === 'Escape') { event.preventDefault(); hide(); }
  if (event.metaKey && event.key === 'Enter') {
    event.preventDefault();
    if (!event.repeat) save();
  }
});
