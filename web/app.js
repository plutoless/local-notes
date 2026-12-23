import {todaySidebar, todayReminder, bindMarkdownPaste, bindCaptureAttachments, bindNoteAttachments, readerView, noteReply, shellView, shellUpdate, fileConflictView, noteFieldsView, classificationView, noteInformationView, actionControl, mountDocument, taskFormView} from './assets/react-host.js';
import {ReadingHistory} from './reading-history.js';
import {SearchScreen} from './search-screen.js';
import {bindDirectoryLabel, requestTaskLeave, taskLeavePending, feedback, errorFeedback, bindModal, escapeInComposition, icon, drawer} from './presentation.js';
import {workspacePageLabels} from './presentation-labels.js';
import {OrganizeScreen} from './organize-screen.js';
import {SyncScreen} from './sync-screen.js';
import {WorkspaceFavorites} from './library.js';
import {homePlan} from './today-sidebar.js';
import {LibraryScreen, isMacDesktop} from './library-screen.js';
import {titleOf,safePath,resolveWikiTarget,escapeHTML as esc,renderMarkdown} from './core.js';
import {native} from './bridge.js';
import {captureReader, discardCaptureFiles, captureControls, captureValues, createCapture, resumeCapture, sameCaptureDraft, startTemporaryCapture} from './task-drafts.js';
import {InitiativeScreen} from './initiative-screen.js';
import {allRecords, captureNoteMove, moveReferences, fingerprint} from './initiatives.js';
import {FocusScreen} from './focus-screen.js';
import {ActionScreen} from './action-screen.js';
import {newUUID, storageReceiptTimeout} from './actions.js';
mountDocument(document.querySelector('#application-root'));
const $=s=>document.querySelector(s);
const noteConflict = $('#conflict');
const desktop = isMacDesktop();
document.documentElement.classList.toggle('mac-desktop', desktop);
let compactNotes = desktop;
if (desktop) {
  try { compactNotes = localStorage.getItem('desktop-layout') !== 'workspace'; } catch { /* Use the default layout. */ }
}
document.documentElement.classList.toggle('notes-only', compactNotes);
let rootKey='',legacyRoot='',currentWorkspace='',workspaceGeneration=0,pageGeneration=0,notes=[],current=null,base='',dirty=false,view=desktop?'recent':'focus',timer,saving=null,noteConflictPending=null,blocked=false,readMode=false,noteGeneration=0,noteLoadRequest=0,noteBaseline='',savedText='';
const favoritesFor = workspaceId => new WorkspaceFavorites(localStorage, workspaceId);
const sessionLinkRepairs = new Map();
const linkRepairKey = workspaceId => 'pending-note-move:' + workspaceId;
function clearRepairFallback(workspaceId) {
  sessionLinkRepairs.delete(workspaceId);
  try { sessionStorage.removeItem(linkRepairKey(workspaceId)); } catch { /* Tab storage is optional. */ }
}
function rememberLinkRepair(workspaceId, intent) {
  const key = linkRepairKey(workspaceId), value = JSON.stringify(intent);
  try { localStorage.setItem(key, value); }
  catch {
    const firstFailure = !sessionLinkRepairs.has(workspaceId);
    sessionLinkRepairs.set(workspaceId, intent);
    try { sessionStorage.setItem(key, value); }
    catch {
      if (firstFailure && !intent.links) {
        notice('旧版移动记录暂时只能保存在内存中。请在重新加载或关闭应用前释放空间，并在笔记信息中重试更新关联。', true);
      }
    }
    return;
  }
  clearRepairFallback(workspaceId);
}
function pendingLinkRepair(workspaceId) {
  const key = linkRepairKey(workspaceId);
  const durable = JSON.parse(localStorage.getItem(key));
  if (durable?.token) return durable;
  let intent = sessionLinkRepairs.get(workspaceId);
  if (!intent) {
    try { intent = JSON.parse(sessionStorage.getItem(key)); } catch { /* Tab storage is optional. */ }
  }
  // A legacy move can still be on disk if its token upgrade ran out of space.
  // Reuse only the marker for that same path-only move, never a captured owner.
  if (durable) {
    const upgraded = intent?.token && !intent.links && intent.from === durable.from && intent.to === durable.to;
    intent = {...durable, token: upgraded ? intent.token : newUUID()};
  }
  // Promote both in-memory and same-tab retries as soon as storage is writable.
  if (intent) rememberLinkRepair(workspaceId, intent);
  return intent;
}
const sourceGuardKey = (workspaceId, path) => 'unverified-note-move:' + workspaceId + ':' + path;
function sourceMoveToken(workspaceId, path) {
  const move = pendingLinkRepair(workspaceId);
  if (move?.from === path) return move.token;
  return localStorage.getItem(sourceGuardKey(workspaceId, path));
}
const editor = $('#editor');
const reader = readerView(editor);
const attachments = bindNoteAttachments($('#body'), {
  context: () => visibleNote() && currentWorkspace === rootKey ? {
    workspaceId:rootKey, path:current, key:JSON.stringify([rootKey, current, noteGeneration, workspaceGeneration, pageGeneration])
  } : null,
  request: (cmd, args) => native(cmd, args, 30000),
  status: (message, {retry, diagnostic} = {}) => reader.set({
    attachmentStatus: message ? {message, retry, diagnostic} : undefined
  }),
  notice: message => notice(message, true)
});
reader.on('retryAttachment', attachments.retry);
reader.attachment(async (cmd, file) => {
  const generation = noteGeneration;
  if (!visibleNote() || currentWorkspace !== rootKey) return;
  try { return await native(cmd, {file, workspaceId:currentWorkspace}, 30000); }
  catch (error) {
    if (cmd === 'attachmentRead') throw error;
    if (generation === noteGeneration) notice('无法打开附件，请检查文件是否完整。', true, error.message);
  }
});
const readerComposing = escapeInComposition(editor);
bindMarkdownPaste(editor, readerComposing);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented && !readerComposing(event) &&
      visibleNote() && !document.querySelector('dialog[open]') && reader.dismissDetails()) {
    event.preventDefault();
  }
});
function notice(message, userFacing = false, diagnostic = '') {
  const target = $('#notice');
  if (userFacing) feedback(target, message, diagnostic);
  else errorFeedback(target, message);
  target.hidden = false;
  const close = actionControl('关闭提示', () => target.hidden = true);
  target.append(close.host);
}
shellView($('#shell'), {navigate: next => navigate(next).catch(error => notice(error.message)), capture: () => openCapture(),
  search: () => globalSearch.open(), choose: () => chooseWorkspace(), icon}, desktop);
const releaseDirectoryLabel = bindDirectoryLabel(root => {
  shellUpdate({root});
  $('#notes-root').textContent = root === 'Sample' ? '样本笔记' : root.split('/').filter(Boolean).pop() || '本地笔记';
  $('#notes-root').title = root;
});
const options = $('#notes-options');
function closeOptions() {
  options.open = false;
  options.querySelector('summary').focus();
}
document.addEventListener('click', event => {
  if (options.open && !options.contains(event.target)) options.open = false;
});
options.addEventListener('keydown', event => {
  if (event.key === 'Escape' && options.open) { event.preventDefault(); closeOptions(); }
});
options.addEventListener('focusout', event => {
  if (event.relatedTarget && !options.contains(event.relatedTarget)) options.open = false;
});
$('#notes-choose').onclick = () => { closeOptions(); chooseWorkspace(); };
$('#notes-refresh').onclick = () => { closeOptions(); $('#library-refresh')?.click(); void sidebar.refresh(); };
$('#notes-select').onclick = () => { closeOptions(); $('#recent-select')?.click(); };
$('#notes-sync').onclick = () => {
  closeOptions();
  syncScreen.panel.addEventListener('close', () => options.querySelector('summary').focus(), {once:true});
  void syncScreen.refresh(true);
};
for (const link of options.querySelectorAll('[data-destination]')) {
  link.onclick = () => { closeOptions(); openTool(link.dataset.destination); };
}
// A visit to Today or a project must not overwrite the user's launch layout.
let compactReturn = null;
function openTool(page) {
  compactReturn = visibleNote() ? {workspace:workspaceGeneration, path:current, reading:readMode} : null;
  navigate(page).catch(error => notice(error.message));
}
$('#new-note').onclick = () => openCapture(null, $('#new-note')).catch(error => notice(error.message));
$('#show-workspace').onclick = () => { closeOptions(); changeLayout(false); };
$('#show-notes')?.addEventListener('click', () => changeLayout(true));
async function changeLayout(simple) {
  try {
    const origin = simple ? compactReturn : null;
    if (!await navigate('recent', simple ? 'notes' : 'workspace')) return;
    compactReturn = null;
    if (simple && origin?.workspace === workspaceGeneration) {
      if (await load(origin.path) && !noteConflict.open) {
        if (origin.reading && !dirty) setNoteMode(true);
        $(readMode ? '#mode' : '#body').focus({preventScroll:true});
      }
    } else $(simple ? '#search' : '#new').focus();
  } catch (error) { notice(error.message); }
}
document.addEventListener('keydown', event => {
  if (!compactNotes || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey ||
      !(event.metaKey || event.ctrlKey) || document.querySelector('dialog[open]')) return;
  const key = event.key.toLowerCase();
  if (key !== 'k' && !(key === 'n' && event.metaKey)) return;
  event.preventDefault();
  if (event.repeat) return;
  if (key === 'n') $('#new-note').click();
  else { $('#search').focus(); $('#search').select(); }
});
const globalSearch = new SearchScreen({
  capture: captureSearchInvocation,
  sameWorkspace: origin => origin.workspace === workspaceGeneration,
  owns: origin => origin.workspace === workspaceGeneration && origin.page === pageGeneration && origin.request === noteLoadRequest,
  open: openSearchSource, restore: restoreSearchInvocation,
  returnAvailable: available => { for (const control of document.querySelectorAll('.search-return')) control.hidden = !available; },
  error: notice
});
const search = $('#search');

const isLibraryView = page => ['recent', 'notes', 'favorites'].includes(page);
const libraryScreen = new LibraryScreen(openNote, notice, () => isLibraryView(view), workspaceId => view === 'favorites' ? [...favoritesFor(workspaceId).paths()] : undefined);
libraryScreen.topicOwner = () => choosingWorkspace ? null : `${workspaceGeneration}:${pageGeneration}:${noteLoadRequest}:${visibleNote() ? current : ''}`;
const actions = new ActionScreen(notice);
actions.owner = () => `${workspaceGeneration}:${pageGeneration}:${view}`;
const initiatives = new InitiativeScreen(actions, notice, path => openLinkedNote(path), openCapture,
  () => libraryScreen.library.sourceInventory(), () => flush());
