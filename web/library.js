import {ActionRepository, validateAction, withRecordChange, storageReceiptTimeout} from './actions.js';
import {allRecords, fingerprint, withNoteLinkChange} from './initiatives.js';
import {titleOf, safePath} from './core.js';

function moveFavoritePath(paths, from, to) {
  if (!paths.delete(from)) return false;
  paths.add(to);
  return true;
}

// A byte order mark keeps every snapshot in wide-string storage, even for ASCII
// paths. Equal code-unit lengths then reserve equal capacity across renames.
function favoriteJSON(value) { return '\uFEFF' + JSON.stringify(value); }

export class WorkspaceFavorites {
  constructor(storage, workspaceId) {
    this.storage = storage;
    this.collectionKey = 'favorites:' + workspaceId;
    this.transferKey = 'favorite-moves:' + workspaceId;
  }

  #read(key) {
    const raw = this.storage.getItem(key);
    const value = JSON.parse(raw?.startsWith('\uFEFF') ? raw.slice(1) : raw);
    if (Array.isArray(value)) return {key, revision: 0, paths: value};
    if (value?.entries) return {key, revision: value.revision, paths: value.entries};
  }

  #current() {
    const collection = this.#read(this.collectionKey), transfer = this.#read(this.transferKey);
    if (transfer && (!collection || transfer.revision > collection.revision)) return transfer;
    return collection || {key: this.collectionKey, revision: 0, paths: []};
  }

  #otherKey(key) { return key === this.collectionKey ? this.transferKey : this.collectionKey; }

  #encode(revision, paths) {
    return favoriteJSON(revision ? {revision, entries: [...paths]} : [...paths]);
  }

  paths() { return new Set(this.#current().paths); }

  toggle(path) {
    const current = this.#current();
    const paths = new Set(current.paths);
    if (!paths.delete(path)) paths.add(path);
    this.storage.setItem(current.key, this.#encode(current.revision, paths));
  }

  prepareMove(from, to) {
    const current = this.#current(), projected = new Set(current.paths);
    if (!moveFavoritePath(projected, from, to)) return null;
    const otherKey = this.#otherKey(current.key);
    // Submissions are serialized. Reclaim an abandoned reservation or older snapshot.
    this.storage.removeItem(otherKey);
    const original = this.#encode(current.revision, current.paths);
    const replacement = this.#encode(current.revision, projected);
    let cancel;
    try {
      // JSON whitespace reserves capacity without changing the currently visible paths.
      const padded = original.padEnd(replacement.length);
      this.storage.setItem(current.key, padded);
      cancel = () => {
        if (padded !== original && this.storage.getItem(current.key) === padded) this.storage.setItem(current.key, original);
      };
    } catch {
      // Only entries are visible. The inert pending snapshot has the same serialized
      // size as its acknowledged form, including the target's Unicode characters.
      const reservation = favoriteJSON({revision: current.revision + 1, pending: [...projected]});
      this.storage.setItem(otherKey, reservation);
      cancel = () => {
        if (this.storage.getItem(otherKey) === reservation) this.storage.removeItem(otherKey);
      };
    }

    return {cancel, commit: () => {
      const latest = this.#current(), paths = new Set(latest.paths);
      moveFavoritePath(paths, from, to);
      try {
        this.storage.setItem(latest.key, this.#encode(latest.revision, paths));
      } catch {
        // Make the reserved snapshot authoritative before releasing the old copy.
        this.storage.setItem(this.#otherKey(latest.key), this.#encode(latest.revision + 1, paths));
        this.storage.removeItem(latest.key);
        return;
      }
      this.storage.removeItem(this.#otherKey(latest.key));
    }};
  }
}

export class TopicNameError extends Error {
  constructor(title, existingId) {
    super('已存在同名主题，请选择已有主题。');
    this.title = title; this.existingId = existingId;
  }
}

function requireAvailableTopicName(topics, title, owner) {
  const existing = topics.find(topic => topic.entityId !== owner && topic.description.trim() === title);
  if (existing) throw new TopicNameError(title, existing.entityId);
}

export class TopicRepository extends ActionRepository {
  constructor(adapter) {
    super(adapter, {entityType: 'topic', validate(record) {
      validateAction({...record, entityType: 'action'});
      if (record.entityType !== 'topic') throw Error('Invalid topic');
      return record;
    }});
  }

  withNameChange(operation) {
    const workspace = this.workspaceId;
    return withRecordChange(`topic-names:${workspace}`, () => {
      if (this.workspaceId !== workspace) throw Error('Workspace changed; reopen the Topic');
      return operation();
    });
  }

  async checkCreationName(record) {
    if (record.workspaceId !== this.workspaceId) throw Error('Workspace changed; reopen the candidate');
    const {visible} = await this.recover({readOnly: true, repairEntityId: record.entityId});
    requireAvailableTopicName(visible, record.description.trim(), record.entityId);
  }

  saveNamedTopic(fields, previous, attempt, remember) {
    return this.withNameChange(() => {
      const checkName = record => requireAvailableTopicName(JSON.parse(this.indexedSnapshot), record.description, record.entityId);
      if (previous) return this.save(fields, previous, attempt, false, attempt ? undefined : checkName);
      return this.saveCreation(fields, attempt, remember, async record => {
        // A retry has already reconciled. A fresh creation can follow a discarded lost receipt.
        if (!attempt) await this.recover();
        checkName(record);
      });
    });
  }
}
// Strip only a complete leading frontmatter block; malformed/plain text stays source text.
export function referenceBody(text) {
  return text.replace(/^\uFEFF?---[^\S\r\n]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[^\S\r\n]*(?:\r?\n|$)/, '');
}
function referenceExcerpt(body) {
  let fence = null;
  const lines = body.replace(/^# .+\r?\n?/, '').split(/\r?\n/).map(line => {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length))) {
      fence = fence ? null : marker[1]; return '';
    }
    if (fence) return line;
    return line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-+*]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)/, '')
      .split(/(`+[^`]*`+)/g).map((part, index) => index % 2 ? part.replace(/^`+|`+$/g, '') : part
        .replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, '$1')
        .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1')
        .replace(/(?<![\p{L}\p{N}_])(\*\*|__|~~|\*|_)(?=\S)(.+?)\1(?![\p{L}\p{N}_])/gu, '$2')).join('');
  });
  return lines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 180);
}
export function archivedPath(path) { return path.split('/').slice(0, -1).some(part => ['archive', 'archives', 'archived', '归档'].includes(part.toLowerCase())); }
export function referenceRecord(note, text) {
  const directory = note.path.includes('/') ? note.path.slice(0, note.path.lastIndexOf('/')) : '';
  const body = referenceBody(text);
  return {...note, searchVersion: 1, summaryVersion: 1, directory, title: titleOf(body, note.path), excerpt: referenceExcerpt(body), fingerprint: fingerprint(text)};
}
export function referenceSearchText(title, text) { return `${title}\n${referenceBody(text)}`; }
// One body at a time keeps editor requests responsive while the initial index fills.
export class Library {
  constructor(adapter, changed = () => {}) { this.adapter = adapter; this.changed = changed; this.generation = 0; this.topics = new TopicRepository(adapter); this.running = null; this.revision = 0; }
  request(cmd, args = {}) { return this.adapter(cmd, {workspaceId: this.workspaceId, ...args}); }
  async open() {
    const requestedGeneration = this.generation;
    const {workspaceId} = await this.adapter('workspace');
    if (requestedGeneration !== this.generation && workspaceId !== this.workspaceId) return;
    if (this.workspaceId === workspaceId && this.topics.ready && this.topics.workspaceId === workspaceId) return;
    const generation = ++this.generation;
    this.workspaceId = workspaceId;
    this.running = null;
    const recovery = await this.topics.open();
    if (generation !== this.generation) return;
    const records = await allRecords(this.topics);
    if (generation !== this.generation) return;
    this.warnings = recovery.warnings;
    this.records = records;
  }
  async inventory() {
    const notes = [];
    for (let offset = 0;; offset += 50) { const page = await this.request('referenceInventory', {offset}); notes.push(...page.notes); if (!page.hasMore) return notes; }
  }
  async sourceInventory() {
    await this.open();
    await this.sync();
    const revision = this.revision;
    const notes = await this.inventory();
    const complete = !this.running && revision === this.revision && this.warnings.length === 0;
    return {notes, complete};
  }
  sync() {
    if (this.running) { this.again = true; return this.running; }
    const generation = this.generation;
    const operation = this.reconcile(generation).finally(() => { if (generation === this.generation) { this.running = null; this.changed(); if (this.again) { this.again = false; this.sync().catch(error => { this.warnings = [error.message]; this.changed(); }); } } });
    this.running = operation; return operation;
  }
  async reconcile(generation) {
    const workspace = this.workspaceId;
    const call = (cmd, args = {}) => this.adapter(cmd, {workspaceId: workspace, ...args});
    const previous = new Map((await this.inventory()).map(note => [note.path, note]));
    const result = await call('metadata');
    if (generation !== this.generation) return;
    this.directories = [...new Set(result.notes.filter(n => safePath(n.path)).map(n => n.path.includes('/') ? n.path.slice(0,n.path.lastIndexOf('/')) : ''))];
    this.root = result.root; this.warnings = result.warnings || [];
    await this.topics.serialize(() => this.topics.recover()); this.records = await allRecords(this.topics);
    const seen = new Set(); let reads = 0;
    for (const [position, note] of result.notes.entries()) {
      if (generation !== this.generation) return;
      if (!safePath(note.path)) continue;
      seen.add(note.path); const old = previous.get(note.path);
      if (!old || old.modified !== note.modified || old.size !== note.size || old.searchVersion !== 1 || old.summaryVersion !== 1) {
        try {
          const {text} = await call('read', {path: note.path});
          if (generation !== this.generation) return;
          reads++;
          const record = referenceRecord(note, text);
          await call('referencePut', {record, search: referenceSearchText(record.title, text)}); this.revision++;
        } catch (error) {
          if (generation !== this.generation) return;
          this.warnings.push(`${note.path}: ${error.message}`);
        }
      }
      if (generation !== this.generation) return;
      const topics = this.records.filter(topic => topic.sources.some(source => source.path === note.path)).map(topic => topic.entityId).join(',');
      if ((await call('referenceTags', {path: note.path, topics})).changed) this.revision++;
      this.progress = `${position + 1}/${result.notes.length}; ${reads} bodies read`;
      if (position % 25 === 0) { this.changed(); await new Promise(resolve => setTimeout(resolve, 0)); }
    }
    // An incomplete enumeration is never evidence that files disappeared.
    if (!this.warnings.length) for (const path of previous.keys()) if (!seen.has(path)) { await call('referenceRemove', {path}); this.revision++; }
    this.lastReads = reads; this.changed();
  }
  async indexSource(note, text) {
    // A direct reader route rebuilds only its already-read source descriptor.
    const workspace = this.workspaceId, record = referenceRecord(note, text);
    const topics = this.records.filter(topic => topic.sources.some(source => source.path === note.path)).map(topic => topic.entityId).join(',');
    const previous = (await this.query({exactPath: note.path})).notes[0];
    await this.adapter('referencePut', {workspaceId: workspace, record, search: referenceSearchText(record.title, text)});
    if (['fingerprint', 'modified', 'size', 'title', 'summaryVersion', 'searchVersion'].some(key => previous?.[key] !== record[key])) this.revision++;
    if ((await this.adapter('referenceTags', {workspaceId: workspace, path: note.path, topics})).changed) this.revision++;
  }
  query(options = {}) { return this.request('referenceQuery', options); }
  async saveTopic(name, previous = null, retry = null, note = null, remember = () => {}) {
    const title = name?.trim();
    if (!title) throw Error('请填写主题名称');
    const fields = {...previous, description: title};
    if (!previous && note) fields.sources = retry?.sources ?? [{path: note.path, quote: '', fingerprint: note.fingerprint}];
    const saved = await this.topics.saveNamedTopic(fields, previous, retry, remember);
    try {
      this.records = await allRecords(this.topics);
      if (note && (await this.request('referenceTags', {path: note.path, topics: this.records.filter(t => t.sources.some(s => s.path === note.path)).map(t => t.entityId).join(',')})).changed) this.revision++;
      this.changed(); return saved.record;
    }
    catch (error) { error.record = saved.record; error.revisionSaved = true; throw error; }
  }
  async refreshTopicLinks(notes, workspaceId) {
    const records = await allRecords(this.topics);
    if (workspaceId !== this.workspaceId) throw Error('Workspace changed during classification');
    this.records = records;
    for (const {path} of notes) {
      const topics = records.filter(t => t.sources.some(s => s.path === path)).map(t => t.entityId).join(',');
      if ((await this.adapter('referenceTags', {workspaceId, path, topics})).changed) this.revision++;
    }
    this.changed();
  }
  async linkRecent(selection, {workspaceId, initiatives, initiativeId, topicId}) {
    const invalid = userMessage => Object.assign(Error(userMessage), {userMessage});
    const notes = [...new Map(selection.map(note => [note.path, note])).values()];
    if (!notes.length || (!initiativeId && !topicId)) throw invalid('请选择笔记和关联目标。');
    const checkWorkspace = () => {
      if (!workspaceId || workspaceId !== this.workspaceId || workspaceId !== this.topics.workspaceId ||
          (initiativeId && workspaceId !== initiatives.workspaceId)) throw invalid('笔记目录已切换，请重新选择。');
    };
    return withNoteLinkChange(workspaceId, async () => {
      checkWorkspace();
      // Recover both owners before writing either. A retry may already have one or both revisions.
      const destinations = [];
      for (const [repository, entityId] of [[initiatives, initiativeId], [this.topics, topicId]]) {
        if (!entityId) continue;
        const {current} = await repository.serialize(() => repository.recover({entityId, timeoutMs: storageReceiptTimeout}));
        checkWorkspace();
        if (!current || current.deleted || current.syncState || current.status === 'ended') {
          throw invalid('关联目标已结束或暂不可用，请重新选择。');
        }
        destinations.push([repository, current]);
      }
      for (const {path, fingerprint: selected} of notes) {
        if (!safePath(path)) throw invalid('笔记路径无效。');
        let source;
        try { source = await this.adapter('read', {workspaceId, path}, storageReceiptTimeout); }
        catch { throw invalid('无法读取笔记，请检查文件后重试：' + path); }
        checkWorkspace();
        if (typeof source?.text !== 'string' || fingerprint(source.text) !== selected) throw invalid('笔记已更改，请刷新后重新选择：' + path);
      }
      for (const [repository, record] of destinations) {
        const existing = new Set(record.sources.map(s => s.path));
        const added = notes.filter(n => !existing.has(n.path)).map(({path, fingerprint}) =>
          ({path, fingerprint, quote: '', ...(record.entityType === 'initiative' ? {role: 'reference'} : {})}));
        if (!added.length) continue;
        await repository.save({...record, sources: [...record.sources, ...added]}, record, null, false, checkWorkspace,
          {timeoutMs: storageReceiptTimeout});
        checkWorkspace();
      }
      // Rebuild tags even on a no-op retry after an interrupted index update.
      if (topicId) await this.refreshTopicLinks(notes, workspaceId);
    });
  }
  async link(topic, note, linked) {
    const sources = topic.sources.filter(source => source.path !== note.path);
    if (linked) sources.push({path: note.path, quote: '', fingerprint: note.fingerprint});
    let committed = false;
    try {
      await this.topics.save({...topic, sources}, topic); committed = true;
      await this.refreshTopicLinks([note], topic.workspaceId);
    } catch (error) {
      // A persisted association needs index recovery, not another stale-parent save.
      error.associationSaved = committed || Boolean(error.revisionSaved); throw error;
    }
  }
}
