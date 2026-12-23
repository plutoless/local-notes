import {libraryView, libraryPage, shellUpdate, noteFieldsView, classificationView, CollectionContexts, actionControl, taskFormView} from './assets/react-host.js';
import {requestTaskLeave, feedback, directoryLabel, drawer, errorFeedback} from './presentation.js';
import {Library, archivedPath} from './library.js';
import {native} from './bridge.js';
import {recoverTopicCreationDraft} from './task-drafts.js';
const $ = selector => document.querySelector(selector);
class TopicDraftStorageError extends Error {}

export function isMacDesktop() {
  return Boolean(window.webkit?.messageHandlers?.notes) || navigator.platform.startsWith('Mac');
}

export class LibraryScreen {
  constructor(openNote, notice, isActive, favoritePaths = () => undefined) {
    this.favoritePaths = favoritePaths; this.openNote = openNote; this.notice = notice; this.isActive = isActive;
    this.library = new Library(native, () => { if (isActive()) this.render().catch(error => notice(error.message)); });
    this.order = 'current'; this.archives = 'include'; this.offset = 0; this.directory = '*'; this.topic = ''; this.search = ''; this.sequence = 0;
    this.desktop = isMacDesktop();
    this.recentSelection = null;
    this.setupTopicDrawer();
    this.ui = libraryView($('#items'), $('#library-tools'), {
      filter: (key, value) => { this[key] = value; this.offset = 0; this.indexChanged = false; this.render(); },
      toggleSelection: () => this.setRecentSelection(this.recentSelection ? null : new Map()),
      classify: opener => this.openRecentLinks(opener),
      toggleRecent: async () => {
        this.switchCollection(this.order === 'recent' ? 'notes' : 'recent');
        $('#search').value = this.search;
        this.indexChanged = false;
        await this.restore();
      },
      refresh: async () => {
        this.refreshing = true; this.progress = '正在更新笔记列表…'; this.controls();
        try { await this.library.sync(); this.failed = false; await this.render(); }
        catch (error) { this.failed = true; await this.render(); notice(error.message); }
        finally { this.refreshing = false; this.controls(); }
      },
      createTopic: opener => this.editTopic(null, null, opener),
      renameTopic: opener => { const topic = this.library.records.find(t => t.entityId === this.topic); if (topic) this.editTopic(topic, null, opener); },
      parent: () => { this.directory = this.directory.includes('/') ? this.directory.slice(0, this.directory.lastIndexOf('/')) : this.directory === '' ? '*' : ''; this.offset = 0; this.render(); },
      page: direction => { this.offset = Math.max(0, this.offset + direction * 50); this.render(); }
    });
    this.controls();
  }
  setRecentSelection(selection) {
    this.recentSelection = selection;
    this.ui.selection(selection);
    this.controls();
  }
  setupLinkDrawer() {
    const dismiss = () => { if (!this.linkPending) this.closeRecentLinks(); };
    this.linkDrawer = drawer({id: 'recent-link-drawer', title: '关联笔记', onDismiss: dismiss});
    this.linkDrawer.panel.classList.add('note-task-sheet');
    this.linkForm = taskFormView(this.linkDrawer.body, this.linkDrawer.footer, {
      id: 'recent-link-form', statusId: 'recent-link-status', errorId: 'recent-link-error',
      cancel: dismiss, submitLabel: '确认关联'
    });
  }
  closeRecentLinks() {
    if (!this.linkSession) return;
    this.linkSession = null;
    this.linkDrawer.hide();
    const {form} = this.linkForm;
    form.onsubmit = form.onchange = null;
    this.ui.linkFields(form, null);
  }
  linkTask() {
    return {label: '关联笔记', dirty: () => false, pending: () => this.linkPending, close: () => this.closeRecentLinks()};
  }
  async openRecentLinks(opener) {
    if (!this.recentSelection?.size) return;
    if (!this.linkDrawer) this.setupLinkDrawer();
    const session = this.linkSession = {};
    const workspaceId = this.library.workspaceId, notes = [...this.recentSelection.values()];
    const {form, status, error, submit} = this.linkForm;
    const current = () => session === this.linkSession && workspaceId === this.library.workspaceId;
    error.replaceChildren();
    submit.disabled = true;
    status.textContent = '正在载入事项和主题…';
    this.linkDrawer.open(status, opener);
    try {
      const initiatives = await this.recentInitiatives();
      if (!current()) return;
      const available = async repository => {
        const {visible} = await repository.serialize(() => repository.recover({includeVisible: true}));
        return visible.filter(record => !record.syncState && record.status !== 'ended');
      };
      const [projects, topics] = await Promise.all([available(initiatives), available(this.library.topics)]);
      if (!current()) return;
      this.ui.linkFields(form, {notes, initiatives: projects, topics});
      status.textContent = projects.length || topics.length
        ? '可同时选择事项和主题。原文件和已有的关联都会保留。'
        : '请先在「事项」或「笔记库」中创建事项或主题。';
      const choices = () => Object.fromEntries(new FormData(form));
      form.onchange = () => {
        const {initiativeId, topicId} = choices();
        submit.disabled = !initiativeId && !topicId;
      };
      form.onsubmit = event => {
        event.preventDefault();
        if (!current() || submit.disabled || this.linkPending) return;
        const targets = choices();
        form.inert = true; submit.disabled = true; error.replaceChildren();
        this.linkDrawer.footer.inert = this.linkDrawer.close.disabled = true;
        status.textContent = '正在保存关联…';
        this.linkPending = this.library.linkRecent(notes, {workspaceId, initiatives, ...targets}).then(() => {
          if (!current()) return;
          this.closeRecentLinks();
          this.setRecentSelection(null);
          $('#recent-select')?.focus({preventScroll: true});
          this.notice(`已关联 ${notes.length} 篇笔记。`, true);
        }).catch(failure => {
          if (!current()) return;
          status.textContent = '';
          feedback(error, failure.userMessage || '关联未全部完成，已保存的关联仍保留。可重试或返回重新选择。', failure.userMessage ? '' : failure.message);
          error.focus();
          submit.disabled = false;
        }).finally(() => {
          this.linkPending = null;
          this.linkDrawer.footer.inert = this.linkDrawer.close.disabled = form.inert = false;
        });
      };
      if (document.activeElement === status) form.querySelector('select:enabled')?.focus();
    } catch (failure) {
      if (!current()) return;
      status.textContent = '';
      feedback(error, '无法载入关联目标，请关闭后重试。', failure.message);
      error.focus();
    }
  }
  setupTopicDrawer() {
    this.topicDrawer = drawer({id: 'topic-drawer', title: '新建主题', onDismiss: () => this.leaveTopic()});
    this.topicDrawer.panel.classList.add('note-task-sheet');
    const {form,status,error,submit} = taskFormView(this.topicDrawer.body,this.topicDrawer.footer,{id:'topic-form',statusId:'topic-status',errorId:'topic-error',cancelId:'topic-cancel',cancel:()=>this.leaveTopic()});
    this.topicFields = noteFieldsView(form);
    this.topicFields.show([{id:'topic-name',label:'主题名称',required:true,describedBy:'topic-error topic-status'}]);
    const input = form.querySelector('#topic-name');
    const writeDraft = attempt => localStorage.setItem(this.topicDraftKey, JSON.stringify({
      name: input.value, previous: this.editingTopic, retry: this.topicRetry, attempt
    }));
    const rememberDraft = () => {
      try { writeDraft(this.topicAttempt); }
      catch { status.textContent = '草稿暂时无法在关闭后恢复，请保持窗口打开。'; }
    };
    const rememberAttempt = record => {
      try { writeDraft(record); }
      catch (error) { throw new TopicDraftStorageError(error.message); }
      this.topicAttempt = record;
    };
    this.topicFields.onInput(() => {
      error.replaceChildren();
      status.textContent = input.value === (this.editingTopic?.description || '') ? '' : '主题名称尚未保存。';
      rememberDraft();
    });
    form.onsubmit = event => { event.preventDefault(); this.saveTopicTask(); };
    this.saveTopicTask = () => {
      if (this.topicPending) return this.topicPending;
      this.topicPending = (async () => {
      await Promise.resolve();
      if (!input.value.trim()) { this.topicFields.set('topic-name',{invalid:true}); error.textContent = '请填写主题名称。'; input.focus(); return false; }
      this.topicSaving = true; submit.disabled = true; this.topicFields.set('topic-name',{disabled:true});
      status.textContent = '正在保存…'; error.replaceChildren();
      try {
        await this.library.saveTopic(input.value, this.editingTopic, this.topicAttempt || this.topicRetry, this.topicNote, rememberAttempt);
        if (this.topicRetry && this.topicAttempt) {
          // Persist the completed repair in case removing the private draft fails.
          this.topicRetry = null;
          rememberDraft();
        }
        const restored = await this.closeTopic(true); if (restored) this.notice('主题已保存到本地。', true); return true;
      } catch (failure) {
        if (failure.revisionSaved) {
          this.topicRetry = failure.record;
          rememberDraft();
        }
        if (this.topicRetry) {
          status.textContent = '主题版本已保存，恢复尚未完成。名称暂时锁定，请重试恢复。';
          feedback(error, '恢复未完成，已保存的版本仍保留。', failure.message);
        } else {
          status.textContent = '';
          if (failure instanceof TopicDraftStorageError) feedback(error, '本机草稿空间不可用。请检查存储空间后重试保存，主题名称仍保留。', failure.message);
          else errorFeedback(error, failure.message);
        }
        error.focus(); submit.textContent = this.topicRetry ? '重试恢复' : '重试保存'; return false;
      }
      finally { this.topicSaving = false; submit.disabled = false; this.topicFields.set('topic-name',{disabled:Boolean(this.topicRetry)}); }
      })();
      return this.topicPending.finally(() => { this.topicPending = null; });
    };
    this.topicInput = input; this.topicSubmit = submit; this.topicStatus = status; this.topicError = error;
  }
  get topicDirty() { return this.topicDrawer.panel.open && (Boolean(this.topicRetry || this.topicAttempt) || this.topicInput.value !== (this.editingTopic?.description || '')); }
  async editTopic(topic, note = null, origin = document.activeElement) {
    if (this.topicDrawer.panel.open) { this.leaveTopic(); return; }
    const owner = this.topicOwner();
    if (!owner) return;
    const opening = this.topicOpening = {};
    const workspace = this.library.workspaceId;
    const key = `topic-draft:${workspace}:${topic?.entityId || (note ? 'note:' + note.path : 'new')}`;
    let draft;
    try { draft = JSON.parse(localStorage.getItem(key)); } catch { /* Invalid private drafts do not replace saved records. */ }
    if (!topic && (draft?.attempt || draft?.retry)) {
      draft = await recoverTopicCreationDraft(draft, attempt => this.library.topics.creationCommitted(attempt));
      if (opening !== this.topicOpening || owner !== this.topicOwner() ||
          workspace !== this.library.workspaceId || document.querySelector('dialog[open]')) return;
    }
    this.topicDraftKey = key;
    this.topicBrowseScroll = $('.collection').scrollTop;
    this.topicNote = note; this.editingTopic = topic;
    this.topicFields.set('topic-name',{value:draft?.name ?? topic?.description ?? ''});
    this.topicAttempt = draft?.attempt || null;
    this.topicRetry = draft?.retry || null; this.topicFields.set('topic-name',{disabled:Boolean(this.topicRetry)});
    // Keep the original revision as the save base so recovered edits cannot overwrite a newer revision.
    if (draft?.previous) this.editingTopic = draft.previous;
    this.topicDrawer.setTitle(topic ? '重命名主题' : '新建主题');
    this.topicSubmit.textContent = this.topicRetry ? '重试恢复' : this.topicAttempt ? '重试保存' : topic ? '保存' : '创建';
    this.topicStatus.textContent = this.topicRetry ? '主题版本已保存，恢复尚未完成。名称暂时锁定，请重试恢复。' : draft ? '已恢复未保存的主题名称，请核对后保存。' : '';
    this.topicError.replaceChildren(); this.topicFields.set('topic-name',{invalid:false});
    this.topicDrawer.open(this.topicRetry ? this.topicSubmit : this.topicInput, origin);
  }
  async closeTopic(committed = false) {
    try { localStorage.removeItem(this.topicDraftKey); } catch { /* Persistence succeeded even when private draft cleanup is unavailable. */ } this.topicDrawer.hide();
    $('.collection').scrollTop = this.topicBrowseScroll;
    const note = this.topicNote; this.topicNote = null;
    return !note || await this.returnToNoteInfo?.(note, committed) !== false;
  }
  topicTask() {
    return {label: '主题', dirty: () => this.topicDirty, committed: () => Boolean(this.topicRetry), pending: () => this.topicPending,
      save: () => this.saveTopicTask(), discard: () => this.closeTopic(), close: () => { if (this.topicDrawer.panel.open) return this.closeTopic(); }};
  }
  leaveTopic() { return this.topicDrawer.panel.open ? requestTaskLeave(this.topicTask()) : Promise.resolve(true); }
  async show() {
    const collection = this.collection;
    this.failed = false;
    $('.app').classList.add('library-view');
    $('#search').value = this.search;
    this.progress = '正在打开笔记库…'; this.controls();
    await this.library.open();
    if (!this.isActive() || this.collection !== collection) return;
    if (this.topic && this.topic !== 'uncategorized' && !this.library.records.some(topic => topic.entityId === this.topic)) { this.topic = ''; this.offset = 0; }
    $('#library-tools').hidden = false;
    await this.render();
    if (!this.isActive() || this.collection !== collection) return;
    $('.collection').scrollTop = this.browseScroll || 0; $('#items').scrollTop = this.browseListScroll || 0;
    const generation = this.library.generation;
    this.library.sync().then(() => {
      if (generation !== this.library.generation) return;
      this.failed = false;
      return this.render();
    }).catch(error => {
      if (generation !== this.library.generation) return;
      this.failed = true;
      this.render();
      this.notice(error.message);
    });
  }
  async render() {
    if (!this.isActive()) return;
    const sequence = ++this.sequence;
    const generation = this.library.generation;
    if (this.browseRevision !== this.library.revision) {
      if (this.offset) { this.offset = 0; this.indexChanged = true; }
      this.browseRevision = this.library.revision;
    }
    const paths = this.favoritePaths(this.library.workspaceId);
    let result;
    try { result = libraryPage(await this.library.query({order: this.order, archives: this.archives, search: this.search, directory: this.directory, topic: this.topic, offset: this.offset, paths})); }
    catch (error) {
      if (generation !== this.library.generation || sequence !== this.sequence || !this.isActive()) return;
      this.failed = true;
      this.progress = '笔记列表暂不可用，请刷新重试或重新选择目录。'; this.detail = error.message; this.controls();
      return;
    }
    if (generation !== this.library.generation || sequence !== this.sequence || !this.isActive()) return;
    const recent = this.order === 'recent';
    $('#view-title').textContent = recent ? '最近笔记' : paths ? '收藏' : '笔记库';
    $('#search').placeholder = recent ? '搜索笔记' : '搜索标题与正文…';
    $('#index-state').textContent = '';
    directoryLabel(this.library.root || '本地笔记');
    const coverage = this.library.running || this.failed || this.library.warnings?.length ? '索引未完成' : '已索引';
    this.count = `${coverage}：${result.total ?? this.offset + result.notes.length}${result.total === undefined && result.hasMore ? '+' : ''}；本页 ${result.notes.length ? this.offset + 1 : 0}–${this.offset + result.notes.length}`;
    shellUpdate({count:this.count});
    this.detail = this.library.warnings?.join('\n') || '';
    this.progress = this.detail ? '部分笔记暂不可用，请检查目录后刷新。' : this.failed ? '目录暂不可用，请检查目录权限后刷新，或重新选择目录。' : this.library.running ? '正在更新笔记列表，当前结果可能不完整…' : this.indexChanged ? '索引已更新，已返回第一页。' : '';
    this.previous = this.offset > 0 && !this.library.running; this.next = result.hasMore && !this.library.running;
    this.controls();
    const focusedPath = document.activeElement.closest('#items [data-path]')?.dataset.path;
    const scroll = $('.collection').scrollTop, listScroll = $('#items').scrollTop;
    const list = $('#items');
    const prefix = this.directory === '*' || this.directory === '' ? '' : this.directory + '/';
    const directories = !this.search && this.offset === 0 && this.directory !== '*' ? [...new Set((this.library.directories || []).filter(path => (path + '/_').startsWith(prefix) && (path + '/_').slice(prefix.length).includes('/')).map(path => prefix + path.slice(prefix.length).split('/')[0]))].sort() : [];
    this.ui.rows({recent, selection: recent ? this.recentSelection : null,
      toggle: note => {
        const selection = this.recentSelection;
        if (!selection) return;
        if (selection.has(note.path)) selection.delete(note.path);
        else selection.set(note.path, note);
        this.setRecentSelection(selection);
      },
      notes: result.notes.map(note => ({...note, archived: archivedPath(note.path)})), directories, root: !recent && !this.search && this.offset === 0 && this.directory === '*', selectedPath: this.selectedPath,
      empty: !result.notes.length && !this.library.running ? (this.failed || this.library.warnings?.length ? '目录暂不可用，请检查目录后刷新。' : this.search ? '没有找到匹配的笔记。请换个关键词或清除搜索。' : this.archives !== 'include' ? '当前归档范围内没有符合条件的笔记。可切换「归档范围」或清除筛选。' : this.topic === 'uncategorized' ? '没有未分类的笔记。可切换到「全部主题」。' : this.topic ? '这个主题下还没有笔记。打开笔记后可在「笔记信息与整理」中关联主题。' : this.directory !== '*' ? '此目录下没有符合条件的笔记。可返回上一级目录或清除筛选。' : paths ? '还没有收藏的笔记。打开笔记，在「笔记信息与整理」中收藏。' : '笔记库为空。使用「随手记」创建第一篇笔记，或选择已有笔记目录。') : '',
      browse: directory => { this.directory = directory; this.offset = 0; return this.render(); },
      open: async path => {
        this.browseScroll = $('.collection').scrollTop;
        this.browseListScroll = list.scrollTop;
        await this.openNote(path);
        if (recent && this.order === 'recent' && this.selectedPath === path && this.isActive()) {
          list.querySelector('.selected')?.scrollIntoView({block: 'nearest'});
        }
      }
    });
    if (focusedPath) [...list.querySelectorAll('[data-path]')].find(node => node.dataset.path === focusedPath)?.focus({preventScroll: true});
    $('.collection').scrollTop = scroll; $('#items').scrollTop = listScroll;

  }
  controls() {
    $('.app').classList.toggle('recent-notes', this.isActive() && this.order === 'recent');
    this.ui.controls({selectionCount: this.recentSelection?.size, showRecent: this.desktop && this.collection !== 'favorites', order: this.order, archives: this.archives, topic: this.topic, topics: this.library.records || [], directory: this.directory,
      progress: this.progress || '', detail: this.detail, count: this.count || '', refreshing: Boolean(this.refreshing), previous: Boolean(this.previous), next: Boolean(this.next)});
  }
  switchCollection(next) {
    this.recentSelection = null;
    this.sequence++;
    this.collection = next;
    this.collectionContexts ||= new CollectionContexts();
    const context = this.collectionContexts.switch(next, this.captureContext());
    if (context) Object.assign(this, context);
  }
  resetCollections(next = 'notes') { this.collectionContexts = new CollectionContexts(); this.switchCollection(next); }
  release() { $('.app').classList.remove('recent-notes'); this.topicOpening = null; this.sequence++; this.ui.release(); }
  captureContext() {
    return {order: this.order, archives: this.archives, offset: this.offset, directory: this.directory, topic: this.topic, search: this.search, selectedPath: this.selectedPath, browseListScroll: $('#items').getClientRects().length ? $('#items').scrollTop : this.browseListScroll || 0, browseScroll: $('.collection').getClientRects().length ? $('.collection').scrollTop : this.browseScroll || 0};
  }
  async restoreContext(context) {
    Object.assign(this, context); $('#search').value = this.search;
    await this.restore();
  }
  async restore() {
    await this.render();
    $('#items .selected')?.focus({preventScroll: true});
    $('.collection').scrollTop = this.browseScroll || 0;
    $('#items').scrollTop = this.browseListScroll || 0;
    if (this.order === 'recent') $('#items .selected')?.scrollIntoView({block: 'nearest'});
  }
  async noteTopics(path, focusId = null, stillCurrent = () => true) {
    this.noteTopicPath = path;
    await this.library.open();
    const workspaceId = this.library.workspaceId;
    const ownsNote = () => stillCurrent() && this.noteTopicPath === path && this.library.workspaceId === workspaceId;
    if (!ownsNote()) return;
    const note = (await this.library.query({exactPath: path})).notes[0];
    if (!ownsNote()) return;
    const container = $('#note-topics');
    this.topicClassification ||= classificationView(container);
    if (!note) { this.topicClassification.show({kind:'topic',items:[],change:()=>{}}); return; }
    const changes = {};
    this.topicClassification.show({kind:'topic',items:this.library.records.map(topic=>({id:topic.entityId,title:topic.description,checked:topic.sources.some(source=>source.path===path)})),create:()=>this.createNoteTopic?.(note),change:id=>changes[id]?.()});
    for (const topic of this.library.records) {
      const checkbox = [...container.querySelectorAll('input')].find(input=>input.dataset.topicId===topic.entityId);
      changes[topic.entityId] = () => {
        this.noteTopicPending = (async () => {
        this.noteTopicSaving = true; container.inert = true; this.topicClassification.set(topic.entityId,{disabled:true});
        try { await this.library.link(topic, note, checkbox.checked); if (ownsNote()) await this.noteTopics(path, topic.entityId); }
        catch (error) {
          if (!ownsNote()) return;
          const failure = document.createElement('div'); failure.setAttribute('role', 'alert'); this.topicClassification.receipts.append(failure);
          if (error.associationSaved) {
            this.topicClassification.set(null,{disabled:true});
            feedback(failure, '主题关联已保存，但列表尚未更新。请重试更新。', error.message);
            const retry = actionControl('重试更新关联', async () => {
              this.noteTopicPending = (async () => {
              this.noteTopicSaving = true; container.inert = true;
              try { await this.library.sync(); if (ownsNote()) await this.noteTopics(path, topic.entityId); }
              catch (recoveryError) { if (!ownsNote()) return; feedback(failure, '主题关联已保存，但列表尚未更新。请重试更新。', recoveryError.message); failure.append(retry.host); }
              finally { this.noteTopicSaving = false; container.inert = false; }
              })(); return this.noteTopicPending.finally(() => { this.noteTopicPending = null; });
            });
            failure.append(retry.host);
          } else { errorFeedback(failure, error.message); this.topicClassification.set(topic.entityId,{checked:!checkbox.checked,disabled:false}); }
        } finally { this.noteTopicSaving = false; container.inert = false; }
        })(); return this.noteTopicPending.finally(() => { this.noteTopicPending = null; });
      };

    }
    container.inert = false;
    if (focusId) [...container.querySelectorAll('input')].find(input => input.dataset.topicId === focusId)?.focus({preventScroll: true});
  }
}