libraryScreen.recentInitiatives = async () => {
  await prepareInitiatives();
  return initiatives.repository;
};
reader.initiative(
  opener => initiatives.edit(initiatives.previous, true, null, opener).catch(error => notice(error.message)),
  opener => initiatives.createAction(opener).catch(error => notice(error.message))
);
initiatives.onActionAvailability = initiativeActionDisabled => reader.set({initiativeActionDisabled});
actions.initiatives = initiatives;
actions.openLinkedNote = openLinkedNote;
const organize = new OrganizeScreen(async (path, opener) => {
  organize.captureCandidates();
  if (!await flush(false, false, true)) return;
  const origin = {view: 'organize', organization: {scroll: $('#organize-tools').scrollTop, candidate: opener.closest('[data-candidate]')?.dataset.candidate, label: opener.getAttribute('aria-label')}};
  const generation = workspaceGeneration, request = ++noteLoadRequest;
  let loaded;
  try { loaded = await note('read', {path}); } catch (error) { if (generation === workspaceGeneration) notice(error.message); return; }
  if (generation !== workspaceGeneration || request !== noteLoadRequest || view !== origin.view) return;
  organize.sourceDetour = true;
  try { if (await navigate('notes')) { if (generation !== workspaceGeneration) return; sourceOrigin = origin; await load(path, loaded); $('#mode').focus(); } }
  finally { organize.sourceDetour = false; }
}, sourceMoveToken);
const readingHistory = new ReadingHistory(localStorage);
let readingOwner = null;
const readingScrollSelectors = ['#reading', '#workspace-detail', 'main'];
const focus = new FocusScreen(actions, initiatives, navigate, notice);
focus.recentReading = () => readingHistory.list(rootKey);
focus.resumeReading = resumeReading;
focus.removeReading = path => readingHistory.remove(rootKey, path);
const syncScreen = new SyncScreen(() => [actions.repository, initiatives.repository, libraryScreen.library.topics, organize.repository], notice, async () => {
  if (view === 'organize') { if (organize.repository.ready) await organize.candidates(); }
  else await refresh();
});
const renderReminder = todayReminder($('#notes-today'), () => openTool('focus'));
const renderToday = todaySidebar($('#today-sidebar'),
  () => focus.showActions().catch(error => notice(error.message)),
  () => navigate('focus').catch(error => notice(error.message)),
  () => sidebar.refresh());
const sidebar = homePlan(async () => {
  if (!actions.repository.ready) await actions.openWorkspace(true);
  return actions.repository;
}, (plan, failed) => {
  renderReminder(compactNotes ? plan : null, failed);
  renderToday(compactNotes ? null : plan, failed);
});
function selectNavigation(next) {
  sidebar.release();
  if (next !== 'recent') compactNotes = false;
  document.documentElement.classList.toggle('notes-only', compactNotes);
  $('.app').classList.toggle('desktop-home', next === 'recent' && !compactNotes);
  libraryScreen.switchCollection(next);
  if (!isLibraryView(next)) libraryScreen.release();
  pageGeneration++;
  initiatives.setFocusReturn(null);
  if (next !== 'focus') focus.release();
  if (next !== 'actions') actions.release();
  if (next !== 'initiatives') initiatives.release();
  shellUpdate({page:next});
}
let actionOrigin = null;
let wikiHistory = [], wikiIntent = 0, readerSelection = null;
function readerBackLabel() {
  if (wikiHistory.length) return '上一篇笔记';
  if (view === 'initiatives') return workspacePageLabels.initiatives;
  if (!sourceOrigin && (view === 'recent' || view === 'notes') && libraryScreen.order === 'recent') return '最近笔记';
  return workspacePageLabels[sourceOrigin?.view || view];
}
async function navigate(next, layout) {
  if (!await flush(true)) return false;
  if (layout) {
    compactNotes = layout === 'notes';
    try { localStorage.setItem('desktop-layout', layout); }
    catch { notice('本次切换已生效，但未能记住界面偏好。', true); }
  }
  selectNavigation(next);
  $('.app').classList.remove('reading-continuation');
  const request = ++noteLoadRequest;
  wikiHistory = []; wikiIntent++;
  actions.returnToFocus = null;
  actionOrigin = null; $('#workspace-return-action').hidden = true;
  captureOrigin = null; sourceOrigin = null; reader.set({capture:false});
  if (view === 'organize' && next !== 'organize') await organize.organization.cancel();
  $('#organize-tools').hidden = next !== 'organize';
  if (next === 'initiatives') initiatives.detailKind = 'overview';
  $('.app').classList.toggle('workspace', next === 'initiatives'); $('#workspace-context').hidden = next !== 'initiatives';
  view = next; $('.app').classList.toggle('home', next === 'focus'); $('#index-state').textContent = '正在载入…'; $('#library-tools').hidden = !isLibraryView(next); focus.active = next === 'focus'; actions.active = next === 'actions'; initiatives.active = next === 'initiatives';
  hideInitiatives(); $('#action-editor').hidden = true; $('#action-tools').hidden = !actions.active; $('#search').hidden = focus.active; $('#search').setAttribute('aria-label', {recent:'搜索笔记', notes:'搜索笔记', favorites:'搜索收藏', actions:'搜索行动', initiatives:'搜索事项', organize:'搜索笔记'}[next] || '搜索内容');
  $('.app').classList.remove('editing');
  if (next === 'recent') { $('#editor').hidden = true; $('#empty').hidden = false; }
  await refresh();
  if (request !== noteLoadRequest) return false;
  if (next === 'actions') { $('#view-title').tabIndex = -1; $('#view-title').focus(); }
  return true;
}
async function refreshBackground() {
  for (const repository of [actions.repository, initiatives.repository]) {
    if (!repository.needsRefresh) continue;
    try { const result = await repository.refreshCachedWorkspace(); if (result.warnings.length) notice(result.warnings.join('\n')); }
    catch (error) { notice('记录尚未刷新：' + error.message); }
  }
  if (view === 'focus') await focus.show();
}
$('#action-open-initiative').onclick = async () => {
  try {
    if (!await flush()) return;
    const record = (await allRecords(initiatives.repository)).find(i => i.entityId === $('#action-initiative').value);
    if (!record) { notice('关联事项暂不可用，请刷新后重试。'); return; }
    const origin = {view, actionReturn: actions.returnToFocus, action: actions.previous, search: $('#search').value, scroll: $('.collection').scrollTop, detailScroll: $('#workspace-detail').scrollTop};
    if (view !== 'initiatives') {
      if (!await navigate('initiatives')) return;
      actionOrigin = origin;
      $('#workspace-return-action').hidden = false;
    }
    await initiatives.edit(record);
  } catch (error) { notice(error.message); }
};
$('#workspace-return-action').onclick = async () => {
  const origin = actionOrigin;
  try {
    if (!origin || !await flush()) return;
    if (!await navigate(origin.view)) return;
    $('#search').value = origin.search;
    await actions.edit(origin.action); actions.returnToFocus = origin.actionReturn;
    $('#action-open-initiative').focus({preventScroll: true});
    $('.collection').scrollTop = origin.scroll; $('#workspace-detail').scrollTop = origin.detailScroll;
  } catch (error) {
    // A failed return must retain its retry control and the saved initiative context.
    actionOrigin = origin; view = 'initiatives'; selectNavigation(view);
    actions.active = false; initiatives.active = true; focus.active = false;
    $('.app').classList.add('workspace', 'editing'); $('.app').classList.remove('detail-open');
    $('#workspace-context').hidden = false; $('#initiative-editor').hidden = false;
    $('#action-editor').hidden = true; $('#action-tools').hidden = true;
    $('#workspace-return-action').hidden = false; notice(error.message);
  }
};
// The search continuation owns a bounded navigation snapshot, never a second draft store.
function captureSearchInvocation() {
  return {classes: $('.app').className, contextReturn: initiatives.contextReturn, initiativeFocusReturn: initiatives.focusReturn, workspace: workspaceGeneration, page: pageGeneration, request: noteLoadRequest, view,
    browse: libraryScreen.captureContext(), search: $('#search').value,
    note: visibleNote() ? current : null, reading: readMode,
    initiative: view === 'initiatives' ? initiatives.previous : null,
    detailKind: initiatives.detailKind, selectedContext: initiatives.selectedContext,
    action: actions.previous, actionList: {search: actions.search, offset: actions.offset, status: actions.status}, initiativeList: {search: initiatives.search, offset: initiatives.offset}, actionReturn: actions.returnToFocus,
    sourceOrigin, captureOrigin, actionOrigin, wikiHistory: [...wikiHistory],
    selection: Object.fromEntries(['#title', '#body'].map(selector => { const node = $(selector); return [selector, [node.selectionStart, node.selectionEnd, node.selectionDirection]]; })),
    scroll: Object.fromEntries(['.collection', '#items', '#workspace-context', '#workspace-detail', '#reading', '#body', 'main'].map(selector => [selector, $(selector).scrollTop]))};
}
async function openSearchSource(result, origin, valid) {
  if (!valid() || !await flush() || !valid()) return false;
  // A save can change the matched source. Validate again after the leave decision.
  let source = await globalSearch.service.source(result);
  if (!valid()) return false;
  const next = source.type === 'note' ? 'notes' : source.type === 'initiative' ? 'initiatives' : 'actions';
  if (!await navigate(next)) return false;
  const workspace = workspaceGeneration, page = pageGeneration;
  let request = noteLoadRequest;
  const owns = () => workspace === workspaceGeneration && page === pageGeneration && request === noteLoadRequest;
  if (!owns()) return false;
  source = await globalSearch.service.source(result);
  if (!owns()) return false;
  if (source.type === 'note') {
    if (!await load(source.path, {text: source.text}, request = ++noteLoadRequest, false) || !owns()) return false;
    if (!readMode) $('#mode').click();
    reader.set({html:renderMarkdown(source.text, {notePath:source.path, sourceLines: true, readOnly: true})});
    const query = globalSearch.input.value.trim();
    const matchOffset = source.position + Math.max(0, source.passage.toLowerCase().indexOf(query.toLowerCase()));
    const line = source.text.slice(0, matchOffset).split(/\r\n?|\n/).length - 1;
    const match = reader.highlight(line, query, (container,text,query) => globalSearch.highlight(container,text,query));
    match.scrollIntoView({block: 'center'}); match.focus({preventScroll: true});
  } else if (source.type === 'initiative') {
    await initiatives.edit(source.record);
    if (!owns()) return false;
    $('#workspace-title').tabIndex = -1; $('#workspace-title').focus();
  } else {
    await actions.edit(source.record);
    if (!owns() || !actions.drawer.panel.open) return false;
  }
  return owns();
}
async function restoreSearchInvocation(origin, valid) {
  const workspace = workspaceGeneration;
  if (origin.workspace !== workspace || !valid() || !await flush() || !valid() || workspace !== workspaceGeneration) return false;
  if (!await navigate(origin.view) || !valid() || workspace !== workspaceGeneration) return false;
  const page = pageGeneration;
  let request = noteLoadRequest;
  const owns = () => valid() && workspace === workspaceGeneration && page === pageGeneration && request === noteLoadRequest;
  if (origin.initiative) {
    await initiatives.edit(origin.initiative); if (!owns()) return false;
    if (origin.note) { request = noteLoadRequest + 1; if (!await openContextNote(origin.note, origin.reading) || !owns()) return false; }
    initiatives.selectContext(origin.selectedContext);
  } else if (origin.note) {
    if (!await load(origin.note, null, request = ++noteLoadRequest) || !owns()) return false;
    if (readMode !== origin.reading) $('#mode').click();
  }
  if (isLibraryView(origin.view)) { await libraryScreen.restoreContext(origin.browse); if (!owns()) return false; }
  if (origin.view === 'actions') { Object.assign(actions, origin.actionList); await actions.list(); if (!owns()) return false; }
  if (origin.view === 'initiatives') { Object.assign(initiatives, origin.initiativeList); await initiatives.list(); if (!owns()) return false; }
  $('.app').className = origin.classes; initiatives.contextReturn = origin.contextReturn; initiatives.detailKind = origin.detailKind;
  initiatives.setFocusReturn(origin.initiativeFocusReturn);
  $('#search').value = origin.search;
  wikiHistory = origin.wikiHistory || [];
  sourceOrigin = origin.sourceOrigin; captureOrigin = origin.captureOrigin; actionOrigin = origin.actionOrigin;
  reader.set({capture:Boolean(captureOrigin),backLabel:readerBackLabel(),wikiBack:wikiHistory.length > 0}); $('#workspace-return-action').hidden = !actionOrigin;
  for (const [selector, selection] of Object.entries(origin.selection)) $(selector).setSelectionRange(...selection);
  for (const [selector, scroll] of Object.entries(origin.scroll)) $(selector).scrollTop = scroll;
  // A later explicit lookup captures its own owner after the restored navigation.
  globalSearch.invocation = {...origin, page: pageGeneration, request: noteLoadRequest};
  return true;
}
for (const container of [$('#shell-search-return'), actions.drawer.footer]) {
  const port = actionControl('返回搜索结果', () => globalSearch.returnToSearch(), {density:'compact'}); const control = port.control;
  control.classList.add('search-return'); if (container !== actions.drawer.footer) control.classList.add('search-return-shell'); control.hidden = true; container.prepend(port.host);
}
function hideInitiatives() { $('#initiative-editor').hidden = true; $('#initiative-tools').hidden = true; }
async function prepareInitiatives(cached = false) { if (!initiatives.repository.ready || initiatives.repository.workspaceId !== actions.repository.workspaceId) await initiatives.openWorkspace(cached); }
async function note(cmd,args={}){const result=await native(cmd,{workspaceId:rootKey,...args});return cmd==='read'?noteReply(result):result;}
function content(){return reader.markdown();}
function updateStar(){infoUI.set({starred:favoritesFor(currentWorkspace).paths().has(current)});}
async function openLinkedNote(path, actionSource) {
  if ($('.app').classList.contains('workspace') && initiatives.previous) return openContextNote(path, true, actionSource);
  if (!actionSource && !await flush(false, true)) return;
  const origin = {
    view, actionReturn: actions.returnToFocus, action: actionSource?.action,
    actionSource: actionSource && {index: actionSource.index, path},
    search: $('#search').value, scroll: $('.collection').scrollTop,
    listScroll: $('#items').scrollTop, detailScroll: $('#workspace-detail').scrollTop,
    opener: document.activeElement
  };
  const generation = workspaceGeneration, request = ++noteLoadRequest;
  const owns = () => generation === workspaceGeneration && request === noteLoadRequest && view === origin.view && (!actionSource || actionSource.owns());
  let loaded;
  try {
    loaded = await note('read', {path});
    actionSource?.verify(loaded.text);
  } catch (error) {
    if (owns()) {
      if (actions.drawer.panel.open) errorFeedback($('#action-save-state'), error.message);
      else notice(error.message);
    }
    return;
  }
  if (!owns() || !actions.closeDrawer()) return;
  sourceOrigin = origin;
  if (view === 'actions') actions.release();
  if (view === 'focus') focus.release();
  focus.active = false; $('#search').hidden = false; view = 'notes'; selectNavigation('notes'); $('#search').setAttribute('aria-label', '搜索笔记'); actions.active = false; initiatives.active = false; hideInitiatives();
  $('#action-tools').hidden = true; $('#action-editor').hidden = true;
  await refresh();
  if (generation !== workspaceGeneration || request !== noteLoadRequest) return;
  if (await load(path, loaded, request)) $('#mode').focus();
}

