import {bindMarkdownPaste, bindCaptureAttachments, captureBarView, noteFieldsView, taskFormView} from './assets/react-host.js';
import {storageReceiptTimeout} from './actions.js';
import {native} from './bridge.js';
import {escapeInComposition, feedback} from './presentation.js';
import {captureReader, discardCaptureFiles, captureControls, captureValues, createCapture, newCapturePath, resumeCapture, sameCaptureDraft, startTemporaryCapture} from './task-drafts.js';

const saveLabel = '保存  ⌘↩';
const {form, status, submit, setSubmitLabel} = taskFormView(document.querySelector('main'), document.querySelector('footer'), {
  id: 'note-task-form', statusId: 'note-task-status', cancelId: 'hide-capture', cancel: hide,
  cancelLabel: '暂时收起', submitLabel: saveLabel
});
const fields = noteFieldsView(form);
const composing = escapeInComposition(document);
bindMarkdownPaste(form, composing);
let session, staging, saving, retryToken, opening = 0;

const bar = captureBarView(document.querySelector('#capture-bar'), startTemporary, discardTemporary, () => {
  updateBar();
  focusBody();
});

function updateBar() {
  const empty = !form.elements['capture-title']?.value && !form.elements['capture-body']?.value;
  bar(Boolean(session?.temporary), Boolean(staging || saving || !session || (!session.temporary && empty)));
}

function report(message, failed = false, diagnostic = '') {
  feedback(status, message, diagnostic);
  status.hidden = !message;
  status.dataset.state = failed ? 'failed' : 'ready';
}

function persist() {
  if (!session?.edited) return true;
  const draft = captureValues(form, session.attempt);
  try {
    if (session.temporary || draft['capture-title'] || draft['capture-body']) {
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
function showCapture({key, temporary, draft}, workspaceId, token) {
  retryToken = null;
  setSubmitLabel(saveLabel);
  session = {key, temporary, workspaceId, token, attempt:draft?.attempt, edited:false};
  const controls = captureControls(draft || {});
  const placeholders = {'capture-title':'标题（可选）', 'capture-body':'记下想法…'};
  fields.show(controls.map(field => ({...field, help:undefined, optional:false, placeholder:placeholders[field.id]})));
  bindCaptureAttachments(form, fields, {
    workspaceId, request:(cmd, args) => native(cmd, args, storageReceiptTimeout), status:report,
    saving:() => saving, busy:value => { staging = value; submit.disabled = value; updateBar(); }
  });
  updateBar();
  report(draft && (draft['capture-body'] || draft['capture-title']) ? '已恢复本机草稿。' : '');
  return focusBody();
}

function startTemporary() {
  if (!session || session.temporary || staging || saving || !persist()) return;
  try {
    const next = startTemporaryCapture(session.workspaceId, captureValues(form));
    showCapture(next, session.workspaceId, session.token);
  } catch (error) {
    report('无法另记一条，原草稿仍保留。', true, error.message);
  }
}

function discardTemporary() {
  if (!session?.temporary || staging || saving) return;
  const {key, token} = session;
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    if (stored?.['capture-path'] !== form.elements['capture-path'].value) throw Error('草稿已变更。');
    localStorage.removeItem(key);
    discardCaptureFiles(captureValues(form), session.workspaceId, native)?.catch(() =>
      report('已放弃临时记录，但本机附件未能清理。', true));
  } catch (error) {
    report('未能放弃临时记录，请重试。', true, error.message);
    return;
  }
  session = null;
  fields.show([]);
  updateBar();
  window.presentCapture(token);
}

window.focusCapture = focusBody;
window.releaseCapture = () => {
  if (staging || saving || !persist()) return false;
  if (session && !session.temporary) {
    const draft = captureValues(form);
    if (!draft['capture-title'] && !draft['capture-body']) {
      discardCaptureFiles(draft, session.workspaceId, native)?.catch(() => report('本机附件未能清理。', true));
    }
  }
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
    updateBar();
    return focusBody();
  }
  try {
    const {workspaceId} = await native('workspace', {}, storageReceiptTimeout);
    const current = await resumeCapture(workspaceId, captureReader(workspaceId, native), () => request === opening, native);
    if (request !== opening) return;
    return showCapture(current, workspaceId, token);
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
  updateBar();
  if (persist()) report('已保留本机草稿');
});

function hide() {
  const token = session?.token ?? retryToken;
  if (token) return native('hideCapture', {token});
}

async function save() {
  if (saving || staging) return;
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
  updateBar();
  report('正在保存…');
  try {
    await createCapture(submitted, owner.workspaceId, native, snapshot => {
      if (snapshot !== submitted) {
        // The transfer can still fail. Persist before switching the form's owner.
        const current = captureValues(form);
        current['capture-path'] = snapshot['capture-path'];
        if (snapshot['capture-files']) current['capture-files'] = snapshot['capture-files'];
        else delete current['capture-files'];
        if (!sameCaptureDraft(current, snapshot)) current.attempt = snapshot;
        localStorage.setItem(owner.key, JSON.stringify(current));
        owner.edited = true;
        fields.set('capture-path', {value:snapshot['capture-path']});
        fields.set('capture-files', {value:snapshot['capture-files'] || ''});
      }
      owner.attempt = snapshot;
      if (submitted === snapshot && !persist()) throw Error('本机草稿未能保存。');
      submitted = snapshot;
    });
    owner.attempt = null;
    // Input may have arrived after submission, including while a reply was
    // delayed. Keep it editable under a fresh target and leave the panel open.
    const newer = !sameCaptureDraft(captureValues(form), submitted);
    if (newer) {
      fields.set('capture-path', {value:newCapturePath()});
      fields.set('capture-files', {value:''});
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
    updateBar();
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