function state(msg){
  updateNoteToolbar();
  reader.set({status:msg,statusDetail:''});
  reader.set({statusKind:/恢复/.test(msg) ? 'recovered' : /正在保存/.test(msg) ? 'saving' : /编辑中|尚有/.test(msg) ? 'dirty' : /未保存|外部修改/.test(msg) ? 'failed' : 'saved'});
}
let captureOrigin = null, sourceOrigin = null;
reader.on('save', () => save());
reader.on('capture', async () => {
  if (!captureOrigin || !await flush()) return;
  const origin = captureOrigin;
  if (!await navigate(origin.view)) return;
  if (origin.browse) { await libraryScreen.restoreContext(origin.browse); }
  if (origin.initiative) {
    await initiatives.edit(origin.initiative);
    if (origin.note) await openContextNote(origin.note, origin.reading);
    else if (origin.action) { initiatives.detailKind = 'action'; $('.app').classList.add('detail-open'); await actions.edit(origin.action); }
  } else if (origin.action) { await actions.edit(origin.action); actions.returnToFocus = origin.actionReturn; }
  else if (origin.note) { await load(origin.note); if (readMode !== origin.reading) $('#mode').click(); }
  captureOrigin = null; reader.set({capture:false});
  if (origin.opener?.isConnected && origin.opener.getClientRects().length) origin.opener.focus();
  else document.querySelector('nav .active')?.focus();
});
async function refresh(){if(view!=='initiatives') initiatives.release();if (!isLibraryView(view)) libraryScreen.release(); const requestedView=view;const generation=workspaceGeneration;$('.app').classList.toggle('library-view',isLibraryView(view));$('.app').classList.toggle('home', view === 'focus'); $('.app').classList.toggle('organization-view', view === 'organize'); $('.app').classList.toggle('workspace', view === 'initiatives'); $('#workspace-context').hidden = view !== 'initiatives' || (!initiatives.previous && !initiatives.dirty);
if(view==='initiatives' && ((initiatives.detailKind === 'note' && !$('#editor').hidden) || (initiatives.detailKind === 'action' && !$('#action-editor').hidden))){await initiatives.list(); await initiatives.details(); return;}
if(view==='organize'){await organize.show(libraryScreen.library);return;}
if(view==='focus'){
  $('.app').classList.remove('reading-continuation');
  if(!actions.repository.ready) await actions.openWorkspace(true);
  if(generation!==workspaceGeneration)return;
  rootKey=actions.repository.workspaceId;
  await prepareInitiatives(true);
  if(generation!==workspaceGeneration||requestedView!==view)return;
  actions.active=false;initiatives.active=false;focus.active=true;
  await focus.show();
  clearTimeout(focus.backgroundTimer); focus.backgroundTimer=setTimeout(()=>refreshBackground().catch(e=>notice(e.message)),1000);
  return;
}if(view==='initiatives'){initiatives.release();await actions.show({recover:false});actions.active=false;actions.release();await prepareInitiatives();await initiatives.show();return;}if(view==='actions'){await actions.show();await prepareInitiatives();await actions.assignments();if(generation===workspaceGeneration)rootKey=actions.repository.workspaceId;return;}
  const workspace = await native('workspace');
  if (generation !== workspaceGeneration || requestedView !== view) return;
  rootKey = workspace.workspaceId;
  legacyRoot = workspace.root === 'Sample' ? 'Sample · 样本笔记' : workspace.root || '';
  if (view === 'recent' && (compactNotes || $('#editor').hidden)) void sidebar.refresh();
  await libraryScreen.show();
}
function render(){if(isLibraryView(view))libraryScreen.render().catch(e=>notice(e.message));}
async function load(path, loaded = null, request = ++noteLoadRequest, recover = true, committed = null) {
  reader.set({capture:false});
  const workspaceId = rootKey;
  const r = loaded || await note('read', {path});
  if (workspaceId !== rootKey || request !== noteLoadRequest) return false;
  rememberReading();
  readingOwner = null;
  clearTimeout(timer);
  noteGeneration++;
  attachments.reset();
  currentWorkspace = workspaceId;
  current = path;
  base = r.text;
  savedText = r.text;
  dirty = false;
  blocked = false;
  const resolvingConflict = noteConflict.open;
  noteConflict.close();
  reader.loadSource(r.text, path);
  reader.set({path, initiative: view === 'initiatives' && Boolean(initiatives.previous)});
  infoUI.set({path});
  updateStar();
  libraryScreen.selectedPath = path;
  $('#empty').hidden = true;
  $('#editor').hidden = false;
  if (!compactNotes) sidebar.release();
  $('.app').classList.add('editing');
  state('已保存到本地');
  noteBaseline = content();
  const draft = recover ? readDraft() : null;
  if (draft) {
    reader.loadSource(draft.text, path);
    dirty = content() !== noteBaseline;
    base = draft.base;
    blocked = base !== r.text;
    state(blocked ? '发现未保存草稿和外部修改' : '已恢复未保存草稿');
  }
  readerSelection = null;
  const editImmediately = compactNotes && view === 'recent' && !committed;
  setNoteMode(!editImmediately && !draft);
  for (const selector of readingScrollSelectors) $(selector).scrollTop = 0;
  (committed || resetWikiNavigation)();
  reader.set({backLabel:readerBackLabel(),wikiBack:wikiHistory.length > 0});
  showNoteConflict();
  if (resolvingConflict && !noteConflict.open) $('#mode').focus({preventScroll:true});
  readingOwner = {workspace:workspaceId,path,fingerprint:fingerprint(r.text),title:titleOf(r.text,path)};
  rememberReading();
  render();
  await noteInitiatives(path);
  if (request !== noteLoadRequest) return false;
  await libraryScreen.noteTopics(path);
  return request === noteLoadRequest;
}
async function openContextNote(path, reading = true, actionSource, ownsOrigin = () => true) {
  const ownsAction = () => !actionSource || actionSource.owns();
  let owns = () => ownsOrigin() && ownsAction();
  try {
    if (!owns() || !await flush(false, true) || !owns()) return;
    const workspaceId = rootKey, initiativeId = initiatives.previous?.entityId, request = ++noteLoadRequest;
    owns = () => ownsOrigin(request) && ownsAction() && request === noteLoadRequest && workspaceId === rootKey &&
      initiativeId === initiatives.previous?.entityId && view === 'initiatives';
    const loaded = await note('read', {path});
    if (!owns()) return;
    actionSource?.verify(loaded.text);
    if (!actions.closeDrawer()) return;
    if (actionSource) initiatives.rememberContext();
    initiatives.detailKind = 'note'; $('.app').classList.add('workspace', 'detail-open', 'editing');
    $('#action-editor').hidden = true; $('#initiative-editor').hidden = true;
    if (!await load(path, loaded, request)) return;
    initiatives.selectNote(path); $('#workspace-detail').scrollTop = 0;
    if (!dirty && readMode !== reading) setNoteMode(reading);
    if (reading) $('#mode').focus({preventScroll: true});
    return true;
  } catch (error) {
    if (owns()) {
      if (actionSource) errorFeedback($('#action-save-state'), error.message);
      else notice(error.message);
    }
    return false;
  }
}
async function openNote(path) {
  try {
    if (await flush() && await load(path) && !noteConflict.open)
      $(compactNotes && !readMode ? '#body' : '#mode').focus({preventScroll:true});
  } catch (error) { notice(error.message); }
}
async function save() {
  if (saving) { if (!await saving) return false; return save(); }
  if (!dirty) return true;
  if (blocked) return false;
  clearTimeout(timer);
  const path = current, workspaceId = currentWorkspace, text = content(), expected = base;
  const generation = noteGeneration, key = draftKey();
  state('正在保存…');
  saving = (async () => {
    try {
      await note('save', {path, text, expected, workspaceId});
      if (generation !== noteGeneration || workspaceId !== currentWorkspace || path !== current) return true;
      base = text; savedText = text; noteBaseline = text; dirty = content() !== text;
      if (!dirty) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify({text: content(), base}));
      state(dirty ? '尚有编辑未保存' : '已保存到本地');
      validateReferences(); await refresh(); return true;
    } catch (error) {
      if (generation !== noteGeneration) return false;
      state('未保存 · 编辑仍保留');
      if (error.message.includes('CONFLICT')) { blocked = true; showNoteConflict(); }
      else notice(error.message);
      return false;
    } finally { saving = null; }
  })();
  return saving;
}
function visibleNote() { return Boolean(current && !$('#editor').hidden && (isLibraryView(view) || view === 'initiatives')); }
function noteTask() {
  return {label: '笔记', dirty: () => dirty,
    pending: () => {
      const work = [saving, noteConflictPending, attachments.pending()].filter(Boolean);
      if (work.length) return Promise.all(work);
    },
    suspend: () => clearTimeout(timer), save,
    discard: () => {
      clearTimeout(timer); noteGeneration++; localStorage.removeItem(draftKey());
      base = savedText; blocked = false; dirty = false;
      reader.loadSource(savedText, current);
      noteBaseline = content(); noteConflict.close(); state('已放弃未保存更改'); updateReading();
    }};
}
function activeTask() {
  // The frontmost editing surface owns the leave intent. Hidden/recovered
  // editors remain private and never participate in this decision.
  if (initiatives.progressTask) return initiatives.progressTask;
  if (organize.settingsDrawer.panel.open) return organize.settingsTask();
  if (shortDrawer.panel.open) return shortTaskAdapter();
  if (libraryScreen.linkDrawer?.panel.open) return libraryScreen.linkTask();
  if (libraryScreen.topicDrawer.panel.open) return libraryScreen.topicTask();
  if (actions.drawer.panel.open) return actions.task();
  if (initiatives.drawer.panel.open) return initiatives.task();
  if (syncScreen.panel.open) return syncScreen.task();
  if (noteInfo.panel.open) return {label: '笔记信息', dirty: () => false,
    suspend: () => { noteInfo.body.inert = true; },
    resume: () => { noteInfo.body.inert = false; },
    pending: () => {
      const work = [...(infoSession?.pending || []), libraryScreen.noteTopicPending, noteInitiativePending].filter(Boolean);
      if (work.length) return Promise.all(work);
    },
    close: () => noteInfo.hide()};
  return organize.candidateTask() || (visibleNote() ? noteTask() : null);
}
async function flush(navigation = false, retainAction = false, sourceDetour = false) {
  rememberReading();
  const task = activeTask();
  return requestTaskLeave(sourceDetour && task?.kind === 'candidate' ? null : retainAction && actions.drawer.panel.open ? {...task, close: undefined} : task);
}
function draftKey(){return 'draft:'+(currentWorkspace||rootKey)+':'+current;}
function readDraft(){const key=draftKey(),legacyKey='draft:'+legacyRoot+':'+current;let value=localStorage.getItem(key);if(value===null&&legacyRoot){value=localStorage.getItem(legacyKey);if(value!==null){localStorage.setItem(key,value);localStorage.removeItem(legacyKey);}}return JSON.parse(value||'null');}
function changed(){noteLoadRequest++;dirty=content()!==noteBaseline;if(dirty)localStorage.setItem(draftKey(),JSON.stringify({text:content(),base}));else localStorage.removeItem(draftKey());state(dirty?'编辑中…':'已保存到本地');clearTimeout(timer);if(dirty&&!taskLeavePending()){const generation=noteGeneration;timer=setTimeout(()=>{if(generation===noteGeneration&&visibleNote()&&!document.querySelector('dialog[open]'))save();},650);}}

function resetWikiNavigation() { wikiHistory = []; wikiIntent++; }

// Reading continuations are private to this task and retain caller-owned outer routes.
function selectedReaderRange() {
  const reader = $('#reading'), selection = getSelection();
  let range = null;
  if (selection.rangeCount && reader.contains(selection.anchorNode) && reader.contains(selection.focusNode)) {
    const selected = selection.getRangeAt(0);
    const path = node => { const parts = []; while (node !== reader) { parts.unshift([...node.parentNode.childNodes].indexOf(node)); node = node.parentNode; } return parts; };
    range = {start: path(selected.startContainer), end: path(selected.endContainer), startOffset: selected.startOffset, endOffset: selected.endOffset, text: selected.toString()};
  }
  return range;
}
document.addEventListener('selectionchange', () => {
  if (!readMode && visibleNote()) reader.syncSelection();
  const range = selectedReaderRange();
  if (visibleNote() && range?.text) readerSelection = range;
});
function captureWikiPosition(opener) {
  const range = selectedReaderRange();
  return {path: current, fingerprint: fingerprint(savedText), reading: readMode, range: range?.text ? range : readerSelection,
    focus: opener?.dataset.wikiTarget, browse: libraryScreen.captureContext(),
    scroll: Object.fromEntries(['#reading', '#body', '#workspace-detail', 'main'].map(selector => [selector, $(selector).scrollTop]))};
}
function locateReaderNode(parts) { return parts.reduce((node, index) => node?.childNodes[index], $('#reading')); }
function restoreWikiPosition(position, unchanged, focusOverride = null) {
  const opener = [...$('#reading').querySelectorAll('[data-wiki-target]')].find(node => node.dataset.wikiTarget === position.focus);
  (focusOverride || opener || $('#mode')).focus({preventScroll: true});
  if (unchanged && position.range) {
    const start = locateReaderNode(position.range.start), end = locateReaderNode(position.range.end);
    if (start && end && position.range.startOffset <= (start.nodeType === Node.TEXT_NODE ? start.length : start.childNodes.length) && position.range.endOffset <= (end.nodeType === Node.TEXT_NODE ? end.length : end.childNodes.length)) {
      const range = document.createRange();
      range.setStart(start, position.range.startOffset); range.setEnd(end, position.range.endOffset);
      if (range.toString() === position.range.text) { getSelection().removeAllRanges(); getSelection().addRange(range); }
    }
  }
  for (const [selector, scroll] of Object.entries(position.scroll)) $(selector).scrollTop = scroll;
}
// Keep contextual commitment on the existing drawer/revision boundary.
async function createReadingAction(passage, opener) {
  if (!visibleNote() || document.querySelector('dialog[open]')) return;
  const position = captureWikiPosition(), path = current, workspace = currentWorkspace;
  const generation = workspaceGeneration, page = pageGeneration;
  const owns = () => generation === workspaceGeneration && page === pageGeneration && path === current && workspace === currentWorkspace && visibleNote();
  const original = savedText;
  let quote = '', description = titleOf(original, path);
  if (passage) {
    const selected = position.range;
    if (!readMode || !selected?.text) { notice('请先在原文中选择要引用的段落。'); return; }
    const range = document.createRange();
    try {
      range.setStart(locateReaderNode(selected.start), selected.startOffset);
      range.setEnd(locateReaderNode(selected.end), selected.endOffset);
      if (range.toString() !== selected.text) throw Error('Selection changed');
    } catch { notice('选段已更改，请重新选择原文。'); return; }
    const walker = document.createTreeWalker($('#reading'), NodeFilter.SHOW_TEXT);
    const lines = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent.trim() || !range.intersectsNode(node)) continue;
      const block = node.parentElement.closest('[data-source-line]');
      if (block) lines.push(Number(block.dataset.sourceLine));
    }
    if (!lines.length) { notice('无法定位选段原文，请重新选择段落。'); return; }
    const start = Math.min(...lines), end = Math.max(...lines);
    const next = [...document.querySelectorAll('#reading [data-source-line]')].map(node => Number(node.dataset.sourceLine)).filter(line => line > end).sort((a,b) => a-b)[0];
    // Quote complete original blocks, never rendered text with Markdown stripped.
    quote = (original.match(/[^\r\n]*(?:\r\n?|\n|$)/g) || []).slice(start, next).join('').replace(/(?:\r\n?|\n)$/, '');
    if (!quote || !original.includes(quote)) { notice('无法定位选段原文，请重新选择段落。'); return; }
    description = selected.text;
  }
  try {
    if (!await flush() || !owns()) return;
    const expected = fingerprint(savedText);
    if (passage && savedText !== original) throw Error('原文已更改，请重新选择段落。');
    const source = {path, quote, fingerprint: expected};
    const validate = async fields => {
      if (!owns()) throw Error('笔记目录或页面已切换，请重新打开行动。');
      const loaded = await note('read', {path, workspaceId: workspace});
      if (!owns()) throw Error('笔记目录或页面已切换，请重新打开行动。');
      if (fingerprint(loaded.text) !== expected) throw Error('来源已更改，请取消后重新阅读并创建行动。');
      if (!fields.sources.some(item => item.path === path && item.quote === quote && item.fingerprint === expected)) throw Error('请保留此笔记的原始来源引用。');
    };
    await validate({sources: [source]}); if (!owns()) return;
    await actions.edit(null, null, {fields: {description, sources: [source]},
      key: `reading-action-draft:${workspace}:${path}:${fingerprint(quote)}`,
      validate, restore: () => { if (owns()) { restoreWikiPosition(position, savedText === original, opener); } }});
  } catch (error) { if (owns()) notice(error.message); }
}
reader.on('noteAction', () => createReadingAction(false, $('#note-create-action')));
reader.on('passageAction', () => createReadingAction(true, $('#passage-create-action')));

async function followWiki(target, opener) {
  if (!visibleNote()) return;
  const position = captureWikiPosition(opener), intent = ++wikiIntent;
  const workspace = workspaceGeneration, page = pageGeneration, path = current, initialRequest = noteLoadRequest;
  const owns = () => intent === wikiIntent && workspace === workspaceGeneration && page === pageGeneration && path === current && initialRequest === noteLoadRequest && visibleNote();
  try {
    if (!await flush() || !owns()) return;
    // Enumeration uses existing native exclusions, with no body scan or index rewrite.
    const metadata = await note('metadata'); if (!owns()) return;
    const destination = resolveWikiTarget(target, path, metadata.notes.map(note => note.path));
    const loaded = await note('read', {path: destination}); if (!owns()) return;
    if (destination === current) return;
    const request = ++noteLoadRequest;
    await load(destination, loaded, request, true, () => {
      wikiHistory.push(position);
      $('#mode').focus(); $('#reading').scrollTop = 0; $('#workspace-detail').scrollTop = 0;
    });
  } catch (error) { if (intent === wikiIntent && workspace === workspaceGeneration && page === pageGeneration) notice(error.message); }

}
async function returnWiki() {
  const position = wikiHistory.at(-1), intent = ++wikiIntent;
  const workspace = workspaceGeneration, page = pageGeneration, path = current, initialRequest = noteLoadRequest;
  const owns = () => intent === wikiIntent && workspace === workspaceGeneration && page === pageGeneration && path === current && initialRequest === noteLoadRequest;
  try {
    if (!await flush() || !owns()) return;
    const loaded = await note('read', {path: position.path}); if (!owns()) return;
    const request = ++noteLoadRequest;
    await load(position.path, loaded, request, true, () => {
      wikiHistory.pop();
      Object.assign(libraryScreen, position.browse);
      const unchanged = fingerprint(loaded.text) === position.fingerprint;
      restoreWikiPosition(position, unchanged);
      if (!unchanged) notice('原文已更改，已打开当前版本。');
    });
  } catch (error) {
    if (!owns()) return;
    notice('上一份笔记暂不可用。可重试返回，或跳过此笔记。');
    const skip = actionControl('跳过不可用笔记', async () => { if (!owns()) return; wikiHistory.pop(); $('#notice').hidden = true; $('#back').click(); });
    $('#notice').append(skip.host);
  }
}
reader.wiki(followWiki);

function rememberReading() {
  const owner = readingOwner;
  if (!owner || owner.workspace !== rootKey || owner.path !== current || !visibleNote() || !readMode || dirty) return;
  try {
    readingHistory.remember(owner.workspace, {path:owner.path, title:owner.title, fingerprint:owner.fingerprint,
      scroll:Object.fromEntries(readingScrollSelectors.map(selector => [selector, $(selector).scrollTop]))});
  } catch { notice('阅读位置未能保存在本机，笔记原文未受影响。'); }
}
reader.on('remember', rememberReading);
for (const selector of readingScrollSelectors.filter(selector => selector !== '#reading')) $(selector).addEventListener('scroll', rememberReading, {passive:true});
async function resumeReading(entry, focusRow) {
  const workspace = workspaceGeneration, page = pageGeneration, key = rootKey, request = ++noteLoadRequest;
  const owns = () => workspace === workspaceGeneration && page === pageGeneration && key === rootKey && request === noteLoadRequest && view === 'focus';
  try {
    if (!await flush() || !owns()) return;
    const metadata = await note('metadata'); if (!owns()) return;
    // Exact paths only, matching wiki return identity. Never search by basename.
    if (metadata.notes.filter(item => item.path === entry.path).length !== 1) throw Error('Unavailable source');
    const loaded = await note('read', {path:entry.path}); if (!owns()) return;
    // Initialize only source context repositories; do not start Library body indexing.
    await libraryScreen.library.open(); if (!owns()) return;
    await libraryScreen.library.indexSource(metadata.notes.find(item => item.path === entry.path), loaded.text); if (!owns()) return;
    focus.active=false; actions.active=false; initiatives.active=false;
    view='notes'; selectNavigation('notes'); $('.app').classList.remove('home'); $('.app').classList.add('library-view','reading-continuation');
    $('#search').hidden=false; $('#search').setAttribute('aria-label','搜索笔记');
    sourceOrigin={view:'focus',search:'',focusRow};
    await load(entry.path, loaded, request, true, () => {
      resetWikiNavigation();
      const unchanged = fingerprint(loaded.text) === entry.fingerprint;
      restoreWikiPosition({scroll: Object.fromEntries(readingScrollSelectors.map(selector => [selector, unchanged ? entry.scroll[selector] || 0 : 0]))}, unchanged);
      if (!unchanged) notice('原文已更改，已从开头打开当前版本。');
    });
  } catch {
    if (!owns()) return;
    notice('这份笔记暂不可用，可能已移动或目录无法访问。可重试继续阅读，或移除此入口。');
  }
}

function updateAttachmentPreview() {
  const body = reader.body(), preview = [];
  if (body.includes('Attachments/')) renderMarkdown(body, {notePath:current, attachments:preview});
  reader.set({attachmentPreview:preview.join('')});
}
function updateReading() {
  readerSelection = null;
  if (!readMode) updateAttachmentPreview();
  // An unchanged Note can reopen with the same HTML. Start its image reads
  // only after the editor is visible and the final document is installed.
  reader.set({noteGeneration, html:renderMarkdown(readMode && !dirty ? savedText : content(), {notePath:current, readOnly:true, sourceLines:true})});
}
function updateNoteToolbar() {
  reader.set({saveHidden:readMode && !dirty,statusHidden:readMode && !dirty && !blocked});
}
function setNoteMode(reading) {
  if (!reading) rememberReading();
  readMode = reading;
  reader.set({reading});
  updateNoteToolbar();

  updateReading();
  if (reading && readingOwner?.path === current && readingOwner.workspace === rootKey && !dirty) {
    readingOwner = {...readingOwner, fingerprint:fingerprint(savedText), title:titleOf(savedText,current)}; rememberReading();
  }
}
reader.on('changed', () => { changed(); updateAttachmentPreview(); });
$('#search').oninput=()=>{if(view==='initiatives'){initiatives.search=$('#search').value;initiatives.offset=0;initiatives.list().catch(e=>notice(e.message));}else if(view==='actions'){actions.search=$('#search').value;actions.offset=0;actions.list().catch(e=>notice(e.message));}else {libraryScreen.search=$('#search').value;libraryScreen.offset=0;render();}};

async function revealCapturedNote(path) {
  try {
    const workspace = workspaceGeneration, originPage = pageGeneration;
    if (!await flush() || workspace !== workspaceGeneration || originPage !== pageGeneration) return;
    if (compactNotes) {
      const request = ++noteLoadRequest;
      search.value = libraryScreen.search = '';
      libraryScreen.offset = 0;
      await validateReferences();
      if (workspace !== workspaceGeneration || originPage !== pageGeneration || request !== noteLoadRequest) return;
      if (await load(path, null, request) && !noteConflict.open) {
        $('#body').focus();
        $('#items').scrollTop = 0;
      }
      return;
    }
    const origin = {browse: isLibraryView(view) ? libraryScreen.captureContext() : null, view, actionReturn: actions.returnToFocus, opener: document.activeElement, initiative: view === 'initiatives' ? initiatives.previous : null, action: view === 'actions' ? actions.previous : null, note: !$('#editor').hidden ? current : null, reading: readMode};
    focus.active = false; $('#search').hidden = false; view = 'notes'; selectNavigation('notes'); $('#search').setAttribute('aria-label', '搜索笔记'); actions.active = false; initiatives.active = false; hideInitiatives();
    $('#action-tools').hidden = true; $('#action-editor').hidden = true;
    const page = pageGeneration, request = ++noteLoadRequest, opening = shortTaskOpening;
    const owns = () => workspace === workspaceGeneration && page === pageGeneration
      && request === noteLoadRequest && opening === shortTaskOpening && !document.querySelector('dialog[open]');
    await validateReferences();
    if (!owns()) return;
    await refresh();
    if (!owns()) return;
    const loaded = await note('read', {path});
    if (!owns() || !await load(path, loaded, request) || !owns()) return;
    captureOrigin ||= origin;
    reader.set({capture:true});
    if (readMode) $('#mode').click();
    $('#title').focus();
    $('#title').select();
  } catch (error) { notice(error.message); }
}
// Short tasks retain their own private draft and delegate writes to existing adapters.
let shortTask = null, shortSaving = false, shortTaskOpening = 0;
initiatives.taskOwner = () => `${noteLoadRequest}:${actions.openRequest}:${shortTaskOpening}`;
const shortDrawer = drawer({id: 'note-task-drawer', title: '随手记', onDismiss: () => leaveShortTask()});
shortDrawer.panel.classList.add('note-task-sheet');
const {form:shortForm,status:shortStatus,submit:shortSubmit} = taskFormView(shortDrawer.body,shortDrawer.footer,{id:'note-task-form',statusId:'note-task-status',cancel:()=>leaveShortTask()});
const shortFields = noteFieldsView(shortForm);
bindMarkdownPaste(shortForm, escapeInComposition(shortForm));
const interruptAction = window.webkit?.messageHandlers?.notes && actionControl('另记一条', () => shortTask?.interrupt?.(), {density:'compact'});
if (interruptAction) shortDrawer.footer.prepend(interruptAction.host);
function updateInterrupt() {
  if (!interruptAction) return;
  interruptAction.control.hidden = !shortTask?.interrupt;
  interruptAction.control.disabled = Boolean(shortSaving || shortTask?.staging || !shortDirty());
}
function shortInput() { return JSON.stringify(Object.fromEntries(Object.entries(shortTask.values()).filter(([id]) => !shortForm.querySelector('#' + id)?.matches('input[type=hidden]')))); }
function shortDirty() { return Boolean(shortTask && shortInput() !== shortTask.initial); }
function readShortDraft(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function discardShortDraft(task, cleanup = true) {
  try { localStorage.removeItem(task.key); }
  catch (error) {
    if (!task.quickCapture) throw error;
    // An explicit erase or discard must not restore the last nonempty input.
    try { localStorage.setItem(task.key, 'null'); }
    catch { shortStatus.textContent = '本机草稿未能清除，请重试。'; return false; }
  }
  if (cleanup && task.quickCapture) discardCaptureFiles(task.values(), rootKey, native)?.catch(() =>
    notice('本机附件未能清理。', true));
  return true;
}
function closeShortTask() {
  if (shortSaving || shortTask?.staging) return false;
  if (shortTask?.savedCapture) {
    try {
      const draft = JSON.parse(localStorage.getItem(shortTask.key));
      if (sameCaptureDraft(draft, shortTask.savedCapture)) localStorage.removeItem(shortTask.key);
    } catch { notice('笔记已保存，但本机草稿未能清除。', true); }
  } else if (shortTask?.key && !discardShortDraft(shortTask)) return false;
  shortTask = null; shortDrawer.hide();
  if (!document.activeElement?.getClientRects().length || document.activeElement === document.body) ($('#note-reference-open').getClientRects().length ? $('#note-reference-open') : $(compactNotes ? '#new-note' : '#new')).focus({preventScroll: true});
  return true;
}
function shortTaskAdapter() {
  const task = shortTask;
  const owns = () => task === shortTask;
  return {label: shortDrawer.panel.querySelector('h2')?.textContent || '当前编辑',
    dirty: () => owns() && shortDirty(), pending: () => owns() ? shortSaving || task.files?.pending() : undefined,
    committed: () => Boolean(task?.committed),
    save: () => !owns() || saveShortTask(false),
    discard: () => !owns() || closeShortTask(), close: () => !owns() || closeShortTask()};
}
function leaveShortTask() { return shortTask ? requestTaskLeave(shortTaskAdapter()) : Promise.resolve(true); }
function openShortTask({title, controls, key, values, save, opener, submit = '保存', quickCapture = false, temporary = false, interrupt}) {
  if (shortTask || document.querySelector('dialog[open]')) return;
  shortTaskOpening++;
  shortDrawer.panel.classList.toggle('quick-capture-sheet', quickCapture);
  shortFields.show(controls);
  shortStatus.replaceChildren();
  shortStatus.removeAttribute('data-state');
  shortTask = {key, values, save, quickCapture, temporary, interrupt}; shortTask.initial = shortInput();
  const draft = readShortDraft(key);
  if (draft) {
    for (const [id, value] of Object.entries(draft)) { const input = shortForm.querySelector('#' + id); if (input) shortFields.set(id,{value}); }
    shortStatus.textContent = '已恢复未保存草稿，请核对后保存。';
    if (draft.committed) {
      lockCapturedNote(shortTask);
      shortStatus.textContent = '笔记已创建，请重试关联。';
    }
  }
  updateInterrupt();
  shortDrawer.setTitle(title); shortSubmit.textContent = shortTask.committed ? '重试关联' : submit;
  shortDrawer.open(shortForm.querySelector('input:not([type=hidden]),textarea,button'), opener);
}
function lockCapturedNote(task) {
  task.committed = true;
  for (const field of shortForm.querySelectorAll('input, textarea')) field.readOnly = true;
  shortSubmit.textContent = '重试关联';
}
shortForm.oninput = () => {
  if (!shortTask?.key) return;
  shortTask.savedCapture = null;
  updateInterrupt();
  if (shortForm.querySelector('#capture-title[aria-invalid=true]') && $('#capture-body').value.trim()) {
    shortFields.set('capture-title',{invalid:false,error:undefined});
  }
  try {
    const dirty = shortDirty();
    if (dirty || shortTask.temporary) localStorage.setItem(shortTask.key, JSON.stringify(shortTask.values()));
    else if (!discardShortDraft(shortTask, false)) return;
    shortStatus.textContent = dirty ? '尚未保存' : '';
  }
  catch { shortStatus.textContent = '草稿无法在关闭后恢复，请保持窗口打开并保存。'; }
};
shortForm.addEventListener('keydown', event => {
  if (shortTask?.files && event.metaKey && event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    if (!event.repeat) saveShortTask(true);
  }
});
shortForm.onsubmit = event => { event.preventDefault(); saveShortTask(true); };
function saveShortTask(openSaved) {
  if (shortSaving) return shortSaving;
  if (shortTask?.staging) return Promise.resolve(false);
  if (!shortTask) return Promise.resolve(true);
  const task = shortTask;
  let reveal;
  const write = (async () => {
    await Promise.resolve();
    updateInterrupt();
    shortForm.inert = true; shortSubmit.disabled = true; shortStatus.removeAttribute('data-state'); shortStatus.textContent = '正在保存…';
    try {
      const afterSave = await task.save();
      if (afterSave === false) {
        shortStatus.textContent = '';
        return false;
      }
      if (task !== shortTask) return true;
      task.initial = shortInput();
      if (task.quickCapture) task.savedCapture = task.values();
      else localStorage.removeItem(task.key);
      // Explicit submit may reveal its saved note. A leave intent must finish
      // the originally requested navigation/termination instead.
      if (openSaved) { shortSaving = false; closeShortTask(); reveal = afterSave; }
      return true;
    } catch (error) {
      if (task.committed) feedback(shortStatus, '笔记已创建。请重试关联。', error.message);
      else errorFeedback(shortStatus, error.message);
      return false;
    } finally {
      shortSaving = false;
      updateInterrupt();
      shortForm.inert = false;
      shortSubmit.disabled = false;
      if (openSaved && shortTask === task) {
        const invalid = shortForm.querySelector('[aria-invalid=true]');
        if (invalid) invalid.focus();
        else if (shortStatus.dataset.state === 'failed') shortStatus.focus();
      }
    }
  })();
  // A leave already waiting on this submission also tracks the saved-note reveal.
  shortSaving = openSaved ? write.then(async saved => {
    if (saved) await reveal?.();
    return saved;
  }) : write;
  return shortSaving;
}
// A Mac panel and the in-app drawer share a private draft. Never leave a
// second editable copy behind, even if an old verification is still pending.
let captureOpening = 0;
window.releaseQuickCapture = () => {
  captureOpening++;
  if (!shortTask?.quickCapture) return true;
  if (shortSaving || shortTask?.staging || taskLeavePending()) return false;
  if (shortDirty()) {
    try { localStorage.setItem(shortTask.key, JSON.stringify(shortTask.values())); }
    catch { shortStatus.textContent = '本机草稿未能保存，请先保存笔记。'; return false; }
  } else if (!shortTask.temporary) {
    discardCaptureFiles(shortTask.values(), rootKey, native)?.catch(() => notice('本机附件未能清理。', true));
  }
  shortTask = null;
  shortDrawer.hide();
  return true;
};
async function openCapture(initiative = null, opener = $('#new')) {
  const openingId = ++captureOpening;
  if (!await flush() || openingId !== captureOpening) return;
  const workspaceId = rootKey;
  if (!initiative && window.webkit?.messageHandlers?.notes) {
    try { await native('takeCapture', {workspaceId}); }
    catch (error) { notice(error.message); return; }
    if (openingId !== captureOpening || workspaceId !== rootKey || choosingWorkspace) return;
  }
  let key, attempt, temporary = false;
  if (initiative) key = `capture-draft:${workspaceId}:${initiative.entityId}`;
  else {
    const workspace = workspaceGeneration, page = pageGeneration, opening = shortTaskOpening, request = noteLoadRequest;
    const owns = () => openingId === captureOpening && workspace === workspaceGeneration && page === pageGeneration
      && opening === shortTaskOpening && request === noteLoadRequest && workspaceId === rootKey;
    try {
      const current = await resumeCapture(workspaceId, captureReader(workspaceId, note), owns, native);
      if (!owns()) return;
      key = current.key;
      temporary = current.temporary;
      attempt = current.draft?.attempt;
    } catch {
      if (owns()) notice('无法恢复本机草稿，请重试。');
      return;
    }
  }
  const title = () => $('#capture-title'), body = () => $('#capture-body');
  const fields = draft => compactNotes ? captureControls(draft).map(field => ({
    ...field, help:undefined, placeholder:field.id === 'capture-title' ? '标题（可选）' : '写点什么，或粘贴图片…'
  })) : captureControls(draft);
  const values = () => captureValues(shortForm, attempt);
  const repository = initiatives.repository;
  let linkedRevision = null;
  function bindFiles() {
    const task = shortTask;
    task.files = bindCaptureAttachments(shortForm, shortFields, {
      workspaceId, request:(cmd, args) => native(cmd, args, storageReceiptTimeout),
      status:(message, failed, diagnostic) => {
        feedback(shortStatus, message, diagnostic);
        shortStatus.dataset.state = failed ? 'failed' : 'ready';
      },
      saving:() => shortSaving || shortTask !== task,
      busy:value => { task.staging = value; shortSubmit.disabled = value; updateInterrupt(); }
    });
  }
  function interruptCapture() {
    if (shortSaving || shortTask?.staging || taskLeavePending() || !shortDirty() || workspaceId !== rootKey) return;
    try {
      const original = values();
      localStorage.setItem(key, JSON.stringify(original));
      const next = startTemporaryCapture(workspaceId, original);
      key = shortTask.key = next.key;
      attempt = undefined;
      shortTask.interrupt = null;
      shortTask.temporary = true;
      shortFields.show(fields(next.draft));
      bindFiles();
      shortTask.initial = shortInput();
      shortDrawer.setTitle('临时记录');
      shortStatus.textContent = '原草稿已保留。';
      updateInterrupt();
      body().focus();
    } catch { shortStatus.textContent = '无法另记一条，请保留窗口并重试。'; }
  }
  openShortTask({title: initiative ? '新建工作笔记' : temporary ? '临时记录' : compactNotes ? '新建笔记' : '随手记', opener, quickCapture: !initiative,
    key, temporary, interrupt: !initiative && !temporary ? interruptCapture : null, controls: fields(),
    values, submit: compactNotes ? '保存' : '创建笔记', save: async () => {
      if (!title().value.trim() && !body().value.trim()) { shortFields.set('capture-title',{invalid:true,error:'请填写标题或正文。'}); return false; }
      if (workspaceId !== rootKey) throw Error('工作区已切换，请重新打开。');
      // Create only after explicit submission; failed writes retain all input.
      const {heading, text} = await createCapture(values(), workspaceId, native, snapshot => {
        if (initiative) return;
        if (attempt) {
          localStorage.setItem(key, JSON.stringify(snapshot));
          shortFields.set('capture-path', {value:snapshot['capture-path']});
          shortFields.set('capture-files', {value:snapshot['capture-files'] || ''});
          attempt = undefined;
        }
      }, snapshot => { if (!initiative) attempt = snapshot; });
      const target = values()['capture-path'];
      if (!initiative) return () => revealCapturedNote(target);
      lockCapturedNote(shortTask);
      localStorage.setItem(shortTask.key, JSON.stringify({...shortTask.values(), committed: true}));
      try {
        const current = (await repository.query({entityId: initiative.entityId, limit: 1})).actions[0];
        if (!current) throw Error('事项暂不可用。');
        let record = current;
        if (!current.sources.some(source => source.path === target && source.role === 'working-note')) {
          const source = {path: target, quote: heading, fingerprint: fingerprint(text), role: 'working-note'};
          record = (await repository.save({...current, sources: [...current.sources, source]}, current, linkedRevision)).record;
        }
        initiatives.previous = record;
      } catch (error) {
        if (error.revisionSaved) linkedRevision = error.record;
        throw error;
      }
      const request = noteLoadRequest, page = pageGeneration, initiativeEdit = initiatives.editGeneration;
      const nextAction = actions.openRequest, nextShortTask = shortTaskOpening;
      const owns = (expectedRequest = request) => expectedRequest === noteLoadRequest && page === pageGeneration && workspaceId === rootKey &&
        view === 'initiatives' && initiative.entityId === initiatives.previous?.entityId &&
        initiativeEdit === initiatives.editGeneration && nextAction === actions.openRequest &&
        nextShortTask === shortTaskOpening && !document.querySelector('dialog[open]');
      return async () => {
        try {
          if (!owns()) return;
          await initiatives.details();
          await openContextNote(target, true, null, owns);
        } catch (error) { if (owns()) notice(error.message); }
      };
    }});
  if (!initiative && window.webkit?.messageHandlers?.notes && shortTask?.key === key) bindFiles();
  if (compactNotes && shortTask?.key === key) body().focus();
}
const noteInfo = drawer({id: 'note-info-drawer', title: '笔记信息与整理', onDismiss: () => flush()});
noteInfo.panel.classList.add('note-task-sheet');
const infoOpen = $('#note-info-open');
const infoUI = noteInformationView(noteInfo.body);
let infoSession = null;
const infoAssociationReaders = {
  topics: (path, owns) => libraryScreen.noteTopics(path, null, owns),
  initiatives: (path, owns) => noteInitiatives(path, null, owns)
};
function loadInfoAssociation(session, kind, restoreFocus = false) {
  const owns = () => session && noteInfo.panel.open && infoSession === session &&
    session.path === current && session.workspace === rootKey;
  if (!owns() || taskLeavePending()) return;
  infoUI.set({[kind]:'loading'});
  // Repository loading can recover an already-committed revision. Keep that
  // work under the active task until it settles, including on a workspace leave.
  const pending = (async () => {
    try {
      await infoAssociationReaders[kind](session.path, owns);
      if (owns()) infoUI.set({[kind]:'ready'});
    } catch {
      if (owns()) infoUI.set({[kind]:'failed'});
    }
    if (restoreFocus && owns() && document.activeElement === document.body) $('#rename').focus();
  })();
  session.pending.add(pending);
  return pending.finally(() => session.pending.delete(pending));
}
for (const kind of Object.keys(infoAssociationReaders)) {
  infoUI.on(kind, () => loadInfoAssociation(infoSession, kind, true));
}
reader.info(async opener => {
  if (noteInfo.panel.open) return;
  const session = {opener, path:current, workspace:rootKey, pending:new Set()};
  if (!await flush() || !visibleNote() || current !== session.path ||
      rootKey !== session.workspace || document.querySelector('dialog[open]')) return;
  infoSession = session;
  infoUI.set({topics:'loading',initiatives:'loading'});
  noteInfo.open($('#rename'), opener);
  await Promise.all(Object.keys(infoAssociationReaders).map(kind => loadInfoAssociation(session, kind)));
});
noteInfo.footer.append(actionControl('完成', () => flush(), {variant: 'primary', density: 'compact'}).host);
libraryScreen.createNoteTopic = async note => { if (await flush()) libraryScreen.editTopic(null, note); };
libraryScreen.returnToNoteInfo = async (note, committed) => {
  const session = infoSession;
  const owns = () => session && infoSession === session && visibleNote() && current === note.path &&
    currentWorkspace === session.workspace && rootKey === session.workspace && !document.querySelector('dialog[open]');
  if (!owns()) return;
  const origin = session.opener;
  try { await libraryScreen.noteTopics(note.path, null, owns); }
  catch {
    if (!owns()) return;
    notice(committed ? '主题已保存到本地，关联列表暂未更新。请重新打开笔记信息重试。' : '关联列表暂未更新，请重新打开笔记信息重试。', true);
    origin.focus({preventScroll: true});
    return false;
  }
  if (!owns()) return;
  infoUI.set({topics:'ready'});
  noteInfo.open($('#note-create-topic'), origin);
};



let choosingWorkspace = false;
async function chooseWorkspace() {
  if (choosingWorkspace) return;
  choosingWorkspace = true;
  try {
    if (!await flush()) return;
    const result = await native('choose');
    if (result.cancelled || result.unchanged) return;

    // The host has committed the switch and cancelled its transport.
    organize.resetSelection();
    organize.repository.ready = false;
    $('#organize-tools').hidden = true;
    actionOrigin = null;
    $('#workspace-return-action').hidden = true;
    sourceOrigin = null;
    captureOrigin = null;
    reader.set({capture: false});
    workspaceGeneration++;
    sidebar.release();
    libraryScreen.resetCollections(view === 'recent' ? 'recent' : 'notes');
    wikiHistory = [];
    wikiIntent++;
    globalSearch.reset();
    for (const control of document.querySelectorAll('.search-return')) control.hidden = true;
    noteLoadRequest++;
    libraryScreen.library.generation++;
    libraryScreen.library.workspaceId = null;
    $('#library-tools').hidden = true;
    focus.active = false;
    clearTimeout(focus.backgroundTimer);
    initiatives.active = false;
    initiatives.repository.ready = false;
    initiatives.previous = null;
    hideInitiatives();
    current = null;
    currentWorkspace = base = rootKey = legacyRoot = '';
    notes = [];
    libraryScreen.release();
    focus.release();
    actions.release();
    initiatives.release();
    $('#items').replaceChildren();
    shellUpdate({root: '正在打开目录…'});
    $('#editor').hidden = $('#action-editor').hidden = $('#action-tools').hidden = true;
    $('#empty').hidden = false;
    $('.app').classList.remove('editing');
    await actions.openWorkspace();
    rootKey = actions.repository.workspaceId;
    await prepareInitiatives();
    await refresh();
    void globalSearch.prepareMeaning();
  } catch (error) { notice(error.message); }
  finally { choosingWorkspace = false; }
}
infoUI.on('star', () => {
  if (!infoSession || infoSession.workspace !== currentWorkspace || infoSession.path !== current) return;
  try {
    favoritesFor(infoSession.workspace).toggle(infoSession.path);
  }
  catch (error) { notice('收藏未能保存到本机。', true, error.message); return; }
  updateStar();
  render();
});
reader.on('back', async () => {
  if (wikiHistory.length) { await returnWiki(); return; }
  wikiIntent++;
  if ($('.app').classList.contains('workspace')) {
    if (await flush()) { await initiatives.edit(initiatives.previous); initiatives.restoreContext(); }
    return;
  }
  if (!await flush()) return;
  if (sourceOrigin) {
    const origin = sourceOrigin;
    if (!await navigate(origin.view)) return;
    $('#search').value = origin.search;
    if (origin.organization) {
      const context = origin.organization;
      const card = [...document.querySelectorAll('[data-candidate]')].find(node => node.dataset.candidate === context.candidate);
      const control = [...(card?.querySelectorAll('[aria-label]') || [])].find(node => node.getAttribute('aria-label') === context.label);
      (control || card || $('#ai-preview')).focus({preventScroll: true});
      $('#organize-tools').scrollTop = context.scroll;
      return;
    }
    if (origin.action) {
      const opener = [...$('#items').querySelectorAll('[data-entity-id], [data-action-id]')]
        .find(node => (node.dataset.entityId || node.dataset.actionId) === origin.action.entityId);
      if (await actions.edit(origin.action, null, null, opener)) {
        actions.returnToFocus = origin.actionReturn;
        const request = actions.openRequest;
        const receiver = document.activeElement;
        await actions.sourceRefresh;
        if (request === actions.openRequest && actions.drawer.panel.open && document.activeElement === receiver && origin.actionSource) {
          actions.sourceControl(origin.actionSource.index, origin.actionSource.path)?.focus();
        }
      }
    } else if (origin.focusRow) {
      focus.restoreRow(origin.focusRow);
      return;
    } else if (origin.opener?.isConnected) origin.opener.focus({preventScroll: true});
    $('.collection').scrollTop = origin.scroll;
    if (origin.view === 'focus' || origin.view === 'actions') $('#items').scrollTop = origin.listScroll || 0;
    $('#workspace-detail').scrollTop = origin.detailScroll;
    return;
  }
  $('.app').classList.remove('editing'); $('#editor').hidden = true; $('#empty').hidden = false;
  if (!compactNotes && view === 'recent') void sidebar.refresh();
  await libraryScreen.restore();
});
reader.on('mode', ()=>{setNoteMode(!readMode); if (!readMode) $('#body').focus();});
infoUI.on('rename', async () => {
  const original = current, workspaceId = currentWorkspace;
  const ownsNote = () => currentWorkspace === workspaceId && rootKey === workspaceId && current === original;
  if (!await flush() || !ownsNote()) return;
  const expected = base;
  const pathInput = () => $('#note-location');
  openShortTask({title: '移动 / 改名', opener: infoSession?.opener || infoOpen, controls: [{id:'note-location',label:'笔记相对路径',value:current,help:'以 .md 结尾，路径相对于笔记目录。',describedBy:'note-task-status'}],
    key: `location-draft:${workspaceId}:${original}`, values: () => ({'note-location': pathInput().value}), save: async () => {
      const path = pathInput().value.trim();
      if (!safePath(path)) { shortFields.set('note-location',{invalid:true,error:'路径无效。请填写以 .md 结尾的相对路径。'}); return false; }
      if (path === original) return;
      await repairMovedLinks(workspaceId);
      const moved = await captureNoteMove([actions.repository, initiatives.repository, libraryScreen.library.topics, organize.repository],
        original, path, workspaceId, sourceMoveToken, {ownsNote, commit: async intent => {
          let favoriteMove;
          try { favoriteMove = favoritesFor(workspaceId).prepareMove(original, path); }
          catch {
            shortFields.set('note-location', {invalid:true, error:'本机没有足够空间保存收藏。笔记仍在原路径，请释放存储空间或缩短目标路径后重试。'});
            return false;
          }
          try { await note('move', {path: original, target: path, expected, workspaceId}); }
          catch (error) {
            try { favoriteMove?.cancel(); } catch { /* An unconfirmed reservation leaves Favorites untouched. */ }
            throw error;
          }
          // Persist the acknowledged transfer before yielding to link repair or updating other hints.
          try { favoriteMove?.commit(); }
          catch (error) { notice('笔记已移动，但本机存储不可用。请在存储恢复后核对收藏。', true, error.message); }
          rememberLinkRepair(workspaceId, intent);
          return true;
        }});
      if (!moved) {
        if (ownsNote()) return false;
        notice('工作目录或笔记已切换，未移动原笔记。', true);
        return;
      }
      if (ownsNote()) rememberReading();
      try { readingHistory.moved(workspaceId, original, path); }
      catch (error) { notice('笔记已移动，阅读位置未能更新。', true, error.message); }
      if (ownsNote()) {
        readingOwner=null;
        // The move is committed; link repair is separately retryable from note information.
        try { await repairMovedLinks(workspaceId); } catch (error) { notice('笔记已移动，关联尚未更新，请点击「重试更新关联」。' + error.message); }
      }
      if (ownsNote()) await load(path).then(refresh).catch(error => notice('笔记已移动，请重新打开：' + error.message));
      // Loading the moved Note can itself report a failed reading-position write.
      if (sessionLinkRepairs.has(workspaceId)) {
        notice('笔记已移动。请在重新加载或关闭应用前回到原目录，重试更新关联，否则可能丢失移动记录。', true);
      }
    }});
});
function copyConflict() {
  if (noteConflictPending) return noteConflictPending;
  clearTimeout(timer);
  const source=current, workspaceId=currentWorkspace, generation=noteGeneration;
  const page = pageGeneration, request = ++noteLoadRequest, opening = shortTaskOpening;
  const key=draftKey(), text=content(), path=source.replace(/\.md$/i,`-conflict-${Date.now()}.md`);
  const owns = () => source === current && workspaceId === currentWorkspace && workspaceId === rootKey
    && generation === noteGeneration && page === pageGeneration && request === noteLoadRequest;
  const canReveal = () => owns() && opening === shortTaskOpening && !document.querySelector('dialog[open]');
  noteConflictPending=(async()=>{
    try {
      await note('create',{path,text,workspaceId});
      if(!owns())return true;
      localStorage.removeItem(key);dirty=false;blocked=false;noteConflict.close();
      $('#mode').focus({preventScroll:true});
      await validateReferences();
      if (!canReveal()) return true;
      await refresh();
      if (!canReveal()) return true;
      const loaded = await note('read', {path});
      if (canReveal()) await load(path, loaded, request);
      return true;
    } catch(error) {if(owns()) { if(noteConflict.open) feedback($('#file-conflict-status'),'副本未能保存。请检查目录后重试；编辑仍保留。',error.message); else notice(error.message); }return false;}
  })().finally(()=>{noteConflictPending=null;});
  return noteConflictPending;
}
function reloadConflict() {
  if(noteConflictPending)return noteConflictPending;
  clearTimeout(timer);
  const path=current, workspaceId=currentWorkspace, generation=noteGeneration, key=draftKey(), request=++noteLoadRequest;
  noteConflictPending=(async()=>{
    try {
      const loaded=await note('read',{path,workspaceId});
      if(path!==current || workspaceId!==currentWorkspace || workspaceId!==rootKey || generation!==noteGeneration || request!==noteLoadRequest)return false;
      localStorage.removeItem(key);
      if(!await load(path,loaded,request,false))return false;
      await refresh();return true;
    } catch(error) {if(generation===noteGeneration) { if(noteConflict.open) feedback($('#file-conflict-status'),'未能载入磁盘版本。请检查目录后重试；编辑仍保留。',error.message); else notice(error.message); }return false;}
  })().finally(()=>{noteConflictPending=null;});
  return noteConflictPending;
}
window.hasUnsavedChanges = () => { const task = activeTask(); return Boolean(task && (task.dirty() || task.pending?.())); };
if (desktop) window.reopenMainWindow = () => {
  // An interrupted close can leave an editor or a decision in the retained WebView.
  if (choosingWorkspace || taskLeavePending() || window.hasUnsavedChanges()) return false;
  if (globalSearch.panel.open) globalSearch.close();
  if (document.querySelector('dialog[open]')) return false;
  return navigate('recent').catch(error => { notice(error.message); return false; });
};
window.requestNativeLeave = token => {
  flush().then(allowed => native('leaveResult', {token, allowed}), error => {
    notice('离开请求未完成：' + error.message);
    return native('leaveResult', {token, allowed: false});
  });
};
window.addEventListener('pagehide', rememberReading);
window.addEventListener('beforeunload', event => { rememberReading(); if (window.hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('blur', () => { if (visibleNote() && dirty && !taskLeavePending() && !document.querySelector('dialog[open]')) save(); });
async function validateReferences(){if(!isLibraryView(view))return;try{await libraryScreen.library.open();await libraryScreen.library.sync();}catch(e){reader.set({status:'参考资料暂不可用，请检查目录后重试。',statusDetail:e.message,statusHidden:false});}}
window.addEventListener('reference-change',validateReferences);
window.addEventListener('focus', () => {
  validateReferences();
  if (view === 'recent' && (compactNotes || $('#editor').hidden)) void sidebar.refresh();
});
// Mac metadata fallback also catches nested changes missed by the root notification.
if(window.webkit?.messageHandlers?.notes)setInterval(() => {
  validateReferences();
  globalSearch.service.refreshMeaning();
}, 30000);
if (view === 'recent') selectNavigation(view);
refresh().then(() => globalSearch.prepareMeaning()).catch(e=>notice(e.message));

let noteInitiativePending = null, initiativeClassification = null;
async function noteInitiatives(path, focusId = null, stillCurrent = () => true) {
  infoUI.set({repair:Boolean(pendingLinkRepair(rootKey))});
  const workspaceId = rootKey;
  await prepareInitiatives();
  await initiatives.repository.serialize(() => initiatives.repository.recover());
  const records = await allRecords(initiatives.repository);
  const owns = () => stillCurrent() && current === path && rootKey === workspaceId;
  if (!owns()) return;
  if (initiatives.previous) initiatives.previous = records.find(record => record.entityId === initiatives.previous.entityId) || initiatives.previous;
  const container = $('#note-initiatives');
  initiativeClassification ||= classificationView(container);
  const changes = {};
  initiativeClassification.show({kind:'initiative',items:records.map(record=>({id:record.entityId,title:record.title,checked:record.sources.some(source=>source.path===path),open:async()=>{
    if (await flush()) { focus.active = false; $('#search').hidden = false; view = 'initiatives'; actions.active = false; selectNavigation('initiatives'); await initiatives.show(); await initiatives.edit(record); }
  }})),change:id=>changes[id]?.()});
  for (const record of records) {
    const checkbox = [...container.querySelectorAll('input')].find(input=>input.dataset.initiativeId===record.entityId);
    changes[record.entityId] = () => {
      if (noteInitiativePending) return;
      const linked = checkbox.checked;
      noteInitiativePending = (async () => {
        container.inert = true;
        try {
          const sources = record.sources.filter(source => source.path !== path);
          if (linked) sources.push({path, quote: '', fingerprint: fingerprint(savedText), role: 'reference'});
          await initiatives.repository.save({...record, sources}, record);
          if (owns()) await noteInitiatives(path, record.entityId);
        } catch (error) {
          if (!owns()) return;
          const failure = document.createElement('div'); failure.setAttribute('role', 'alert'); initiativeClassification.receipts.append(failure);
          initiativeClassification.set(record.entityId,{checked:!linked});
          // Reload the owner after either a stale base or a recoverable commit. Never repeat the old write.
          initiativeClassification.set(null,{disabled:true});
          feedback(failure, error.revisionSaved ? '关联版本已保存，恢复尚未完成。请重试更新。' : '关联尚未保存，请重新载入后重试。', error.message);
          failure.append(actionControl('重试更新事项关联', async () => {
            if (noteInitiativePending) return noteInitiativePending;
            noteInitiativePending = (async () => {
              try { await noteInitiatives(path, record.entityId); } catch (retryError) { feedback(failure, '更新尚未完成，请重试。', retryError.message); }
            })().finally(() => { noteInitiativePending = null; });
            return noteInitiativePending;
          }).host);
        } finally { container.inert = false; }
      })().finally(() => { noteInitiativePending = null; });
      return noteInitiativePending;
    };

  }
  container.inert = false;
  if (focusId) [...container.querySelectorAll('input')].find(input => input.dataset.initiativeId === focusId)?.focus({preventScroll: true});
}

async function repairMovedLinks(workspaceId = rootKey) {
  const intent = pendingLinkRepair(workspaceId);
  if (!intent) return;
  const generation = workspaceGeneration;
  const checkWorkspace = () => {
    if (rootKey !== workspaceId || workspaceGeneration !== generation) throw Error('Workspace changed during link repair');
  };
  checkWorkspace();
  let guardAfterRepair = true;
  if (intent.links) {
    await prepareInitiatives();
    checkWorkspace();
    await libraryScreen.library.open();
    checkWorkspace();
    const repositories = [actions.repository, initiatives.repository, libraryScreen.library.topics];
    if (!intent.unavailable.includes('candidate')) {
      if (!organize.repository.ready || organize.repository.workspaceId !== workspaceId) await organize.repository.open();
      repositories.push(organize.repository);
    }
    checkWorkspace();
    guardAfterRepair = await moveReferences(repositories, intent.from, intent.to, workspaceId, intent);
    checkWorkspace();
  }
  // A missed snapshot cannot be reconstructed from a later occupant of this path.
  if (guardAfterRepair) localStorage.setItem(sourceGuardKey(workspaceId, intent.from), intent.token);
  clearRepairFallback(workspaceId);
  localStorage.removeItem(linkRepairKey(workspaceId));
  infoUI.set({repair:false});
  if (!intent.links || intent.unverified || intent.unavailable?.length) {
    notice('笔记已移动。部分来源无法核验，已保留原关联。请核对移动后的笔记并重新分析。', true);
    return false;
  }
  return true;
}
infoUI.on('repair', async () => { try { if (await flush()) { const repaired = await repairMovedLinks(); await noteInitiatives(current); if (repaired) notice('已更新移动后的关联。', true); } } catch (error) { notice('关联尚未更新：'+error.message); } });

// Chinese validation messages are presentation only; domain validation remains authoritative.
document.addEventListener('invalid', event => {
  if (event.target.matches('input, textarea, select')) event.target.setCustomValidity('请填写有效内容后重试。');
}, true);
document.addEventListener('input', event => event.target.setCustomValidity?.(''));
function showNoteConflict() {
  if (!blocked || !visibleNote() || document.querySelector('dialog[open]')) return;
  feedback($('#file-conflict-status'), '');
  noteConflict.showModal();
}

fileConflictView(noteConflict, copyConflict, reloadConflict);
bindModal(noteConflict, () => {});
document.addEventListener('close', showNoteConflict, true);
